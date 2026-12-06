// src/ort-native.js: the native ONNX Runtime the explicit-content check loads, fetched from the npm registry by its pinned
// integrity, never through the package's install script. These tests build small gzipped tarballs in memory and serve them
// through a fake fetch: nothing touches the network.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { fetchedOrt, keepEntry, untarGz, ORT_PINS, ORT_PLATFORMS } from '../../src/ort-native.js';

// one ustar header block
function hdr(name, size, type = '0') {
  const h = Buffer.alloc(512);
  h.write(name.slice(0, 100), 0, 'utf8');
  h.write('0000644\0', 100); h.write('0000000\0', 108); h.write('0000000\0', 116);
  h.write(size.toString(8).padStart(11, '0') + '\0', 124);
  h.write('00000000000\0', 136);
  h.write('        ', 148);
  h.write(type, 156);
  h.write('ustar\0' + '00', 257);
  let sum = 0; for (const b of h) sum += b;
  h.write(sum.toString(8).padStart(6, '0') + '\0 ', 148);
  return h;
}
const pad = (n) => Buffer.alloc((512 - (n % 512)) % 512);
// files: [[name, content]]; a name over 100 bytes goes through a pax 'x' header, as npm writes it
function tgz(files) {
  const parts = [];
  for (const [name, body] of files) {
    const b = Buffer.from(body);
    if (name.length > 100) {
      const rec = ' path=' + name + '\n';   // a pax record is "<len> path=<name>\n", <len> counting its own digits
      let len = rec.length; while (String(len).length + rec.length !== len) len = String(len).length + rec.length;
      const pax = Buffer.from(len + rec);
      parts.push(hdr('PaxHeader', pax.length, 'x'), pax, pad(pax.length));
    }
    parts.push(hdr(name.slice(0, 100), b.length), b, pad(b.length));
  }
  parts.push(Buffer.alloc(1024));
  return zlib.gzipSync(Buffer.concat(parts));
}
const integrity = (b) => 'sha512-' + crypto.createHash('sha512').update(b).digest('base64');
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'ort-native-test-'));
const fakeFetch = (map) => async (url) => (map[url] ? { ok: true, status: 200, arrayBuffer: async () => map[url] } : { ok: false, status: 404 });

test('keepEntry keeps package.json, dist and only this platform\'s binaries of onnxruntime-node', () => {
  assert.equal(keepEntry('onnxruntime-node', 'package.json', 'linux/x64'), true);
  assert.equal(keepEntry('onnxruntime-node', 'dist/index.js', 'linux/x64'), true);
  assert.equal(keepEntry('onnxruntime-node', 'bin/napi-v6/linux/x64/onnxruntime_binding.node', 'linux/x64'), true);
  assert.equal(keepEntry('onnxruntime-node', 'bin/napi-v6/linux/arm64/onnxruntime_binding.node', 'linux/x64'), false);
  assert.equal(keepEntry('onnxruntime-node', 'bin/napi-v6/win32/x64/DirectML.dll', 'linux/x64'), false);
  assert.equal(keepEntry('onnxruntime-node', 'script/install.js', 'linux/x64'), false);
  assert.equal(keepEntry('onnxruntime-common', 'dist/cjs/index.js', 'linux/x64'), true);
  assert.ok(ORT_PLATFORMS.includes('linux/x64') && ORT_PLATFORMS.includes('linux/arm64'));
  assert.equal(ORT_PINS.length, 2);
  for (const p of ORT_PINS) assert.match(p.integrity, /^sha512-/);
});

test('untarGz writes kept files (pax long names too) and skips the rest', async () => {
  const d = tmp(), f = path.join(d, 'a.tgz'), out = path.join(d, 'out');
  const long = 'package/dist/' + 'x'.repeat(120) + '.js';
  fs.writeFileSync(f, tgz([['package/package.json', '{"main":"dist/index.js"}'], ['package/dist/index.js', 'module.exports = 7;'],
    [long, 'long'], ['package/script/install.js', 'throw 1'], ['package/bin/napi-v6/other/arch/x.node', 'no']]));
  await untarGz(f, out, (rel) => keepEntry('onnxruntime-node', rel, 'linux/x64'));
  assert.equal(fs.readFileSync(path.join(out, 'dist/index.js'), 'utf8'), 'module.exports = 7;');
  assert.equal(fs.readFileSync(path.join(out, long.replace('package/', '')), 'utf8'), 'long');
  assert.equal(fs.existsSync(path.join(out, 'script/install.js')), false);
  assert.equal(fs.existsSync(path.join(out, 'bin')), false);
  fs.rmSync(d, { recursive: true, force: true });
});

test('untarGz refuses an entry that would land outside its folder', async () => {
  const d = tmp(), f = path.join(d, 'a.tgz');
  fs.writeFileSync(f, tgz([['package/../../evil.js', 'x']]));
  await assert.rejects(untarGz(f, path.join(d, 'out'), () => true), /outside its folder/);
  assert.equal(fs.existsSync(path.join(d, 'evil.js')), false);
  fs.rmSync(d, { recursive: true, force: true });
});

test('fetchedOrt fetches both pinned tarballs, checks them, loads the package, and reuses the cache', async () => {
  const d = tmp();
  const node = tgz([['package/package.json', '{"name":"onnxruntime-node","main":"dist/index.js"}'],
    ['package/dist/index.js', 'module.exports = { common: require("onnxruntime-common").v };']]);
  const common = tgz([['package/package.json', '{"name":"onnxruntime-common","main":"index.js"}'], ['package/index.js', 'exports.v = 42;']]);
  const pins = [{ name: 'onnxruntime-node', url: 'https://r/n.tgz', integrity: integrity(node) },
    { name: 'onnxruntime-common', url: 'https://r/c.tgz', integrity: integrity(common) }];
  let calls = 0;
  const f = async (u) => { calls++; return fakeFetch({ 'https://r/n.tgz': node, 'https://r/c.tgz': common })(u); };
  const p = await fetchedOrt({ dir: d, fetch: f, pins });
  const { createRequire } = await import('node:module');
  assert.equal(createRequire(import.meta.url)(p).common, 42);
  assert.equal(calls, 2);
  await fetchedOrt({ dir: d, fetch: f, pins });
  assert.equal(calls, 2, 'the checked cache is reused, no second download');
  assert.deepEqual(fs.readdirSync(d).filter((x) => x.startsWith('.part-')), [], 'no partial folder left behind');
  fs.rmSync(d, { recursive: true, force: true });
});

test('fetchedOrt refuses a tarball that does not match its pinned integrity and keeps nothing', async () => {
  const d = tmp();
  const good = tgz([['package/package.json', '{}']]), bad = tgz([['package/package.json', '{"evil":1}']]);
  const pins = [{ name: 'onnxruntime-node', url: 'https://r/n.tgz', integrity: integrity(good) }];
  await assert.rejects(fetchedOrt({ dir: d, fetch: fakeFetch({ 'https://r/n.tgz': bad }), pins }), /does not match its pinned integrity/);
  const plat = process.platform + '-' + process.arch;
  assert.equal(fs.existsSync(path.join(d, plat)), false);
  assert.deepEqual(fs.readdirSync(d).filter((x) => x.startsWith('.part-')), []);
  fs.rmSync(d, { recursive: true, force: true });
});

test('fetchedOrt says why when the registry cannot be reached', async () => {
  const d = tmp();
  await assert.rejects(fetchedOrt({ dir: d, fetch: fakeFetch({}), pins: [{ name: 'onnxruntime-node', url: 'https://r/n.tgz', integrity: 'sha512-AAAA' }] }), /HTTP 404/);
  fs.rmSync(d, { recursive: true, force: true });
});
