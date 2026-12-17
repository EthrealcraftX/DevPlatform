'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');
const { parsePackages } = require('../src/runtime');
const { startServer, sleep } = require('./helpers');

const has = (cmd) => { try { execFileSync(cmd, ['--version'], { stdio: 'ignore' }); return true; } catch { return false; } };

test('process runtime', async (t) => {
  process.env.PLATFORM_SECRET = 'do-not-leak';
  const s = await startServer();
  t.after(() => s.stop());
  const c = await s.login('alice');
  const start = (id) => c.request(`/project/${id}/start`, { method: 'POST', json: {} });
  const make = async (name, code, opts) => s.store.projects.get(await c.project([[name, code]], { main: name, ...opts }));

  await t.test('startup failure is reported', async () => {
    const p = await make('index.js', 'process.exit(3)');
    assert.equal((await start(p.id)).status, 422);
    assert.equal(s.runtime.isRunning(p.id), false);
  });
  await t.test('platform environment is not inherited', async () => {
    const p = await make('index.js', "console.log('value=' + process.env.PLATFORM_SECRET)");
    assert.equal((await start(p.id)).status, 200);
    assert.match(s.logs.tail(p.id), /value=undefined/);
  });
  await t.test('unexpected exit updates the state', async () => {
    const p = await make('index.js', 'setTimeout(() => process.exit(1), 800)');
    assert.equal((await start(p.id)).status, 200);
    await sleep(900);
    assert.equal(s.runtime.isRunning(p.id), false);
    assert.match(s.logs.tail(p.id), /Exited \(code 1\)/);
  });
  await t.test('a program that ignores SIGTERM is killed', async () => {
    const p = await make('index.js', "process.on('SIGTERM', () => {}); setInterval(() => {}, 100)");
    await start(p.id);
    assert.ok((await s.runtime.usage(p.id)).memory);
    assert.equal(await s.runtime.stop(p.id), true);
    assert.equal(s.runtime.isRunning(p.id), false);
  });
  await t.test('disk quota stops the program', async () => {
    const p = await make('index.js', "setTimeout(() => require('fs').writeFileSync('big', Buffer.alloc(3e6)), 500); setInterval(() => {}, 100)", { maxSpace: 1 });
    await start(p.id);
    await sleep(1200);
    assert.equal(s.runtime.isRunning(p.id), false);
  });
  await t.test('python', { skip: !has('python3') }, async () => {
    const p = await make('main.py', "print('from python')", { type: 'python' });
    assert.equal((await start(p.id)).status, 200);
    assert.match(s.logs.tail(p.id), /from python/);
  });
  await t.test('java jar', { skip: !has('javac') || !has('jar') }, async () => {
    const src = fs.mkdtempSync(path.join(s.root, 'java-'));
    fs.writeFileSync(path.join(src, 'Main.java'), 'public class Main { public static void main(String[] a) { System.out.println("from java"); } }');
    execFileSync('javac', ['Main.java'], { cwd: src });
    execFileSync('jar', ['cfe', 'app.jar', 'Main', 'Main.class'], { cwd: src });
    const p = await make('app.jar', fs.readFileSync(path.join(src, 'app.jar')), { type: 'java' });
    assert.equal((await start(p.id)).status, 200);
    await sleep(1000);
    assert.match(s.logs.tail(p.id), /from java/);
  });
});

test('package names cannot carry flags, shell syntax, paths or URLs', () => {
  assert.deepEqual(parsePackages('nodejs', 'express@5 @types/node'), ['express@5', '@types/node']);
  assert.deepEqual(parsePackages('python', 'requests==2.32.3'), ['requests==2.32.3']);
  for (const bad of ['--global', 'a; rm -rf /', '$(id)', '../x', 'https://evil.test/x.tgz', 'git+ssh://x', 'file:..']) {
    assert.throws(() => parsePackages('nodejs', bad), undefined, bad);
    assert.throws(() => parsePackages('python', bad), undefined, bad);
  }
});

test('execution is disabled by default', async (t) => {
  const s = await startServer({ env: { RUNTIME_PROVIDER: 'disabled' } });
  t.after(() => s.stop());
  const c = await s.login('alice');
  const id = await c.project([['index.js', '1']]);
  for (const p of ['start', 'install']) assert.equal((await c.request(`/project/${id}/${p}`, { method: 'POST', json: {} })).status, 503);
});

// Verifies the arguments only, with a stand-in binary. It does not prove container isolation.
test('docker provider passes isolation flags', async (t) => {
  const os = require('os');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'fake-docker-'));
  const record = path.join(tmp, 'args');
  const bin = path.join(tmp, 'docker');
  fs.writeFileSync(bin, `#!/bin/sh\n[ "$1" = run ] && printf '%s\\n' "$@" > ${record}\nexit 0\n`, { mode: 0o755 });
  const s = await startServer({ env: { RUNTIME_PROVIDER: 'docker', DOCKER_BIN: bin } });
  t.after(async () => { await s.stop(); fs.rmSync(tmp, { recursive: true, force: true }); });
  const c = await s.login('alice');
  const id = await c.project([['index.js', '1']]);
  await c.request(`/project/${id}/start`, { method: 'POST', json: {} });
  const args = fs.readFileSync(record, 'utf8').split('\n');
  const after = (flag) => args[args.indexOf(flag) + 1];
  assert.equal(after('--network'), 'none');
  assert.equal(after('--cap-drop'), 'ALL');
  assert.ok(args.includes('--read-only'));
  assert.ok(args.includes('--memory') && args.includes('--cpus') && args.includes('--pids-limit'));
  assert.notEqual(after('--user').split(':')[0], '0');
  assert.ok(!args.includes('--privileged'));
  assert.ok(!args.join(' ').includes('docker.sock'));
  assert.equal(args.filter((a) => a.startsWith('type=bind')).length, 1);
});
