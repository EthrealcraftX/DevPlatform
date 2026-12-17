'use strict';
// Providers: "disabled" (default), "docker" (isolated), "process" (development only, NOT isolated).
const fs = require('fs');
const path = require('path');
const { spawn, execFile } = require('child_process');
const { promisify } = require('util');
const { UserError, resolveInside, walk } = require('./safeFs');

const run = promisify(execFile);
const PACKAGE_RE = {
  nodejs: /^(@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*(@[A-Za-z0-9.^~*-]+)?$/,
  python: /^[A-Za-z0-9][A-Za-z0-9._-]*(\[[A-Za-z0-9,_-]+\])?((==|>=|<=|~=)[A-Za-z0-9.*]+)?$/,
};
const PYDEPS = '.python_packages';

function parsePackages(type, input) {
  if (!PACKAGE_RE[type]) throw new UserError('Dependency installation is available for Node.js and Python only');
  const names = String(input || '').trim().split(/\s+/).filter(Boolean);
  if (names.length > 30 || names.some((n) => n.length > 100 || !PACKAGE_RE[type].test(n))) {
    throw new UserError('Use package names with optional versions, without flags, paths or URLs');
  }
  return names;
}

function commandFor(type, main) {
  if (type === 'nodejs') return ['node', `./${main}`];
  if (type === 'python') return ['python3', '-u', `./${main}`];
  if (type === 'java') return ['java', '-jar', `./${main}`];
  throw new UserError('Unknown project type');
}

function installCommand(type, dir, names) {
  if (type === 'nodejs') {
    if (!names.length && !fs.existsSync(path.join(dir, 'package.json'))) throw new UserError('No package.json. Enter package names.');
    return ['npm', 'install', '--no-audit', '--no-fund', ...names];
  }
  if (!names.length && !fs.existsSync(path.join(dir, 'requirements.txt'))) throw new UserError('No requirements.txt. Enter package names.');
  return ['python3', '-m', 'pip', 'install', '--no-cache-dir', '--upgrade', '--target', PYDEPS, ...(names.length ? names : ['-r', 'requirements.txt'])];
}

function createRuntime(config, logs) {
  const running = new Map();
  const installing = new Set();
  const { limits, docker } = config;
  const dirOf = (id) => path.join(config.paths.uploads, id);
  const containerName = (id, kind) => `devplatform-${kind}-${id}`;

  // The platform's environment (session secret, SMTP password...) is never passed to projects.
  const cleanEnv = (dir) => ({ PATH: process.env.PATH, HOME: dir, PYTHONPATH: PYDEPS, LANG: 'C.UTF-8' });

  function launch(project, argv, kind) {
    const dir = dirOf(project.id);
    if (config.runtime === 'process') {
      return spawn(argv[0], argv.slice(1), { cwd: dir, env: cleanEnv(dir), detached: true, stdio: 'pipe' });
    }
    const args = ['run', '--rm', '-i', '--init',
      '--name', containerName(project.id, kind), '--label', 'devplatform=1',
      '--user', docker.user, '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges',
      '--read-only', '--tmpfs', '/tmp:rw,size=64m',
      '--memory', `${limits.memoryMb}m`, '--memory-swap', `${limits.memoryMb}m`,
      '--cpus', String(limits.cpus), '--pids-limit', String(limits.pids),
      '--network', kind === 'install' ? docker.installNetwork : docker.network,
      '--mount', `type=bind,src=${dir},dst=/app`, '--workdir', '/app',
      '-e', 'HOME=/tmp', '-e', `PYTHONPATH=/app/${PYDEPS}`,
      docker.images[project.type], ...argv];
    return spawn(docker.bin, args, { stdio: 'pipe' });
  }

  function kill(id, kind, child, signal) {
    if (config.runtime === 'docker') {
      const args = signal === 'SIGKILL' ? ['rm', '-f', containerName(id, kind)] : ['stop', '-t', String(Math.ceil(limits.stopMs / 1000)), containerName(id, kind)];
      execFile(config.docker.bin, args, () => {});
      if (signal === 'SIGKILL') child.kill('SIGKILL');
    } else if (child.pid) {
      try { process.kill(-child.pid, signal); } catch { /* group already gone */ }
    }
  }

  function assertAvailable() {
    if (config.runtime === 'disabled') {
      throw new UserError('Code execution is disabled. An administrator must configure RUNTIME_PROVIDER.', 503);
    }
  }

  function assertQuota(project) {
    if (walk(dirOf(project.id)).bytes > project.maxSpace * 1024 * 1024) throw new UserError('Project is over its disk quota', 413);
  }

  // Runs a child to completion or until stopped. Returns a handle stored while it lives.
  function supervise(project, argv, kind) {
    const child = launch(project, argv, kind);
    const entry = { child, startedAt: Date.now(), kind, stopping: false };
    const pipe = (stream, tag) => {
      stream.setEncoding('utf8');
      stream.on('data', (d) => logs.append(project.id, `${tag}${d}`));
    };
    pipe(child.stdout, '');
    pipe(child.stderr, '[err] ');
    child.stdin.on('error', () => {}); // process closed its input

    let quotaExceeded = false;
    const quota = setInterval(() => {
      if (walk(dirOf(project.id)).bytes > project.maxSpace * 1024 * 1024) {
        quotaExceeded = true;
        logs.append(project.id, '[platform] Disk quota exceeded, stopping.');
        kill(project.id, kind, child, 'SIGKILL');
      }
    }, limits.quotaCheckMs);

    entry.done = new Promise((resolve) => {
      let settled = false;
      const finish = (code, signal, error) => {
        if (settled) return;
        settled = true;
        clearInterval(quota);
        // A process may leave grandchildren behind; end the whole group.
        if (config.runtime === 'process') kill(project.id, kind, child, 'SIGKILL');
        resolve({ code, signal, error, quotaExceeded });
      };
      child.on('error', (err) => finish(null, null, err.message));
      child.on('exit', (code, signal) => setTimeout(() => finish(code, signal), 50));
    });
    return entry;
  }

  const api = {
    provider: config.runtime,
    isRunning: (id) => running.has(id),
    isBusy: (id) => running.has(id) || installing.has(id),
    state: (id) => (running.has(id) ? 'online' : installing.has(id) ? 'installing' : 'offline'),

    async start(project) {
      assertAvailable();
      if (api.isBusy(project.id)) throw new UserError('Project is already running or installing', 409);
      const file = resolveInside(dirOf(project.id), project.main);
      if (!fs.existsSync(file) || !fs.statSync(file).isFile()) throw new UserError('Main file does not exist. Choose it in Settings.');
      assertQuota(project);
      logs.append(project.id, `[platform] Starting ${project.main}`);
      const entry = supervise(project, commandFor(project.type, project.main), 'run');
      running.set(project.id, entry);
      entry.done.then(({ code, signal, error }) => {
        if (running.get(project.id) === entry) running.delete(project.id);
        logs.append(project.id, `[platform] Exited (${error || signal || `code ${code}`})`);
      });
      // Only report success if the process survives startup.
      const early = await Promise.race([entry.done, new Promise((r) => setTimeout(r, limits.startupMs, null))]);
      if (early && (early.error || early.code !== 0) && !entry.stopping) {
        throw new UserError(`Project failed to start (${early.error || early.signal || `exit code ${early.code}`}). See Logs.`, 422);
      }
      return early ? 'finished' : 'started';
    },

    async stop(id) {
      const entry = running.get(id);
      if (!entry) return false;
      entry.stopping = true;
      kill(id, 'run', entry.child, 'SIGTERM');
      const timer = setTimeout(() => kill(id, 'run', entry.child, 'SIGKILL'), limits.stopMs);
      await entry.done;
      clearTimeout(timer);
      running.delete(id);
      return true;
    },

    input(id, text) {
      const entry = running.get(id);
      if (!entry || !entry.child.stdin.writable) throw new UserError('Project is not running', 409);
      entry.child.stdin.write(`${text}\n`);
      logs.append(id, `> ${text}`);
    },

    async install(project, packages) {
      assertAvailable();
      if (api.isBusy(project.id)) throw new UserError('Stop the project before installing', 409);
      const names = parsePackages(project.type, packages);
      const argv = installCommand(project.type, dirOf(project.id), names);
      assertQuota(project);
      installing.add(project.id);
      try {
        logs.append(project.id, `[platform] Installing: ${names.join(' ') || 'from manifest'}`);
        const entry = supervise(project, argv, 'install');
        const timer = setTimeout(() => kill(project.id, 'install', entry.child, 'SIGKILL'), limits.installMs);
        const result = await entry.done;
        clearTimeout(timer);
        if (result.code !== 0) throw new UserError('Installation failed. See Logs for details.', 422);
        logs.append(project.id, '[platform] Installation finished');
      } finally { installing.delete(project.id); }
    },

    // Real measurements only; null means "not measurable here".
    async usage(id) {
      const entry = running.get(id);
      if (!entry) return null;
      const uptime = Math.round((Date.now() - entry.startedAt) / 1000);
      try {
        if (config.runtime === 'docker') {
          const { stdout } = await run(docker.bin, ['stats', '--no-stream', '--format', '{{json .}}', containerName(id, 'run')], { timeout: 5000 });
          const s = JSON.parse(stdout.trim());
          return { uptime, cpu: s.CPUPerc, memory: s.MemUsage };
        }
        let rss = 0;
        for (const pid of fs.readdirSync('/proc').filter((n) => /^\d+$/.test(n))) {
          try {
            const stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
            const fields = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
            if (Number(fields[2]) !== entry.child.pid) continue; // process group
            rss += Number(/VmRSS:\s+(\d+)/.exec(fs.readFileSync(`/proc/${pid}/status`, 'utf8'))?.[1] || 0);
          } catch { /* process exited while reading */ }
        }
        return { uptime, cpu: null, memory: rss ? `${(rss / 1024).toFixed(1)} MB` : null };
      } catch { return { uptime, cpu: null, memory: null }; }
    },

    // Removes containers left over from a crashed platform process.
    async cleanupOrphans() {
      if (config.runtime !== 'docker') return;
      const { stdout } = await run(docker.bin, ['ps', '-aq', '--filter', 'label=devplatform=1']);
      const ids = stdout.split(/\s+/).filter(Boolean);
      if (ids.length) await run(docker.bin, ['rm', '-f', ...ids]);
    },

    async shutdown() {
      await Promise.all([...running.keys()].map((id) => api.stop(id)));
    },
  };
  return api;
}

module.exports = { createRuntime, parsePackages };
