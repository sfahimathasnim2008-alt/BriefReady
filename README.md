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

## F6 saved projects

All five routes require an F5 bearer token. POST and PUT take
`Content-Type: application/json` and exactly `{"brief": ..., "questions": [...]}`.
The backend runs F3 brief normalization and saves all question cards in order.
Each card takes `id`, `requirement_ids`, `question`, `source`, and `selected`.
Use an empty array before generating questions. Linked IDs must name current
unclear or missing requirements. Manual cards can have an empty link list.

| Method and route | Success body |
| --- | --- |
| `POST /api/projects` | 201 with the full project |
| `GET /api/projects` | 200 with `{"projects": [...]}`, newest update first |
| `GET /api/projects/{id}` | 200 with the full project |
| `PUT /api/projects/{id}` | 200 with the replacement project and its original ID and creation time |
| `DELETE /api/projects/{id}` | 200 with `{"message":"Project deleted successfully."}` |

Full projects contain `id`, `brief`, `questions`, `created_at`, and `updated_at`.
List summaries contain `id`, `project_title`, `created_at`, and `updated_at`.
Flask generates opaque IDs and UTC timestamps. Errors contain an `error` string.
Invalid input returns 400, absent and other-account projects return 404, oversize
saves return 413, and unavailable storage returns 503. F5 authentication
continues to add its existing `code` field to authentication errors.

The normalized brief and questions can occupy at most **1,000,000 bytes** as
compact UTF-8 JSON. The HTTP request ceiling is **4 MiB**, including JSON
formatting and escapes. Firestore stores the payload as a bytes field in one
document with its summary metadata. The normalized limit leaves space for that
metadata and the document path under Firestore's document and field limits.
[Firestore usage and limits](https://firebase.google.com/docs/firestore/quotas)

### Live Firestore configuration

1. Install `backend/requirements.txt` and set `FIREBASE_PROJECT_ID=briefready-963b9`.
   Leave `FIRESTORE_EMULATOR_HOST` and `FIREBASE_AUTH_EMULATOR_HOST` unset for
   connections to the default database.
2. Give the Flask runtime identity Firestore read/write access, for example
   `roles/datastore.user` on the project. Locally, sign in as an authorized
   Google Cloud identity with `gcloud auth application-default login`.
   If the SDK requires a quota project, use
   `gcloud auth application-default set-quota-project briefready-963b9` with an
   identity that has `serviceusage.services.use` there. For hosting, use an
   attached service account or federated ADC supported by the host. If the
   runtime already uses an authorized ADC configuration file, keep it outside
   the repository and set `GOOGLE_APPLICATION_CREDENTIALS` to its path.
   [Application Default Credentials setup](https://cloud.google.com/docs/authentication/provide-credentials-adc)
3. Verify Firestore Security Rules deny direct browser reads and writes under
   `project_owners/{owner}/projects/{project}`, including through wildcard rules.
   The server client uses IAM and bypasses these rules. Flask scopes every
   project operation to the verified UID.
   [Firestore Security Rules](https://firebase.google.com/docs/firestore/security/get-started)
4. After configuring live access, use two authorized test accounts to verify the
   bakery example. Account A creates, reopens, updates and deletes it. Account B
   sees only its own list and gets 404 when it tries to open, replace or delete
   A's project. Run this against the existing Spark default database.

Run backend tests with `python -m unittest discover` and the existing browser
logic tests with `node --test tests/test_frontend_*.mjs`. F6 tests use mocked
Firebase verification and isolated storage.
