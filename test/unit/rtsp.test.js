// src/rtsp.js: SDP, auth, RTP H.264 depacketizing, the RTP clock, SPS reading, and the source against a fake camera.
import test from 'node:test';
import assert from 'node:assert/strict';
import { parseSdp, resolveControl, parseChallenges, digestHeader, h264Depacketizer, rtpClock, spsInfo, parseRtp, redact, g711, rtspCamera } from '../../src/rtsp.js';
import { fakeCamera, packetize, picture, rtp, SPS, PPS } from './rtsp-fake.js';

const nalTypes = (au) => { const t = []; for (let i = 0; i + 4 < au.length; i++) if (au[i] === 0 && au[i + 1] === 0 && au[i + 2] === 0 && au[i + 3] === 1) t.push(au[i + 4] & 0x1f); return t; };
const picIndex = (au) => { for (let i = 0; i + 8 < au.length; i++) if (au[i] === 0 && au[i + 1] === 0 && au[i + 2] === 0 && au[i + 3] === 1 && [1, 5].includes(au[i + 4] & 0x1f)) return au.readUInt32BE(i + 5); return -1; };
const until = async (fn, ms = 5000) => { const t0 = Date.now(); while (!fn()) { if (Date.now() - t0 > ms) throw new Error('timed out'); await new Promise((r) => setTimeout(r, 10)); } };

test('parseSdp: the H.264 track, its payload type, parameter sets and controls; G.711 sound; H.265 is named', () => {
  const s = parseSdp('v=0\r\ns=x\r\na=control:*\r\nm=video 0 RTP/AVP 97\r\na=rtpmap:97 H264/90000\r\na=fmtp:97 profile-level-id=42c016; packetization-mode=1; sprop-parameter-sets=' +
    SPS.toString('base64') + ',' + PPS.toString('base64') + '\r\na=control:trackID=1\r\nm=audio 0 RTP/AVP 8\r\na=control:trackID=2\r\n');
  assert.equal(s.video.pt, 97);
  assert.equal(s.video.mode, 1);
  assert.ok(s.video.sps.equals(SPS) && s.video.pps.equals(PPS));
  assert.equal(s.video.control, 'trackID=1');
  assert.equal(s.control, '*');
  assert.deepEqual([s.audio.enc, s.audio.rate, s.audio.carried, s.audio.control], ['PCMA', 8000, true, 'trackID=2']);
  const h = parseSdp('v=0\nm=video 0 RTP/AVP 96\na=rtpmap:96 H265/90000\nm=audio 0 RTP/AVP 97\na=rtpmap:97 MPEG4-GENERIC/16000/1\n');
  assert.equal(h.video, null); assert.equal(h.h265, true); assert.deepEqual(h.videoCodecs, ['H265']);
  assert.equal(h.audio.carried, false);
});

test('resolveControl: absolute, *, relative against a base with or without its slash', () => {
  assert.equal(resolveControl('rtsp://h/live/', 'trackID=0'), 'rtsp://h/live/trackID=0');
  assert.equal(resolveControl('rtsp://h/live', 'trackID=0'), 'rtsp://h/live/trackID=0');
  assert.equal(resolveControl('rtsp://h/live/', '*'), 'rtsp://h/live/');
  assert.equal(resolveControl('rtsp://h/live/', null), 'rtsp://h/live/');
  assert.equal(resolveControl('rtsp://h/live/', 'rtsp://h/other/track1'), 'rtsp://h/other/track1');
});

test('digest auth: the RFC 2617 example; challenges with several schemes', () => {
  const ch = parseChallenges(['Digest realm="testrealm@host.com", qop="auth,auth-int", nonce="dcd98b7102dd2f0e8b11d0f600bfb0c093", opaque="5ccc069c403ebaf9f0171e9517f40e41"', 'Basic realm="x"']);
  assert.deepEqual(ch.map((c) => c.scheme), ['digest', 'basic']);
  const h = digestHeader({ method: 'GET', uri: '/dir/index.html', user: 'Mufasa', pass: 'Circle Of Life', ch: ch[0].p, nc: 1, cnonce: '0a4f113b' });
  assert.match(h, /response="6629fae49393a05397450978507c4ef1"/);
  assert.match(h, /qop=auth, nc=00000001, cnonce="0a4f113b"/);
  assert.match(h, /opaque="5ccc069c403ebaf9f0171e9517f40e41"/);
  const noQop = digestHeader({ method: 'DESCRIBE', uri: 'rtsp://h/x', user: 'u', pass: 'p', ch: { realm: 'r', nonce: 'n' } });
  assert.doesNotMatch(noQop, /qop=/);
});

test('redact: user name and password leave every rtsp URL', () => {
  assert.equal(redact('cannot reach rtsp://admin:s3cret@10.0.0.9:554/a and rtsp://h/b'), 'cannot reach rtsp://***@10.0.0.9:554/a and rtsp://h/b');
});

function feed(units, o = {}) {
  const aus = [];
  const d = h264Depacketizer((nals, ts, idr) => aus.push({ nals, ts, idr }));
  if (o.sprop) d.setParams(SPS, PPS);
  let seq = o.seq0 || 0;
  for (const [ts, list, drop] of units) {
    const pk = packetize(list);
    pk.forEach((p, k) => { const s = seq++; if (drop && drop.includes(k)) return; d.push(parseRtp(rtp(96, s, ts, k === pk.length - 1, p))); });
  }
  return { aus, d };
}

test('depacketizer: single NAL, STAP-A and FU-A into whole pictures; SDP parameter sets before an IDR; sequence wrap', () => {
  const units = []; for (let i = 0; i < 12; i++) units.push([i * 3000, picture(i, 10)]);
  const { aus, d } = feed(units, { sprop: true, seq0: 65530 });
  assert.equal(aus.length, 12);
  assert.deepEqual(aus[0].nals.map((n) => n[0] & 0x1f), [7, 8, 5]);
  assert.equal(aus[0].nals[2].length, 2600);               // the FU-A fragments joined again
  assert.ok(aus[0].nals[2].equals(picture(0, 10)[0]));
  assert.deepEqual(aus[3].nals.map((n) => n[0] & 0x1f), [6, 1]);   // STAP-A
  assert.deepEqual(aus[1].nals.map((n) => n[0] & 0x1f), [1]);
  assert.equal(aus[10].idr, true);
  assert.equal(d.stats().lost, 0);
});

test('depacketizer: a lost FU-A middle, a lost FU-A end or a lost single packet drops pictures until the next whole IDR', () => {
  for (const [what, at, drop] of [['FU-A middle', 0, [1]], ['FU-A end', 0, [2]], ['FU-A start', 0, [0]], ['a P picture', 2, [0]]]) {
    const units = []; for (let i = 0; i < 25; i++) units.push([i * 3000, picture(i, 10), i === at ? drop : null]);
    const { aus, d } = feed(units, { sprop: true });
    const first = aus[0].nals.find((n) => (n[0] & 0x1f) === 5 || (n[0] & 0x1f) === 1);
    if (at === 0) assert.equal(first.readUInt32BE(1), 10, what + ': resumes at the next IDR');
    else { assert.equal(aus[0].nals.length >= 1 && aus.length, 2 + 15, what + ': pictures 0,1 then 10..24'); assert.equal(aus[2].idr, true); }
    assert.ok(d.stats().dropped >= 1, what);
    assert.equal(d.stats().lost, what === 'FU-A start' ? 0 : 1, what + ' (a stream that starts mid-picture has no gap to count)');
  }
});

test('depacketizer: STAP-B / MTAP / FU-B are dropped (counted) and break their picture; no IDR at start means nothing out', () => {
  const aus = [];
  const d = h264Depacketizer((nals) => aus.push(nals));
  d.push(parseRtp(rtp(96, 1, 0, true, Buffer.from([0x60 | 1, 1, 2]))));        // a P picture before any IDR: dropped
  d.push(parseRtp(rtp(96, 2, 10, true, Buffer.from([0x19, 0, 0, 0, 2, 0x65, 9]))));   // STAP-B
  d.push(parseRtp(rtp(96, 3, 20, true, Buffer.from([0x1a, 1, 2, 3]))));        // MTAP16
  assert.equal(aus.length, 0);
  assert.equal(d.stats().unsupported, 2);
  d.push(parseRtp(rtp(96, 4, 30, true, Buffer.from([0x65, 1, 2]))));
  assert.equal(aus.length, 1, 'an IDR starts the stream (no parameter sets known: handed on as is)');
});

test('depacketizer: B-frames (pictures out of display order) are left out; a referenced one stops pictures until the next IDR', () => {
  const pic = (i, hdr) => { const b = Buffer.alloc(300, i); b[0] = hdr; b.writeUInt32BE(i, 1); return [b]; };
  // decode order of IBBP with non-reference Bs (nal_ref_idc 0): I0 P3 B1 B2 P6 B4 B5 ... IDR every 12 (display index * 3000)
  const units = [];
  for (let g = 0; g < 2; g++) {
    const o = g * 12;
    units.push([o * 3000, pic(o, 0x65)]);
    for (let p = 3; p <= 9; p += 3) { units.push([(o + p) * 3000, pic(o + p, 0x41)]); units.push([(o + p - 2) * 3000, pic(o + p - 2, 0x01)]); units.push([(o + p - 1) * 3000, pic(o + p - 1, 0x01)]); }
  }
  const { aus, d } = feed(units, { sprop: true });
  assert.deepEqual(aus.map((a) => a.ts / 3000), [0, 3, 6, 9, 12, 15, 18, 21], 'only I and P pictures, in display order');
  assert.equal(d.stats().reordered, 12); assert.equal(d.stats().reorderedRef, 0); assert.equal(d.stats().dropped, 0);
  // a B-pyramid: the first B of each pair is a reference (nal_ref_idc 2): it and what follows wait for the next IDR
  const u2 = [];
  for (let g = 0; g < 2; g++) {
    const o = g * 12;
    u2.push([o * 3000, pic(o, 0x65)]);
    for (let p = 3; p <= 9; p += 3) { u2.push([(o + p) * 3000, pic(o + p, 0x41)]); u2.push([(o + p - 1) * 3000, pic(o + p - 1, 0x41)]); u2.push([(o + p - 2) * 3000, pic(o + p - 2, 0x01)]); }
  }
  const r2 = feed(u2, { sprop: true });
  assert.deepEqual(r2.aus.map((a) => a.ts / 3000), [0, 3, 12, 15], 'I, the P before the first reference B, then the next IDR');
  assert.equal(r2.d.stats().reorderedRef, 2);
});

test('rtpClock: 32-bit wrap undone, spacing kept through a burst after a stall, never backwards, a jump anchors again', () => {
  const c = rtpClock(90000);
  const t0 = 1_000_000;
  let ts = 0xffffffff - 9000;
  const a = c.ms(ts, t0);
  ts = (ts + 6000) >>> 0; const b = c.ms(ts, t0 + 66);
  ts = (ts + 6000) >>> 0; const d = c.ms(ts, t0 + 133);       // across the wrap
  assert.equal(a, t0); assert.ok(Math.abs(b - a - 66.67) < 0.01); assert.ok(Math.abs(d - a - 133.33) < 0.01);
  // a 5 s stall: 75 pictures then arrive within 50 ms; the first is late by ~5 s (anchored again), the rest keep 66.7 ms apart
  const burst = [];
  for (let i = 0; i < 75; i++) { ts = (ts + 6000) >>> 0; burst.push(c.ms(ts, t0 + 133 + 5000 + Math.floor(i / 2))); }
  assert.equal(c.stats().anchors, 2);
  for (let i = 1; i < burst.length; i++) assert.ok(Math.abs(burst[i] - burst[i - 1] - 66.67) < 0.01, 'spacing ' + i);
  // a picture whose timestamp goes back (a B-frame) still moves forward
  const before = c.ms((ts - 3000) >>> 0, t0 + 6000);
  assert.ok(before > burst[74]); assert.equal(c.stats().backwards, 1);
  // a jump 1 h ahead anchors at wall time
  const j = c.ms((ts + 90000 * 3600) >>> 0, t0 + 6100);
  assert.equal(c.stats().anchors, 3);
  assert.ok(j > before && j < before + 2, 'anchored at wall time, or just after the last picture when that is later');
});

test('spsInfo: profile, level and size of baseline, main and high parameter sets', () => {
  assert.deepEqual(spsInfo(SPS), { profile: 'constrained baseline', profileIdc: 66, level: 2.2, width: 640, height: 360 });
  const main = spsInfo(Buffer.from('Z01AH9oBQBbsBEAAAAMAQAAADIPGDKg=', 'base64'));
  assert.deepEqual([main.profile, main.width, main.height, main.level], ['main', 1280, 720, 3.1]);
  const high = spsInfo(Buffer.from('Z2QAH6y0AoAt2AiAAAADAIAAABkHjBlQ', 'base64'));
  assert.deepEqual([high.profile, high.width, high.height, high.level], ['high', 1280, 720, 3.1]);
  assert.equal(spsInfo(Buffer.from([0x67, 0x42])), null);
});

test('g711: mu-law and A-law silence and peaks', () => {
  assert.deepEqual(Array.from(g711(Buffer.from([0xff, 0x7f, 0x00, 0x80]), 'PCMU')), [0, 0, -32124, 32124]);
  assert.deepEqual(Array.from(g711(Buffer.from([0xd5, 0x55, 0xaa, 0x2a]), 'PCMA')), [8, -8, 32256, -32256]);
});

// ---- against the fake camera --------------------------------------------------------------------------------------
async function play(cam, o, n = 15) {
  const aus = [], logs = [], ev = [];
  const src = rtspCamera(o.url, { log: (l) => logs.push(l), ...o });
  for (const k of ['connect', 'reconnect', 'exit']) src.on(k, (x) => ev.push([k, x]));
  src.start((au, ms) => aus.push({ au, ms }));
  return { src, aus, logs, ev, wait: (k = n, ms) => until(() => aus.length >= k, ms) };
}

test('rtspCamera over TCP with Digest auth: pictures from the first IDR, SPS + PPS before it, stats, TEARDOWN at stop', async () => {
  const cam = await fakeCamera({ auth: 'digest', user: 'viewer', pass: 'pa ss@1', startAt: 4 });
  const p = await play(cam, { url: cam.url('viewer:' + encodeURIComponent('pa ss@1')) });
  try {
    await p.wait(15);
    assert.deepEqual(nalTypes(p.aus[0].au), [7, 8, 5]);
    assert.equal(picIndex(p.aus[0].au), 10, 'pictures 4..9 (before the first IDR) are not handed on');
    for (let i = 1; i < 15; i++) assert.equal(picIndex(p.aus[i].au), 10 + i);
    for (let i = 1; i < 15; i++) assert.ok(p.aus[i].ms > p.aus[i - 1].ms);
    const st = p.src.stats();
    assert.equal(st.transport, 'tcp'); assert.equal(st.width, 640); assert.equal(st.height, 360); assert.equal(st.lost, 0); assert.ok(st.connected);
    assert.ok(cam.authHeaders.every((h) => h.startsWith('Digest ')));
    assert.equal(p.src.keyframe(), false);
  } finally {
    await p.src.stop();
    await until(() => p.ev.some((e) => e[0] === 'exit'));
    assert.ok(cam.requests.some((r) => r.method === 'TEARDOWN' && r.session === '12345678'));
    assert.deepEqual(p.ev.find((e) => e[0] === 'exit')[1], { code: 0, stopped: true });
    assert.ok(!p.logs.join('\n').includes('pa ss') && !p.logs.join('\n').includes('pa%20ss'), 'no password in the log');
    await cam.close();
  }
});

test('rtspCamera over UDP, and Basic auth', async () => {
  const cam = await fakeCamera({ auth: 'basic', user: 'u', pass: 'p' });
  const p = await play(cam, { url: cam.url('u:p'), transport: 'udp' });
  try {
    await p.wait(12);
    assert.equal(p.src.stats().transport, 'udp');
    assert.ok(cam.requests.find((r) => r.method === 'SETUP').transport.includes('client_port='));
    assert.ok(nalTypes(p.aus[0].au).includes(5));
  } finally { await p.src.stop(); await cam.close(); }
});

test("transport 'auto': UDP that brings nothing falls back to TCP and stays there", async () => {
  const cam = await fakeCamera({ udpSilent: true });
  const p = await play(cam, { url: cam.url(), transport: 'auto', udpWaitMs: 400 });
  try {
    await p.wait(10);
    assert.equal(p.src.stats().transport, 'tcp');
    const r = p.ev.find((e) => e[0] === 'reconnect');
    assert.equal(r[1].kind, 'udp-silent'); assert.equal(r[1].delayMs, 0);
    const setups = cam.requests.filter((x) => x.method === 'SETUP').map((x) => (/interleaved/.test(x.transport) ? 'tcp' : 'udp'));
    assert.deepEqual(setups, ['udp', 'tcp']);
  } finally { await p.src.stop(); await cam.close(); }
});

test("transport 'auto': a camera that refuses UDP (461) goes straight to TCP", async () => {
  const cam = await fakeCamera({ noUdp: true });
  const p = await play(cam, { url: cam.url(), transport: 'auto' });
  try { await p.wait(5); assert.equal(p.src.stats().transport, 'tcp'); assert.equal(p.ev.find((e) => e[0] === 'reconnect')[1].kind, 'udp-refused'); }
  finally { await p.src.stop(); await cam.close(); }
});

test('a wrong password: clear error, slow growing backoff, no exit, no tight loop, the password never logged', async () => {
  const cam = await fakeCamera({ auth: 'digest', user: 'viewer', pass: 'right' });
  const p = await play(cam, { url: cam.url('viewer:WrongSecret9'), authBackoffMs: 40 });
  try {
    await until(() => p.ev.filter((e) => e[0] === 'reconnect').length >= 4);
    const r = p.ev.filter((e) => e[0] === 'reconnect').map((e) => e[1]);
    assert.ok(r.every((x) => x.kind === 'auth' && /refused the user name or password/.test(x.reason)));
    assert.deepEqual(r.slice(0, 4).map((x) => x.delayMs), [40, 80, 160, 320]);
    assert.ok(!p.ev.some((e) => e[0] === 'exit'));
    assert.ok(cam.conns <= 5, 'one connection per try');
    assert.match(p.src.stats().problem, /refused the user name or password/);
    const all = p.logs.join('\n') + JSON.stringify(p.ev);
    assert.ok(!all.includes('WrongSecret9'), 'no password in logs or events');
  } finally { await p.src.stop(); await cam.close(); }
});

test('a dropped connection: reconnect, and the first picture after it is an IDR (P pictures before it are not handed on)', async () => {
  const cam = await fakeCamera({ startAt: 3 });
  const p = await play(cam, { url: cam.url(), backoffMs: 50 });
  try {
    await p.wait(13);                     // mid-GOP
    const before = p.aus.length;
    cam.dropAll();
    await until(() => p.ev.some((e) => e[0] === 'reconnect'));
    await until(() => p.aus.length >= before + 5);
    const after = p.aus.slice(before);
    assert.deepEqual(nalTypes(after[0].au), [7, 8, 5], 'an IDR with the SDP parameter sets');
    assert.equal(picIndex(after[0].au), 10, 'the new session starts at picture 3: 3..9 are not handed on');
    assert.ok(after[0].ms > p.aus[before - 1].ms, 'capture time never goes back');
    assert.equal(p.src.stats().reconnects, 1);
    assert.equal(p.ev.find((e) => e[0] === 'reconnect')[1].delayMs, 50);
  } finally { await p.src.stop(); await cam.close(); }
});

test('a camera that sends B-frames: they are left out, the rest goes on in order, and the camera owner is told once', async () => {
  const cam = await fakeCamera({ bFrames: true, gop: 9 });
  const p = await play(cam, { url: cam.url() });
  const problems = []; p.src.on('problem', (x) => problems.push(x));
  try {
    await p.wait(12);
    const idx = p.aus.map((a) => picIndex(a.au));
    assert.ok(idx.every((i) => i % 9 % 3 !== 2), 'no B picture handed on: ' + idx.join(','));
    for (let i = 1; i < idx.length; i++) assert.equal(idx[i], idx[i - 1] + (idx[i - 1] % 9 % 3 === 1 ? 2 : 1), 'every I and P picture, in order');
    const st = p.src.stats();
    assert.ok(st.bFrames >= 3); assert.equal(st.bFramesRef, 0); assert.equal(st.dropped, 0);
    assert.match(st.problem, /B-frames/);
    assert.equal(problems.length, 1); assert.equal(problems[0].kind, 'b-frames');
    assert.equal(p.logs.filter((l) => /B-frames/.test(l)).length, 1, 'said once');
  } finally { await p.src.stop(); await cam.close(); }
});

test('a stall (no video while the connection stays): ends the session and starts again', async () => {
  const cam = await fakeCamera({});
  const p = await play(cam, { url: cam.url(), stallMs: 400, backoffMs: 30 });
  try {
    await p.wait(5);
    cam.paused = true;
    await until(() => p.ev.some((e) => e[0] === 'reconnect'));
    assert.equal(p.ev.find((e) => e[0] === 'reconnect')[1].kind, 'stall');
    cam.paused = false;
    const n = p.aus.length;
    await until(() => p.aus.length >= n + 5);
  } finally { await p.src.stop(); await cam.close(); }
});

test('a lost packet mid-stream: pictures stop until the next IDR, then go on', async () => {
  const cam = await fakeCamera({});
  cam.dropNext = (i, k) => i === 13 && k === 0;
  const p = await play(cam, { url: cam.url() });
  try {
    await until(() => p.aus.some((a) => picIndex(a.au) >= 25));
    const idx = p.aus.map((a) => picIndex(a.au));
    assert.ok(!idx.some((i) => i >= 13 && i < 20), 'pictures 13..19 dropped');
    assert.ok(idx.includes(20));
    assert.equal(p.src.stats().lost, 1);
  } finally { await p.src.stop(); await cam.close(); }
});

test('keepalive: GET_PARAMETER when the camera lists it, with the session', async () => {
  const cam = await fakeCamera({});
  const p = await play(cam, { url: cam.url(), keepaliveMs: 150 });
  try {
    await until(() => cam.requests.filter((r) => r.method === 'GET_PARAMETER').length >= 2);
    assert.equal(cam.requests.find((r) => r.method === 'GET_PARAMETER').session, '12345678');
  } finally { await p.src.stop(); await cam.close(); }
});

test('an H.265 camera: the source ends with a clear error and does not retry', async () => {
  const cam = await fakeCamera({ codec: 'H265' });
  const p = await play(cam, { url: cam.url(), backoffMs: 20 });
  try {
    await until(() => p.ev.some((e) => e[0] === 'exit'));
    const x = p.ev.find((e) => e[0] === 'exit')[1];
    assert.equal(x.kind, 'h265'); assert.match(x.error, /set the camera to H\.264/);
    await new Promise((r) => setTimeout(r, 150));
    assert.equal(cam.conns, 1);
    assert.ok(!p.ev.some((e) => e[0] === 'reconnect'));
  } finally { await p.src.stop(); await cam.close(); }
});

test('no sprop-parameter-sets and none in the stream: the IDR is handed on as is (the meeting camera waits for SPS/PPS)', async () => {
  const cam = await fakeCamera({ sprop: false });
  const p = await play(cam, { url: cam.url() });
  try { await p.wait(3); assert.deepEqual(nalTypes(p.aus[0].au), [5]); } finally { await p.src.stop(); await cam.close(); }
});

test("G.711 sound with o.audio: 'audio' events of PCM16 at 8 kHz", async () => {
  const cam = await fakeCamera({ audio: true });
  const got = [];
  const p = await play(cam, { url: cam.url(), audio: true });
  p.src.on('audio', (a) => got.push(a));
  try {
    await until(() => got.length >= 5);
    assert.equal(got[0].rate, 8000); assert.equal(got[0].pcm.length, 160); assert.ok(got[0].pcm instanceof Int16Array);
    assert.equal(p.src.stats().audio, 'PCMU');
    assert.ok(cam.requests.filter((r) => r.method === 'SETUP').length === 2);
  } finally { await p.src.stop(); await cam.close(); }
});
