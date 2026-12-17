'use strict';
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const session = require('express-session');
const { readJson, writeJson } = require('./store');

class FileSessionStore extends session.Store {
  constructor(dir) {
    super();
    this.dir = dir;
  }
  file(sid) { return path.join(this.dir, `${crypto.createHash('sha256').update(sid).digest('hex')}.json`); }
  get(sid, cb) {
    try {
      const data = readJson(this.file(sid), null);
      if (data?.cookie?.expires && Date.parse(data.cookie.expires) < Date.now()) return this.destroy(sid, () => cb(null, null));
      cb(null, data);
    } catch (err) { cb(err); }
  }
  set(sid, data, cb = () => {}) {
    try { writeJson(this.file(sid), data); cb(); } catch (err) { cb(err); }
  }
  destroy(sid, cb = () => {}) {
    try { fs.rmSync(this.file(sid), { force: true }); cb(); } catch (err) { cb(err); }
  }
  prune() {
    for (const name of fs.readdirSync(this.dir)) {
      const file = path.join(this.dir, name);
      try {
        const data = readJson(file, null);
        if (!data?.cookie?.expires || Date.parse(data.cookie.expires) < Date.now()) fs.rmSync(file, { force: true });
      } catch { fs.rmSync(file, { force: true }); }
    }
  }
}

module.exports = FileSessionStore;
