@echo off
title Restore My Custom ScareBooth Setup
cd /d "%~dp0"

echo.
echo ============================================================
echo   ScareBooth - Restore My Custom Setup
echo ============================================================
echo.
if not exist "data\settings.backup.json" (
    echo Error: Backup file data\settings.backup.json was not found!
    pause
    exit /b 1
)

copy /y "data\settings.backup.json" "data\settings.json" >nul

echo.
echo   Done! Your custom setup (90 deg rotation, full screen,
echo   lights enabled on COM5, and jumpscare video) has been restored.
echo.
pause
