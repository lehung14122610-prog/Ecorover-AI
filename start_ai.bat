@echo off
chcp 65001 >nul
title EcoRover AI - Full Stack + Gemini ER2 Launcher
cd /d "%~dp0"

echo ====================================================================
echo   EcoRover AI - Khoi dong Full Stack + Backend AI (Chang 2)
echo   - Cloudflare Worker API : http://127.0.0.1:8787
echo   - Backend AI (FastAPI)  : http://127.0.0.1:8000/video_feed
echo   - Buong Lai (/cockpit)  : http://localhost:5500/cockpit
echo   - Trang Live (/live)    : http://localhost:5500/live
echo ====================================================================
echo.

if not exist "cloudflare_worker\.dev.vars" (
    echo [+] Dang khoi tao cloudflare_worker\.dev.vars...
    node "cloudflare_worker\scripts\setup-firebase.mjs"
)

if not exist "backend_ai\.venv\Scripts\python.exe" (
    echo [+] Dang tao moi truong Python backend_ai\.venv...
    python -m venv "backend_ai\.venv"
    "backend_ai\.venv\Scripts\python.exe" -m pip install -r "backend_ai\requirements.txt"
)

if not exist "backend_ai\.env" (
    echo [+] Dang dong bo backend_ai\.env...
    "backend_ai\.venv\Scripts\python.exe" "backend_ai\sync_env.py"
)

if not exist "backend_ai\assets\aruco_zone_id0.png" (
    "backend_ai\.venv\Scripts\python.exe" "backend_ai\generate_aruco.py"
)

echo [1/3] Dang bat Cloudflare Worker tai cong 8787...
start "EcoRover Worker API (8787)" cmd /k "cd /d "%~dp0cloudflare_worker" && npx.cmd wrangler dev --port 8787"

echo [2/3] Dang bat Backend AI (FastAPI + Webcam) tai cong 8000...
start "EcoRover Backend AI (8000)" cmd /k "cd /d "%~dp0backend_ai" && .venv\Scripts\python.exe main.py"

echo [3/3] Dang bat Frontend Web Server tai cong 5500...
start "EcoRover Web UI (5500)" cmd /k "cd /d "%~dp0frontend_web" && node dev-server.mjs"

echo [+] Doi 4 giay de cac dich vu san sang roi mo Buong Lai...
timeout /t 4 /nobreak >nul
start "" "http://localhost:5500/cockpit"

echo.
echo [HOAN TAT] Trong Buong Lai (/cockpit), chon tab "Backend AI (:8000)" de xem Webcam + HUD AI!
pause
