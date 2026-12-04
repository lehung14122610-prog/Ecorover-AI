@echo off
setlocal
cd /d "%~dp0"
where py >nul 2>nul || (echo Python launcher required. Install Python 3.11+ and retry. & exit /b 1)
py -3 launcher.py web %*
exit /b %errorlevel%
