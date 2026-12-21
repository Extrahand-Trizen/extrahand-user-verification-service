const test = require('node:test');
const assert = require('node:assert/strict');
const { validateOcrMappedResult, validateFrontBackConsistency } = require('../services/ocrValidationService');
const { mapOcrResponse } = require('../services/smartOcrMapper');
const {
  sanitizeCashfreeResponse,
  formatCashfreeResponseForLog,
  buildPersistableOcrMetadata,
} = require('../utils/sanitizeCashfreeResponse');
const { maskFromLastFour } = require('../utils/masking');

function validOcrRaw(side = 'front') {
  return {
    verification_status: 'VALID',
    document_type: 'AADHAAR',
    document_fields: {
      uid: '123456781234',
      name: 'Test User',
      dob: '1990-01-15',
      gender: 'M',
      ...(side === 'back' ? { address: '12 Test Road, Bengaluru 560001' } : {}),
    },
    qr_details: {
      status: 'SECURE',
      aadhaar_last_four_digit: '1234',
      name: 'Test User',
    },
    quality_checks: {
      blur: false,
      glare: false,
      partially_present: false,
      obscured: false,
      face_present: side === 'front',
      face_clear: side === 'front',
    },
    fraud_checks: { is_forged: false, is_overwritten: false },
  };
}

test('maskFromLastFour formats correctly', () => {
  assert.equal(maskFromLastFour('1234'), 'XXXX XXXX 1234');
});

test('sanitizeCashfreeResponse redacts uid and photo_link', () => {
  const sanitized = sanitizeCashfreeResponse({
    verification_status: 'VALID',
    document_fields: { uid: '123456789012', name: 'Test User' },
    qr_details: { status: 'SECURE', aadhaar_last_four_digit: '5678', photo_link: 'https://secret' },
    fraud_checks: { is_forged: false, blur: false },
  });
  assert.equal(sanitized.sanitized, true);
  assert.ok(!JSON.stringify(sanitized).includes('123456789012'));
  assert.ok(!JSON.stringify(sanitized).includes('photo_link'));
  assert.equal(sanitized.maskedAadhaar, 'XXXX XXXX 5678');
});

test('formatCashfreeResponseForLog exposes response shape without logging unknown values', () => {
  const formatted = formatCashfreeResponseForLog({
    reference_id: 'provider-ref',
    verification_id: 'verification-ref',
    document_fields: {
      name: 'NAME-SECRET',
      dob: 'DOB-SECRET',
      phone: 'PHONE-SECRET',
      driving_license_number: 'DL-SECRET',
      address: 'ADDRESS-SECRET',
    },
    result: { status_code: 'NO_DATA', sensitive_value: 'do-not-log' },
  });
  assert.deepEqual(formatted.responseShape.topLevelKeys, [
    'reference_id',
    'verification_id',
    'document_fields',
    'result',
  ]);
  assert.deepEqual(formatted.responseShape.resultKeys, ['status_code', 'sensitive_value']);
  const serialized = JSON.stringify(formatted);
  for (const value of [
    'do-not-log',
    'NAME-SECRET',
    'DOB-SECRET',
    'PHONE-SECRET',
    'DL-SECRET',
    'ADDRESS-SECRET',
  ]) {
    assert.ok(!serialized.includes(value));
  }
  assert.equal(formatted.verification_id, 'verification-ref');
  assert.equal(formatted.reference_id, 'provider-ref');
});

test('validateOcrMappedResult warns rather than rejects on a provider blur flag', () => {
  const raw = validOcrRaw();
  raw.quality_checks.blur = true;
  const mapped = mapOcrResponse(raw, 'front');
  const result = validateOcrMappedResult(mapped);
  assert.equal(result.accepted, true);
  assert.ok(result.warnings.includes('quality_soft_flags'));
});

test('validateOcrMappedResult warns rather than rejects on partial_document signal', () => {
  const raw = validOcrRaw();
  delete raw.quality_checks.partially_present;
  raw.quality_checks.partial_document = true;
  const result = validateOcrMappedResult(mapOcrResponse(raw, 'front'));
  assert.equal(result.accepted, true);
  assert.ok(result.warnings.includes('quality_soft_flags'));
});

test('validateOcrMappedResult rejects forged', () => {
  const raw = validOcrRaw();
  raw.fraud_checks.is_forged = true;
  const mapped = mapOcrResponse(raw, 'front');
  const result = validateOcrMappedResult(mapped);
  assert.equal(result.accepted, false);
  assert.equal(result.code, 'FRAUD_HARD_REJECT');
});

test('validateOcrMappedResult treats string false fraud flags as not flagged', () => {
  const raw = validOcrRaw();
  raw.fraud_checks = {
    is_screenshot: 'false',
    is_photo_of_screen: 'false',
    is_photo_imposed: 'false',
    is_overwritten: 'false',
    is_forged: 'false',
  };
  const mapped = mapOcrResponse(raw, 'front');
  const result = validateOcrMappedResult(mapped);
  assert.equal(result.accepted, true);
  assert.equal(mapped.fraudSummary.is_forged, false);

  raw.fraud_checks.is_forged = 'true';
  const flaggedResult = validateOcrMappedResult(mapOcrResponse(raw, 'front'));
  assert.equal(flaggedResult.accepted, false);
  assert.equal(flaggedResult.code, 'FRAUD_HARD_REJECT');
});

test('validateOcrMappedResult accepts front identity when optional face signals are absent', () => {
  const raw = validOcrRaw();
  delete raw.quality_checks.face_present;
  delete raw.quality_checks.face_clear;
  const mapped = mapOcrResponse(raw, 'front');
  const result = validateOcrMappedResult(mapped);
  assert.equal(result.accepted, true);
  assert.equal(mapped.qualitySignalsReported.face_present, false);
});

test('validateOcrMappedResult does not require optional DOB or gender OCR fields', () => {
  const raw = validOcrRaw();
  delete raw.document_fields.dob;
  delete raw.document_fields.gender;
  const result = validateOcrMappedResult(mapOcrResponse(raw, 'front'));
  assert.equal(result.accepted, true);
});

test('validateOcrMappedResult rejects a back image with explicit front-face evidence', () => {
  const raw = validOcrRaw('front');
  raw.document_fields.address = '12 Test Road, Bengaluru 560001';
  const result = validateOcrMappedResult(mapOcrResponse(raw, 'back'));
  assert.equal(result.accepted, false);
  assert.equal(result.code, 'AADHAAR_BACK_SIDE_MISMATCH');
});

test('validateOcrMappedResult accepts independently evidenced front and back images', () => {
  const front = mapOcrResponse(validOcrRaw('front'), 'front');
  const back = mapOcrResponse(validOcrRaw('back'), 'back');
  assert.equal(validateOcrMappedResult(front).accepted, true);
  assert.equal(validateOcrMappedResult(back).accepted, true);
  assert.equal(
    validateFrontBackConsistency(front, back).accepted,
    true,
  );
});

test('validateOcrMappedResult accepts Cashfree side-specific Aadhaar document types', () => {
  const frontRaw = validOcrRaw('front');
  frontRaw.document_type = 'AADHAAR_FRONT';
  delete frontRaw.verification_status;
  frontRaw.status = 'SUCCESS';
  const backRaw = validOcrRaw('back');
  backRaw.document_type = 'AADHAAR_BACK';

  const frontResult = validateOcrMappedResult(mapOcrResponse(frontRaw, 'front'));
  assert.equal(frontResult.accepted, true);
  assert.equal(validateOcrMappedResult(mapOcrResponse(backRaw, 'back')).accepted, true);
});

test('validateOcrMappedResult rejects Aadhaar OCR results assigned to the wrong side', () => {
  const raw = validOcrRaw('front');
  raw.document_type = 'AADHAAR_FRONT';
  const result = validateOcrMappedResult(mapOcrResponse(raw, 'back'));

  assert.equal(result.accepted, false);
  assert.equal(result.code, 'AADHAAR_SIDE_MISMATCH');
});

test('validateOcrMappedResult does not require QR status when Cashfree omits it', () => {
  const raw = validOcrRaw('back');
  delete raw.qr_details.status;
  const result = validateOcrMappedResult(mapOcrResponse(raw, 'back'));
  assert.equal(result.accepted, true);
});

test('validateOcrMappedResult clearly rejects an empty Cashfree OCR response', () => {
  const result = validateOcrMappedResult(
    mapOcrResponse({
      verification_id: 'ocr-empty',
      reference_id: 'provider-ref',
      document_fields: {},
      qr_details: {},
      fraud_checks: {},
      quality_checks: {},
    }, 'front'),
  );
  assert.equal(result.accepted, false);
  assert.equal(result.code, 'OCR_EMPTY');
});

test('validateOcrMappedResult rejects a non-Aadhaar or unconfirmed document', () => {
  const wrongDocument = mapOcrResponse({
    verification_status: 'VALID',
    document_type: 'PAN',
    document_fields: { uid: '123456781234', name: 'Test User' },
  });
  wrongDocument.side = 'front';
  assert.equal(validateOcrMappedResult(wrongDocument).code, 'DOCUMENT_TYPE_MISMATCH');

  const unconfirmed = mapOcrResponse({
    document_type: 'AADHAAR',
    document_fields: { uid: '123456781234', name: 'Test User' },
  });
  unconfirmed.side = 'front';
  assert.equal(validateOcrMappedResult(unconfirmed).code, 'PROVIDER_STATUS_UNCONFIRMED');
});

test('validateOcrMappedResult requires front identity and back address evidence', () => {
  const frontWithoutIdentity = mapOcrResponse({
    verification_status: 'VALID',
    document_type: 'AADHAAR',
    qr_details: { aadhaar_last_four_digit: '1234' },
  });
  frontWithoutIdentity.side = 'front';
  assert.equal(
    validateOcrMappedResult(frontWithoutIdentity).code,
    'AADHAAR_FRONT_DETAILS_MISSING',
  );

  const backWithoutAddress = mapOcrResponse({
    verification_status: 'VALID',
    document_type: 'AADHAAR',
    document_fields: { uid: '123456781234' },
  });
  backWithoutAddress.side = 'back';
  assert.equal(
    validateOcrMappedResult(backWithoutAddress).code,
    'AADHAAR_BACK_DETAILS_MISSING',
  );
});

test('validateFrontBackConsistency detects mismatch', () => {
  const r = validateFrontBackConsistency(
    { maskedAadhaar: 'XXXX XXXX 1111', name: 'Test User' },
    { maskedAadhaar: 'XXXX XXXX 2222', name: 'Test User' }
  );
  assert.equal(r.accepted, false);
});

test('validateFrontBackConsistency does not reject OCR name variation when Aadhaar digits match', () => {
  const result = validateFrontBackConsistency(
    { maskedAadhaar: 'XXXX XXXX 1234', name: 'Test User' },
    { maskedAadhaar: 'XXXX XXXX 1234', name: 'Different User' },
  );
  assert.equal(result.accepted, true);
});

test('validateFrontBackConsistency rejects when either side has no Aadhaar number', () => {
  const result = validateFrontBackConsistency(
    { maskedAadhaar: 'XXXX XXXX 1111' },
    { maskedAadhaar: null },
  );
  assert.equal(result.accepted, false);
  assert.equal(result.code, 'AADHAAR_NUMBER_MISSING');
});

test('buildPersistableOcrMetadata has no raw uid', () => {
  const mapped = mapOcrResponse({
    verification_status: 'VALID',
    document_fields: { uid: '123456789012' },
    qr_details: { aadhaar_last_four_digit: '9012' },
  });
  const meta = buildPersistableOcrMetadata(mapped);
  assert.ok(meta.maskedAadhaar);
  assert.ok(!JSON.stringify(meta).includes('123456789012'));
});
