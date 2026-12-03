# Worker provisioning (team owner)

## 1. Legacy credential revocation and rotation (before enabling cloud/staging)

Audit findings across Git history and live `ecorover-ai` Firebase RTDB:
- `d8c8b94:backend_ai/sync_env.py:18-21` contains an encrypted default Gemini key + SHA-256 bound to `ECOROVER_SECRET`.
- `71ed47a:cloudflare_worker/scripts/test-e2e.mjs:78` contained a literal `ECOROVER_SECRET`, and `71ed47a:cloudflare_worker/scripts/setup-firebase.mjs:95` printed `ECOROVER_SECRET` to terminal output.
- Live `ecorover-ai-default-rtdb.asia-southeast1.firebasedatabase.app` currently has root rules `{"rules": {".read": true, ".write": false}}`, making `/ai_key_pool` (35 AES-encrypted entries), `/users`, and `/admin_audit_logs` publicly readable without authentication.
- Production Worker `ecorover-ai-api` currently binds `ECOROVER_SECRET` and does not yet bind `SUPER_ADMIN_EMAIL` or `GEMINI_KEY_01..35`.

Owner actions required:
1. Revoke/delete the legacy Gemini key from `d8c8b94:backend_ai/sync_env.py` and rotate all 35 keys that were ever stored in publicly readable RTDB `ai_key_pool` or distributed to local `.env` files.
2. Delete `ECOROVER_SECRET` from Cloudflare Worker secrets once migrated off legacy routes.
3. Inspect archived terminal/CI/Worker logs and rotate any exposed credentials. The public Firebase Web SDK identifier in `frontend_web/config.js` is client config (not a server secret) — restrict its APIs and HTTP referrers in Google Cloud Console.
4. Keep existing production Firebase RTDB data intact during staging verification; only lock down production RTDB rules (`cloudflare_worker/database.rules.json` — default deny `.read: false, .write: false`) and purge legacy `/ai_key_pool` during the coordinated production cutover.

## 2. Separate staging environment (`ecorover-ai-api-staging`)

The repository defines `[env.staging]` in `cloudflare_worker/wrangler.toml` (`name = "ecorover-ai-api-staging"`, `WORKER_ENV = "staging"`, SQLite-backed Durable Object `AI_BUDGET = AiBudget`, compatible with Cloudflare Workers Free tier).

1. **Create a separate free Spark Firebase staging project** (e.g. `ecorover-ai-staging`) so existing production RTDB data is never touched:
   - Enable Firebase Authentication → Sign-in method → Google, and add `localhost` and `127.0.0.1` to Authorized Domains.
   - Create Realtime Database and apply `cloudflare_worker/database.rules.json` (`{ "rules": { ".read": false, ".write": false } }`).
   - Generate a Service Account JSON (store OUTSIDE the repo, never commit or paste into AI chat) with RTDB access and `firebaseauth.users.get` (`Identity Toolkit` `accounts:lookup`).
2. **Bind staging Cloudflare Secrets safely** (interactive hidden prompts or Cloudflare Dashboard → Workers & Pages → `ecorover-ai-api-staging` → Settings → Variables and Secrets; never pass secret values as CLI arguments or in AI chat):
   ```powershell
   cd D:\EcoRover-AI\cloudflare_worker
   npx wrangler secret put --env staging FIREBASE_PROJECT_ID
   npx wrangler secret put --env staging FIREBASE_DATABASE_URL
   npx wrangler secret put --env staging FIREBASE_CLIENT_EMAIL
   npx wrangler secret put --env staging FIREBASE_PRIVATE_KEY
   npx wrangler secret put --env staging SUPER_ADMIN_EMAIL
   # Bind 1..35 fresh Gemini API keys, each from a separate Google Cloud project:
   npx wrangler secret put --env staging GEMINI_KEY_01
   # Repeat through GEMINI_KEY_35 as needed
   ```
3. **Provision staging RTDB authorization nodes** (private RTDB console):
   - Have each test Google account sign into Cockpit once (receives `user` role), then promote operator/admin in `/admin` (or seed `/users/<uid>` with `status: "active"`, `role: "operator"` or `"admin"`).
   - Provision `ai_projects/GEMINI_KEY_01 = {"enabled":true,"project_id":"your-gcp-project-id","rpm":5,"rpd":20}` (use lower integer `rpm`/`rpd` if actual project/model quota is lower; all projects must comply with Google's quota and policies).
   - Provision `ai_members/<firebase-uid> = {"enabled":true,"alias":"GEMINI_KEY_01","session":"staging-mission-001","valid_after":0}`. Set the same mission ID on all accounts sharing its 200-call budget. Rotate mission IDs only at an authorized session boundary.
   - To revoke a member immediately: set `enabled: false`, set `valid_after` to the revocation Unix timestamp, and revoke refresh tokens in Firebase Auth.
4. **Deploy staging Worker and verify**:
   ```powershell
   cd D:\EcoRover-AI\cloudflare_worker
   npm run deploy:staging
   # Verify https://ecorover-ai-api-staging.lehung14122610.workers.dev/api/health
   ```
5. **Sync local backend, frontend and Cockpit to staging**:
   - In local gitignored `backend_ai/.env`, set:
     - `WORKER_URL=https://ecorover-ai-api-staging.lehung14122610.workers.dev`
     - `FIREBASE_WEB_CONFIG_FILE=<path-outside-repo-to-staging-firebase-web-config.json>` (public Firebase Web SDK JSON for `ecorover-ai-staging`)
   - Run `start_ai.bat`. `launcher.py` passes only these two non-secret settings to `frontend_web/dev-server.mjs`, which synchronizes `/config.js` so Cockpit, `/live`, `/admin`, and Backend AI (`:8000`) all target the same staging Worker and staging Firebase project.

## 3. Quota, admission and runtime contract

Project cooldowns and counters live atomically in the SQLite-backed Durable Object (`AiBudget`). An absent binding, role or membership fails closed. Conservative ceilings are 5 RPM and 20 RPD (Pacific day, `America/Los_Angeles`) per Google Cloud project, 200 calls per shared mission, at most two parallel calls per project and one in-flight call per UID across projects (the legacy 3 RPM per-user hard cap has been removed so a single member can use up to the project's 5 RPM within 60 seconds). Set lower integer `rpm`/`rpd` in `ai_projects` under the assigned alias if the actual project/model quota requires them; all projects must comply with Google's quota and policies. Rate-limit and cooldown rejections return HTTP 429 with `Retry-After` and authoritative project RPM/RPD counters so the backend keeps the 10-second ER-2 check cycle, paces dispatch to actual project quota, drops to `OFFLINE_YOLO` during cooldown/exhaustion, and automatically recovers `HYBRID` when `Retry-After` expires and quota allows. Each upstream attempt writes a private `ai_audit` record with status, counter and cooldown.

Members use a Firebase ID token forwarded automatically in memory from local Cockpit (`http://localhost:5500` → `http://127.0.0.1:8000/api/member-session`) or via `FIREBASE_ID_TOKEN_FILE` (outside the repo) / `FIREBASE_ID_TOKEN`. Tokens expire; never send a refresh token to the proxy. Live streaming is disabled. `POST /api/ai/assistant` accepts a text prompt. `POST /api/ai/er2-snapshot` accepts a prompt and base64 JPEG. `GET /api/ai/quota` returns authoritative session and project totals. Project selection, model selection and upstream URL are server-owned.

## 4. Coordinated production cutover (only after staging acceptance & owner approval)

Do not merge `integration/stem-safety` into `main` until staging verification passes and the owner coordinates these steps together to avoid frontend/Worker version mismatch:
1. Bind `SUPER_ADMIN_EMAIL` and fresh `GEMINI_KEY_01..35` secrets on production Worker `ecorover-ai-api` (keep `FIREBASE_*` secrets, remove legacy `ECOROVER_SECRET`), and provision `ai_projects` + `ai_members` in production RTDB.
2. Deploy production Worker (`npm run deploy`) and verify `https://ecorover-ai-api.lehung14122610.workers.dev/api/health` reports `"authenticated-ai-proxy"`.
3. Apply `cloudflare_worker/database.rules.json` (`.read: false, .write: false`) to production RTDB and remove legacy `/ai_key_pool`.
4. Merge PR #1 (`integration/stem-safety` → `main`) and verify Netlify deployment (auto-deploy or manual publish of `frontend_web/`) serves the updated Cockpit, `/live` (Worker projection), and `/admin`.

Platform references for owners: [Firebase ID token verification](https://firebase.google.com/docs/auth/admin/verify-id-tokens), [Firebase session revocation](https://firebase.google.com/docs/auth/admin/manage-sessions), [Worker secret bindings](https://developers.cloudflare.com/workers/configuration/secrets/) and [SQLite-backed Durable Object storage](https://developers.cloudflare.com/durable-objects/api/sqlite-storage-api/).
