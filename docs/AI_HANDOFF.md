# EcoRover integration handoff

Branch `integration/stem-safety`, base `d8c8b94`. Run `git rev-parse HEAD` for the exact checkout including this document. Milestone commits are listed by `git log --oneline d8c8b94..HEAD`.

Implemented: Worker-only snapshot and assistant, signed JWT and live RTDB membership, serializable Durable Object admission and cooldown, disabled Live streaming. Next: robot transport, firmware, durable delivery, FSM and cockpit. No hardware, trained weights, cloud secrets or production data supplied. Baseline contains two firmware placeholders, no tracked root README or AGENTS.md. Do not run the legacy production setup/reset scripts.

Initial review covered the tracked tree, both reachable revisions, client/Worker call sites, firmware docs and startup paths. No tracked runtime logs. The old setup could print the shared admin secret and publish root-readable rules. Treat previously supplied keys and legacy vault contents as exposed, including copies in external logs. Operator must revoke affected keys, replace shared/service credentials as appropriate, restrict Firebase Web key to Firebase APIs/origins, inspect audit history, and apply deny-by-default database rules before enabling a new deployment. Historical artifacts persist in Git. No production action taken.

Milestone 1 software validation: signed JWT and parallel quota integration test PASS, Python suite 11 PASS / 1 skipped (trained model). Real Firebase Rules and Cloudflare runtime deployment NOT RUN. Files by milestone: git show --stat for each integration commit.

M2 implemented in robot_client.py, robot_config.py, main.py, autonomous_fsm.py, cockpit UI and test_transport.py. 19 Python PASS, one model-dependent skip; simulator, invalid/empty ACK, Wi-Fi/HTTP/timeouts, late moves after STOP and stale frame covered. Hardware required. M1 SHA 2a03fbd.

M2 SHA 2d5371c. M3: both firmware sketches and wiring/bench instructions implemented. Arduino CLI PASS for arduino:avr:nano (6826 B flash, 473 B static RAM) and esp32:esp32:esp32cam core 3.3.5 (1070323 B flash, 57812 B static RAM). Timing/voltage/mechanics HARDWARE REQUIRED. Toolchain staged outside the checkout.

M3 SHA 707d16a. M4 implemented SQLite outbox, replay-safe Firebase event/evidence writes and legacy score projection, member token forwarding, model retrieval and Windows launchers. 21 Python PASS / 1 model skip, 2 Worker tests PASS and start_local.bat --smoke PASS. Trained weights and approved URL/SHA still required for a full start_ai run.

M4 SHA 676dcc2. M5 implemented bounded five-phase search, slow scan, fresh-target checks, calibrated-in-software pose gates and locked DICT_4X4_50 bins. Generated printable ID 1/2 assets beside the original ID 0. Python 27 PASS / 1 skip. Software drives all three cycles, rejects neighbor marker and out-of-range drop, and rejects failed G/D. Optical pose, dead reckoning and physical grip require calibration.

M5 SHA 4074405. M6 cockpit now shows link, sensor validity, five line bits, pending/ACK, load/markers, provider/model/device, real quota and local queue. Browser smoke PASS in Chrome, with production network blocked: five routes, simulator ACK and ESTOP, missing quota, mobile viewport and disabled Live.

M6 SHA 6e087aa. Final integration review added service-side Firebase account revocation, private per-attempt audit, adjustable project ceilings, globally exclusive user leases, and reconnect race protection. 35 Python tests passed, 1 model skip. Local workerd with SQLite-backed Durable Objects passed real concurrency, user/project RPM and 199→200 admission. Audit of the 8 then-reachable commits (127 distinct file revisions, 4 local reflogs) located the legacy encrypted constant at d8c8b94 backend_ai/sync_env.py:19, secret-emitting setup at 71ed47a cloudflare_worker/scripts/setup-firebase.mjs:95, and Firebase public web identifier at frontend_web/config.js:15. Production logs were not available for this audit.

Final regression expanded to 37 Python PASS, 1 trained-model skip. Camera and sonar loss each stopped the running FSM and sent physical-transport S in mock integration. Five-route Chrome smoke and SQLite workerd limits passed again. The dashboard now also shows all three class counts and the latest session evidence; the local Live page can display outbox depth.

Verified a clean local clone from 9ae88c7: start_local.bat --smoke served all five pages; start_ai.bat --smoke created its venv and .env and exited with a missing-team-checksum diagnostic. No tracked changes. Remote has main only, no tags or releases distributing trained weights.

ESP32 quiet-link epoch expiry compiled for AI-Thinker: 1070403 B flash and 57812 B static RAM. Previous reconnect attempts are rejected while a connect is pending. Expired link status and missing Firebase configuration now fail closed.

Team model retrieval accepts HTTPS asset redirects and strips cross-origin bearer credentials. Reconnect invalidates dead reckoning until station reacquisition.
