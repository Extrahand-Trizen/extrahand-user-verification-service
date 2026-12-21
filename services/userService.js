const axios = require('axios');
const logger = require('../config/logger');

function getServiceRequestErrorMessage(error) {
  if (error.response?.status === 401) {
    return 'User Service rejected service authentication; check X-Service-Auth and the shared SERVICE_AUTH_TOKEN';
  }
  if (error.response?.status === 403) {
    return 'User Service rejected SERVICE_AUTH_TOKEN; configure the same token in both services';
  }
  return error.response?.data?.message || error.response?.data?.error || error.message;
}

/**
 * User Service Client
 * Handles communication with the User Service to update user profiles
 */
class UserService {
  constructor() {
    this.baseURL = process.env.USER_SERVICE_URL || 'http://srv-captain--extrahand-user-service:4001';
    this.serviceAuthToken = process.env.SERVICE_AUTH_TOKEN;
    this.timeout = 10000; // 10 seconds
    
    if (!this.serviceAuthToken) {
      logger.warn('⚠️ SERVICE_AUTH_TOKEN not set - user service calls will fail');
    }
  }

  /**
   * Update user profile with Aadhaar verification status
   * @param {string} userId - User ID (uid)
   * @param {Object} verificationData - Verification data to update
   * @returns {Promise<Object>} Response from user service
   */
  async updateAadhaarVerificationStatus(userId, verificationData = {}) {
    const url = `${this.baseURL.replace(/\/+$/, '')}/api/v1/profiles/${encodeURIComponent(userId)}/verification/aadhaar`;
    const requestPayload = {
      ...verificationData,
      isAadhaarVerified: true,
      aadhaarVerifiedAt: verificationData.aadhaarVerifiedAt || new Date().toISOString(),
    };

    try {
      const serviceAuthToken = this.serviceAuthToken?.trim();
      if (!serviceAuthToken) {
        throw new Error('SERVICE_AUTH_TOKEN not configured');
      }

      logger.info('📞 [USER SERVICE] Calling User Service to update Aadhaar verification', {
        method: 'PATCH',
        fields: Object.keys(requestPayload),
      });

      // ✨ FIX: Use PATCH method (not PUT) for the verification endpoint
      const response = await axios.patch(
        url,
        requestPayload,
        {
          headers: {
            'Content-Type': 'application/json',
            'X-Service-Auth': serviceAuthToken,
            'X-Service-Name': 'verification-service',
            'X-User-Id': userId,
            // Add Authorization header with service token for service-to-service auth
            'Authorization': `Bearer ${this.serviceAuthToken}`
          },
          timeout: this.timeout
        }
      );

      const savedProfile = response.data?.profile;
      if (response.data?.success === false || savedProfile?.isAadhaarVerified !== true) {
        const errorMessage =
          response.data?.error || 'User Service did not confirm the Aadhaar verification update';
        logger.error('❌ [USER SERVICE] Aadhaar verification update was not confirmed', {
          status: response.status,
        });
        return {
          success: false,
          error: errorMessage,
          status: response.status,
        };
      }

      logger.info('✅ [USER SERVICE] User Service updated Aadhaar verification status', {
        status: response.status,
        isAadhaarVerified: savedProfile.isAadhaarVerified,
      });

      return {
        success: true,
        data: response.data
      };
    } catch (error) {
      logger.error('❌ [USER SERVICE] Failed to update User Service with Aadhaar verification', {
        status: error.response?.status,
      });

      return {
        success: false,
        error: getServiceRequestErrorMessage(error),
        status: error.response?.status
      };
    }
  }

  /**
   * Update user profile with PAN verification status
   * @param {string} userId - User ID (uid)
   * @param {Object} verificationData - Verification data to update
   * @returns {Promise<Object>} Response from user service
   */
  async updatePANVerificationStatus(userId, verificationData = {}) {
    try {
      if (!this.serviceAuthToken) {
        throw new Error('SERVICE_AUTH_TOKEN not configured');
      }

      const url = `${this.baseURL}/api/v1/profiles/${userId}/verification/pan`;

      const requestPayload = {
        isPANVerified: true,
        panVerifiedAt: new Date().toISOString(),
        ...verificationData
      };

      logger.info('📞 [USER SERVICE] Calling User Service to update PAN verification', {
        method: 'PATCH',
        fields: Object.keys(requestPayload)
      });

      const response = await axios.patch(
        url,
        requestPayload,
        {
          headers: {
            'Content-Type': 'application/json',
            'X-Service-Auth': this.serviceAuthToken,
            'X-Service-Name': 'verification-service',
            'X-User-Id': userId,
            'Authorization': `Bearer ${this.serviceAuthToken}`
          },
          timeout: this.timeout
        }
      );

      logger.info('✅ [USER SERVICE] User Service updated PAN verification status', {
        status: response.status
      });

      return {
        success: true,
        data: response.data
      };
    } catch (error) {
      logger.error('❌ [USER SERVICE] Failed to update User Service with PAN verification', {
        status: error.response?.status
      });

      return {
        success: false,
        error: error.message,
        status: error.response?.status
      };
    }
  }

  /**
   * Update user profile with Bank verification status
   * @param {string} userId - User ID (uid)
   * @param {Object} verificationData - Verification data to update
   * @returns {Promise<Object>} Response from user service
   */
  async updateBankVerificationStatus(userId, verificationData = {}) {
    try {
      if (!this.serviceAuthToken) {
        throw new Error('SERVICE_AUTH_TOKEN not configured');
      }

      const url = `${this.baseURL}/api/v1/profiles/${userId}/verification/bank`;
      
      const requestPayload = {
        isBankVerified: true,
        bankVerifiedAt: new Date().toISOString(),
        ...verificationData
      };
      
      logger.info('📞 [USER SERVICE] Calling User Service to update bank verification', {
        method: 'PATCH',
        fields: Object.keys(requestPayload)
      });

      const response = await axios.patch(
        url,
        requestPayload,
        {
          headers: {
            'Content-Type': 'application/json',
            'X-Service-Auth': this.serviceAuthToken,
            'X-Service-Name': 'verification-service',
            'X-User-Id': userId,
            'Authorization': `Bearer ${this.serviceAuthToken}`
          },
          timeout: this.timeout
        }
      );

      logger.info('✅ [USER SERVICE] User Service updated bank verification status', {
        status: response.status
      });

      return {
        success: true,
        data: response.data
      };
    } catch (error) {
      logger.error('❌ [USER SERVICE] Failed to update User Service with bank verification', {
        status: error.response?.status
      });

      return {
        success: false,
        error: error.message,
        status: error.response?.status
      };
    }
  }

  /**
   * Update user profile with Email verification status
   * @param {string} userId - User ID (uid)
   * @param {Object} verificationData - Verification data to update
   * @returns {Promise<Object>} Response from user service
   */
  async updateEmailVerificationStatus(userId, verificationData = {}) {
    try {
      if (!this.serviceAuthToken) {
        throw new Error('SERVICE_AUTH_TOKEN not configured');
      }

      const url = `${this.baseURL}/api/v1/profiles/${userId}/verification/email`;
      
      const requestPayload = {
        isEmailVerified: true,
        emailVerifiedAt: new Date().toISOString(),
        ...verificationData
      };
      
      logger.info('📞 [USER SERVICE] Calling User Service to update email verification', {
        method: 'PATCH',
        fields: Object.keys(requestPayload)
      });

      const response = await axios.patch(
        url,
        requestPayload,
        {
          headers: {
            'Content-Type': 'application/json',
            'X-Service-Auth': this.serviceAuthToken,
            'X-Service-Name': 'verification-service',
            'X-User-Id': userId,
            'Authorization': `Bearer ${this.serviceAuthToken}`
          },
          timeout: this.timeout
        }
      );

      logger.info('✅ [USER SERVICE] User Service updated email verification status', {
        status: response.status
      });

      return {
        success: true,
        data: response.data
      };
    } catch (error) {
      logger.error('❌ [USER SERVICE] Failed to update User Service with email verification', {
        status: error.response?.status
      });

      return {
        success: false,
        error: error.message,
        status: error.response?.status
      };
    }
  }

  /**
   * Update user profile with generic fields (fallback method)
   * @param {string} userId - User ID (uid)
   * @param {Object} updateData - Fields to update
   * @returns {Promise<Object>} Response from user service
   */
  async updateUserProfile(userId, updateData = {}) {
    try {
      if (!this.serviceAuthToken) {
        throw new Error('SERVICE_AUTH_TOKEN not configured');
      }

      const url = `${this.baseURL}/api/v1/profiles/${userId}`;
      
      logger.info('📞 [USER SERVICE] Calling User Service to update profile', {
        method: 'PATCH',
        fields: Object.keys(updateData)
      });

      const response = await axios.patch(
        url,
        updateData,
        {
          headers: {
            'Content-Type': 'application/json',
            'X-Service-Auth': this.serviceAuthToken,
            'X-Service-Name': 'verification-service',
            'X-User-Id': userId,
            'Authorization': `Bearer ${this.serviceAuthToken}`
          },
          timeout: this.timeout
        }
      );

      logger.info('✅ [USER SERVICE] User profile updated', {
        status: response.status
      });

      return {
        success: true,
        data: response.data
      };
    } catch (error) {
      logger.error('❌ [USER SERVICE] Failed to update user profile', {
        status: error.response?.status
      });

      return {
        success: false,
        error: error.message,
        status: error.response?.status
      };
    }
  }

  /**
   * Get user profile to check current verification status
   * @param {string} userId - User ID (uid)
   * @returns {Promise<Object>} User profile data
   */
  async getUserProfile(userId) {
    try {
      const serviceAuthToken = this.serviceAuthToken?.trim();
      if (!serviceAuthToken) {
        throw new Error('SERVICE_AUTH_TOKEN not configured');
      }

      const url = `${this.baseURL.replace(/\/+$/, '')}/api/v1/profiles/internal/${encodeURIComponent(userId)}`;
      
      const response = await axios.get(url, {
        headers: {
          'X-Service-Auth': serviceAuthToken,
          'X-Service-Name': 'verification-service',
          'X-User-Id': userId
        },
        timeout: this.timeout
      });

      return {
        success: true,
        data: response.data
      };
    } catch (error) {
      logger.error('❌ Failed to get user profile from User Service', {
        status: error.response?.status,
      });

      return {
        success: false,
        error: getServiceRequestErrorMessage(error),
        status: error.response?.status,
      };
    }
  }
}

module.exports = new UserService();
