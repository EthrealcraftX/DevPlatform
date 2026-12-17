'use strict';
const { UserError } = require('../safeFs');

const wantsJson = (req) => req.xhr || req.get('x-requested-with') === 'fetch';

function requireAuth(req, res, next) {
  if (req.user) return next();
  if (wantsJson(req)) return next(new UserError('Sign in first', 401));
  res.redirect('/login');
}

function requireAdmin(req, res, next) {
  if (!req.user) return requireAuth(req, res, next);
  if (req.user.isAdmin) return next();
  next(new UserError('Administrators only', 403));
}

const canAccess = (user, record) => Boolean(user && record && (user.isAdmin || record.ownerId === user.id));

function flash(req, type, message) { req.session.toast = { type, message }; }

module.exports = { requireAuth, requireAdmin, canAccess, flash, wantsJson };
