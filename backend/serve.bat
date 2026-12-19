@echo off
setlocal
echo Starting Laravel Backend...
set "PHP_EXE=C:\tools\php83\php.exe"
if not exist "%PHP_EXE%" set "PHP_EXE=C:\xampp\php\php.exe"
if not exist "%PHP_EXE%" (
    echo PHP was not found at C:\tools\php83\php.exe or C:\xampp\php\php.exe.
    pause
    exit /b 1
)
"%PHP_EXE%" artisan serve --host=127.0.0.1 --port=8000
echo.
echo Laravel server exited with code %ERRORLEVEL%.
pause
