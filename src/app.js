'use strict';
const http = require('http');
const path = require('path');
const express = require('express');
const session = require('express-session');
const { createStore } = require('./store');
const { createLogs } = require('./logs');
const { createRuntime } = require('./runtime');
const { createMailer } = require('./mail');
const { createSockets } = require('./sockets');
const { migrateUsers } = require('./migrate');
const { headers, csrf } = require('./security');
const FileSessionStore = require('./sessionStore');
const { requireAuth, flash, wantsJson } = require('./web/common');

function createApp(config, { fetchImpl } = {}) {
  const root = path.join(__dirname, '..');
  const store = createStore(config);
  const disabled = migrateUsers(config, store);
  if (disabled) console.warn(`[security] Removed ${disabled} exposed plaintext password(s). Set new ones: npm run user -- password <username>`);

  const logs = createLogs(config);
  const runtime = createRuntime(config, logs);
  const mail = createMailer(config);
  const app = express();
  const server = http.createServer(app);

  app.set('view engine', 'ejs');
  app.set('views', path.join(root, 'views'));
  app.set('trust proxy', config.trustProxy);
  app.disable('x-powered-by');
  app.use(headers);

  // Only these directories are public. Logs, data and uploads are never served statically.
  app.use('/public', express.static(path.join(root, 'public')));
  const vendor = (name) => path.dirname(require.resolve(`${name}/package.json`));
  app.use('/vendor/codemirror', express.static(vendor('codemirror')));
  app.get('/vendor/chart.js', (req, res) => res.sendFile(path.join(path.dirname(require.resolve('chart.js')), 'chart.umd.js')));

  const sessionStore = new FileSessionStore(config.paths.sessions);
  sessionStore.prune();
  const pruning = setInterval(() => sessionStore.prune(), 3600000);
  pruning.unref();
  const sessionMiddleware = session({
    name: 'dp.sid',
    store: sessionStore,
    secret: config.sessionSecret,
    resave: false,
    saveUninitialized: false,
    cookie: { httpOnly: true, sameSite: 'lax', secure: config.secureCookie, maxAge: 8 * 3600000 },
  });
  app.use(sessionMiddleware);
  const sockets = createSockets({ server, sessionMiddleware, config, store, runtime, logs });

  app.use(express.urlencoded({ extended: false, limit: '100kb' }));
  app.use(express.json({ limit: config.limits.editorBytes * 2 }));

  app.use((req, res, next) => {
    req.body ||= {};
    const user = req.session.userId ? store.users.get(req.session.userId) : null;
    req.user = user && user.status === 'approved' && user.sessionVersion === req.session.version ? user : null;
    res.locals.user = req.user ? { id: req.user.id, username: req.user.username, isAdmin: req.user.isAdmin } : null;
    res.locals.toast = req.session.toast || null;
    delete req.session.toast;
    next();
  });
  app.use(csrf);

  const deps = { config, store, runtime, logs, mail, sockets, fetchImpl };
  app.use(require('./web/auth')(deps));
  app.use('/create', require('./web/create').createRoutes(deps));
  app.use('/project', require('./web/projects')(deps));
  app.use('/admin', require('./web/admin')(deps));
  app.get(['/', '/home'], requireAuth, (req, res) => {
    const projects = store.projects.all()
      .filter((p) => req.user.isAdmin || p.ownerId === req.user.id)
      .sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)))
      .map((p) => ({ ...p, status: runtime.state(p.id) }));
    res.render('home', { projects });
  });

  app.use((req, res) => res.status(404).render('error', { status: 404, message: 'Page not found' }));
  app.use((err, req, res, next) => {
    const status = err.status || err.statusCode || 500;
    if (status >= 500 && status !== 503 && status !== 502) console.error(err);
    if (res.headersSent) return next(err);
    const message = status === 500 ? 'Something went wrong on the server.' : err.message;
    if (wantsJson(req) || req.is('application/json')) return res.status(status).json({ success: false, message });
    // Form posts from a project page return there with a message.
    const project = /^\/project\/([A-Za-z0-9-]+)\//.exec(req.originalUrl);
    if (req.method === 'POST' && project && status !== 404 && status !== 403) {
      flash(req, 'error', message);
      return res.redirect(`/project/${project[1]}`);
    }
    res.locals.csrf ||= '';
    res.locals.user ||= null;
    res.locals.toast = null;
    res.status(status).render('error', { status, message });
  });

  async function close() {
    clearInterval(pruning);
    await runtime.shutdown();
    await new Promise((resolve) => sockets.io.close(() => resolve()));
  }
  return { app, server, store, runtime, logs, close };
}

module.exports = { createApp };
