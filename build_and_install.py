import argparse
import hashlib
import json
import os
import re
import shutil
import struct
import subprocess
import sys
import time
from pathlib import Path

BLOCK_SIZE = 4194304


def compute_integrity(data: bytes) -> dict:
    full_hash = hashlib.sha256(data).hexdigest()
    blocks = []
    if len(data) == 0:
        blocks.append(full_hash)
    else:
        for i in range(0, len(data), BLOCK_SIZE):
            blocks.append(hashlib.sha256(data[i : i + BLOCK_SIZE]).hexdigest())
    return {
        "algorithm": "SHA256",
        "hash": full_hash,
        "blockSize": BLOCK_SIZE,
        "blocks": blocks,
    }


def read_asar_header(fp):
    a, b, c, json_len = struct.unpack("<IIII", fp.read(16))
    header = json.loads(fp.read(json_len).decode("utf-8"))
    data_start = 8 + b
    return header, data_start


def read_asar_bytes(fp, data_start: int, entry: dict) -> bytes:
    fp.seek(data_start + int(entry["offset"]))
    return fp.read(int(entry["size"]))


def patch_index_js(src_text: str) -> str:
    # 1. Strip previous mod header before ("use strict");
    strict_marker = '("use strict");'
    idx_strict = src_text.find(strict_marker)
    if idx_strict == -1:
        raise RuntimeError('Could not find ("use strict"); in index.js')
    core = src_text[idx_strict:]

    # 2. Strip previous mod tail starting at // yandexMusicMod main.js
    tail_marker = "// yandexMusicMod main.js"
    idx_tail = core.find(tail_marker)
    if idx_tail != -1:
        core = core[:idx_tail].rstrip() + "\n"

    # 3. Prepend our early optimization + toolbar loader
    early_header = (
        'require("./ym-mod-early.js");\n'
        'const enableSystemToolbar = Boolean(global.__ymCustomModEarly?.initialSettings?.["devtools/systemToolbar"]);\n\n'
    )
    core = early_header + core

    # 4. Silence ErrorBooster when telemetry blocking is active
    eb_target = "  async sendData(payload) {"
    eb_replacement = (
        "  async sendData(payload) {\n"
        '    if ((global.__ymCustomModGetSetting?.("perf/blockTelemetry") ?? global.__ymCustomModEarly?.initialSettings?.["perf/blockTelemetry"]) !== false) return;'
    )
    if eb_target not in core:
        raise RuntimeError("Could not find ErrorBooster.sendData in index.js")
    core = core.replace(eb_target, eb_replacement, 1)

    # 5. Patch WINDOW_CLOSE so closeToTrayAlways works cleanly
    close_target = "      if (state.player.isPlaying) {"
    close_replacement = '      if (state.player.isPlaying || global.__ymCustomModGetSetting?.("perf/closeToTrayAlways")) {'
    if close_target not in core:
        raise RuntimeError("Could not find WINDOW_CLOSE player.isPlaying check in index.js")
    core = core.replace(close_target, close_replacement, 1)

    # 6. Patch webPreferences & telemetry request filter in createWindow
    wp_target = """  const webPreferences = {
    devTools: true,

    webSecurity: false,
    nodeIntegrationInWorker: true,
    nodeIntegration: false,
    contextIsolation: true,
    autoplayPolicy: "no-user-gesture-required",
    preload: path.join(__dirname, "preload.js"),
  };"""
    wp_replacement = """  const webPreferences = {
    devTools: true,
    backgroundThrottling: true,
    spellcheck: false,
    webSecurity: false,
    nodeIntegrationInWorker: true,
    nodeIntegration: false,
    contextIsolation: true,
    autoplayPolicy: "no-user-gesture-required",
    preload: path.join(__dirname, "preload.js"),
  };"""
    if wp_target not in core:
        # Fallback if formatted slightly differently
        wp_alt = '    preload: path.join(__dirname, "preload.js"),'
        if wp_alt not in core:
            raise RuntimeError("Could not find webPreferences in index.js")
        core = core.replace(
            wp_alt,
            "    backgroundThrottling: true,\n    spellcheck: false,\n" + wp_alt,
            1,
        )
    else:
        core = core.replace(wp_target, wp_replacement, 1)

    # Clean up old Stephanzion request/header filters inside createWindow
    old_req_pattern = re.compile(
        r"\s*window\.webContents\.session\.webRequest\.onBeforeRequest\(\s*\{[\s\S]*?\}\s*,\s*\(details,\s*callback\)\s*=>\s*\{\s*callback\(\{\s*cancel:\s*true\s*\}\);\s*\},\s*\);",
        re.M,
    )
    new_req_block = """
  window.webContents.session.webRequest.onBeforeRequest(
    {
      urls: [
        "https://yandex.ru/clck/*",
        "https://mc.yandex.ru/*",
        "https://mc.yandex.com/*",
        "https://log.strm.yandex.ru/*",
        "https://yandex.ru/ads/*",
        "https://strm.yandex.ru/ping",
      ],
    },
    (details, callback) => {
      const block = global.__ymCustomModGetSetting?.("perf/blockTelemetry") ?? true;
      callback({ cancel: Boolean(block) });
    },
  );"""
    if old_req_pattern.search(core):
        core = old_req_pattern.sub(new_req_block, core, count=1)

    old_hdr_pattern = re.compile(
        r"\s*window\.webContents\.session\.webRequest\.onBeforeSendHeaders\([\s\S]*?callback\(\{\s*requestHeaders:\s*details\.requestHeaders\s*\}\);\s*\},\s*\);",
        re.M,
    )
    core = old_hdr_pattern.sub("", core, count=1)

    old_shortcut = """    // Register Ctrl+Shift+I to open DevTools
    electron.globalShortcut.register("CommandOrControl+Shift+I", () => {
      const focusedWindow = electron.BrowserWindow.getFocusedWindow();
      if (focusedWindow) {
        focusedWindow.webContents.toggleDevTools();
      }
    });"""
    core = core.replace(old_shortcut, "", 1)

    # 7. Patch fileProtocolHandler to serve /ym-mod-assets/* and noop telemetry stubs
    fph_target = """  const fileProtocolHandler = async (request, callback) => {
    const pathname = new URL(request.url).pathname;"""
    fph_replacement = """  const fileProtocolHandler = async (request, callback) => {
    const pathname = new URL(request.url).pathname;
    if (pathname.startsWith("/ym-mod-assets/")) {
      const assetsRoot = path.resolve(electron.app.getPath("userData"), "mod_assets");
      const rel = decodeURIComponent(pathname.slice("/ym-mod-assets/".length)).replace(/^[/\\\\]+/, "");
      const targetPath = path.resolve(assetsRoot, rel);
      if (targetPath.startsWith(assetsRoot + path.sep) && fs$1.existsSync(targetPath)) {
        callback({ path: targetPath });
        return;
      }
      callback({ error: FILE_NOT_FOUND });
      return;
    }
    const blockTelemetry = global.__ymCustomModGetSetting?.("perf/blockTelemetry") ?? global.__ymCustomModEarly?.initialSettings?.["perf/blockTelemetry"] ?? true;
    if (blockTelemetry && pathname === "/rumScript.js") {
      callback({ path: path.join(serveOptions.buildPath, "ymCustomMod", "noop-rum.js") });
      return;
    }
    if (blockTelemetry && pathname === "/errorBoosterScript.js") {
      callback({ path: path.join(serveOptions.buildPath, "ymCustomMod", "noop-eb.js") });
      return;
    }"""
    if fph_target not in core:
        raise RuntimeError("Could not find fileProtocolHandler in index.js")
    core = core.replace(fph_target, fph_replacement, 1)

    # 8. Disable broken updater.start() crash loop & initialize mod-main right after createWindow()
    win_target = "  const window = await createWindow();"
    win_replacement = '  const window = await createWindow();\n  require("./ym-mod-main.js").initModMain(window);'
    if win_target not in core:
        raise RuntimeError("Could not find createWindow() call in index.js")
    core = core.replace(win_target, win_replacement, 1)

    upd_target = """  {
    updater.start();
    updater.onUpdate((version) => {
      sendUpdateAvailable(window, version);
    });
  }"""
    if upd_target in core:
        core = core.replace(upd_target, "  // Auto-updater disabled by YandexMusicCustomMod (prevents 30-min crash loop)", 1)

    return core


def patch_preload_js(src_text: str, mod_preload_text: str) -> str:
    marker = "// yandexMusicMod preload.js"
    idx = src_text.find(marker)
    if idx != -1:
        src_text = src_text[:idx].rstrip() + "\n"
    else:
        marker2 = "// ymCustomMod preload"
        idx2 = src_text.find(marker2)
        if idx2 != -1:
            src_text = src_text[:idx2].rstrip() + "\n"
    return src_text + "\n// ymCustomMod preload\n" + mod_preload_text


def patch_html(html_text: str) -> str:
    html_text = re.sub(r'\s*<script[^>]+src="/yandexMusicMod/renderer\.js"[^>]*></script>', "", html_text)
    html_text = re.sub(r'\s*<link[^>]+href="/yandexMusicMod/renderer\.css"[^>]*/?>', "", html_text)
    html_text = re.sub(r'\s*<script[^>]+src="/ymCustomMod/renderer\.js"[^>]*></script>', "", html_text)
    html_text = re.sub(r'\s*<link[^>]+href="/ymCustomMod/renderer\.css"[^>]*/?>', "", html_text)

    injection = '\n    <script src="/ymCustomMod/renderer.js"></script>\n    <link rel="stylesheet" href="/ymCustomMod/renderer.css" />'
    if "<head>" in html_text:
        return html_text.replace("<head>", "<head>" + injection, 1)
    return injection + html_text


def patch_package_json(raw_text: str) -> str:
    data = json.loads(raw_text)
    # Keep "YandexMusicMod" so userData (%APPDATA%\YandexMusicMod) and login session stay intact
    data["name"] = "YandexMusicMod"
    data["author"] = "YandexMusicCustomMod"
    return json.dumps(data, ensure_ascii=False, indent=2) + "\n"


def build_asar(src_asar: Path, out_asar: Path, mod_dir: Path):
    with open(src_asar, "rb") as fp:
        src_header, data_start = read_asar_header(fp)

        # Pull lightweight woff2 fonts from existing bundle
        bundled_fonts = {}
        old_mod_files = src_header["files"].get("app", {}).get("files", {}).get("yandexMusicMod", {}).get("files", {})
        for fname in ["JetBrainsMono-Regular.woff2", "Minecraft.woff2", "Andy-Bold.woff2"]:
            if fname in old_mod_files:
                bundled_fonts[fname] = read_asar_bytes(fp, data_start, old_mod_files[fname])

        mod_early = (mod_dir / "src" / "main" / "mod-early.js").read_bytes()
        mod_main = (mod_dir / "src" / "main" / "mod-main.js").read_bytes()
        mod_preload = (mod_dir / "src" / "preload" / "mod-preload.js").read_text(encoding="utf-8")
        mod_renderer_js = (mod_dir / "src" / "renderer" / "mod-renderer.js").read_bytes()
        mod_renderer_css = (mod_dir / "src" / "renderer" / "mod-renderer.css").read_bytes()
        noop_rum = (
            b'(function(){var n=function(){};var Y=window.Ya=window.Ya||{};'
            b'var R=Y.Rum=Y.Rum||{};R.enabled=false;'
            b'R.ERROR_LEVEL={INFO:"info",DEBUG:"debug",WARN:"warn",ERROR:"error",FATAL:"fatal"};'
            b'var m=["init","initErrors","logError","observeDOMNode","send","sendDelta",'
            b'"sendTimeMark","sendResTiming","sendTiming","sendTTI","sendCounter",'
            b'"sendHeroElement","setVars","completeSession","makeSubPage","destroy",'
            b'"restart","onReady","onQuietWindow","pushConnectionTypeTo","pushTimingTo",'
            b'"normalize","sendBFCacheTimeMark","_getCommonVars"];'
            b'for(var i=0;i<m.length;i++)R[m[i]]=n;'
            b'R.getSetting=function(){return"";};R.getVarsList=function(){return[];};'
            b'R.getResourceTimings=function(){return[];};R.correctTime=function(t){return t;};'
            b'R.whenActivated=function(c){return typeof c==="function"?c():undefined;};'
            b'R.spa={makeSpaSubPage:n,startDataLoading:n,finishDataLoading:n,startDataRendering:n,getLastSpaSubPage:function(){return null;}};'
            b'window.initRum=n;window.initErrorBooster=n;})();\n'
        )
        noop_eb = b"window.initErrorBooster=window.initErrorBooster||function(){};\n"

        payload_chunks = []
        current_offset = 0

        def add_packed_entry(raw_bytes: bytes, existing_integrity: dict | None = None) -> dict:
            nonlocal current_offset
            entry = {
                "size": len(raw_bytes),
                "offset": str(current_offset),
                "integrity": existing_integrity or compute_integrity(raw_bytes),
            }
            payload_chunks.append(raw_bytes)
            current_offset += len(raw_bytes)
            return entry

        def process_dir(node: dict, rel_parts: list) -> dict:
            out_files = {}
            for name, meta in node.get("files", {}).items():
                cur_parts = rel_parts + [name]
                rel_path = "/".join(cur_parts)

                # Strip old bloated mod directory
                if rel_path in ("app/yandexMusicMod", "app/ymCustomMod"):
                    continue

                if "files" in meta:
                    sub_dir = {"files": process_dir(meta, cur_parts)}
                    if meta.get("unpacked"):
                        sub_dir["unpacked"] = True
                    out_files[name] = sub_dir
                elif meta.get("unpacked"):
                    out_files[name] = meta
                else:
                    raw = read_asar_bytes(fp, data_start, meta)
                    if rel_path == "index.js":
                        raw = patch_index_js(raw.decode("utf-8")).encode("utf-8")
                        out_files[name] = add_packed_entry(raw)
                    elif rel_path == "preload.js":
                        raw = patch_preload_js(raw.decode("utf-8"), mod_preload).encode("utf-8")
                        out_files[name] = add_packed_entry(raw)
                    elif rel_path == "package.json":
                        raw = patch_package_json(raw.decode("utf-8")).encode("utf-8")
                        out_files[name] = add_packed_entry(raw)
                    elif cur_parts[0] == "app" and name.endswith(".html"):
                        raw = patch_html(raw.decode("utf-8")).encode("utf-8")
                        out_files[name] = add_packed_entry(raw)
                    else:
                        entry = add_packed_entry(raw, meta.get("integrity"))
                        if meta.get("executable"):
                            entry["executable"] = True
                        out_files[name] = entry

            return out_files

        new_root_files = process_dir(src_header, [])

        # Inject clean mod root modules
        new_root_files["ym-mod-early.js"] = add_packed_entry(mod_early)
        new_root_files["ym-mod-main.js"] = add_packed_entry(mod_main)

        # Inject clean renderer assets under app/ymCustomMod
        ym_mod_dir = {
            "renderer.js": add_packed_entry(mod_renderer_js),
            "renderer.css": add_packed_entry(mod_renderer_css),
            "noop-rum.js": add_packed_entry(noop_rum),
            "noop-eb.js": add_packed_entry(noop_eb),
            "fonts": {
                "files": {fname: add_packed_entry(fbytes) for fname, fbytes in bundled_fonts.items()}
            },
        }
        new_root_files["app"]["files"]["ymCustomMod"] = {"files": ym_mod_dir}

    new_header = {"files": new_root_files}
    header_json = json.dumps(new_header, separators=(",", ":"), ensure_ascii=False).encode("utf-8")
    pad_len = (4 - (len(header_json) % 4)) % 4
    aligned_len = len(header_json) + pad_len

    pickle_header = struct.pack("<IIII", 4, aligned_len + 8, aligned_len + 4, len(header_json))

    tmp_path = out_asar.with_suffix(".asar.tmp")
    with open(tmp_path, "wb") as out_fp:
        out_fp.write(pickle_header)
        out_fp.write(header_json)
        if pad_len:
            out_fp.write(b"\x00" * pad_len)
        for chunk in payload_chunks:
            out_fp.write(chunk)

    # Verify generated ASAR
    with open(tmp_path, "rb") as check_fp:
        chk_hdr, chk_start = read_asar_header(check_fp)
        assert "ym-mod-early.js" in chk_hdr["files"]
        assert "ym-mod-main.js" in chk_hdr["files"]
        assert "ymCustomMod" in chk_hdr["files"]["app"]["files"]
        assert "yandexMusicMod" not in chk_hdr["files"]["app"]["files"]

    return tmp_path


def kill_yandex_music():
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


def launch_yandex_music(exe_path: Path):
    try:
        os.startfile(str(exe_path))
    except OSError:
        try:
            subprocess.Popen(["explorer.exe", str(exe_path)], close_fds=True)
        except OSError:
            print("Готово! Теперь запусти Яндекс Музыку из меню Пуск или с рабочего стола.")


def setup_utf8_console():
    if sys.platform == "win32":
        try:
            import ctypes
            ctypes.windll.kernel32.SetConsoleOutputCP(65001)
        except Exception:
            pass
    if hasattr(sys.stdout, "reconfigure"):
        sys.stdout.reconfigure(encoding="utf-8", errors="replace")
    if hasattr(sys.stderr, "reconfigure"):
        sys.stderr.reconfigure(encoding="utf-8", errors="replace")


def main():
    setup_utf8_console()
    parser = argparse.ArgumentParser(description="Build and install YandexMusicCustomMod")
    parser.add_argument("--apply", action="store_true", help="Stop app, replace app.asar, and relaunch")
    args = parser.parse_args()

    mod_dir = Path(__file__).resolve().parent
    app_dir = Path(os.path.expandvars(r"%LOCALAPPDATA%\Programs\YandexMusicMod"))
    asar_path = app_dir / "resources" / "app.asar"
    backup_path = app_dir / "resources" / "app.asar.backup"
    exe_path = app_dir / "Яндекс Музыка.exe"

    if not asar_path.exists():
        print(f"ERROR: Not found: {asar_path}", file=sys.stderr)
        sys.exit(1)

    if not backup_path.exists():
        print(f"Creating backup: {backup_path}")
        shutil.copy2(asar_path, backup_path)

    print("Building optimized app.asar from backup...")
    tmp_asar = build_asar(backup_path, asar_path, mod_dir)
    old_mb = backup_path.stat().st_size / (1024 * 1024)
    new_mb = tmp_asar.stat().st_size / (1024 * 1024)
    print(f"Built verified ASAR: {tmp_asar} ({old_mb:.2f} MB -> {new_mb:.2f} MB)")

    if args.apply:
        print("Closing Yandex Music...")
        kill_yandex_music()
        for attempt in range(5):
            try:
                os.replace(tmp_asar, asar_path)
                break
            except PermissionError:
                time.sleep(0.8)
        else:
            print(
                "\n[!] Файл app.asar заблокирован запущенным процессом Яндекс Музыки.\n"
                "    Так как Яндекс Музыка.exe запущена от имени администратора,\n"
                "    полностью закройте её (правой кнопкой по иконке в трее -> Выйти)\n"
                "    или запустите Установить_мод.bat от имени администратора.",
                file=sys.stderr,
            )
            sys.exit(2)
        print("Installed app.asar successfully!")
        if exe_path.exists():
            print("Relaunching Yandex Music...")
            launch_yandex_music(exe_path)


if __name__ == "__main__":
    main()
