# DevPlatform

Self-hosted panel for uploading, running and managing Node.js, Python and Java (JAR) applications.

## Requirements
- Node.js 22+
- Linux
- Docker (required to run other people's code)

## Quick start (local development)
```bash
npm ci
npm run user -- create-admin yourname you@example.com
RUNTIME_PROVIDER=process npm start     # http://127.0.0.1:8000
```
`process` runs project code directly on your machine with **no isolation**. Use it only with code you wrote.

## Upgrading from version 1
1. **Back up `data/`, `logs/` and `uploads/` first.** Version 1 tracked `data/users.json` and logs in git, so switching branches or pulling can delete or conflict with your local copies.
2. Restore `data/`, `logs/`, `uploads/` after updating.
3. Run `npm ci && npm run migrate`. Accounts and projects are kept. **All plaintext passwords are removed** because they were public.
4. Set passwords: `npm run user -- password <username>`.

### Exposed credentials
Version 1 committed passwords and e-mail addresses to a public repository. Removing files in a new commit does not remove them from history.
- Tell affected users to change that password everywhere they reused it.
- Change any real SMTP password or token that was ever committed.
- To purge history, mirror-clone a backup, then use `git filter-repo --invert-paths --path data/users.json --path logs/`, force-push, and ask GitHub Support to drop cached views. Forks and existing clones keep the old data. Do this deliberately; this upgrade does not rewrite history.

## Configuration
All settings are environment variables; see `.env.example`. Other limits: `MAX_UPLOAD_MB` (100), `MAX_UPLOAD_FILES` (2000), `MAX_PROJECT_MB` (2000), `MAX_PROJECTS_PER_USER` (10), `MAX_EDITOR_KB` (1024), `MAX_LOG_KB` (2048), `INSTALL_TIMEOUT_SEC` (300).

## Runtime providers
| Value | Behaviour |
|---|---|
| `disabled` (default) | Files can be managed; nothing executes. |
| `docker` | One container per run or install: non-root, all capabilities dropped, read-only root filesystem, memory, CPU and process limits, no network while running. |
| `process` | Host child process. Development only; refused when `NODE_ENV=production`. |

Docker notes:
- Pull images first: `node:22-slim`, `python:3.12-slim`, `eclipse-temurin:21-jre`.
- Project files must be writable by `DOCKER_USER`. It defaults to the platform's own non-root user.
- Access to the Docker daemon is root-equivalent. Run the panel on a dedicated host or VM, or use rootless Docker.
- With the default `DOCKER_NETWORK=none`, web servers and bots cannot reach the network. Changing it lets project code reach whatever that network reaches, so create a dedicated network and firewall it first. The panel does not publish ports or route traffic to projects.

## Deployment
Run one instance, as an unprivileged user, behind an HTTPS reverse proxy that forwards WebSockets and sets `X-Forwarded-For` and `X-Forwarded-Proto`. Set `NODE_ENV=production`, `SESSION_SECRET`, `TRUST_PROXY=1`, `BASE_URL`.

## Layout
`src/app.js` wiring · `src/web/` HTTP routes · `src/sockets.js` live console and stats · `src/runtime.js` execution · `src/safeFs.js` path checks · `src/store.js` JSON storage · `views/`, `public/` interface.

Storage is JSON with atomic writes. It suits one instance with a modest number of users; move to a database before running several instances.

## Backup and recovery
Stop the service, archive `data/`, `uploads/` and `logs/`, and start it again. Restore by unpacking them into the same directory. `data/` holds password hashes and e-mail addresses, so protect the backups.

## Tests
`npm test`. The Java test is skipped without a JDK. The Docker test checks command arguments with a stand-in binary; it does not prove isolation on your host.

## Troubleshooting
- *Code execution is disabled*: set `RUNTIME_PROVIDER`.
- *Sign-in loops on plain HTTP*: production cookies require HTTPS.
- *Your form expired*: reload the page.
- *Cannot sign in after upgrading*: set a new password with `npm run user -- password <username>`.

## Known limitations
- Disk quota is checked every 5 seconds and before writes. It is not a hard filesystem limit; use filesystem quotas for untrusted users.
- Dependency installs run package code with network access inside the install container.
- Running state is in memory: projects stop when the panel stops and are not restarted automatically.
- No password reset by e-mail, no two-factor authentication, no audit log.
- Rate limits are in memory and reset on restart.
