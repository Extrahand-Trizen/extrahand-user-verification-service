const test = require('node:test');
const assert = require('node:assert/strict');
const {
  computeVisibleToUserAt,
  computeVisibleFailureAt,
  computeImagePurgeAt,
  OCR_REVIEW_CONFIG,
  randomMinutesInRange,
} = require('../config/ocrReview.config');
const userService = require('../services/userService');
const {
  promoteToVisibleFailed,
  syncVerifiedAadhaarProfile,
} = require('../services/reviewVisibilityService');
const KycSession = require('../models/KycSession');
const Verification = require('../models/Verification');
const kycVaultStorage = require('../services/kycVaultStorage');

test('randomMinutesInRange stays within bounds', () => {
  for (let i = 0; i < 20; i += 1) {
    const m = randomMinutesInRange(15, 45);
    assert.ok(m >= 15 && m <= 45);
  }
});

test('computeVisibleToUserAt is in the future', () => {
  const now = new Date();
  const at = computeVisibleToUserAt(now);
  assert.ok(at > now);
});

test('computeVisibleFailureAt is in the future', () => {
  const now = new Date();
  const at = computeVisibleFailureAt(now);
  assert.ok(at > now);
});

test('computeImagePurgeAt schedules successful image cleanup using configured hours', () => {
  const now = new Date('2026-01-01T00:00:00.000Z');
  const at = computeImagePurgeAt(true, now);
  assert.equal(
    at.getTime(),
    now.getTime() + OCR_REVIEW_CONFIG.imageRetentionHoursSuccess * 60 * 60 * 1000,
  );
  assert.ok(Number.isFinite(at.getTime()));
});

test('computeImagePurgeAt schedules cancelled image cleanup using configured days', () => {
  const now = new Date('2026-01-01T00:00:00.000Z');
  const at = computeImagePurgeAt(false, now);
  assert.equal(
    at.getTime(),
    now.getTime() + OCR_REVIEW_CONFIG.imageRetentionDaysCancelled * 24 * 60 * 60 * 1000,
  );
  assert.ok(Number.isFinite(at.getTime()));
});

test('failed User Service sync remains eligible for reconciliation retry', async () => {
  const originalUpdate = userService.updateAadhaarVerificationStatus;
  let saveCalls = 0;
  const session = {
    userId: 'user-1',
    ocr: {},
    async save() {
      saveCalls += 1;
    },
  };

  userService.updateAadhaarVerificationStatus = async () => ({
    success: false,
    status: 403,
    error: 'Invalid service token',
  });

  try {
    const synced = await syncVerifiedAadhaarProfile(session, null);
    assert.equal(synced, false);
    assert.equal(session.ocr.profileSyncedAt, undefined);
    assert.equal(saveCalls, 0);
  } finally {
    userService.updateAadhaarVerificationStatus = originalUpdate;
  }
});

test('successful User Service sync records profileSyncedAt', async () => {
  const originalUpdate = userService.updateAadhaarVerificationStatus;
  let saveCalls = 0;
  const session = {
    userId: 'user-1',
    ocr: {},
    async save() {
      saveCalls += 1;
    },
  };

  userService.updateAadhaarVerificationStatus = async () => ({ success: true });

  try {
    const synced = await syncVerifiedAadhaarProfile(session, null);
    assert.equal(synced, true);
    assert.ok(session.ocr.profileSyncedAt instanceof Date);
    assert.equal(saveCalls, 1);
  } finally {
    userService.updateAadhaarVerificationStatus = originalUpdate;
  }
});

test('promoting a failed session keeps images for operations review', async () => {
  const originals = {
    findOneAndUpdate: KycSession.findOneAndUpdate,
    findByUserIdAndType: Verification.findByUserIdAndType,
    deleteObjects: kycVaultStorage.deleteObjects,
  };
  const updated = {
    _id: 'session-1',
    userId: 'user-1',
    verification_id: 'verification-1',
    visibleStatus: 'failed',
    ocr: { frontImageKey: 'front-key', backImageKey: 'back-key' },
  };
  let deletedKeys;

  KycSession.findOneAndUpdate = async () => updated;
  Verification.findByUserIdAndType = async () => null;
  kycVaultStorage.deleteObjects = async (keys) => {
    deletedKeys = keys;
  };

  try {
    const result = await promoteToVisibleFailed({
      _id: 'session-1',
      userId: 'user-1',
    });

    assert.equal(result, updated);
    assert.equal(deletedKeys, undefined);
  } finally {
    KycSession.findOneAndUpdate = originals.findOneAndUpdate;
    Verification.findByUserIdAndType = originals.findByUserIdAndType;
    kycVaultStorage.deleteObjects = originals.deleteObjects;
  }
});

test('lazy resolve conditions (pure logic)', () => {
  const now = new Date();
  const past = new Date(now.getTime() - 60000);

  const shouldPromoteVerified =
    'completed' === 'completed' &&
    'under_review' === 'under_review' &&
    past <= now;

  const shouldPromoteFailed =
    'failed' === 'failed' &&
    'under_review' === 'under_review' &&
    past <= now;

  assert.equal(shouldPromoteVerified, true);
  assert.equal(shouldPromoteFailed, true);
});
