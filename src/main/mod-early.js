"use strict";

const fs = require("fs");
const path = require("path");
const electron = require("electron");

const MOD_DEFAULTS = {
  "theme/enabled": true,
  "theme/preset": "midnight",
  "theme/accent": "#4A9EFF",
  "theme/bgColor": "#0B0F17",
  "theme/surfaceColor": "#111827",
  "theme/playerColor": "#0F172A",
  "theme/textColor": "",
  "theme/replacePlayerColor": true,
  "theme/surfaceOpacity": 82,
  "theme/playerOpacity": 88,
  "theme/headerOpacity": 45,
  "theme/bannerGradientOpacity": 35,
  "theme/headerBlur": 8,
  "theme/headerColor": "",
  "theme/cleanFullscreen": true,
  "theme/fullscreenBackdropDim": 0,
  "theme/glassBlur": 14,
  "theme/borderRadius": 16,
  "theme/hideExplicit": false,
  "theme/hideMenuItems": ["kids", "non-music"],
  "theme/hidePromo": true,
  "theme/scale": 1,
  "theme/customCss": "",

  "wallpaper/mode": "none", // none | file | url | trackCover | gradient
  "wallpaper/assetName": "",
  "wallpaper/isVideo": false,
  "wallpaper/url": "",
  "wallpaper/gradient": "linear-gradient(135deg, #0f172a 0%, #1e1b4b 50%, #311042 100%)",
  "wallpaper/fit": "cover", // cover | contain | fill | tile
  "wallpaper/blur": 12,
  "wallpaper/dim": 45,
  "wallpaper/opacity": 90,
  "wallpaper/saturate": 115,

  "font/enabled": false,
  "font/family": "Segoe UI",
  "font/headingFamily": "",
  "font/customAssetName": "",
  "font/customFamilyName": "",
  "font/sizeScale": 100,
  "font/weight": "normal",
  "font/letterSpacing": 0,

  "discord/enabled": true,
  "discord/clientId": "",
  "discord/activityType": "listening", // listening (type 2) | playing (type 0)
  "discord/displayType": "details", // details | name | state
  "discord/showTimestamps": true,
  "discord/showPaused": true,
  "discord/showCover": true,
  "discord/showButton": true,
  "discord/showModButton": true,
  "discord/showAlbum": true,

  "perf/ecoBackground": true,
  "perf/disableVibe": false,
  "perf/liteVibe": false,
  "perf/liteUi": false,
  "perf/fpsLimit": 0, // 0 = native, 60, 30, 24
  "perf/blockTelemetry": true,
  "perf/autoTrimMemory": true,
  "perf/lowMemoryMode": true,
  "perf/v8HeapMB": 256,
  "perf/disableHardwareAcceleration": false,
  "perf/lowPowerGpu": false,
  "perf/minimizeToTray": false,
  "perf/closeToTrayAlways": false,

  "devtools/enabled": false,
  "devtools/systemToolbar": false,
};

function getSettingsPath() {
  return path.join(electron.app.getPath("userData"), "mod_settings.json");
}

function getAssetsDir() {
  return path.join(electron.app.getPath("userData"), "mod_assets");
}

function migrateLegacyKeys(raw) {
  const merged = { ...MOD_DEFAULTS, ...(raw && typeof raw === "object" ? raw : {}) };
  if (raw && typeof raw === "object") {
    if (raw["custom-themes/enabled"] !== undefined && raw["theme/enabled"] === undefined) {
      merged["theme/enabled"] = Boolean(raw["custom-themes/enabled"]);
    }
    if (raw["custom-themes/accent"] && raw["theme/accent"] === undefined) {
      merged["theme/accent"] = String(raw["custom-themes/accent"]);
    }
    if (raw["custom-themes/playerColorsReplace"] !== undefined && raw["theme/replacePlayerColor"] === undefined) {
      merged["theme/replacePlayerColor"] = Boolean(raw["custom-themes/playerColorsReplace"]);
    }
    if (raw["custom-themes/disableVibeAnimation"] !== undefined && raw["perf/disableVibe"] === undefined) {
      merged["perf/disableVibe"] = Boolean(raw["custom-themes/disableVibeAnimation"]);
    }
    if (raw["custom-themes/disableExplicitMark"] !== undefined && raw["theme/hideExplicit"] === undefined) {
      merged["theme/hideExplicit"] = Boolean(raw["custom-themes/disableExplicitMark"]);
    }
    if (Array.isArray(raw["custom-themes/hideMenuItems"]) && raw["theme/hideMenuItems"] === undefined) {
      merged["theme/hideMenuItems"] = raw["custom-themes/hideMenuItems"];
    }
    if (raw["font-changer/enabled"] !== undefined && raw["font/enabled"] === undefined) {
      merged["font/enabled"] = Boolean(raw["font-changer/enabled"]);
    }
    if ((raw["font-changer/savedFont"] || raw["font-changer/font"]) && raw["font/family"] === undefined) {
      merged["font/family"] = String(raw["font-changer/savedFont"] || raw["font-changer/font"]);
    }
    if (raw["scale-changer/savedScale"] !== undefined && raw["theme/scale"] === undefined) {
      merged["theme/scale"] = Number(raw["scale-changer/savedScale"]) || 1;
    }
    if (raw["discordRPC/enabled"] !== undefined && raw["discord/enabled"] === undefined) {
      merged["discord/enabled"] = Boolean(raw["discordRPC/enabled"]);
    }
  }
  return merged;
}

function readSettingsSync() {
  const settingsPath = getSettingsPath();
  try {
    if (!fs.existsSync(settingsPath)) {
      return { ...MOD_DEFAULTS };
    }
    const raw = JSON.parse(fs.readFileSync(settingsPath, "utf8"));
    return migrateLegacyKeys(raw);
  } catch {
    return { ...MOD_DEFAULTS };
  }
}

const initialSettings = readSettingsSync();
const enableSystemToolbar = Boolean(initialSettings["devtools/systemToolbar"]);

// Apply Chromium memory & CPU optimization flags before app ready
const lowMem = initialSettings["perf/lowMemoryMode"] !== false;
const heapMB = Number(initialSettings["perf/v8HeapMB"]);
const effectiveHeap = Number.isFinite(heapMB) && heapMB >= 192 && heapMB <= 2048 ? Math.round(heapMB) : 256;
const jsFlags = lowMem
  ? `--max-old-space-size=${effectiveHeap} --optimize-for-size`
  : `--max-old-space-size=${effectiveHeap}`;
electron.app.commandLine.appendSwitch("js-flags", jsFlags);

if (lowMem) {
  electron.app.commandLine.appendSwitch("enable-low-end-device-mode");
  electron.app.commandLine.appendSwitch("renderer-process-limit", "2");
}

electron.app.commandLine.appendSwitch("disk-cache-size", String(64 * 1024 * 1024));
electron.app.commandLine.appendSwitch("media-cache-size", String(48 * 1024 * 1024));

const disabledFeatures = [
  "BackForwardCache",
  "WinDelaySpellcheckServiceInit",
  "ScreenAIOCREnabled",
  "MediaRouter",
  "OptimizationHints",
  "AutofillServerCommunication",
  "CertificateTransparencyComponentUpdater",
];
electron.app.commandLine.appendSwitch("disable-features", disabledFeatures.join(","));

if (initialSettings["perf/blockTelemetry"] !== false) {
  electron.app.commandLine.appendSwitch("disable-background-networking");
  electron.app.commandLine.appendSwitch("disable-breakpad");
  electron.app.commandLine.appendSwitch("disable-component-update");
  electron.app.commandLine.appendSwitch("disable-domain-reliability");
  electron.app.commandLine.appendSwitch("disable-sync");
  electron.app.commandLine.appendSwitch("metrics-recording-only");
  electron.app.commandLine.appendSwitch("disable-default-apps");
  electron.app.commandLine.appendSwitch("no-pings");
}

if (initialSettings["perf/lowPowerGpu"]) {
  electron.app.commandLine.appendSwitch("force_low_power_gpu");
}

if (initialSettings["perf/disableHardwareAcceleration"]) {
  electron.app.disableHardwareAcceleration();
}

global.__ymCustomModEarly = {
  MOD_DEFAULTS,
  readSettingsSync,
  getSettingsPath,
  getAssetsDir,
  initialSettings,
};
