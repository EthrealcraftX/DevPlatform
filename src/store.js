'use strict';
// JSON persistence with atomic replace. All mutations are synchronous, so they cannot
// interleave inside one Node process. Running two app processes on one data dir is not supported.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const ID_RE = /^[A-Za-z0-9-]{1,64}$/;

function readJson(file, fallback) {
  let text;
  try { text = fs.readFileSync(file, 'utf8'); }
  catch (err) { if (err.code === 'ENOENT') return fallback; throw err; }
  return JSON.parse(text); // corrupt data must fail loudly, never be overwritten with []
}

function writeJson(file, value) {
  const tmp = `${file}.${crypto.randomBytes(6).toString('hex')}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(value, null, 2), { mode: 0o600 });
  fs.renameSync(tmp, file);
}

function collection(dir) {
  const file = (id) => (ID_RE.test(String(id)) ? path.join(dir, `${id}.json`) : null);
  return {
    get: (id) => (file(id) ? readJson(file(id), null) : null),
    save(item) {
      if (!file(item.id)) throw new Error('Invalid id');
      writeJson(file(item.id), item);
    },
    remove(id) { if (file(id)) fs.rmSync(file(id), { force: true }); },
    all: () => fs.readdirSync(dir).filter((n) => n.endsWith('.json')).map((n) => readJson(path.join(dir, n), null)).filter(Boolean),
  };
}

function createStore(config) {
  const users = {
    all: () => readJson(config.paths.users, []),
    get: (id) => users.all().find((u) => u.id === id) || null,
    byName: (name) => users.all().find((u) => u.username.toLowerCase() === String(name).toLowerCase()) || null,
    update(mutate) {
      const list = users.all();
      const result = mutate(list);
      writeJson(config.paths.users, list);
      return result;
    },
  };
  return { users, projects: collection(config.paths.projects), drafts: collection(config.paths.drafts) };
}

module.exports = { createStore, readJson, writeJson, ID_RE };
