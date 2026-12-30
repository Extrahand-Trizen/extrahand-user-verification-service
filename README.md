# ExtraHand User Verification Service

This Node.js service runs identity, business and email checks for ExtraHand. It stores verification results in MongoDB, coordinates multi-step Aadhaar sessions and communicates with the user service to update profiles. The default HTTP port is **4004**.

[Quick start](#quick-start) | [Architecture](#architecture) | [Configuration](#configuration) | [API reference](#api-reference) | [Cashfree account change](#cashfree-account-change) | [Operations](#operations)

## Quick start

Use Node.js 18 or newer, npm and a local MongoDB instance. Run commands from this service directory. For an isolated development checkout, create a local `.env` using the following example. Preserve any existing deployment settings separately. Never commit credentials.

```dotenv
NODE_ENV=development
PORT=4004
MONGODB_URI=mongodb://127.0.0.1:27017/extrahand_verifications_dev
MONGODB_DB=extrahand_verifications_dev
SERVICE_AUTH_TOKEN=local-only-replace-me
AADHAAR_HASH_PEPPER=local-only-stable-pepper
USER_SERVICE_URL=http://localhost:4001
EMAIL_SERVICE_URL=http://localhost:4007
VERIFICATION_PROVIDER=mock
VERIFICATION_TEST_MODE=true
CASHFREE_ENV=sandbox
CASHFREE_CLIENT_ID=local-placeholder
CASHFREE_CLIENT_SECRET=local-placeholder
```

```sh
npm ci
npm run dev
```

In another terminal, check the running process and available features.

```sh
curl.exe http://localhost:4004/health
curl.exe http://localhost:4004/api/v1/verification/features
```

Use `curl` on Linux or macOS. Expect `mongodb: "connected"` before testing database-backed flows. Startup permits an omitted MongoDB URI, so HTTP 200 alone does not establish database readiness.

**Mock coverage is partial.** Startup validates both Cashfree fields even with the mock provider. Test mode selects mock provider methods and Smart OCR fixtures. DigiLocker uses its own HTTP client. Email, profile updates and vault operations also have separate dependencies. For real sandbox checks, set `VERIFICATION_PROVIDER=cashfree`, `VERIFICATION_TEST_MODE=false`, supply sandbox credentials and configure the relevant integrations. Restart after configuration changes.

## Architecture

```mermaid
flowchart LR
    Client[Web or mobile] --> Gateway[API gateway]
    Gateway -->|Service token and user ID| API[Express verification API]
    User[User service] -->|Business checks| API
    API -->|Profile reads and updates| User
    API --> Email[Email service]
    API --> Factory[Provider factory]
    Factory --> Mock[Local mock]
    Factory --> CF[Cashfree verification APIs]
    API --> DL[DigiLocker client]
    DL --> CF
    CF -->|Signed DigiLocker webhook| API
    API --> OCR[OCR sessions]
    OCR --> Smart[Smart OCR client]
    Smart --> CF
    OCR --> Vault[Private S3-compatible vault]
    API --> DB[(MongoDB)]
    OCR --> DB
    Jobs[OCR background jobs] --> DB
    Jobs --> Vault
```

### Where to change the code

| Responsibility | Entry points |
| --- | --- |
| Load environment, connect MongoDB, listen and shut down | [server.js](server.js), [mongo.js](mongo.js) |
| HTTP middleware, route mounts, health and job startup | [app.js](app.js), [service authentication](middleware/serviceAuth.js) |
| Request validation, feature checks and response mapping | [verification routes](routes/verification.js), [email routes](routes/emailVerification.js), [OCR routes](routes/ocrAadhaar.js) |
| Choose a provider and implement provider methods | [factory](services/providerFactory.js), [interface](services/providers/BaseProvider.js), [Cashfree](services/providers/CashfreeProvider.js), [mock](services/providers/MockProvider.js) |
| Create DigiLocker URLs and complete sessions | [client](services/digilockerService.js), [webhook](routes/webhooks.js), [completion](services/digilockerCompletionService.js) |
| Process OCR uploads and decisions | [sessions](services/ocrSessionService.js), [Smart OCR](services/smartOcrService.js), [validation](services/ocrValidationService.js), [finalization](services/finalizeOcrSession.js) |
| Profile and email integrations | [user client](services/userService.js), [email client](services/emailServiceClient.js) |
| Protect identifiers and logs | [Aadhaar fingerprint](utils/aadhaarHash.js), [masking](utils/masking.js), [log redaction](utils/loggerRedaction.js) |

### Persistence and state

- [Verification](models/Verification.js) stores the result by user and verification type. A unique index on `{ userId, type }` allows one record per pair. Valid statuses are `pending`, `otp_sent`, `otp_verified`, `under_review`, `verified`, `failed` and `expired`. A retry must account for the existing record.
- [KycSession](models/KycSession.js) tracks individual DigiLocker and Aadhaar OCR attempts, provider references, completion source and OCR visibility or purge times. Session statuses include `pending`, `under_review`, `verified`, `failed`, `expired` and `cancelled`. Use the session's `verification_id` for follow-up requests.
- [Vault storage](services/kycVaultStorage.js) handles OCR images. Keep the bucket private. Use the status API for user-facing decisions because an internal OCR outcome can precede its release to the user.

## Configuration

[Environment validation](config/env.js) defines startup requirements and defaults. Some modules also read `process.env` directly. [server.js](server.js) loads the service-local `.env` with dotenv. Existing process variables take precedence.

| Setting | Purpose and defaults |
| --- | --- |
| `NODE_ENV`, `PORT`, `LOG_LEVEL` | Default to `development`, `4004`, `info`. Use `npm start` with the deployment environment set. |
| `MONGODB_URI`, `MONGODB_DB` | Connection URI and explicit database name. The database defaults to `extrahand_verifications`. |
| `SERVICE_AUTH_TOKEN` | Required shared secret for trusted callers. Keep it server-side. |
| `AADHAAR_HASH_PEPPER` | Stable secret for Aadhaar fingerprints. The helper falls back to the service token. Changing the effective pepper can break comparisons with stored hashes. |
| `USER_SERVICE_URL`, `EMAIL_SERVICE_URL` | Set reachable base URLs for profile operations and email delivery. Callers use `VERIFICATION_SERVICE_URL` to reach this service. |
| `VERIFICATION_PROVIDER`, `VERIFICATION_TEST_MODE` | Defaults are `cashfree` and `false`. Mock is blocked in production. Signzy and Karza are stubs. |
| `CASHFREE_ENV` | Selects `sandbox` (default) or `production` independently of `NODE_ENV`. |
| `CASHFREE_CLIENT_ID`, `CASHFREE_CLIENT_SECRET` | Required verification API credentials. The secret also validates DigiLocker callbacks. |
| `CASHFREE_SANDBOX_URL`, `CASHFREE_PRODUCTION_URL` | Default to `https://sandbox.cashfree.com/verification` and `https://api.cashfree.com/verification`. |
| `DIGILOCKER_REDIRECT_URL` | Frontend return URL after consent. A request-supplied `redirectUrl` or `redirect_url` takes precedence. Restrict overrides to trusted destinations upstream. |
| `CORS_ORIGIN` | Comma-separated origins added to the built-in list. |
| `RATE_LIMIT_WINDOW_MS`, `RATE_LIMIT_MAX_REQUESTS` | General API limiter defaults to 100 requests per 900000 ms (15 minutes). |

### Feature switches

Use lowercase `true` or `false`. Check the running service with `GET /api/v1/verification/features`. These defaults come from the route code. A flag alone cannot establish provider access.

| Default | Variables |
| --- | --- |
| Enabled | `FEATURE_AADHAAR`, `FEATURE_GSTIN`, `FEATURE_DRIVING_LICENSE` |
| Disabled | `FEATURE_AADHAAR_OCR`, `FEATURE_PAN`, `FEATURE_BANK` |
| Disabled and incomplete with Cashfree | `FEATURE_FACE`, `FEATURE_LIVENESS`. The Cashfree adapter lacks implementations for these methods. |

### OCR setup and background processing

Set `FEATURE_AADHAAR_OCR=true` and configure [vault access](config/kycVault.config.js) with `KYC_VAULT_ENDPOINT`, `KYC_VAULT_PORT`, `KYC_VAULT_USE_SSL`, `KYC_VAULT_BUCKET_NAME`, `KYC_VAULT_REGION`, `KYC_VAULT_ACCESS_KEY` and `KYC_VAULT_SECRET_KEY`. Use TLS and credentials scoped to the private bucket in production.

- The [OCR limiter](middleware/ocrRateLimit.js) checks daily session counts across the OCR router. `OCR_RATE_LIMIT_PER_DAY` defaults to 5. `CASHFREE_OCR_TIMEOUT_MS` defaults to 90000.
- [Review settings](config/ocrReview.config.js) default to a 5–10 minute success delay, a 5–15 minute failure delay and a 24-hour session lifetime. The retention settings default to 12 hours for successful uploads and 20 days for cancelled sessions.
- [Jobs](jobs/index.js) start inside each OCR-enabled process. Review visibility and image purge run every 5 minutes by default, reconciliation every 15 minutes. Check scheduled purge and actual deletion timestamps when investigating retention. Multiple replicas can run these timers concurrently.

## API reference

The paths below are relative to **`/api/v1/verification`**. These are the service's internal contracts. The gateway authenticates application requests and may expose a subset. Keep the service on a trusted network.

- `GET /health` and `GET /api/v1/verification/features` are accessible directly without service authentication.
- For protected calls, send `X-Service-Auth` matching `SERVICE_AUTH_TOKEN` and `X-User-Id` from the authenticated identity. `X-Service-Name` identifies the caller. Authorize the target user or admin operation before forwarding a request.
- Use JSON unless uploading OCR files. The JSON body limit is 10 MB. Most success responses use `success`, `data` and `message`. Check the returned verification status before treating a request as approved.
- The Cashfree webhook has its own signature check and absolute path, described below.

### Aadhaar and general status

| Method and path | Input or purpose |
| --- | --- |
| `GET /features` | Feature switches |
| `GET /status/:userId` | Verification status for the specified user |
| `GET /badge/:userId` | Verification badge |
| `POST /aadhaar/digilocker/initiate` | `mobileNumber` or `aadhaarNumber`, `consentGiven: true`, optional `redirectUrl` when a default exists |
| `GET /aadhaar/digilocker/status` | Query parameter `verification_id` |
| `POST /aadhaar/digilocker/complete` | JSON field `verification_id` after the user returns |
| `POST /aadhaar/otp/generate` | `aadhaarNumber`. Retain the returned `refId` as a string. |
| `POST /aadhaar/otp/verify` | `refId`, `otp`, optional `aadhaarNumber` |
| `POST /aadhaar/verify` | Direct JSON document submission with `aadhaarNumber`, `aadhaarFrontImage` and `aadhaarBackImage` as image strings |
| `POST /aadhaar/ocr/initiate` | `consentGiven: true`. Save the session ID. |
| `POST /aadhaar/ocr/front` | Multipart fields `verification_id` and `file` (image, up to 5 MiB) |
| `POST /aadhaar/ocr/back` | Same multipart fields and session ID, with the reverse image |
| `GET /aadhaar/ocr/status` | Pass `verification_id` in the query string to check the session |
| `POST /aadhaar/ocr/cancel` | JSON field `verification_id` |

### DigiLocker integration example

This server-side Node.js example uses the caller's environment. Supply the authenticated user ID and mobile number only after collecting consent. Configure the return URL on the verification service.

```js
async function startDigiLocker(userId, mobileNumber) {
  const url = new URL(
    '/api/v1/verification/aadhaar/digilocker/initiate',
    process.env.VERIFICATION_SERVICE_URL
  );
  const response = await fetch(url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-Service-Auth': process.env.SERVICE_AUTH_TOKEN,
      'X-User-Id': userId,
      'X-Service-Name': 'extrahand-user-service'
    },
    body: JSON.stringify({ mobileNumber, consentGiven: true })
  });
  const result = await response.json();
  if (!response.ok || !result.success) {
    throw new Error(result.code || 'DigiLocker initiation failed');
  }
  return result.data;
}
```

1. Save `data.verification_id` against the authenticated user. Open `data.url` before `data.urlExpiresAt`. The initial status is `PENDING`.
2. After the frontend redirect, call the status or completion endpoint with that ID. The redirect alone does not prove verification.
3. Cashfree can also send `POST /api/v1/webhooks/cashfree/digilocker`. Preserve the raw JSON body and the `x-webhook-timestamp` and `x-webhook-signature` headers through any proxy. [app.js](app.js) mounts the raw parser before the general JSON parser.
4. The webhook handler checks the signature with the Cashfree client secret and tracks duplicate events by verification ID, event type and event time. Success triggers the shared completion service. The handler also processes expiry, denial and failure events. The webhook can arrive before the app callback.

### Business, email and administrative routes

For rows with `consent`, send an object such as `{"given":true,"version":"v1.0"}` only after obtaining consent.

| Method and path | Input or purpose |
| --- | --- |
| `POST /pan/verify` | `panNumber`, optional `name`, `consent` |
| `POST /gstin/verify` | `gstin`, optional `businessName`, `consent` |
| `POST /bank/verify` | `accountNumber`, `ifsc`, optional `accountHolderName`, `consent` |
| `POST /driving-license/verify` | `drivingLicenseNumber`, `dateOfBirth` in `YYYY-MM-DD` format |
| `POST /email/initiate` | `email`, `consentGiven: true` |
| `POST /email/verify` | `otp` and optional `verificationId` from initiation |
| `POST /email/resend` | Authenticated user ID in header |
| `GET /email/status/:userId` | Email verification status |
| `POST /bulk-store` | Trusted administrative write for one record. Supply `userId`, `type` (`aadhaar` or `pan`), `maskedValue` and relevant status, source and reviewer metadata. |
| `POST /face/match` | Incomplete provider support. Accepts `selfieImage`, `documentImage`, `consent`. |
| `POST /face/liveness` | Incomplete provider support. Accepts `videoData` or `verificationId`, plus `consent`. |

## Cashfree account change

For a production-to-production switch with the same endpoints, change **`CASHFREE_CLIENT_ID` and `CASHFREE_CLIENT_SECRET` together** on this service. The user service can keep its existing verification URL and service token. Existing MongoDB records do not need to be rewritten for credential rotation.

1. Confirm the new account has access to each enabled verification product. Check any account-specific IP restrictions, allowed redirects and available credits.
2. Configure the new account's DigiLocker webhook to reach `https://<public-host>/api/v1/webhooks/cashfree/digilocker`. Verify the public routing separately from the frontend return URL.
3. Let pending sessions finish where possible. The handler reads a single client secret, so callbacks signed with the previous secret can fail after the switch. Provider references may also be account-specific.
4. Update the deployed runtime secrets, confirm `CASHFREE_ENV=production`, `VERIFICATION_PROVIDER=cashfree` and `VERIFICATION_TEST_MODE=false`, then restart every replica. Keep the previous credential pair available securely for rollback.
5. Check health and features, then run authorized end-to-end checks for enabled products. Confirm webhook receipt, session completion, stored results and profile updates. Health reports client initialization without authenticating to Cashfree.
6. If the switch fails, restore the previous credential pair and webhook routing, restart and review sessions created during the switch before retrying.

## Operations

### Tests and deployment

```sh
node --test "tests/*.test.js"
npm start
```

The test command targets the flat [tests directory](tests) and was checked on Node 22. Run it separately from service startup. The suite covers hashing, logging, GSTIN, user-service behavior, OCR validation, visibility and image cleanup. Live provider access and callback delivery require separate integration checks.

The [Dockerfile](Dockerfile) runs Node as a non-root user and probes port 4004 at `/health`. [CapRover](captain-definition) uses this Dockerfile. Build from a clean checkout without local secrets because the build copies the project directory. Inject secrets at runtime and keep the container health probe aligned with `PORT`.

### Troubleshooting

| Symptom | First checks |
| --- | --- |
| Health returns 503 or `degraded` | Check database reachability, credentials and MongoDB connection state. |
| 401 with `MISSING_SERVICE_AUTH` or `INVALID_SERVICE_AUTH` | Compare the caller's configured service token and forwarded header with the deployed service configuration. |
| `FEATURE_DISABLED` or `FEATURE_NOT_ENABLED` | Check the running feature list and restart after changing flags. |
| 429 with `OCR_RATE_LIMIT` | Check sessions created since server-local midnight. The daily limit can also affect uploads and status calls. |
| DigiLocker remains pending | Trace the session ID through the redirect, webhook and completion handler. Check signature headers, raw body handling and account environment. |
| OCR result remains under review | Check the visibility timestamps, configured delays, reconciliation job and vault access. |
| Verified locally but profile unchanged | Check `USER_SERVICE_URL`, service authentication and the profile update response. |

Use masked identifiers and correlation IDs for diagnostics. Keep OTPs, document images, full identity numbers, service tokens and provider credentials out of logs, tickets and examples.

## License

ISC
