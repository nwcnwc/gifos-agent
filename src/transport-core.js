// The core transport: the meeting with no browser. It carries the same gifosAgent contract as the Playwright
// transport, from a meeting participant running in a process of its own (docs/core-trust.md).
//
// The GifOS core (the meeting's logic: relay protocol, proof of work, keys, mesh, room rules, the agent contract) is
// not part of this package. It is loaded from the meeting's own site, the way a browser loads the meeting page, so the
// agent runs the build the meeting runs. A meeting link is untrusted, so:
//   1. only a core SIGNED by GifOS runs: the signed file list (js/core/core.sig.json) is checked against the key
//      pinned in core-trust.js, and every file against its hash, before anything runs;
//   2. it runs in a child process under Node's permission model (no file writes, no child processes, no workers, no
//      addons, file reads of this package's dependency folder only), with an empty environment and no access to this
//      process's stdin or stdout. The agent's profile is written here, from the child's storage changes.
// Peer links use real WebRTC (werift, loaded in the child): data channels for chat, lines, people, hands, stage, apps
// and the rest of the contract, and media through the core's Node media plane (the site's js/core/media/plane-node.js):
// say() and audio.out speak on the seat's voice track, audio.in hears the room, encoded with Opus by the opusscript
// package; pictures (packing and forwarding a row's faces) are decoded and encoded with VP8 by @libav.js/variant-vp8-opus.
// Both are WebAssembly, so the child still loads no native addon.
import fs from 'node:fs';
import path from 'node:path';
import { fork } from 'node:child_process';
import { xvRunner } from './xv.js';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { openSignedCore, buildBefore } from './core-trust.js';
import { siteVersion } from './site.js';
import { coded } from './errors.js';

const require = createRequire(import.meta.url);
const CHILD = fileURLToPath(new URL('./core-child.cjs', import.meta.url));
const WORKER = fileURLToPath(new URL('./core-worker.cjs', import.meta.url));

// The folder the child may read: the node_modules root werift resolves from (its dependencies sit beside it).
function werift() {
  let main; try { main = fs.realpathSync(require.resolve('werift')); } catch (e) { throw coded('core-unavailable', 'Core mode needs the werift package (npm install werift).'); }
  let d = path.dirname(main);
  while (path.basename(d) !== 'node_modules' && path.dirname(d) !== d) d = path.dirname(d);
  if (path.basename(d) !== 'node_modules') throw coded('core-unavailable', 'Core mode needs the werift package in a node_modules folder.');
  return { main, root: d };
}

// The Opus codec the child's media plane encodes and decodes with (WebAssembly): its file and its own package folder
// (opusscript has no dependencies, so the child may read that folder and nothing beside it).
function opus() {
  let pkg; try { pkg = fs.realpathSync(require.resolve('opusscript/package.json')); } catch (e) { throw coded('core-unavailable', 'Core mode needs the opusscript package (npm install opusscript).'); }
  const root = path.dirname(pkg);
  const native = path.join(root, 'build', 'opusscript_native_wasm.js');   // its own wasm module (the host drives it directly)
  return { main: fs.realpathSync(require.resolve('opusscript')), root, native: fs.existsSync(native) ? native : null };
}

// The VP8 build the media plane paints and encodes pictures with (WebAssembly, run in a thread): its main file and
// its package folder (no dependencies). Without it the seat still carries voice and ears, but no picture: no camera, no
// packing, no forwarding of pictures; so it is a dependency of this package and missing only in a broken install.
function vp8() {
  let main; try { main = fs.realpathSync(require.resolve('@libav.js/variant-vp8-opus')); } catch (e) { return null; }
  let d = path.dirname(main);
  for (;;) {
    try { if (JSON.parse(fs.readFileSync(path.join(d, 'package.json'), 'utf8')).name === '@libav.js/variant-vp8-opus') return { main, root: d }; } catch (e) {}
    if (path.dirname(d) === d) return null;
    d = path.dirname(d);
  }
}

// Does the signed core have a Node media plane with a video port (files.json "nodeMedia".host, .plane, .video)?
// Every seat must carry media; without that plane a core join is refused (except cfg.noWebrtc, for tests). Only with
// it is the VP8 build handed over, and only then may the child start a thread (the encoder's).
function siteHasMediaPlane(filesJson) {
  try {
    const nm = JSON.parse(filesJson).nodeMedia;
    return !!(nm && nm.host && nm.plane && nm.video);
  } catch (e) { return false; }
}

const NO_MEDIA_PLANE = "This site's GifOS core cannot carry a seat's media with no browser yet (it is older than core mode); join without { core: true } to use a browser.";

// The agent's localStorage, kept in its profile folder: its person key lives there, so it is the same person across joins.
// It also holds a room's password and host key, so the folder is the owner's alone (0700) and the file 0600, as a
// browser keeps its profile; a folder or file an older SDK made is tightened when the profile loads.
const MAX_KEYS = 512, MAX_VALUE = 256 * 1024;
export function privateDir(dir) {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  fs.chmodSync(dir, 0o700);   // mkdir's mode does not change a folder that is already there
}
export function profileStore(dir) {
  const file = dir ? path.join(dir, 'core-storage.json') : null;
  let data = {};
  if (file) {
    try { data = JSON.parse(fs.readFileSync(file, 'utf8')) || {}; } catch (e) { data = {}; }
    try { if (fs.existsSync(dir)) privateDir(dir); if (fs.existsSync(file)) fs.chmodSync(file, 0o600); } catch (e) {}
  }
  let timer = null;
  const save = () => { timer = null; if (!file) return; try { privateDir(dir); fs.writeFileSync(file + '.tmp', JSON.stringify(data), { mode: 0o600 }); fs.chmodSync(file + '.tmp', 0o600); fs.renameSync(file + '.tmp', file); } catch (e) {} };
  const soon = () => { if (!timer && file) { timer = setTimeout(save, 200); if (timer.unref) timer.unref(); } };
  return {
    data,
    // a change the child reports: a bounded string key and value, written only to this agent's own profile file
    apply(k, v) {
      if (typeof k !== 'string' || k.length > 200) return;
      if (v === null) { delete data[k]; soon(); return; }
      if (typeof v !== 'string' || v.length > MAX_VALUE) return;
      if (!(k in data) && Object.keys(data).length >= MAX_KEYS) return;
      data[k] = v; soon();
    },
    set(k, v) { data[k] = v; soon(); },
    flush: () => { if (timer) { clearTimeout(timer); save(); } },
  };
}

// coreTransport(url, cfg): cfg = { name, relay?, room?, password?, profile?, coreKeys?, fetch?, log?, followReleases?, edge?, xv?, xvOptions? }
// xv: false runs no explicit-content check model (the seat then cannot check: the core holds its picture wherever a
// check is required); xvOptions: the model runner's options (src/xv.js: cacheDir, runtime).
// coreKeys: public keys (base64) to trust in place of GifOS's pinned key, for a core you built and signed yourself.
// It is the operator's choice, never something a meeting link can set.
//
// THE SEAT FOLLOWS THE SITE (no opt-in). The core decides every move a page makes (js/gifos-update.js in the core: the
// meet floor, an emergency release, the relay turning an old wire away, the update bar's Update, a freeze resume) and asks
// its host for one reload. Here a reload is a new core process: the signed core is fetched again (the live release's own
// folder first, /versions/<x>/, then the site root), checked, and the seat comes back in the same meeting with the same
// profile and session (the room holds it by its reload mark). The operator sees 'rejoined' { reason, from, to } (the core
// builds) once the seat is seated again ('rejoining' { reason, from } when it starts to move). Ports opened through the
// Meeting open again there by themselves (meeting.js PORTS OUTLIVE THE SEAT): a camera, a voice, ears. followReleases: false keeps a
// seat on its release until the floor or an emergency moves it (the update bar's Update is then the operator's).
// THE DOOR. A seat sent to the door (the host changed the password, banned it, or it opened a hosted room) is out of the
// meeting: 'left' { reason } fires, and the seat ends. With a new password the operator joins again.
const RESTARTS = new Set(['update', 'resume', 'too-old']);
const RESTART_MAX = 5, RESTART_WINDOW_MS = 10 * 60 * 1000;   // more restarts than this in the window: the seat stops (a loop)
export async function coreTransport(url, cfg = {}) {
  if (+process.versions.node.split('.')[0] < 22) throw coded('core-unavailable', 'Joining with { core: true } needs Node 22 or later (this is Node ' + process.versions.node + ').');
  const origin = new URL(url).origin;
  const store = profileStore(cfg.profile);
  // what the Playwright transport's start script sets in the page's storage
  if (cfg.name) { store.set('gifos_name', cfg.name); store.set('gifos_meet_bar', '0'); }
  if (cfg.relay) store.set('gifos_relay', cfg.relay);
  if (cfg.room && cfg.password) store.set('gifos_vpw_' + cfg.room, cfg.password);
  // entries the page keeps on a device for a room (the host key of a hosted room): set on every start, as the page
  // itself would have them after "Host a private meeting"
  for (const k of Object.keys(cfg.store || {})) store.set(k, String(cfg.store[k]));
  // the tab's sessionStorage: kept across the seat's reloads (its peer id, the update's resume note), as a tab keeps it
  let session = cfg.name ? { gifos_appear_ok: '1' } : {};

  const wr = cfg.noWebrtc ? null : werift();
  const op = wr ? opus() : null;   // media rides the peer links: no WebRTC, no media
  // THE DEBUG LOG'S FOLDER (a seat with DEBUG on keeps a 10 MB rolling log there: js/meet-debuglog.js diskBackend). It is
  // cfg.debugLogDir, else debug-log inside the profile folder; the one folder the core process may write. None (no profile, or
  // a folder that cannot be made) = the log stays in the core's memory (4 MB ring).
  let debugDir = null;
  const wantDir = cfg.debugLogDir || (cfg.profile ? path.join(cfg.profile, 'debug-log') : null);
  if (wantDir) { try { debugDir = path.resolve(wantDir); privateDir(debugDir); } catch (e) { debugDir = null; } }
  const read = (root) => (wr && root.startsWith(wr.root + path.sep) ? [] : ['--allow-fs-read=' + root]);
  // meshC: room shape (2..5). createMeeting opts.globals GIFOS_SCALE.C; only with DEBUG=on in the link (gifos-net.js).
  const meshC = Number.isInteger(+cfg.meshC) && +cfg.meshC >= 2 && +cfg.meshC <= 5 ? +cfg.meshC : 0;
  const childLog = (d) => { if (cfg.log) cfg.log('child', String(d).slice(0, 4000)); };
  // THE EXPLICIT-CONTENT CHECK'S MODEL RUNNER (src/xv.js), here in the SDK process for the core's own process to reach
  // (core-child.cjs xvRunnerProxy). One per seat: it outlives a core reload, so the next core process finds its models
  // loaded. cfg.xv === false: none, and the seat cannot check (the core then holds its picture wherever a check is
  // required). cfg.xvOptions: the runner's options (cacheDir, runtime; tests: test).
  let xv = null;
  if (cfg.xv !== false && wr) {
    try { xv = xvRunner(Object.assign({ cacheDir: cfg.profile ? path.join(cfg.profile, 'xv-cache') : undefined, log: cfg.log ? (l) => cfg.log('xv', l) : undefined }, cfg.xvOptions || {})); }
    catch (e) { xv = null; if (cfg.log) cfg.log('xv', 'the explicit-content check cannot run here: ' + String((e && e.message) || e)); }
  }
  async function xvServe(child, msg) {
    const reply = (m) => { try { if (child.connected) child.send(Object.assign({ t: 'xvr', id: msg.id }, m)); } catch (e) {} };
    try {
      if (!xv) throw new Error('this device cannot run the video check (no model runner)');
      const a = msg.a || {};
      if (msg.op === 'load') reply({ r: await xv.load(a) });
      else if (msg.op === 'run') reply({ r: await xv.run(String(a.id), new Uint8Array(Buffer.from(String(a.b || ''), 'base64'))) });
      else if (msg.op === 'unload') { await xv.unload(); reply({ r: true }); }
      else if (msg.op === 'still' && xv.stillH264) { const px = await xv.stillH264(new Uint8Array(Buffer.from(String(a.b || ''), 'base64')), +a.w | 0, +a.h | 0); reply({ r: Buffer.from(px.buffer, px.byteOffset, px.byteLength).toString('base64') }); }
      else if (msg.op === 'jpeg' && xv.jpeg) { const j = await xv.jpeg(new Uint8Array(Buffer.from(String(a.b || ''), 'base64')), +a.w | 0, +a.h | 0, +a.max | 0); reply({ r: Buffer.from(j.buffer, j.byteOffset, j.byteLength).toString('base64') }); }
      else if (msg.op === 'h264' && xv.decodeH264) { const px = await xv.decodeH264(new Uint8Array(Buffer.from(String(a.b || ''), 'base64')), +a.size | 0); reply({ r: Buffer.from(px.buffer, px.byteOffset, px.byteLength).toString('base64') }); }
      else throw new Error('unknown check request');
    } catch (e) { reply({ e: String((e && e.message) || e) }); }
  }

  let onEv = null, readyAt = 0, failed = '', closed = false, exited = false, leftSent = false;
  let cur = null, restarting = null;
  const restarts = [];
  const early = [], waiting = new Map(), readyWait = new Set(), seatWait = new Set();
  let nextId = 0;
  const push = (ev) => {
    if (ev.type === 'left') { if (leftSent) return; leftSent = true; }
    if (onEv) onEv(ev); else early.push(ev);
  };
  const settleAll = (why) => { for (const res of waiting.values()) res({ ok: false, error: why }); waiting.clear(); for (const f of readyWait) f(); readyWait.clear(); for (const f of [...seatWait]) f(); };
  const sendNow = (child, m) => new Promise((res, rej) => { try { child.send(m, (e) => (e ? rej(e) : res())); } catch (e) { rej(e); } });

  // THE SIGNED CORE, from the release's own folder when one is named (an update), else the site root.
  async function signedCore(release) {
    if (release && /^\d+(\.\d+){1,3}$/.test(String(release))) {
      try {
        const c = await openSignedCore(origin, { path: '/versions/' + release + '/', fetch: cfg.fetch, keys: cfg.coreKeys, sigOnly: true });
        if (!buildBefore(c.build, release)) return c;
      } catch (e) { /* that folder has no signed core here: the root */ }
    }
    return openSignedCore(origin, { fetch: cfg.fetch, keys: cfg.coreKeys });
  }

  // ONE CORE PROCESS: fetch and check the signed core, start it, hand it the files one by one. -> { child, build }
  async function boot(release) {
    // The signed list now; the files one by one below, each checked and handed to the child as it arrives.
    const core = await signedCore(release);
    const FILES_JSON = 'js/core/files.json';
    const filesJson = core.paths.includes(FILES_JSON) ? await core.read(FILES_JSON) : null;
    const plane = siteHasMediaPlane(filesJson);
    // Every seat carries media: refuse an older core with no Node media plane (host/plane/video) before forking.
    // Tests that pass noWebrtc skip this (their fake sites have no media duties).
    if (!cfg.noWebrtc && !plane) throw coded('core-unavailable', NO_MEDIA_PLANE);
    const vp = op && plane ? vp8() : null;
    const child = fork(CHILD, [], {
      // a thread only for the VP8 encoder, and only through the child's boxed Worker (core-child.cjs THREADS)
      execArgv: ['--permission', '--allow-fs-read=' + CHILD].concat(debugDir ? ['--allow-fs-read=' + debugDir, '--allow-fs-write=' + debugDir] : [], wr ? ['--allow-fs-read=' + wr.root] : [], op ? read(op.root) : [],
        vp ? read(vp.root).concat(['--allow-fs-read=' + WORKER, '--allow-worker']) : [], ['--max-old-space-size=1024', '--max-semi-space-size=2']),
      // SMALL BOARDS (a 512 MB camera). The media plane makes short-lived garbage at a steady rate (RTP packets, frames), and
      // V8 grows its young generation for that to 16 MB semi-spaces that stay resident; 2 MB holds it at no CPU cost we
      // could measure. glibc gives every thread that allocates an arena of its own (the encoder thread, the thread pool);
      // two are plenty. Together: a camera with 3 viewers 174 -> 139 MB (NODEMEM 12-05). core-child.cjs removes the variable
      // before the core runs, so the core still sees an empty environment.
      env: { MALLOC_ARENA_MAX: '2' }, stdio: ['ignore', 'pipe', 'pipe', 'ipc'], serialization: 'json',
    });
    const me = { child, build: core.build, seated: false, gone: false };
    child.stdout.on('data', childLog);
    child.stderr.on('data', childLog);
    const mine = () => cur === me;
    child.on('message', (msg) => {
      if (!msg || typeof msg !== 'object' || typeof msg.t !== 'string') return;
      if (msg.t === 'log' && Array.isArray(msg.a) && cfg.log) { cfg.log(...msg.a.map((x) => String(x))); return; }
      if (msg.t === 'store') { store.apply(msg.k, msg.v); return; }   // the profile is one, whichever process wrote it
      if (!mine()) return;
      if (msg.t === 'xv') { xvServe(child, msg); return; }
      if (msg.t === 'ev' && typeof msg.type === 'string') {
        if (msg.type === 'joined' && !me.seated) { me.seated = true; for (const f of seatWait) f(); seatWait.clear(); }
        push({ type: msg.type, data: msg.data });
      }
      else if (msg.t === 'reply') { const res = waiting.get(msg.id); if (res) { waiting.delete(msg.id); res(msg.r && typeof msg.r === 'object' ? msg.r : { ok: false, error: 'The meeting answered something that cannot be carried.' }); } }
      else if (msg.t === 'ready') { readyAt = Date.now(); for (const f of readyWait) f(); readyWait.clear(); }
      else if (msg.t === 'fail') { failed = String(msg.error || 'The meeting core stopped.').slice(0, 500); settleAll(failed); }
      else if (msg.t === 'reload') onReload(me, msg);
    });
    // THE CHILD'S END, one path: its exit, a fork that failed or a channel error ('error'). Its channel can close a moment
    // before 'exit' arrives ('disconnect'): from then on nothing is sent to it (a send there is an uncaught error).
    child.on('disconnect', () => { me.gone = true; });
    child.on('error', (e) => {
      me.gone = true;
      if (!failed && mine()) failed = 'The meeting core stopped: ' + String((e && e.message) || e).slice(0, 300);
      end();
    });
    child.on('exit', () => { me.gone = true; end(); });
    function end() {
      if (!mine() || restarting || exited) return;
      exited = true;
      if (xv) xv.unload().catch(() => {});
      store.flush();
      settleAll('The meeting core stopped.');
      if (!closed) { closed = true; push({ type: 'left', data: { reason: 'manual', why: failed ? 'core-failed' : 'core-exited' } }); }
    }
    // THE CORE, FILE BY FILE. Each signed file is fetched, checked against the signed list and handed to the child, a
    // few at a time; the child runs nothing before 'start', which goes only once every file passed. This process never
    // holds the whole core (~5 M characters) or one message carrying all of it: it is an agent's long-lived parent (a camera
    // board's daemon), and what it allocates at the start stays in its footprint.
    try {
      if (filesJson !== null) await sendNow(child, { t: 'file', rel: FILES_JSON, text: filesJson });
      const todo = core.paths.filter((p) => p !== FILES_JSON);
      await Promise.all(Array.from({ length: 3 }, async () => { while (todo.length) { const rel = todo.shift(); await sendNow(child, { t: 'file', rel, text: await core.read(rel) }); } }));
    } catch (e) {
      try { child.kill(); } catch (e2) {}
      throw e;
    }
    if (me.gone) { try { child.kill(); } catch (e) {} throw coded('core-unavailable', failed || 'The meeting core stopped before it started.'); }
    child.send({ t: 'start', url, origin: core.origin, storage: store.data, cfg: { session, release: core.build, followReleases: cfg.followReleases !== false, debugDir, log: !!cfg.log, noWebrtc: !wr, h264: cfg.camera === 'h264', werift: wr ? wr.main : null, opus: op ? op.main : null, opusNative: op ? op.native : null, libav: vp ? vp.main : null, meshC: meshC || undefined, xv: !!xv, xvH264: !!(xv && xv.decodeH264) } }, () => {});
    return me;
  }

  // THE CORE ASKED FOR A RELOAD (js/core/node.js RELOAD): its participant has left with the reload mark and stopped.
  function onReload(me, msg) {
    const info = (msg.info && typeof msg.info === 'object') ? msg.info : {};
    const reason = String(info.reason || 'reload');
    if (msg.session && typeof msg.session === 'object') session = msg.session;
    const old = me.child;
    const now = Date.now();
    while (restarts.length && now - restarts[0] > RESTART_WINDOW_MS) restarts.shift();
    if (!RESTARTS.has(reason) || restarts.length >= RESTART_MAX) {
      // the door (or a loop): this seat is out of the meeting
      closed = true;
      push({ type: 'left', data: { reason: RESTARTS.has(reason) ? 'manual' : reason, why: RESTARTS.has(reason) ? 'restart-loop' : reason } });
      settleAll('This meeting is closed.');
      try { old.disconnect(); } catch (e) {}
      store.flush();
      return;
    }
    restarts.push(now);
    readyAt = 0;
    const from = me.build;
    // the seat is moving: what it had on is off the air until it is back (the Meeting holds its ports meanwhile)
    push({ type: 'rejoining', data: { reason, from } });
    restarting = (async () => {
      try { old.disconnect(); } catch (e) {}   // its participant stopped; the process ends
      let next;
      try { next = await boot(info.latest); }
      catch (e) {
        closed = true; restarting = null;
        settleAll(String((e && e.message) || e));
        push({ type: 'left', data: { reason: 'manual', why: 'update-failed', error: String((e && e.message) || e).slice(0, 300) } });
        return;
      }
      if (closed) { try { next.child.disconnect(); } catch (e) {} restarting = null; return; }
      cur = next; restarting = null;
      await waitReady(60000).catch(() => {});
      // 'rejoined' once the seat is SEATED again (its own 'joined'), not when its agent API is up: the knock (proof of work,
      // the door) takes seconds more, and nothing can be opened on a seat that is not in the meeting yet. A seat not back
      // within the first join's own limit is said to be back anyway (seated: false), so the operator hears of it.
      await waitSeated(next, 120000);
      if (cur === next && !closed) push({ type: 'rejoined', data: { reason, from, to: next.build, seated: next.seated } });
    })();
  }

  function waitSeated(me, lim) {
    return new Promise((res) => {
      if (me.seated || failed || exited || closed) return res();
      const t = setTimeout(done, lim);
      function done() { clearTimeout(t); seatWait.delete(done); res(); }
      seatWait.add(done);
    });
  }

  function waitReady(lim) {
    return new Promise((res) => { if (readyAt || failed || exited) return res(); const t = setTimeout(res, lim); readyWait.add(() => { clearTimeout(t); res(); }); });
  }

  // THE FIRST START runs the live release (version.json "latest", its /versions/<x>/ folder): what the meeting's people
  // run. The site root is the unreleased edge build, which need not match the release's signature. No version.json or
  // no signed release folder: the root, as before. cfg.edge: true starts on the root (an operator testing the edge).
  const live = cfg.edge ? null : await siteVersion(origin, { fetchImpl: cfg.fetch });
  cur = await boot(live && live.latest);

  return {
    kind: 'core',
    get build() { return cur.build; },
    get pid() { return cur.child.pid; },
    onEvent(fn) { onEv = fn; for (const ev of early.splice(0)) fn(ev); },
    async hookNow() {},
    async ready(ms) {
      const lim = ms || 60000;
      await waitReady(lim);
      if (readyAt) return;
      throw coded('core-unavailable', failed || 'The meeting core did not start its agent API in ' + Math.round(lim / 1000) + ' s.');
    },
    // the H.264 camera's access units: fire and forget (one per picture), no answer
    writeAu(au, ms) {
      if (closed || exited || restarting || cur.gone || !cur.child.connected) return false;
      try { cur.child.send({ t: 'au', b: Buffer.from(au.buffer ? new Uint8Array(au.buffer, au.byteOffset, au.byteLength) : au).toString('base64'), ms: typeof ms === 'number' ? ms : Date.now() }, () => {}); return true; } catch (e) { return false; }
    },
    async call(name, args) {
      // a call made while the seat reloads goes to the seat that comes back
      if (restarting) { await restarting; await waitReady(60000); }
      if (closed || exited) return { ok: false, error: 'This meeting is closed.' };
      if (cur.gone || !cur.child.connected) return { ok: false, error: 'The meeting core stopped.' };
      const id = ++nextId;
      return new Promise((res) => {
        waiting.set(id, res);
        // a channel that closed under the send answers this call instead of throwing out of the agent
        const lost = (e) => { if (e && waiting.delete(id)) res({ ok: false, error: 'The meeting core stopped.' }); };
        try { cur.child.send({ t: 'call', id, name: String(name), args: args || {} }, lost); } catch (e) { lost(e); }
      });
    },
    async close() {
      if (closed && (exited || !cur)) { push({ type: 'left', data: { reason: 'manual', why: 'closed' } }); return; }
      closed = true;
      if (restarting) await restarting;
      const child = cur.child;
      if (!exited && child.connected) {
        await new Promise((res) => {
          child.once('exit', res);
          // the goodbye first; then the channel closes, which ends the child once its farewell has left
          try { child.send({ t: 'close' }, () => { try { child.disconnect(); } catch (e) {} }); } catch (e) { res(); }
        });
      }
      store.flush();
      push({ type: 'left', data: { reason: 'manual', why: 'closed' } });
    },
  };
}
