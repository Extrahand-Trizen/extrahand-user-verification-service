const { createHash } = require('node:crypto');

// Only emit reviewed labels. Provider prose may echo identity or auth fields.
const descriptions = new Map([
  ['invalid_dob', 'Invalid date of birth'],
  ['invalid_dl_number', 'Invalid driving licence number'],
  ['invalid_verification_id', 'Invalid verification ID'],
  ['verification_id_already_exists', 'Duplicate verification ID'],
  ['authentication_failed', 'Authentication failed'],
  ['invalid_request', 'Invalid request'],
  ['validation_error', 'Validation error'],
  ['rate_limit_exceeded', 'Rate limit exceeded'],
  ['service_unavailable', 'Service unavailable'],
]);

function describe(message) {
  if (typeof message !== 'string') return undefined;
  if (/verification[_ ]id/i.test(message)) return 'Verification ID error';
  if (/\bdob\b|date of birth/i.test(message)) return 'Date of birth error';
  if (/dl[_ ]number|licen[cs]e number/i.test(message)) return 'Driving licence number error';
  if (/authenticat|credential|client[_ ](id|secret)/i.test(message)) return 'Authentication error';
  return undefined;
}

function drivingLicenseDiagnostics(response, failed, message) {
  const data = response?.data;
  const id = response?.headers?.['x-request-id'] ?? response?.headers?.['x-cf-request-id'] ?? data?.request_id;
  const fields = {};
  if (typeof id === 'string' && /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i.test(id)) {
    fields.providerRequestId = id;
  }
  if (failed) {
    const code = data?.code ?? data?.error_code ?? data?.error?.code;
    const label = typeof code === 'string' && descriptions.get(code.toLowerCase());
    if (label) fields.providerErrorCode = code;
    else if (typeof code === 'string' && /^[a-z0-9_.-]{1,80}$/i.test(code)) {
      fields.providerErrorCodeHash = createHash('sha256').update(code).digest('hex').slice(0, 16);
    }
    fields.providerErrorDescription = describe(message) || label || 'Unclassified failure';
  }
  return fields;
}

module.exports = drivingLicenseDiagnostics;
