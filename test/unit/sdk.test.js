// The SDK over a fake transport: it only carries the page's contract.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { Meeting, ACTIONS, agentName, lineMatches, agentUrl, roomOf, toWav } from '../../src/index.js';
import { candidates, shmFlags, SHM_MIN_BYTES } from '../../src/browser.js';

function fakeTransport(answers = {}) {
  const calls = [];
  let push = null;
  return {
    calls,
    emit: (type, data) => push({ type, data }),
    onEvent(fn) { push = fn; },
    async call(name, args) { calls.push([name, args]); const a = answers[name]; return typeof a === 'function' ? a(args) : (a || { ok: true }); },
    async close() { calls.push(['close']); },
  };
}
const tick = () => new Promise((r) => setImmediate(r));

test('a name must say whose agent it is', () => {
  assert.equal(agentName("Ada (Sam's assistant)"), "Ada (Sam's assistant)");
  assert.equal(agentName('Ada', 'Sam'), 'Ada (Sam’s assistant)');
  assert.throws(() => agentName('Sam'), /whose agent/);
  assert.throws(() => agentName(''), /name/);
});

test('lines(): toMe and trusted filters; never the agent’s own words', async () => {
  const t = fakeTransport();
  const meet = new Meeting(t);
  const it = meet.lines({ toMe: true, trusted: true });
  t.emit('line', { kind: 'speech', text: 'not to me', toMe: false, trust: 'own', final: true });
  t.emit('line', { kind: 'speech', text: 'Ada, a claim', toMe: true, trust: 'unchecked', final: true });
  t.emit('line', { kind: 'spoken', text: 'my own words', toMe: true, trust: 'own', final: true, mine: true });
  t.emit('line', { kind: 'speech', text: 'Ada, hello', toMe: true, trust: 'own', final: true });
  t.emit('line', { kind: 'chat', text: 'Ada, in chat', toMe: true, trust: 'own', final: true });
  const a = await it.next(); const b = await it.next();
  assert.equal(a.value.text, 'Ada, hello');
  assert.equal(b.value.text, 'Ada, in chat');
  t.emit('left', { reason: 'ended' });
  assert.equal((await it.next()).done, true, 'the iterator ends with the meeting');
  assert.ok(lineMatches({ kind: 'speech', trust: 'trusted', final: true }, { trusted: true }));
  assert.ok(!lineMatches({ kind: 'speech', trust: 'distrusted', final: true }, { trusted: true }));
  assert.ok(!lineMatches({ kind: 'speech', trust: 'own', final: true }, { fromAdmin: true }));
});

test('actions: ok answers resolve, a sentence from the page rejects with that sentence', async () => {
  const t = fakeTransport({ chat: (a) => (a.text === 'x' ? { ok: false, error: 'Slow mode: wait a few seconds before posting again.' } : { ok: true, id: 'm1' }) });
  const meet = new Meeting(t);
  assert.deepEqual(await meet.chat('hi'), { ok: true, id: 'm1' });
  await assert.rejects(meet.chat('x'), /Slow mode/);
  await meet.hand(true);
  await meet.stage.ask();
  await meet.app.run('chess');
  await meet.agenda.next();
  assert.deepEqual(t.calls.map((c) => c[0]), ['chat', 'chat', 'hand', 'stage.ask', 'app.run', 'agenda.next']);
});

test('say(): the SDK makes the voice, the page plays it and writes the words; resolves on say.done', async () => {
  const t = fakeTransport({ say: () => ({ ok: true, id: 'say1', ms: 100 }) });
  const meet = new Meeting(t, { tts: async () => ({ pcm: new Int16Array(240), rate: 24000 }) });
  const p = meet.say('Hello there');
  await tick(); await tick();
  const [name, args] = t.calls[0];
  assert.equal(name, 'say');
  assert.equal(args.text, 'Hello there');
  assert.equal(args.interrupt, 'stop', 'barge-in is the default');
  assert.equal(Buffer.from(args.wav, 'base64').toString('latin1', 0, 4), 'RIFF');
  t.emit('say.done', { id: 'say1', stopped: false });
  assert.equal((await p).id, 'say1');
  await assert.rejects(new Meeting(fakeTransport()).say('x'), /No voice/);
});

test('say(): a say.done that arrives before the page answers the call still resolves it', async () => {
  // A busy page can finish a short clip before the answer to the say call reaches Node.
  let t;
  t = fakeTransport({ say: () => { t.emit('say.done', { id: 'say7', stopped: false }); return { ok: true, id: 'say7', ms: 50 }; } });
  const meet = new Meeting(t, { tts: async () => ({ pcm: new Int16Array(240), rate: 24000 }) });
  const r = await Promise.race([meet.say('Quick'), new Promise((res) => setTimeout(() => res('hung'), 500))]);
  assert.notEqual(r, 'hung', 'say() waited for a say.done that had already come');
  assert.equal(r.id, 'say7');
});

test('say(): a say in flight ends when the seat moves to a new core or the meeting ends (it never hangs)', async () => {
  const hung = (p) => Promise.race([p, new Promise((res) => setTimeout(() => res('hung'), 500))]);
  let n = 0;
  const t = fakeTransport({ say: () => ({ ok: true, id: 'say' + (++n), ms: 5000 }) });
  const meet = new Meeting(t, { tts: async () => ({ pcm: new Int16Array(240), rate: 24000 }) });
  const p1 = meet.say('Long answer');
  await tick(); await tick();
  t.emit('rejoining', { reason: 'update' });
  const r1 = await hung(p1);
  assert.notEqual(r1, 'hung', 'a say across a rejoin hung');
  assert.equal(r1.stopped, 'rejoin');
  const p2 = meet.say('Another long answer');
  await tick(); await tick();
  t.emit('left', { reason: 'network', why: 'core-exited' });
  const r2 = await hung(p2);
  assert.notEqual(r2, 'hung', 'a say across a seat death hung');
  assert.equal(r2.stopped, 'closed');
  assert.equal(meet.saying.size, 0);
  assert.equal(meet.sayEarly.size, 0);
});

test('video.in: frames come only from the port that was opened; close stops it', async () => {
  const t = fakeTransport({ 'video.in.open': () => ({ ok: true, port: 'video.in:1', source: 'direct', blurred: true }) });
  const meet = new Meeting(t);
  const eye = await meet.video.in.open({ who: 'p2', fps: 2 });
  assert.equal(t.calls[0][1].as, 'jpeg', 'out of the page, frames are sampled');
  t.emit('video.in.frame', { port: 'video.in:1', w: 4, h: 2, blurred: true, ts: 1, jpeg: Buffer.from('abc').toString('base64') });
  const f = await eye.next();
  assert.equal(f.value.jpeg.toString(), 'abc');
  assert.equal(f.value.blurred, true);
  await eye.close();
  assert.deepEqual(t.calls[t.calls.length - 1], ['video.in.close', { port: 'video.in:1' }]);
  assert.equal((await eye.next()).done, true);
});

test('audio.out and video.out ports write through the contract', async () => {
  const t = fakeTransport({ 'audio.out.open': () => ({ ok: true, port: 'audio.out:1' }), 'video.out.open': () => ({ ok: true, port: 'video.out:2' }) });
  const meet = new Meeting(t);
  const mouth = await meet.audio.out.open({ rate: 24000 });
  await mouth.write(new Int16Array([1, 2, 3]));
  const cam = await meet.video.out.open({ width: 64, height: 36 });
  await cam.write(Buffer.from([0xff, 0xd8]));
  const names = t.calls.map((c) => c[0]);
  assert.deepEqual(names, ['audio.out.open', 'audio.out.write', 'video.out.open', 'video.out.write']);
  assert.equal(Buffer.from(t.calls[1][1].pcm, 'base64').length, 6);
  assert.equal(t.calls[1][1].text, '', 'audio with no words hands no words');
  await mouth.write(new Int16Array([4, 5]), { text: 'Hello there' });
  assert.equal(t.calls[4][0], 'audio.out.write');
  assert.equal(t.calls[4][1].text, 'Hello there', 'the words of that audio go with it (the agent\'s own transcript line)');
});

test('audio.out: a rate the port does not play (8 kHz camera sound) is resampled, so it lasts as long as it should', async () => {
  const t = fakeTransport({ 'audio.out.open': () => ({ ok: true, port: 'audio.out:1' }) });
  const meet = new Meeting(t);
  const out = await meet.audio.out.open({ rate: 8000 });
  assert.equal(t.calls[0][1].rate, 24000, 'the port opens at a rate it plays');
  for (let i = 0; i < 10; i++) await out.write(new Int16Array(800).map((_, j) => (j % 8) * 1000));   // 1 s in 100 ms pieces
  const written = t.calls.filter((c) => c[0] === 'audio.out.write').reduce((n, c) => n + Buffer.from(c[1].pcm, 'base64').length / 2, 0);
  assert.ok(Math.abs(written / 24000 - 1) < 0.002, '1 s of 8 kHz sound arrives as ' + (written / 24000).toFixed(3) + ' s at the port');
  const same = await meet.audio.out.open({ rate: 16000 });
  assert.equal(t.calls.filter((c) => c[0] === 'audio.out.open')[1][1].rate, 16000, 'a rate the port plays is kept');
  await same.write(new Int16Array([1, 2, 3]));
  const b = Buffer.from(t.calls[t.calls.length - 1][1].pcm, 'base64');
  assert.deepEqual([b.readInt16LE(0), b.readInt16LE(2), b.readInt16LE(4)], [1, 2, 3], 'and its samples go as they are');
});

test('tools(): JSON-schema tools that act in the meeting', async () => {
  const t = fakeTransport();
  const tools = new Meeting(t).tools();
  const chat = tools.find((x) => x.name === 'send_chat');
  assert.equal(chat.input_schema.required[0], 'text');
  await chat.run({ text: 'hi' });
  assert.deepEqual(t.calls[0], ['chat', { text: 'hi' }]);
});

test('helpers: agent address, room, WAV, browser order', () => {
  assert.match(agentUrl('https://gifos.app/meet/abc'), /\?agent=1$/);
  assert.match(agentUrl('http://127.0.0.1:8099/run.html#room=room1'), /#room=room1&agent=1$/);
  assert.equal(roomOf('https://gifos.app/meet/abc'), 'abc');
  assert.equal(roomOf('https://gifos.app/meet#room=abc'), 'abc');
  assert.equal(roomOf('http://127.0.0.1:8099/run.html#room=r1'), 'r1');
  const w = toWav(new Int16Array([0, 1]), 16000);
  assert.equal(w.readUInt32LE(24), 16000);
  assert.equal(w.length, 48);
  assert.deepEqual(candidates({ GIFOS_CHROME: '/x' }).map((c) => c.name), ['GIFOS_CHROME']);
  assert.deepEqual(candidates({}, 'linux', () => false, '/pw').map((c) => c.name), ['Playwright Chromium']);
});

test('shared memory stays on /dev/shm when it is a RAM disk with room (not temp files on an SD card)', () => {
  const big = () => ({ bsize: 4096, bavail: SHM_MIN_BYTES / 4096 });
  assert.deepEqual(shmFlags('linux', big), { ignoreDefaultArgs: ['--disable-dev-shm-usage'] });
  assert.deepEqual(shmFlags('linux', () => ({ bsize: 4096, bavail: 64 * 256 })), {});       // a container's 64 MB /dev/shm
  assert.deepEqual(shmFlags('linux', () => { throw new Error('ENOENT'); }), {});            // no /dev/shm
  assert.deepEqual(shmFlags('darwin', big), {});
  assert.deepEqual(shmFlags('win32', big), {});
});

test('join() drives a Playwright chromium the caller hands it', async () => {
  const { join } = await import('../../src/index.js');
  const seen = [];
  const chromium = {
    executablePath: () => process.execPath,   // a file that exists: the SDK's last candidate
    async launchPersistentContext(dir, o) { seen.push({ dir, headless: o.headless }); throw new Error('no browser in this test'); },
  };
  await assert.rejects(join('https://gifos.app/meet/abc', { name: "Ada (Sam's assistant)", chromium, profile: '/nonexistent/agent-profile' }), /Chrome or Edge|GIFOS_CHROME/);
  assert.ok(seen.length >= 1, 'the given chromium was asked to launch');
  assert.equal(seen[0].dir, '/nonexistent/agent-profile');
});

test('every link builder emits the fragment form', () => {
  // This package joins a link; it does not mint one. agentUrl is the only
  // exported function that writes a URL, and it keeps the room in the hash.
  const room = 'abc123';
  const v = 'a'.repeat(24);
  for (const link of [
    'https://gifos.app/meet#room=' + room,
    'https://gifos.app/meet#room=' + room + '&v=' + v,
    'https://gifos.app/cast#room=' + room + '&v=' + v + '&at=1',
  ]) {
    const out = new URL(agentUrl(link));
    assert.equal(out.pathname === '/meet' || out.pathname === '/cast', true);
    assert.equal(out.pathname.includes(room), false);
    assert.equal(new URLSearchParams(out.hash.replace(/^#/, '')).get('room'), room);
  }
});

test('old path forms and the fragment form both name the room', () => {
  const R = 'Room42';
  const V = '3783bb03122c41d92d295bab';
  assert.equal(roomOf('https://gifos.app/meet/' + R), R);
  assert.equal(roomOf('https://gifos.app/meet/' + R + '/' + V), R);
  assert.equal(roomOf('https://gifos.app/cast/' + R + '/' + V), R);
  assert.equal(roomOf('https://gifos.app/meet#room=' + R), R);
  assert.equal(roomOf('https://gifos.app/meet#room=' + R + '&v=' + V), R + '.' + V);
  assert.equal(roomOf('https://gifos.app/cast#room=' + R + '&v=' + V + '&at=1'), R + '.' + V);
  assert.equal(roomOf('https://gifos.app/versions/0.9.28.34/cast.html#room=' + R + '&v=' + V), R + '.' + V);
  assert.equal(roomOf('https://gifos.app/run.html#v=' + R + '&av=' + V + '&bc=1'), '', 'the old page-entry form names no room');
});

test('ACTIONS include rights and credentials', () => {
  assert.ok(ACTIONS.includes('rights'));
  assert.ok(ACTIONS.includes('credentials'));
});

test('rights() calls action rights and returns .rights', async () => {
  const held = { signed: true, meetings: 3, agentHost: 0, label: 'room20' };
  const t = fakeTransport({ rights: { ok: true, rights: held } });
  const meet = new Meeting(t);
  assert.deepEqual(await meet.rights(), held);
  assert.deepEqual(t.calls[0], ['rights', {}]);
});

test('useCredentials(bytes) sends base64 under gif_b64; useCredentials(path) reads the file', async () => {
  const held = { signed: true, meetings: 1 };
  const bytes = Buffer.from('GIF89a-bytes');
  const t = fakeTransport({ credentials: (a) => ({ ok: true, rights: Object.assign({ gif_b64: a.gif_b64 }, held) }) });
  const meet = new Meeting(t);
  const got = await meet.useCredentials(bytes);
  assert.equal(got.signed, true);
  assert.equal(got.meetings, 1);
  assert.equal(t.calls[0][0], 'credentials');
  assert.equal(t.calls[0][1].gif_b64, bytes.toString('base64'));
  const credPath = '/tmp/planrights28-node-cred.gif';
  await fs.writeFile(credPath, Buffer.from('from-path'));
  try {
    const t2 = fakeTransport({ credentials: (a) => ({ ok: true, rights: { signed: true, gif_b64: a.gif_b64 } }) });
    const r = await new Meeting(t2).useCredentials(credPath);
    assert.equal(r.gif_b64, Buffer.from('from-path').toString('base64'));
    assert.equal(t2.calls[0][0], 'credentials');
  } finally {
    await fs.unlink(credPath);
  }
});

test('meet.tv: lists through the core action; a release without it gives the interim path in a sentence', async () => {
  const t = fakeTransport({ 'tv.list': (a) => ({ ok: true, url: 'https://gifos.tv/porch/0123456789abcdef', got: a }) });
  const meet = new Meeting(t);
  const r = await meet.tv.list({ title: 'Porch' });
  assert.equal(r.url, 'https://gifos.tv/porch/0123456789abcdef');
  assert.deepEqual(r.got, { title: 'Porch' });
  assert.ok(ACTIONS.includes('tv.list') && ACTIONS.includes('tv.unlist') && ACTIONS.includes('tv.state'));
  const old = new Meeting(fakeTransport({ 'tv.list': { ok: false, error: 'No such action: tv.list.' } }));
  await assert.rejects(old.tv.list({ title: 'Porch' }), /cannot list a room from a seat yet.*Publish to GifOS\.tv.*--listed/);
  const other = new Meeting(fakeTransport({ 'tv.unlist': { ok: false, error: 'Only the room\'s host can list it.' } }));
  await assert.rejects(other.tv.unlist(), /^Error: Only the room's host/);
});

// ---- seated(): a full door is a wait, not an end ----
import { seated } from '../../src/index.js';

test('seated(): full, then joined, resolves', async () => {
  const t = fakeTransport(); const meet = new Meeting(t);
  const p = seated(meet, 5000);
  t.emit('full', { limit: 5 });
  await tick();
  t.emit('joined', { me: { id: 'a' } });
  assert.deepEqual((await p).me, { id: 'a' });
});

test('seated(): full, then the time-out, says the room is full', async () => {
  const t = fakeTransport(); const meet = new Meeting(t);
  const p = seated(meet, 30);
  t.emit('full', { limit: 5 });
  await assert.rejects(p, /The room is full \(limit 5\) and this seat holds no right that the door admits; it keeps knocking\./);
});

test('seated(): a full door seen only in the state at the time-out still counts', async () => {
  const t = fakeTransport({ state: { ok: true, state: { full: { limit: 7 } } } }); const meet = new Meeting(t);
  await assert.rejects(seated(meet, 30), /limit 7/);
  const t2 = fakeTransport({ state: { ok: true, state: { full: null } } });
  await assert.rejects(seated(new Meeting(t2), 30), /did not seat this agent in/);
});

test('seated(): an early left rejection is handled when the caller attaches its catch at creation', async () => {
  const t = fakeTransport(); const meet = new Meeting(t);
  let unhandled = 0; const h = () => { unhandled++; };
  process.on('unhandledRejection', h);
  const sit = seated(meet, 5000); sit.catch(() => {});
  t.emit('left', { reason: 'manual' });
  await new Promise((r) => setTimeout(r, 20));
  process.off('unhandledRejection', h);
  assert.equal(unhandled, 0);
  await assert.rejects(sit, /left the meeting \(manual\)/);
});

test('seated(): full does not reject', async () => {
  const t = fakeTransport(); const meet = new Meeting(t);
  let settled = false; const p = seated(meet, 5000).then(() => { settled = true; }, () => { settled = true; });
  t.emit('full', { limit: 5 }); await new Promise((r) => setTimeout(r, 20));
  assert.equal(settled, false);
  t.emit('joined', {}); await p;
});
