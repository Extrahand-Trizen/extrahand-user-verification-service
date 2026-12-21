const { test } = require('node:test');
const assert = require('node:assert/strict');
const axios = require('axios');
const logger = require('../config/logger');
const CashfreeProvider = require('../services/providers/CashfreeProvider');

test('Cashfree driving licence logs only safe request and outcome metadata', async () => {
  const originalPost = axios.post;
  const originalInfo = logger.info;
  const originalError = logger.error;
  const logs = [];
  const correlationId = '123e4567-e89b-12d3-a456-426614174000';
  const restrictedValues = [
    'DL-SECRET-123',
    'DOB-SECRET',
    'PHONE-SECRET',
    'NAME-SECRET',
    'AADHAAR-SECRET',
    'client-id-value',
    'client-secret-value',
  ];

  logger.info = (message, metadata) => logs.push({ level: 'info', message, metadata });
  logger.error = (message, metadata) => logs.push({ level: 'error', message, metadata });

  try {
    const provider = new CashfreeProvider({
      CASHFREE_BASE_URL: 'https://cashfree.example/verification',
      CASHFREE_CLIENT_ID: 'client-id-value',
      CASHFREE_CLIENT_SECRET: 'client-secret-value',
      CASHFREE_ENV: 'production',
    });
    const requests = [];
    axios.post = async (url, body) => {
      requests.push({ url, body });
      if (requests.length === 1) {
        return {
          status: 200,
          data: {
            valid: true,
            status: 'ACTIVE',
            reference_id: 'provider-ref-success',
            name: 'NAME-SECRET',
            dob: 'DOB-SECRET',
            phone: 'PHONE-SECRET',
            aadhaar_number: 'AADHAAR-SECRET',
          },
        };
      }
      const error = new Error('provider error with DL-SECRET-123 DOB-SECRET PHONE-SECRET');
      error.response = {
        status: 502,
        data: {
          status: 'REJECTED',
          reference_id: 'provider-ref-failure',
          message: 'DL-SECRET-123 DOB-SECRET PHONE-SECRET AADHAAR-SECRET',
        },
      };
      throw error;
    };

    await provider.verifyDrivingLicense(
      'DL-SECRET-123',
      'DOB-SECRET',
      correlationId,
    );
    await assert.rejects(
      provider.verifyDrivingLicense('DL-SECRET-123', 'DOB-SECRET', correlationId),
    );

    assert.deepEqual(requests[0].body, {
      verification_id: `dl_${correlationId}`,
      dl_number: 'DLSECRET123',
      dob: 'DOB-SECRET',
    });

    const requestLogs = logs.filter((log) =>
      log.message === 'Cashfree driving license verification request started'
    );
    const outcomeLogs = logs.filter((log) =>
      log.message === 'Cashfree driving license verification response received' ||
      log.message === 'Cashfree driving license verification request failed'
    );
    assert.equal(requestLogs.length, 2);
    assert.equal(outcomeLogs.length, 2);
    assert.deepEqual(
      Object.keys(outcomeLogs[0].metadata).sort(),
      [
        'correlationId',
        'httpStatus',
        'providerStatus',
        'requestDurationMs',
        'verificationReferenceId',
      ].sort(),
    );
    assert.equal(outcomeLogs[0].metadata.providerStatus, 'ACTIVE');
    assert.equal(outcomeLogs[0].metadata.httpStatus, 200);
    assert.equal(outcomeLogs[1].metadata.providerStatus, 'REJECTED');
    assert.equal(outcomeLogs[1].metadata.httpStatus, 502);
    assert.ok(outcomeLogs.every((log) => log.metadata.requestDurationMs >= 0));

    const serializedLogs = JSON.stringify(logs);
    for (const value of restrictedValues) {
      assert.ok(!serializedLogs.includes(value), `log output contains ${value}`);
    }
  } finally {
    axios.post = originalPost;
    logger.info = originalInfo;
    logger.error = originalError;
  }
});
