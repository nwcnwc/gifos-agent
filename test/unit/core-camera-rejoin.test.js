// A camera keeps its picture across a rejoin (bot resilience). A core seat that follows a release comes back in a new core
// process, and that process needs a while to be seated again (proof of work and the knock: ~12 s on a Pi 5 on the live
// relay). The camera must be on again once the seat is back, however long that takes, with the encoder never restarted.
// Fake signed core: the first boot is seated at once; a later boot is seated only SEAT_MS after it starts, and its
// video.out.open answers 'Not in the meeting yet.' until then, as the site's agent contract does (meet-agent.js videoOutOpen).
import test from 'node:test';
import assert from 'node:assert/strict';
import { coreTransport, Meeting, pipeCamera } from '../../src/index.js';
import { signSite, testKey } from './signed-site.js';

const fakeFetch = (files) => async (url) => {
  const p = new URL(url).pathname;
  if (!(p in files)) return { ok: false, status: 404, text: async () => '', arrayBuffer: async () => new ArrayBuffer(0) };
  return { ok: true, status: 200, text: async () => files[p], arrayBuffer: async () => new TextEncoder().encode(files[p]).buffer };
};
const NAME = "Cam (B's assistant)";
const KEY = testKey();
const SEAT_MS = 7000;
let timer = null;   // past the old reopen window (5 tries, 1 s apart)

const HOST = `
module.exports = {
  async loadSite(origin, o) { const r = await o.fetch(origin + '/js/core/files.json'); return { files: JSON.parse(await r.text()) }; },
  createMeeting(opts) {
    const boot = (+opts.session.boots || 0) + 1;
    opts.session.boots = String(boot);
    const handlers = new Set();
    const emit = (type, data) => { for (const f of handlers) f({ type, data }); };
    let joined = false, opened = 0, written = 0, port = null;
    const seat = () => { joined = true; emit('joined', { me: { id: 'cam' } }); };
    // the agent API is up before the seat is seated (the knock still runs)
    setTimeout(seat, boot === 1 ? 50 : ${SEAT_MS});
    const agent = {
      version: 1,
      on(t, f) { handlers.add(f); },
      async call(name, a) {
        if (name === 'leave') return { ok: true };
        if (name === 'reload-me') { setTimeout(() => opts.onReload({ reason: 'update', latest: '0.9.29', url: opts.url }), 20); return { ok: true }; }
        if (name === 'video.out.open') {
          if (!joined) return { ok: false, error: 'Not in the meeting yet.' };
          opened++; port = 'v' + boot + '.' + opened; return { ok: true, port, blur: a.blur };
        }
        // as the site's contract closes a port (meet-agent.js closePort): the agent hears port.closed
        if (name === 'video.out.close') { if (a.port === port) { port = null; emit('port.closed', { port: a.port, why: 'closed' }); } return { ok: true }; }
        if (name === 'state') return { ok: true, state: { joined, boot, opened, written, port } };
        return { ok: false, error: 'No such action: ' + name };
      },
    };
    return {
      agent: () => agent,
      camera() { return { track: { isCam: true }, write() { written++; }, onKeyframe() {}, stats: () => ({ frames: written }), close() {} }; },
      async close() {},
    };
  },
};`;

test('camera h264: after an update rejoin the camera is on again once the seat is seated, however long that takes; the encoder keeps running', { timeout: 60000 }, async (tc) => {
  const files = signSite({ 'js/core/node.js': HOST, 'js/core/files.json': JSON.stringify({ core: [], nodeMedia: { host: 'x.js', plane: 'y.js', video: 'z.js', h264: 'w.js' } }) }, KEY, { build: '0.9.28.5' });
  const t = await coreTransport('https://example.test/run.html#room=cam1&v=abc', { name: NAME, fetch: fakeFetch(files), coreKeys: [KEY.pub], camera: 'h264' });
  await t.ready(15000);
  const meet = new Meeting(t);
  meet.core = true;
  tc.after(async () => { clearInterval(timer); await meet.close().catch(() => {}); });
  for (let i = 0; i < 50 && !(await meet.state()).joined; i++) await new Promise((r) => setTimeout(r, 50));
  // a source writing one picture every 50 ms, as an encoder pipe does
  let starts = 0, stops = 0, kfs = 0;
  const source = {
    start(onAu) { starts++; timer = setInterval(() => onAu(Buffer.from([0, 0, 0, 1, 0x65, 1]), Date.now()), 50); },
    keyframe() { kfs++; return true; },
    stop() { stops++; clearInterval(timer); },
    on() {},
  };
  const feed = await pipeCamera(meet, source);
  await new Promise((r) => setTimeout(r, 300));
  const st0 = await meet.state();
  assert.equal(st0.boot, 1); assert.equal(st0.opened, 1); assert.ok(st0.written > 0, 'pictures reach the first seat');

  const rejoined = new Promise((res) => meet.on('rejoined', res));
  await meet.call('reload-me');
  await rejoined;
  // the seat is back: within the seat's own join time plus a little, the camera is open on it and pictures arrive
  const t0 = Date.now();
  let st = null;
  while (Date.now() - t0 < SEAT_MS + 8000) {
    st = await meet.state();
    if (st.boot === 2 && st.opened >= 1 && st.written > 0) break;
    await new Promise((r) => setTimeout(r, 250));
  }
  assert.equal(st.boot, 2, 'a new core process');
  assert.equal(st.joined, true, 'the new seat is seated');
  assert.equal(st.opened, 1, 'the camera is open on the seat that came back: ' + JSON.stringify(st));
  assert.ok(st.written > 0, 'pictures reach the seat that came back: ' + JSON.stringify(st));
  assert.equal(starts, 1, 'the encoder is never restarted for a rejoin');
  assert.equal(stops, 0);
  assert.ok(kfs >= 1, 'the new links are asked for a keyframe');
  assert.equal(feed.stats().reopens, 1);
  assert.equal(feed.stats().live, true, 'the camera says it is on the air');
  assert.ok(feed.stats().sent > 0 && feed.stats().lastSentAt > t0, 'pictures went out after the rejoin');
  await feed.stop();
  await meet.leave();
  await t.close();
});
