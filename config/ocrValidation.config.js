/**
 * Centralized OCR validation thresholds.
 * Tune fraud/quality rules here without touching service logic.
 */

const OCR_VALIDATION_CONFIG = {
  /** Reject clear forgery signals; other provider warnings are retained for review. */
  fraud: {
    hardReject: {
      is_forged: true,
    },
    softFlags: [
      'is_screenshot',
      'is_photo_of_screen',
      'is_photo_imposed',
      'is_overwritten',
    ],
    maxSoftFlagsBeforeReject: 99,
  },

  /** Treat quality flags as warnings because Cashfree may flag usable photos. */
  quality: {
    hardReject: {},
    softFlags: ['blur', 'glare', 'partially_present', 'obscured'],
    requireFrontFacePresent: true,
    requireFrontFaceClear: true,
    requireBackFaceAbsent: true,
    maxSoftFlagsBeforeReject: 99,
  },

  /** QR status is used when available but is not returned for every OCR result. */
  qr: {
    requireSecureStatus: false,
    acceptedStatuses: ['SECURE', 'VALID', 'SUCCESS'],
  },

  /** Cross-side consistency (front vs back). */
  consistency: {
    requireMatchingLastFour: true,
    requireMatchingName: false,
  },

  /** Minimum OCR provider verification_status values accepted */
  provider: {
    acceptedVerificationStatuses: ['VALID', 'SUCCESS', 'VERIFIED'],
    rejectedVerificationStatuses: ['INVALID', 'FAILED', 'REJECTED'],
  },
};

module.exports = { OCR_VALIDATION_CONFIG };
