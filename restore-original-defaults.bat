@echo off
title Reset ScareBooth to Original Defaults
cd /d "%~dp0"

echo.
echo ============================================================
echo   ScareBooth - Reset to Original Factory Defaults
echo ============================================================
echo.
echo This will reset camera rotation, layout, lights, prompts and
echo scare back to the original out-of-the-box defaults.
echo.
echo (Your custom setup is backed up in data\settings.backup.json)
echo.
set /p CONFIRM="Are you sure you want to reset? (Y/N): "
if /i not "%CONFIRM%"=="Y" (
    echo Reset cancelled.
    pause
    exit /b
)

if exist "data\settings.json" (
    del /f /q "data\settings.json"
)

echo.
echo   Done! Original defaults will be restored on next launch.
echo   Start ScareBooth with start-scarebooth.bat to see the original settings.
echo.
pause
