@echo off
cd /d "%~dp0..\.."
node scripts/cindy-test/server.mjs
if errorlevel 1 pause
