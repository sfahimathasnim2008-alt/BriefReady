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

F1–F8 are integrated. F9 covers final integration and deployment verification.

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

## F7 client sharing links

In **Saved Projects**, choose **Share** on a saved project, then **Generate
Share Link** and **Copy Link**. The link opens a standalone page without a
Firebase login. It shows the project title and selected question text, in the
saved order. It supports both themes and shows an empty state when nothing is
selected. Further saves update what the link shows.

A link expires seven days after generation. Each project has one current link.
**Replace Link** revokes the previous link and generates a new one. **Revoke
Link** disables the current link immediately for new requests. Deleting the
project also disables the link.

### API contract

| Method and route | Authentication | Success |
| --- | --- | --- |
| `GET /api/projects/{id}/share` | F5 bearer token for project owner | `200 {"status":"active","expires_at":"2026-12-31T10:00:00.000000Z"}` |
| `POST /api/projects/{id}/share` | F5 bearer token for project owner | `201` with the same fields and the newly generated `token` |
| `DELETE /api/projects/{id}/share` | F5 bearer token for project owner | `200` with status and expiration after revocation |
| `GET /share` | Public | `200` with the client page |
| `POST /api/shared-projects/resolve` | Public | `200 {"project_title":"Bakery website","questions":["When should the website launch?"]}` |

The management routes take no request body. Status is `inactive`, `active`,
`expired`, or `revoked`. An inactive project has `expires_at: null`.
The existing F5 authentication errors still apply. A missing, malformed, or
other-account project ID returns `404 {"error":"Project not found."}`.
Storage unavailability returns `503 {"error":"Project storage unavailable."}`.

A generated client URL has the form `/share#<token>`. The page exchanges the
fragment by sending `Content-Type: application/json` and exactly
`{"token":"<43-character URL-safe token>"}` to the public resolve endpoint.
The endpoint accepts a body of up to 1 KiB. A malformed or unknown link
returns `404` with code `SHARE_INVALID`. Expired links return `410` with
`SHARE_EXPIRED`, and rotated, revoked, or deleted-project links return `410`
with `SHARE_REVOKED`. These errors include a human-readable `error` field.
The public response contains only the title and an array of question strings.

### Privacy and storage

Each token has 256 bits of randomness. Firestore stores its SHA-256 digest,
an internal project reference, and project-side link status. The raw token is
returned to the owner only on generation and remains available for copying
until the dialog closes. If the original link is lost, replace it. Anyone with
the current link can read the shared content. Revocation cannot recover
content already viewed or copied.

The fragment stays out of HTTP request URLs. Serve the application over HTTPS
and keep request bodies, response bodies, authorization headers, and client
URLs out of proxy, application, and analytics logs. Share API responses use
`Cache-Control: no-store`. The public page sets a no-referrer policy.

Use the existing Firestore ADC setup. Verify Security Rules deny browser
access to both `project_share_links/{digest}` and the existing owner paths.
Firestore retains the hash lookup documents so it can distinguish revoked and
expired links from unknown links. There is no automatic cleanup or paid TTL
feature. Only the current project version determines the public response.

### Live browser smoke test

1. Start Flask from the F7 worktree with the existing environment and ADC.
   Set `FIREBASE_PROJECT_ID=briefready-963b9`. For example, run
   `python -m flask --app backend.app run --host 127.0.0.1 --port 8010`.
2. In a test account, save a project with both selected and unselected
   questions. Use **Share**, generate a link, and copy it. Open it in a private
   browser window. Check that only the title and selected question text
   appear, including on mobile and in both themes.
3. Update the saved selection and reload the public page. Replace the link
   and verify the original shows as revoked. Open the replacement, then revoke
   it and reload. Check a link with no selected questions as well.
4. Switch owner accounts during a pending action and verify the old account's
   sharing dialog and link are cleared. Automated tests cover the seven-day
   expiry boundary without writing live data or changing the clock.

## F8 client responses and owner approval

The existing F7 link opens an editable form. Clients can answer any subset of
the selected questions without signing in. Blank answers create no review
items. Separate submissions with identical nonblank answers on the same link
and form revision return the original receipt. The saved brief stays unchanged
until its owner accepts an edited proposal.

In **Saved Projects → View Client Responses**, the owner sees the question,
exact client answer, requirement text as it appeared at submission, and the
review status. The review counts are per answer. **Accept and Apply** changes
only the linked requirements whose proposal fields are nonblank. Existing
requirement categories stay as they are, including `unclear` and `missing`.
Unlinked manual answers can be acknowledged without editing the brief.
**Reject** records the decision and leaves the brief unchanged. An outdated
answer can still be rejected. Ask the client for a fresh response before
accepting a replacement. The original analysis and reviewed answer history
remain available.

### F8 API

All bodies use JSON. Public calls send the token in the body. Owner calls
require the existing F5 bearer token.

| Method and route | Request | Success |
| --- | --- | --- |
| `POST /api/shared-projects/response-form` | `{"token":"<F7 token>"}` | `200` with `project_title`, `revision`, and `questions` as an array of `{id,question}` |
| `POST /api/shared-projects/responses` | `{"token":"<F7 token>","revision":"<form revision>","answers":[{"question_id":"<form question ID>","answer":"Friday, if confirmed."}]}` | `201` with `id`, `created_at`, and `duplicate:false`. An identical retry returns `200` with the same receipt and `duplicate:true`. |
| `GET /api/projects/{id}/responses` | Optional `?after=<next_cursor>` | `200` with `responses`, `counts`, and `next_cursor` |
| `PUT /api/projects/{id}/responses/{response_id}/answers/{question_id}` | `{"decision":"accepted","changes":[{"requirement_id":"req-2","requirement":"Confirm the proposed Friday launch."}]}` | `200` with `status`, `counts`, and `project_updated_at` |

Responses list newest submissions first, in pages of up to 20. Pass
`next_cursor` to load the next page. A null cursor marks the last page.
Each response has `id`, `created_at`, and `answers`. Each answer has
`question_id`, `question`, `answer`, `requirements` (items with `id`
and `requirement`), `status`, `decided_at`, `changes`, and `stale`.
Statuses and count keys are `pending`, `accepted`, and `rejected`.
Rejection uses `{"decision":"rejected","changes":[]}`. Accepting an unlinked
answer uses `{"decision":"accepted","changes":[]}`. IDs and form revisions
are opaque strings. Timestamps are in UTC.

Submissions allow 1–50 entries, at least one nonblank, and up to 2,000
characters per answer. Proposed requirement text is also limited to 2,000
characters per change. The request caps are 1 KiB for form retrieval, 1 MiB
for submission, and 5 MiB for an owner decision. Response snapshots and review
history are capped at 800,000 bytes per submission, including reserved space
for decisions. For unusually long questions or many linked requirements,
submit a smaller batch. A single question whose snapshot exceeds the limit
must be shortened by its owner. F6's saved brief size limit remains in force.

Errors include `error` and may include `code`. Invalid input returns `400`.
Invalid links return `404 SHARE_INVALID`. Expired or revoked links return
`410 SHARE_EXPIRED` or `410 SHARE_REVOKED`. Owner lookups return `404` for
missing or other-account projects and response IDs. Stale forms and stale or
already-reviewed decisions return `409 RESPONSE_STALE`. Oversized payloads
return `413`, unavailable storage returns `503`, and owner routes preserve
F5 authentication errors. All F8 responses use `Cache-Control: no-store`.

The F6 project PUT accepts an optional `If-Match` with the quoted saved
`updated_at`. The browser sends it for saves and renames. A mismatch returns
`409 PROJECT_STALE`. Older callers can still omit the header. A clean open
editor refreshes after approval. If it has unsaved edits, those edits remain
in the editor and the owner is asked to reopen before saving.

### Live browser testing

1. Start Flask from the F8 worktree with the existing virtual environment and
   Firestore ADC. Set `FIREBASE_PROJECT_ID=briefready-963b9` and run
   `python -m flask --app backend.app run --host 127.0.0.1 --port 8012`.
   Verify Firestore Security Rules deny direct browser access to
   `project_owners/{owner}/projects/{project}/client_responses/{response}`
   along with the existing private paths.
2. Save a test project with both selected and unselected questions, including
   a selected manual question. Open its share link in a private window, submit
   one answer, and check that blank fields and unselected questions are absent
   from the owner's response list.
3. Open **View Client Responses** as the owner. Edit a proposal, accept it,
   and verify only that linked requirement changed. Reject another answer and
   verify the brief stayed unchanged. Repeat with a draft open and verify it
   stays visible when the saved brief changes.
4. Save a new version of a project with a pending answer and verify stale
   approval is blocked. Check a second account cannot open the response list.
   Verify the form and review dialog on mobile and in both themes.

F8 requires no new paid features. Review records remain in a project
subcollection for history, and the API stops serving them when a project is
deleted. There is no automatic Firestore cleanup of deleted-project
subcollections. Keep token and answer bodies out of proxy or analytics logs.

## F9 deployment checks

- Run the Flask app as `backend.app:app` behind a production WSGI server and
  HTTPS. The development command is for localhost. The repository does not
  currently configure a production WSGI dependency or a host start command.
  For a Render deployment, install a pinned Gunicorn version alongside
  `backend/requirements.txt` and set the start command to
  `gunicorn --bind 0.0.0.0:$PORT backend.app:app`. Use `/api/health`
  for process health and verify Firebase and Firestore separately.
  [Render Flask deployment guide](https://render.com/docs/deploy-flask)
- Set `FIREBASE_PROJECT_ID=briefready-963b9` on the host and leave both
  emulator variables unset. Supply authorized ADC through the hosting
  environment. Keep credential files and secrets outside the repository.
  Verify that the configured identity can read and write the default Firestore
  database and that browser access to the project, share lookup, and response
  paths is denied by Security Rules.
  [Application Default Credentials](https://cloud.google.com/docs/authentication/provide-credentials-adc)
  [Firestore Security Rules](https://firebase.google.com/docs/firestore/security/get-started)
- Confirm Firebase email/password registration, login and session restoration
  on the deployed origin. The Firebase web configuration identifies the
  Firebase project. Firestore access depends on IAM, Security Rules and the
  server's owner checks.
  [Firebase API keys](https://firebase.google.com/docs/projects/api-keys)
- Generate share links on the HTTPS origin that clients will open. The link
  uses that origin and keeps the token in the fragment. Confirm the proxy
  forwards `/share` and same-origin `/api/` requests and omits credentials,
  request bodies and response bodies from logs.
- Confirm the default descending `created_at` index is available for
  `client_responses`. F9 uses the default descending document ID tie-breaker
  to page through responses with equal timestamps.
  [Firestore index ordering](https://firebase.google.com/docs/firestore/query-data/index-overview)
- Run WebLLM on a supported browser with WebGPU using representative website,
  commerce, mobile, management and IoT requests. Compare the output with the
  submitted text and check that uncertainty, negation and missing details are
  preserved. Also test a device without WebGPU to confirm fallback remains
  available. Browser fixtures verify the integration with a deterministic
  model response. They cannot measure the actual model's accuracy.
