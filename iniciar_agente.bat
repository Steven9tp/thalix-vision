@echo off
title Pantalla Control - Agente PC
cd /d "%~dp0"
".venv\Scripts\python.exe" "agent\agent.py"
pause
