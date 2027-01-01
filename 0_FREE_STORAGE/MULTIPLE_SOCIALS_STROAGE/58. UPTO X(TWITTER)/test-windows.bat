@echo off
setlocal
cd /d "%~dp0"
where node >nul 2>nul || (echo Node.js 20+ is required.& pause & exit /b 1)
node --test || (pause & exit /b 1)
where ffmpeg >nul 2>nul
if errorlevel 1 if not exist "bin\ffmpeg.exe" (echo FFmpeg not found; skipping compression simulation.& pause & exit /b 0)
set FFMPEG_PATH=ffmpeg
if exist "bin\ffmpeg.exe" set FFMPEG_PATH=bin\ffmpeg.exe
node tools\compression-sim.js
pause
