"use strict";

const fs = require("fs");
const path = require("path");
const { execFile } = require("child_process");
const electron = require("electron");
let log = console;
try {
  log = require("electron-log");
} catch {}
const { DiscordIpcClient: Client } = (() => {
  const packed = path.join(__dirname, "ym-discord-ipc.js");
  return fs.existsSync(packed) ? require(packed) : require("./discord-ipc.js");
})();

function initModMain(mainWindow) {
  const early = global.__ymCustomModEarly;
  const MOD_DEFAULTS = early.MOD_DEFAULTS;
  const settingsPath = early.getSettingsPath();
  const assetsDir = early.getAssetsDir();
  const wallpapersDir = path.join(assetsDir, "wallpapers");
  const fontsDir = path.join(assetsDir, "fonts");

  fs.mkdirSync(wallpapersDir, { recursive: true });
  fs.mkdirSync(fontsDir, { recursive: true });

  let settings = early.readSettingsSync();
  let saveTimer = null;

  function persistSettingsNow() {
    try {
      fs.mkdirSync(path.dirname(settingsPath), { recursive: true });
      fs.writeFileSync(settingsPath, JSON.stringify(settings, null, 2), "utf8");
    } catch (err) {
      console.error("[YM-MOD] Failed to save settings:", err);
    }
  }

  function scheduleSaveSettings() {
    if (saveTimer) clearTimeout(saveTimer);
    saveTimer = setTimeout(() => {
      saveTimer = null;
      persistSettingsNow();
    }, 150);
  }

  if (!fs.existsSync(settingsPath)) {
    persistSettingsNow();
  }

  function broadcastToWindows(channel, ...args) {
    for (const win of electron.BrowserWindow.getAllWindows()) {
      if (win && !win.isDestroyed()) {
        win.webContents.send(channel, ...args);
      }
    }
  }

  function setSetting(key, value) {
    settings[key] = value;
    scheduleSaveSettings();
    broadcastToWindows("ymCustomMod:settingsUpdated", { [key]: value });
  }

  function setSettingsBatch(patch) {
    if (!patch || typeof patch !== "object") return;
    Object.assign(settings, patch);
    scheduleSaveSettings();
    broadcastToWindows("ymCustomMod:settingsUpdated", patch);
  }

  // Expose live settings getter for index.js telemetry/tray hooks
  global.__ymCustomModGetSetting = (key) => settings[key];

  // --- Window Lifecycle & Eco Mode ---
  let isWindowHiddenOrMinimized = false;
  let ecoTrimTimer = null;

  function setEcoHidden(hidden) {
    if (isWindowHiddenOrMinimized === hidden) return;
    isWindowHiddenOrMinimized = hidden;
    if (ecoTrimTimer) {
      clearTimeout(ecoTrimTimer);
      ecoTrimTimer = null;
    }
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.setBackgroundThrottling(true);
      mainWindow.webContents.send("ymCustomMod:ecoState", { hidden });
    }
    if (hidden && settings["perf/autoTrimMemory"]) {
      ecoTrimTimer = setTimeout(async () => {
        ecoTrimTimer = null;
        if (!isWindowHiddenOrMinimized || !mainWindow || mainWindow.isDestroyed()) return;
        try {
          mainWindow.webContents.send("ymCustomMod:trimCache");
          await electron.session.defaultSession.clearCodeCaches({});
        } catch {}
      }, 5000);
      ecoTrimTimer.unref?.();
    }
  }

  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.setBackgroundThrottling(true);

    mainWindow.on("minimize", () => {
      setEcoHidden(true);
      if (settings["perf/minimizeToTray"]) {
        setImmediate(() => {
          if (mainWindow && !mainWindow.isDestroyed()) {
            mainWindow.hide();
            mainWindow.setSkipTaskbar(true);
          }
        });
      }
    });
    mainWindow.on("hide", () => setEcoHidden(true));
    mainWindow.on("restore", () => setEcoHidden(false));
    mainWindow.on("show", () => {
      if (mainWindow.isMinimized()) mainWindow.restore();
      setEcoHidden(false);
    });
    mainWindow.on("maximize", () => setEcoHidden(false));
    mainWindow.on("focus", () => {
      if (isWindowHiddenOrMinimized && !mainWindow.isMinimized() && mainWindow.isVisible()) {
        setEcoHidden(false);
      }
    });
  }

  // Periodic gentle cache trim when autoTrimMemory is active
  const trimInterval = setInterval(async () => {
    if (!settings["perf/autoTrimMemory"]) return;
    if (!mainWindow || mainWindow.isDestroyed()) return;
    try {
      mainWindow.webContents.send("ymCustomMod:trimCache");
      if (isWindowHiddenOrMinimized) {
        await electron.session.defaultSession.clearCodeCaches({});
      }
    } catch {}
  }, 8 * 60 * 1000);
  trimInterval.unref?.();

  electron.app.on("before-quit", () => {
    if (saveTimer) {
      clearTimeout(saveTimer);
      persistSettingsNow();
    }
  });

  // --- IPC: Settings ---
  electron.ipcMain.handle("ymCustomMod:getAllSettings", () => ({ ...settings }));

  electron.ipcMain.on("ymCustomMod:setSetting", (_ev, key, value) => {
    setSetting(key, value);
    if (key === "discord/clientId") {
      reconnectRpcIfClientChanged();
      return;
    }
    if (key.startsWith("discord/")) {
      scheduleRpcFlush(true);
    }
  });

  electron.ipcMain.on("ymCustomMod:setSettingsBatch", (_ev, patch) => {
    setSettingsBatch(patch);
    if (patch && Object.prototype.hasOwnProperty.call(patch, "discord/clientId")) {
      reconnectRpcIfClientChanged();
      return;
    }
    if (patch && Object.keys(patch).some((k) => k.startsWith("discord/"))) {
      scheduleRpcFlush(true);
    }
  });

  electron.ipcMain.handle("ymCustomMod:resetSettings", (_ev, sectionPrefix) => {
    const patch = {};
    for (const [k, v] of Object.entries(MOD_DEFAULTS)) {
      if (!sectionPrefix || k.startsWith(sectionPrefix)) {
        settings[k] = v;
        patch[k] = v;
      }
    }
    persistSettingsNow();
    broadcastToWindows("ymCustomMod:settingsUpdated", patch);
    if (Object.prototype.hasOwnProperty.call(patch, "discord/clientId") && rpcClient && rpcClient.clientId !== getDiscordClientId()) {
      reconnectRpcIfClientChanged();
    } else {
      scheduleRpcFlush(true);
    }
    return { ...settings };
  });

  // --- IPC: Wallpaper & Custom Font File Pickers ---
  function cleanupManagedFiles(dir, keepName) {
    try {
      for (const file of fs.readdirSync(dir)) {
        if (file !== keepName) {
          fs.unlinkSync(path.join(dir, file));
        }
      }
    } catch {}
  }

  electron.ipcMain.handle("ymCustomMod:pickWallpaperFile", async () => {
    const win = electron.BrowserWindow.getFocusedWindow() || mainWindow;
    const res = await electron.dialog.showOpenDialog(win, {
      title: "Выберите обои для Яндекс Музыки",
      properties: ["openFile"],
      filters: [
        {
          name: "Изображения и видео",
          extensions: ["png", "jpg", "jpeg", "webp", "gif", "bmp", "avif", "mp4", "webm"],
        },
      ],
    });
    if (res.canceled || !res.filePaths.length) {
      return { ok: false };
    }
    const src = res.filePaths[0];
    const ext = path.extname(src).toLowerCase();
    const isVideo = ext === ".mp4" || ext === ".webm";
    const safeBase = path.basename(src, ext).replace(/[^a-zA-Z0-9_-]+/g, "_").slice(0, 40) || "wallpaper";
    const assetName = `${Date.now()}_${safeBase}${ext}`;
    const dest = path.join(wallpapersDir, assetName);
    fs.copyFileSync(src, dest);
    cleanupManagedFiles(wallpapersDir, assetName);

    setSettingsBatch({
      "wallpaper/mode": "file",
      "wallpaper/assetName": assetName,
      "wallpaper/isVideo": isVideo,
    });
    return { ok: true, assetName, isVideo };
  });

  electron.ipcMain.handle("ymCustomMod:clearWallpaperAsset", () => {
    cleanupManagedFiles(wallpapersDir, "");
    setSettingsBatch({
      "wallpaper/mode": "none",
      "wallpaper/assetName": "",
      "wallpaper/isVideo": false,
    });
    return { ok: true };
  });

  electron.ipcMain.handle("ymCustomMod:pickFontFile", async () => {
    const win = electron.BrowserWindow.getFocusedWindow() || mainWindow;
    const res = await electron.dialog.showOpenDialog(win, {
      title: "Выберите файл шрифта (.ttf, .otf, .woff, .woff2)",
      properties: ["openFile"],
      filters: [{ name: "Шрифты", extensions: ["ttf", "otf", "woff", "woff2"] }],
    });
    if (res.canceled || !res.filePaths.length) {
      return { ok: false };
    }
    const src = res.filePaths[0];
    const ext = path.extname(src).toLowerCase();
    const rawName = path.basename(src, ext).trim();
    const safeBase = rawName.replace(/[^a-zA-Z0-9_-]+/g, "_").slice(0, 48) || "custom_font";
    const assetName = `${Date.now()}_${safeBase}${ext}`;
    const dest = path.join(fontsDir, assetName);
    fs.copyFileSync(src, dest);
    cleanupManagedFiles(fontsDir, assetName);

    const familyName = `YMCustom_${safeBase}`;
    setSettingsBatch({
      "font/enabled": true,
      "font/customAssetName": assetName,
      "font/customFamilyName": familyName,
      "font/family": familyName,
    });
    return { ok: true, assetName, familyName, displayName: rawName };
  });

  // --- IPC: Windows Installed Fonts ---
  let cachedSystemFonts = null;

  function queryRegistryFonts(regKey) {
    return new Promise((resolve) => {
      execFile(
        "reg.exe",
        ["query", regKey],
        { windowsHide: true, timeout: 4000, maxBuffer: 2 * 1024 * 1024 },
        (err, stdout) => {
          if (err || !stdout) return resolve([]);
          const names = [];
          for (const line of stdout.split(/\r?\n/)) {
            const match = line.match(/^\s{4}(.+?)\s{4}REG_SZ\s{4}/);
            if (!match) continue;
            let raw = match[1].trim();
            raw = raw.replace(/\s*\([^)]*\)\s*$/g, "").trim();
            if (!raw || raw.startsWith("@")) continue;
            const base = raw
              .replace(/\s+(Regular|Bold|Italic|Light|Medium|SemiBold|Semibold|ExtraBold|Black|Thin|Heavy|Condensed|Narrow|Oblique)(\s+(Italic|Oblique))?$/i, "")
              .trim();
            if (base) names.push(base);
          }
          resolve(names);
        },
      );
    });
  }

  electron.ipcMain.handle("ymCustomMod:getSystemFonts", async () => {
    if (cachedSystemFonts) return cachedSystemFonts;
    const bundled = [];
    try {
      const bundledFontsDir = path.join(electron.app.getAppPath(), "app", "ymCustomMod", "fonts");
      const bundledAliases = {
        "andy-bold": "Terraria",
        "minecraft": "Minecraft",
        "jetbrainsmono-regular": "JetBrains Mono",
      };
      if (fs.existsSync(bundledFontsDir)) {
        for (const f of fs.readdirSync(bundledFontsDir)) {
          if (/\.(woff2|woff|ttf|otf)$/i.test(f)) {
            const stem = path.basename(f, path.extname(f));
            const mapped = bundledAliases[stem.toLowerCase()];
            bundled.push(mapped || stem.replace(/[-_]+/g, " ").trim());
          }
        }
      }
    } catch {}
    const defaults = ["Segoe UI", "Consolas", "Arial", "Verdana", "Calibri", "Tahoma", "Inter", "Roboto"];
    const [hklm, hkcu] = process.platform === "win32"
      ? await Promise.all([
          queryRegistryFonts("HKLM\\SOFTWARE\\Microsoft\\Windows NT\\CurrentVersion\\Fonts"),
          queryRegistryFonts("HKCU\\SOFTWARE\\Microsoft\\Windows NT\\CurrentVersion\\Fonts"),
        ])
      : [[], []];
    const unique = Array.from(new Set([...bundled, ...defaults, ...hklm, ...hkcu]))
      .filter((f) => f && f.length >= 2 && !/Emoji|Symbol|Wingdings|Webdings|Marlett|HoloLens/i.test(f))
      .sort((a, b) => a.localeCompare(b, "ru"));
    cachedSystemFonts = unique;
    return unique;
  });

  // --- IPC: Live Resource Metrics & Memory Cleanup ---
  function readMetrics() {
    const metrics = electron.app.getAppMetrics();
    let totalRamKB = 0;
    let rendererRamKB = 0;
    let gpuRamKB = 0;
    let mainRamKB = 0;
    let totalCpu = 0;

    for (const m of metrics) {
      const ws = m.memory?.workingSetSize || 0;
      const cpu = m.cpu?.percentCPUUsage || 0;
      totalRamKB += ws;
      totalCpu += cpu;
      if (m.type === "Browser") mainRamKB += ws;
      else if (m.type === "Tab") rendererRamKB += ws;
      else if (m.type === "GPU") gpuRamKB += ws;
    }

    return {
      totalRamMB: Math.round(totalRamKB / 1024),
      rendererRamMB: Math.round(rendererRamKB / 1024),
      gpuRamMB: Math.round(gpuRamKB / 1024),
      mainRamMB: Math.round(mainRamKB / 1024),
      cpuPercent: Number(totalCpu.toFixed(1)),
      processCount: metrics.length,
    };
  }

  electron.ipcMain.handle("ymCustomMod:getMetrics", () => readMetrics());

  electron.ipcMain.handle("ymCustomMod:freeMemory", async () => {
    const before = readMetrics();
    try {
      await electron.session.defaultSession.clearCache();
      await electron.session.defaultSession.clearCodeCaches({});
      if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.webContents.send("ymCustomMod:trimCache");
      }
    } catch (err) {
      console.error("[YM-MOD] freeMemory error:", err);
    }
    await new Promise((r) => setTimeout(r, 250));
    const after = readMetrics();
    return {
      before,
      after,
      freedMB: Math.max(0, before.totalRamMB - after.totalRamMB),
    };
  });

  electron.ipcMain.on("ymCustomMod:restartApp", () => {
    persistSettingsNow();
    electron.app.relaunch();
    electron.app.exit(0);
  });

  electron.ipcMain.on("ymCustomMod:toggleDevTools", () => {
    const win = electron.BrowserWindow.getFocusedWindow() || mainWindow;
    if (win && !win.isDestroyed()) {
      win.webContents.toggleDevTools();
    }
  });

  // Register Ctrl+Shift+I properly in main process (never in preload!)
  electron.app.whenReady().then(() => {
    try {
      if (!electron.globalShortcut.isRegistered("CommandOrControl+Shift+I")) {
        electron.globalShortcut.register("CommandOrControl+Shift+I", () => {
          if (!settings["devtools/enabled"]) return;
          const win = electron.BrowserWindow.getFocusedWindow() || mainWindow;
          if (win && !win.isDestroyed()) {
            win.webContents.toggleDevTools();
          }
        });
      }
    } catch {}
  });

  // --- Robust Event-Driven Discord Rich Presence ---
  const DEFAULT_DISCORD_CLIENT_ID = "1283109459463377011";
  let rpcClient = null;
  let rpcConnected = false;
  let rpcConnecting = false;
  let rpcUsername = "";
  let rpcStatus = "disconnected"; // disconnected | connecting | connected | error
  let rpcLastError = "";
  let rpcReconnectTimer = null;
  let rpcReconnectDelay = 3000;
  let rpcFlushTimer = null;
  let lastRpcUpdateAt = 0;
  let lastPayloadSignature = "";
  let lastLoggedRpcSummary = "";
  let lastExpectedEndMs = 0;
  let latestPlayerState = null;

  function getDiscordClientId() {
    const custom = String(settings["discord/clientId"] || "").trim();
    return /^\d{17,22}$/.test(custom) ? custom : DEFAULT_DISCORD_CLIENT_ID;
  }

  function reconnectRpcIfClientChanged() {
    const targetId = getDiscordClientId();
    if (!rpcClient || rpcClient.clientId === targetId) {
      scheduleRpcFlush(true);
      return;
    }
    lastPayloadSignature = "";
    lastLoggedRpcSummary = "";
    if (rpcReconnectTimer) {
      clearTimeout(rpcReconnectTimer);
      rpcReconnectTimer = null;
    }
    destroyRpcClient().then(() => {
      if (settings["discord/enabled"]) {
        connectRpc();
      }
    });
  }

  function emitRpcStatus() {
    broadcastToWindows("ymCustomMod:discordStatus", {
      status: rpcStatus,
      username: rpcUsername,
      error: rpcLastError,
    });
  }

  function clampDiscordText(str, fallback = "Яндекс Музыка") {
    const s = String(str || "").trim();
    if (!s) return fallback;
    if (s.length === 1) return s + " ";
    return s.length > 128 ? s.slice(0, 125) + "..." : s;
  }

  async function destroyRpcClient() {
    const prev = rpcClient;
    rpcClient = null;
    rpcConnected = false;
    rpcConnecting = false;
    if (!prev) return;
    try {
      prev.removeAllListeners();
      await prev.destroy().catch(() => {});
    } catch {}
  }

  function scheduleRpcReconnect() {
    if (rpcReconnectTimer || !settings["discord/enabled"]) return;
    const delay = rpcReconnectDelay;
    rpcReconnectDelay = Math.min(15000, Math.round(rpcReconnectDelay * 1.5));
    rpcReconnectTimer = setTimeout(() => {
      rpcReconnectTimer = null;
      connectRpc();
    }, delay);
    rpcReconnectTimer.unref?.();
  }

  async function connectRpc() {
    if (!settings["discord/enabled"] || rpcConnected || rpcConnecting) return;
    rpcConnecting = true;
    rpcStatus = "connecting";
    rpcLastError = "";
    emitRpcStatus();

    await destroyRpcClient();
    rpcConnecting = true;

    const client = new Client({ clientId: getDiscordClientId() });
    rpcClient = client;

    client.on("ready", () => {
      if (rpcClient !== client) return;
      rpcConnected = true;
      rpcConnecting = false;
      rpcReconnectDelay = 3000;
      rpcUsername = client.user?.username || "Discord";
      rpcStatus = "connected";
      rpcLastError = "";
      log.info("[YM-MOD DiscordRPC] Connected as", rpcUsername);
      emitRpcStatus();
      scheduleRpcFlush(true);
    });

    const handleDisconnect = (reason) => {
      if (rpcClient !== client) return;
      rpcConnected = false;
      rpcConnecting = false;
      rpcUsername = "";
      rpcStatus = "disconnected";
      if (reason) rpcLastError = String(reason);
      log.warn("[YM-MOD DiscordRPC] Disconnected:", reason || "closed");
      emitRpcStatus();
      destroyRpcClient().finally(() => scheduleRpcReconnect());
    };

    client.on("disconnected", () => handleDisconnect(""));
    client.on("close", () => handleDisconnect(""));
    client.on("error", (err) => handleDisconnect(err?.message || "IPC Error"));

    try {
      await client.login();
    } catch (err) {
      if (rpcClient === client) {
        rpcConnected = false;
        rpcConnecting = false;
        rpcStatus = "disconnected";
        rpcLastError = err?.message || "Discord не найден";
        emitRpcStatus();
        await destroyRpcClient();
        scheduleRpcReconnect();
      }
    }
  }

  async function clearRpcActivity() {
    if (!rpcConnected || !rpcClient?.user) return;
    if (lastPayloadSignature === "CLEARED") return;
    lastPayloadSignature = "CLEARED";
    lastExpectedEndMs = 0;
    try {
      await rpcClient.user.clearActivity();
      lastRpcUpdateAt = Date.now();
    } catch {
      // Connection may have dropped mid-call; handled gracefully
    }
  }

  async function flushRpcNow(force = false) {
    if (!settings["discord/enabled"]) {
      await clearRpcActivity();
      return;
    }

    if (!rpcConnected || !rpcClient?.user) {
      if (!rpcConnecting) connectRpc();
      return;
    }

    const state = latestPlayerState;
    if (!state || !state.track || !state.track.title) {
      await clearRpcActivity();
      return;
    }

    if (!state.isPlaying && !settings["discord/showPaused"]) {
      await clearRpcActivity();
      return;
    }

    const track = state.track;
    const rawTitle = track.version ? `${track.title} (${track.version})` : track.title;
    const details = clampDiscordText(state.isPlaying ? rawTitle : `[Пауза] ${rawTitle}`);
    const artistsStr = Array.isArray(track.artists) && track.artists.length
      ? track.artists.map((a) => a.name).filter(Boolean).join(", ")
      : "Яндекс Музыка";
    const artistState = clampDiscordText(artistsStr, "Яндекс Музыка");

    const activityType = settings["discord/activityType"] === "playing" ? 0 : 2;
    const displayTypeMap = { name: 0, state: 1, details: 2 };
    const statusDisplayType = displayTypeMap[settings["discord/displayType"]] ?? 2;

    const coverUri = track.coverUri ? String(track.coverUri).replace(/%%/g, "400x400") : "";
    const largeImageKey = coverUri
      ? coverUri.startsWith("http")
        ? coverUri
        : `https://${coverUri}`
      : undefined;

    const now = Date.now();
    const posSec = Number(state.position) || 0;
    const durSec = Number(state.duration) || 0;
    const canShowTime = Boolean(state.isPlaying && settings["discord/showTimestamps"] && durSec > 0);
    const startTimestamp = canShowTime ? Math.round(now - posSec * 1000) : undefined;
    const endTimestamp = canShowTime ? Math.round(now + Math.max(0, durSec - posSec) * 1000) : undefined;

    const timeDrift = endTimestamp && lastExpectedEndMs ? Math.abs(endTimestamp - lastExpectedEndMs) > 3500 : Boolean(endTimestamp) !== Boolean(lastExpectedEndMs);
    const sig = JSON.stringify([
      track.id || rawTitle,
      details,
      artistState,
      Boolean(state.isPlaying),
      activityType,
      statusDisplayType,
      largeImageKey || "",
      settings["discord/showCover"] !== false,
      settings["discord/showAlbum"] !== false,
      settings["discord/showButton"] !== false,
      settings["discord/showModButton"] !== false,
      canShowTime,
    ]);

    if (!force && sig === lastPayloadSignature && !timeDrift) {
      return;
    }

    const elapsed = now - lastRpcUpdateAt;
    if (!force && elapsed < 2000) {
      if (!rpcFlushTimer) {
        rpcFlushTimer = setTimeout(() => {
          rpcFlushTimer = null;
          flushRpcNow(false);
        }, 2100 - elapsed);
      }
      return;
    }

    const activity = {
      type: activityType,
      details,
      state: artistState,
    };
    if (statusDisplayType !== 0) {
      activity.statusDisplayType = statusDisplayType;
    }

    if (largeImageKey && settings["discord/showCover"] !== false) {
      activity.largeImageKey = largeImageKey;
      if (settings["discord/showAlbum"] && track.albumTitle) {
        activity.largeImageText = clampDiscordText(track.albumTitle, "Яндекс Музыка");
      }
    }

    if (!state.isPlaying) {
      activity.smallImageText = "Пауза";
    }

    if (canShowTime) {
      activity.startTimestamp = startTimestamp;
      activity.endTimestamp = endTimestamp;
    }

    const buttons = [];
    const trackNumericId = String(track.id || "").split(":")[0];
    if (settings["discord/showButton"] !== false) {
      buttons.push({
        label: "Включить в Яндекс Музыке",
        url: /^[0-9]+$/.test(trackNumericId)
          ? `https://music.yandex.ru/track/${trackNumericId}`
          : "https://music.yandex.ru/",
      });
    }
    if (settings["discord/showModButton"] !== false) {
      buttons.push({
        label: "Скачать мод",
        url: "https://github.com/Lin4ikk/YandexMusicCustomMod",
      });
    }
    if (buttons.length) {
      activity.buttons = buttons.slice(0, 2);
    }

    lastPayloadSignature = sig;
    lastExpectedEndMs = endTimestamp || 0;
    lastRpcUpdateAt = now;

    try {
      const rpcRes = await rpcClient.user.setActivity(activity);
      const summary = JSON.stringify({
        clientId: rpcClient.clientId,
        type: activity.type,
        statusDisplayType: activity.statusDisplayType ?? null,
        hasCover: Boolean(activity.largeImageKey),
        buttons: activity.buttons?.length || 0,
        resButtons: Array.isArray(rpcRes?.data?.buttons) ? rpcRes.data.buttons.length : null,
        resName: rpcRes?.data?.name || null,
      });
      if (summary !== lastLoggedRpcSummary) {
        lastLoggedRpcSummary = summary;
        log.info("[YM-MOD DiscordRPC] setActivity OK:", summary);
      }
    } catch (err) {
      lastPayloadSignature = "";
      lastLoggedRpcSummary = "";
      log.warn("[YM-MOD DiscordRPC] setActivity error:", err?.message || err);
    }
  }

  function scheduleRpcFlush(force = false) {
    if (!settings["discord/enabled"]) {
      clearRpcActivity();
      if (rpcReconnectTimer) {
        clearTimeout(rpcReconnectTimer);
        rpcReconnectTimer = null;
      }
      destroyRpcClient().then(() => {
        rpcStatus = "disconnected";
        rpcUsername = "";
        emitRpcStatus();
      });
      return;
    }
    if (!rpcConnected && !rpcConnecting) {
      connectRpc();
    }
    flushRpcNow(force);
  }

  electron.ipcMain.on("ymCustomMod:playerState", (_ev, playerState) => {
    latestPlayerState = playerState || null;
    scheduleRpcFlush(false);
  });

  electron.ipcMain.handle("ymCustomMod:getDiscordStatus", () => ({
    status: rpcStatus,
    username: rpcUsername,
    error: rpcLastError,
  }));

  electron.ipcMain.handle("ymCustomMod:reconnectDiscord", async () => {
    rpcReconnectDelay = 3000;
    lastPayloadSignature = "";
    lastLoggedRpcSummary = "";
    if (rpcReconnectTimer) {
      clearTimeout(rpcReconnectTimer);
      rpcReconnectTimer = null;
    }
    await destroyRpcClient();
    await connectRpc();
    return {
      status: rpcStatus,
      username: rpcUsername,
      error: rpcLastError,
    };
  });

  if (settings["discord/enabled"]) {
    connectRpc();
  }
}

module.exports = { initModMain };
