'use strict';
const os = require('os');
const path = require('path');
const express = require('express');
const { execFile } = require('child_process');
const { walk, UserError } = require('../safeFs');
const { requireAdmin, flash } = require('./common');

module.exports = function adminRoutes({ config, store, runtime, mail, sockets }) {
  const router = express.Router();
  router.use(requireAdmin);

  const version = (cmd, args) => new Promise((resolve) => {
    execFile(cmd, args, { timeout: 5000 }, (err, out, errOut) => resolve(err ? 'not available' : `${out}${errOut}`.trim().split('\n')[0]));
  });
  // Password hashes are never sent to a template.
  const publicUser = ({ passwordHash, password, ...u }) => ({ ...u, needsPassword: !passwordHash });

  router.get('/', async (req, res) => {
    const projects = store.projects.all();
    const users = store.users.all().map(publicUser);
    for (const u of users) u.projects = projects.filter((p) => p.ownerId === u.id).length;
    const sizes = projects.map((p) => ({ name: p.name, mb: walk(path.join(config.paths.uploads, p.id)).bytes / 1048576, status: runtime.state(p.id) }));
    const host = { load: os.loadavg()[0].toFixed(2), cpus: os.cpus().length, usedGb: ((os.totalmem() - os.freemem()) / 2 ** 30).toFixed(1), totalGb: (os.totalmem() / 2 ** 30).toFixed(1) };
    const tools = {
      'Node.js': process.version,
      Python: await version('python3', ['--version']),
      Java: await version('java', ['-version']),
      Docker: await version(config.docker.bin, ['version', '--format', '{{.Server.Version}}']),
    };
    res.render('admin', { users, sizes, host, tools, provider: runtime.provider });
  });

  router.post('/users/:userId/:action', async (req, res) => {
    const { userId, action } = req.params;
    if (!['approve', 'reject', 'toggle-admin'].includes(action)) throw new UserError('Unknown action', 404);
    const target = store.users.update((list) => {
      const i = list.findIndex((u) => u.id === userId);
      if (i < 0) throw new UserError('User not found', 404);
      const u = list[i];
      if (action === 'approve') u.status = 'approved';
      if (action === 'reject') {
        if (u.status !== 'pending') throw new UserError('Only pending accounts can be rejected');
        list.splice(i, 1);
      }
      if (action === 'toggle-admin') {
        if (u.id === req.user.id) throw new UserError('You cannot change your own role');
        if (u.status !== 'approved') throw new UserError('Approve the account first');
        u.isAdmin = !u.isAdmin;
      }
      return u;
    });
    if (action === 'approve') mail(target.email, 'Account approved', `Hello ${target.username}, you can sign in: ${config.baseUrl}/login`);
    sockets.disconnectUser(userId);
    flash(req, 'success', 'User updated.');
    res.redirect('/admin');
  });

  return router;
};
