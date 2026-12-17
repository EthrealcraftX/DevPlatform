'use strict';
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');

const int = (v, d) => (Number.isInteger(Number(v)) && Number(v) > 0 ? Number(v) : d);

function loadConfig(env = process.env, overrides = {}) {
  const root = path.resolve(overrides.root || env.DATA_ROOT || path.join(__dirname, '..'));
  const production = env.NODE_ENV === 'production';
  const runtime = env.RUNTIME_PROVIDER || 'disabled';
  if (!['disabled', 'process', 'docker'].includes(runtime)) throw new Error('RUNTIME_PROVIDER must be disabled, process or docker');
  if (runtime === 'process' && production) {
    throw new Error('RUNTIME_PROVIDER=process runs user code on the host and is not allowed when NODE_ENV=production');
  }

  const config = {
    root,
    production,
    runtime,
    host: env.HOST || '127.0.0.1',
    port: int(env.PORT, 8000),
    baseUrl: env.BASE_URL || `http://localhost:${int(env.PORT, 8000)}`,
    secureCookie: env.COOKIE_SECURE ? env.COOKIE_SECURE === 'true' : production,
    trustProxy: int(env.TRUST_PROXY, 0),
    sessionSecret: env.SESSION_SECRET || '',
    githubToken: env.GITHUB_TOKEN || '',
    admin_email: env.ADMIN_EMAIL || '',
    smtp: env.SMTP_HOST
      ? { host: env.SMTP_HOST, port: int(env.SMTP_PORT, 587), user: env.SMTP_USER, pass: env.SMTP_PASS, from: env.SMTP_FROM || env.SMTP_USER }
      : null,
    limits: {
      uploadBytes: int(env.MAX_UPLOAD_MB, 100) * 1024 * 1024,
      uploadFiles: int(env.MAX_UPLOAD_FILES, 2000),
      editorBytes: int(env.MAX_EDITOR_KB, 1024) * 1024,
      projectMb: int(env.MAX_PROJECT_MB, 2000),
      projectsPerUser: int(env.MAX_PROJECTS_PER_USER, 10),
      logBytes: int(env.MAX_LOG_KB, 2048) * 1024,
      installMs: int(env.INSTALL_TIMEOUT_SEC, 300) * 1000,
      memoryMb: int(env.RUN_MEMORY_MB, 256),
      cpus: Number(env.RUN_CPUS) > 0 ? Number(env.RUN_CPUS) : 0.5,
      pids: int(env.RUN_PIDS, 100),
      quotaCheckMs: 5000,
      startupMs: 800,
      stopMs: 5000,
    },
    docker: {
      bin: env.DOCKER_BIN || 'docker',
      network: env.DOCKER_NETWORK || 'none',
      installNetwork: env.DOCKER_INSTALL_NETWORK || 'bridge',
      user: env.DOCKER_USER || (process.getuid && process.getuid() !== 0 ? `${process.getuid()}:${process.getgid()}` : '10001:10001'),
      images: {
        nodejs: env.DOCKER_IMAGE_NODEJS || 'node:22-slim',
        python: env.DOCKER_IMAGE_PYTHON || 'python:3.12-slim',
        java: env.DOCKER_IMAGE_JAVA || 'eclipse-temurin:21-jre',
      },
    },
    ...overrides,
  };

  config.paths = {
    data: path.join(root, 'data'),
    users: path.join(root, 'data', 'users.json'),
    projects: path.join(root, 'data', 'projects'),
    drafts: path.join(root, 'data', 'drafts'),
    sessions: path.join(root, 'data', 'sessions'),
    uploads: path.join(root, 'uploads'),
    logs: path.join(root, 'logs'),
  };
  for (const dir of ['data', 'projects', 'drafts', 'sessions', 'uploads', 'logs']) {
    fs.mkdirSync(config.paths[dir], { recursive: true });
  }

  if (!config.sessionSecret) {
    if (production) throw new Error('SESSION_SECRET is required in production');
    // Development only: a random secret kept outside git.
    const file = path.join(config.paths.data, '.session-secret');
    if (!fs.existsSync(file)) fs.writeFileSync(file, crypto.randomBytes(32).toString('hex'), { mode: 0o600 });
    config.sessionSecret = fs.readFileSync(file, 'utf8').trim();
  }
  if (config.sessionSecret.length < 32) throw new Error('SESSION_SECRET must be at least 32 characters');
  if (config.docker.user.split(':')[0] === '0') throw new Error('DOCKER_USER must not be root');
  if (['host'].includes(config.docker.network) || ['host'].includes(config.docker.installNetwork)) {
    throw new Error('Host networking is not allowed for project containers');
  }
  return config;
}

module.exports = { loadConfig };
