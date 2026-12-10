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


def strip_js_call(src: str, call_prefix_pattern: str) -> str:
    """Remove full JS function call statements matching call_prefix_pattern with balanced parens."""
    pattern = re.compile(call_prefix_pattern)
    out = src
    while True:
        m = pattern.search(out)
        if not m:
            break
        open_idx = out.find("(", m.start())
        if open_idx == -1:
            break
        depth = 0
        in_quote = None
        escaped = False
        end_idx = -1
        for i in range(open_idx, len(out)):
            ch = out[i]
            if in_quote:
                if escaped:
                    escaped = False
                elif ch == "\\":
                    escaped = True
                elif ch == in_quote:
                    in_quote = None
                continue
            if ch in ("'", '"', "`"):
                in_quote = ch
                continue
            if ch == "(":
                depth += 1
            elif ch == ")":
                depth -= 1
                if depth == 0:
                    end_idx = i + 1
                    break
        if end_idx == -1:
            break
        while end_idx < len(out) and out[end_idx] in (" ", "\t"):
            end_idx += 1
        if end_idx < len(out) and out[end_idx] == ";":
            end_idx += 1
        start_idx = m.start()
        while start_idx > 0 and out[start_idx - 1] in (" ", "\t"):
            start_idx -= 1
        if start_idx > 0 and out[start_idx - 1] == "\n":
            start_idx -= 1
            if start_idx > 0 and out[start_idx - 1] == "\r":
                start_idx -= 1
        out = out[:start_idx] + out[end_idx:]
    return out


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

    # Strip previous third-party webRequest filters / Ctrl+Shift+I inside createWindow cleanly
    cw_block = strip_js_call(
        cw_block,
        r"window\.webContents\.session\.webRequest\.onBeforeRequest\s*\(",
    )
    cw_block = strip_js_call(
        cw_block,
        r"window\.webContents\.session\.webRequest\.onBeforeSendHeaders\s*\(",
    )
    cw_block = strip_js_call(
        cw_block,
        r'(?://\s*Register\s+Ctrl\+Shift\+I[^\n]*\r?\n\s*)?electron\.globalShortcut\.register\(\s*"CommandOrControl\+Shift\+I"',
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


LEGACY_FONT_ALIASES = {
    "Andy-Bold.woff2": ("Terraria", "700"),
    "Minecraft.woff2": ("Minecraft", "400"),
    "JetBrainsMono-Regular.woff2": ("JetBrains Mono", "400"),
}


def collect_bundled_fonts(
    repo_dir: Path,
    src_header: dict | None = None,
    fp=None,
    data_start: int = 0,
) -> tuple[dict[str, bytes], bytes]:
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

    # Optional fallback: carry over bundled .woff2 fonts if patching a backup that already contains them
    if src_header and fp is not None:
        old_mod_files = (
            src_header.get("files", {})
            .get("app", {})
            .get("files", {})
            .get("yandexMusicMod", {})
            .get("files", {})
        )
        for fname, (family, weight) in LEGACY_FONT_ALIASES.items():
            if fname in old_mod_files and fname not in font_files:
                font_files[fname] = read_asar_bytes(fp, data_start, old_mod_files[fname])
                css_rules.append(
                    f'@font-face {{\n'
                    f'  font-family: "{family}";\n'
                    f'  src: url("/ymCustomMod/fonts/{fname}") format("woff2");\n'
                    f'  font-weight: {weight};\n'
                    f'  font-style: normal;\n'
                    f'  font-display: swap;\n'
                    f'}}'
                )

    bundled_css = ("\n\n".join(css_rules) + "\n").encode("utf-8") if css_rules else b""
    return font_files, bundled_css


def get_repo_root() -> Path:
    if getattr(sys, "frozen", False) and hasattr(sys, "_MEIPASS"):
        return Path(sys._MEIPASS)
    return Path(__file__).resolve().parent


def build_asar(src_asar: Path, out_asar: Path, repo_dir: Path, include_fonts: bool = True) -> Path:
    with open(src_asar, "rb") as fp:
        src_header, data_start = read_asar_header(fp)

        mod_early = (repo_dir / "src" / "main" / "mod-early.js").read_bytes()
        mod_main = (repo_dir / "src" / "main" / "mod-main.js").read_bytes()
        discord_ipc = (repo_dir / "src" / "main" / "discord-ipc.js").read_bytes()
        mod_preload = (repo_dir / "src" / "preload" / "mod-preload.js").read_text(encoding="utf-8")
        mod_renderer_js = (repo_dir / "src" / "renderer" / "mod-renderer.js").read_bytes()
        mod_renderer_css = (repo_dir / "src" / "renderer" / "mod-renderer.css").read_bytes()
        bundled_fonts, bundled_fonts_css = (
            collect_bundled_fonts(repo_dir, src_header, fp, data_start)
            if include_fonts
            else ({}, b"")
        )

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


def normalize_client_dir(raw_path: str | Path) -> Path:
    clean = str(raw_path).strip().strip('"').strip("'")
    p = Path(clean).expanduser().resolve()
    if p.is_file():
        if p.name in ("app.asar", "app.asar.backup") and p.parent.name.lower() == "resources":
            return p.parent.parent
        return p.parent
    if p.is_dir():
        if p.name.lower() == "resources" and ((p / "app.asar").exists() or (p / "app.asar.backup").exists()):
            return p.parent
        res_here = get_resources_dir(p)
        if (res_here / "app.asar").exists() or (res_here / "app.asar.backup").exists():
            return p
        # If user selected parent folder like Programs/, probe 1 level down
        for child_name in ("YandexMusic", "Яндекс Музыка", "Yandex Music", "YandexMusicMod"):
            sub = p / child_name
            if sub.is_dir():
                sub_res = get_resources_dir(sub)
                if (sub_res / "app.asar").exists() or (sub_res / "app.asar.backup").exists():
                    return sub
    return p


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


def inspect_client_dir(raw_path: str | Path) -> dict:
    try:
        app_dir = normalize_client_dir(raw_path)
    except Exception as exc:
        return {"valid": False, "error": f"Некорректный путь: {exc}"}

    res_dir = get_resources_dir(app_dir)
    asar = res_dir / "app.asar"
    backup = res_dir / "app.asar.backup"
    if not asar.exists() and not backup.exists():
        return {
            "valid": False,
            "app_dir": app_dir,
            "res_dir": res_dir,
            "asar": asar,
            "backup": backup,
            "error": "В выбранной папке не найден resources/app.asar",
        }

    info = None
    target_to_read = asar if asar.exists() else backup
    try:
        info = inspect_asar_status(target_to_read)
    except Exception as exc:
        return {
            "valid": False,
            "app_dir": app_dir,
            "res_dir": res_dir,
            "asar": asar,
            "backup": backup,
            "error": f"Не удалось прочитать app.asar: {exc}",
        }

    return {
        "valid": True,
        "app_dir": app_dir,
        "res_dir": res_dir,
        "asar": asar,
        "backup": backup,
        "has_backup": backup.exists(),
        "info": info,
        "error": "",
    }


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
        meta = inspect_client_dir(explicit_dir)
        if not meta["valid"]:
            raise FileNotFoundError(f"{meta['error']}: {meta.get('app_dir', explicit_dir)}")
        return meta["app_dir"], meta["res_dir"]

    installs = discover_installations()
    if not installs:
        raise FileNotFoundError(
            "Не найдена установленная Яндекс Музыка.\n"
            "Укажите путь до Яндекс Музыки вручную (--dir \"<путь>\") или через графический установщик."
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
            creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
        )
        time.sleep(1.2)
    else:
        dir_str = str(app_dir)
        subprocess.run(["pkill", "-f", dir_str], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        time.sleep(0.8)


def launch_app(app_dir: Path, log_cb=print):
    exe = find_executable(app_dir)
    if not exe:
        log_cb("Готово! Запустите Яндекс Музыку вручную.")
        return
    try:
        if sys.platform == "win32":
            os.startfile(str(exe))
        elif sys.platform == "darwin":
            subprocess.Popen(["open", str(exe)], close_fds=True)
        else:
            subprocess.Popen([str(exe)], close_fds=True)
    except OSError:
        log_cb(f"Готово! Запустите клиент вручную: {exe}")


def create_desktop_shortcut(app_dir: Path, log_cb=print) -> Path | None:
    if sys.platform != "win32":
        return None
    exe = find_executable(app_dir)
    if not exe:
        return None
    ps_script = (
        "$desk = [Environment]::GetFolderPath('Desktop'); "
        "$lnk = Join-Path $desk 'Яндекс Музыка (YM Studio Mod).lnk'; "
        "$sh = New-Object -ComObject WScript.Shell; "
        "$sc = $sh.CreateShortcut($lnk); "
        f"$sc.TargetPath = '{str(exe).replace(chr(39), chr(39)*2)}'; "
        f"$sc.WorkingDirectory = '{str(app_dir).replace(chr(39), chr(39)*2)}'; "
        "$sc.Description = 'Яндекс Музыка с модом YM Studio Mod'; "
        "$sc.Save(); "
        "Write-Output $lnk"
    )
    res = subprocess.run(
        ["powershell", "-NoProfile", "-NonInteractive", "-Command", ps_script],
        capture_output=True,
        text=True,
        creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
    )
    if res.returncode == 0 and res.stdout.strip():
        lnk_path = Path(res.stdout.strip())
        log_cb(f"Создан ярлык на Рабочем столе: {lnk_path}")
        return lnk_path
    return None


def install_mod(
    source_dir: str | Path | None = None,
    dest_dir: str | Path | None = None,
    *,
    from_current: bool = False,
    launch: bool = False,
    no_kill: bool = False,
    create_shortcut: bool = False,
    include_fonts: bool = True,
    log_cb=print,
    repo_dir: Path | None = None,
) -> dict:
    repo = repo_dir or get_repo_root()
    src_app_dir, src_res_dir = resolve_target_client(str(source_dir) if source_dir else None)
    src_asar = src_res_dir / "app.asar"
    src_backup = src_res_dir / "app.asar.backup"

    if dest_dir and str(dest_dir).strip():
        dst_app_dir = normalize_client_dir(dest_dir)
        if len(dst_app_dir.parts) <= 1:
            raise ValueError("Нельзя устанавливать прямо в корень диска — выберите или создайте папку.")
    else:
        dst_app_dir = src_app_dir

    same_dir = dst_app_dir == src_app_dir
    if not same_dir:
        try:
            if dst_app_dir.is_relative_to(src_app_dir) or src_app_dir.is_relative_to(dst_app_dir):
                raise ValueError(
                    "Папка установки не может находиться внутри исходной Яндекс Музыки (и наоборот)."
                )
        except AttributeError:
            pass

    if not same_dir:
        if not no_kill and dst_app_dir.exists():
            log_cb(f"Закрытие процессов в папке назначения: {dst_app_dir}")
            kill_app(dst_app_dir)

        log_cb(f"Копирование клиента Яндекс Музыки:\n  из: {src_app_dir}\n   в: {dst_app_dir}")
        dst_app_dir.mkdir(parents=True, exist_ok=True)
        shutil.copytree(
            src_app_dir,
            dst_app_dir,
            dirs_exist_ok=True,
            symlinks=(sys.platform != "win32"),
            ignore=shutil.ignore_patterns("*.asar.tmp", "*.tmp"),
        )
        dst_res_dir = get_resources_dir(dst_app_dir)
        dst_asar = dst_res_dir / "app.asar"
        dst_backup = dst_res_dir / "app.asar.backup"
        if not dst_backup.exists():
            if src_backup.exists():
                shutil.copy2(src_backup, dst_backup)
            elif dst_asar.exists():
                shutil.copy2(dst_asar, dst_backup)
        patch_src = dst_asar if from_current else (dst_backup if dst_backup.exists() else dst_asar)
    else:
        dst_res_dir = src_res_dir
        dst_asar = src_asar
        dst_backup = src_backup
        if not dst_asar.exists() and not dst_backup.exists():
            raise FileNotFoundError(f"Не найден {dst_asar}")
        if not dst_backup.exists() and dst_asar.exists():
            log_cb(f"Создание резервной копии: {dst_backup}")
            shutil.copy2(dst_asar, dst_backup)
        patch_src = dst_asar if (from_current and dst_asar.exists()) else dst_backup

    log_cb(f"Источник сборки: {patch_src}")
    tmp_asar = build_asar(patch_src, dst_asar, repo, include_fonts=include_fonts)
    old_mb = patch_src.stat().st_size / 1048576
    new_mb = tmp_asar.stat().st_size / 1048576
    log_cb(f"ASAR собран и проверен (SHA-256): {old_mb:.2f} MB -> {new_mb:.2f} MB")

    if same_dir and not no_kill:
        log_cb("Закрытие процессов клиента...")
        kill_app(dst_app_dir)

    for _ in range(5):
        try:
            os.replace(tmp_asar, dst_asar)
            break
        except PermissionError as exc:
            time.sleep(0.8)
            last_err = exc
    else:
        raise PermissionError(
            "Файл app.asar заблокирован запущенным процессом Яндекс Музыки.\n"
            "Полностью закройте приложение (иконка в трее -> Выйти) или запустите установщик от имени администратора."
        )

    shortcut_path = create_desktop_shortcut(dst_app_dir, log_cb=log_cb) if create_shortcut else None
    log_cb(f"Мод успешно установлен в: {dst_app_dir}")

    if launch:
        launch_app(dst_app_dir, log_cb=log_cb)

    return {
        "source_dir": src_app_dir,
        "dest_dir": dst_app_dir,
        "asar_path": dst_asar,
        "backup_path": dst_backup,
        "old_mb": old_mb,
        "new_mb": new_mb,
        "shortcut": shortcut_path,
    }


def restore_mod(
    target_dir: str | Path | None = None,
    *,
    launch: bool = False,
    no_kill: bool = False,
    log_cb=print,
) -> Path:
    app_dir, res_dir = resolve_target_client(str(target_dir) if target_dir else None)
    asar_path = res_dir / "app.asar"
    backup_path = res_dir / "app.asar.backup"

    if not backup_path.exists():
        raise FileNotFoundError(f"Резервная копия не найдена: {backup_path}")

    if not no_kill:
        log_cb("Закрытие процессов клиента...")
        kill_app(app_dir)

    for _ in range(5):
        try:
            os.replace(backup_path, asar_path)
            break
        except PermissionError:
            time.sleep(0.8)
    else:
        raise PermissionError(
            "Не удалось заменить app.asar — закройте клиент полностью или запустите от имени администратора."
        )

    log_cb(f"Оригинальный app.asar восстановлен в: {app_dir}")
    if launch:
        launch_app(app_dir, log_cb=log_cb)
    return app_dir


def cmd_status(args):
    installs = discover_installations()
    if args.dir:
        explicit = normalize_client_dir(args.dir)
        if explicit not in installs:
            installs.insert(0, explicit)

    if not installs:
        print("Клиенты Яндекс Музыки в стандартных путях не найдены.")
        print("Укажите путь вручную: python ym_mod.py install --dir \"<путь к Яндекс Музыке>\"")
        return 1

    for idx, app_dir in enumerate(installs, 1):
        meta = inspect_client_dir(app_dir)
        print(f"[{idx}] {app_dir}")
        if meta["valid"]:
            info = meta["info"]
            state = (
                "YM Studio Mod"
                if info["has_mod"]
                else ("Legacy Mod" if info["has_legacy_mod"] else "Original (Vanilla)")
            )
            print(f"    app.asar: {state} | {info['name']} v{info['version']} ({info['size_mb']:.2f} MB)")
            bkp = meta["backup"]
            print(f"    backup:   {'есть (' + str(round(bkp.stat().st_size / 1048576, 2)) + ' MB)' if bkp.exists() else 'нет'}")
        else:
            print(f"    ошибка: {meta['error']}")
    return 0


def cmd_build(args):
    repo_dir = get_repo_root()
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
    old_mb = src_asar.stat().st_size / 1048576
    new_mb = out_asar.stat().st_size / 1048576
    print(f"Сборка завершена: {out_asar} ({old_mb:.2f} MB -> {new_mb:.2f} MB)")
    return 0


def cmd_install(args):
    try:
        install_mod(
            source_dir=args.dir,
            dest_dir=args.dest,
            from_current=args.from_current,
            launch=args.launch,
            no_kill=args.no_kill,
            create_shortcut=args.shortcut,
        )
        return 0
    except PermissionError as exc:
        print(f"\n[!] {exc}", file=sys.stderr)
        return 2


def cmd_restore(args):
    try:
        restore_mod(target_dir=args.dir, launch=args.launch, no_kill=args.no_kill)
        return 0
    except PermissionError as exc:
        print(f"\n[!] {exc}", file=sys.stderr)
        return 2


def cmd_gui():
    import installer
    return installer.main()


def interactive_menu() -> int:
    print("=== YM Studio Mod (Установщик) ===\n")
    found = discover_installations()
    if found:
        cmd_status(argparse.Namespace(dir=None))
    else:
        print("Автопоиск не нашёл папку Яндекс Музыки — путь можно указать вручную.")

    print("\nВыберите действие:")
    print("  1. Установить мод (указать путь до Яндекс Музыки и куда ставить)")
    print("  2. Открыть графический установщик (окно)")
    print("  3. Восстановить оригинальный app.asar")
    print("  4. Проверить статус")
    print("  0. Выход")
    choice = input("\nНомер: ").strip()

    if choice == "2":
        return cmd_gui()
    if choice == "4":
        return cmd_status(argparse.Namespace(dir=None))

    if choice == "1":
        default_src = str(found[0]) if found else ""
        prompt_src = f"Путь до установленной Яндекс Музыки [{default_src or 'введите путь'}]: "
        src_in = input(prompt_src).strip() or default_src
        if not src_in:
            print("Не указан путь до Яндекс Музыки.")
            return 1
        dst_in = input("Куда установить мод [Enter — в ту же папку поверх клиента]: ").strip()
        try:
            install_mod(source_dir=src_in, dest_dir=dst_in or None, launch=True)
            return 0
        except PermissionError as exc:
            print(f"\n[!] {exc}", file=sys.stderr)
            return 2

    if choice == "3":
        default_src = str(found[0]) if found else ""
        src_in = input(f"Папка клиента для отката [{default_src or 'введите путь'}]: ").strip() or default_src
        if not src_in:
            print("Не указана папка клиента.")
            return 1
        try:
            restore_mod(target_dir=src_in, launch=True)
            return 0
        except PermissionError as exc:
            print(f"\n[!] {exc}", file=sys.stderr)
            return 2

    return 0


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        prog="ym_mod.py",
        description="Open-source installer, patcher & optimizer for Yandex Music Desktop",
    )
    sub = parser.add_subparsers(dest="command")

    p_status = sub.add_parser("status", help="Показать найденные клиенты и статус мода")
    p_status.add_argument("--dir", help="Путь к папке с установленной Яндекс Музыкой")

    p_inst = sub.add_parser("install", help="Установить или обновить мод")
    p_inst.add_argument("--dir", help="Путь до установленной Яндекс Музыки (источник)")
    p_inst.add_argument("--dest", help="Куда установить мод (если не указано — поверх --dir)")
    p_inst.add_argument("--from-current", action="store_true", help="Патчить текущий app.asar вместо backup")
    p_inst.add_argument("--launch", action="store_true", help="Запустить приложение после установки")
    p_inst.add_argument("--shortcut", action="store_true", help="Создать ярлык на Рабочем столе (Windows)")
    p_inst.add_argument("--no-kill", action="store_true", help="Не закрывать клиент автоматически")

    p_rest = sub.add_parser("restore", help="Восстановить оригинальный app.asar из app.asar.backup")
    p_rest.add_argument("--dir", help="Путь к папке с установленным модом")
    p_rest.add_argument("--launch", action="store_true", help="Запустить приложение после восстановления")
    p_rest.add_argument("--no-kill", action="store_true", help="Не закрывать клиент автоматически")

    p_build = sub.add_parser("build", help="Собрать пропатченный app.asar без установки")
    p_build.add_argument("--dir", help="Путь к папке клиента")
    p_build.add_argument("--asar", help="Путь к исходному app.asar")
    p_build.add_argument("--out", help="Путь к выходному файлу ASAR")
    p_build.add_argument("--from-current", action="store_true", help="Брать app.asar вместо app.asar.backup")

    sub.add_parser("gui", help="Запустить графический установщик")
    return parser


def main() -> int:
    setup_utf8_console()
    parser = build_parser()
    args = parser.parse_args()

    try:
        if args.command is None:
            return interactive_menu()
        if args.command == "gui":
            return cmd_gui()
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
