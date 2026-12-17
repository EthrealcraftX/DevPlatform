'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const zlib = require('zlib');
const { loadConfig } = require('../src/config');
const { createApp } = require('../src/app');
const { hashPassword } = require('../src/security');

const PASSWORD = 'correct-horse-battery';

// Minimal ZIP writer (stored entries) for fixtures, including hostile names.
function zip(files) {
  const local = [];
  const central = [];
  let offset = 0;
  for (const [name, content] of Object.entries(files)) {
    const n = Buffer.from(name);
    const d = Buffer.from(content);
    const crc = zlib.crc32(d);
    const h = Buffer.alloc(30);
    h.writeUInt32LE(0x04034b50, 0); h.writeUInt16LE(20, 4); h.writeUInt32LE(crc, 14);
    h.writeUInt32LE(d.length, 18); h.writeUInt32LE(d.length, 22); h.writeUInt16LE(n.length, 26);
    const c = Buffer.alloc(46);
    c.writeUInt32LE(0x02014b50, 0); c.writeUInt16LE(20, 4); c.writeUInt16LE(20, 6); c.writeUInt32LE(crc, 16);
    c.writeUInt32LE(d.length, 20); c.writeUInt32LE(d.length, 24); c.writeUInt16LE(n.length, 28); c.writeUInt32LE(offset, 42);
    local.push(h, n, d);
    central.push(c, n);
    offset += h.length + n.length + d.length;
  }
  const dir = Buffer.concat(central);
  const end = Buffer.alloc(22);
  const count = Object.keys(files).length;
  end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(count, 8); end.writeUInt16LE(count, 10);
  end.writeUInt32LE(dir.length, 12); end.writeUInt32LE(offset, 16);
  return Buffer.concat([...local, dir, end]);
}

async function startServer({ env = {}, users, fetchImpl, limits } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dp-test-'));
  const config = loadConfig({ SESSION_SECRET: 'x'.repeat(40), RUNTIME_PROVIDER: 'process', ...env }, { root });
  Object.assign(config.limits, { startupMs: 400, stopMs: 1000, quotaCheckMs: 100 }, limits);
  const passwordHash = await hashPassword(PASSWORD);
  const base = (id, extra) => ({ id, username: id, email: `${id}@example.test`, passwordHash, status: 'approved', isAdmin: false, sessionVersion: 1, ...extra });
  fs.writeFileSync(config.paths.users, JSON.stringify(users || [base('alice'), base('bobby'), base('admin', { isAdmin: true }), base('pending', { status: 'pending' })]));
  const ctx = createApp(config, { fetchImpl });
  await new Promise((r) => ctx.server.listen(0, '127.0.0.1', r));
  const url = `http://127.0.0.1:${ctx.server.address().port}`;
  return {
    ...ctx, config, url, root,
    client: () => client(url),
    async login(name) {
      const c = client(url);
      const res = await c.login(name, PASSWORD);
      if (res.status !== 302) throw new Error(`login failed: ${res.status}`);
      return c;
    },
    async stop() { await ctx.close(); fs.rmSync(root, { recursive: true, force: true }); },
  };
}

function client(url) {
  const c = { cookie: '', csrf: '' };
  c.request = async (p, { method = 'GET', json, form, urlencoded, csrf = true, headers = {} } = {}) => {
    const h = { cookie: c.cookie, ...headers };
    if (csrf && method !== 'GET') h['x-csrf-token'] = c.csrf;
    let body = form;
    if (json) { h['content-type'] = 'application/json'; h['x-requested-with'] = 'fetch'; body = JSON.stringify(json); }
    if (urlencoded) body = new URLSearchParams(urlencoded);
    const res = await fetch(url + p, { method, headers: h, body, redirect: 'manual' });
    const set = res.headers.getSetCookie().find((s) => s.startsWith('dp.sid='));
    if (set) c.cookie = set.split(';')[0];
    res.text_ = await res.text();
    const token = /name="csrf-token" content="([^"]+)"/.exec(res.text_);
    if (token) c.csrf = token[1];
    try { res.data = JSON.parse(res.text_); } catch { res.data = null; }
    return res;
  };
  c.login = async (username, password) => {
    await c.request('/login');
    const res = await c.request('/login', { method: 'POST', urlencoded: { username, password, _csrf: c.csrf } });
    if (res.status === 302) await c.request('/account');
    return res;
  };
  c.upload = (p, files, fields = {}) => {
    const form = new FormData();
    for (const [name, content] of files) form.append('files', new Blob([content]), name);
    for (const [k, v] of Object.entries(fields)) form.append(k, v);
    return c.request(p, { method: 'POST', form, headers: { 'x-requested-with': 'fetch' } });
  };
  c.project = async (files, { main = 'index.js', type = 'nodejs', maxSpace = 50 } = {}) => {
    const up = await c.upload('/create/upload', files);
    if (up.status !== 200) throw new Error(up.text_);
    const res = await c.request('/create/finish', { method: 'POST', json: { id: up.data.id, name: 'demo', type, main, maxSpace } });
    if (res.status !== 200) throw new Error(res.text_);
    return up.data.id;
  };
  return c;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
module.exports = { startServer, zip, sleep, PASSWORD };
