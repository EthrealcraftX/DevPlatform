'use strict';
const crypto = require('crypto');
const { promisify } = require('util');

const scrypt = promisify(crypto.scrypt);
const PARAMS = { N: 2 ** 15, r: 8, p: 1, maxmem: 64 * 1024 * 1024 };

async function hashPassword(password) {
  const salt = crypto.randomBytes(16);
  const key = await scrypt(password, salt, 64, PARAMS);
  return `scrypt$${salt.toString('base64')}$${key.toString('base64')}`;
}

async function verifyPassword(password, stored) {
  const [scheme, salt, key] = String(stored || '').split('$');
  // Always do the work, so unknown users and wrong passwords take the same time.
  const expected = scheme === 'scrypt' ? Buffer.from(key, 'base64') : Buffer.alloc(64);
  const actual = await scrypt(String(password), Buffer.from(salt || 'AAAA', 'base64'), 64, PARAMS);
  return scheme === 'scrypt' && expected.length === actual.length && crypto.timingSafeEqual(actual, expected);
}

const passwordProblem = (p) => (typeof p !== 'string' || p.length < 10 || p.length > 200 ? 'Password must be 10 to 200 characters.' : null);
const validUsername = (u) => typeof u === 'string' && /^[A-Za-z0-9_.-]{3,32}$/.test(u);
const validEmail = (e) => typeof e === 'string' && e.length <= 254 && /^[^\s@<>",;]+@[^\s@<>",;]+\.[^\s@<>",;]+$/.test(e);

function headers(req, res, next) {
  res.set({
    'Content-Security-Policy': "default-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'",
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'same-origin',
    'Cache-Control': 'no-store',
  });
  next();
}

function csrf(req, res, next) {
  if (!req.session.csrf) req.session.csrf = crypto.randomBytes(32).toString('base64url');
  res.locals.csrf = req.session.csrf;
  if (['GET', 'HEAD', 'OPTIONS'].includes(req.method)) return next();
  // Multipart bodies are only parsed after this check, so they must send the header.
  const sent = Buffer.from(String(req.get('x-csrf-token') || req.body?._csrf || ''));
  const real = Buffer.from(req.session.csrf);
  if (sent.length === real.length && crypto.timingSafeEqual(sent, real)) return next();
  const err = new Error('Your form expired. Reload the page and try again.');
  err.status = 403;
  next(err);
}

// In-memory fixed window; resets on restart. Put a proxy limit in front for public deployments.
function rateLimit({ max, windowMs, key }) {
  const hits = new Map();
  return (req, res, next) => {
    const now = Date.now();
    if (hits.size > 10000) for (const [k, v] of hits) if (v.until < now) hits.delete(k);
    const id = key(req);
    let entry = hits.get(id);
    if (!entry || entry.until < now) hits.set(id, (entry = { count: 0, until: now + windowMs }));
    if (++entry.count > max) {
      const err = new Error('Too many attempts. Try again later.');
      err.status = 429;
      return next(err);
    }
    next();
  };
}

module.exports = { hashPassword, verifyPassword, passwordProblem, validUsername, validEmail, headers, csrf, rateLimit };
