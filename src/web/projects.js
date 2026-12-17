'use strict';
const fs = require('fs');
const path = require('path');
const express = require('express');
const { UserError, resolveInside, cleanRelative, walk, writeFileAtomic } = require('../safeFs');
const { uploader, cleanupTemp, TYPES } = require('./create');
const { requireAuth, canAccess, flash, wantsJson } = require('./common');

module.exports = function projectRoutes({ config, store, runtime, logs }) {
  const router = express.Router();
  const parse = uploader(config);
  const dirOf = (p) => path.join(config.paths.uploads, p.id);

  router.use(requireAuth);
  // Single ownership gate for every /project/:id route. Others get 404, so ids are not confirmed.
  router.param('id', (req, res, next, id) => {
    const project = store.projects.get(id);
    if (!canAccess(req.user, project)) return next(new UserError('Project not found', 404));
    req.project = project;
    next();
  });

  function done(req, res, message, tab = 'overview', type = 'success') {
    if (wantsJson(req)) return res.json({ success: true, message });
    flash(req, type, message);
    res.redirect(tab === 'home' ? '/' : `/project/${req.project.id}#${tab}`);
  }

  // Files may only change while the project is stopped.
  function assertStopped(req) {
    if (runtime.isBusy(req.project.id)) throw new UserError('Stop the project before changing it', 409);
  }

  function assertFits(project, extraBytes) {
    if (walk(dirOf(project)).bytes + extraBytes > project.maxSpace * 1024 * 1024) throw new UserError('Not enough disk quota', 413);
  }

  const existing = (project, rel) => {
    const full = resolveInside(dirOf(project), rel);
    if (!fs.existsSync(full)) throw new UserError('File not found', 404);
    return full;
  };

  // True when rel is the main file or a folder that contains it.
  const holdsMain = (project, rel) => project.main === rel || project.main.startsWith(`${rel}/`);

  router.get('/:id', (req, res) => {
    const project = { ...req.project, status: runtime.state(req.project.id) };
    const { files, bytes } = walk(dirOf(project));
    res.render('project', { project, files, usedMb: bytes / 1048576, log: logs.tail(project.id), provider: runtime.provider });
  });

  router.get('/:id/ping', (req, res) => res.json({ id: req.project.id, status: runtime.state(req.project.id) }));

  router.post('/:id/start', async (req, res) => {
    const result = await runtime.start(req.project);
    done(req, res, result === 'started' ? 'Project started.' : 'Project ran and finished successfully.');
  });
  router.post('/:id/stop', async (req, res) => {
    const stopped = await runtime.stop(req.project.id);
    done(req, res, stopped ? 'Project stopped.' : 'Project was not running.', 'overview', stopped ? 'success' : 'info');
  });
  router.post('/:id/delete', (req, res) => {
    assertStopped(req);
    fs.rmSync(dirOf(req.project), { recursive: true, force: true });
    logs.remove(req.project.id);
    store.projects.remove(req.project.id);
    done(req, res, 'Project deleted.', 'home');
  });

  router.post('/:id/settings', (req, res) => {
    assertStopped(req);
    const project = store.projects.get(req.project.id);
    const main = cleanRelative(req.body.mainFile || '');
    const maxSpace = Number(req.body.maxSpace);
    if (!fs.statSync(existing(project, main)).isFile()) throw new UserError('Main file must be a file');
    if (!TYPES.includes(req.body.type)) throw new UserError('Unknown project type');
    if (!Number.isInteger(maxSpace) || maxSpace < 1 || maxSpace > config.limits.projectMb) {
      throw new UserError(`Disk quota must be 1 to ${config.limits.projectMb} MB`);
    }
    store.projects.save({ ...project, main, type: req.body.type, maxSpace });
    done(req, res, 'Settings saved.', 'settings');
  });

  router.get('/:id/files/read', (req, res) => {
    const full = existing(req.project, req.query.path);
    const stat = fs.statSync(full);
    if (!stat.isFile()) throw new UserError('Not a file');
    if (stat.size > config.limits.editorBytes) throw new UserError('File is too large for the editor', 413);
    const data = fs.readFileSync(full);
    if (data.includes(0)) throw new UserError('Binary files cannot be edited', 415);
    res.json({ content: data.toString('utf8'), version: stat.mtimeMs, readOnly: runtime.isBusy(req.project.id) });
  });

  router.post('/:id/files/save', (req, res) => {
    assertStopped(req);
    const { filePath, content, version } = req.body;
    const full = existing(req.project, filePath);
    const stat = fs.statSync(full);
    if (!stat.isFile() || typeof content !== 'string') throw new UserError('Nothing to save');
    if (Buffer.byteLength(content) > config.limits.editorBytes) throw new UserError('File is too large for the editor', 413);
    // Refuse to overwrite a change made elsewhere since the file was opened.
    if (version !== undefined && Number(version) !== stat.mtimeMs) throw new UserError('File changed since you opened it. Reopen it before saving.', 409);
    assertFits(req.project, Buffer.byteLength(content));
    writeFileAtomic(full, content);
    res.json({ success: true, version: fs.statSync(full).mtimeMs });
  });

  router.post('/:id/files/upload', parse, async (req, res) => {
    try {
      assertStopped(req);
      const files = [req.files?.files || []].flat();
      if (!files.length) throw new UserError('Choose a file');
      const folder = cleanRelative(req.body.targetPath || '', { allowRoot: true });
      assertFits(req.project, files.reduce((n, f) => n + f.size, 0));
      const targets = files.map((f) => {
        const rel = cleanRelative(folder ? `${folder}/${f.name}` : f.name);
        const target = resolveInside(dirOf(req.project), rel);
        if (fs.existsSync(target) && req.body.overwrite !== 'true') throw new UserError(`${rel} already exists`, 409);
        return [f, target];
      });
      for (const [file, target] of targets) {
        fs.mkdirSync(path.dirname(target), { recursive: true });
        await file.mv(target);
      }
      res.json({ success: true });
    } finally { cleanupTemp(req); }
  });

  router.post('/:id/files/delete', (req, res) => {
    assertStopped(req);
    const rel = cleanRelative(req.body.filePath || '');
    if (holdsMain(req.project, rel)) throw new UserError('The main file cannot be deleted');
    fs.rmSync(existing(req.project, rel), { recursive: true });
    res.json({ success: true });
  });

  router.post('/:id/files/rename', (req, res) => {
    assertStopped(req);
    const oldRel = cleanRelative(req.body.filePath || '');
    const newName = String(req.body.newName || '');
    if (!newName || /[/\\]/.test(newName) || newName === '.' || newName === '..') throw new UserError('Enter a file name without slashes');
    if (holdsMain(req.project, oldRel)) throw new UserError('Choose another main file before renaming this one');
    const from = existing(req.project, oldRel);
    const to = resolveInside(dirOf(req.project), [...oldRel.split('/').slice(0, -1), newName].join('/'));
    if (fs.existsSync(to)) throw new UserError('A file with that name already exists', 409);
    fs.renameSync(from, to);
    res.json({ success: true });
  });

  router.post('/:id/install', async (req, res) => {
    await runtime.install(req.project, req.body.packageName);
    done(req, res, 'Dependencies installed.', 'install');
  });

  router.get('/:id/logs/download', (req, res) => {
    const file = logs.file(req.project.id);
    if (!fs.existsSync(file)) throw new UserError('No logs yet', 404);
    res.download(file, `${req.project.id}.log`);
  });

  return router;
};
