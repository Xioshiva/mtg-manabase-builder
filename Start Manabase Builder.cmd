@echo off
rem Double-click to start the manabase builder and open the Tune page.
cd /d "%~dp0"
where node >nul 2>nul || (echo Node.js is not installed. Get it from https://nodejs.org and try again. & pause & exit /b 1)
echo Keep this window open while you use the page. Close it to stop.
node server.js --open
pause
