'use strict';
const fs = require('fs');
const crypto = require('crypto');

// Old records stored plaintext passwords, which were published in a public repository.
// Hashing them would keep leaked passwords working, so they are removed instead.
// An operator sets new ones with: npm run user -- password <username>
function migrateUsers(config, store) {
  const users = store.users.all();
  const legacy = users.filter((u) => u.password !== undefined || !u.status);
  if (!legacy.length) return 0;
  const disabled = users.filter((u) => u.password !== undefined).length;
  store.users.update((list) => {
    for (const u of list) {
      if (u.password !== undefined) { delete u.password; u.passwordHash = null; }
      u.status ||= 'approved'; // the original admin record had no status
      u.sessionVersion ||= 1;
      u.createdAt ||= new Date().toISOString();
      u.id ||= crypto.randomUUID();
    }
  });
  // No plaintext backup is written on purpose.
  fs.chmodSync(config.paths.users, 0o600);
  return disabled;
}

module.exports = { migrateUsers };
