@echo off
rem WhatsApp AI Agent - one double-click setup + start (Windows)
cd /d "%~dp0"
node scripts\setup.mjs
if errorlevel 1 pause & exit /b 1
npm start
pause
