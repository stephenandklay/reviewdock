const path = require('node:path');
const os = require('node:os');
const { createReviewDockServer } = require('./app');

const configDir = process.env.REVIEWDOCK_CONFIG_DIR || path.join(os.homedir(), '.reviewdock');
const port = Number(process.env.PORT || 41733);

createReviewDockServer({ configDir, port }).then(({ urls }) => {
  console.log(`审阅坞已启动：${urls.join('  ')}`);
}).catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
