@echo off
setlocal
pushd "%~dp0"
set "PY_EXE=py"
where py >nul 2>&1 || set "PY_EXE=%LOCALAPPDATA%\Python\pythoncore-3.14-64\python.exe"
"%PY_EXE%" "restore_backup.py"
echo.
pause
popd
