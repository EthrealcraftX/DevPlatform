'use strict';
const crypto = require('crypto');
const express = require('express');
const { hashPassword, verifyPassword, passwordProblem, validUsername, validEmail, rateLimit } = require('../security');
const { requireAuth, flash } = require('./common');

module.exports = function authRoutes({ config, store, mail, sockets }) {
  const router = express.Router();
  const ipLimit = rateLimit({ max: 30, windowMs: 15 * 60000, key: (req) => req.ip });
  const accountLimit = rateLimit({ max: 10, windowMs: 15 * 60000, key: (req) => `${req.ip}|${String(req.body?.username).toLowerCase().slice(0, 32)}` });
  const page = (res, view, data = {}, status = 200) => res.status(status).render(view, { error: null, notice: null, ...data });

  router.get('/login', (req, res) => page(res, 'login'));
  router.get('/register', (req, res) => page(res, 'register'));

  router.post('/login', ipLimit, accountLimit, async (req, res) => {
    const { username, password } = req.body;
    const user = typeof username === 'string' ? store.users.byName(username) : null;
    const ok = await verifyPassword(typeof password === 'string' ? password.slice(0, 200) : '', user?.passwordHash);
    if (!ok) return page(res, 'login', { error: 'Wrong username or password.' }, 401);
    if (user.status !== 'approved') return page(res, 'login', { error: 'Your account is waiting for approval.' }, 403);
    // New session id on privilege change (session fixation).
    await new Promise((resolve, reject) => req.session.regenerate((e) => (e ? reject(e) : resolve())));
    req.session.userId = user.id;
    req.session.version = user.sessionVersion;
    res.redirect('/');
  });

  router.post('/register', ipLimit, async (req, res) => {
    const { username, password, confirmPassword, email } = req.body;
    const problem = !validUsername(username) ? 'Username: 3 to 32 letters, numbers, dot, dash or underscore.'
      : !validEmail(email) ? 'Enter a valid email address.'
        : passwordProblem(password) || (password !== confirmPassword ? 'Passwords do not match.' : null);
    if (problem) return page(res, 'register', { error: problem }, 400);
    const passwordHash = await hashPassword(password);
    // Uniqueness is checked inside the synchronous update, after the await.
    const created = store.users.update((list) => {
      if (list.length >= 1000 || list.some((u) => u.username.toLowerCase() === username.toLowerCase())) return false;
      list.push({ id: crypto.randomUUID(), username, email, passwordHash, status: 'pending', isAdmin: false, sessionVersion: 1, createdAt: new Date().toISOString() });
      return true;
    });
    if (!created) return page(res, 'register', { error: 'That username is not available.' }, 409);
    mail(email, 'Registration received', `Hello ${username}, your account is waiting for approval.`);
    if (config.admin_email) mail(config.admin_email, 'New user awaiting approval', `${username} (${email}) registered: ${config.baseUrl}/admin`);
    page(res, 'login', { notice: 'Account created. An administrator has to approve it.' });
  });

  router.post('/logout', (req, res, next) => {
    const sid = req.sessionID;
    req.session.destroy((err) => {
      if (err) return next(err);
      sockets.disconnectSession(sid);
      res.clearCookie('dp.sid').redirect('/login');
    });
  });

  router.get('/account', requireAuth, (req, res) => res.render('account'));
  router.post('/account/password', requireAuth, ipLimit, async (req, res) => {
    const { current, password, confirmPassword } = req.body;
    const problem = passwordProblem(password) || (password !== confirmPassword ? 'Passwords do not match.' : null)
      || (await verifyPassword(String(current || ''), req.user.passwordHash) ? null : 'Current password is wrong.');
    if (problem) { flash(req, 'error', problem); return res.redirect('/account'); }
    const passwordHash = await hashPassword(password);
    const version = store.users.update((list) => {
      const u = list.find((x) => x.id === req.user.id);
      u.passwordHash = passwordHash;
      return (u.sessionVersion += 1); // signs out other sessions
    });
    req.session.version = version;
    sockets.disconnectUser(req.user.id);
    flash(req, 'success', 'Password changed.');
    res.redirect('/account');
  });

  return router;
};
