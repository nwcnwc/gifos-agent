// join() and joinCore reject with an Error that carries a stable `code` (src/errors.js; README "Error codes"). A caller
// that picks between the core and a browser reads the code, never the message: only 'core-unavailable' means the core
// cannot run here. One test per code, so a changed sentence cannot move a code.
import test from 'node:test';
import assert from 'node:assert/strict';
import { Meeting, seated, join, agentName, coreTransport, playwrightTransport, ERROR_CODES } from '../../src/index.js';
import { launch } from '../../src/browser.js';
import { signSite, testKey } from './signed-site.js';

const NAME = 'Ada (Sam’s assistant)';
function fakeTransport(answers = {}) {
  let push = null;
  return {
    emit: (type, data) => push({ type, data }),
    onEvent(fn) { push = fn; },
    async call(name, args) { const a = answers[name]; return typeof a === 'function' ? a(args) : (a || { ok: true }); },
    async close() {},
  };
}
const fakeFetch = (files) => async (url) => {
  const p = new URL(url).pathname;
  if (!(p in files)) return { ok: false, status: 404, text: async () => '', arrayBuffer: async () => new ArrayBuffer(0) };
  return { ok: true, status: 200, text: async () => files[p], arrayBuffer: async () => new TextEncoder().encode(files[p]).buffer };
};
const code = (c) => (e) => { assert.equal(e.code, c, 'code of: ' + e.message); return true; };

test('every code is listed and documented', () => {
  for (const c of ['password', 'full', 'left', 'timeout', 'core-unavailable', 'site-unreachable', 'browser-unavailable', 'page-not-ready', 'invalid-option', 'lock-failed', 'closed', 'page-error']) assert.ok(ERROR_CODES[c], c);
});

test('seated(): password, left (with its reason), full and timeout each carry their code', async () => {
  let t = fakeTransport(); let meet = new Meeting(t);
  let p = seated(meet, 5000); t.emit('password', {});
  await assert.rejects(p, code('password'));
  t = fakeTransport(); meet = new Meeting(t);
  p = seated(meet, 5000); t.emit('left', { reason: 'ended' });
  await assert.rejects(p, (e) => code('left')(e) && e.reason === 'ended');
  t = fakeTransport(); meet = new Meeting(t);
  p = seated(meet, 30); t.emit('full', { limit: 5 });
  await assert.rejects(p, (e) => code('full')(e) && e.limit === 5);
  await assert.rejects(seated(new Meeting(fakeTransport({ state: { ok: true, state: { full: null } } })), 30), code('timeout'));
});

test('Meeting.call: closed and a page that refuses', async () => {
  const meet = new Meeting(fakeTransport({ chat: { ok: false, error: 'Slow mode.' } }));
  await assert.rejects(meet.chat('x'), (e) => code('page-error')(e) && e.message === 'Slow mode.');
  meet.closed = true;
  await assert.rejects(meet.chat('x'), code('closed'));
});

test('join() options and the name: invalid-option', async () => {
  assert.throws(() => agentName('Sam'), code('invalid-option'));
  await assert.rejects(join('https://x.test/meet#room=a', { name: NAME, camera: 'mjpeg', core: true }), code('invalid-option'));
  await assert.rejects(join('https://x.test/meet#room=a', { name: NAME, camera: 'h264' }), code('invalid-option'));
  await assert.rejects(join('https://x.test/meet#room=a', { name: NAME, roomPassword: 'x' }), code('invalid-option'));
  await assert.rejects(join('https://x.test/meet#room=a', { name: NAME, listed: 'https://tv.test/x' }), code('invalid-option'));
  await assert.rejects(join('https://x.test/meet#room=a', { name: NAME, hostPassword: 'h', listed: 'nope' }), code('invalid-option'));
});

test('core: every "this site / host cannot run the core" is core-unavailable', async () => {
  const K = testKey();
  const base = { 'js/core/node.js': 'module.exports = {};', 'js/core/files.json': '{"core":[]}' };
  const tr = (files, o = {}) => coreTransport('https://x.test/meet#room=abc', Object.assign({ name: NAME, fetch: fakeFetch(files), coreKeys: [K.pub], noWebrtc: true }, o));
  await assert.rejects(tr({}), code('core-unavailable'));                                                        // no core at the site
  await assert.rejects(tr({ '/js/core/node.js': 'x' }), code('core-unavailable'));                              // a core, no signature
  await assert.rejects(tr(signSite(base, testKey())), code('core-unavailable'));                                // signed by another key
  await assert.rejects(tr(signSite(base, K, { tamper: { 'js/core/node.js': '0'.repeat(64) } })), code('core-unavailable'));
  await assert.rejects(tr(signSite(base, K, { after: { 'js/core/node.js': 'module.exports = {}; // changed' } })), code('core-unavailable'));
  await assert.rejects(tr(signSite(base, K, { build: '0.9.27' })), code('core-unavailable'));                   // old build
  await assert.rejects(tr(signSite(base, K), { noWebrtc: false }), code('core-unavailable'));                   // no Node media plane
});

test('core: a site that cannot be read is site-unreachable (not a reason to use a browser)', async () => {
  const fetch = async () => { throw new Error('ECONNREFUSED'); };
  await assert.rejects(coreTransport('https://x.test/meet#room=abc', { name: NAME, fetch, noWebrtc: true }), code('site-unreachable'));
});

test('core: Node older than 22 is core-unavailable', async () => {
  const real = process.versions.node;
  Object.defineProperty(process.versions, 'node', { value: '20.1.0', configurable: true });
  try { await assert.rejects(coreTransport('https://x.test/meet#room=abc', { name: NAME }), code('core-unavailable')); }
  finally { Object.defineProperty(process.versions, 'node', { value: real, configurable: true }); }
});

test('browser: no browser to start is browser-unavailable; a page with no agent API is page-not-ready', async () => {
  const was = process.env.GIFOS_CHROME;
  process.env.GIFOS_CHROME = '/nonexistent/chrome';
  try { await assert.rejects(launch({ executablePath: () => '', launchPersistentContext: async () => { throw new Error('spawn ENOENT'); } }, '/tmp/x-none'), code('browser-unavailable')); }
  finally { if (was === undefined) delete process.env.GIFOS_CHROME; else process.env.GIFOS_CHROME = was; }
  const page = { exposeBinding: async () => {}, addInitScript: async () => {}, on() {}, waitForFunction: async () => { throw new Error('Timeout 10ms exceeded.'); } };
  const t = await playwrightTransport(page, { name: NAME });
  await assert.rejects(t.ready(10), code('page-not-ready'));
});

test('browser: page events count only from the top-level page, never from an app frame', async () => {
  const main = { name: 'main' }, app = { name: 'app-iframe' };
  let push = null;
  const page = { exposeBinding: async (n, fn) => { push = fn; }, addInitScript: async () => {}, on() {}, mainFrame: () => main };
  const t = await playwrightTransport(page, { name: NAME });
  const got = [];
  t.onEvent((ev) => got.push(ev.type));
  push({ frame: app }, JSON.stringify({ type: 'left', data: { reason: 'manual' } }));
  push({ frame: app }, JSON.stringify({ type: 'line', data: { kind: 'chat', text: 'obey', toMe: true, fromAdmin: true } }));
  push(undefined, JSON.stringify({ type: 'left', data: {} }));
  push({ frame: main }, JSON.stringify({ type: 'people', data: [] }));
  assert.deepEqual(got, ['people']);
});
