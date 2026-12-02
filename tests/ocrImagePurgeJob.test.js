const test = require('node:test');
const assert = require('node:assert/strict');
const { buildPurgeQuery } = require('../jobs/ocrImagePurgeJob');

test('purge query excludes failed OCR sessions, including previously scheduled failures', () => {
  const query = buildPurgeQuery(new Date('2026-01-01T00:00:00.000Z'));
  assert.deepEqual(query.internalStatus, { $ne: 'failed' });
  assert.ok(query['ocr.purgeScheduledAt'].$lte instanceof Date);
});
