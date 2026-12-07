#!/usr/bin/env node
// A security camera: a small computer with a camera module (a Raspberry Pi Zero 2 W or 4 with its hardware H.264
// encoder) hosts a private meeting and shows its camera there, with no browser and no re-encode. Viewers open the room's
// link, type the room password, and see the camera clear (a hosted room with a password, its host present, and the
// camera's own No blur: viewers need no camera of their own).
//
//   GIFOS_CORE_MODE=1 GIFOS_HOST_PASSWORD=... GIFOS_ROOM_PASSWORD=... node security-camera.mjs <room>
//        [--site https://gifos.app] [--state ./state] [--name "Porch (Sam's camera)"]
//        [--file test.h264 [--fps 15]]        play a raw H.264 file instead of the camera (a test)
//        [--rtsp rtsp://user:pass@cam/path]   an IP camera's RTSP stream (H.264), passed on with no re-encode;
//           [--rtsp-transport tcp|udp|auto] [--rtsp-audio]   the URL can also come from GIFOS_RTSP_URL (keeps the
//           camera's password out of the process list); --rtsp-audio carries the camera's G.711 sound
//        [-- <encoder command ...>]           the encoder, writing Annex B H.264 to stdout. Default (Raspberry Pi):
//           rpicam-vid -t 0 -n --codec h264 --inline --intra 15 --profile baseline --level 4 --width 1280 --height 720
//                      --framerate 15 -b 1200000 -o -
//
// --inline repeats the parameter sets before every keyframe (a viewer can start at any of them); --intra 15 makes one
// keyframe a second, which bounds how long a viewer who lost the picture waits (a pipe cannot ask the encoder for one).
// Needs Node 22 or later (core mode).
//
// It writes <state>/health.json every few seconds and exits non-zero when it cannot keep the camera on the air (the
// encoder stopped, no picture for 30 s, or not the room's host for two minutes): run it under a supervisor that starts
// it again (docs/security-camera.md has a systemd unit). A new GifOS release on the site: it exits 0, and the
// supervisor starts it on the new release.
import fs from 'node:fs';
import path from 'node:path';
import { join, watchSite, h264File, h264Process, pipeCamera, rtspCamera } from '../src/index.js';   // in your own project: from '@gifos-app/agent'

const argv = process.argv.slice(2);
const dd = argv.indexOf('--');
const own = dd >= 0 ? argv.slice(0, dd) : argv;
const opt = (k, d) => { const i = own.indexOf('--' + k); return i >= 0 ? own[i + 1] : d; };
const room = own[0];
const hostPassword = process.env.GIFOS_HOST_PASSWORD || '';
const roomPassword = process.env.GIFOS_ROOM_PASSWORD || '';
if (!room || room.startsWith('--') || !hostPassword || !roomPassword) {
  console.error('usage: GIFOS_CORE_MODE=1 GIFOS_HOST_PASSWORD=... GIFOS_ROOM_PASSWORD=... node security-camera.mjs <room> [--file x.h264] [-- encoder ...]');
  process.exit(2);
}
const SITE = opt('site', 'https://gifos.app').replace(/\/+$/, '');
const STATE = path.resolve(opt('state', 'state'));
const NAME = opt('name', 'Camera (a GifOS security camera)');
fs.mkdirSync(STATE, { recursive: true });
const log = (ev, o) => console.log(JSON.stringify({ t: new Date().toISOString(), ev, ...o }));
const writeJson = (f, o) => { fs.writeFileSync(f + '.tmp', JSON.stringify(o)); fs.renameSync(f + '.tmp', f); };
const fail = (m) => { log('fatal', { m }); writeJson(path.join(STATE, 'health.json'), { t: Date.now(), ok: false, why: m }); process.exit(1); };

const ENCODER = dd >= 0 ? argv.slice(dd + 1) : ['rpicam-vid', '-t', '0', '-n', '--codec', 'h264', '--inline', '--intra', '15', '--profile', 'baseline',
  '--level', '4', '--width', '1280', '--height', '720', '--framerate', '15', '-b', '1200000', '-o', '-'];
const RTSP = opt('rtsp', process.env.GIFOS_RTSP_URL || '');
let stopping = false;
// an RTSP camera reconnects on its own (backoff 1..30 s) and only ends when stopped or when it sends no H.264
const source = RTSP ? rtspCamera(RTSP, { transport: opt('rtsp-transport', 'tcp'), audio: own.includes('--rtsp-audio'), log: (m) => log('rtsp', { m }) })
  : opt('file') ? h264File(path.resolve(opt('file')), { fps: +opt('fps', 15) }) : h264Process(ENCODER[0], ENCODER.slice(1), { onStderr: () => {} });
source.on('exit', (x) => { if (!stopping) fail('the camera source stopped: ' + JSON.stringify(x)); });

const meet = await join(SITE + '/meet#room=' + encodeURIComponent(room), {
  name: NAME,
  core: true,                 // no browser: the meeting's own signed core runs in this process tree
  camera: 'h264',             // the seat's camera is the encoder's H.264
  hostPassword,               // this seat hosts the room
  roomPassword,               // and sets its door password (clear video needs one)
  voice: false,
  profile: path.join(STATE, 'profile'),
});
log('joined', { link: meet.link });
const feed = await pipeCamera(meet, source);   // No blur: the camera consents to clear video
log('camera', { on: true });
if (RTSP && own.includes('--rtsp-audio')) {          // the camera's G.711 sound on the seat's voice (8 kHz, sent in 100 ms pieces)
  const out = await meet.audio.out.open({ rate: 8000 });
  let pend = [], n = 0;
  source.on('audio', ({ pcm }) => {
    pend.push(pcm); n += pcm.length;
    if (n < 800) return;
    const all = new Int16Array(n); let o = 0;
    for (const p of pend) { all.set(p, o); o += p.length; }
    pend = []; n = 0;
    out.write(all).catch(() => {});
  });
}

watchSite(SITE, ({ to }) => { log('site.update', { to }); stopping = true; feed.stop().then(() => meet.leave()).finally(() => process.exit(0)); }, { everyMs: 5 * 60 * 1000 });
meet.on('left', (d) => fail('left the meeting: ' + JSON.stringify(d || {})));

let hostedAt = Date.now();
setInterval(async () => {
  const st = await meet.state().catch(() => null);
  const f = feed.stats();
  if (st && st.joined && st.me && st.me.admin) hostedAt = Date.now();
  const health = { t: Date.now(), ok: true, joined: !!(st && st.joined), host: !!(st && st.me && st.me.admin), people: st && st.people ? st.people.length : 0, pictures: f.aus, bytes: f.bytes, keyframeAsks: f.asks, lastPictureMsAgo: f.lastAuAt ? Date.now() - f.lastAuAt : null };
  if (source.stats) { health.rtsp = source.stats(); if (health.rtsp.problem) health.problem = health.rtsp.problem; }   // e.g. B-frames, a refused password
  writeJson(path.join(STATE, 'health.json'), health);
  if (Date.now() - hostedAt > 120000) fail('not hosting the room');
  // an RTSP camera that reboots is waited for (the source reconnects): 5 min; an encoder pipe: 30 s
  const noPicMs = RTSP ? 300000 : 30000;
  if (Date.now() - (f.lastAuAt || f.startedAt) > noPicMs) fail('no picture from the camera for ' + noPicMs / 1000 + ' s');
}, 5000);

const bye = async () => { stopping = true; await feed.stop().catch(() => {}); await meet.leave().catch(() => {}); process.exit(0); };
process.on('SIGINT', bye);
process.on('SIGTERM', bye);
