@echo off
REM ============================================================
REM  pull_passport_images.cmd
REM  Double-click me on the LENOVO to pull the passport-image
REM  archive from the gx10 and unpack it onto this Desktop.
REM
REM  Keep this file in the SAME FOLDER as pull_passport_images.ps1
REM ============================================================

setlocal
cd /d "%~dp0"

set "PS1=pull_passport_images.ps1"

if not exist "%PS1%" (
    echo [ERROR] %PS1% not found in this folder:
    echo         %~dp0
    echo.
    echo Copy both files next to each other, then run again.
    pause
    exit /b 1
)

echo ============================================================
echo   Passport images pull : gx10  -^>  this Lenovo Desktop
echo ============================================================
echo.

where scp >nul 2>&1
if errorlevel 1 (
    echo [ERROR] scp not found.
    echo         Install the "OpenSSH Client" optional feature:
    echo         Settings ^> Apps ^> Optional features ^> Add a feature
    echo         ^-^> OpenSSH Client
    echo.
    pause
    exit /b 1
)

powershell -NoProfile -ExecutionPolicy Bypass -File "%PS1%"

echo.
echo ============================================================
echo   Finished. Press any key to close.
echo ============================================================
pause >nul
endlocal
exit /b 0
