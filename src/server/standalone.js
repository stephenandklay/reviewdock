const path = require('node:path');
const os = require('node:os');
const { createReviewDockServer } = require('./app');

const configDir = process.env.REVIEWDOCK_CONFIG_DIR || path.join(os.homedir(), '.reviewdock');
const port = Number(process.env.PORT || 41733);

createReviewDockServer({ configDir, port }).then(({ port: actualPort, urls, store }) => {
  console.log(JSON.stringify({ event: 'listening', port: actualPort, urls }));
  console.log(`审阅坞已启动：${urls.join('  ')}`);
  for (const signal of ['SIGINT', 'SIGTERM']) {
    process.on(signal, () => {
      try { store.flushSync(); } catch (_) {}
      process.exit(signal === 'SIGINT' ? 130 : 143);
    });
  }
}).catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
