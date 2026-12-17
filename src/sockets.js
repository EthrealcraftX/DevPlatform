'use strict';
const { Server } = require('socket.io');
const path = require('path');
const { walk } = require('./safeFs');
const { canAccess } = require('./web/common');

function createSockets({ server, sessionMiddleware, config, store, runtime, logs }) {
  const io = new Server(server, {
    maxHttpBufferSize: 8192,
    // Browsers always send Origin; reject cross-site connections.
    allowRequest: (req, cb) => {
      try { cb(null, !req.headers.origin || new URL(req.headers.origin).host === req.headers.host); }
      catch { cb(null, false); }
    },
  });
  io.engine.use(sessionMiddleware);

  // Re-read session and user each time, so logout and role changes apply immediately.
  const currentUser = (socket) => new Promise((resolve) => {
    socket.request.sessionStore.get(socket.request.sessionID, (err, data) => {
      const user = !err && data?.userId ? store.users.get(data.userId) : null;
      resolve(user && user.status === 'approved' && user.sessionVersion === data.version ? user : null);
    });
  });

  io.use(async (socket, next) => {
    const user = await currentUser(socket);
    if (!user) return next(new Error('unauthorized'));
    const project = store.projects.get(socket.handshake.auth?.projectId);
    if (!canAccess(user, project)) return next(new Error('forbidden'));
    socket.data = { userId: user.id, projectId: project.id, sid: socket.request.sessionID };
    next();
  });

  io.on('connection', (socket) => {
    const { projectId } = socket.data;
    let sent = [];
    const allowed = async () => {
      const ok = canAccess(await currentUser(socket), store.projects.get(projectId));
      if (!ok) socket.disconnect(true);
      return ok;
    };
    const onLine = (id, line) => { if (id === projectId) socket.emit('console', line); };
    logs.events.on('line', onLine);

    const push = async () => {
      if (!(await allowed())) return;
      const usedMb = walk(path.join(config.paths.uploads, projectId)).bytes / 1048576;
      socket.emit('stats', { status: runtime.state(projectId), usedMb, usage: await runtime.usage(projectId) });
    };
    const timer = setInterval(() => push().catch((e) => console.error('[stats]', e.message)), 5000);
    push().catch((e) => console.error('[stats]', e.message));

    socket.on('input', async (text, ack) => {
      const reply = typeof ack === 'function' ? ack : () => {};
      try {
        sent = sent.filter((t) => Date.now() - t < 1000);
        if (typeof text !== 'string' || !text || text.length > 1000 || /[\0\r\n]/.test(text)) return reply({ error: 'Invalid input' });
        if (sent.push(Date.now()) > 10) return reply({ error: 'Too many commands' });
        if (!(await allowed())) return;
        runtime.input(projectId, text);
        reply({ ok: true });
      } catch (err) { reply({ error: err.message }); }
    });

    socket.on('disconnect', () => {
      clearInterval(timer);
      logs.events.off('line', onLine);
    });
  });
  logs.events.setMaxListeners(0);

  const drop = (match) => { for (const s of io.sockets.sockets.values()) if (match(s.data)) s.disconnect(true); };
  return {
    io,
    disconnectUser: (userId) => drop((d) => d.userId === userId),
    disconnectSession: (sid) => drop((d) => d.sid === sid),
  };
}

module.exports = { createSockets };
