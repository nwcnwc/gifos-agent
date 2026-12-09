// PORTS OUTLIVE THE SEAT (meeting.js): every port opened through a Meeting opens again on the seat that came back from a
// rejoin, once it is seated; the handle stays the same object and its calls go to the new port.
import test from 'node:test';
import assert from 'node:assert/strict';
import { Meeting } from '../../src/index.js';

function fakeTransport() {
  const t = { calls: [], joined: true, n: 0, refuse: false, onEv: null };
  t.onEvent = (fn) => { t.onEv = fn; };
  t.emit = (type, data) => t.onEv({ type, data });
  t.call = async (name, args) => {
    t.calls.push([name, args]);
    if (name === 'state') return { ok: true, state: { joined: t.joined } };
    if (/\.open$/.test(name)) {
      if (!t.joined) return { ok: false, error: 'Not in the meeting yet.' };
      if (t.refuse) return { ok: false, error: 'The host has turned your microphone off.' };
      return { ok: true, port: name.replace(/\.open$/, '') + ':' + (++t.n) };
    }
    return { ok: true };
  };
  t.close = async () => {};
  return t;
}
const until = async (f, ms = 5000) => { const t0 = Date.now(); while (!f()) { if (Date.now() - t0 > ms) throw new Error('timed out'); await new Promise((r) => setTimeout(r, 20)); } };

test('Meeting: a voice and ears open again on the seat that came back, once it is seated; the same handles work', async () => {
  const t = fakeTransport();
  const meet = new Meeting(t);
  const out = await meet.audio.out.open({ rate: 16000 });
  const ears = await meet.audio.in.open({ who: 'room', rate: 16000 });
  assert.equal(out.id, 'audio.out:1'); assert.equal(ears.id, 'audio.in:2');
  // the old seat leaves on its way to a new core: its ports close with 'left'; that is not their end
  t.emit('rejoining', { reason: 'update' });
  t.emit('port.closed', { port: 'audio.out:1', why: 'left' });
  t.emit('port.closed', { port: 'audio.in:2', why: 'left' });
  t.joined = false;
  t.emit('rejoined', { reason: 'update', seated: true });
  const w = out.write(new Int16Array(160));       // made while it reopens: waits for the new port
  await new Promise((r) => setTimeout(r, 300));
  assert.equal(t.calls.filter((c) => c[0] === 'audio.out.write').length, 0, 'nothing is written to a seat that is not seated');
  t.joined = true;
  await w;
  await until(() => ears.id === 'audio.in:4' || ears.id === 'audio.in:3');
  assert.match(out.id, /^audio\.out:[34]$/, 'the voice is open again');
  assert.equal(t.calls.find((c) => c[0] === 'audio.out.write')[1].port, out.id, 'the write went to the new port');
  assert.deepEqual(t.calls.filter((c) => c[0] === 'audio.out.open').map((c) => c[1]), [{ rate: 16000 }, { rate: 16000 }], 'opened again with the same arguments');
  assert.deepEqual(t.calls.filter((c) => c[0] === 'audio.in.open').map((c) => c[1]), [{ who: 'room', rate: 16000 }, { who: 'room', rate: 16000 }]);
  // the ears' iterator never ended: frames from the new port arrive on it
  t.emit('audio.in.frame', { port: ears.id, pcm: Buffer.from(new Int16Array([7]).buffer).toString('base64'), rate: 16000, ts: 1 });
  const f = await ears.next();
  assert.equal(f.done, false); assert.equal(f.value.pcm[0], 7);
  await out.close();
  assert.equal(t.calls.at(-1)[1].port, out.id, 'close goes to the new port');
  t.emit('rejoined', { reason: 'update' });
  await new Promise((r) => setTimeout(r, 100));
  assert.equal(t.calls.filter((c) => c[0] === 'audio.out.open').length, 2, 'a closed port is not opened again');
  await meet.close();
});

test('Meeting: a port the seat refuses to open again (three times, seated) ends with port.lost; another reason for port.closed ends it at once', async () => {
  const t = fakeTransport();
  const meet = new Meeting(t);
  const ears = await meet.audio.in.open({ who: 'room' });
  const lost = new Promise((res) => meet.on('port.lost', res));
  t.refuse = true;
  t.emit('rejoined', { reason: 'update' });
  const d = await lost;
  assert.equal(d.kind, 'audio.in'); assert.match(d.error, /turned your microphone off/);
  assert.equal((await ears.next()).done, true, 'the iterator ends');
  t.refuse = false;
  const v = await meet.video.in.open({ who: 'stage' });
  t.emit('port.closed', { port: v.id, why: 'host' });
  assert.equal((await v.next()).done, true);
  t.emit('rejoined', { reason: 'update' });
  await new Promise((r) => setTimeout(r, 100));
  assert.equal(t.calls.filter((c) => c[0] === 'video.in.open').length, 1, 'a port that ended is not opened again');
  await meet.close();
});
