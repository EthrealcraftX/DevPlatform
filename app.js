'use strict';
const { loadConfig } = require('./src/config');
const { createApp } = require('./src/app');

const config = loadConfig();
const { server, runtime, close } = createApp(config);

runtime.cleanupOrphans()
  .catch((err) => console.error('[runtime] cleanup failed:', err.message))
  .finally(() => server.listen(config.port, config.host, () => {
    console.log(`DevPlatform on http://${config.host}:${config.port} (runtime: ${config.runtime})`);
  }));

for (const signal of ['SIGINT', 'SIGTERM']) {
  process.once(signal, () => close().finally(() => process.exit(0)));
}
