'use strict';
const fs = require('fs');
const path = require('path');
const EventEmitter = require('events');
const { ID_RE } = require('./store');

function createLogs(config) {
  const events = new EventEmitter();
  const file = (id) => {
    if (!ID_RE.test(id)) throw new Error('Invalid id');
    return path.join(config.paths.logs, `${id}.log`);
  };
  return {
    events,
    file,
    append(id, text) {
      const line = String(text).slice(-16384);
      const target = file(id);
      try {
        // Keep the current file and one rotated copy.
        if (fs.existsSync(target) && fs.statSync(target).size + Buffer.byteLength(line) > config.limits.logBytes) {
          fs.renameSync(target, `${target}.1`);
        }
        fs.appendFileSync(target, line.endsWith('\n') ? line : `${line}\n`);
      } catch (err) { console.error('[logs]', err.message); }
      events.emit('line', id, line.endsWith('\n') ? line : `${line}\n`);
    },
    tail(id, bytes = 65536) {
      let fd;
      try {
        fd = fs.openSync(file(id), 'r');
        const { size } = fs.fstatSync(fd);
        const buf = Buffer.alloc(Math.min(size, bytes));
        fs.readSync(fd, buf, 0, buf.length, size - buf.length);
        return buf.toString('utf8');
      } catch (err) {
        if (err.code === 'ENOENT') return '';
        throw err;
      } finally { if (fd !== undefined) fs.closeSync(fd); }
    },
    remove(id) {
      fs.rmSync(file(id), { force: true });
      fs.rmSync(`${file(id)}.1`, { force: true });
    },
  };
}

module.exports = { createLogs };
