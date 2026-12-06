// src/h264.js: the access-unit cutter for an encoder's byte stream, and the file source's keyframe jump.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { accessUnits, h264File } from '../../src/h264.js';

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
