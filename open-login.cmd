@echo off
chcp 65001 >nul
cd /d "%~dp0"
set PYTHONUTF8=1
set BOSS_AGENT_OPEN_LOGIN=
title BOSS Agent - Workbench
echo Use your normal Edge browser and the extension folder to read BOSS jobs.
call start.cmd
