@echo off
setlocal
cd /d "%~dp0"
where node >nul 2>nul || (echo Node.js 20+ is required.& pause & exit /b 1)
where npm >nul 2>nul || (echo npm is required.& pause & exit /b 1)
where ffmpeg >nul 2>nul
if errorlevel 1 if not exist "bin\ffmpeg.exe" (echo FFmpeg is required in PATH or bin\ffmpeg.exe.& pause & exit /b 1)
if not exist node_modules (echo Installing dependencies...& npm install || (pause & exit /b 1))
echo Starting local server. Open the dashboard URL shown below.
npm start
pause
