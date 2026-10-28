/**
 * Config-driven OCR validation — tune rules in config/ocrValidation.config.js only.
 */

const { OCR_VALIDATION_CONFIG } = require('../config/ocrValidation.config');

function countSoftFlags(summary, flagNames) {
  if (!summary) return 0;
  return flagNames.filter((f) => summary[f] === true).length;
}

function evaluateHardReject(summary, hardRejectMap) {
  for (const [key, mustBe] of Object.entries(hardRejectMap || {})) {
    if (mustBe === true && summary?.[key] === true) {
      return { reject: true, reason: `fraud_${key}`, field: key };
    }
  }
  return { reject: false };
}

function hasAddressEvidence(address) {
  if (typeof address === 'string') return Boolean(address.trim());
  if (!address || typeof address !== 'object') return false;
  return Object.values(address).some((value) => hasAddressEvidence(value));
}

/**
 * @param {object} mapped - smartOcrMapper output
 * @returns {{ accepted: boolean, warnings: string[], rejectReason?: string, code?: string }}
 */
function validateOcrMappedResult(mapped) {
  const warnings = [];
  const { fraud, quality, qr, provider } = OCR_VALIDATION_CONFIG;

  if (!mapped) {
    return { accepted: false, rejectReason: 'Empty OCR result', code: 'OCR_EMPTY' };
  }

  if (
    !mapped.documentType &&
    !mapped.verificationStatus &&
    !mapped.maskedAadhaar &&
    !mapped.name &&
    !mapped.address
  ) {
    return {
      accepted: false,
      rejectReason: 'We could not read Aadhaar details from this image. Keep the full card visible and try again.',
      code: 'OCR_EMPTY',
    };
  }

  if (!['front', 'back'].includes(mapped.side)) {
    return {
      accepted: false,
      rejectReason: 'Aadhaar image side could not be determined',
      code: 'AADHAAR_SIDE_UNKNOWN',
    };
  }

  const documentType = String(mapped.documentType || '')
    .toUpperCase()
    .replace(/[^A-Z0-9]/g, '');
  const baseDocumentType = mapped.side === 'front' ? 'AADHAARFRONT' : 'AADHAARBACK';
  const alternateBaseDocumentType = mapped.side === 'front' ? 'AADHARFRONT' : 'AADHARBACK';
  const genericAadhaarType = ['AADHAAR', 'AADHAR'].includes(documentType);
  const matchingSideType = [baseDocumentType, alternateBaseDocumentType].includes(documentType);
  if (!genericAadhaarType && !matchingSideType) {
    return {
      accepted: false,
      rejectReason: documentType.startsWith('AADHAAR') || documentType.startsWith('AADHAR')
        ? 'The Aadhaar image is for the wrong side'
        : 'Image was not identified as an Aadhaar document',
      code: documentType.startsWith('AADHAAR') || documentType.startsWith('AADHAR')
        ? 'AADHAAR_SIDE_MISMATCH'
        : 'DOCUMENT_TYPE_MISMATCH',
    };
  }

  const status = String(mapped.verificationStatus || '').toUpperCase();
  if (
    !provider.acceptedVerificationStatuses.includes(status) ||
    provider.rejectedVerificationStatuses.includes(status)
  ) {
    return {
      accepted: false,
      rejectReason: 'Aadhaar document could not be verified',
      code: 'PROVIDER_STATUS_UNCONFIRMED',
    };
  }

  const lastFour = mapped.maskedAadhaar?.replace(/\D/g, '').slice(-4);
  if (!lastFour || lastFour.length !== 4) {
    return {
      accepted: false,
      rejectReason: 'Aadhaar number could not be read from this image',
      code: 'AADHAAR_NUMBER_MISSING',
    };
  }

  if (mapped.side === 'front') {
    if (!String(mapped.name || '').trim()) {
      return {
        accepted: false,
        rejectReason: 'Aadhaar front image could not be read. Upload the front side.',
        code: 'AADHAAR_FRONT_DETAILS_MISSING',
      };
    }
    if (
      quality.requireFrontFacePresent &&
      mapped.qualitySignalsReported?.face_present &&
      !mapped.qualitySummary?.face_present
    ) {
      return {
        accepted: false,
        rejectReason: 'A clear face was not detected on the Aadhaar front image',
        code: 'AADHAAR_FRONT_FACE_MISSING',
      };
    }
    if (
      quality.requireFrontFaceClear &&
      mapped.qualitySignalsReported?.face_clear &&
      !mapped.qualitySummary?.face_clear
    ) {
      return {
        accepted: false,
        rejectReason: 'The face on the Aadhaar front image is not clear',
        code: 'AADHAAR_FRONT_FACE_UNCLEAR',
      };
    }
  }

  if (mapped.side === 'back' && !hasAddressEvidence(mapped.address)) {
    return {
      accepted: false,
      rejectReason: 'Aadhaar back image could not be read. Upload the back side.',
      code: 'AADHAAR_BACK_DETAILS_MISSING',
    };
  }

  if (
    mapped.side === 'back' &&
    quality.requireBackFaceAbsent &&
    mapped.qualitySignalsReported?.face_present &&
    mapped.qualitySummary?.face_present
  ) {
    return {
      accepted: false,
      rejectReason: 'The uploaded image does not look like the Aadhaar back side',
      code: 'AADHAAR_BACK_SIDE_MISMATCH',
    };
  }

  const fraudHard = evaluateHardReject(mapped.fraudSummary, fraud.hardReject);
  if (fraudHard.reject) {
    return {
      accepted: false,
      rejectReason: 'Document failed security checks',
      code: 'FRAUD_HARD_REJECT',
      warnings,
    };
  }

  const qualityHard = evaluateHardReject(mapped.qualitySummary, quality.hardReject);
  if (qualityHard.reject) {
    return {
      accepted: false,
      rejectReason: 'Image quality too low',
      code: 'QUALITY_HARD_REJECT',
      warnings,
    };
  }

  const fraudSoftCount = countSoftFlags(mapped.fraudSummary, fraud.softFlags);
  if (fraudSoftCount >= fraud.maxSoftFlagsBeforeReject) {
    return {
      accepted: false,
      rejectReason: 'Document failed security checks',
      code: 'FRAUD_SOFT_LIMIT',
    };
  }
  if (fraudSoftCount > 0) {
    warnings.push('fraud_soft_flags');
  }

  const qualitySoftCount = countSoftFlags(mapped.qualitySummary, quality.softFlags);
  if (qualitySoftCount >= quality.maxSoftFlagsBeforeReject) {
    return {
      accepted: false,
      rejectReason: 'Image quality too low',
      code: 'QUALITY_SOFT_LIMIT',
    };
  }
  if (qualitySoftCount > 0) {
    warnings.push('quality_soft_flags');
  }

  if (qr.requireSecureStatus) {
    const qs = String(mapped.qrValidationStatus || '').toUpperCase();
    if (!qr.acceptedStatuses.includes(qs)) {
      return {
        accepted: false,
        rejectReason: 'QR validation failed',
        code: 'QR_NOT_SECURE',
      };
    }
  }

  return { accepted: true, warnings };
}

/**
 * Cross-check front vs back last-four consistency.
 */
function validateFrontBackConsistency(frontMapped, backMapped) {
  const { consistency } = OCR_VALIDATION_CONFIG;
  if (!consistency.requireMatchingLastFour) {
    return { accepted: true, warnings: [] };
  }

  const f = frontMapped?.maskedAadhaar?.slice(-4);
  const b = backMapped?.maskedAadhaar?.slice(-4);
  if (!f || !b || f.length !== 4 || b.length !== 4) {
    return {
      accepted: false,
      rejectReason: 'Aadhaar number could not be read from both sides',
      code: 'AADHAAR_NUMBER_MISSING',
    };
  }
  if (f && b && f !== b) {
    return {
      accepted: false,
      rejectReason: 'Front and back documents do not match',
      code: 'SIDE_MISMATCH',
    };
  }
  if (consistency.requireMatchingName) {
    const frontName = String(frontMapped?.name || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
    const backName = String(backMapped?.name || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
    if (frontName && backName && frontName !== backName) {
      return {
        accepted: false,
        rejectReason: 'Front and back documents do not match',
        code: 'SIDE_MISMATCH',
      };
    }
  }
  return { accepted: true, warnings: [] };
}

module.exports = {
  validateOcrMappedResult,
  validateFrontBackConsistency,
  OCR_VALIDATION_CONFIG,
};
