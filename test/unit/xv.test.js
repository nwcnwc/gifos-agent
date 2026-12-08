// The explicit-content check's model runner (src/xv.js): models fetched by their pin and checked byte for byte, a cached
// copy checked again on every read, a body that does not match refused, a model too big for this computer refused, and
// the test-only hooks. No real model is downloaded: the "models" here are made-up bytes with their own pins.
import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { xvRunner } from '../../src/xv.js';

const sha = (b) => crypto.createHash('sha256').update(b).digest('hex');
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'gifos-xv-test-'));
const bytes = Buffer.from('not really a model, only bytes with a pin');
const pin = { name: 'm.onnx', key: 'm/' + sha(bytes) + '/model.onnx', sha256: sha(bytes), bytes: bytes.length };
const entry = (file) => ({ id: 'm', size: 4, mean: [0, 0, 0], std: [1, 1, 1], labels: ['NSFW', 'SFW'], pos: ['NSFW'], base: 'https://models.example', file });
const fetchOf = (body, seen) => async (url) => { if (seen && String(url).startsWith("https://models.example")) seen.push(url); return { ok: true, status: 200, arrayBuffer: async () => body.buffer.slice(body.byteOffset, body.byteOffset + body.byteLength) }; };

test('a body that does not match its pin is refused, and nothing is cached', async () => {
  const dir = tmp();
  const r = xvRunner({ cacheDir: dir, fetch: fetchOf(Buffer.from('other bytes')), ffmpeg: false });
  await assert.rejects(r.load(entry(pin)), /does not match its pin/);
  assert.equal(fs.readdirSync(dir).length, 0);
  fs.rmSync(dir, { recursive: true });
});

test('a download that fails says so ("download failed")', async () => {
  const r = xvRunner({ cacheDir: tmp(), fetch: async () => ({ ok: false, status: 404 }), ffmpeg: false });
  await assert.rejects(r.load(entry(pin)), /download failed: HTTP 404/);
});

test('a checked body is kept, and a cached copy that no longer matches is fetched again', async () => {
  const dir = tmp(), seen = [];
  const r = xvRunner({ cacheDir: dir, fetch: fetchOf(bytes, seen), ffmpeg: false, runtime: 'auto' });
  // the bytes are not a real model: loading them fails AFTER the pin check, so the copy is kept
  await assert.rejects(r.load(entry(pin)));
  assert.equal(seen.length, 1);
  assert.equal(sha(fs.readFileSync(path.join(dir, pin.sha256))), pin.sha256);
  fs.writeFileSync(path.join(dir, pin.sha256), Buffer.from('tampered on disk'));
  await assert.rejects(r.load(entry(pin)));
  assert.equal(seen.length, 2, 'a cached copy that does not match its pin is never used');
  await r.unload();
  fs.rmSync(dir, { recursive: true });
});

test('a model too big for this computer is refused before any download ("cannot run the video check")', async () => {
  const seen = [];
  const r = xvRunner({ cacheDir: tmp(), fetch: fetchOf(bytes, seen), ffmpeg: false, maxModelBytes: 10 });
  await assert.rejects(r.load(entry(pin)), /cannot run the video check \(not enough memory for m\.onnx\)/);
  assert.equal(seen.length, 0);
});

test('TEST hooks: a forced load failure, and no H.264 decoder without ffmpeg', async () => {
  const r = xvRunner({ cacheDir: tmp(), fetch: fetchOf(bytes), ffmpeg: false, test: { failLoad: true } });
  await assert.rejects(r.load(entry(pin)), /forced load failure/);
  assert.equal(r.decodeH264, undefined);
});

test('the gifos.tv thumbnail: a keyframe as a 640x360 still (cover) and that still as a JPEG under the size limit; none without ffmpeg', { skip: !fs.existsSync('/usr/bin/ffmpeg') && 'no ffmpeg' }, async () => {
  const { spawnSync } = await import('node:child_process');
  // a 4:3 keyframe (cover crops it to 16:9)
  const k = spawnSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-f', 'lavfi', '-i', 'testsrc2=size=320x240:rate=1', '-frames:v', '1', '-c:v', 'libx264', '-profile:v', 'baseline', '-f', 'h264', 'pipe:1']).stdout;
  assert.ok(k.length > 100);
  const r = xvRunner({ cacheDir: tmp(), fetch: fetchOf(bytes) });
  const px = await r.stillH264(new Uint8Array(k), 640, 360);
  assert.equal(px.length, 640 * 360 * 4);
  const j = await r.jpeg(px, 640, 360, 240 * 1024);
  assert.ok(j[0] === 0xff && j[1] === 0xd8 && j.length < 240 * 1024, 'a JPEG under 240 KB');
  // baseline (SOF0), three components, 640x360: what gifos.tv's thumbnail check takes
  const b = Buffer.from(j), sof = b.indexOf(Buffer.from([0xff, 0xc0]));
  assert.ok(sof > 0 && b.readUInt16BE(sof + 5) === 360 && b.readUInt16BE(sof + 7) === 640 && b[sof + 9] === 3);
  await assert.rejects(r.stillH264(new Uint8Array(10), 640, 360), /no picture yet/);
  assert.equal(xvRunner({ cacheDir: tmp(), fetch: fetchOf(bytes), ffmpeg: false }).stillH264, undefined);
});
