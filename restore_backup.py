import os
import subprocess
import sys
import time
from pathlib import Path


def main():
    if sys.platform == "win32":
        try:
            import ctypes
            ctypes.windll.kernel32.SetConsoleOutputCP(65001)
        except Exception:
            pass
    if hasattr(sys.stdout, "reconfigure"):
        sys.stdout.reconfigure(encoding="utf-8", errors="replace")
    app_dir = Path(os.path.expandvars(r"%LOCALAPPDATA%\Programs\YandexMusicMod"))
    asar_path = app_dir / "resources" / "app.asar"
    backup_path = app_dir / "resources" / "app.asar.backup"
    exe_path = app_dir / "Яндекс Музыка.exe"

    if not backup_path.exists():
        print(f"Backup not found: {backup_path}", file=sys.stderr)
        sys.exit(1)

    ps_cmd = (
        "Get-CimInstance Win32_Process | Where-Object { "
        "($_.ExecutablePath -like '*\\Programs\\YandexMusicMod\\*') -or "
        "($_.Name -like '*Yandex*' -and $_.Name -notmatch 'python|powershell|pwsh|cmd') "
        "} | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }"
    )
    subprocess.run(
        ["powershell", "-NoProfile", "-NonInteractive", "-Command", ps_cmd],
        stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
    )
    time.sleep(1.5)
    os.replace(backup_path, asar_path)
    print("Restored original app.asar from backup.")
    if exe_path.exists():
        try:
            os.startfile(str(exe_path))
        except OSError:
            try:
                subprocess.Popen(["explorer.exe", str(exe_path)], close_fds=True)
            except OSError:
                print("Бэкап восстановлен! Запустите Яндекс Музыку вручную.")


if __name__ == "__main__":
    main()
