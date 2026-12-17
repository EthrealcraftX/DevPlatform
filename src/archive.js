'use strict';
const fs = require('fs');
const path = require('path');
const unzipper = require('unzipper');
const { UserError, resolveInside, cleanRelative } = require('./safeFs');

async function extractZip(buffer, dest, { maxBytes, maxFiles, stripRoot = false }) {
  let directory;
  try { directory = await unzipper.Open.buffer(buffer); } catch { throw new UserError('The archive is not a valid ZIP file'); }
  if (directory.files.length > maxFiles * 2) throw new UserError('Archive has too many entries');
  let total = 0;
  let count = 0;
  for (const entry of directory.files) {
    const isLink = ((entry.externalFileAttributes >>> 16) & 0o170000) === 0o120000;
    if (isLink) continue; // links are never extracted
    let name = entry.path;
    cleanRelative(name, { allowRoot: true }); // reject traversal before stripping anything
    if (stripRoot) name = name.split('/').slice(1).join('/');
    if (!name || entry.type === 'Directory') continue;
    const target = resolveInside(dest, name);
    if (++count > maxFiles) throw new UserError('Archive has too many files');
    fs.mkdirSync(path.dirname(target), { recursive: true });
    const chunks = [];
    // Count real decompressed bytes; sizes declared in the ZIP header can lie.
    for await (const chunk of entry.stream()) {
      total += chunk.length;
      if (total > maxBytes) throw new UserError('Archive is too large when extracted', 413);
      chunks.push(chunk);
    }
    fs.writeFileSync(target, Buffer.concat(chunks), { flag: 'wx' });
  }
  if (!count) throw new UserError('Archive has no files');
}

function parseGithubUrl(input) {
  let url;
  try { url = new URL(String(input).trim()); } catch { throw new UserError('Enter a URL like https://github.com/owner/repo'); }
  const parts = url.pathname.replace(/\/+$/, '').split('/').slice(1);
  if (url.protocol !== 'https:' || url.hostname !== 'github.com' || url.port || url.username || url.password || parts.length !== 2) {
    throw new UserError('Enter a URL like https://github.com/owner/repo');
  }
  const [owner, repo] = [parts[0], parts[1].replace(/\.git$/, '')];
  if (!/^[A-Za-z0-9-]{1,39}$/.test(owner) || !/^[A-Za-z0-9_.-]{1,100}$/.test(repo) || /^\.+$/.test(repo)) {
    throw new UserError('Invalid repository name');
  }
  return { owner, repo };
}

// The zipball endpoint without a ref returns the repository's default branch.
async function downloadRepo(input, { fetchImpl = fetch, token, maxBytes, signal }) {
  const { owner, repo } = parseGithubUrl(input);
  const headers = { 'User-Agent': 'DevPlatform', Accept: 'application/vnd.github+json' };
  if (token) headers.Authorization = `Bearer ${token}`;
  const timeout = AbortSignal.timeout(60000);
  let res;
  const chunks = [];
  try {
    res = await fetchImpl(`https://api.github.com/repos/${owner}/${repo}/zipball`, {
      headers, signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    });
    if (res.status === 404) throw new UserError('Repository not found or private', 404);
    if (res.status === 403 || res.status === 429) throw new UserError('GitHub rate limit reached. Try again later.', 429);
    if (!res.ok) throw new UserError(`GitHub download failed (${res.status})`, 502);
    let size = 0;
    for await (const chunk of res.body) {
      size += chunk.length;
      if (size > maxBytes) throw new UserError('Repository is too large', 413);
      chunks.push(chunk);
    }
  } catch (err) {
    if (err instanceof UserError) throw err;
    throw new UserError(signal?.aborted ? 'Import cancelled' : 'Could not download from GitHub', 502);
  }
  return Buffer.concat(chunks);
}

module.exports = { extractZip, parseGithubUrl, downloadRepo };
