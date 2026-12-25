// roomPassword (a hosted room's door password): the room follows the configured one, and a seat that comes back to a room
// that has it already changes nothing. The page is faked: it holds a room password and answers the agent API's room ops.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { join, lockRoom } from '../../src/index.js';

// room: { pw } the room's password now. The page's own profile keeps kept (what it knocks with). The door asks when they differ.
function fakeChromium(room, profile) {
  const knocks = [], sets = [];
  return { knocks, sets,
    executablePath: () => process.execPath,
    async launchPersistentContext() {
      let push = null; const main = {};
      const page = {
        mainFrame: () => main, on() {},
        async exposeBinding(n, fn) { push = (type, data) => fn({ frame: main }, JSON.stringify({ type, data })); },
        async addInitScript(fn, cfg) { if (cfg && cfg.password) profile.kept = cfg.password; },
        async waitForFunction() {},
        async goto() { knocks.push(profile.kept); setTimeout(() => push(room.pw && profile.kept !== room.pw ? 'password' : 'joined', {}), 5); },
        async evaluate(fn, a) {
          const [name, args] = a;
          if (name === 'state') return { ok: true, state: { joined: false } };
          if (args.op === 'guard.state') return { ok: true, v: { password_set: !!room.pw, password_ok: room.pw === String(args.args.want) } };
          if (args.op === 'guard.password') { sets.push(args.args.value); room.pw = profile.kept = args.args.value; return { ok: true, v: { set: true } }; }
          return { ok: false, error: 'unknown' };
        },
      };
      return { pages: () => [page], async close() {} };
    } };
}
const top = fs.mkdtempSync(path.join(os.tmpdir(), 'gifos-roompw-'));
after(() => fs.rmSync(top, { recursive: true, force: true }));
const opts = (chromium, roomPassword) => ({ name: "Cam (Sam's camera)", hostPassword: 'host-pw', roomPassword, chromium, voice: false, joinMs: 2000, profile: fs.mkdtempSync(path.join(top, 'p-')) });
const LINK = 'https://site.test/meet#room=porch';

test('a new room is locked, a restart keeps it, a new configured password changes it', async () => {
  const room = { pw: '' }, profile = { kept: '' };
  let c = fakeChromium(room, profile);
  assert.equal((await join(LINK, opts(c, 'one'))).roomLock, 'set');
  assert.equal(room.pw, 'one');
  c = fakeChromium(room, profile);
  assert.equal((await join(LINK, opts(c, ' one\n'))).roomLock, 'kept', 'the page trims a password, so the comparison does');
  assert.deepEqual(c.sets, []);
  assert.equal((await join(LINK, opts(c, 'two'))).roomLock, 'changed');
  assert.deepEqual([c.sets, room.pw], [['two'], 'two']);
});

test('the door refuses the kept password: the configured one is tried once, and nothing is set again', async () => {
  const room = { pw: 'two' }, profile = { kept: 'one' }, c = fakeChromium(room, profile);
  assert.equal((await join(LINK, opts(c, 'two'))).roomLock, 'kept');
  assert.deepEqual([c.knocks, c.sets], [['one', 'two'], []]);
  const d = fakeChromium({ pw: 'three' }, { kept: 'one' });
  await assert.rejects(join(LINK, opts(d, 'two')), (e) => e.code === 'password');
  assert.deepEqual(d.knocks, ['one', 'two']);
});

test('an empty roomPassword is refused: it would open the room', async () => {
  await assert.rejects(join(LINK, opts(fakeChromium({}, {}), '  \n')), (e) => e.code === 'invalid-option');
});

test('lockRoom: a page that cannot say sets nothing and ends in lock-failed', async () => {
  const seen = [];
  const meet = { call: async (n, a) => { seen.push(a.op); throw new Error('Unknown room op.'); } };
  await assert.rejects(lockRoom(meet, 'pw', 10), (e) => e.code === 'lock-failed');
  assert.ok(!seen.includes('guard.password'));
});
