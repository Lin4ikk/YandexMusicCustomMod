@echo off
setlocal
pushd "%~dp0"
set "PY_EXE=py"
where py >nul 2>&1 || set "PY_EXE=%LOCALAPPDATA%\Python\pythoncore-3.14-64\python.exe"
"%PY_EXE%" "build_and_install.py" --apply
if errorlevel 1 (
  echo.
  pause
)
popd
