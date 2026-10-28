const test = require('node:test');
const assert = require('node:assert/strict');
const axios = require('axios');
const userService = require('../services/userService');

test('updateAadhaarVerificationStatus uses service auth and confirms the saved profile', async () => {
  const originalPatch = axios.patch;
  const originalBaseURL = userService.baseURL;
  const originalToken = userService.serviceAuthToken;
  let request;

  userService.baseURL = 'https://user-service.example/';
  userService.serviceAuthToken = ' service-secret ';
  axios.patch = async (url, payload, options) => {
    request = { url, payload, options };
    return {
      status: 200,
      statusText: 'OK',
      data: {
        success: true,
        profile: { uid: 'user/id', isAadhaarVerified: true },
      },
    };
  };

  try {
    const result = await userService.updateAadhaarVerificationStatus('user/id', {
      maskedAadhaar: 'XXXX XXXX 1234',
    });

    assert.equal(result.success, true);
    assert.equal(
      request.url,
      'https://user-service.example/api/v1/profiles/user%2Fid/verification/aadhaar',
    );
    assert.equal(request.options.headers['X-Service-Auth'], 'service-secret');
    assert.equal(request.payload.isAadhaarVerified, true);
    assert.equal(request.payload.maskedAadhaar, 'XXXX XXXX 1234');
  } finally {
    axios.patch = originalPatch;
    userService.baseURL = originalBaseURL;
    userService.serviceAuthToken = originalToken;
  }
});

test('updateAadhaarVerificationStatus preserves the HTTP error instead of masking it', async () => {
  const originalPatch = axios.patch;
  const originalBaseURL = userService.baseURL;
  const originalToken = userService.serviceAuthToken;
  axios.patch = async () => {
    const error = new Error('Request failed with status code 403');
    error.response = { status: 403, statusText: 'Forbidden', data: { error: 'Invalid token' } };
    throw error;
  };

  userService.baseURL = 'https://user-service.example';
  userService.serviceAuthToken = 'service-secret';

  try {
    const result = await userService.updateAadhaarVerificationStatus('user-1');
    assert.equal(result.success, false);
    assert.equal(result.status, 403);
    assert.match(result.error, /same token in both services/);
  } finally {
    axios.patch = originalPatch;
    userService.baseURL = originalBaseURL;
    userService.serviceAuthToken = originalToken;
  }
});

test('getUserProfile uses the service-authenticated internal profile route', async () => {
  const originalGet = axios.get;
  const originalBaseURL = userService.baseURL;
  const originalToken = userService.serviceAuthToken;
  let request;
  userService.baseURL = 'https://user-service.example/';
  userService.serviceAuthToken = 'service-secret';
  axios.get = async (url, options) => {
    request = { url, options };
    return { status: 200, data: { success: true, profile: { isAadhaarVerified: true } } };
  };

  try {
    const result = await userService.getUserProfile('user-1');
    assert.equal(result.success, true);
    assert.equal(request.url, 'https://user-service.example/api/v1/profiles/internal/user-1');
    assert.equal(request.options.headers['X-Service-Auth'], 'service-secret');
    assert.equal(result.data.profile.isAadhaarVerified, true);
  } finally {
    axios.get = originalGet;
    userService.baseURL = originalBaseURL;
    userService.serviceAuthToken = originalToken;
  }
});
