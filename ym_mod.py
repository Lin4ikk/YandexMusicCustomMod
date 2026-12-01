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
FONT_FORMAT_MAP = {
    ".woff2": "woff2",
    ".woff": "woff",
    ".ttf": "truetype",
    ".otf": "opentype",
}

NOOP_RUM_JS = (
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
NOOP_EB_JS = b"window.initErrorBooster=window.initErrorBooster||function(){};\n"

TELEMETRY_FILTER_JS = """
  if (!window.__ymCustomModTelemetryAttached) {
    window.__ymCustomModTelemetryAttached = true;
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
      (_details, callback) => {
        const block = global.__ymCustomModGetSetting?.("perf/blockTelemetry") ?? true;
        callback({ cancel: Boolean(block) });
      },
    );
  }
"""


def setup_utf8_console():
    if sys.platform == "win32":
        try:
            import ctypes
            ctypes.windll.kernel32.SetConsoleOutputCP(65001)
            ctypes.windll.kernel32.SetConsoleCP(65001)
        except Exception:
            pass
    for stream_name in ("stdout", "stderr"):
        stream = getattr(sys, stream_name, None)
        if hasattr(stream, "reconfigure"):
            try:
                stream.reconfigure(encoding="utf-8", errors="replace")
            except Exception:
                pass


def compute_integrity(data: bytes) -> dict:
    full_hash = hashlib.sha256(data).hexdigest()
    if len(data) == 0:
        blocks = [full_hash]
    else:
        blocks = [
            hashlib.sha256(data[i : i + BLOCK_SIZE]).hexdigest()
            for i in range(0, len(data), BLOCK_SIZE)
        ]
    return {
        "algorithm": "SHA256",
        "hash": full_hash,
        "blockSize": BLOCK_SIZE,
        "blocks": blocks,
    }


def read_asar_header(fp):
    _, b, _, json_len = struct.unpack("<IIII", fp.read(16))
    header = json.loads(fp.read(json_len).decode("utf-8"))
    return header, 8 + b


def read_asar_bytes(fp, data_start: int, entry: dict) -> bytes:
    fp.seek(data_start + int(entry["offset"]))
    return fp.read(int(entry["size"]))


def patch_index_js(src_text: str) -> str:
    core = src_text

    # 1. Remove third-party mod headers if present before ("use strict");
    strict_marker = '("use strict");'
    strict_idx = core.find(strict_marker)
    if strict_idx != -1 and strict_idx < 2500 and (
        "yandexMusicMod" in core[:strict_idx] or "ym-mod-early" in core[:strict_idx]
    ):
        core = core[strict_idx:]

    # 2. Remove trailing third-party mod code if present
    for tail_marker in ("// yandexMusicMod main.js", "// ymCustomMod main.js"):
        idx_tail = core.find(tail_marker)
        if idx_tail != -1:
            core = core[:idx_tail].rstrip() + "\n"

    # 3. Prepend early optimizer & toolbar flag
    early_lines = ['require("./ym-mod-early.js");']
    if not re.search(r"\b(?:const|let|var)\s+enableSystemToolbar\b", core):
        early_lines.append(
            'const enableSystemToolbar = Boolean(global.__ymCustomModEarly?.initialSettings?.["devtools/systemToolbar"]);'
        )
    core = "\n".join(early_lines) + "\n\n" + core.lstrip("\r\n")

    # 4. Silence ErrorBooster when telemetry blocking is active
    eb_pattern = re.compile(r"(async\s+sendData\s*\(\s*payload\s*\)\s*\{)")
    if eb_pattern.search(core):
        core = eb_pattern.sub(
            lambda m: m.group(1)
            + '\n    if ((global.__ymCustomModGetSetting?.("perf/blockTelemetry") ?? global.__ymCustomModEarly?.initialSettings?.["perf/blockTelemetry"]) !== false) return;',
            core,
            count=1,
        )
    else:
        print("[WARN] ErrorBooster.sendData hook not matched; continuing without telemetry class hook.")

    # 5. Patch WINDOW_CLOSE so closeToTrayAlways works cleanly
    close_pattern = re.compile(r"if\s*\(\s*state\.player\.isPlaying\s*\)")
    if close_pattern.search(core):
        core = close_pattern.sub(
            'if (state.player.isPlaying || global.__ymCustomModGetSetting?.("perf/closeToTrayAlways"))',
            core,
            count=1,
        )
    else:
        print("[WARN] state.player.isPlaying close check not matched; closeToTrayAlways may be unavailable.")

    # 6. Patch createWindow(): webPreferences, titleBarStyle, clean telemetry webRequest
    cw_match = re.search(r"(const\s+createWindow\s*=\s*async\s*\(\)\s*=>\s*\{|async\s+function\s+createWindow\s*\(\)\s*\{)", core)
    if not cw_match:
        raise RuntimeError("Could not find createWindow() in index.js (unsupported client version)")

    cw_start = cw_match.start()
    ret_match = re.search(r"\n\s*return\s+window\s*;\s*\n\s*\}", core[cw_start:])
    if not ret_match:
        raise RuntimeError("Could not find return window; inside createWindow()")
    cw_end = cw_start + ret_match.end()
    cw_block = core[cw_start:cw_end]

    # Update webPreferences cleanly for both vanilla and previously-modded index.js
    wp_match = re.search(r"(const\s+webPreferences\s*=\s*\{[\s\S]*?\n\s*\};)", cw_block)
    if wp_match:
        wp_block = wp_match.group(1)
        wp_block = re.sub(r"\bdevTools\s*:\s*false\b", "devTools: true", wp_block)
        if "devTools:" not in wp_block:
            wp_block = wp_block.replace("{", "{\n    devTools: true,", 1)
        if "backgroundThrottling:" not in wp_block:
            wp_block = wp_block.replace("{", "{\n    backgroundThrottling: true,", 1)
        if "spellcheck:" not in wp_block:
            wp_block = wp_block.replace("{", "{\n    spellcheck: false,", 1)
        cw_block = cw_block[: wp_match.start()] + wp_block + cw_block[wp_match.end() :]
    else:
        print("[WARN] const webPreferences block not found in expected format.")

    # Allow devtools/systemToolbar toggle cleanly on vanilla ("hidden") or already-patched lines
    cw_block = re.sub(
        r'titleBarStyle\s*:\s*"hidden"\s*,',
        'titleBarStyle: !enableSystemToolbar ? "hidden" : "default",',
        cw_block,
        count=1,
    )

    # Strip previous third-party webRequest filters/Ctrl+Shift+I inside createWindow if present
    cw_block = re.sub(
        r"\s*window\.webContents\.session\.webRequest\.onBeforeRequest\(\s*\{[\s\S]*?\}\s*,\s*\([^)]*\)\s*=>\s*\{[\s\S]*?\}\s*,?\s*\);",
        "",
        cw_block,
        flags=re.M,
    )
    cw_block = re.sub(
        r"\s*window\.webContents\.session\.webRequest\.onBeforeSendHeaders\(\s*\{[\s\S]*?\}\s*,\s*\([^)]*\)\s*=>\s*\{[\s\S]*?\}\s*,?\s*\);",
        "",
        cw_block,
        flags=re.M,
    )
    cw_block = re.sub(
        r'\s*(?://\s*Register\s+Ctrl\+Shift\+I[^\n]*\n)?\s*electron\.globalShortcut\.register\(\s*"CommandOrControl\+Shift\+I"[\s\S]*?\}\s*\);\s*',
        "\n",
        cw_block,
    )

    # Insert clean telemetry filter right before return window;
    cw_ret = re.search(r"(\n\s*return\s+window\s*;)", cw_block)
    if not cw_ret:
        raise RuntimeError("Could not locate return window; inside createWindow() after edits")
    cw_block = cw_block[: cw_ret.start()] + TELEMETRY_FILTER_JS + cw_block[cw_ret.start() :]
    core = core[:cw_start] + cw_block + core[cw_end:]

    # 7. Patch fileProtocolHandler to serve /ym-mod-assets/* and lightweight noop telemetry scripts
    fph_pattern = re.compile(
        r"(const\s+fileProtocolHandler\s*=\s*async\s*\(\s*request\s*,\s*callback\s*\)\s*=>\s*\{\s*const\s+pathname\s*=\s*new\s+URL\(\s*request\.url\s*\)\.pathname;)"
    )
    fph_body = """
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
    if not fph_pattern.search(core):
        raise RuntimeError("Could not find fileProtocolHandler in index.js (unsupported client version)")
    core = fph_pattern.sub(lambda m: m.group(1) + fph_body, core, count=1)

    # 8. Initialize mod-main right after createWindow() and disable auto-updater overwrite loop
    win_pattern = re.compile(r"(const\s+window\s*=\s*await\s+createWindow\(\)\s*;)")
    if not win_pattern.search(core):
        raise RuntimeError("Could not find createWindow() invocation in index.js")
    core = win_pattern.sub(
        lambda m: m.group(1) + '\n  require("./ym-mod-main.js").initModMain(window);',
        core,
        count=1,
    )

    upd_pattern = re.compile(
        r"\{\s*updater\.start\(\)\s*;\s*updater\.onUpdate\(\s*\(?\s*version\s*\)?\s*=>\s*\{\s*sendUpdateAvailable\(\s*window\s*,\s*version\s*\)\s*;\s*\}\s*\)\s*;\s*\}"
    )
    if upd_pattern.search(core):
        core = upd_pattern.sub(
            "// Auto-updater disabled by YM Studio Mod (prevents overwriting patched app.asar)",
            core,
            count=1,
        )
    else:
        core = re.sub(
            r"\bupdater\.start\(\)\s*;",
            "// updater.start() disabled by YM Studio Mod;",
            core,
            count=1,
        )

    return core


def patch_preload_js(src_text: str, mod_preload_text: str) -> str:
    for marker in ("// yandexMusicMod preload.js", "// ymCustomMod preload"):
        idx = src_text.find(marker)
        if idx != -1:
            src_text = src_text[:idx].rstrip() + "\n"
            break
    return src_text + "\n// ymCustomMod preload\n" + mod_preload_text


def patch_html(html_text: str) -> str:
    for mod_prefix in ("yandexMusicMod", "ymCustomMod"):
        html_text = re.sub(rf'\s*<script[^>]+src="/{mod_prefix}/[^"]+\.js"[^>]*></script>', "", html_text)
        html_text = re.sub(rf'\s*<link[^>]+href="/{mod_prefix}/[^"]+\.css"[^>]*/?>', "", html_text)

    injection = (
        '\n    <script src="/ymCustomMod/renderer.js"></script>'
        '\n    <link rel="stylesheet" href="/ymCustomMod/renderer.css" />'
        '\n    <link rel="stylesheet" href="/ymCustomMod/bundled-fonts.css" />'
    )
    if "<head>" in html_text:
        return html_text.replace("<head>", "<head>" + injection, 1)
    return injection + html_text


def collect_bundled_fonts(repo_dir: Path) -> tuple[dict[str, bytes], bytes]:
    fonts_dir = repo_dir / "assets" / "fonts"
    font_files: dict[str, bytes] = {}
    css_rules: list[str] = []

    if fonts_dir.is_dir():
        for entry in sorted(fonts_dir.iterdir()):
            ext = entry.suffix.lower()
            if entry.is_file() and ext in FONT_FORMAT_MAP:
                font_files[entry.name] = entry.read_bytes()
                family = re.sub(r"[-_]+", " ", entry.stem).strip()
                fmt = FONT_FORMAT_MAP[ext]
                css_rules.append(
                    f'@font-face {{\n'
                    f'  font-family: "{family}";\n'
                    f'  src: url("/ymCustomMod/fonts/{entry.name}") format("{fmt}");\n'
                    f'  font-display: swap;\n'
                    f'}}'
                )

    bundled_css = ("\n\n".join(css_rules) + "\n").encode("utf-8") if css_rules else b""
    return font_files, bundled_css


def build_asar(src_asar: Path, out_asar: Path, repo_dir: Path) -> Path:
    with open(src_asar, "rb") as fp:
        src_header, data_start = read_asar_header(fp)

        mod_early = (repo_dir / "src" / "main" / "mod-early.js").read_bytes()
        mod_main = (repo_dir / "src" / "main" / "mod-main.js").read_bytes()
        discord_ipc = (repo_dir / "src" / "main" / "discord-ipc.js").read_bytes()
        mod_preload = (repo_dir / "src" / "preload" / "mod-preload.js").read_text(encoding="utf-8")
        mod_renderer_js = (repo_dir / "src" / "renderer" / "mod-renderer.js").read_bytes()
        mod_renderer_css = (repo_dir / "src" / "renderer" / "mod-renderer.css").read_bytes()
        bundled_fonts, bundled_fonts_css = collect_bundled_fonts(repo_dir)

        payload_chunks: list[bytes] = []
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

        def process_dir(node: dict, rel_parts: list[str]) -> dict:
            out_files = {}
            for name, meta in node.get("files", {}).items():
                cur_parts = rel_parts + [name]
                rel_path = "/".join(cur_parts)

                # Remove older mod folders if patching over a previously modified ASAR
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

        # Inject clean mod root modules (preserving vanilla package.json & userData directory!)
        new_root_files["ym-mod-early.js"] = add_packed_entry(mod_early)
        new_root_files["ym-mod-main.js"] = add_packed_entry(mod_main)
        new_root_files["ym-discord-ipc.js"] = add_packed_entry(discord_ipc)

        if "app" not in new_root_files or "files" not in new_root_files["app"]:
            raise RuntimeError("Unexpected ASAR structure: missing app/ directory")

        ym_mod_dir = {
            "renderer.js": add_packed_entry(mod_renderer_js),
            "renderer.css": add_packed_entry(mod_renderer_css),
            "bundled-fonts.css": add_packed_entry(bundled_fonts_css),
            "noop-rum.js": add_packed_entry(NOOP_RUM_JS),
            "noop-eb.js": add_packed_entry(NOOP_EB_JS),
        }
        if bundled_fonts:
            ym_mod_dir["fonts"] = {
                "files": {fname: add_packed_entry(fbytes) for fname, fbytes in bundled_fonts.items()}
            }
        new_root_files["app"]["files"]["ymCustomMod"] = {"files": ym_mod_dir}

    new_header = {"files": new_root_files}
    header_json = json.dumps(new_header, separators=(",", ":"), ensure_ascii=False).encode("utf-8")
    pad_len = (4 - (len(header_json) % 4)) % 4
    aligned_len = len(header_json) + pad_len
    pickle_header = struct.pack("<IIII", 4, aligned_len + 8, aligned_len + 4, len(header_json))

    out_asar.parent.mkdir(parents=True, exist_ok=True)
    tmp_path = out_asar.with_name(out_asar.name + ".tmp")
    with open(tmp_path, "wb") as out_fp:
        out_fp.write(pickle_header)
        out_fp.write(header_json)
        if pad_len:
            out_fp.write(b"\x00" * pad_len)
        for chunk in payload_chunks:
            out_fp.write(chunk)

    with open(tmp_path, "rb") as check_fp:
        chk_hdr, _ = read_asar_header(check_fp)
        for req_root in ("ym-mod-early.js", "ym-mod-main.js", "ym-discord-ipc.js"):
            assert req_root in chk_hdr["files"], f"Missing {req_root} in built ASAR"
        assert "ymCustomMod" in chk_hdr["files"]["app"]["files"], "Missing app/ymCustomMod in built ASAR"
        assert "yandexMusicMod" not in chk_hdr["files"]["app"]["files"], "Legacy yandexMusicMod still present"

    if out_asar != tmp_path and out_asar.suffix == ".tmp":
        os.replace(tmp_path, out_asar)
        return out_asar
    return tmp_path


def get_resources_dir(app_dir: Path) -> Path:
    for sub in ("resources", "Resources"):
        cand = app_dir / sub
        if (cand / "app.asar").exists() or (cand / "app.asar.backup").exists():
            return cand
    return app_dir / "resources"


def discover_installations() -> list[Path]:
    candidates: list[Path] = []
    if sys.platform == "win32":
        local_app = os.environ.get("LOCALAPPDATA", "")
        prog_files = os.environ.get("ProgramFiles", "")
        candidates.extend(
            [
                Path(local_app) / "Programs" / "YandexMusic",
                Path(local_app) / "Programs" / "Яндекс Музыка",
                Path(prog_files) / "YandexMusic",
                Path(local_app) / "Programs" / "YandexMusicMod",
            ]
        )
    elif sys.platform == "darwin":
        candidates.extend(
            [
                Path("/Applications/Яндекс Музыка.app/Contents"),
                Path("/Applications/Yandex Music.app/Contents"),
                Path.home() / "Applications" / "Яндекс Музыка.app" / "Contents",
            ]
        )
    else:
        candidates.extend(
            [
                Path("/opt/Яндекс Музыка"),
                Path("/opt/YandexMusic"),
                Path("/usr/lib/yandex-music"),
                Path.home() / ".local" / "share" / "YandexMusic",
            ]
        )

    found: list[Path] = []
    for cand in candidates:
        res_dir = get_resources_dir(cand)
        if (res_dir / "app.asar").exists() or (res_dir / "app.asar.backup").exists():
            if cand not in found:
                found.append(cand)
    return found


def resolve_target_client(explicit_dir: str | None) -> tuple[Path, Path]:
    if explicit_dir:
        app_dir = Path(explicit_dir).expanduser().resolve()
        res_dir = get_resources_dir(app_dir)
        if not (res_dir / "app.asar").exists() and not (res_dir / "app.asar.backup").exists():
            raise FileNotFoundError(f"В папке {app_dir} не найден resources/app.asar")
        return app_dir, res_dir

    installs = discover_installations()
    if not installs:
        raise FileNotFoundError(
            "Не найдена установленная Яндекс Музыка.\n"
            "Укажите путь вручную через: python ym_mod.py install --dir \"<путь к папке Яндекс Музыки>\""
        )
    app_dir = installs[0]
    return app_dir, get_resources_dir(app_dir)


def find_executable(app_dir: Path) -> Path | None:
    if sys.platform == "win32":
        for name in ("Яндекс Музыка.exe", "Yandex Music.exe", "YandexMusic.exe"):
            p = app_dir / name
            if p.is_file():
                return p
        for p in sorted(app_dir.glob("*.exe")):
            if not re.search(r"uninst|update", p.name, re.I):
                return p
    elif sys.platform == "darwin":
        app_bundle = app_dir.parent if app_dir.name == "Contents" else app_dir
        if app_bundle.suffix == ".app":
            return app_bundle
    return None


def kill_app(app_dir: Path):
    if sys.platform == "win32":
        dir_str = str(app_dir).replace("'", "''")
        ps_cmd = (
            f"Get-CimInstance Win32_Process | Where-Object {{ "
            f"$_.ExecutablePath -like '{dir_str}\\*' "
            f"}} | ForEach-Object {{ Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }}"
        )
        subprocess.run(
            ["powershell", "-NoProfile", "-NonInteractive", "-Command", ps_cmd],
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
        )
        time.sleep(1.2)
    else:
        dir_str = str(app_dir)
        subprocess.run(["pkill", "-f", dir_str], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        time.sleep(0.8)


def launch_app(app_dir: Path):
    exe = find_executable(app_dir)
    if not exe:
        print("Готово! Запустите Яндекс Музыку вручную.")
        return
    try:
        if sys.platform == "win32":
            os.startfile(str(exe))
        elif sys.platform == "darwin":
            subprocess.Popen(["open", str(exe)], close_fds=True)
        else:
            subprocess.Popen([str(exe)], close_fds=True)
    except OSError:
        print(f"Готово! Запустите клиент вручную: {exe}")


def inspect_asar_status(asar_path: Path) -> dict:
    with open(asar_path, "rb") as fp:
        hdr, ds = read_asar_header(fp)
        root_files = hdr.get("files", {})
        app_files = root_files.get("app", {}).get("files", {})
        pkg = {}
        if "package.json" in root_files:
            try:
                pkg = json.loads(read_asar_bytes(fp, ds, root_files["package.json"]).decode("utf-8"))
            except Exception:
                pass
        return {
            "name": pkg.get("name", "?"),
            "version": pkg.get("version", "?"),
            "has_mod": "ym-mod-early.js" in root_files and "ymCustomMod" in app_files,
            "has_legacy_mod": "yandexMusicMod" in app_files,
            "size_mb": asar_path.stat().st_size / (1024 * 1024),
        }


def cmd_status(args):
    installs = discover_installations()
    if args.dir:
        explicit = Path(args.dir).expanduser().resolve()
        if explicit not in installs:
            installs.insert(0, explicit)

    if not installs:
        print("Клиенты Яндекс Музыки в стандартных путях не найдены.")
        return 1

    for idx, app_dir in enumerate(installs, 1):
        res_dir = get_resources_dir(app_dir)
        asar = res_dir / "app.asar"
        backup = res_dir / "app.asar.backup"
        print(f"[{idx}] {app_dir}")
        if asar.exists():
            info = inspect_asar_status(asar)
            state = "YM Studio Mod" if info["has_mod"] else ("Legacy Mod" if info["has_legacy_mod"] else "Original (Vanilla)")
            print(f"    app.asar: {state} | {info['name']} v{info['version']} ({info['size_mb']:.2f} MB)")
        else:
            print("    app.asar: отсутствует")
        print(f"    backup:   {'есть (' + str(round(backup.stat().st_size / 1048576, 2)) + ' MB)' if backup.exists() else 'нет'}")
    return 0


def cmd_build(args):
    repo_dir = Path(__file__).resolve().parent
    if args.asar:
        src_asar = Path(args.asar).expanduser().resolve()
    else:
        _, res_dir = resolve_target_client(args.dir)
        backup = res_dir / "app.asar.backup"
        src_asar = backup if backup.exists() and not args.from_current else (res_dir / "app.asar")

    if not src_asar.is_file():
        print(f"Ошибка: исходный ASAR не найден: {src_asar}", file=sys.stderr)
        return 1

    out_asar = Path(args.out).expanduser().resolve() if args.out else src_asar.with_name("app.asar.tmp")
    tmp_path = build_asar(src_asar, out_asar, repo_dir)
    if out_asar != tmp_path:
        os.replace(tmp_path, out_asar)
    old_mb = src_asar.stat().st_size / (1024 * 1024)
    new_mb = out_asar.stat().st_size / (1024 * 1024)
    print(f"Сборка завершена: {out_asar} ({old_mb:.2f} MB -> {new_mb:.2f} MB)")
    return 0


def cmd_install(args):
    repo_dir = Path(__file__).resolve().parent
    app_dir, res_dir = resolve_target_client(args.dir)
    asar_path = res_dir / "app.asar"
    backup_path = res_dir / "app.asar.backup"

    if not asar_path.exists():
        print(f"Ошибка: не найден {asar_path}", file=sys.stderr)
        return 1

    if not backup_path.exists():
        print(f"Создание резервной копии: {backup_path}")
        shutil.copy2(asar_path, backup_path)

    src_asar = asar_path if args.from_current else backup_path
    print(f"Клиент: {app_dir}")
    print(f"Сборка пропатченного app.asar из {src_asar.name}...")
    tmp_asar = build_asar(src_asar, asar_path, repo_dir)
    print(
        f"Готово: {src_asar.stat().st_size / 1048576:.2f} MB -> {tmp_asar.stat().st_size / 1048576:.2f} MB"
    )

    if not args.no_kill:
        print("Закрытие процессов клиента...")
        kill_app(app_dir)

    for _ in range(5):
        try:
            os.replace(tmp_asar, asar_path)
            break
        except PermissionError:
            time.sleep(0.8)
    else:
        print(
            "\n[!] Файл app.asar заблокирован запущенным процессом Яндекс Музыки.\n"
            "    Закройте приложение полностью (иконка в трее -> Выйти)\n"
            "    или запустите команду в терминале от имени администратора.",
            file=sys.stderr,
        )
        return 2

    print("Мод успешно установлен!")
    if args.launch:
        launch_app(app_dir)
    return 0


def cmd_restore(args):
    app_dir, res_dir = resolve_target_client(args.dir)
    asar_path = res_dir / "app.asar"
    backup_path = res_dir / "app.asar.backup"

    if not backup_path.exists():
        print(f"Ошибка: резервная копия не найдена: {backup_path}", file=sys.stderr)
        return 1

    if not args.no_kill:
        print("Закрытие процессов клиента...")
        kill_app(app_dir)

    for _ in range(5):
        try:
            os.replace(backup_path, asar_path)
            break
        except PermissionError:
            time.sleep(0.8)
    else:
        print(
            "\n[!] Не удалось заменить app.asar — закройте клиент полностью или запустите терминал от имени администратора.",
            file=sys.stderr,
        )
        return 2

    print(f"Оригинальный app.asar восстановлен в {app_dir}")
    if args.launch:
        launch_app(app_dir)
    return 0


def interactive_menu() -> int:
    print("=== YM Studio Mod (Open-Source CLI) ===\n")
    cmd_status(argparse.Namespace(dir=None))
    print("\nВыберите действие:")
    print("  1. Установить / обновить мод")
    print("  2. Восстановить оригинальный app.asar из бэкапа")
    print("  3. Только собрать app.asar.tmp (без замены)")
    print("  0. Выход")
    choice = input("\nНомер: ").strip()
    if choice == "1":
        return cmd_install(argparse.Namespace(dir=None, from_current=False, launch=True, no_kill=False))
    if choice == "2":
        return cmd_restore(argparse.Namespace(dir=None, launch=True, no_kill=False))
    if choice == "3":
        return cmd_build(argparse.Namespace(dir=None, asar=None, out=None, from_current=False))
    return 0


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        prog="ym_mod.py",
        description="Open-source patcher & optimizer for official Yandex Music Desktop",
    )
    sub = parser.add_subparsers(dest="command")

    p_status = sub.add_parser("status", help="Показать найденные клиенты и статус мода")
    p_status.add_argument("--dir", help="Путь к папке с установленной Яндекс Музыкой")

    p_inst = sub.add_parser("install", help="Установить или обновить мод поверх клиента")
    p_inst.add_argument("--dir", help="Путь к папке с установленной Яндекс Музыкой")
    p_inst.add_argument("--from-current", action="store_true", help="Патчить текущий app.asar вместо backup")
    p_inst.add_argument("--launch", action="store_true", help="Запустить приложение после установки")
    p_inst.add_argument("--no-kill", action="store_true", help="Не закрывать клиент автоматически")

    p_rest = sub.add_parser("restore", help="Восстановить оригинальный app.asar из app.asar.backup")
    p_rest.add_argument("--dir", help="Путь к папке с установленной Яндекс Музыкой")
    p_rest.add_argument("--launch", action="store_true", help="Запустить приложение после восстановления")
    p_rest.add_argument("--no-kill", action="store_true", help="Не закрывать клиент автоматически")

    p_build = sub.add_parser("build", help="Собрать пропатченный app.asar без установки")
    p_build.add_argument("--dir", help="Путь к папке клиента")
    p_build.add_argument("--asar", help="Путь к исходному app.asar")
    p_build.add_argument("--out", help="Путь к выходному файлу ASAR")
    p_build.add_argument("--from-current", action="store_true", help="Брать app.asar вместо app.asar.backup")

    return parser


def main() -> int:
    setup_utf8_console()
    parser = build_parser()
    args = parser.parse_args()

    try:
        if args.command is None:
            return interactive_menu()
        if args.command == "status":
            return cmd_status(args)
        if args.command == "install":
            return cmd_install(args)
        if args.command == "restore":
            return cmd_restore(args)
        if args.command == "build":
            return cmd_build(args)
    except Exception as exc:
        print(f"Ошибка: {exc}", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
