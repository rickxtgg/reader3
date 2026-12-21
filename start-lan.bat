@echo off
chcp 65001 >nul
title Reader3 - 局域网共享
cd /d "%~dp0"
where uv >nul 2>nul
if %errorlevel%==0 (
    uv run --locked lan.py %*
) else (
    ".venv\Scripts\python.exe" -X utf8 lan.py %*
)
if errorlevel 1 pause
