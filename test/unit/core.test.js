// The core transport over a fake site: the host comes from <origin>/js/core/node.js and carries the contract.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { coreTransport, Meeting } from '../../src/index.js';
import { signSite, testKey } from './signed-site.js';


// A stand-in for the site's Node host: one participant whose agent answers state/chat and emits events.
const HOST = `
let made = null;
module.exports = {
  async loadSite(origin, o) { const r = await o.fetch(origin + '/js/core/files.json'); return { id: 'fake', files: await r.json() }; },
  createMeeting(opts) {
    const handlers = new Set();
    opts.storage.gifos_room_seed = opts.storage.gifos_room_seed || 'seed-1';
    const agent = {
      version: 1,
      on(t, f) { handlers.add(f); },
      async call(name, args) {
        if (name === 'state') return { ok: true, state: { joined: true, me: { name: opts.storage.gifos_name } } };
        if (name === 'chat') { for (const f of handlers) f({ type: 'line', data: { kind: 'chat', text: args.text, final: true, toMe: true, trust: 'own' } }); return { ok: true, id: 'm1' }; }
        if (name === 'leave') return { ok: true };
        return { ok: false, error: 'No such action: ' + name + '.' };
      },
    };
    made = { url: opts.url, session: opts.session, closed: false };
    module.exports.made = made;
    return { agent: () => agent, async close() { made.closed = true; } };
  },
};`;

function fakeFetch(files) {
  return async (url) => {
    const p = new URL(url).pathname;
    if (!(p in files)) return { ok: false, status: 404, text: async () => '', arrayBuffer: async () => new ArrayBuffer(0) };
    return { ok: true, status: 200, text: async () => files[p], arrayBuffer: async () => new TextEncoder().encode(files[p]).buffer };
  };
}
const KEY = testKey();

test('core transport: host from the site, contract carried, profile kept', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gifos-agent-core-'));
  const fetch = fakeFetch(signSite({ 'js/core/node.js': HOST, 'js/core/files.json': '{"core":[]}' }, KEY));
  const t = await coreTransport('https://example.test/run.html#room=abc&agent=1', { name: 'Ada (Sam’s assistant)', profile: dir, fetch, coreKeys: [KEY.pub], noWebrtc: true });
  const meet = new Meeting(t);
  await t.ready(1000);
  assert.equal((await meet.state()).me.name, 'Ada (Sam’s assistant)');
  const it = meet.lines({ toMe: true });
  await meet.chat('hello');
  assert.equal((await it.next()).value.text, 'hello');
  await assert.rejects(meet.call('nope'), /No such action/);
  await meet.leave();
  const saved = JSON.parse(fs.readFileSync(path.join(dir, 'core-storage.json'), 'utf8'));
  assert.equal(saved.gifos_room_seed, 'seed-1', 'the person key is kept in the profile');
  assert.equal(saved.gifos_name, 'Ada (Sam’s assistant)');
  fs.rmSync(dir, { recursive: true, force: true });
});

test('core transport: a site without the core says so', async () => {
  const fetch = fakeFetch({});
  await assert.rejects(coreTransport('https://old.example.test/meet#room=abc', { name: 'A (B’s assistant)', fetch, coreKeys: [KEY.pub] }), /no GifOS core for agents/);
});

// THE SEAT FOLLOWS THE SITE: the core asks its host for one reload (js/core/node.js RELOAD, opts.onReload). For an update
// the transport starts a new core process on the same profile and session and the Meeting hears 'rejoined'; sent to the
// door, the seat ends with 'left' { reason }.
const RELOAD_HOST = `
let n = 0;
module.exports = {
  async loadSite(origin, o) { const r = await o.fetch(origin + '/js/core/files.json'); return { id: 'fake', files: await r.json() }; },
  createMeeting(opts) {
    const handlers = new Set();
    n++;
    opts.session.boots = String((+opts.session.boots || 0) + 1);
    // seated a moment after the agent API is up, as a real seat after its knock: 'joined' (the transport says 'rejoined' then)
    const agent = {
      version: 1,
      on(t, f) { handlers.add(f); if (handlers.size === 1) setTimeout(() => { for (const h of handlers) h({ type: 'joined', data: {} }); }, 30); },
      async call(name, args) {
        if (name === 'state') return { ok: true, state: { joined: true, release: opts.release, boots: opts.session.boots, follow: opts.followReleases } };
        if (name === 'reload-me') { setTimeout(() => opts.onReload({ reason: args.reason, latest: args.latest, url: opts.url }), 20); return { ok: true }; }
        if (name === 'leave') return { ok: true };
        return { ok: false, error: 'No such action: ' + name + '.' };
      },
    };
    return { agent: () => agent, async close() {} };
  },
};`;

test('core transport: an update reload starts the signed core again, same session, and says rejoined', async () => {
  const fetch = fakeFetch(signSite({ 'js/core/node.js': RELOAD_HOST, 'js/core/files.json': '{"core":[]}' }, KEY, { build: '0.9.28.5' }));
  const t = await coreTransport('https://example.test/run.html#room=abc&agent=1', { name: 'Ada (Sam’s assistant)', fetch, coreKeys: [KEY.pub], noWebrtc: true });
  const meet = new Meeting(t);
  await t.ready(2000);
  const st0 = await meet.state();
  assert.equal(st0.release, '0.9.28.5', 'the seat is told which release its core is');
  assert.equal(st0.follow, true, 'a seat follows releases by default');
  const pid0 = t.pid;
  const rejoined = new Promise((res) => meet.on('rejoined', res));
  let left = null; meet.on('left', (d) => { left = d; });
  await meet.call('reload-me', { reason: 'update', latest: '0.9.29' });
  const r = await rejoined;
  assert.deepEqual(r, { reason: 'update', from: '0.9.28.5', to: '0.9.28.5', seated: true });
  assert.notEqual(t.pid, pid0, 'a new core process');
  const st1 = await meet.state();
  assert.equal(st1.boots, '2', 'the session (sessionStorage) came across the reload');
  assert.equal(left, null, 'an update is not a leave');
  await meet.leave();
});

test('core transport: sent to the door, the seat ends with left and its reason', async () => {
  const fetch = fakeFetch(signSite({ 'js/core/node.js': RELOAD_HOST, 'js/core/files.json': '{"core":[]}' }, KEY));
  const t = await coreTransport('https://example.test/run.html#room=abc&agent=1', { name: 'Ada (Sam’s assistant)', fetch, coreKeys: [KEY.pub], noWebrtc: true, followReleases: false });
  const meet = new Meeting(t);
  await t.ready(2000);
  assert.equal((await meet.state()).follow, false);
  const left = new Promise((res) => meet.on('left', res));
  await meet.call('reload-me', { reason: 'password-changed' });
  const d = await left;
  assert.equal(d.reason, 'password-changed');
  assert.equal(meet.closed, true);
  await assert.rejects(meet.state(), /closed/);
});

test('core transport: too old for the relay restarts too; a restart loop ends the seat', async () => {
  const fetch = fakeFetch(signSite({ 'js/core/node.js': RELOAD_HOST, 'js/core/files.json': '{"core":[]}' }, KEY));
  const t = await coreTransport('https://example.test/run.html#room=abc&agent=1', { name: 'Ada (Sam’s assistant)', fetch, coreKeys: [KEY.pub], noWebrtc: true });
  const meet = new Meeting(t);
  await t.ready(2000);
  const reasons = [];
  meet.on('rejoined', (d) => reasons.push(d.reason));
  const left = new Promise((res) => meet.on('left', res));
  for (let i = 0; i < 5; i++) {
    const back = new Promise((res) => { const off = meet.on('rejoined', () => { off(); res(); }); });
    await meet.call('reload-me', { reason: 'too-old' });
    await back;
  }
  assert.deepEqual(reasons, ['too-old', 'too-old', 'too-old', 'too-old', 'too-old']);
  assert.equal((await meet.state()).boots, '6');
  await meet.call('reload-me', { reason: 'too-old' });
  const d = await left;
  assert.equal(d.why, 'restart-loop', 'the sixth restart in ten minutes ends the seat');
});

test('the core profile (person key, room password, host key) is the owner\'s alone, also one an older SDK made open', async () => {
  const { profileStore } = await import('../../src/transport-core.js');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gifos-prof-'));
  try {
    const prof = path.join(dir, 'profile');
    fs.mkdirSync(prof, { mode: 0o755 }); fs.chmodSync(prof, 0o755);
    fs.writeFileSync(path.join(prof, 'core-storage.json'), '{"gifos_vpw_room":"pw"}', { mode: 0o644 });
    fs.chmodSync(path.join(prof, 'core-storage.json'), 0o644);
    const st = profileStore(prof);
    assert.equal(fs.statSync(prof).mode & 0o777, 0o700, 'an open profile folder is tightened on load');
    assert.equal(fs.statSync(path.join(prof, 'core-storage.json')).mode & 0o777, 0o600, 'an open profile file is tightened on load');
    const fresh = path.join(dir, 'fresh');
    const st2 = profileStore(fresh);
    st2.set('gifos_vadm_room.v', 'hostkey'); st2.flush();
    assert.equal(fs.statSync(fresh).mode & 0o777, 0o700);
    assert.equal(fs.statSync(path.join(fresh, 'core-storage.json')).mode & 0o777, 0o600);
    st.set('x', 'y'); st.flush();
    assert.equal(fs.statSync(path.join(prof, 'core-storage.json')).mode & 0o777, 0o600);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
