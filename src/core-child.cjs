// The core's own process (docs/core-trust.md). The SDK starts it under Node's permission model (no file writes, no
// child processes, no workers, no addons; file reads only of this package's dependency folder), with an empty
// environment and no stdin/stdout of the parent. It is handed the core's files AFTER the SDK checked GifOS's signature
// and every file's hash, runs the site's Node host from them (nothing is fetched for running here), and carries the
// gifosAgent contract over the IPC channel as plain JSON:
//   parent -> child  { t: 'file', rel, text } (one per signed file, before start)   { t: 'start', url, origin, cfg, storage }
//                    { t: 'call', id, name, args }   { t: 'close' }
//   child -> parent  { t: 'ready' }  { t: 'ev', type, data }  { t: 'reply', id, r }  { t: 'store', k, v }  { t: 'log', a }
//                    { t: 'fail', error }  { t: 'closed' }
//                    { t: 'reload', info: { reason, url, latest? }, session }   the core asked for its one reload (js/core/node.js
//                    RELOAD): its participant left with the reload mark and stopped; the parent starts the seat again (an
//                    update, a freeze resume, too old for the relay) or ends it (the door). session: the tab's sessionStorage.
'use strict';
const vm = require('vm');
// The one variable the parent sets (transport-core.js SMALL BOARDS) was read by glibc as this process started: the core
// sees an empty environment.
delete process.env.MALLOC_ARENA_MAX;

const send = (m) => { try { if (process.connected) process.send(m); } catch (e) {} };
const plain = (x) => { try { return x === undefined ? undefined : JSON.parse(JSON.stringify(x)); } catch (e) { return undefined; } };

// The host may load these modules only: vm (the participant's own context), crypto (WebCrypto: the core's keys and
// signatures), os (the CPU count a page reports as navigator.hardwareConcurrency) and, when the SDK handed it the VP8
// build, worker_threads (the boxed Worker below: the encoder's thread). It reads no files for a site on the web, and a
// module it is not given throws by name.
const ALLOWED = { vm: 1, crypto: 1, os: 1 };
let workers = null, armThreads = null;
function hostRequire(id) {
  const m = String(id).replace(/^node:/, '');
  if (ALLOWED[m]) return require(m);
  if (m === 'worker_threads' && workers) return workers;
  throw new Error('The GifOS core host may not load ' + id + '.');
}

// Signals: Node's permission model does not cover them, so the core gets no way to signal another process.
process.kill = () => { throw new Error('The GifOS core may not signal processes.'); };
try { process._kill = undefined; } catch (e) {}

// THREADS (docs/core-trust.md). The VP8 encoder runs in a worker thread, so the SDK starts this process with
// --allow-worker when it hands the VP8 build. Node's permission model holds a worker only when it inherits this
// process's flags: a worker started with its own execArgv runs unconfined, and a worker's process.kill is its own.
// So the real Worker never reaches the core: before anything of the core runs, worker_threads.Worker (the builtin's
// one exports object, which require, process.getBuiltinModule and import() all read) is replaced, for good, by a
// boxed one. It takes only the core's own code as text, starts it under core-worker.cjs with this process's flags,
// and passes the core's workerData through, nothing else. Without --allow-worker no thread starts either way.
const BOOT = require('path').join(__dirname, 'core-worker.cjs');
(function sealThreads() {
  const wt = require('worker_threads');
  const RealWorker = wt.Worker;
  const { EventEmitter } = require('events');
  let libav = '';
  class Worker extends EventEmitter {
    constructor(code, o) {
      super();
      if (!libav) throw new Error('The GifOS core may start a thread only for the VP8 build the SDK handed it.');
      if (typeof code !== 'string' || !(o && o.eval)) throw new Error('The GifOS core may start a thread only from its own code, as text.');
      const w = new RealWorker(BOOT, { workerData: { code, data: o.workerData, libav }, env: {}, stdin: false });
      // the real worker stays in this closure: the core holds only these methods
      for (const ev of ['message', 'messageerror', 'error', 'online', 'exit']) w.on(ev, (a) => this.emit(ev, a));
      this.postMessage = (msg, transfer) => w.postMessage(msg, transfer);
      this.terminate = () => w.terminate();
      this.ref = () => w.ref();
      this.unref = () => w.unref();
      Object.defineProperty(this, 'threadId', { value: w.threadId, enumerable: true });
    }
  }
  Object.defineProperty(wt, 'Worker', { value: Worker, writable: false, configurable: false, enumerable: true });
  const M = require('module');
  M.syncBuiltinESMExports();
  // module.register starts Node's loader-hooks thread with a fresh, unsealed worker_threads: sealed too (the core
  // loads no code at run time and uses no loader hooks)
  Object.defineProperty(M, 'register', { value: () => { throw new Error('The GifOS core may not register module hooks.'); }, writable: false, configurable: false });
  armThreads = (file) => { libav = String(file); workers = Object.freeze({ Worker, isMainThread: true }); };
})();

let m = null, closed = false;
// The core's signed files, as the parent hands them over (each one checked against GifOS's signed list there). Kept only
// until the site is loaded: the host keeps its own copy of what it runs, and a second one would sit here for the
// seat's life (several MB on a 512 MB camera board).
let coreFiles = Object.create(null), started = false;
// THE ENCODED CAMERA. The parent reads the encoder (a pipe or a file: this process may do neither) and sends each access
// unit as { t: 'au', b: base64, ms }; the source is the core's own (createMeeting camera({ codec: 'h264' })), and its
// track is this seat's camera through the agent contract's video.out.open, so the room's camera rules hold for it as for
// anyone's. A viewer's keyframe ask comes back to the parent as the event camera.keyframe.
let cam = null;
async function camOpen(args) {
  if (!m || typeof m.camera !== 'function') return { ok: false, error: "This site's GifOS core has no H.264 camera." };
  const a = m.agent();
  if (!a) return { ok: false, error: 'The meeting has no agent API yet.' };
  camClose();
  let src;
  try { src = m.camera({ codec: 'h264' }); } catch (e) { return { ok: false, error: String((e && e.message) || e) }; }
  const r = await a.call('video.out.open', { track: src.track, blur: args && (args.blur === 0 || args.blur === 1 || args.blur === 2) ? args.blur : 0 });
  if (!r || r.ok === false) { src.close(); return r || { ok: false, error: 'The camera could not start.' }; }
  cam = { src, port: r.port };
  src.onKeyframe((why) => send({ t: 'ev', type: 'camera.keyframe', data: { why: String(why || 'pli') } }));
  // The send ladder's step for this camera (the core's adapt): { maxBitrate, maxFramerate, scaleDown }; a source that can change its rate does.
  if (typeof src.onTune === 'function') src.onTune((p) => send({ t: 'ev', type: 'camera.tune', data: { maxBitrate: +p.maxBitrate || 0, maxFramerate: +p.maxFramerate || 0, scaleDown: +p.scaleDown || 1 } }));
  return { ok: true, port: r.port, blur: r.blur };
}
function camClose() {
  if (!cam) return;
  const c = cam; cam = null;
  try { const a = m && m.agent(); if (a) a.call('video.out.close', { port: c.port }).catch(() => {}); } catch (e) {}
  c.src.close();
}
function camAu(msg) {
  if (!cam || typeof msg.b !== 'string' || msg.b.length > 4 * 1024 * 1024) return;
  cam.src.write(Buffer.from(msg.b, 'base64'), typeof msg.ms === 'number' ? msg.ms : undefined);
}

// The Node media plane's codecs, from the files the SDK resolved (the only folders this process may read), handed to
// the host as gifos meet.js --core-media hands them: the host's require loads builtins only, so it cannot load them.
//   Opus + opusNative: opusscript and its own wasm module (voice and ears);
//   libav + libavModule: the VP8 build's path (the encoder thread loads it there) and that file already required here
//   (the decoders), only when the site has a Node video port: camera, packing and forwarding of pictures.
// THE EXPLICIT-CONTENT CHECK'S MODEL RUNNER lives in the SDK process (src/xv.js: it downloads and checks the pinned models
// and runs them on a thread of its own); this process may do neither. The core reaches it over this channel: a model is
// named by its pin (the bytes never come here), a frame goes as base64 RGBA and comes back as class scores. The core keeps
// every decision (js/core/ports/xv.js over js/gifos-explicit.js).
//   child -> parent  { t: 'xv', id, op: 'load' | 'run' | 'unload' | 'h264' | 'still' | 'jpeg', a }     parent -> child  { t: 'xvr', id, r } | { t: 'xvr', id, e }
const xvWait = new Map();
let xvSeq = 0;
function xvAsk(op, a) {
  return new Promise((ok, bad) => {
    const id = ++xvSeq;
    xvWait.set(id, { ok, bad });
    send({ t: 'xv', id, op, a });
  });
}
function xvAnswer(msg) {
  const w = xvWait.get(msg.id);
  if (!w) return;
  xvWait.delete(msg.id);
  if (typeof msg.e === 'string') w.bad(new Error(msg.e)); else w.ok(msg.r);
}
const b64 = (u8) => Buffer.from(u8.buffer, u8.byteOffset, u8.byteLength).toString('base64');
function xvRunnerProxy(cfg) {
  const r = {
    load: (entry) => xvAsk('load', entry),
    run: (id, rgba) => xvAsk('run', { id, b: b64(rgba) }),
    unload: () => xvAsk('unload', {}),
  };
  if (cfg.xvH264) {
    r.decodeH264 = (annexB, size) => xvAsk('h264', { b: b64(annexB), size }).then((x) => new Uint8Array(Buffer.from(String(x || ''), 'base64')));
    // the gifos.tv thumbnail (ports/xv.js still): a keyframe as a w x h still, and that still as a JPEG
    r.stillH264 = (annexB, w, h) => xvAsk('still', { b: b64(annexB), w, h }).then((x) => new Uint8Array(Buffer.from(String(x || ''), 'base64')));
    r.jpeg = (rgba, w, h, max) => xvAsk('jpeg', { b: b64(rgba), w, h, max }).then((x) => new Uint8Array(Buffer.from(String(x || ''), 'base64')));
  }
  return r;
}

function nodeMedia(cfg, nm) {
  const media = { Opus: require(String(cfg.opus)) };
  if (cfg.xv && nm.xv) media.xv = xvRunnerProxy(cfg);
  // an H.264 camera (join camera: 'h264'): the seat's links offer H.264, and the core's H.264 port carries the encoder's
  // access units as they are (no codec runs here for it)
  if (cfg.h264 && nm.h264) media.h264 = true;
  if (cfg.opusNative) { const file = String(cfg.opusNative); media.opusNative = () => require(file)(); }
  if (cfg.libav && nm.video) {
    armThreads(cfg.libav);
    media.libav = String(cfg.libav);
    media.libavModule = require(media.libav);
  }
  return media;
}

async function start(msg) {
  if (started) return;
  started = true;
  const cfg = msg.cfg || {};
  const text = (rel) => { if (!coreFiles || !Object.prototype.hasOwnProperty.call(coreFiles, rel)) throw new Error('The GifOS core asked for ' + rel + ', which GifOS did not sign.'); return coreFiles[rel]; };
  const mod = { exports: {} };
  vm.runInThisContext('(function (exports, require, module, __filename, __dirname) {' + text('js/core/node.js') + '\n})', { filename: 'js/core/node.js' })(mod.exports, hostRequire, mod, 'js/core/node.js', undefined);
  const host = mod.exports;
  // the host's site loader reads the signed files only: a path GifOS did not sign answers 404
  const fetchSigned = async (url) => {
    const rel = new URL(url).pathname.replace(/^\/+/, '');
    if (!coreFiles || !Object.prototype.hasOwnProperty.call(coreFiles, rel)) return new Response('not signed', { status: 404 });
    return new Response(coreFiles[rel], { status: 200 });
  };
  const site = await host.loadSite(msg.origin, { fetch: fetchSigned });
  coreFiles = null;   // the site holds what it runs
  const storage = Object.assign({}, msg.storage || {});
  const backing = new Proxy(storage, {
    set(t, k, v) { t[k] = v; send({ t: 'store', k: String(k), v: String(v) }); return true; },
    deleteProperty(t, k) { delete t[k]; send({ t: 'store', k: String(k), v: null }); return true; },
  });
  const webrtc = cfg.noWebrtc ? undefined : require(String(cfg.werift));   // the resolved file (the only folder this process may read)
  // GIFOS_SCALE before the core runs: same C as every other seat (deriveMeet folds it into the sid; gifos-net.js).
  const meshC = Number.isInteger(+cfg.meshC) && +cfg.meshC >= 2 && +cfg.meshC <= 5 ? +cfg.meshC : 0;
  const globals = meshC ? { GIFOS_SCALE: { C: meshC } } : undefined;
  const session = Object.assign({}, cfg.session || {});
  m = host.createMeeting({
    url: msg.url, site, webrtc, storage: backing, session,
    // the signed core's build: the release this seat runs (the core's update rule compares the site's floor with it)
    release: typeof cfg.release === 'string' ? cfg.release : undefined,
    followReleases: cfg.followReleases !== false,
    // The seat is leaving for a new core: its encoded source ends here, but the camera is not CLOSED (no video.out.close,
    // no port.closed 'closed'): it is the seat's camera still, and the Meeting opens it again on the seat that comes back.
    onReload: (info) => { if (cam) { const c = cam; cam = null; try { c.src.close(); } catch (e) {} } send({ t: 'reload', info: plain(info) || {}, session: plain(session) || {} }); },
    media: webrtc && cfg.opus && site.files && site.files.nodeMedia ? nodeMedia(cfg, site.files.nodeMedia) : undefined,   // the Node media plane (a core that has one)
    log: cfg.log ? (lvl, ...a) => send({ t: 'log', a: [String(lvl)].concat(a.map((x) => String((x && x.stack) || x).slice(0, 2000))) }) : undefined,
    globals,
    // the debug log's folder (the one folder this process may write), made only when a DEBUG seat asks for it
    debugDisk: typeof cfg.debugDir === 'string' && cfg.debugDir ? () => host.debugDisk(cfg.debugDir, require('fs')) : undefined,
  });
  let hooked = false;
  const hook = () => {
    const a = m.agent();
    if (!a || hooked) return !!a;
    hooked = true;
    a.on('*', (ev) => {
      let d = ev.data;
      if (d && typeof d === 'object' && (d.samples || d.track || d.onFrame)) { d = Object.assign({}, d); delete d.samples; delete d.track; delete d.onFrame; }
      send({ t: 'ev', type: String(ev.type), data: plain(d) });
    });
    return true;
  };
  const tick = setInterval(() => { if (hook() && m.agent().version >= 1) { clearInterval(tick); send({ t: 'ready' }); } }, 100);
}

async function call(msg) {
  if (closed || !m) return send({ t: 'reply', id: msg.id, r: { ok: false, error: 'This meeting is closed.' } });
  const a = m.agent();
  if (!a) return send({ t: 'reply', id: msg.id, r: { ok: false, error: 'The meeting has no agent API yet.' } });
  let r;
  const name = String(msg.name);
  if (name === 'camera.open') r = await camOpen(msg.args || {});
  else if (name === 'camera.close') { camClose(); r = { ok: true }; }
  else if (name === 'camera.stats') r = cam ? { ok: true, stats: cam.src.stats() } : { ok: false, error: 'No camera is open.' };
  else try { r = await a.call(name, msg.args || {}); } catch (e) { r = { ok: false, error: String((e && e.message) || e) }; }
  if (r && typeof r === 'object') { delete r.track; delete r.onFrame; }
  const p = plain(r);
  send({ t: 'reply', id: msg.id, r: p === undefined ? { ok: false, error: 'The meeting answered something that cannot be carried.' } : p });
}

async function close() {
  if (closed) return;
  closed = true;
  camClose();
  try { if (m) await m.close(); } catch (e) {}
  send({ t: 'closed' });
  setTimeout(() => process.exit(0), 50);
}

process.on('message', (msg) => {
  if (!msg || typeof msg !== 'object') return;
  if (msg.t === 'xvr') { xvAnswer(msg); return; }
  if (msg.t === 'file') { if (!started && coreFiles && typeof msg.rel === 'string' && typeof msg.text === 'string') coreFiles[msg.rel] = msg.text; }
  else if (msg.t === 'start') start(msg).catch((e) => { send({ t: 'log', a: ['error', 'start', String((e && e.stack) || e).slice(0, 2000)] }); send({ t: 'fail', error: String((e && e.message) || e) }); setTimeout(() => process.exit(1), 50); });
  else if (msg.t === 'call') call(msg);
  else if (msg.t === 'au') camAu(msg);
  else if (msg.t === 'close') close();
});
process.on('disconnect', () => { close(); });
process.on('uncaughtException', (e) => { send({ t: 'log', a: ['error', 'uncaught', String((e && e.stack) || e).slice(0, 2000)] }); });
process.on('unhandledRejection', (e) => { send({ t: 'log', a: ['error', 'unhandled', String((e && e.stack) || e).slice(0, 2000)] }); });
