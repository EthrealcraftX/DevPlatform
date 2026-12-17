'use strict';
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const express = require('express');
const fileUpload = require('express-fileupload');
const { UserError, resolveInside, cleanRelative, walk } = require('../safeFs');
const { extractZip, downloadRepo } = require('../archive');
const { rateLimit } = require('../security');
const { requireAuth } = require('./common');

const TYPES = ['nodejs', 'python', 'java'];
const DRAFT_TTL = 24 * 3600 * 1000;

function uploader(config) {
  return fileUpload({
    preservePath: true, // keep folder structure; every path is validated below
    limits: { fileSize: config.limits.uploadBytes, files: config.limits.uploadFiles, fields: 10 },
    abortOnLimit: true,
    useTempFiles: true,
    tempFileDir: path.join(require('os').tmpdir(), 'devplatform-upload'),
  });
}

function cleanupTemp(req) {
  for (const f of Object.values(req.files || {}).flat()) if (f.tempFilePath) fs.rmSync(f.tempFilePath, { force: true });
}

function createRoutes({ config, store, fetchImpl }) {
  const router = express.Router();
  const limit = rateLimit({ max: 30, windowMs: 3600000, key: (req) => req.user.id });
  const parse = uploader(config);
  const dirOf = (id) => path.join(config.paths.uploads, id);
  const busy = new Set();

  function discard(id) {
    fs.rmSync(dirOf(id), { recursive: true, force: true });
    store.drafts.remove(id);
  }

  function ownDraft(req, id) {
    const draft = store.drafts.get(id);
    if (!draft || draft.ownerId !== req.user.id) throw new UserError('Upload not found', 404);
    return draft;
  }

  // One import per user at a time; a failed import leaves nothing behind.
  async function withDraft(req, res, fill) {
    const userId = req.user.id;
    if (busy.has(userId)) throw new UserError('Another import is still running', 409);
    const owned = store.projects.all().filter((p) => p.ownerId === userId).length;
    if (owned >= config.limits.projectsPerUser) throw new UserError('Project limit reached', 409);
    for (const d of store.drafts.all()) {
      if (d.ownerId === userId || Date.now() - Date.parse(d.createdAt) > DRAFT_TTL) discard(d.id);
    }
    busy.add(userId);
    const id = crypto.randomUUID();
    const abort = new AbortController();
    res.on('close', () => { if (!res.writableFinished) abort.abort(); });
    try {
      fs.mkdirSync(dirOf(id));
      await fill(dirOf(id), abort.signal);
      abort.signal.throwIfAborted();
      const { files, bytes } = walk(dirOf(id));
      if (bytes > config.limits.projectMb * 1024 * 1024) throw new UserError('Files exceed the project size limit', 413);
      store.drafts.save({ id, ownerId: userId, createdAt: new Date().toISOString() });
      res.json({ success: true, id, files });
    } catch (err) {
      discard(id);
      throw err;
    } finally { busy.delete(userId); }
  }

  router.use(requireAuth);
  router.get('/', (req, res) => res.render('create', { maxMb: config.limits.projectMb }));

  router.post('/upload', limit, parse, async (req, res) => {
    try {
      const files = [req.files?.files || []].flat();
      if (!files.length) throw new UserError('Choose at least one file');
      if (files.reduce((n, f) => n + f.size, 0) > config.limits.uploadBytes) throw new UserError('Upload is too large', 413);
      await withDraft(req, res, async (dir) => {
        if (files.length === 1 && files[0].name.toLowerCase().endsWith('.zip')) {
          return extractZip(fs.readFileSync(files[0].tempFilePath), dir, { maxBytes: config.limits.projectMb * 1024 * 1024, maxFiles: config.limits.uploadFiles });
        }
        const seen = new Set();
        for (const file of files) {
          const rel = cleanRelative(file.name);
          if (seen.has(rel)) throw new UserError(`Duplicate file: ${rel}`);
          seen.add(rel);
          const target = resolveInside(dir, rel);
          fs.mkdirSync(path.dirname(target), { recursive: true });
          await file.mv(target); // awaited: success is reported only after every write
        }
      });
    } finally { cleanupTemp(req); }
  });

  router.post('/github', limit, async (req, res) => {
    await withDraft(req, res, async (dir, signal) => {
      const zip = await downloadRepo(req.body.url, { fetchImpl, token: config.githubToken, maxBytes: config.limits.uploadBytes, signal });
      await extractZip(zip, dir, { maxBytes: config.limits.projectMb * 1024 * 1024, maxFiles: config.limits.uploadFiles * 5, stripRoot: true });
    });
  });

  router.delete('/:id/cancel', (req, res) => {
    discard(ownDraft(req, req.params.id).id);
    res.json({ success: true });
  });

  router.post('/finish', (req, res) => {
    const { id, type } = req.body;
    const draft = ownDraft(req, id);
    const name = String(req.body.name || '').trim();
    const maxSpace = Number(req.body.maxSpace);
    if (!name || name.length > 60) throw new UserError('Project name must be 1 to 60 characters');
    if (!TYPES.includes(type)) throw new UserError('Choose a project type');
    if (!Number.isInteger(maxSpace) || maxSpace < 1 || maxSpace > config.limits.projectMb) {
      throw new UserError(`Disk quota must be 1 to ${config.limits.projectMb} MB`);
    }
    const main = cleanRelative(req.body.main || '');
    const file = resolveInside(dirOf(draft.id), main);
    if (!fs.existsSync(file) || !fs.statSync(file).isFile()) throw new UserError('Main file not found in the upload');
    if (walk(dirOf(draft.id)).bytes > maxSpace * 1024 * 1024) throw new UserError('Files are larger than this quota');
    store.projects.save({ id: draft.id, name, main, type, maxSpace, createdAt: new Date().toISOString(), ownerId: req.user.id, status: 'offline' });
    store.drafts.remove(draft.id);
    res.json({ success: true, id: draft.id });
  });

  return router;
}

module.exports = { createRoutes, uploader, cleanupTemp, TYPES };
