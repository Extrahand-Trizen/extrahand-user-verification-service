function safeIdentifier(value) {
  if (typeof value !== 'string' && typeof value !== 'number') {
    return null;
  }

  const identifier = String(value).trim();
  return /^[A-Za-z0-9._:-]{1,128}$/.test(identifier) ? identifier : null;
}

function getVerificationReferenceId(data, fallback) {
  const candidates = data && typeof data === 'object'
    ? [
        data.reference_id,
        data.referenceId,
        data.verification_id,
        data.verificationId,
        fallback,
      ]
    : [data, fallback];

  for (const candidate of candidates) {
    const identifier = safeIdentifier(candidate);
    if (identifier) {
      return identifier;
    }
  }

  return null;
}

function getProviderStatus(data) {
  const value = data && typeof data === 'object'
    ? data.license_status ?? data.status
    : data;

  if (typeof value !== 'string' && typeof value !== 'number') {
    return null;
  }

  const status = String(value).trim().toUpperCase();
  return /^[A-Z0-9 _-]{1,32}$/.test(status) ? status : 'UNKNOWN';
}

function getHttpStatus(value) {
  const status = Number(value);
  return Number.isInteger(status) && status >= 100 && status <= 599
    ? status
    : null;
}

function getRequestDurationMs(startedAt) {
  return Number.isFinite(startedAt)
    ? Math.max(0, Date.now() - startedAt)
    : null;
}

function getProviderCode(value) {
  return safeIdentifier(value);
}

module.exports = {
  getHttpStatus,
  getProviderCode,
  getProviderStatus,
  getRequestDurationMs,
  getVerificationReferenceId,
};
