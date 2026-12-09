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

test("pipeCamera: one camera handle for the feed's life; a rejoin (the Meeting reopens the camera) asks the source for a keyframe, never restarts it, and pictures off the air are dropped", async () => {
  const opened = [];
  let live = true, reopenFn = null;
  const meet = {
    video: { out: { open: async (o) => { const c = { o, got: [], closed: false, kf: null, get live() { return live; }, write(au) { if (!live) return false; c.got.push(au); return true; }, onKeyframe(fn) { c.kf = fn; return () => { c.kf = null; }; }, onReopen(fn) { reopenFn = fn; return () => { reopenFn = null; }; }, close: async () => { c.closed = true; } }; opened.push(c); return c; } } },
  };
  let onAu = null, starts = 0, stops = 0, kfs = 0;
  const source = { start(f) { starts++; onAu = f; }, keyframe() { kfs++; return true; }, stop() { stops++; } };
  const feed = await pipeCamera(meet, source);
  assert.equal(opened.length, 1); assert.equal(opened[0].o.codec, "h264"); assert.equal(opened[0].o.blur, 0);
  onAu(Buffer.from([1]), 1);
  opened[0].kf("pli");
  assert.equal(kfs, 1, "a viewer keyframe ask reaches the source");
  live = false;                                    // the seat is moving to a new core
  onAu(Buffer.from([2]), 2);                       // off the air: dropped
  assert.equal(feed.stats().live, false);
  live = true; reopenFn({ port: "camera:2" });     // the Meeting opened it again on the seat that came back
  assert.equal(kfs, 2, "the new links start at a keyframe");
  onAu(Buffer.from([3]), 3);
  assert.equal(opened.length, 1, "pipeCamera never opens a second camera: the handle follows the seat");
  assert.deepEqual(opened[0].got.map((b) => b[0]), [1, 3]);
  const st = feed.stats();
  assert.equal(st.reopens, 1); assert.equal(st.dropped, 1); assert.equal(st.aus, 3); assert.equal(st.sent, 2); assert.equal(st.live, true);
  assert.equal(starts, 1, "the encoder is never restarted for a rejoin"); assert.equal(stops, 0);
  await feed.stop();
  assert.equal(stops, 1); assert.ok(opened[0].closed);
  assert.equal(reopenFn, null, "a stopped feed hears no more reopens");
});
