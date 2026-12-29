# BriefReady

AI-powered project requirement clarification
platform for freelancers and clients.

## Technology Stack

- Frontend - HTML, CSS, JavaScript
- Backend - Python Flask
- Database - Firebase Firestore
- AI - OpenAI GPT-5.4 mini
- Deployment - Render

## Development Status

Phase 0 - Project Setup

## F5 backend authentication

Set `FIREBASE_PROJECT_ID=briefready-963b9` in the backend environment and leave
`FIREBASE_AUTH_EMULATOR_HOST` unset. A dedicated, named Firebase Admin app uses
Google Auth's `AnonymousCredentials` for public-certificate ID token
verification. This path needs neither Application Default Credentials (ADC)
nor a service-account key. Each protected endpoint still requires a valid
Firebase ID token. Use a separate authenticated Firebase app for Firestore or
privileged Admin operations.

This configuration is verified offline with Firebase Admin Python 7.8.0. The
app initializer accepts the Google Auth credential object. A version-specific
adapter keeps unusable certificate responses out of the SDK cache and
preserves its 10-second request timeout and token verifier. A later
verification can fetch fresh certificates after an upstream failure. Concurrent
requests on a cold or expired cache can still make separate upstream
certificate requests. Review the private transport hook and rerun the SDK-path
tests before upgrading Firebase Admin.

Before deploying, test with an authorized Firebase client and a real ID token
from the configured project. Confirm `/api/auth/me` returns the expected
identity and the browser sends bearer tokens to all protected APIs over HTTPS.
Test expired and other-project tokens, and confirm the client handles
`AUTH_UNAVAILABLE` as a service failure. The host needs outbound HTTPS to
Google's Firebase signing-certificate endpoint. The public
`/api/health` route checks Flask availability only. Keep bearer tokens out of
application and proxy logs.

Verification uses `check_revoked=False`. A previously issued token can remain
valid until it expires, typically within one hour, after sign-out, refresh-token
revocation, or account disablement or deletion. Immediate revocation checks
require a privileged Firebase client and a user lookup.
