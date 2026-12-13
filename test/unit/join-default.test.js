// A plain join() joins on the core (no browser); { core: false } is the browser. One switch, no silent fallback.
import test from 'node:test';
import assert from 'node:assert/strict';
import { join, joinMode, BROWSER_ONLY_OPTIONS, Meeting } from '../../src/index.js';

const L = 'https://x.test/meet#room=a';
const NAME = 'Ada (Sam’s assistant)';
const code = (c) => (e) => { assert.equal(e.code, c, 'code of: ' + e.message); return true; };

// A fake core transport that seats at once, and a fake chromium that records its launch.
function fakeCore(seen) {
  return async (url, cfg) => {
    seen.push({ url, cfg });
    let push = null;
    return {
      onEvent(fn) { push = fn; setTimeout(() => push({ type: 'joined', data: {} }), 5); },   // the seated seat says so (it also clears join()'s time-out)
      async ready() {}, async close() {},
      async call(name) { return name === 'state' ? { ok: true, state: { joined: true } } : { ok: true }; },
    };
  };
}
function fakeChromium(launched) {
  return {
    executablePath: () => process.execPath,
    async launchPersistentContext(dir, o) {
      launched.push({ dir, headless: o.headless });
      const page = { exposeBinding: async () => {}, addInitScript: async () => {}, on() {}, goto: async () => { throw new Error('fake-browser-stop'); }, waitForFunction: async () => {} };
      return { pages: () => [page], newPage: async () => page, close: async () => {} };
    },
  };
}

test('joinMode: core by default, true is the same, false is the browser, anything else is invalid-option', () => {
  assert.equal(joinMode({}), 'core');
  assert.equal(joinMode({ core: true }), 'core');
  assert.equal(joinMode({ core: undefined }), 'core');
  assert.equal(joinMode({ core: false }), 'browser');
  for (const bad of ['false', 0, 1, '']) assert.throws(() => joinMode({ core: bad }), code('invalid-option'));
});

test('a plain join() seats on the core and starts no browser', async () => {
  const seen = [], launched = [];
  const meet = await join(L, { name: NAME, voice: false, _core: fakeCore(seen), profile: '/nonexistent/p' });
  assert.equal(meet.core, true);
  assert.equal(seen.length, 1);
  assert.equal(launched.length, 0);
  assert.equal(meet.page, undefined);
  const again = await join(L, { name: NAME, voice: false, core: true, _core: fakeCore(seen), profile: '/nonexistent/p' });
  assert.equal(again.core, true);
  assert.equal(seen.length, 2);
  await meet.close(); await again.close();
});

test('join(url, { core: false }) goes to the browser (Playwright), not the core', async () => {
  const seen = [], launched = [];
  await assert.rejects(join(L, { name: NAME, voice: false, core: false, joinMs: 50, chromium: fakeChromium(launched), _core: fakeCore(seen), profile: '/nonexistent/p' }), /fake-browser-stop/);
  assert.equal(launched.length, 1);
  assert.equal(seen.length, 0);
});

test('a browser-only option without core: false is invalid-option and names both', async () => {
  const seen = [];
  for (const k of BROWSER_ONLY_OPTIONS) {
    const o = { name: NAME, voice: false, _core: fakeCore(seen), [k]: k === 'args' ? ['--x'] : k === 'headless' ? false : {} };
    await assert.rejects(join(L, o), (e) => code('invalid-option')(e) && e.message.includes(k) && e.message.includes('{ core: false }'));
    await assert.rejects(join(L, Object.assign({}, o, { core: true })), code('invalid-option'));
  }
  assert.equal(seen.length, 0, 'nothing started');
  assert.deepEqual([...BROWSER_ONLY_OPTIONS].sort(), ['args', 'chromium', 'headless']);
});

test('core-unavailable keeps its code, ends with the { core: false } sentence, and starts no browser', async () => {
  const launched = [];
  const core = async () => { const e = new Error('This site has no GifOS core for agents.'); e.code = 'core-unavailable'; throw e; };
  await assert.rejects(join(L, { name: NAME, voice: false, _core: core, profile: '/nonexistent/p' }), (e) => {
    assert.equal(e.code, 'core-unavailable');
    assert.ok(e.message.startsWith('This site has no GifOS core for agents.'));
    assert.ok(e.message.endsWith('pass { core: false }.'), e.message);
    assert.match(e.message, /Playwright/);
    return true;
  });
  assert.equal(launched.length, 0);
  // another error code passes through untouched
  const other = async () => { const e = new Error('The site could not be read.'); e.code = 'site-unreachable'; throw e; };
  await assert.rejects(join(L, { name: NAME, voice: false, _core: other, profile: '/nonexistent/p' }), (e) => e.code === 'site-unreachable' && !/core: false/.test(e.message));
});

test('methods the core does not have reject with not-on-core on a core seat, and work on a browser seat', async () => {
  const meet = await join(L, { name: NAME, voice: false, _core: fakeCore([]), profile: '/nonexistent/p' });
  for (const f of [() => meet.stage.play('/x.webm'), () => meet.stage.playing(), () => meet.stage.stop()]) {
    await assert.rejects(f(), (e) => code('not-on-core')(e) && /core: false/.test(e.message));
  }
  await meet.close();
  const browserSeat = new Meeting({ onEvent() {}, async call() { return { ok: true }; }, async close() {}, async playing() { return { playing: false }; }, async playFile() { return { ok: true }; } });
  assert.equal(await browserSeat.stage.playing(), null);
});

test('camera: h264 is core-only: fine by default, invalid-option with { core: false }', async () => {
  const seen = [];
  const meet = await join(L, { name: NAME, voice: false, camera: 'h264', _core: fakeCore(seen), profile: '/nonexistent/p' });
  assert.equal(seen[0].cfg.camera, 'h264');
  assert.equal(meet.core, true);
  await meet.close();
  await assert.rejects(join(L, { name: NAME, camera: 'h264', core: false }), code('invalid-option'));
});
