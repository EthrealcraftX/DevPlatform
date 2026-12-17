'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const { io } = require('socket.io-client');
const { startServer, zip, sleep } = require('./helpers');

const APP = "console.log('ready'); process.stdin.on('data', d => console.log('echo ' + d)); setInterval(() => {}, 1000);";

test('projects, files and ownership', async (t) => {
  let repo = zip({ 'owner-repo-abc/index.js': 'console.log(1)', 'owner-repo-abc/lib/a.js': '1' });
  let requested;
  const fetchImpl = async (url) => { requested = url; return new Response(repo); };
  const s = await startServer({ fetchImpl });
  t.after(() => s.stop());
  const alice = await s.login('alice');
  const bobby = await s.login('bobby');
  const id = await alice.project([['index.js', APP], ['src/util.js', 'module.exports = 1'], ['.env', 'SECRET_FROM=project']]);
  const dir = path.join(s.config.paths.uploads, id);
  const post = (c, p, json) => c.request(`/project/${id}/${p}`, { method: 'POST', json });

  await t.test('upload keeps folders and is complete when reported', () => {
    assert.equal(fs.readFileSync(path.join(dir, 'src/util.js'), 'utf8'), 'module.exports = 1');
  });

  await t.test('another user gets 404 on every project route', async () => {
    for (const p of ['', '/files/read?path=index.js', '/logs/download', '/ping']) {
      assert.equal((await bobby.request(`/project/${id}${p}`)).status, 404, p);
    }
    for (const p of ['start', 'stop', 'delete', 'settings', 'files/save', 'files/delete', 'files/rename', 'install']) {
      assert.equal((await post(bobby, p, {})).status, 404, p);
    }
    assert.equal((await bobby.upload(`/project/${id}/files/upload`, [['x', 'y']])).status, 404);
    assert.equal((await bobby.request(`/create/${id}/cancel`, { method: 'DELETE' })).status, 404);
    assert.ok(fs.existsSync(dir));
    assert.equal((await s.client().request(`/project/${id}/ping`)).status, 302);
  });

  await t.test('traversal and symlinks are refused', async () => {
    for (const bad of ['../../data/users.json', '/etc/passwd', 'src/../../x', '..\\..\\data\\users.json']) {
      assert.equal((await alice.request(`/project/${id}/files/read?path=${encodeURIComponent(bad)}`)).status, 400, bad);
    }
    fs.symlinkSync(s.config.paths.users, path.join(dir, 'leak'));
    assert.equal((await alice.request(`/project/${id}/files/read?path=leak`)).status, 400);
    assert.equal((await post(alice, 'files/save', { filePath: 'leak', content: '[]' })).status, 400);
    fs.rmSync(path.join(dir, 'leak'));
    assert.equal((await post(alice, 'files/rename', { filePath: 'src/util.js', newName: '../../x' })).status, 400);
    assert.equal((await post(alice, 'files/delete', { filePath: '.' })).status, 400);
    const up = await alice.upload('/create/upload', [['../escape.js', 'x']]);
    assert.equal(up.status, 400);
    assert.ok(!fs.existsSync(path.join(s.config.paths.uploads, 'escape.js')));
  });

  await t.test('read, save, conflict, rename, upload, delete', async () => {
    const read = await alice.request(`/project/${id}/files/read?path=src%2Futil.js`);
    assert.equal(read.data.content, 'module.exports = 1');
    assert.equal((await post(alice, 'files/save', { filePath: 'src/util.js', content: 'two', version: read.data.version })).status, 200);
    assert.equal((await post(alice, 'files/save', { filePath: 'src/util.js', content: 'three', version: 1 })).status, 409);
    assert.equal((await post(alice, 'files/rename', { filePath: 'src/util.js', newName: 'b.js' })).status, 200);
    assert.equal((await alice.upload(`/project/${id}/files/upload`, [['c.txt', 'c']], { targetPath: 'src' })).status, 200);
    assert.equal((await alice.upload(`/project/${id}/files/upload`, [['c.txt', 'd']], { targetPath: 'src' })).status, 409);
    assert.equal((await post(alice, 'files/delete', { filePath: 'src' })).status, 200);
    assert.ok(!fs.existsSync(path.join(dir, 'src')));
    assert.equal((await post(alice, 'files/delete', { filePath: 'index.js' })).status, 400);
  });

  await t.test('settings reject a missing main file and excessive quota', async () => {
    assert.equal((await post(alice, 'settings', { mainFile: 'nope.js', type: 'nodejs', maxSpace: 10 })).status, 404);
    assert.equal((await post(alice, 'settings', { mainFile: 'index.js', type: 'nodejs', maxSpace: 999999 })).status, 400);
  });

  await t.test('sockets require a session and ownership', async () => {
    const connect = (cookie, origin) => new Promise((resolve) => {
      const socket = io(s.url, { auth: { projectId: id }, transports: ['websocket'], reconnection: false, extraHeaders: { cookie, ...(origin && { origin }) } });
      socket.on('connect', () => resolve({ socket, ok: true }));
      socket.on('connect_error', () => { socket.close(); resolve({ ok: false }); });
    });
    assert.equal((await connect('')).ok, false);
    assert.equal((await connect(bobby.cookie)).ok, false);
    assert.equal((await connect(alice.cookie, 'https://evil.example')).ok, false);

    const { socket, ok } = await connect(alice.cookie);
    assert.ok(ok);
    let out = '';
    socket.on('console', (l) => { out += l; });
    assert.equal((await post(alice, 'start', {})).status, 200);
    assert.equal((await post(alice, 'start', {})).status, 409);
    assert.equal((await post(alice, 'files/save', { filePath: 'index.js', content: '' })).status, 409);
    assert.equal((await post(alice, 'delete', {})).status, 409);
    assert.deepEqual(await socket.emitWithAck('input', 'hi'), { ok: true });
    await sleep(300);
    assert.match(out, /ready/);
    assert.match(out, /echo hi/);
    assert.equal((await post(alice, 'stop', {})).status, 200);
    assert.equal(s.runtime.isRunning(id), false);
    const gone = new Promise((r) => socket.on('disconnect', r));
    await alice.request('/logout', { method: 'POST' });
    await gone;
  });

  await t.test('GitHub import uses the default branch and cleans up failures', async () => {
    const c = await s.login('bobby');
    const ok = await c.request('/create/github', { method: 'POST', json: { url: 'https://github.com/owner/repo.git' } });
    assert.equal(ok.status, 200);
    assert.equal(requested, 'https://api.github.com/repos/owner/repo/zipball');
    assert.deepEqual(ok.data.files, ['index.js', 'lib/a.js']);
    for (const url of ['http://github.com/a/b', 'https://github.com.evil.test/a/b', 'https://evil.test/?github.com', 'https://github.com/a']) {
      assert.equal((await c.request('/create/github', { method: 'POST', json: { url } })).status, 400, url);
    }
    const before = fs.readdirSync(s.config.paths.uploads).length;
    repo = zip({ 'r/../../evil.js': 'x' });
    assert.equal((await c.request('/create/github', { method: 'POST', json: { url: 'https://github.com/a/b' } })).status, 400);
    repo = Buffer.from('not a zip');
    assert.equal((await c.request('/create/github', { method: 'POST', json: { url: 'https://github.com/a/b' } })).status, 400);
    assert.ok(fs.readdirSync(s.config.paths.uploads).length <= before);
  });

  await t.test('delete removes files, metadata and logs', async () => {
    const c = await s.login('alice');
    assert.equal((await post(c, 'delete', {})).status, 200);
    assert.ok(!fs.existsSync(dir));
    assert.equal(s.store.projects.get(id), null);
    assert.ok(!fs.existsSync(s.logs.file(id)));
  });
});
