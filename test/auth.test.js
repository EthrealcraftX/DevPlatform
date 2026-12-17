'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const { startServer, PASSWORD } = require('./helpers');

test('authentication and sessions', async (t) => {
  const s = await startServer();
  t.after(() => s.stop());

  await t.test('register stores a hash and needs approval', async () => {
    const c = s.client();
    await c.request('/register');
    const res = await c.request('/register', { method: 'POST', urlencoded: { _csrf: c.csrf, username: 'carol', email: 'c@example.test', password: PASSWORD, confirmPassword: PASSWORD } });
    assert.equal(res.status, 200);
    const carol = s.store.users.byName('carol');
    assert.equal(carol.status, 'pending');
    assert.ok(carol.passwordHash.startsWith('scrypt$'));
    assert.ok(!fs.readFileSync(s.config.paths.users, 'utf8').includes(PASSWORD));
    assert.equal((await s.client().login('carol', PASSWORD)).status, 403);
  });

  await t.test('wrong password and pending account are refused', async () => {
    assert.equal((await s.client().login('alice', 'wrong-password!')).status, 401);
    assert.equal((await s.client().login('pending', PASSWORD)).status, 403);
  });

  await t.test('POST without a CSRF token is refused', async () => {
    const c = await s.login('alice');
    assert.equal((await c.request('/logout', { method: 'POST', csrf: false })).status, 403);
  });

  await t.test('session id changes on login and logout invalidates it', async () => {
    const c = s.client();
    await c.request('/login');
    const before = c.cookie;
    await c.login('alice', PASSWORD);
    assert.notEqual(c.cookie, before);
    const old = c.cookie;
    await c.request('/logout', { method: 'POST' });
    c.cookie = old;
    assert.equal((await c.request('/account')).status, 302);
  });

  await t.test('admin pages: forbidden for users, no hashes for admins', async () => {
    assert.equal((await (await s.login('alice')).request('/admin')).status, 403);
    const res = await (await s.login('admin')).request('/admin');
    assert.equal(res.status, 200);
    assert.ok(!res.text_.includes('scrypt$'));
  });

  await t.test('login is rate limited', async () => {
    const c = s.client();
    let status;
    for (let i = 0; i < 11; i++) status = (await c.login('bobby', 'nope-nope-nope')).status;
    assert.equal(status, 429);
  });

  await t.test('logs, data and uploads are not public', async () => {
    for (const p of ['/logs/x.log', '/data/users.json', '/uploads/x']) {
      assert.equal((await s.client().request(p)).status, 404);
    }
  });
});

test('legacy plaintext passwords are removed, accounts are kept', async (t) => {
  const s = await startServer({ users: [{ id: 'admin-1', username: 'admin', password: 'old-public-value', isAdmin: true }] });
  t.after(() => s.stop());
  const [u] = s.store.users.all();
  assert.equal(u.password, undefined);
  assert.equal(u.passwordHash, null);
  assert.equal(u.status, 'approved');
  assert.equal(u.isAdmin, true);
  assert.equal((await s.client().login('admin', 'old-public-value')).status, 401);
});

test('unsafe production configuration is rejected', () => {
  const { loadConfig } = require('../src/config');
  assert.throws(() => loadConfig({ NODE_ENV: 'production', RUNTIME_PROVIDER: 'process', SESSION_SECRET: 'x'.repeat(40) }), /not allowed/);
  assert.throws(() => loadConfig({ NODE_ENV: 'production' }), /SESSION_SECRET/);
});
