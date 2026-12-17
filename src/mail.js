'use strict';
const nodemailer = require('nodemailer');

function createMailer(config) {
  if (!config.smtp) return async () => false;
  const { host, port, user, pass, from } = config.smtp;
  const transport = nodemailer.createTransport({ host, port, secure: port === 465, auth: user ? { user, pass } : undefined });
  // Plain text only, so user-supplied names cannot inject markup. Failures never break a request.
  return async (to, subject, text) => {
    try { await transport.sendMail({ from, to, subject, text }); return true; }
    catch (err) { console.error('[mail] send failed:', err.code || err.message); return false; }
  };
}

module.exports = { createMailer };
