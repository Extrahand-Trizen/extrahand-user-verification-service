const express = require('express');
const router = express.Router();
const crypto = require('crypto');
const Verification = require('../models/Verification');
const KycSession = require('../models/KycSession');
const { getVerificationProvider } = require('../services/providerFactory');
const digilockerService = require('../services/digilockerService');
const smartOcrService = require('../services/smartOcrService');
const { finalizeDigilockerSession } = require('../services/digilockerCompletionService');
const { assertNoActiveOcrSession } = require('../services/sessionExclusionService');
const { serviceAuthMiddleware } = require('../middleware/auth');
const userService = require('../services/userService');
const { isValidAadhaarFormat, cleanAadhaarNumber, maskAadhaar, isValidGstinFormat, cleanGstinNumber, maskGSTIN } = require('../utils/validation');
const { validateOcrMappedResult, validateFrontBackConsistency } = require('../services/ocrValidationService');
const { successResponse, errorResponse, getClientIp } = require('../utils/helpers');
const logger = require('../config/logger');
const axios = require('axios');
const {
  getHttpStatus,
  getProviderCode,
  getProviderStatus,
  getRequestDurationMs,
  getVerificationReferenceId,
} = require('../utils/verificationLogMetadata');

// =====================================================
// FEATURE FLAGS
// =====================================================
function formatAddressObject(addr) {
  if (!addr) return undefined;
  if (typeof addr === 'string') {
    return { line1: addr };
  }
  if (typeof addr === 'object') {
    return {
      line1: addr.line1 || addr.house || addr.street || addr.address || (typeof addr === 'string' ? addr : ''),
      line2: addr.line2 || addr.locality || addr.district || '',
      city: addr.city || addr.district || '',
      state: addr.state || '',
      pincode: addr.pincode || addr.pinCode || addr.pin || '',
    };
  }
  return undefined;
}

const FEATURES = {
  AADHAAR: process.env.FEATURE_AADHAAR !== 'false', // ✅ ENABLED by default
  AADHAAR_OCR: process.env.FEATURE_AADHAAR_OCR === 'true',
  PAN: process.env.FEATURE_PAN === 'true',          // 🔒 DISABLED (ready to enable)
  GSTIN: process.env.FEATURE_GSTIN !== 'false',     // ✅ ENABLED by default
  BANK: process.env.FEATURE_BANK === 'true',        // 🔒 DISABLED (ready to enable)
  DRIVING_LICENSE: process.env.FEATURE_DRIVING_LICENSE !== 'false',
  FACE: process.env.FEATURE_FACE === 'true',        // 🔒 DISABLED (ready to enable)
  LIVENESS: process.env.FEATURE_LIVENESS === 'true', // 🔒 DISABLED (ready to enable)
};

logger.info('🎌 Feature flags initialized', FEATURES);

// =====================================================
// FEATURE AVAILABILITY ENDPOINT
// =====================================================

/**
 * GET /api/v1/verification/features
 * Return which features are currently enabled
 */
router.get('/features', (req, res) => {
  res.json({
    success: true,
    features: FEATURES,
    message: 'Available verification features',
    timestamp: new Date().toISOString()
  });
});

// =====================================================
// AADHAAR VERIFICATION (DigiLocker)
// =====================================================

/**
 * POST /api/v1/verification/aadhaar/digilocker/initiate
 * Step 1+2: Verify Account + Create URL
 * Returns DigiLocker URL for user to complete verification
 */
router.post('/aadhaar/digilocker/initiate', serviceAuthMiddleware, async (req, res) => {
  try {
    if (!FEATURES.AADHAAR) {
      return res.status(503).json(errorResponse(
        'Aadhaar verification is temporarily disabled',
        'This feature is currently unavailable',
        'FEATURE_DISABLED'
      ));
    }

    const userId = req.headers['x-user-id'] || req.body.userId;
    const { mobileNumber, aadhaarNumber, consentGiven, redirectUrl: clientRedirectUrl, redirect_url: clientRedirectUrlAlt } = req.body;

    if (!userId) {
      return res.status(400).json(errorResponse('Missing required field: userId', 'User ID is required'));
    }

    if (!mobileNumber && !aadhaarNumber) {
      return res.status(400).json(errorResponse(
        'Either mobileNumber or aadhaarNumber is required',
        'Please provide mobile number or Aadhaar number'
      ));
    }

    if (!consentGiven) {
      return res.status(400).json(errorResponse(
        'User consent required',
        'User consent is required for Aadhaar verification'
      ));
    }

    // Validate Aadhaar format if provided
    if (aadhaarNumber) {
      const cleaned = cleanAadhaarNumber(aadhaarNumber);
      if (!isValidAadhaarFormat(cleaned)) {
        return res.status(400).json(errorResponse(
          'Invalid Aadhaar number format',
          'Aadhaar number must be exactly 12 digits'
        ));
      }
    }

    // Prefer client-provided redirect (e.g. mobile app deep link); fallback to env (web callback)
    const rawRedirect =
      (typeof clientRedirectUrl === 'string' && clientRedirectUrl.trim()) ||
      (typeof clientRedirectUrlAlt === 'string' && clientRedirectUrlAlt.trim()) ||
      process.env.DIGILOCKER_REDIRECT_URL;
    const redirectUrl = rawRedirect ? String(rawRedirect).trim() : '';
    if (!redirectUrl) {
      return res.status(500).json(errorResponse(
        'DIGILOCKER_REDIRECT_URL not configured',
        'DigiLocker redirect URL is not configured. Please contact support.'
      ));
    }

    // Check if already verified
    try {
      const userProfile = await userService.getUserProfile(userId);
      const profile = userProfile.data?.profile || userProfile.data;
      if (userProfile.success && profile?.isAadhaarVerified === true) {
        return res.status(200).json(successResponse({
          alreadyVerified: true,
          status: 'verified',
          maskedAadhaar: profile.maskedAadhaar,
          verifiedAt: profile.aadhaarVerifiedAt
        }, 'Aadhaar is already verified'));
      }
    } catch (e) {
      logger.warn('Could not check User Service', { userId, error: e.message });
    }

    const aadhaarVerification = await Verification.findByUserIdAndType(userId, 'aadhaar');
    if (aadhaarVerification?.status === 'verified') {
      return res.status(200).json(successResponse({
        alreadyVerified: true,
        status: 'verified',
        maskedAadhaar: aadhaarVerification.maskedAadhaar,
        verifiedAt: aadhaarVerification.verifiedAt
      }, 'Aadhaar is already verified'));
    }

    await assertNoActiveOcrSession(userId);

    const verificationId = `eh_${crypto.randomUUID().replace(/-/g, '')}`;
    const now = new Date();
    const urlExpiresAt = new Date(now.getTime() + 10 * 60 * 1000);

    // Step 1: Verify Account
    const verifyResult = await digilockerService.verifyAccount(verificationId, {
      mobileNumber: mobileNumber || undefined,
      aadhaarNumber: aadhaarNumber ? cleanAadhaarNumber(aadhaarNumber) : undefined
    });

    const userFlow = verifyResult.status === 'ACCOUNT_EXISTS' ? 'signin' : 'signup';

    // Step 2: Create URL
    const createResult = await digilockerService.createUrl(
      verificationId,
      ['AADHAAR'],
      redirectUrl,
      userFlow
    );

    // Save KycSession
    await KycSession.create({
      verification_id: verificationId,
      userId,
      sessionType: 'digilocker',
      status: 'in_progress',
      digilockerStatus: verifyResult.status,
      referenceId: verifyResult.reference_id || createResult.reference_id,
      digilockerId: verifyResult.digilocker_id,
      userFlow,
      digilockerUrl: createResult.url,
      documentRequested: ['AADHAAR'],
      redirectUrl,
      urlExpiresAt,
      documentConsent: null,
      documentConsentValidity: null,
      userDetails: {}
    });

    logger.info('✅ DigiLocker session initiated', { userId, verificationId });

    res.json(successResponse({
      verification_id: verificationId,
      url: createResult.url,
      status: 'PENDING',
      urlExpiresAt,
      message: 'Redirect user to the URL to complete verification'
    }, 'DigiLocker URL created'));
  } catch (error) {
    logger.error('❌ DigiLocker initiate error', {
      error: error.message,
      stack: error.stack,
      userId: req.headers['x-user-id'] || req.body?.userId
    });

    if (error.statusCode === 409) {
      return res.status(409).json(errorResponse(
        error.message,
        'Complete or cancel your in-progress Aadhaar OCR verification first',
        error.code
      ));
    }

    const status = error.response?.status || 500;
    const message = error.response?.data?.message || error.message || 'Failed to initiate DigiLocker verification';

    res.status(status >= 400 ? status : 500).json(errorResponse(
      message,
      'An error occurred while initiating verification'
    ));
  }
});

/**
 * POST /api/v1/verification/aadhaar/verify
 * Direct Aadhaar document verification with Cashfree (Front & Back images + Aadhaar number)
 */
router.post('/aadhaar/verify', serviceAuthMiddleware, async (req, res) => {
  try {
    if (!FEATURES.AADHAAR) {
      return res.status(503).json(errorResponse(
        'Aadhaar verification is temporarily disabled',
        'This feature is currently unavailable',
        'FEATURE_DISABLED'
      ));
    }

    const userId = req.headers['x-user-id'] || req.body.userId;
    const {
      aadhaarNumber,
      aadhaarFrontImage,
      aadhaarBackImage,
      frontImage,
      backImage,
      aadhaarFrontCrop,
      aadhaarBackCrop,
      frontCrop,
      backCrop,
    } = req.body;
    const targetFront = (aadhaarFrontImage || frontImage || '').trim();
    const targetBack = (aadhaarBackImage || backImage || '').trim();
    const targetFrontCrop = aadhaarFrontCrop || frontCrop;
    const targetBackCrop = aadhaarBackCrop || backCrop;

    if (!userId) {
      return res.status(400).json(errorResponse('Missing required field: userId', 'User ID is required'));
    }

    const cleanNum = aadhaarNumber ? cleanAadhaarNumber(aadhaarNumber) : '';
    if (cleanNum && !isValidAadhaarFormat(cleanNum)) {
      return res.status(400).json(errorResponse('Invalid Aadhaar format', 'Aadhaar number must be 12 digits starting with 2-9'));
    }

    if (!targetFront || !targetBack) {
      return res.status(400).json(errorResponse('Missing required image files', 'Both front and back Aadhaar card images are required'));
    }

    let maskedAadhaar = cleanNum ? maskAadhaar(cleanNum) : null;

    logger.info('🔀 [VERIFICATION SERVICE] Direct Aadhaar document verification initiated', {
      userId,
      maskedAadhaar: maskedAadhaar || 'From Card Image',
      hasFront: !!targetFront,
      hasBack: !!targetBack,
      hasFrontCrop: !!targetFrontCrop,
      hasBackCrop: !!targetBackCrop,
    });

    let result;
    try {
      const provider = getVerificationProvider(process.env);
      if (provider && typeof provider.verifyAadhaarDocument === 'function') {
        result = await provider.verifyAadhaarDocument({
          userId,
          aadhaarNumber: cleanNum,
          frontImage: targetFront,
          backImage: targetBack,
        });
      } else if (smartOcrService && typeof smartOcrService.submitAadhaarOcr === 'function') {
        const parseImageBuffer = (imgStr) => {
          if (Buffer.isBuffer(imgStr)) return imgStr;
          if (typeof imgStr === 'string' && imgStr.startsWith('data:image/')) {
            const base64Data = imgStr.split(',')[1];
            return Buffer.from(base64Data, 'base64');
          }
          if (typeof imgStr === 'string') {
            return Buffer.from(imgStr, 'base64');
          }
          return Buffer.from(imgStr);
        };

        const cropImageWithJimp = async (imgBuf, cropBox) => {
          if (!cropBox || typeof cropBox !== 'object') {
            return imgBuf;
          }
          const xNorm = cropBox.xNorm ?? cropBox.x ?? 0;
          const yNorm = cropBox.yNorm ?? cropBox.y ?? 0;
          const widthNorm = cropBox.widthNorm ?? cropBox.width ?? 1;
          const heightNorm = cropBox.heightNorm ?? cropBox.height ?? 1;

          if (widthNorm >= 0.99 && heightNorm >= 0.99 && xNorm <= 0.01 && yNorm <= 0.01) {
            return imgBuf;
          }

          try {
            const { Jimp } = require('jimp');
            const image = await Jimp.read(imgBuf);
            const origW = image.bitmap.width;
            const origH = image.bitmap.height;

            const cropX = Math.max(0, Math.floor(xNorm * origW));
            const cropY = Math.max(0, Math.floor(yNorm * origH));
            const cropW = Math.min(origW - cropX, Math.ceil(widthNorm * origW));
            const cropH = Math.min(origH - cropY, Math.ceil(heightNorm * origH));

            if (cropW > 10 && cropH > 10 && (cropW < origW || cropH < origH || cropX > 0 || cropY > 0)) {
              image.crop({ x: cropX, y: cropY, w: cropW, h: cropH });
              const croppedBuffer = await image.getBuffer('image/jpeg');
              logger.info('✂️ [VERIFICATION SERVICE] Image successfully cropped server-side', {
                original: `${origW}x${origH}`,
                cropped: `${cropW}x${cropH}`,
                cropBox: { xNorm, yNorm, widthNorm, heightNorm },
              });
              return croppedBuffer;
            }
          } catch (err) {
            logger.warn('⚠️ Server-side image crop warning (using raw buffer fallback)', { error: err.message });
          }
          return imgBuf;
        };

        const rawFrontBuf = parseImageBuffer(targetFront);
        const rawBackBuf = parseImageBuffer(targetBack);
        const [frontBuf, backBuf] = await Promise.all([
          cropImageWithJimp(rawFrontBuf, targetFrontCrop),
          cropImageWithJimp(rawBackBuf, targetBackCrop),
        ]);

        const cfVerificationId = `eh_aadhaar_${crypto.randomUUID().replace(/-/g, '')}`;

        const [frontOcr, backOcr] = await Promise.all([
          smartOcrService.submitAadhaarOcr({
            verificationId: `${cfVerificationId}_f`,
            fileBuffer: frontBuf,
            mimeType: 'image/jpeg',
            side: 'front',
          }),
          smartOcrService.submitAadhaarOcr({
            verificationId: `${cfVerificationId}_b`,
            fileBuffer: backBuf,
            mimeType: 'image/jpeg',
            side: 'back',
          }),
        ]);

        // 1. Validate front OCR mapping and document verification status
        const frontValidation = validateOcrMappedResult(frontOcr.mapped);
        if (!frontValidation.accepted) {
          logger.warn('Aadhaar front OCR validation rejected', {
            userId,
            reason: frontValidation.rejectReason,
            code: frontValidation.code,
            verificationStatus: frontOcr.mapped?.verificationStatus,
            fraudSummary: frontOcr.mapped?.fraudSummary,
          });
          return res.status(400).json(errorResponse(
            frontValidation.rejectReason || 'Front Aadhaar card image could not be verified',
            'Invalid Aadhaar front image. Please upload a clear photo of the front side of your Aadhaar card.',
            frontValidation.code || 'AADHAAR_FRONT_INVALID'
          ));
        }

        // 2. Validate back OCR mapping and document verification status
        const backValidation = validateOcrMappedResult(backOcr.mapped);
        if (!backValidation.accepted) {
          logger.warn('Aadhaar back OCR validation rejected', {
            userId,
            reason: backValidation.rejectReason,
            code: backValidation.code,
            verificationStatus: backOcr.mapped?.verificationStatus,
            fraudSummary: backOcr.mapped?.fraudSummary,
          });
          return res.status(400).json(errorResponse(
            backValidation.rejectReason || 'Back Aadhaar card image could not be verified',
            'Invalid Aadhaar back image. Please upload a clear photo of the back side of your Aadhaar card.',
            backValidation.code || 'AADHAAR_BACK_INVALID'
          ));
        }

        // 3. Validate consistency between front and back documents
        const consistency = validateFrontBackConsistency(frontOcr.mapped, backOcr.mapped);
        if (!consistency.accepted) {
          logger.warn('Aadhaar front and back mismatch', {
            userId,
            reason: consistency.rejectReason,
            code: consistency.code,
          });
          return res.status(400).json(errorResponse(
            consistency.rejectReason || 'Front and back documents do not match',
            'The front and back images appear to belong to different documents. Please upload front and back of the same Aadhaar card.',
            consistency.code || 'AADHAAR_SIDES_MISMATCH'
          ));
        }

        const frontName = frontOcr.mapped?.name;
        const frontAadhaar = frontOcr.mapped?.maskedAadhaar;
        const frontDob = frontOcr.mapped?.dob;
        const backAddr = backOcr.mapped?.address;

        // 4. Ensure essential Aadhaar fields were actually extracted from the images
        if (!frontName && !frontAadhaar && !frontDob) {
          logger.warn('Aadhaar OCR could not extract vital front details', { userId });
          return res.status(400).json(errorResponse(
            'Unable to extract Aadhaar details from front image',
            'The uploaded front image does not appear to be a readable Aadhaar card. Please upload clear photos.',
            'AADHAAR_EXTRACTION_FAILED'
          ));
        }

        if (!backAddr && !backOcr.mapped?.maskedAadhaar) {
          logger.warn('Aadhaar OCR could not extract back details or address', { userId });
          return res.status(400).json(errorResponse(
            'Unable to extract address from back image',
            'The uploaded back image does not appear to contain a readable Aadhaar address. Please upload clear photos.',
            'AADHAAR_BACK_EXTRACTION_FAILED'
          ));
        }

        // 5. If Aadhaar number was provided, verify it matches the extracted card
        if (cleanNum && frontAadhaar) {
          const ocrLastFour = frontAadhaar.replace(/\D/g, '').slice(-4);
          if (ocrLastFour && cleanNum.slice(-4) !== ocrLastFour) {
            return res.status(400).json(errorResponse(
              'Aadhaar number does not match uploaded card',
              'The entered Aadhaar number does not match the digits on the uploaded Aadhaar card.',
              'AADHAAR_NUMBER_MISMATCH'
            ));
          }
        }

        result = {
          success: true,
          status: 'verified',
          maskedAadhaar: frontAadhaar || backOcr.mapped?.maskedAadhaar || maskedAadhaar,
          frontData: frontOcr.mapped,
          backData: backOcr.mapped,
        };
      }
    } catch (cfErr) {
      logger.warn('⚠️ Cashfree Aadhaar verification error', {
        httpStatus: getHttpStatus(cfErr.statusCode || cfErr.response?.status),
        providerCode: getProviderCode(cfErr.code || cfErr.response?.data?.code),
      });
      const statusCode = cfErr.statusCode || (cfErr.code === 'ECONNABORTED' || cfErr.code === 'ETIMEDOUT' ? 504 : 400);
      return res.status(statusCode >= 400 ? statusCode : 500).json(errorResponse(
        cfErr.message || 'Aadhaar verification failed with Cashfree provider',
        statusCode >= 500
          ? 'Verification service timed out or encountered an upstream error. Please try again.'
          : 'Invalid Aadhaar card or document could not be verified by Cashfree',
        cfErr.code || 'CASHFREE_VERIFICATION_FAILED'
      ));
    }

    const now = new Date();
    let verification = await Verification.findByUserIdAndType(userId, 'aadhaar');
    if (!verification) {
      verification = new Verification({
        userId,
        type: 'aadhaar',
        provider: 'cashfree',
        verificationMethod: 'aadhaar_ocr',
        verificationSource: 'self_service_api',
        consent: {
          given: true,
          givenAt: now,
          consentVersion: 'v1.0',
          consentText: 'User consented to Aadhaar verification via OCR & OTP',
        },
        initiatedAt: now,
      });
    }

    if (!maskedAadhaar) {
      maskedAadhaar = result.frontData?.maskedAadhaar || result.backData?.maskedAadhaar || null;
    }

    verification.maskedAadhaar = maskedAadhaar;
    verification.ocrMetadata = {
      ...verification.ocrMetadata,
      ocrStatus: 'VERIFIED',
      frontData: result.frontData,
      backData: result.backData,
      internalCompletedAt: now,
    };
    const targetAddr = result.backData?.address || result.frontData?.address;
    const extractedName = result.frontData?.name || result.backData?.name;
    const extractedDob = result.frontData?.dob || result.backData?.dob;
    const extractedGender = result.frontData?.gender || result.backData?.gender;

    verification.verifiedData = {
      name: extractedName,
      dob: extractedDob,
      gender: extractedGender,
      address: formatAddressObject(targetAddr),
    };

    // Smart OCR verification complete - image-only verification marks as verified
    verification.status = 'verified';
    verification.verifiedAt = now;
    await verification.save();

    return res.json(successResponse({
      ...result,
      status: 'verified',
      overallStatus: 'verified',
      ocrStatus: 'VERIFIED',
      maskedAadhaar,
      name: extractedName,
      dob: extractedDob,
      gender: extractedGender,
      address: formatAddressObject(targetAddr),
      frontData: result.frontData,
      backData: result.backData,
    }, 'Aadhaar document Smart OCR verified successfully'));
  } catch (error) {
    logger.error('❌ Error in /aadhaar/verify', {
      httpStatus: getHttpStatus(error.statusCode || error.response?.status),
      providerCode: getProviderCode(error.code || error.response?.data?.code),
    });
    return res.status(500).json(errorResponse(error.message, 'Aadhaar verification failed'));
  }
});

/**
 * POST /api/v1/verification/aadhaar/otp/generate
 * Initiate Cashfree Aadhaar OTP generation
 */
router.post('/aadhaar/otp/generate', serviceAuthMiddleware, async (req, res) => {
  try {
    if (!FEATURES.AADHAAR) {
      return res.status(503).json(errorResponse(
        'Aadhaar verification is temporarily disabled',
        'This feature is currently unavailable',
        'FEATURE_DISABLED'
      ));
    }

    const userId = req.headers['x-user-id'] || req.body.userId;
    const { aadhaarNumber } = req.body;

    if (!userId) {
      return res.status(400).json(errorResponse('Missing required field: userId', 'User ID is required'));
    }
    if (!aadhaarNumber) {
      return res.status(400).json(errorResponse('Missing required field: aadhaarNumber', 'Aadhaar number is required'));
    }

    const cleanNum = cleanAadhaarNumber(aadhaarNumber);
    if (!isValidAadhaarFormat(cleanNum)) {
      return res.status(400).json(errorResponse('Invalid Aadhaar format', 'Aadhaar number must be 12 digits starting with 2-9'));
    }

    const provider = getVerificationProvider(process.env);
    if (!provider || typeof provider.generateAadhaarOTP !== 'function') {
      return res.status(500).json(errorResponse('Aadhaar OTP provider not configured', 'OTP service unavailable'));
    }

    logger.info('🔄 Generating Aadhaar OTP via Cashfree', { userId, maskedAadhaar: maskAadhaar(cleanNum) });
    const otpResult = await provider.generateAadhaarOTP(cleanNum);

    if (!otpResult.success || !otpResult.refId) {
      return res.status(400).json(errorResponse(otpResult.message || 'Failed to generate Aadhaar OTP', 'OTP generation failed'));
    }

    const now = new Date();
    let verification = await Verification.findByUserIdAndType(userId, 'aadhaar');
    if (!verification) {
      verification = new Verification({
        userId,
        type: 'aadhaar',
        provider: 'cashfree',
        verificationMethod: 'aadhaar_otp',
        verificationSource: 'self_service_api',
        consent: {
          given: true,
          givenAt: now,
          consentVersion: 'v1.0',
          consentText: 'User consented to Aadhaar OTP verification',
        },
        initiatedAt: now,
      });
    }

    verification.refId = String(otpResult.refId);
    verification.maskedAadhaar = maskAadhaar(cleanNum);
    verification.otpSent = true;
    verification.otpSentAt = now;
    verification.otpExpiresAt = new Date(now.getTime() + 10 * 60 * 1000);
    verification.status = 'otp_sent';
    await verification.save();

    return res.json(successResponse({
      refId: String(otpResult.refId),
      maskedAadhaar: maskAadhaar(cleanNum),
      message: otpResult.message || 'OTP sent successfully to registered mobile',
    }, 'Aadhaar OTP generated successfully'));
  } catch (error) {
    logger.error('❌ Error in /aadhaar/otp/generate', {
      httpStatus: getHttpStatus(error.statusCode || error.response?.status),
      providerCode: getProviderCode(error.code || error.response?.data?.code),
    });
    return res.status(error.statusCode || 500).json(errorResponse(error.message, 'Failed to generate Aadhaar OTP'));
  }
});

/**
 * POST /api/v1/verification/aadhaar/otp/verify
 * Verify Cashfree Aadhaar OTP
 */
router.post('/aadhaar/otp/verify', serviceAuthMiddleware, async (req, res) => {
  try {
    if (!FEATURES.AADHAAR) {
      return res.status(503).json(errorResponse(
        'Aadhaar verification is temporarily disabled',
        'This feature is currently unavailable',
        'FEATURE_DISABLED'
      ));
    }

    const userId = req.headers['x-user-id'] || req.body.userId;
    const { refId, otp, aadhaarNumber } = req.body;

    if (!userId || !refId || !otp) {
      return res.status(400).json(errorResponse('Missing required fields', 'userId, refId, and otp are required'));
    }

    const provider = getVerificationProvider(process.env);
    if (!provider || typeof provider.verifyAadhaarOTP !== 'function') {
      return res.status(500).json(errorResponse('Aadhaar OTP provider not configured', 'OTP service unavailable'));
    }

    logger.info('🔄 Verifying Aadhaar OTP via Cashfree', { userId, refId, otpLength: otp.length });
    const verifyResult = await provider.verifyAadhaarOTP(refId, otp);

    if (!verifyResult.success || verifyResult.status !== 'verified') {
      return res.status(400).json(errorResponse(verifyResult.message || 'Invalid OTP', 'Aadhaar OTP verification failed'));
    }

    const now = new Date();
    let verification = await Verification.findByUserIdAndType(userId, 'aadhaar');
    if (!verification) {
      verification = new Verification({
        userId,
        type: 'aadhaar',
        provider: 'cashfree',
        verificationMethod: 'aadhaar_otp',
        verificationSource: 'self_service_api',
        consent: {
          given: true,
          givenAt: now,
          consentVersion: 'v1.0',
          consentText: 'User consented to Aadhaar verification',
        },
        initiatedAt: now,
      });
    }

    verification.otpVerified = true;
    verification.otpVerifiedAt = now;
    if (verifyResult.maskedAadhaar) {
      verification.maskedAadhaar = verifyResult.maskedAadhaar;
    } else if (aadhaarNumber) {
      verification.maskedAadhaar = maskAadhaar(cleanAadhaarNumber(aadhaarNumber));
    }

    const vData = verifyResult.verifiedData || {};
    const rawAddr = vData.address || verification.verifiedData?.address;
    verification.verifiedData = {
      ...verification.verifiedData,
      name: vData.name || verification.verifiedData?.name,
      dob: vData.yearOfBirth ? String(vData.yearOfBirth) : (vData.dob || verification.verifiedData?.dob),
      gender: vData.gender || verification.verifiedData?.gender,
      address: formatAddressObject(rawAddr),
    };

    const isOcrVerified = verification.ocrMetadata?.ocrStatus === 'VERIFIED';
    if (isOcrVerified) {
      verification.status = 'verified';
      verification.verifiedAt = now;
    } else {
      verification.status = 'otp_verified'; // OTP verified, waiting for OCR
    }
    await verification.save();

    return res.json(successResponse({
      success: true,
      refId,
      otpVerified: true,
      ocrVerified: isOcrVerified,
      overallStatus: verification.status,
      maskedAadhaar: verification.maskedAadhaar,
      verifiedData: verification.verifiedData,
      message: 'Aadhaar OTP verified successfully',
    }, 'Aadhaar OTP verified'));
  } catch (error) {
    const errorMsg = error?.message || (typeof error === 'string' ? error : 'Aadhaar OTP verification failed');
    logger.error('❌ Error in /aadhaar/otp/verify', {
      httpStatus: getHttpStatus(error?.statusCode || error?.response?.status),
      providerCode: getProviderCode(error?.code || error?.response?.data?.code),
    });
    return res.status(error?.statusCode || 400).json(errorResponse(errorMsg, 'Aadhaar OTP verification failed'));
  }
});


/**
 * GET /api/v1/verification/aadhaar/digilocker/status
 * Step 4: Get verification status (for polling)
 * Query: verification_id
 */
router.get('/aadhaar/digilocker/status', serviceAuthMiddleware, async (req, res) => {
  try {
    const isTruthyFlag = (value) => {
      if (value === true || value === 1) return true;
      const token = String(value || '').trim().toUpperCase();
      return token === 'Y' || token === 'YES' || token === 'TRUE' || token === '1';
    };

    const verificationId = req.query.verification_id;
    const userId = req.headers['x-user-id'];

    if (!verificationId) {
      return res.status(400).json(errorResponse(
        'Missing verification_id',
        'verification_id query parameter is required'
      ));
    }

    const session = await KycSession.findByVerificationId(verificationId);
    if (!session) {
      return res.status(404).json(errorResponse(
        'Session not found',
        'No DigiLocker session found for this verification ID'
      ));
    }

    if (userId && session.userId !== userId) {
      return res.status(403).json(errorResponse(
        'Forbidden',
        'This session does not belong to you'
      ));
    }

    // Short-circuit: if session is already completed (by webhook or prior call),
    // return immediately without hitting Cashfree API.
    if (session.status === 'completed' || session.status === 'completing') {
      return res.json(successResponse({
        verification_id: verificationId,
        status: 'COMPLETED',
        document_consent: session.documentConsent,
        document_consent_validity: session.documentConsentValidity,
        user_details: session.userDetails || {},
        ready_for_complete: true,
        session_completed: true,
      }, 'Already completed'));
    }

    const statusResult = await digilockerService.getStatus(verificationId);

    // Only allow status progression — never regress from terminal/near-terminal states.
    const TERMINAL_STATUSES = ['completed', 'completing', 'failed', 'expired', 'consent_denied'];
    if (!TERMINAL_STATUSES.includes(session.status)) {
      session.status = statusResult.status === 'AUTHENTICATED' ? 'in_progress' : session.status;
    }
    session.documentConsent = statusResult.document_consent || session.documentConsent;
    session.documentConsentValidity = statusResult.document_consent_validity
      ? new Date(statusResult.document_consent_validity)
      : session.documentConsentValidity;
    session.userDetails = statusResult.user_details || session.userDetails || {};
    await session.save();

    const statusToken = String(statusResult.status || '').trim().toUpperCase();
    const userDetails = statusResult.user_details || {};
    const hasEaadhaarConsent =
      isTruthyFlag(userDetails.eaadhaar) ||
      isTruthyFlag(userDetails.eAadhaar) ||
      isTruthyFlag(userDetails.e_aadhaar) ||
      isTruthyFlag(userDetails.aadhaar_consent) ||
      isTruthyFlag(statusResult.document_consent);
    const hasAadhaarDetails =
      Boolean(userDetails.masked_aadhaar) ||
      Boolean(userDetails.maskedAadhaar) ||
      Boolean(userDetails.aadhaar_last4) ||
      Boolean(userDetails.name);
    const readyForComplete =
      statusToken === 'AUTHENTICATED' && (hasEaadhaarConsent || hasAadhaarDetails);

    res.json(successResponse({
      verification_id: verificationId,
      status: statusResult.status,
      document_consent: statusResult.document_consent,
      document_consent_validity: statusResult.document_consent_validity,
      user_details: statusResult.user_details,
      ready_for_complete: readyForComplete,
    }, 'Status retrieved'));
  } catch (error) {
    logger.error('❌ DigiLocker status error', {
      error: error.message,
      verificationId: req.query.verification_id
    });

    res.status(500).json(errorResponse(
      error.response?.data?.message || error.message || 'Failed to get status',
      'An error occurred while fetching status'
    ));
  }
});

/**
 * POST /api/v1/verification/aadhaar/digilocker/complete
 * Step 5: Get Document + update Verification + User Service
 */
router.post('/aadhaar/digilocker/complete', serviceAuthMiddleware, async (req, res) => {
  try {
    const userId = req.headers['x-user-id'] || req.body.userId;
    const { verification_id: verificationId } = req.body;

    if (!userId) {
      return res.status(400).json(errorResponse('Missing required field: userId', 'User ID is required'));
    }

    if (!verificationId) {
      return res.status(400).json(errorResponse(
        'Missing verification_id',
        'verification_id is required'
      ));
    }

    const session = await KycSession.findByVerificationId(verificationId);
    if (!session) {
      return res.status(404).json(errorResponse(
        'Session not found',
        'No DigiLocker session found'
      ));
    }

    if (session.userId !== userId) {
      return res.status(403).json(errorResponse('Forbidden', 'This session does not belong to you'));
    }

    const result = await finalizeDigilockerSession({
      verificationId,
      userId,
      completionSource: 'app_callback',
    });

    if (!result.success) {
      return res.status(400).json(errorResponse(
        result.error,
        result.error,
        result.code || 'COMPLETION_FAILED'
      ));
    }

    logger.info('DigiLocker verification completed via API', { userId, verificationId });

    res.json(successResponse({
      alreadyVerified: result.alreadyCompleted || false,
      status: 'verified',
      maskedAadhaar: result.maskedAadhaar,
      verifiedData: result.verifiedData,
      verifiedAt: result.verifiedAt,
    }, result.alreadyCompleted ? 'Already verified' : 'Aadhaar verification successful'));
  } catch (error) {
    logger.error('❌ DigiLocker complete error', {
      error: error.message,
      stack: error.stack,
      userId: req.headers['x-user-id'] || req.body?.userId
    });

    res.status(500).json(errorResponse(
      error.response?.data?.message || error.message || 'Failed to complete verification',
      'An error occurred while completing verification'
    ));
  }
});

// =====================================================
// STATUS & BADGE ROUTES
// =====================================================

/**
 * GET /api/v1/verification/status/:userId
 * Get verification status for a user
 */
router.get('/status/:userId', serviceAuthMiddleware, async (req, res) => {
  try {
    const { userId } = req.params;

    const verification = await Verification.findByUserId(userId);

    if (!verification) {
      return res.json(successResponse({
        status: 'not_initiated',
        isVerified: false
      }, 'Verification not initiated'));
    }

    res.json(successResponse({
      status: verification.status,
      isVerified: verification.isVerified(),
      type: verification.type,
      maskedAadhaar: verification.maskedAadhaar,
      provider: verification.provider,
      verifiedAt: verification.verifiedAt
    }));
  } catch (error) {
    logger.error('❌ Error fetching verification status', {
      error: error.message,
      userId: req.params.userId
    });

    res.status(500).json(errorResponse(
      error.message || 'Failed to fetch verification status',
      'An error occurred while fetching verification status'
    ));
  }
});

/**
 * GET /api/v1/verification/badge/:userId
 * Get verification badge data for display
 */
router.get('/badge/:userId', serviceAuthMiddleware, async (req, res) => {
  try {
    const { userId } = req.params;

    const verification = await Verification.findByUserId(userId);

    if (!verification || !verification.isVerified()) {
      return res.json(successResponse({
        isVerified: false,
        badge: null
      }));
    }

    res.json(successResponse({
      isVerified: true,
      badge: {
        type: verification.type,
        status: verification.status,
        verifiedAt: verification.verifiedAt,
        maskedAadhaar: verification.maskedAadhaar,
        provider: verification.provider
      }
    }));
  } catch (error) {
    logger.error('❌ Error fetching verification badge', {
      error: error.message,
      userId: req.params.userId
    });

    res.status(500).json(errorResponse(
      error.message || 'Failed to fetch verification badge',
      'An error occurred while fetching verification badge'
    ));
  }
});

// =====================================================
// FUTURE VERIFICATION ROUTES (READY - FEATURE FLAGGED)
// =====================================================

/**
 * POST /api/v1/verification/pan/verify
 * Verify PAN card - STUB (Ready to activate)
 * 
 * TO ACTIVATE:
 * 1. Set FEATURE_PAN=true in .env
 * 2. Ensure provider supports PAN (Cashfree does!)
 * 3. Uncomment implementation below
 * 4. Restart service
 */
router.post('/pan/verify', serviceAuthMiddleware, async (req, res) => {
  if (!FEATURES.PAN) {
    return res.status(503).json({
      success: false,
      message: 'PAN verification is not yet available. Contact admin to enable this feature.',
      code: 'FEATURE_NOT_ENABLED',
      timestamp: new Date().toISOString()
    });
  }

  // ✅ PAN VERIFICATION - ACTIVE
  try {
    const userId = req.headers['x-user-id'] || req.body.userId;
    const { panNumber, name, consent } = req.body;

    console.log('━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━');
    console.log('📥 [USER VERIFICATION SERVICE] Received PAN Verification Request');
    console.log(`📍 User ID: ${userId || 'N/A'}`);
    console.log(`📍 PAN Number: ${panNumber ? (panNumber.substring(0, 2) + 'XXX' + panNumber.slice(-4)) : 'N/A'}`);
    console.log('━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━');

    if (!userId) {
      return res.status(400).json(errorResponse('Missing required field: userId', 'User ID is required'));
    }

    if (!panNumber) {
      return res.status(400).json(errorResponse('Missing required field: panNumber', 'PAN number is required'));
    }

    if (!consent?.given) {
      return res.status(400).json(errorResponse('Consent required', 'User consent is required for PAN verification'));
    }

    // Validate PAN format
    if (!/^[A-Z]{5}[0-9]{4}[A-Z]{1}$/.test(panNumber)) {
      return res.status(400).json(errorResponse('Invalid PAN format', 'PAN must be in format: ABCDE1234F'));
    }

    const maskedPAN = panNumber.substring(0, 2) + 'XXX' + panNumber.slice(-4);

    // ✨ Check if this EXACT PAN is already verified for this user
    const existingVerification = await Verification.findOne({
      userId,
      type: 'pan',
      status: 'verified',
      'verifiedData.panNumber': panNumber,
      'verifiedData.name': { $exists: true, $nin: [null, ''] },
    });

    if (existingVerification && (existingVerification.maskedPAN === maskedPAN || existingVerification.verifiedData?.panNumber === panNumber)) {
      logger.info('✅ PAN already verified for user', { userId, verificationId: existingVerification._id });

      // ✅ Ensure User Service profile is also marked as PAN-verified (idempotent, non-blocking)
      try {
        const now = new Date().toISOString();
        const updateResult = await userService.updatePANVerificationStatus(userId, {
          isPANVerified: true,
          panVerifiedAt: now,
          maskedPAN: existingVerification.maskedPAN
        });

        if (updateResult.success) {
          logger.info('✅ [VERIFICATION → USER SERVICE] Synced existing PAN verification to User Service profile', {
            userId,
            verificationId: existingVerification._id
          });
        } else {
          logger.warn('⚠️ [VERIFICATION → USER SERVICE] Failed to sync existing PAN verification to User Service (non-blocking)', {
            userId,
            verificationId: existingVerification._id,
            error: updateResult.error,
            status: updateResult.status
          });
        }
      } catch (syncError) {
        logger.error('❌ [VERIFICATION → USER SERVICE] Error syncing existing PAN verification (non-blocking)', {
          userId,
          verificationId: existingVerification._id,
          error: syncError.message
        });
      }

      return res.json(successResponse({
        verificationId: existingVerification._id,
        maskedPAN: existingVerification.maskedPAN,
        verifiedData: {
          name: existingVerification.verifiedData?.name
        },
        status: 'verified',
        alreadyVerified: true
      }, 'PAN is already verified'));
    }

    // Get verification provider
    const provider = getVerificationProvider(process.env);
    
    // ✨ NEW: Check if provider supports PAN verification
    if (!provider || typeof provider.verifyPAN !== 'function') {
      logger.error('❌ Provider does not support PAN verification', {
        provider: provider?.constructor?.name || 'unknown',
        hasVerifyPAN: typeof provider?.verifyPAN === 'function'
      });
      return res.status(503).json(errorResponse(
        'PAN verification not supported by current provider',
        'PAN verification is not available with the current verification provider. Please contact support.',
        'PROVIDER_NOT_SUPPORTED'
      ));
    }
    
    // Call provider to verify PAN
    logger.info('🔄 Calling provider.verifyPAN', { 
      provider: provider.constructor?.name || 'unknown',
      panMasked: panNumber.substring(0, 2) + 'XXX' + panNumber.slice(-4)
    });
    
    let result;
    try {
      result = await provider.verifyPAN(panNumber, name);
      logger.info('✅ Provider returned result', { 
        success: result?.success,
        hasData: !!result?.data
      });
    } catch (providerError) {
      logger.error('❌ Provider.verifyPAN threw error', {
        error: providerError.message,
        status: providerError.statusCode ?? providerError.response?.status,
        response: providerError.response?.data
      });
      const status = providerError.statusCode ?? providerError.response?.status ?? 500;
      const message = providerError.response?.data?.message ?? providerError.message ?? 'PAN verification failed';
      return res.status(status).json(errorResponse(message, message));
    }

    // Create or update verification record
    const now = new Date();
    
    // ✨ NEW: Check if there's an existing verification record (even if failed)
    let verification = await Verification.findOne({
      userId,
      type: 'pan'
    });

    const cashfreeReferenceId = result.data?.referenceId ?? result.data?.reference_id;

    if (verification) {
      // Update existing record
      verification.status = result.success ? 'verified' : 'failed';
      verification.maskedPAN = result.data?.maskedPAN || (panNumber.substring(0, 2) + 'XXX' + panNumber.slice(-4));
      verification.verifiedData = { 
        name: result.data?.name,
        panNumber: result.data?.panNumber,
        status: result.data?.status
      };
      if (cashfreeReferenceId != null) verification.refId = String(cashfreeReferenceId);
      verification.verifiedAt = result.success ? now : null;
      verification.failedAt = result.success ? null : now;
      verification.failureReason = result.success ? null : result.message;
      verification.auditLog.push({
        action: result.success ? 'reverified' : 'retry_failed',
        performedBy: userId,
        performedAt: now,
        ipAddress: getClientIp(req),
        metadata: {
          provider: process.env.VERIFICATION_PROVIDER || 'cashfree',
          environment: process.env.CASHFREE_ENV || 'sandbox',
          ...(cashfreeReferenceId != null && { referenceId: cashfreeReferenceId })
        }
      });
      await verification.save();
    } else {
      // Create new verification record
      verification = await Verification.create({
      userId,
      type: 'pan',
      status: result.success ? 'verified' : 'failed',
      provider: process.env.VERIFICATION_PROVIDER || 'cashfree',
      refId: cashfreeReferenceId != null ? String(cashfreeReferenceId) : undefined,
      maskedPAN: result.data?.maskedPAN || (panNumber.substring(0, 2) + 'XXX' + panNumber.slice(-4)),
      verifiedData: { 
        name: result.data?.name,
        panNumber: result.data?.panNumber,
        status: result.data?.status
      },
      consent: {
        given: true,
        givenAt: now,
        ipAddress: getClientIp(req),
        userAgent: req.get('user-agent') || 'unknown',
        consentVersion: consent.version || 'v1.0',
        consentText: consent.text || 'User consented to PAN verification'
      },
      auditLog: [{
        action: 'verified',
        performedBy: userId,
        performedAt: now,
        ipAddress: getClientIp(req),
        metadata: {
          provider: process.env.VERIFICATION_PROVIDER || 'cashfree',
          environment: process.env.CASHFREE_ENV || 'sandbox',
          ...(cashfreeReferenceId != null && { referenceId: cashfreeReferenceId })
        }
      }],
      verifiedAt: result.success ? now : null,
      failedAt: result.success ? null : now,
      failureReason: result.success ? null : result.message,
      metadata: {
        ipAddress: getClientIp(req),
        userAgent: req.get('user-agent') || 'unknown',
        environment: process.env.CASHFREE_ENV || 'sandbox'
      }
      });
    }

    logger.info('✅ PAN verification completed', { 
      userId, 
      verificationId: verification._id,
      status: verification.status 
    });

    // Update User Service with PAN verification status (when successful)
    if (result.success) {
      try {
        const userServiceUpdate = await userService.updatePANVerificationStatus(userId, {
          isPANVerified: true,
          panVerifiedAt: new Date().toISOString(),
          maskedPAN: verification.maskedPAN
        });
        if (userServiceUpdate.success) {
          logger.info('✅ [VERIFICATION → USER SERVICE] User Service updated with PAN verification', { userId });
        } else {
          logger.warn('⚠️ [VERIFICATION → USER SERVICE] Failed to update User Service with PAN verification (non-blocking)', {
            userId,
            error: userServiceUpdate.error
          });
        }
      } catch (updateError) {
        logger.error('❌ [VERIFICATION → USER SERVICE] Error updating User Service for PAN (non-blocking)', {
          userId,
          error: updateError.message
        });
      }
    }

    // Send PAN verification email (non-blocking)
    if (result.success) {
      const { EmailServiceClient } = require('../services/emailServiceClient');
      // Note: Would need to fetch user email from user-service
      logger.info('Email trigger: pan_verification_approved', {
        userId,
        status: verification.status,
        maskedPAN: verification.maskedPAN,
      });
    }

    res.json(successResponse({
      verificationId: verification._id,
      maskedPAN: verification.maskedPAN,
      verifiedData: {
        name: verification.verifiedData?.name
      },
      status: verification.status,
      ...(verification.refId && { referenceId: verification.refId })
    }, result.success ? 'PAN verified successfully' : 'PAN verification failed'));

  } catch (error) {
    logger.error('❌ PAN verification error', { 
      userId: req.headers['x-user-id'],
      error: error.message,
      stack: error.stack,
      errorName: error.name,
      errorCode: error.code,
      responseData: error.response?.data
    });
    
    // Provide more informative error message
    let errorMessage = error.message || 'Failed to verify PAN';
    let userMessage = 'An error occurred while verifying PAN';
    
    // Handle specific error cases
    if (error.message?.includes('not yet enabled') || error.message?.includes('Feature flag')) {
      userMessage = 'PAN verification is not enabled. Please contact support.';
      errorMessage = 'PAN verification feature not enabled';
    } else if (error.message?.includes('Invalid PAN format')) {
      userMessage = 'Invalid PAN number format. Please check and try again.';
      errorMessage = error.message;
    } else if (error.response?.data) {
      // If it's an HTTP error from provider, use the provider's error message
      errorMessage = error.response.data.message || error.response.data.error || error.message;
      userMessage = errorMessage;
    }
    
    const errorResponseObj = errorResponse(
      errorMessage,
      userMessage,
      error.code || 'PAN_VERIFICATION_ERROR'
    );
    
    // Add development details if needed
    if (process.env.NODE_ENV === 'development') {
      errorResponseObj.details = error.message;
      errorResponseObj.stack = error.stack;
    }
    
    res.status(500).json(errorResponseObj);
  }
});

/**
 * POST /api/v1/verification/gstin/verify
 * Verify GSTIN number - Cashfree Verification Suite
 */
router.post('/gstin/verify', serviceAuthMiddleware, async (req, res) => {
  if (!FEATURES.GSTIN) {
    return res.status(503).json({
      success: false,
      message: 'GSTIN verification is not yet available. Contact admin to enable this feature.',
      code: 'FEATURE_NOT_ENABLED',
      timestamp: new Date().toISOString()
    });
  }

  try {
    const userId = req.headers['x-user-id'] || req.body.userId;
    const { gstin, businessName, consent } = req.body;

    if (!userId) {
      return res.status(400).json(errorResponse('Missing required field: userId', 'User ID is required'));
    }

    if (!gstin) {
      return res.status(400).json(errorResponse('Missing required field: gstin', 'GSTIN is required'));
    }

    if (!consent?.given) {
      return res.status(400).json(errorResponse('Consent required', 'User consent is required for GSTIN verification'));
    }

    // Clean and validate GSTIN format
    const cleanedGstin = cleanGstinNumber(gstin);
    if (!isValidGstinFormat(cleanedGstin)) {
      return res.status(400).json(errorResponse('Invalid GSTIN format', 'GSTIN must be a 15-character valid Indian GSTIN'));
    }

    const maskedGSTIN = maskGSTIN(cleanedGstin);
    logger.info('🔄 Verifying GSTIN', { userId, maskedGSTIN });

    // Check if GSTIN is already verified for this user
    const existingVerification = await Verification.findOne({
      userId,
      type: 'gstin',
      status: 'verified'
    });

    if (existingVerification && existingVerification.maskedGSTIN === maskedGSTIN) {
      logger.info('✅ GSTIN already verified for user', { userId, verificationId: existingVerification._id });
      return res.json(successResponse({
        verificationId: existingVerification._id,
        maskedGSTIN: existingVerification.maskedGSTIN,
        verifiedData: {
          legalName: existingVerification.verifiedData?.legalName,
          tradeName: existingVerification.verifiedData?.tradeName,
          status: existingVerification.verifiedData?.gstinStatus || 'Active',
          taxpayerType: existingVerification.verifiedData?.taxpayerType,
          registrationDate: existingVerification.verifiedData?.registrationDate,
          stateCode: existingVerification.verifiedData?.stateCode
        },
        status: 'verified',
        alreadyVerified: true
      }, 'GSTIN is already verified'));
    }

    // Get verification provider
    const provider = getVerificationProvider(process.env);
    
    if (!provider || typeof provider.verifyGSTIN !== 'function') {
      logger.error('❌ Provider does not support GSTIN verification', {
        provider: provider?.constructor?.name || 'unknown',
        hasVerifyGSTIN: typeof provider?.verifyGSTIN === 'function'
      });
      return res.status(503).json(errorResponse(
        'GSTIN verification not supported by current provider',
        'GSTIN verification is not available with the current verification provider. Please contact support.',
        'PROVIDER_NOT_SUPPORTED'
      ));
    }

    logger.info('🔄 Calling provider.verifyGSTIN', {
      provider: provider.constructor?.name || 'unknown',
      maskedGSTIN
    });

    let result;
    try {
      result = await provider.verifyGSTIN(cleanedGstin, businessName);
      logger.info('✅ Provider returned result', {
        success: result?.success,
        hasData: !!result?.data
      });
    } catch (providerError) {
      logger.error('❌ Provider.verifyGSTIN threw error', {
        error: providerError.message,
        status: providerError.statusCode ?? providerError.response?.status,
        response: providerError.response?.data
      });
      const status = providerError.statusCode ?? providerError.response?.status ?? 500;
      const message = providerError.response?.data?.message ?? providerError.message ?? 'GSTIN verification failed';
      return res.status(status).json(errorResponse(message, message));
    }

    const now = new Date();
    let verification = await Verification.findOne({
      userId,
      type: 'gstin'
    });

    const cashfreeReferenceId = result.data?.referenceId ?? result.data?.reference_id;

    if (verification) {
      verification.status = result.success ? 'verified' : 'failed';
      verification.maskedGSTIN = result.data?.maskedGSTIN || maskedGSTIN;
      verification.verifiedData = {
        legalName: result.data?.legalName,
        tradeName: result.data?.tradeName,
        gstin: result.data?.gstin || cleanedGstin,
        gstinStatus: result.data?.status || (result.success ? 'Active' : 'Invalid'),
        taxpayerType: result.data?.taxpayerType,
        registrationDate: result.data?.registrationDate,
        stateCode: result.data?.stateCode
      };
      if (cashfreeReferenceId != null) verification.refId = String(cashfreeReferenceId);
      verification.verifiedAt = result.success ? now : null;
      verification.failedAt = result.success ? null : now;
      verification.failureReason = result.success ? null : result.message;
      verification.auditLog.push({
        action: result.success ? 'reverified' : 'retry_failed',
        performedBy: userId,
        performedAt: now,
        ipAddress: getClientIp(req),
        metadata: {
          provider: process.env.VERIFICATION_PROVIDER || 'cashfree',
          environment: process.env.CASHFREE_ENV || 'sandbox',
          ...(cashfreeReferenceId != null && { referenceId: cashfreeReferenceId })
        }
      });
      await verification.save();
    } else {
      verification = await Verification.create({
        userId,
        type: 'gstin',
        status: result.success ? 'verified' : 'failed',
        provider: process.env.VERIFICATION_PROVIDER || 'cashfree',
        refId: cashfreeReferenceId != null ? String(cashfreeReferenceId) : undefined,
        maskedGSTIN: result.data?.maskedGSTIN || maskedGSTIN,
        verifiedData: {
          legalName: result.data?.legalName,
          tradeName: result.data?.tradeName,
          gstin: result.data?.gstin || cleanedGstin,
          gstinStatus: result.data?.status || (result.success ? 'Active' : 'Invalid'),
          taxpayerType: result.data?.taxpayerType,
          registrationDate: result.data?.registrationDate,
          stateCode: result.data?.stateCode
        },
        consent: {
          given: true,
          givenAt: now,
          ipAddress: getClientIp(req),
          userAgent: req.get('user-agent') || 'unknown',
          consentVersion: consent.version || 'v1.0',
          consentText: consent.text || 'User consented to GSTIN verification'
        },
        auditLog: [{
          action: 'verified',
          performedBy: userId,
          performedAt: now,
          ipAddress: getClientIp(req),
          metadata: {
            provider: process.env.VERIFICATION_PROVIDER || 'cashfree',
            environment: process.env.CASHFREE_ENV || 'sandbox',
            ...(cashfreeReferenceId != null && { referenceId: cashfreeReferenceId })
          }
        }],
        verifiedAt: result.success ? now : null,
        failedAt: result.success ? null : now,
        failureReason: result.success ? null : result.message,
        metadata: {
          ipAddress: getClientIp(req),
          userAgent: req.get('user-agent') || 'unknown',
          environment: process.env.CASHFREE_ENV || 'sandbox'
        }
      });
    }

    logger.info('✅ GSTIN verification completed', {
      userId,
      verificationId: verification._id,
      status: verification.status
    });

    res.json(successResponse({
      verificationId: verification._id,
      maskedGSTIN: verification.maskedGSTIN,
      verifiedData: {
        legalName: verification.verifiedData?.legalName,
        tradeName: verification.verifiedData?.tradeName,
        status: verification.verifiedData?.gstinStatus,
        taxpayerType: verification.verifiedData?.taxpayerType,
        registrationDate: verification.verifiedData?.registrationDate,
        stateCode: verification.verifiedData?.stateCode
      },
      status: verification.status,
      ...(verification.refId && { referenceId: verification.refId })
    }, result.success ? 'GSTIN verified successfully' : 'GSTIN verification failed'));

  } catch (error) {
    logger.error('❌ GSTIN verification error', {
      userId: req.headers['x-user-id'],
      error: error.message,
      stack: error.stack
    });

    let errorMessage = error.message || 'Failed to verify GSTIN';
    let userMessage = 'An error occurred while verifying GSTIN';

    if (error.message?.includes('Invalid GSTIN format')) {
      userMessage = 'Invalid GSTIN format. Please check and try again.';
      errorMessage = error.message;
    } else if (error.response?.data) {
      errorMessage = error.response.data.message || error.response.data.error || error.message;
      userMessage = errorMessage;
    }

    res.status(500).json(errorResponse(
      errorMessage,
      userMessage,
      error.code || 'GSTIN_VERIFICATION_ERROR'
    ));
  }
});

/**
 * POST /api/v1/verification/bank/verify
 * Verify bank account
 */
router.post('/bank/verify', serviceAuthMiddleware, async (req, res) => {
  if (!FEATURES.BANK) {
    return res.status(503).json({
      success: false,
      message: 'Bank account verification is not yet available. Contact admin to enable this feature.',
      code: 'FEATURE_NOT_ENABLED',
      timestamp: new Date().toISOString()
    });
  }

  // ✅ BANK VERIFICATION - ACTIVE
  try {
    const userId = req.headers['x-user-id'] || req.body.userId;
    const { accountNumber, ifsc, accountHolderName, consent } = req.body;

    if (!userId) {
      return res.status(400).json(errorResponse('Missing required field: userId', 'User ID is required'));
    }

    if (!accountNumber || !ifsc) {
      return res.status(400).json(errorResponse('Missing required fields', 'Account number and IFSC are required'));
    }

    if (!consent?.given) {
      return res.status(400).json(errorResponse('Consent required', 'User consent is required for bank verification'));
    }

    // Basic validation
    if (!/^[A-Z]{4}0[A-Z0-9]{6}$/.test(ifsc)) {
      return res.status(400).json(errorResponse('Invalid IFSC format', 'IFSC must be 11 characters (e.g., YESB0000262)'));
    }

    logger.info('🔄 Verifying Bank Account', { 
      userId, 
      maskedAccount: 'XXXX' + accountNumber.slice(-4),
      ifsc 
    });

    // Get verification provider
    const provider = getVerificationProvider(process.env);
    
    // Call provider to verify bank account
    const result = await provider.verifyBankAccount(accountNumber, ifsc, accountHolderName);

    const now = new Date();
    let verification = await Verification.findOne({ userId, type: 'bank_account' });

    if (!result.success) {
      if (verification) {
        verification.status = 'failed';
        verification.provider = process.env.VERIFICATION_PROVIDER || 'cashfree';
        verification.maskedBankAccount = 'XXXX' + accountNumber.slice(-4);
        verification.failureReason = result.message || 'Bank account verification failed';
        verification.failedAt = now;
        verification.auditLog.push({
          action: 'retry_failed',
          performedBy: userId,
          performedAt: now,
          ipAddress: getClientIp(req),
          metadata: {
            provider: process.env.VERIFICATION_PROVIDER || 'cashfree',
            environment: process.env.CASHFREE_ENV || 'sandbox'
          }
        });
        await verification.save().catch(err => logger.warn('Could not update failed bank verification record', { error: err.message }));
      } else {
        await Verification.create({
          userId,
          type: 'bank_account',
          status: 'failed',
          provider: process.env.VERIFICATION_PROVIDER || 'cashfree',
          maskedBankAccount: 'XXXX' + accountNumber.slice(-4),
          failureReason: result.message || 'Bank account verification failed',
          failedAt: now,
          auditLog: [{
            action: 'failed',
            performedBy: userId,
            performedAt: now,
            ipAddress: getClientIp(req),
            metadata: {
              provider: process.env.VERIFICATION_PROVIDER || 'cashfree',
              environment: process.env.CASHFREE_ENV || 'sandbox'
            }
          }]
        }).catch(err => logger.warn('Could not save failed bank verification record', { error: err.message }));
      }

      return res.status(400).json(errorResponse(
        result.message || 'Bank account verification failed',
        result.message || 'Invalid bank account or IFSC code',
        'BANK_VERIFICATION_FAILED'
      ));
    }

    // Success - Create or update verification record
    if (verification) {
      verification.status = 'verified';
      verification.provider = process.env.VERIFICATION_PROVIDER || 'cashfree';
      verification.refId = result.data?.referenceId ? String(result.data.referenceId) : undefined;
      verification.maskedBankAccount = result.data?.maskedBankAccount || ('XXXX' + accountNumber.slice(-4));
      verification.verifiedData = { 
        name: result.data?.accountHolderName || accountHolderName,
        accountHolderName: result.data?.accountHolderName || accountHolderName,
        ifsc: result.data?.ifsc || ifsc,
        bankName: result.data?.bankName,
        branch: result.data?.branch,
        status: result.data?.status || 'VALID',
        nameMatchScore: result.data?.nameMatchScore,
        nameMatchResult: result.data?.nameMatchResult,
      };
      verification.consent = {
        given: true,
        givenAt: now,
        ipAddress: getClientIp(req),
        userAgent: req.get('user-agent') || 'unknown',
        consentVersion: consent.version || 'v1.0',
        consentText: consent.text || 'User consented to bank account verification'
      };
      verification.auditLog.push({
        action: 'reverified',
        performedBy: userId,
        performedAt: now,
        ipAddress: getClientIp(req),
        metadata: {
          provider: process.env.VERIFICATION_PROVIDER || 'cashfree',
          environment: process.env.CASHFREE_ENV || 'sandbox',
          ...(result.data?.referenceId && { referenceId: result.data.referenceId })
        }
      });
      verification.verifiedAt = now;
      verification.failedAt = null;
      verification.failureReason = null;
      verification.metadata = {
        ipAddress: getClientIp(req),
        userAgent: req.get('user-agent') || 'unknown',
        environment: process.env.CASHFREE_ENV || 'sandbox'
      };
      await verification.save();
    } else {
      verification = await Verification.create({
        userId,
        type: 'bank_account',
        status: 'verified',
        provider: process.env.VERIFICATION_PROVIDER || 'cashfree',
        refId: result.data?.referenceId ? String(result.data.referenceId) : undefined,
        maskedBankAccount: result.data?.maskedBankAccount || ('XXXX' + accountNumber.slice(-4)),
        verifiedData: { 
          name: result.data?.accountHolderName || accountHolderName,
          accountHolderName: result.data?.accountHolderName || accountHolderName,
          ifsc: result.data?.ifsc || ifsc,
          bankName: result.data?.bankName,
          branch: result.data?.branch,
          status: result.data?.status || 'VALID',
          nameMatchScore: result.data?.nameMatchScore,
          nameMatchResult: result.data?.nameMatchResult,
        },
        consent: {
          given: true,
          givenAt: now,
          ipAddress: getClientIp(req),
          userAgent: req.get('user-agent') || 'unknown',
          consentVersion: consent.version || 'v1.0',
          consentText: consent.text || 'User consented to bank account verification'
        },
        auditLog: [{
          action: 'verified',
          performedBy: userId,
          performedAt: now,
          ipAddress: getClientIp(req),
          metadata: {
            provider: process.env.VERIFICATION_PROVIDER || 'cashfree',
            environment: process.env.CASHFREE_ENV || 'sandbox',
            ...(result.data?.referenceId && { referenceId: result.data.referenceId })
          }
        }],
        verifiedAt: now,
        metadata: {
          ipAddress: getClientIp(req),
          userAgent: req.get('user-agent') || 'unknown',
          environment: process.env.CASHFREE_ENV || 'sandbox'
        }
      });
    }

    logger.info('✅ Bank account verification completed', { 
      userId, 
      verificationId: verification._id,
      status: verification.status 
    });

    // ✨ Update User Service with bank verification status
    try {
      await userService.updateBankVerificationStatus(userId, {
        isBankVerified: true,
        bankVerifiedAt: now.toISOString(),
        maskedBankAccount: verification.maskedBankAccount,
        bankAccount: {
          accountHolderName: verification.verifiedData?.accountHolderName,
          bankName: verification.verifiedData?.bankName,
          ifsc: verification.verifiedData?.ifsc
        }
      }).catch(err => logger.warn('User Service bank sync non-blocking error', { error: err.message }));
    } catch (e) {
      // Non-blocking
    }

    res.json(successResponse({
      verificationId: verification._id,
      maskedBankAccount: verification.maskedBankAccount,
      verifiedData: {
        accountHolderName: verification.verifiedData?.accountHolderName,
        bankName: verification.verifiedData?.bankName,
        ifsc: verification.verifiedData?.ifsc
      },
      referenceId: result.data?.referenceId,
      status: verification.status
    }, 'Bank account verified successfully'));

  } catch (error) {
    logger.error('❌ Bank verification error', { 
      userId: req.headers['x-user-id'],
      error: error.message,
      stack: error.stack
    });
    
    res.status(500).json(errorResponse(
      error.message || 'Failed to verify bank account',
      'An error occurred while verifying bank account'
    ));
  }
});

/**
 * POST /api/v1/verification/face/match
 * Face matching verification
 */
router.post('/face/match', serviceAuthMiddleware, async (req, res) => {
  if (!FEATURES.FACE) {
    return res.status(503).json({
      success: false,
      message: 'Face verification is not yet available. Contact admin to enable this feature.',
      code: 'FEATURE_NOT_ENABLED',
      timestamp: new Date().toISOString()
    });
  }

  // ✅ FACE MATCH VERIFICATION - ACTIVE (Mock implementation for testing)
  try {
    const userId = req.headers['x-user-id'] || req.body.userId;
    const { selfieImage, documentImage, consent } = req.body;

    if (!userId) {
      return res.status(400).json(errorResponse('Missing required field: userId', 'User ID is required'));
    }

    if (!selfieImage || !documentImage) {
      return res.status(400).json(errorResponse('Missing required fields', 'Selfie and document images are required'));
    }

    if (!consent?.given) {
      return res.status(400).json(errorResponse('Consent required', 'User consent is required for face verification'));
    }

    logger.info('🔄 Performing Face Match', { userId });

    // Get verification provider
    const provider = getVerificationProvider(process.env);
    
    // Call provider to verify face match
    const result = await provider.verifyFaceMatch(selfieImage, documentImage);

    // Create verification record
    const now = new Date();
    const verification = await Verification.create({
      userId,
      type: 'face_match',
      status: result.success ? 'verified' : 'failed',
      provider: process.env.VERIFICATION_PROVIDER || 'cashfree',
      faceVerification: {
        matchScore: result.data?.matchScore || 0,
        threshold: result.data?.threshold || 0.7,
        matched: result.success
      },
      verifiedData: { 
        matchScore: result.data?.matchScore,
        confidence: result.data?.confidence,
        status: result.success ? 'MATCHED' : 'NOT_MATCHED'
      },
      consent: {
        given: true,
        givenAt: now,
        ipAddress: getClientIp(req),
        userAgent: req.get('user-agent') || 'unknown',
        consentVersion: consent.version || 'v1.0',
        consentText: consent.text || 'User consented to face verification'
      },
      auditLog: [{
        action: 'face_match_verified',
        performedBy: userId,
        performedAt: now,
        ipAddress: getClientIp(req),
        metadata: {
          provider: process.env.VERIFICATION_PROVIDER || 'cashfree',
          environment: process.env.CASHFREE_ENV || 'sandbox'
        }
      }],
      verifiedAt: result.success ? now : null,
      failedAt: result.success ? null : now,
      failureReason: result.success ? null : result.message,
      metadata: {
        ipAddress: getClientIp(req),
        userAgent: req.get('user-agent') || 'unknown',
        environment: process.env.CASHFREE_ENV || 'sandbox'
      }
    });

    logger.info('✅ Face match verification completed', { 
      userId, 
      verificationId: verification._id,
      status: verification.status,
      matchScore: result.data?.matchScore
    });

    res.json(successResponse({
      verificationId: verification._id,
      matchScore: result.data?.matchScore,
      confidence: result.data?.confidence,
      status: verification.status
    }, 'Face match verification completed'));

  } catch (error) {
    logger.error('❌ Face match verification error', { 
      userId: req.headers['x-user-id'],
      error: error.message,
      stack: error.stack
    });
    
    res.status(500).json(errorResponse(
      error.message || 'Failed to verify face match',
      'An error occurred while verifying face match'
    ));
  }
});

/**
 * POST /api/v1/verification/face/liveness
 * Liveness detection
 */
router.post('/face/liveness', serviceAuthMiddleware, async (req, res) => {
  if (!FEATURES.LIVENESS) {
    return res.status(503).json({
      success: false,
      message: 'Liveness detection is not yet available. Contact admin to enable this feature.',
      code: 'FEATURE_NOT_ENABLED',
      timestamp: new Date().toISOString()
    });
  }

  // ✅ LIVENESS DETECTION - ACTIVE (Mock implementation for testing)
  try {
    const userId = req.headers['x-user-id'] || req.body.userId;
    const { videoData, verificationId, consent } = req.body;

    if (!userId) {
      return res.status(400).json(errorResponse('Missing required field: userId', 'User ID is required'));
    }

    if (!videoData && !verificationId) {
      return res.status(400).json(errorResponse('Missing required fields', 'Video data or verification ID is required'));
    }

    if (!consent?.given) {
      return res.status(400).json(errorResponse('Consent required', 'User consent is required for liveness detection'));
    }

    logger.info('🔄 Performing Liveness Detection', { userId });

    // Get verification provider
    const provider = getVerificationProvider(process.env);
    
    // Call provider to verify liveness
    const result = await provider.verifyLiveness(videoData || verificationId);

    // Create verification record
    const now = new Date();
    const verification = await Verification.create({
      userId,
      type: 'liveness',
      status: result.success ? 'verified' : 'failed',
      provider: process.env.VERIFICATION_PROVIDER || 'cashfree',
      verifiedData: { 
        isLive: result.success,
        confidence: result.data?.confidence,
        status: result.success ? 'REAL_FACE_DETECTED' : 'REAL_FACE_NOT_DETECTED'
      },
      consent: {
        given: true,
        givenAt: now,
        ipAddress: getClientIp(req),
        userAgent: req.get('user-agent') || 'unknown',
        consentVersion: consent.version || 'v1.0',
        consentText: consent.text || 'User consented to liveness detection'
      },
      auditLog: [{
        action: 'liveness_verified',
        performedBy: userId,
        performedAt: now,
        ipAddress: getClientIp(req),
        metadata: {
          provider: process.env.VERIFICATION_PROVIDER || 'cashfree',
          environment: process.env.CASHFREE_ENV || 'sandbox'
        }
      }],
      verifiedAt: result.success ? now : null,
      failedAt: result.success ? null : now,
      failureReason: result.success ? null : result.message,
      metadata: {
        ipAddress: getClientIp(req),
        userAgent: req.get('user-agent') || 'unknown',
        environment: process.env.CASHFREE_ENV || 'sandbox'
      }
    });

    logger.info('✅ Liveness detection completed', { 
      userId, 
      verificationId: verification._id,
      status: verification.status,
      isLive: result.success
    });

    res.json(successResponse({
      verificationId: verification._id,
      isLive: result.success,
      confidence: result.data?.confidence,
      status: verification.status
    }, 'Liveness detection completed'));

  } catch (error) {
    logger.error('❌ Liveness detection error', { 
      userId: req.headers['x-user-id'],
      error: error.message,
      stack: error.stack
    });
    
    res.status(500).json(errorResponse(
      error.message || 'Failed to perform liveness detection',
      'An error occurred while performing liveness detection'
    ));
  }
});

router.post('/driving-license/verify', serviceAuthMiddleware, async (req, res) => {
  const requestStartedAt = Date.now();
  const correlationId = crypto.randomUUID();
  const logFailure = (httpStatus, providerData, level = 'warn') => {
    const metadata = {
      correlationId,
      verificationReferenceId: getVerificationReferenceId(providerData),
      providerStatus: getProviderStatus(providerData),
      httpStatus: getHttpStatus(httpStatus),
      requestDurationMs: getRequestDurationMs(requestStartedAt),
    };

    if (level === 'error') {
      logger.error('Driving license verification failed', metadata);
    } else {
      logger.warn('Driving license verification failed', metadata);
    }
  };

  logger.info('Driving license verification request received', { correlationId });

  if (!FEATURES.DRIVING_LICENSE) {
    logFailure(503, null);
    return res.status(503).json(errorResponse(
      'Driving license verification is temporarily disabled',
      'This feature is currently unavailable',
      'FEATURE_DISABLED'
    ));
  }

  try {
    const userId = req.headers['x-user-id'] || req.body.userId;
    const { drivingLicenseNumber, dateOfBirth } = req.body;
    const licenseNumber = typeof drivingLicenseNumber === 'string'
      ? drivingLicenseNumber.toUpperCase().replace(/[\s-]/g, '')
      : '';

    if (!userId) {
      logFailure(400, null);
      return res.status(400).json(errorResponse('Missing required field: userId', 'User ID is required'));
    }
    if (!licenseNumber || !dateOfBirth) {
      logFailure(400, null);
      return res.status(400).json(errorResponse(
        'Missing required fields: drivingLicenseNumber and dateOfBirth',
        'Driving license number and date of birth are required'
      ));
    }
    if (!/^\d{4}-\d{2}-\d{2}$/.test(dateOfBirth) || Number.isNaN(Date.parse(dateOfBirth))) {
      logFailure(400, null);
      return res.status(400).json(errorResponse('Invalid dateOfBirth', 'Date of birth must use YYYY-MM-DD format'));
    }

    const provider = getVerificationProvider(process.env);
    if (typeof provider.verifyDrivingLicense !== 'function') {
      logFailure(503, null);
      return res.status(503).json(errorResponse(
        'Driving license verification is not supported by the configured provider',
        'Driving license verification is not available'
      ));
    }

    let result;
    try {
      result = await provider.verifyDrivingLicense(licenseNumber, dateOfBirth, correlationId);
    } catch (providerError) {
      const providerMessage = getDrivingLicenseProviderMessage(providerError);
      await saveDrivingLicenseVerification({
        userId,
        licenseNumber,
        providerName: provider.providerName,
        req,
        success: false,
        failureReason: redactDrivingLicenseFailureMessage(providerMessage, licenseNumber, dateOfBirth),
      });
      throw providerError;
    }

    const failureReason = result.success
      ? null
      : redactDrivingLicenseFailureMessage(result.message, licenseNumber, dateOfBirth);

    const verification = await saveDrivingLicenseVerification({
      userId,
      licenseNumber,
      providerName: provider.providerName,
      req,
      success: result.success === true,
      failureReason,
      referenceId: result.data?.referenceId,
    });

    if (!result.success) {
      logFailure(422, result.data);
      return res.status(422).json(errorResponse(
        result.message || 'Driving license verification failed',
        result.message || 'We could not verify these details. Check the number and date of birth.'
      ));
    }

    logger.info('Driving license verification succeeded', {
      correlationId,
      verificationReferenceId: getVerificationReferenceId(result.data?.referenceId),
      providerStatus: getProviderStatus(result.data?.status),
      httpStatus: 200,
      requestDurationMs: getRequestDurationMs(requestStartedAt),
    });

    return res.json(successResponse({
      verified: true,
      status: result.data?.status || 'VALID',
      verificationId: verification._id,
    }, 'Driving license verified successfully'));
  } catch (error) {
    const status = error.statusCode || error.response?.status || 500;
    logFailure(status, error.response?.data, 'error');
    const message = getDrivingLicenseProviderMessage(error);
    return res.status(status).json(errorResponse(message, message));
  }
});

function getDrivingLicenseProviderMessage(error) {
  const data = error?.response?.data;
  const candidates = [
    data?.message,
    data?.status_message,
    data?.error_message,
    data?.error_description,
    typeof data?.error === 'string' ? data.error : null,
    data?.error?.message,
    data?.error?.description,
    data?.data?.message,
    error?.message,
  ];
  return candidates.find((value) => typeof value === 'string' && value.trim())?.trim() ||
    'Driving license verification failed';
}

function redactDrivingLicenseFailureMessage(message, licenseNumber, dateOfBirth) {
  let redacted = String(message || 'Driving license verification failed');
  for (const value of [licenseNumber, dateOfBirth]) {
    if (value) {
      const escaped = String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      redacted = redacted.replace(new RegExp(escaped, 'gi'), '[REDACTED]');
    }
  }
  return redacted.slice(0, 500);
}

async function saveDrivingLicenseVerification({
  userId,
  licenseNumber,
  providerName,
  req,
  success,
  failureReason,
  referenceId,
}) {
  const now = new Date();
  const verification = await Verification.findOne({ userId, type: 'driving_license' }) ||
    new Verification({ userId, type: 'driving_license' });
  const isNewVerification = verification.isNew;
  const wasVerified = verification.status === 'verified';
  const safeProviderName = ['cashfree', 'mock', 'signzy', 'karza'].includes(providerName)
    ? providerName
    : 'cashfree';

  verification.status = success ? 'verified' : 'failed';
  verification.provider = safeProviderName;
  verification.maskedDrivingLicense = `********${licenseNumber.slice(-4)}`;
  verification.initiatedAt = verification.initiatedAt || now;
  verification.verifiedAt = success ? now : null;
  verification.failedAt = success ? null : now;
  verification.failureReason = success ? null : failureReason;
  if (referenceId != null) verification.refId = String(referenceId);
  verification.metadata = {
    ipAddress: getClientIp(req),
    userAgent: req.get('user-agent') || 'unknown',
    environment: process.env.CASHFREE_ENV || 'sandbox',
  };
  verification.auditLog.push({
    action: success
      ? (isNewVerification || !wasVerified ? 'verified' : 'reverified')
      : (isNewVerification ? 'failed' : 'retry_failed'),
    performedBy: userId,
    performedAt: now,
    ipAddress: getClientIp(req),
    metadata: {
      provider: safeProviderName,
      environment: process.env.CASHFREE_ENV || 'sandbox',
      ...(referenceId != null && { referenceId: String(referenceId) }),
    },
  });

  await verification.save();
  return verification;
}

// =====================================================
// BULK STORAGE ENDPOINT (for admin bulk upload)
// =====================================================

/**
 * POST /api/v1/verification/bulk-store
 * Store masked verification data directly (bypasses OTP flow)
 * Used for bulk upload of pre-verified users
 * 
 * ✅ ENHANCED: Now checks for existing verification and updates with history tracking
 */
router.post('/bulk-store', serviceAuthMiddleware, async (req, res) => {
  try {
    const { 
      userId, 
      type, 
      maskedValue, 
      status, 
      verifiedAt, 
      provider, 
      consent,
      verificationSource,  // NEW: Track source (admin_manual, admin_bulk, etc.)
      verifiedBy          // NEW: Admin info { userId, userName, role }
    } = req.body;

    // Validation
    if (!userId) {
      return res.status(400).json(errorResponse(
        'Missing required field: userId',
        'User ID is required'
      ));
    }

    if (!type || !['aadhaar', 'pan'].includes(type)) {
      return res.status(400).json(errorResponse(
        'Invalid verification type',
        'Type must be "aadhaar" or "pan"'
      ));
    }

    if (!maskedValue) {
      return res.status(400).json(errorResponse(
        'Missing required field: maskedValue',
        'Masked value is required'
      ));
    }

    logger.info('📦 [BULK STORE] Processing verification data', {
      userId,
      type,
      maskedValue,
      provider: provider || 'admin_manual',
      verificationSource: verificationSource || 'admin_manual',
      verifiedBy: verifiedBy?.userId || 'system'
    });

    // ✅ Check if verification already exists
    let verification = await Verification.findOne({ userId, type });
    let isUpdate = false;

    if (verification) {
      // ===== VERIFICATION EXISTS - UPDATE WITH HISTORY =====
      isUpdate = true;
      
      logger.info('📝 [BULK STORE] Found existing verification, updating with history', {
        userId,
        type,
        existingVerificationId: verification._id,
        previousSource: verification.verificationSource,
        newSource: verificationSource || 'admin_manual'
      });

      // Get previous masked value
      const previousMaskedValue = type === 'aadhaar' 
        ? verification.maskedAadhaar 
        : verification.maskedPAN;

      // Store previous values in history
      const historyEntry = {
        previousMaskedValue: previousMaskedValue,
        newMaskedValue: maskedValue,
        previousProvider: verification.provider,
        newProvider: provider || 'admin_manual',
        previousSource: verification.verificationSource || 'self_service_api',
        newSource: verificationSource || 'admin_manual',
        updatedAt: new Date(),
        updatedBy: verifiedBy?.userId || 'system',
        reason: `Updated by ${verificationSource || 'admin_manual'} - previous verification was ${verification.verificationSource || 'self_service_api'}`,
        metadata: {
          previousStatus: verification.status,
          previousVerifiedAt: verification.verifiedAt,
          updatedByName: verifiedBy?.userName,
          updatedByRole: verifiedBy?.role
        }
      };

      // Add to history (initialize if doesn't exist)
      if (!verification.updateHistory) {
        verification.updateHistory = [];
      }
      verification.updateHistory.push(historyEntry);

      // Update current values
      verification.status = status || 'verified';
      verification.provider = provider || 'admin_manual';
      verification.verificationSource = verificationSource || 'admin_manual';
      verification.verifiedAt = verifiedAt ? new Date(verifiedAt) : new Date();
      verification.verifiedBy = verifiedBy;
      
      // Update masked value based on type
      if (type === 'aadhaar') {
        verification.maskedAadhaar = maskedValue;
      } else if (type === 'pan') {
        verification.maskedPAN = maskedValue;
      }

      // Add audit log entry
      verification.auditLog.push({
        action: 'updated_by_admin',
        performedBy: verifiedBy?.userId || 'system',
        performedAt: new Date(),
        metadata: { 
          source: 'bulk_store',
          previousSource: historyEntry.previousSource,
          newSource: historyEntry.newSource,
          reason: 'Admin updated verification',
          verifiedByName: verifiedBy?.userName,
          verifiedByRole: verifiedBy?.role
        }
      });

      await verification.save();

      logger.info('✅ [BULK STORE] Updated existing verification with history', {
        userId,
        type,
        verificationId: verification._id,
        previousSource: historyEntry.previousSource,
        newSource: historyEntry.newSource,
        historyCount: verification.updateHistory.length
      });

    } else {
      // ===== NO EXISTING VERIFICATION - CREATE NEW =====
      
      logger.info('📝 [BULK STORE] Creating new verification record', {
        userId,
        type,
        verificationSource: verificationSource || 'admin_manual'
      });

      // Create verification record
      const verificationData = {
        userId,
        type,
        status: status || 'verified',
        provider: provider || 'admin_manual',
        verificationSource: verificationSource || 'admin_manual',
        verifiedBy: verifiedBy,
        verifiedAt: verifiedAt ? new Date(verifiedAt) : new Date(),
        consent: consent || {
          given: true,
          givenAt: new Date(),
          consentVersion: 'v1.0',
          consentText: `Document verified by ${verificationSource || 'admin'} - ${type} verification`
        },
        auditLog: [{
          action: 'verified',
          performedBy: verifiedBy?.userId || 'system',
          performedAt: new Date(),
          metadata: { 
            source: 'bulk_store',
            verificationSource: verificationSource || 'admin_manual',
            verifiedByName: verifiedBy?.userName,
            verifiedByRole: verifiedBy?.role
          }
        }],
        updateHistory: [] // Initialize empty history array
      };

      // Set masked value based on type
      if (type === 'aadhaar') {
        verificationData.maskedAadhaar = maskedValue;
      } else if (type === 'pan') {
        verificationData.maskedPAN = maskedValue;
      }

      verification = new Verification(verificationData);
      await verification.save();

      logger.info('✅ [BULK STORE] Created new verification', {
        userId,
        type,
        verificationId: verification._id,
        source: verification.verificationSource
      });
    }

    // Update user profile in user-service
    try {
      const userServiceUrl = process.env.USER_SERVICE_URL || 'http://localhost:4002';
      const updateField = type === 'aadhaar' ? 'isAadhaarVerified' : 'isPANVerified';
      const updateData = {
        [updateField]: true,
        [`${type}VerifiedAt`]: new Date().toISOString()
      };

      await axios.patch(
        `${userServiceUrl}/api/v1/profiles/${userId}/verification/${type}`,
        updateData,
        {
          headers: {
            'X-Service-Auth': process.env.SERVICE_AUTH_TOKEN,
            'X-Service-Name': 'verification-service',
            'X-User-Id': userId,
            'Content-Type': 'application/json'
          }
        }
      );

      logger.info(`✅ [BULK STORE] Updated user profile for ${userId}`, { type, updateField, isUpdate });
    } catch (profileError) {
      logger.error(`⚠️ [BULK STORE] Failed to update user profile for ${userId}`, {
        error: profileError.message,
        type
      });
      // Don't fail the request if profile update fails
    }

    // Build response with update information
    const responseData = {
      verificationId: verification._id,
      userId,
      type,
      maskedValue,
      status: verification.status,
      verifiedAt: verification.verifiedAt,
      source: verification.verificationSource,
      isUpdate: isUpdate
    };

    // Add previous info if this was an update
    if (isUpdate && verification.updateHistory.length > 0) {
      const latestHistory = verification.updateHistory[verification.updateHistory.length - 1];
      responseData.previousSource = latestHistory.previousSource;
      responseData.previousMaskedValue = latestHistory.previousMaskedValue;
      responseData.historyCount = verification.updateHistory.length;
    }

    const message = isUpdate 
      ? `Verification data updated successfully (previous: ${responseData.previousSource})`
      : 'Verification data stored successfully';

    res.json(successResponse(responseData, message));

  } catch (error) {
    // Handle duplicate key error (shouldn't happen with findOne + update, but just in case)
    if (error.code === 11000) {
      logger.error('❌ [BULK STORE] Duplicate verification detected', {
        userId: req.body.userId,
        type: req.body.type,
        error: error.message
      });
      return res.status(409).json(errorResponse(
        'Verification already exists for this user and type',
        'A verification record already exists. This should not happen - please contact support.'
      ));
    }

    logger.error('❌ [BULK STORE] Error storing verification data', {
      error: error.message,
      stack: error.stack,
      userId: req.body.userId,
      type: req.body.type
    });
    res.status(500).json(errorResponse(
      'Failed to store verification data',
      error.message
    ));
  }
});

module.exports = router;
