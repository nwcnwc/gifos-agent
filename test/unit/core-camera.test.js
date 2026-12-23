// The H.264 camera in core mode (core-child.cjs camOpen / camAu, transport-core.js writeAu, meeting.js _h264Out) and the
// host key of a hosted room handed to the core's storage. A fake signed core records what the child gives it.
import test from 'node:test';
import assert from 'node:assert/strict';
import { coreTransport, Meeting } from '../../src/index.js';
import { signSite, testKey } from './signed-site.js';

const fakeFetch = (files) => async (url) => {
  const p = new URL(url).pathname;
  if (!(p in files)) return { ok: false, status: 404, text: async () => '', arrayBuffer: async () => new ArrayBuffer(0) };
  return { ok: true, status: 200, text: async () => files[p], arrayBuffer: async () => new TextEncoder().encode(files[p]).buffer };
};
const NAME = "Cam (B's assistant)";
const KEY = testKey();

// createMeeting keeps opts.media and the storage; camera() makes a recording source; video.out.open records its track
const HOST = `
let media, storage, written = [], opened = null, keyFn = null, closedPorts = [];
module.exports = {
  async loadSite(origin, o) { const r = await o.fetch(origin + '/js/core/files.json'); return { files: JSON.parse(await r.text()) }; },
  createMeeting(opts) {
    media = opts.media; storage = opts.storage;
    const agent = {
      version: 1, on() {},
      async call(name, a) {
        if (name === 'leave') return { ok: true };
        if (name === 'video.out.open') { opened = { hasTrack: !!(a && a.track && a.track.isCam), blur: a.blur }; return { ok: true, port: 'p1', blur: a.blur }; }
        if (name === 'video.out.close') { closedPorts.push(a.port); return { ok: true }; }
        if (name === 'ask-key') { keyFn('pli'); return { ok: true }; }
        if (name === 'state') return { ok: true, state: { h264: !!(media && media.h264), hostKey: storage['gifos_vadm_cam1.abc'] || null, opened, written, closedPorts } };
        return { ok: false, error: 'no such action: ' + name };
      },
    };
    return {
      agent: () => agent,
      camera(o) { return { track: { isCam: true }, write(au, ms) { written.push([Buffer.from(au).toString('hex'), typeof ms]); }, onKeyframe(fn) { keyFn = fn; }, stats: () => ({ frames: written.length }), close() {} }; },
      async close() {},
    };
  },
};`;

async function start(cfg) {
  const files = signSite({ 'js/core/node.js': HOST, 'js/core/files.json': JSON.stringify({ core: [], nodeMedia: { host: 'x.js', plane: 'y.js', video: 'z.js', h264: 'w.js' } }) }, KEY);
  const t = await coreTransport('https://example.test/run.html#room=cam1&v=abc', Object.assign({ name: NAME, fetch: fakeFetch(files), coreKeys: [KEY.pub] }, cfg));
  await t.ready(15000);
  const meet = new Meeting(t);
  meet.core = true;
  return { t, meet };
}

test('camera h264: the core gets media.h264, the camera opens as video.out with No blur, access units arrive whole, a keyframe ask comes back', async () => {
  const { t, meet } = await start({ camera: 'h264', store: { 'gifos_vadm_cam1.abc': 'k'.repeat(64) } });
  const cam = await meet.video.out.open({ codec: 'h264' });
  assert.equal(cam.blur, 0);
  const asks = [];
  cam.onKeyframe((why) => asks.push(why));
  cam.write(Buffer.from([0, 0, 0, 1, 0x65, 1, 2, 3]), 1234);
  cam.write(new Uint8Array([0, 0, 0, 1, 0x41, 9]));
  await meet.call('ask-key');
  await new Promise((r) => setTimeout(r, 200));
  const st = await meet.state();
  assert.equal(st.h264, true, 'media.h264 handed to the core');
  assert.equal(st.hostKey, 'k'.repeat(64), 'the hosted room key is in the core seat\'s storage');
  assert.deepEqual(st.opened, { hasTrack: true, blur: 0 });
  assert.deepEqual(st.written, [['0000000165010203', 'number'], ['000000014109', 'number']]);
  assert.deepEqual(asks, ['pli']);
  assert.equal((await cam.stats()).frames, 2);
  await cam.close();
  assert.deepEqual((await meet.state()).closedPorts, ['p1']);
  await meet.leave();
  await t.close();
});

test('camera h264: a seat joined without camera: h264 gets no media.h264', async () => {
  const { t, meet } = await start({});
  assert.equal((await meet.state()).h264, false);
  await meet.leave();
  await t.close();
});

test('camera h264: the core child dying while pictures and calls go to it ends the seat with left, never an uncaught error', async () => {
  const { t, meet } = await start({ camera: 'h264' });
  const cam = await meet.video.out.open({ codec: 'h264' });
  const left = new Promise((res) => meet.on('left', res));
  const au = Buffer.from([0, 0, 0, 1, 0x41, 9]);
  const pump = setInterval(() => { for (let i = 0; i < 20; i++) cam.write(au, Date.now()); meet.state().catch(() => {}); }, 1);
  await new Promise((r) => setTimeout(r, 50));
  process.kill(t.pid, 'SIGKILL');
  const why = await Promise.race([left, new Promise((r) => setTimeout(() => r('no left'), 5000))]);
  await new Promise((r) => setTimeout(r, 100));
  clearInterval(pump);
  assert.notEqual(why, 'no left');
  assert.equal(why.why, 'core-exited');
  assert.equal(cam.write(au, 1), false, 'a picture after the end is refused, not sent');
  await assert.rejects(meet.state(), /closed|stopped/);
});
