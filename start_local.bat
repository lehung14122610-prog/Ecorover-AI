@echo off
chcp 65001 >nul
title EcoRover AI - Local Launcher
cd /d "%~dp0"

echo ==============================================================
echo   EcoRover AI - Khoi dong Moi truong Chay Thu Cuc Bo
echo   - Cloudflare Worker API : http://localhost:8787
echo   - Trang Chu (Home)      : http://localhost:5500/
echo   - Buong Lai (Cockpit)   : http://localhost:5500/cockpit
echo   - Trang Live Realtime   : http://localhost:5500/live
echo   - Quan Tri Admin        : http://localhost:5500/admin
echo ==============================================================
echo.

if not exist "cloudflare_worker\.dev.vars" (
    echo [1/3] Chua co .dev.vars, dang chay script khoi tao Firebase...
    node "cloudflare_worker\scripts\setup-firebase.mjs"
)

if not exist "cloudflare_worker\node_modules" (
    echo [2/3] Dang cai dat thu vien cho Cloudflare Worker...
    pushd cloudflare_worker
    call npm.cmd install
    if exist "node_modules\esbuild\install.js" node "node_modules\esbuild\install.js"
    if exist "node_modules\workerd\install.js" node "node_modules\workerd\install.js"
    popd
)

echo [+] Dang bat Cloudflare Worker tai cong 8787...
start "EcoRover Worker API (8787)" cmd /k "cd /d "%~dp0cloudflare_worker" && npx.cmd wrangler dev --port 8787"

echo [+] Dang bat Frontend Web Server tai cong 5500...
start "EcoRover Web UI (5500)" cmd /k "cd /d "%~dp0frontend_web" && node dev-server.mjs"

if exist "backend_ai\.venv\Scripts\python.exe" (
    echo [+] Phat hien backend_ai\.venv - Dang bat Backend AI tai cong 8000...
    start "EcoRover Backend AI (8000)" cmd /k "cd /d "%~dp0backend_ai" && .venv\Scripts\python.exe main.py"
)

echo [+] Doi 3 giay de dich vu san sang roi mo trinh duyet...
timeout /t 3 /nobreak >nul
start "" "http://localhost:5500/cockpit"
start "" "http://localhost:5500/live"

echo.
echo [HOAN TAT] Da mo trinh duyet! Hay giu 2 cua so Worker (8787) va Web (5500) dang chay.
pause
