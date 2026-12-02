# EcoRover laptop backend

Run start_ai.bat from the repository root. The launcher creates an isolated Python environment, preserves an existing backend_ai/.env, checks the trained weights and starts a loopback FastAPI service on 8000 and a web server on 5500. start_local.bat serves only the web UI. Either launcher accepts --smoke to health-check routes and exit. The owner provisions the Worker separately.

For a fresh machine the team must supply its trained best.pt or an authorized HTTPS MODEL_URL and MODEL_SHA256 from the model owner. Set YOLO_MODEL_PATH if stored elsewhere. A short-lived MODEL_DOWNLOAD_TOKEN can be supplied through the process environment. For distribution, set a SHA-256 even for local files. Downloads reject redirects and mismatches, and preserve any existing file. Training weights and the distribution endpoint were absent in the source repository.

Set WORKER_URL, open the local cockpit and sign in with the assigned Google account. The local page forwards the current Firebase ID token to backend memory on token changes. Without a browser, use FIREBASE_ID_TOKEN_FILE and refresh its contents before expiry. No Gemini key or service account belongs on member machines. Select HYBRID after authorization. OFFLINE_YOLO uses the same trained weights and local OpenVINO device selection without a cloud session.

SIMULATOR is the default. For the real rover set ROBOT_MODE=ESP32_HTTP, select ROBOT_NETWORK=AP or STA, set ESP32_STA_IP if needed, restart and explicitly connect in Cockpit. See [integration contract](../docs/integration-contract.md) and firmware wiring before bench testing. The local SQLite outbox retains evidence across network loss and process restarts. SIMULATOR events do not add to physical totals.
