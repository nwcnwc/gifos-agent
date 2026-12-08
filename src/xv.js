// The explicit-content check's MODEL RUNNER for a seat with no browser (the GifOS core's opts.media.xv; its rules, chain and
// decisions are the core's own: js/core/ports/xv.js over js/gifos-explicit.js). It does three things and nothing else:
//   load(entry)  fetch the model the core names by its pin (entry.file: key, sha256, bytes, parts), check every byte against
//                that SHA-256, keep the checked copy in a cache folder (checked again on every read), load it, and say which
//                bytes it loaded ({ ms, loadMs, sha256 }). A body that does not match is refused ("does not match its pin").
//   run(id, rgba) score one RGBA frame (entry.size x entry.size) -> { p: softmax of the class logits, ms }.
//   unload()     drop every model: the thread that holds them ends, and its memory with it.
//   decodeH264(annexB, size)  (only where ffmpeg is installed) one H.264 keyframe -> RGBA size x size, stretched as a page
//                stretches a frame to the model's input.
//   stillH264(annexB, w, h), jpeg(rgba, w, h, maxBytes)  (ffmpeg too) the gifos.tv thumbnail: a keyframe as a w x h still
//                (cover, centre crop) and that still as a JPEG; the core checks the still before it is uploaded.
// Frames and scores never leave this computer. The only request is the model download from the GifOS model host.
//
// RUNTIME: ONNX Runtime's native CPU build (Linux x64/arm64, macOS, Windows: an onnxruntime-node the user installed, else the
// pinned npm build fetched and checked by src/ort-native.js, never through its GPU-fetching install script), on one thread,
// in a worker thread so a look never stalls the meeting's sound and pictures. Where there is none (32-bit ARM, no registry)
// the same ONNX Runtime Web build a browser runs, downloaded and checked by its own pins (video.json "runtime"), and the
// seat SAYS so (a log line and one process warning). Measured (NODEXV 12-05): x86 the native build is ~3.5x faster and uses
// about a third of the memory.
import { Worker } from 'node:worker_threads';
import { createRequire } from 'node:module';
import { spawn, spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { nativeOrt } from './ort-native.js';

const require = createRequire(import.meta.url);

function workerMain() {
  const { parentPort, workerData } = require('worker_threads');
  let ort = null;
  const models = new Map();   // id -> { s, size, mean, std }
  let queue = Promise.resolve();   // one inference at a time
  const post = (m) => parentPort.postMessage(m);
  function boot() {
    if (ort) return;
    if (workerData.native) {
      ort = require(workerData.native);
      return;
    }
    // ONNX Runtime Web from the checked bytes, one thread, as a page's worker runs it
    const fs = require('fs');
    const mod = { exports: {} };
    new Function('module', 'exports', fs.readFileSync(workerData.web.js, 'utf8'))(mod, mod.exports);
    ort = mod.exports.InferenceSession ? mod.exports : globalThis.ort;
    ort.env.wasm.numThreads = 1; ort.env.wasm.proxy = false; ort.env.logLevel = 'error';
    ort.env.wasm.wasmBinary = fs.readFileSync(workerData.web.wasm);
    ort.env.wasm.wasmPaths = { mjs: require('url').pathToFileURL(workerData.web.mjs).href };
  }
  function tensorOf(m, buf) {
    const n = m.size * m.size, src = new Uint8Array(buf), x = new Float32Array(n * 3);
    const [m0, m1, m2] = m.mean, [s0, s1, s2] = m.std;
    for (let i = 0, j = 0; i < n; i++, j += 4) {
      x[i] = (src[j] / 255 - m0) / s0;
      x[n + i] = (src[j + 1] / 255 - m1) / s1;
      x[2 * n + i] = (src[j + 2] / 255 - m2) / s2;
    }
    return new ort.Tensor('float32', x, [1, 3, m.size, m.size]);
  }
  async function infer(m, buf) {
    const out = await m.s.run({ [m.s.inputNames[0]]: tensorOf(m, buf) });
    const y = Array.from(out[m.s.outputNames[0]].data);
    let mx = -Infinity; for (const v of y) if (v > mx) mx = v;
    const e = y.map((v) => Math.exp(v - mx)); const s = e.reduce((a, b) => a + b, 0);
    return e.map((v) => v / s);
  }
  parentPort.on('message', (m) => {
    queue = queue.then(async () => {
      try {
        if (m.op === 'model') {
          boot();
          const t0 = performance.now();
          const opt = workerData.native ? { executionProviders: ['cpu'], graphOptimizationLevel: 'all', intraOpNumThreads: 1, interOpNumThreads: 1 } : { executionProviders: ['wasm'], graphOptimizationLevel: 'all' };
          const s = await ort.InferenceSession.create(new Uint8Array(m.bytes), opt);
          const md = { s, size: m.size, mean: m.mean, std: m.std };
          const t1 = performance.now();
          await infer(md, new Uint8Array(m.size * m.size * 4).buffer);   // one warm-up pass, timed: what a frame costs
          models.set(m.id, md);
          post({ op: 'model', seq: m.seq, ms: Math.round(performance.now() - t1), loadMs: Math.round(t1 - t0) });
        } else if (m.op === 'run') {
          const md = models.get(m.id);
          if (!md) throw new Error('not loaded: ' + m.id);
          const t0 = performance.now();
          const p = await infer(md, m.buf);
          post({ op: 'scores', seq: m.seq, p, ms: Math.round((performance.now() - t0) * 10) / 10 });
        } else if (m.op === 'release') {
          for (const md of models.values()) { try { await md.s.release(); } catch (e) {} }
          models.clear();
          post({ op: 'released', seq: m.seq });
        }
      } catch (e) { post({ op: 'error', seq: m.seq, error: String((e && e.message) || e) }); }
    });
  });
}

let warnedWeb = false;   // one process warning per process, however many seats
function hasFfmpeg(bin) {
  try { return spawnSync(bin, ['-hide_banner', '-version'], { stdio: 'ignore', timeout: 10000 }).status === 0; } catch (e) { return false; }
}
const sha = (b) => crypto.createHash('sha256').update(b).digest('hex');

// xvRunner(opts) -> the runner the core takes as opts.media.xv (or the SDK's core child reaches over its channel).
//   opts.cacheDir  where checked models are kept (default <os cache>/gifos-agent/xv); opts.runtime 'auto' | 'native' | 'web'
//                  (or GIFOS_XV_RUNTIME=web); opts.ortDir where the fetched native runtime is kept (src/ort-native.js)
//   opts.maxModelBytes  the largest model file this computer loads (default: what fits in half its memory)
//   opts.ffmpeg    the ffmpeg to decode an H.264 camera's keyframes with (default 'ffmpeg' on PATH; false: none)
//   opts.fetch     a fetch (tests); opts.log(line)
//   opts.test      TESTS ONLY, never a real picture: { score(id) -> number | null } puts that explicit score on every frame of
//                  model id (a forced trip); { failLoad: true } makes every model fail to load (a forced can't-check)
// ffmpeg with bytes in and bytes out (no file, no network: input and output are pipes)
function ffmpegPipe(bin, args, input) {
  return new Promise((ok, bad) => {
    const p = spawn(bin, ['-hide_banner', '-loglevel', 'error'].concat(args), { stdio: ['pipe', 'pipe', 'ignore'] });
    const parts = [];
    p.stdout.on('data', (d) => parts.push(d));
    p.on('error', (e) => bad(e));
    p.on('close', () => ok(Buffer.concat(parts)));
    p.stdin.on('error', () => {});
    p.stdin.end(Buffer.from(input.buffer ? new Uint8Array(input.buffer, input.byteOffset, input.byteLength) : input));
  });
}

export function xvRunner(opts = {}) {
  const cacheDir = path.resolve(opts.cacheDir || path.join(process.env.XDG_CACHE_HOME || path.join(os.homedir(), '.cache'), 'gifos-agent', 'xv'));
  const f = opts.fetch || globalThis.fetch;
  const log = typeof opts.log === 'function' ? opts.log : () => {};
  const test = opts.test || null;
  let native = null, nativeWhy = '';   // resolved at the first check (a fetch may be needed): a path, or '' and the reason
  async function pickRuntime() {
    if (native !== null) return;
    if (opts.runtime === 'web' || (opts.runtime !== 'native' && process.env.GIFOS_XV_RUNTIME === 'web')) { native = ''; nativeWhy = 'the WebAssembly runtime was asked for'; return; }
    const r = await nativeOrt({ dir: opts.ortDir, fetch: f, log });
    if (r.path) { native = r.path; log('xv runtime: native ONNX Runtime (' + r.how + ')'); return; }
    if (opts.runtime === 'native') throw new Error('this device cannot run the video check: no native ONNX Runtime (' + r.why + ')');
    native = ''; nativeWhy = r.why;
    const say = 'GifOS agent: the native ONNX Runtime is not available here (' + r.why + '); the explicit-video check runs on the slower WebAssembly build';
    log('xv runtime: ' + say);
    if (!warnedWeb) { warnedWeb = true; try { process.emitWarning(say, 'GifOSAgentWarning'); } catch (e) {} }
  }
  // A SMALL BOARD: a model whose loaded size would not fit this computer is refused (the core reads "cannot run the video
  // check": it holds the picture where a check is required) instead of the board running out of memory and the whole seat
  // dying. Loaded, a model takes about LOAD_FACTOR times its file (measured: the 90 MB confirming model ~450 MB resident);
  // it must fit in half the machine's memory. opts.maxModelBytes overrides the limit.
  const LOAD_FACTOR = 5;
  const maxModelBytes = opts.maxModelBytes != null ? +opts.maxModelBytes : os.totalmem() / 2 / LOAD_FACTOR;
  const ffmpeg = opts.ffmpeg === false ? '' : (opts.ffmpeg || 'ffmpeg');
  const canH264 = !!ffmpeg && hasFfmpeg(ffmpeg);
  const runFfmpeg = (args, input) => ffmpegPipe(ffmpeg, args, input);
  let w = null, wReady = null, seq = 0;
  const waiting = new Map(), labels = new Map();
  const loaded = new Map();   // id -> { ms, loadMs, sha256 }

  // One pinned file: the cached copy when it still matches its pin, else a download checked before it is kept or used.
  async function pinned(base, pin, name) {
    const file = path.join(cacheDir, pin.sha256);
    try {
      const b = fs.readFileSync(file);
      if (b.length === pin.bytes && sha(b) === pin.sha256) return b;
    } catch (e) {}
    const r = await f(base.replace(/\/+$/, '') + '/' + pin.key);
    if (!r.ok) throw new Error('download failed: HTTP ' + r.status + ' for ' + name);
    const b = Buffer.from(await r.arrayBuffer());
    if (sha(b) !== pin.sha256) throw new Error('download failed: ' + name + ' does not match its pin');
    try { fs.mkdirSync(cacheDir, { recursive: true }); fs.writeFileSync(file + '.part', b); fs.renameSync(file + '.part', file); } catch (e) {}
    return b;
  }
  async function pinnedFile(base, file) {
    if (!file.parts) return pinned(base, file, file.name);
    const bufs = await Promise.all(file.parts.map((p, i) => pinned(base, p, file.name + '.part' + i)));
    const b = Buffer.concat(bufs);
    if (b.length !== file.bytes) throw new Error('download failed: ' + file.name + ' parts do not add up to its size');
    if (sha(b) !== file.sha256) throw new Error('download failed: ' + file.name + ' does not match its pin');
    return b;
  }
  // the web runtime's three files, checked, as files (its glue is loaded by path)
  async function webRuntime(base, rt) {
    const out = {};
    for (const k of ['js', 'wasm', 'mjs']) {
      await pinned(base, rt[k], rt[k].name);
      const p = path.join(cacheDir, rt[k].sha256);
      if (k === 'mjs') { const m = p + '.mjs'; if (!fs.existsSync(m)) fs.copyFileSync(p, m); out[k] = m; } else out[k] = p;
    }
    return out;
  }
  function ask(msg, transfer) {
    return new Promise((ok, bad) => {
      const s = ++seq;
      waiting.set(s, { ok, bad });
      w.postMessage(Object.assign({ seq: s }, msg), transfer || []);
    });
  }
  async function thread(entry) {
    if (wReady) return wReady;
    wReady = (async () => {
      await pickRuntime();
      let data;
      if (native) data = { native };
      else {
        try { data = { web: await webRuntime(entry.base, entry.runtime || {}) }; } catch (e) {
          throw new Error(String((e && e.message) || e) + ' (and no native ONNX Runtime: ' + nativeWhy + ')');
        }
      }
      w = new Worker('(' + workerMain.toString() + ')()', { eval: true, workerData: data });
      w.on('message', (m) => { const cb = waiting.get(m.seq); if (!cb) return; waiting.delete(m.seq); if (m.op === 'error') cb.bad(new Error(m.error)); else cb.ok(m); });
      const dead = (why) => { for (const cb of waiting.values()) cb.bad(new Error(why)); waiting.clear(); w = null; wReady = null; loaded.clear(); };
      w.on('error', (e) => dead('check failed: ' + String((e && e.message) || e)));
      w.on('exit', () => dead('check stopped'));
      log('xv runner ' + (native ? 'native' : 'web') + ' thread up');
    })();
    wReady.catch(() => { wReady = null; });
    return wReady;
  }
  return {
    get runtime() { return native === null ? 'unknown' : native ? 'native' : 'web'; },
    async load(entry) {
      if (test && test.failLoad) throw new Error('download failed: forced load failure (test)');
      if (loaded.has(entry.id)) return loaded.get(entry.id);
      if (entry.file && entry.file.bytes > maxModelBytes) throw new Error('this device cannot run the video check (not enough memory for ' + entry.file.name + ')');
      const bytes = await pinnedFile(entry.base, entry.file);
      await thread(entry);
      const u8 = new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength).slice();
      const r = await ask({ op: 'model', id: entry.id, bytes: u8.buffer, size: entry.size, mean: entry.mean, std: entry.std }, [u8.buffer]);
      labels.set(entry.id, { labels: entry.labels || [], pos: entry.pos || [] });
      const out = { ms: r.ms, loadMs: r.loadMs, sha256: entry.file.sha256 };
      loaded.set(entry.id, out);
      return out;
    },
    async run(id, rgba) {
      if (!w) throw new Error('check stopped');
      const u8 = rgba instanceof Uint8Array || rgba instanceof Uint8ClampedArray ? new Uint8Array(rgba.buffer, rgba.byteOffset, rgba.byteLength).slice() : new Uint8Array(rgba);
      const r = await ask({ op: 'run', id, buf: u8.buffer }, [u8.buffer]);
      const forced = test && typeof test.score === 'function' ? test.score(id) : null;
      if (forced != null) {
        // TESTS ONLY: this explicit score on the frame, spread over the model's own classes (the first explicit class
        // carries it, the first other class the rest)
        const L = labels.get(id) || { labels: [], pos: [] }, p = L.labels.map(() => 0);
        const hot = L.labels.findIndex((k) => L.pos.includes(k)), cold = L.labels.findIndex((k) => !L.pos.includes(k));
        if (hot >= 0) p[hot] = forced;
        if (cold >= 0) p[cold] = 1 - forced;
        return { p, ms: r.ms };
      }
      return { p: r.p, ms: r.ms };
    },
    async unload() {
      const t = w;
      if (!t) return;
      try { await Promise.race([ask({ op: 'release' }), new Promise((res) => setTimeout(res, 2000))]); } catch (e) {}
      try { await t.terminate(); } catch (e) {}
      w = null; wReady = null; loaded.clear();
      log('xv runner unloaded');
    },
    // the gifos.tv thumbnail (the core's ports/xv.js still): one keyframe -> RGBA w x h, scaled to cover and cropped to the centre
    stillH264: canH264 ? (annexB, w, h) => runFfmpeg(['-f', 'h264', '-i', 'pipe:0', '-frames:v', '1',
      '-vf', 'scale=' + w + ':' + h + ':force_original_aspect_ratio=increase:flags=area,crop=' + w + ':' + h, '-pix_fmt', 'rgba', '-f', 'rawvideo', 'pipe:1'],
    annexB).then((b) => { if (b.length < w * h * 4) throw new Error('no picture yet'); return new Uint8Array(b.subarray(0, w * h * 4)); }) : undefined,
    // RGBA w x h -> a baseline JPEG (4:2:0) of at most maxBytes, at the best of a few qualities that fits
    jpeg: canH264 ? async (rgba, w, h, maxBytes) => {
      let out = null;
      for (const q of [3, 5, 8, 12]) {
        out = await runFfmpeg(['-f', 'rawvideo', '-pix_fmt', 'rgba', '-s', w + 'x' + h, '-i', 'pipe:0', '-frames:v', '1', '-pix_fmt', 'yuvj420p', '-q:v', String(q), '-f', 'mjpeg', 'pipe:1'], rgba);
        if (!maxBytes || out.length <= maxBytes) break;
      }
      if (!out || !out.length) throw new Error('the thumbnail could not be made');
      return new Uint8Array(out);
    } : undefined,
    decodeH264: canH264 ? (annexB, size) => new Promise((ok, bad) => {
      const n = size * size * 4;
      const p = spawn(ffmpeg, ['-hide_banner', '-loglevel', 'error', '-f', 'h264', '-i', 'pipe:0', '-frames:v', '1',
        '-vf', 'scale=' + size + ':' + size + ':flags=area', '-pix_fmt', 'rgba', '-f', 'rawvideo', 'pipe:1'], { stdio: ['pipe', 'pipe', 'ignore'] });
      const parts = [];
      let got = 0;
      p.stdout.on('data', (d) => { parts.push(d); got += d.length; });
      p.on('error', (e) => bad(e));
      p.on('close', () => { if (got < n) bad(new Error('no picture to check')); else ok(new Uint8Array(Buffer.concat(parts).subarray(0, n))); });
      p.stdin.on('error', () => {});
      p.stdin.end(Buffer.from(annexB.buffer ? new Uint8Array(annexB.buffer, annexB.byteOffset, annexB.byteLength) : annexB));
    }) : undefined,
  };
}
