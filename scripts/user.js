'use strict';
// npm run user -- create-admin <username> <email>
// npm run user -- password <username>
const crypto = require('crypto');
const readline = require('readline');
const { loadConfig } = require('../src/config');
const { createStore } = require('../src/store');
const { migrateUsers } = require('../src/migrate');
const { hashPassword, passwordProblem, validUsername, validEmail } = require('../src/security');

function ask(prompt) {
  // Hidden input, so the password does not end up in shell history or on screen.
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout, terminal: process.stdin.isTTY });
  return new Promise((resolve) => {
    rl.question(prompt, (answer) => { rl.close(); process.stdout.write('\n'); resolve(answer); });
    if (process.stdin.isTTY) rl._writeToOutput = () => {};
  });
}

(async () => {
  const [command, username, email] = process.argv.slice(2);
  const config = loadConfig();
  const store = createStore(config);
  migrateUsers(config, store);
  const existing = username ? store.users.byName(username) : null;
  if (command === 'create-admin') {
    if (!validUsername(username) || !validEmail(email)) throw new Error('Usage: create-admin <username> <email>');
    if (existing) throw new Error('User already exists; use "password"');
  } else if (command !== 'password' || !existing) {
    throw new Error(command === 'password' ? 'User not found' : 'Commands: create-admin, password');
  }
  process.stdout.write('New password (10+ characters): ');
  const password = await ask('');
  if (passwordProblem(password)) throw new Error(passwordProblem(password));
  const passwordHash = await hashPassword(password);
  store.users.update((list) => {
    if (command === 'password') {
      const u = list.find((x) => x.id === existing.id);
      u.passwordHash = passwordHash;
      u.sessionVersion += 1;
    } else {
      list.push({ id: crypto.randomUUID(), username, email, passwordHash, status: 'approved', isAdmin: true, sessionVersion: 1, createdAt: new Date().toISOString() });
    }
  });
  console.log('Done.');
})().catch((err) => { console.error(err.message); process.exitCode = 1; });
