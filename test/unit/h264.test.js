// src/h264.js: the access-unit cutter for an encoder's byte stream, and the file source's keyframe jump.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { accessUnits, h264File, pipeCamera } from '../../src/h264.js';

const sc = [0, 0, 0, 1];
const nal = (type, len, first = true) => { const b = [0x60 | type]; for (let i = 1; i < len; i++) b.push(i === 1 ? (first ? 0x88 : 0x08) : (i * 7) & 0x7f | 1); return b; };
const au = (...units) => Buffer.from(units.flatMap((u) => sc.concat(u)));

test('accessUnits: cuts a stream into pictures at AUD / SPS / first slice, whatever the chunking', () => {
  const a1 = au(nal(9, 2), nal(7, 10), nal(8, 4), nal(5, 300));
  const a2 = au(nal(9, 2), nal(1, 200));
  const a3 = au(nal(1, 150));                       // no AUD: the slice's first_mb_in_slice = 0 starts it
  const a4 = au(nal(7, 10), nal(8, 4), nal(5, 120), nal(5, 90, false));   // two slices of one IDR picture
  const stream = Buffer.concat([a1, a2, a3, a4]);
  for (const step of [1, 3, 7, 64, stream.length]) {
    const cut = accessUnits();
    const out = [];
    for (let i = 0; i < stream.length; i += step) out.push(...cut.push(stream.subarray(i, i + step)));
    out.push(...cut.flush());
    assert.equal(out.length, 4, 'chunk ' + step);
    assert.deepEqual(out.map((b) => b.length), [a1.length, a2.length, a3.length, a4.length], 'chunk ' + step);
    assert.ok(out[0].equals(a1) && out[3].equals(a4));
  }
});

test('accessUnits: a picture is handed out when the next one starts (live pipe: one picture of delay)', () => {
  const cut = accessUnits();
  assert.equal(cut.push(au(nal(9, 2), nal(7, 10), nal(8, 4), nal(5, 300))).length, 0);
  const got = cut.push(au(nal(9, 2), nal(1, 50)));
  assert.equal(got.length, 1);
});

test('h264File: plays from the first IDR; keyframe() jumps to the next IDR at once', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'h264-file-'));
  const f = path.join(dir, 'x.h264');
  const idr = () => au(nal(9, 2), nal(7, 10), nal(8, 4), nal(5, 100));
  const p = () => au(nal(9, 2), nal(1, 40));
  fs.writeFileSync(f, Buffer.concat([p(), idr(), p(), p(), p(), p(), p(), idr(), p(), p()]));
  const src = h264File(f, { fps: 50 });
  const types = [];
  const isIdr = (b) => b.includes(Buffer.from([0, 0, 0, 1, 0x65]));
  await new Promise((resolve) => {
    src.start((a) => {
      types.push(isIdr(a) ? 'I' : 'P');
      if (types.length === 2) src.keyframe();
      if (types.length === 5) { src.stop(); resolve(); }
    });
  });
  assert.deepEqual(types, ['I', 'P', 'I', 'P', 'P']);
  fs.rmSync(dir, { recursive: true, force: true });
});

test("pipeCamera: the camera opens again on the seat that came back (rejoined), the source keeps running and is asked for a keyframe", async () => {
  const handlers = new Map(), opened = [];
  const meet = {
    on(t, fn) { if (!handlers.has(t)) handlers.set(t, new Set()); handlers.get(t).add(fn); return () => handlers.get(t).delete(fn); },
    emit(t, d) { for (const fn of handlers.get(t) || []) fn(d); },
    video: { out: { open: async (o) => { const c = { o, got: [], closed: false, kf: null, write(au) { c.got.push(au); }, onKeyframe(fn) { c.kf = fn; return () => { c.kf = null; }; }, close: async () => { c.closed = true; } }; opened.push(c); return c; } } },
  };
  let onAu = null, starts = 0, stops = 0, kfs = 0;
  const source = { start(f) { starts++; onAu = f; }, keyframe() { kfs++; return true; }, stop() { stops++; } };
  const feed = await pipeCamera(meet, source);
  assert.equal(opened.length, 1); assert.equal(opened[0].o.codec, "h264"); assert.equal(opened[0].o.blur, 0);
  onAu(Buffer.from([1]), 1);
  opened[0].kf("pli");
  assert.equal(kfs, 1, "a viewer keyframe ask reaches the source");
  meet.emit("rejoined", { reason: "update" });
  onAu(Buffer.from([2]), 2);                       // while it reopens: dropped, not written to the dead port
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(opened.length, 2, "opened again on the new seat");
  assert.equal(kfs, 2, "the new links start at a keyframe");
  onAu(Buffer.from([3]), 3);
  assert.deepEqual(opened[0].got.map((b) => b[0]), [1]);
  assert.deepEqual(opened[1].got.map((b) => b[0]), [3]);
  const st = feed.stats();
  assert.equal(st.reopens, 1); assert.equal(st.dropped, 1); assert.equal(st.aus, 3);
  assert.equal(starts, 1, "the encoder is never restarted for a rejoin"); assert.equal(stops, 0);
  opened[1].kf("pli"); assert.equal(kfs, 3, "the new port keyframe asks reach the source");
  await feed.stop();
  assert.equal(stops, 1); assert.ok(opened[1].closed);
  meet.emit("rejoined", {}); await new Promise((r) => setTimeout(r, 20));
  assert.equal(opened.length, 2, "a stopped feed opens nothing");
});
