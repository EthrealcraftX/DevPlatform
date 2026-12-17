'use strict';
// Every user-supplied path goes through resolveInside(). It rejects traversal and symlinks,
// because running project code can create links that point outside the project.
const fs = require('fs');
const path = require('path');

class UserError extends Error {
  constructor(message, status = 400) { super(message); this.status = status; }
}

function cleanRelative(input, { allowRoot = false } = {}) {
  if (typeof input !== 'string' || input.includes('\0') || input.length > 500) throw new UserError('Invalid path');
  const unified = input.replace(/\\/g, '/');
  if (unified.startsWith('/') || /^[A-Za-z]:/.test(unified)) throw new UserError('Invalid path');
  const parts = unified.split('/').filter((p) => p && p !== '.');
  if (parts.some((p) => p === '..' || p.length > 200)) throw new UserError('Invalid path');
  if (!parts.length && !allowRoot) throw new UserError('Path is required');
  return parts.join('/');
}

function resolveInside(root, input, options) {
  const rel = cleanRelative(input, options);
  let current = root;
  for (const part of rel ? rel.split('/') : []) {
    current = path.join(current, part);
    let stat;
    try { stat = fs.lstatSync(current); }
    catch (err) {
      if (err.code === 'ENOENT') continue;
      throw new UserError('Invalid path');
    }
    if (stat.isSymbolicLink()) throw new UserError('Symbolic links are not accessible');
  }
  return current;
}

// Never follows symlinks.
function walk(root, limit = 20000) {
  const files = [];
  const dirs = [''];
  let bytes = 0;
  let entries = 0;
  while (dirs.length) {
    const rel = dirs.pop();
    let list;
    try { list = fs.readdirSync(path.join(root, rel), { withFileTypes: true }); } catch { continue; }
    for (const item of list) {
      const child = rel ? `${rel}/${item.name}` : item.name;
      let stat;
      try { stat = fs.lstatSync(path.join(root, child)); } catch { continue; }
      bytes += stat.size;
      entries += 1;
      if (stat.isDirectory()) dirs.push(child);
      else if (stat.isFile() && files.length < limit) files.push(child);
    }
  }
  return { files: files.sort(), bytes, entries };
}

// Writes through a temp file so a failed save never leaves a half-written file.
function writeFileAtomic(target, data) {
  const tmp = `${target}.${process.pid}-${Date.now()}.tmp`;
  try {
    fs.writeFileSync(tmp, data, { flag: 'wx' });
    fs.renameSync(tmp, target);
  } finally {
    fs.rmSync(tmp, { force: true });
  }
}

module.exports = { UserError, cleanRelative, resolveInside, walk, writeFileAtomic };
