// @gifos-app/agent: join a GifOS meeting as an AI agent. Everything the agent does goes through the meeting page's own
// window.gifosAgent API, so the page keeps every room rule (proof of work, password, host orders, slow mode, blur).
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { Meeting } from './meeting.js';
import { agentName, lineMatches, PROTOCOL, EVENTS, ACTIONS } from './protocol.js';
import { launch } from './browser.js';
import { playwrightTransport } from './transport-playwright.js';
import { coreTransport } from './transport-core.js';
import { GIFOS_CORE_KEYS, MIN_CORE_BUILD, signedBytes, fetchSignedCore } from './core-trust.js';
import { kokoroTts } from './tts.js';
import { coded, CODES } from './errors.js';
import { toWav, toPcm16 } from './audio.js';
import { siteVersion, watchSite, compareVersions } from './site.js';
import { hostKey, hostLink } from './host.js';
import { accessUnits, h264File, h264Process, pipeCamera } from './h264.js';
import { rtspCamera } from './rtsp.js';

export { CODES as ERROR_CODES };
export { Meeting, agentName, lineMatches, PROTOCOL, EVENTS, ACTIONS, toWav, toPcm16, playwrightTransport, coreTransport, GIFOS_CORE_KEYS, MIN_CORE_BUILD, signedBytes, fetchSignedCore, siteVersion, watchSite, compareVersions, hostKey, hostLink, accessUnits, h264File, h264Process, pipeCamera, rtspCamera };

// The page address in agent mode. A hash that already carries meeting fields (#room=room) gets agent=1 too.
export function agentUrl(link) {
  const u = new URL(link);
  u.searchParams.set('agent', '1');
  const h = new URLSearchParams(u.hash.replace(/^#/, ''));
  if (Array.from(h.keys()).length) { h.set('agent', '1'); u.hash = h.toString(); }
  return u.toString();
}

// The room in a meeting link: /meet#room=<room>[&v=<verifier>] (the link GifOS
// hands out), the older /meet/<room> or /cast/<room>, or #room=<room>[&v=<verifier>] on the page itself.
// The old #v=<room>&av=<verifier> form names no room.
export function roomOf(link) {
  try {
    const u = new URL(link);
    const h = new URLSearchParams(u.hash.replace(/^#/, ''));
    if (h.get('room')) return h.get('room') + (h.get('v') ? '.' + h.get('v').toLowerCase() : '');
    const m = u.pathname.match(/\/(?:meet|cast|m)\/([^/?#]+)/);
    return m ? decodeURIComponent(m[1]) : '';
  } catch (e) { return ''; }
}

const slug = (s) => String(s).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 40) || 'agent';

// Wait for the page to say the seat is joined, or that the room asks for a password (the agent asks its
// human for it, never guesses). A full door is not an end: the seat waits there and keeps knocking (a place
// opens, or a right it holds is shown at the next knock), so 'full' is remembered, and only the time-out says
// the room was full. Exported for the unit tests.
export function seated(meet, ms) {
  return new Promise((resolve, reject) => {
    const offs = [];
    let full = null;
    const done = (fn, v) => { offs.forEach((f) => f()); clearTimeout(t); fn(v); };
    offs.push(meet.on('joined', (d) => done(resolve, d)));
    offs.push(meet.on('full', (d) => { full = d || {}; }));
    offs.push(meet.on('password', () => done(reject, coded('password', 'The room asks for a password. Ask your human for it and pass { password }.'))));
    offs.push(meet.on('left', (d) => done(reject, coded('left', 'The page left the meeting (' + ((d && d.reason) || 'unknown') + ').', { reason: (d && d.reason) || 'unknown' }))));
    const late = (f) => done(reject, f
      ? coded('full', 'The room is full' + (f.limit ? ' (limit ' + f.limit + ')' : '') + ' and this seat holds no right that the door admits; it keeps knocking.', { limit: f.limit || 0 })
      : coded('timeout', 'The meeting did not seat this agent in ' + Math.round(ms / 1000) + ' s.'));
    // the state is read once more at the time-out, so a 'full' that came before this listener still counts
    const t = ms ? setTimeout(() => { if (full) late(full); else Promise.resolve().then(() => meet.state()).then((st) => late(st && st.full), () => late(null)); }, ms) : null;
  });
}

// join(url, { name, owner?, core?, tts?, voice?, password?, hostPassword?, listed?, credentials?, relay?, profile?, debugLogDir?, headless?, joinMs?, chromium?, meshC? }) -> Meeting
// chromium: a Playwright `chromium` you already load (your own Playwright install); by default the SDK loads its own.
// A plain join() joins with no browser: the meeting's own core, signed by GifOS, runs in a sandboxed child process (loaded
// from the meeting's site; docs/core-trust.md; coreKeys trusts your own signing key instead) over real WebRTC.
// core: true is that default, said out loud. core: false drives the meeting page in a browser (Playwright) instead; it is the
// only way to use headless, chromium, args and the Stage's file player (meet.stage.play). There is no silent fallback: a
// core that cannot run here rejects with code 'core-unavailable' and a last sentence that names { core: false }.
// Voice, ears and pictures go through the core's Node media plane; the seat takes its row's duties like any seat.
// camera: 'h264' (core only; rejects with { core: false }): the seat's camera is an H.264 encoder (a camera module, rpicam-vid, ffmpeg); its links
// offer H.264 and meet.video.out.open({ codec: 'h264' }) takes the encoder's access units with no re-encode (src/h264.js
// pipeCamera feeds it from a process or a file). Without it a core seat has no camera of its own.
// meshC (core only, for tests): room shape C (2..5). deriveMeet folds a C other than 5 into the relay session id: every seat of the room
// must carry the same C, and a non-default C only takes effect with DEBUG=on in the link (gifos-net.js SCALE.C).
// hostPassword: host the link's hosted room. The seat holds the room's host key (derived here; the password stays in
// this process) the way the page keeps it after "Host a private meeting", so it joins as the room's host. A link with
// no v= gets this password's verifier; meet.link is the room's link either way.
// listed: the room's gifos.tv listing (the address "Publish to GifOS.tv" gave). The seat's core then keeps the listing
// live while this seat hosts the room, in a browser and in core mode alike (the site's js/meet-tvair.js): its on-air note,
// a keep-alive every few minutes, its off-air note when it leaves.
// credentials: a credentials GIF (a subscription file or a pass; a path or the bytes), used before the seat knocks.
// A core seat follows the site by itself (no watchSite needed): when the meet floor rises, an emergency release is out,
// the relay turns its wire away, or a new release is live, the core's own update rule moves it; the seat comes back in
// the same meeting on the new signed core and the Meeting emits 'rejoined' { reason, from, to }. followReleases: false
// moves it only for the floor and an emergency. A core seat starts on the live release (version.json "latest", the
// signed /versions/<x>/ folder), the release the meeting's people run; edge: true starts it on the site root (the edge
// build). Sent to the door (a password change, a ban), it emits 'left' { reason }.
// Options that only mean something with a browser. Passed without { core: false } they are an error: the mode is never guessed from options.
export const BROWSER_ONLY_OPTIONS = Object.freeze(['headless', 'chromium', 'args']);
const CORE_FALSE = ' To use a browser instead (it needs Playwright), pass { core: false }.';

// The one decision: the core unless the caller asked for the browser with core: false.
export function joinMode(opts = {}) {
  const c = opts.core;
  if (c !== undefined && c !== null && typeof c !== 'boolean') throw coded('invalid-option', 'core is true (the default: no browser) or false (a browser, needs Playwright).');
  if (c === false) return 'browser';
  for (const k of BROWSER_ONLY_OPTIONS) if (opts[k] !== undefined) throw coded('invalid-option', k + ' only means something in a browser: pass { core: false } to join with one (needs Playwright), or drop ' + k + '.');
  return 'core';
}

export async function join(url, opts = {}) {
  const name = agentName(opts.name, opts.owner);
  const mode = joinMode(opts);
  let store = {};
  if (opts.camera && opts.camera !== 'h264') throw coded('invalid-option', "camera is 'h264' (an H.264 encoder's output), the only encoded camera a core seat takes.");
  if (opts.camera && mode === 'browser') throw coded('invalid-option', "camera: 'h264' is for the core (the default); in a browser ({ core: false }) the page makes its own camera.");
  if (opts.roomPassword && !opts.hostPassword) throw coded('invalid-option', 'roomPassword needs hostPassword: the room\'s host sets its door password.');
  if (opts.hostPassword) {
    const h = hostLink(url, opts.hostPassword);
    url = h.link;
    store['gifos_vadm_' + h.room + '.' + h.verifier] = h.key;
    if (opts.listed) {
      if (!/^https:\/\/\S+$/.test(String(opts.listed))) throw coded('invalid-option', 'listed is the room\'s gifos.tv listing address (https://...).');
      store['gifos_tv:' + h.room + '.' + h.verifier] = JSON.stringify({ url: String(opts.listed), at: Date.now() });
    }
  } else if (opts.listed) throw coded('invalid-option', 'listed needs hostPassword: only the room\'s host keeps its listing live.');
  // The agent's own profile keeps its person key, so it is the same person across joins.
  const profile = opts.profile || path.join(os.homedir(), '.gifos-agent', slug(name) + '-' + crypto.createHash('sha256').update(name).digest('hex').slice(0, 6));
  if (mode === 'core') {
    try { return await joinCore(url, name, profile, Object.assign({}, opts, { store })); }
    catch (e) {
      // No fallback to a browser: say how to ask for one. The message ends with this sentence, the code stays.
      if (e && e.code === 'core-unavailable' && !String(e.message).endsWith(CORE_FALSE)) e.message = String(e.message).replace(/\s+$/, '') + CORE_FALSE;
      throw e;
    }
  }
  const chromium = opts.chromium || (await import('playwright')).chromium;
  const { context, used } = await launch(chromium, profile, opts);
  const page = context.pages()[0] || await context.newPage();
  const transport = await playwrightTransport(page, { name, relay: opts.relay, room: roomOf(url), password: opts.password, store, onClose: () => context.close() });
  const tts = opts.tts || (opts.voice === false ? null : await kokoroTts(opts.kokoro || {}));
  const meet = new Meeting(transport, { tts });
  meet.browser = used;
  meet.page = page;
  meet.link = url;
  const sit = seated(meet, opts.joinMs === undefined ? 120000 : opts.joinMs);
  sit.catch(() => {});   // a rejection that comes before the await below is not an unhandled one; the await still throws it
  try {
    await page.goto(agentUrl(url), { waitUntil: 'domcontentloaded' });
    await transport.ready(opts.readyMs === undefined ? 60000 : opts.readyMs);
    if (opts.credentials) meet.rightsAtJoin = await meet.useCredentials(opts.credentials);
    const st = await meet.state().catch(() => null);
    if (!(st && st.joined)) await sit; else sit.catch(() => {});
    if (opts.owner || opts.notesTo) await meet.profile({ owner: opts.owner, notesTo: opts.notesTo }).catch(() => {});
    if (opts.roomPassword) await lockRoom(meet, opts.roomPassword);
  } catch (e) {
    sit.catch(() => {});
    await context.close().catch(() => {});
    throw e;
  }
  return meet;
}

// roomPassword: the hosted room's door password, set by its host once seated (the host's Save in the room's guard
// settings). A hosted room shows clear video only with a password set, its host present and the tile's own consent.
// Setting a password sends every other seat to the door, so a host that comes back (a restart) and already holds the
// room's password (its profile kept it) leaves the door as it is.
async function lockRoom(meet, pw, ms = 30000) {
  const end = Date.now() + ms;
  let last = null;
  for (;;) {
    const st = await meet.state().catch(() => null);
    if (st && st.room && st.room.locked) return;
    try { await meet.call('room', { op: 'guard.password', args: { value: String(pw) } }); return; } catch (e) { last = e; }
    if (Date.now() > end) throw coded('lock-failed', 'The room password could not be set: ' + ((last && last.message) || 'no answer'));
    await new Promise((r) => setTimeout(r, 1000));
  }
}

async function joinCore(url, name, profile, opts) {
  const tts = opts.tts || (opts.voice === false ? null : await kokoroTts(opts.kokoro || {}));   // the voice first: the seat speaks through the core's media plane
  const transport = await (opts._core || coreTransport)(agentUrl(url), { name, relay: opts.relay, room: roomOf(url), password: opts.password, profile, coreKeys: opts.coreKeys, log: opts.log, meshC: opts.meshC, store: opts.store, camera: opts.camera, debugLogDir: opts.debugLogDir, followReleases: opts.followReleases, edge: opts.edge, xv: opts.xv, xvOptions: opts.xvOptions });
  const meet = new Meeting(transport, { tts });
  meet.core = true;
  meet.link = url;
  const sit = seated(meet, opts.joinMs === undefined ? 120000 : opts.joinMs);
  sit.catch(() => {});   // a rejection that comes before the await below is not an unhandled one; the await still throws it
  try {
    await transport.ready(opts.readyMs === undefined ? 60000 : opts.readyMs);
    if (opts.credentials) meet.rightsAtJoin = await meet.useCredentials(opts.credentials);
    const st = await meet.state().catch(() => null);
    if (!(st && st.joined)) await sit; else sit.catch(() => {});
    if (opts.owner || opts.notesTo) await meet.profile({ owner: opts.owner, notesTo: opts.notesTo }).catch(() => {});
    if (opts.roomPassword) await lockRoom(meet, opts.roomPassword);
  } catch (e) {
    sit.catch(() => {});
    await transport.close().catch(() => {});
    throw e;
  }
  return meet;
}

// connect(page): drive a GifOS page you already opened in agent mode (your own Playwright session).
export async function connect(page, opts = {}) {
  const transport = await playwrightTransport(page, { name: opts.name || '' });
  await transport.ready(opts.readyMs === undefined ? 60000 : opts.readyMs);
  await transport.hookNow();
  return new Meeting(transport, { tts: opts.tts || null });
}
