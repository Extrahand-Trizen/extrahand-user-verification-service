const { spawnSync } = require('node:child_process');
const path = require('node:path');
const { test } = require('node:test');
const assert = require('node:assert/strict');

const loggerPath = path.resolve(__dirname, '../config/logger.js');

for (const nodeEnv of ['development', 'production']) {
  test(`Winston writes info logs to console in ${nodeEnv}`, () => {
    const script = `
      const logger = require(${JSON.stringify(loggerPath)});
      const transports = logger.transports;
      if (!transports.some((transport) => transport.constructor.name === 'Console')) {
        throw new Error('Console transport is missing');
      }
      if (!transports.some((transport) => transport.constructor.name === 'File')) {
        throw new Error('File transports are missing');
      }
      for (const transport of transports) {
        if (transport.constructor.name === 'File') transport.silent = true;
      }
      logger.info('logging-environment-probe', { environment: process.env.NODE_ENV });
      logger.end();
    `;
    const result = spawnSync(process.execPath, ['-e', script], {
      encoding: 'utf8',
      env: {
        ...process.env,
        NODE_ENV: nodeEnv,
        LOG_LEVEL: 'info',
      },
    });

    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /logging-environment-probe/);
    assert.match(result.stdout, new RegExp(`"environment":"${nodeEnv}"`));
  });
}
