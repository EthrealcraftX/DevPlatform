'use strict';
const { loadConfig } = require('../src/config');
const { createStore } = require('../src/store');
const { migrateUsers } = require('../src/migrate');

const config = loadConfig();
console.log(`Removed ${migrateUsers(config, createStore(config))} plaintext password(s).`);
