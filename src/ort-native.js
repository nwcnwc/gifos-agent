// The explicit-content check's NATIVE runtime (ONNX Runtime's CPU build), without npm install scripts.
//
// Why not a plain (optional) dependency: onnxruntime-node's install step on x86-64 Linux always tries to download GPU
// (CUDA) libraries, and in 1.22.0 it looks for them at a wrong path inside the download, so it throws; npm then drops the
// optional package WITHOUT an error and every x86-64 Linux seat ran the ~3.5x slower WebAssembly build. The CPU build for
// every platform already ships inside the npm tarball. So the SDK fetches that tarball itself the first time a check needs
// it, from the npm registry, checks it byte for byte against its pinned SHA-512 (the registry's own integrity), keeps
// only this machine's platform plus the JS in a cache folder, and loads it from there. No install script runs, nothing
// GPU is ever downloaded.
//
// Order (nativeOrt): an onnxruntime-node the user installed (it resolves from this package) -> the fetched pinned build ->
// '' (the caller runs the WebAssembly build and SAYS so: see xv.js).
import { createRequire } from 'node:module';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';

const require = createRequire(import.meta.url);

// The pinned packages: version, tarball and the registry's integrity (SHA-512 of the .tgz). 1.22.0 = the build NODEXV
// measured (x86 ~90 ms a frame, arm64 ~312 ms).
export const ORT_VERSION = '1.22.0';
export const ORT_PINS = [
  { name: 'onnxruntime-node', url: 'https://registry.npmjs.org/onnxruntime-node/-/onnxruntime-node-1.22.0.tgz',
    integrity: 'sha512-QaAqr7PFekrmEsmu1rpw7OxJYyG+iACjNHoNtQIVt9Oh7st8WDPIIUe6KhF9l35HVJTJd9CV1rePoPmKhSV26g==' },
  { name: 'onnxruntime-common', url: 'https://registry.npmjs.org/onnxruntime-common/-/onnxruntime-common-1.22.0.tgz',
    integrity: 'sha512-vcuaNWgtF2dGQu/EP5P8UI5rEPEYqXG2sPPe5j9lg2TY/biJF8eWklTMwlDO08iuXq48xJo0awqIpK5mPG+IxA==' },
];
// the platforms whose CPU build is in the tarball (32-bit ARM and others are not: they run the WebAssembly build)
export const ORT_PLATFORMS = ['linux/x64', 'linux/arm64', 'darwin/x64', 'darwin/arm64', 'win32/x64', 'win32/arm64'];

export function ortCacheDir(dir) {
  return path.resolve(dir || process.env.GIFOS_ORT_DIR || path.join(process.env.XDG_CACHE_HOME || path.join(os.homedir(), '.cache'), 'gifos-agent', 'ort-' + ORT_VERSION));
}

// An onnxruntime-node the user installed beside this package -> its path, or ''
export function installedOrt() {
  try { const p = require.resolve('onnxruntime-node'); require(p); return p; } catch (e) { return ''; }
}

// Which entries of a package's tarball to keep: onnxruntime-node keeps package.json, dist/ and this platform's bin/ only.
export function keepEntry(pkg, rel, plat = process.platform + '/' + process.arch) {
  if (pkg !== 'onnxruntime-node') return true;
  return rel === 'package.json' || rel.startsWith('dist/') || rel.startsWith('bin/napi-v6/' + plat + '/');
}

// Untar a gzipped npm tarball (ustar + pax long names; regular files only) from a file into dir/, keeping keep(rel).
// Streams: never holds the unpacked tarball in memory (a small board fetches a 93 MB tarball).
export function untarGz(file, dir, keep) {
  return new Promise((ok, bad) => {
    const gz = fs.createReadStream(file).pipe(zlib.createGunzip());
    let buf = Buffer.alloc(0), cur = null, paxPath = null, done = false;
    const root = path.resolve(dir);
    const fail = (e) => { if (!done) { done = true; gz.destroy(); bad(e); } };
    const str = (b, o, n) => { const s = b.subarray(o, o + n); const z = s.indexOf(0); return s.subarray(0, z < 0 ? n : z).toString('utf8'); };
    function header(h) {
      if (h.every((x) => x === 0)) return null;
      const size = parseInt(str(h, 124, 12).trim() || '0', 8);
      const type = String.fromCharCode(h[156] || 48);
      const prefix = str(h, 345, 155), name = str(h, 0, 100);
      return { size, type, name: prefix ? prefix + '/' + name : name };
    }
    function startFile(name, size) {
      const rel = name.replace(/^[^/]+\//, '');   // drop the tarball's top folder ("package/")
      const out = path.resolve(root, rel);
      if (!out.startsWith(root + path.sep)) return fail(new Error('tarball entry outside its folder: ' + name));
      if (!keep(rel)) return { left: size, pad: (512 - (size % 512)) % 512, fd: null };
      fs.mkdirSync(path.dirname(out), { recursive: true });
      return { left: size, pad: (512 - (size % 512)) % 512, fd: fs.openSync(out, 'w') };
    }
    gz.on('data', (chunk) => {
      buf = buf.length ? Buffer.concat([buf, chunk]) : chunk;
      try {
        for (;;) {
          if (cur) {
            if (cur.left > 0) {
              const n = Math.min(cur.left, buf.length);
              if (!n) return;
              if (cur.fd != null) fs.writeSync(cur.fd, buf, 0, n); else if (cur.pax) cur.pax.push(buf.subarray(0, n));
              buf = buf.subarray(n); cur.left -= n;
              if (cur.left > 0) return;
            }
            if (buf.length < cur.pad) return;
            buf = buf.subarray(cur.pad);
            if (cur.fd != null) fs.closeSync(cur.fd);
            if (cur.pax) { const m = /(?:^|\n)\d+ path=([^\n]*)\n/.exec(Buffer.concat(cur.pax).toString('utf8')); paxPath = m ? m[1] : null; }
            cur = null;
          }
          if (buf.length < 512) return;
          const h = header(buf.subarray(0, 512));
          buf = buf.subarray(512);
          if (!h) continue;
          if (h.type === 'x') { cur = { left: h.size, pad: (512 - (h.size % 512)) % 512, fd: null, pax: [] }; continue; }
          const name = paxPath || h.name; paxPath = null;
          if (h.type === '0' || h.type === '\0' || h.type === '7') cur = startFile(name, h.size);
          else cur = { left: h.size, pad: (512 - (h.size % 512)) % 512, fd: null };   // dirs, links, global pax: skipped
          if (done) return;
        }
      } catch (e) { fail(e); }
    });
    gz.on('error', fail);
    gz.on('end', () => { if (!done) { done = true; if (cur && cur.fd != null) fs.closeSync(cur.fd); ok(); } });
  });
}

// Download url to file while hashing it; refuse (and delete) a body that does not match integrity ("sha512-<base64>").
async function fetchChecked(f, url, integrity, file) {
  const r = await f(url);
  if (!r.ok) throw new Error('HTTP ' + r.status + ' for ' + url);
  const [alg, want] = integrity.split('-');
  const h = crypto.createHash(alg);
  const fd = fs.openSync(file, 'w');
  try {
    if (r.body && r.body.getReader) {
      const rd = r.body.getReader();
      for (;;) { const { done, value } = await rd.read(); if (done) break; h.update(value); fs.writeSync(fd, value); }
    } else { const b = Buffer.from(await r.arrayBuffer()); h.update(b); fs.writeSync(fd, b); }
  } finally { fs.closeSync(fd); }
  if (h.digest('base64') !== want) { try { fs.unlinkSync(file); } catch (e) {} throw new Error(path.basename(url) + ' does not match its pinned integrity'); }
}

// The pinned native build in the cache -> the path to require (fetching and checking it the first time), or throws why not.
export async function fetchedOrt(opts = {}) {
  const pins = opts.pins || ORT_PINS;   // opts.pins: TESTS ONLY
  const plat = process.platform + '/' + process.arch;
  if (!ORT_PLATFORMS.includes(plat)) throw new Error('no native ONNX Runtime build for ' + plat);
  const dir = ortCacheDir(opts.dir);
  const mod = path.join(dir, plat.replace('/', '-'), 'node_modules');
  const entry = path.join(mod, 'onnxruntime-node');
  const mark = path.join(mod, '.ok');
  const load = () => { require(entry); return entry; };
  if (fs.existsSync(mark) && fs.readFileSync(mark, 'utf8') === pins.map((p) => p.integrity).join('\n')) return load();
  const f = opts.fetch || globalThis.fetch;
  if (typeof f !== 'function') throw new Error('no fetch to download the native runtime');
  const log = typeof opts.log === 'function' ? opts.log : () => {};
  fs.mkdirSync(dir, { recursive: true });
  const tmp = fs.mkdtempSync(path.join(dir, '.part-'));
  try {
    for (const p of pins) {
      const tgz = path.join(tmp, p.name + '.tgz');
      log('xv runtime: downloading ' + p.name + ' ' + ORT_VERSION + ' (CPU build, checked against its pin)');
      await fetchChecked(f, p.url, p.integrity, tgz);
      await untarGz(tgz, path.join(tmp, 'node_modules', p.name), (rel) => keepEntry(p.name, rel, plat));
      fs.unlinkSync(tgz);
    }
    fs.writeFileSync(path.join(tmp, 'node_modules', '.ok'), pins.map((p) => p.integrity).join('\n'));
    fs.mkdirSync(path.dirname(mod), { recursive: true });
    fs.rmSync(mod, { recursive: true, force: true });
    fs.renameSync(path.join(tmp, 'node_modules'), mod);
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
  return load();
}

// The native runtime for the check: installed, else fetched; { path, how } or { path: '', why }
export async function nativeOrt(opts = {}) {
  const inst = installedOrt();
  if (inst) return { path: inst, how: 'installed' };
  try { return { path: await fetchedOrt(opts), how: 'fetched' }; } catch (e) { return { path: '', why: String((e && e.message) || e) }; }
}
