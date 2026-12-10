(function initYandexMusicCustomMod() {
  "use strict";

  const api = window.ymCustomMod;
  if (!api) {
    console.error("[YM-MOD] Preload API window.ymCustomMod not found");
    return;
  }

  // --- State ---
  let settings = {};
  let isEcoPaused = false;
  let currentTrackState = null;
  let currentCoverWallpaperUrl = "";
  let vibeWorkers = [];
  let systemFonts = [];
  let fontsLoaded = false;
  let discordStatus = { status: "disconnected", username: "", error: "" };
  let drawerOpen = false;
  let activeTab = "theme";
  let metricsTimer = null;

  const THEME_PRESETS = [
    {
      id: "midnight",
      name: "Midnight Blue",
      accent: "#4A9EFF",
      bgColor: "#090D16",
      surfaceColor: "#111827",
      playerColor: "#0D1424",
    },
    {
      id: "cyber",
      name: "Cyber Purple",
      accent: "#A855F7",
      bgColor: "#0D0817",
      surfaceColor: "#171026",
      playerColor: "#120B1F",
    },
    {
      id: "emerald",
      name: "Emerald Night",
      accent: "#10B981",
      bgColor: "#07120E",
      surfaceColor: "#0E1E19",
      playerColor: "#0A1713",
    },
    {
      id: "crimson",
      name: "Crimson Velvet",
      accent: "#F43F5E",
      bgColor: "#14080C",
      surfaceColor: "#201016",
      playerColor: "#170B10",
    },
    {
      id: "amber",
      name: "Amber Sunset",
      accent: "#F59E0B",
      bgColor: "#141008",
      surfaceColor: "#1E180D",
      playerColor: "#17120A",
    },
    {
      id: "oled",
      name: "Pure OLED",
      accent: "#38BDF8",
      bgColor: "#000000",
      surfaceColor: "#09090B",
      playerColor: "#050507",
    },
    {
      id: "teal",
      name: "Ocean Teal",
      accent: "#14B8A6",
      bgColor: "#061214",
      surfaceColor: "#0C1E22",
      playerColor: "#08171A",
    },
    {
      id: "nord",
      name: "Nordic Slate",
      accent: "#60A5FA",
      bgColor: "#0F172A",
      surfaceColor: "#1E293B",
      playerColor: "#162033",
    },
  ];

  const GRADIENT_PRESETS = [
    { name: "Космос", value: "linear-gradient(135deg, #0f172a 0%, #1e1b4b 50%, #311042 100%)" },
    { name: "Северное сияние", value: "linear-gradient(135deg, #042f2e 0%, #0f172a 55%, #1e1b4b 100%)" },
    { name: "Неоновый закат", value: "linear-gradient(135deg, #2e1065 0%, #701a75 48%, #9f1239 100%)" },
    { name: "Тёплый графит", value: "linear-gradient(160deg, #18181b 0%, #27272a 50%, #09090b 100%)" },
  ];

  // --- 1. Early Worker & RAF Performance Hooks ---
  const OrigWorker = window.Worker;
  if (typeof OrigWorker === "function") {
    window.Worker = function PatchedWorker(...args) {
      const worker = new OrigWorker(...args);
      const origPost = worker.postMessage.bind(worker);
      vibeWorkers.push(worker);

      worker.postMessage = function patchedPost(message, transfer) {
        const type = message && message.type;
        if (message && message.source === "vibe") {
          const vibeOff = Boolean(settings["perf/disableVibe"]) || (isEcoPaused && settings["perf/ecoBackground"] !== false);
          if (vibeOff) {
            if (
              type === "vibe-animation-worker-enable" ||
              type === "vibe-animation-worker-play-animation" ||
              type === "vibe-animation-worker-idle-animation" ||
              type === "vibe-animation-worker-audio-analyzer-frequencies"
            ) {
              return;
            }
          }
          if (type === "vibe-animation-worker-init" && settings["perf/liteVibe"]) {
            const res = origPost(message, transfer);
            setTimeout(() => sendVibeMessage("vibe-animation-worker-enable-lite-animation"), 120);
            return res;
          }
          if (
            (message.payload?.backgroundColor || message.payload?.collectionHue) &&
            !message.payload?.isYmCustomMod
          ) {
            setTimeout(syncVibeColors, 300);
          }
        }
        return origPost(message, transfer);
      };

      return worker;
    };
    window.Worker.prototype = OrigWorker.prototype;
  }

  const origAtob = window.atob.bind(window);
  window.atob = function patchedAtob(str) {
    const decoded = origAtob(str);
    if (decoded.includes("updateBackgroundColor(t){this.background=new c(t,t,t)}")) {
      return decoded.replace(
        "updateBackgroundColor(t){this.background=new c(t,t,t)}",
        "updateBackgroundColor(t){if(Array.isArray(t))this.background=new c(t[0],t[1],t[2]);else this.background=new c(t,t,t)}"
      );
    }
    return decoded;
  };

  function sendVibeMessage(type, payload) {
    for (let i = vibeWorkers.length - 1; i >= 0; i--) {
      const w = vibeWorkers[i];
      try {
        w.postMessage({ source: "vibe", type, payload });
      } catch {
        vibeWorkers.splice(i, 1);
      }
    }
  }

  // FPS Limiter for requestAnimationFrame
  const origRAF = window.requestAnimationFrame.bind(window);
  const origCancelRAF = window.cancelAnimationFrame.bind(window);
  let rafQueue = new Map();
  let rafNextId = 1;
  let rafScheduled = false;
  let lastRafTick = 0;

  function getTargetFps() {
    if (isEcoPaused && settings["perf/ecoBackground"] !== false) return 2;
    const limit = Number(settings["perf/fpsLimit"]) || 0;
    // Only intercept RAF for low FPS caps (<=45); native/60Hz runs directly with zero overhead
    return limit > 0 && limit <= 45 ? limit : 0;
  }

  // Skip WebAudio FFT work when Vibe is disabled or minimized in Eco mode
  if (typeof AnalyserNode !== "undefined") {
    const origGetByteFreq = AnalyserNode.prototype.getByteFrequencyData;
    const origGetByteTime = AnalyserNode.prototype.getByteTimeDomainData;
    const origGetFloatFreq = AnalyserNode.prototype.getFloatFrequencyData;
    const shouldSkipAnalyzer = () =>
      Boolean(settings["perf/disableVibe"]) || (isEcoPaused && settings["perf/ecoBackground"] !== false);
    AnalyserNode.prototype.getByteFrequencyData = function (arr) {
      if (shouldSkipAnalyzer()) return;
      return origGetByteFreq.call(this, arr);
    };
    AnalyserNode.prototype.getByteTimeDomainData = function (arr) {
      if (shouldSkipAnalyzer()) return;
      return origGetByteTime.call(this, arr);
    };
    if (origGetFloatFreq) {
      AnalyserNode.prototype.getFloatFrequencyData = function (arr) {
        if (shouldSkipAnalyzer()) return;
        return origGetFloatFreq.call(this, arr);
      };
    }
  }

  function flushRafQueue() {
    rafScheduled = false;
    const batch = Array.from(rafQueue.entries());
    rafQueue.clear();
    const now = performance.now();
    lastRafTick = now;
    for (const [, cb] of batch) {
      try {
        cb(now);
      } catch (e) {
        console.error(e);
      }
    }
  }

  window.requestAnimationFrame = function throttledRAF(cb) {
    const fps = getTargetFps();
    if (!fps) {
      return origRAF(cb);
    }
    const id = rafNextId++;
    rafQueue.set(id, cb);
    if (!rafScheduled) {
      rafScheduled = true;
      const minInterval = 1000 / fps;
      const elapsed = performance.now() - lastRafTick;
      const wait = Math.max(0, minInterval - elapsed);
      if (wait <= 2) {
        origRAF(flushRafQueue);
      } else {
        setTimeout(() => origRAF(flushRafQueue), wait);
      }
    }
    return id;
  };

  window.cancelAnimationFrame = function throttledCancelRAF(id) {
    rafQueue.delete(id);
    origCancelRAF(id);
  };

  // --- 2. Color & Theme Helpers ---
  function hexToRgbNorm(hex) {
    let clean = String(hex || "#090D16").replace(/^#/, "");
    if (clean.length === 3) {
      clean = clean.split("").map((c) => c + c).join("");
    }
    if (!/^[0-9a-fA-F]{6}$/.test(clean)) return { r: 0.05, g: 0.07, b: 0.1 };
    return {
      r: parseInt(clean.slice(0, 2), 16) / 255,
      g: parseInt(clean.slice(2, 4), 16) / 255,
      b: parseInt(clean.slice(4, 6), 16) / 255,
    };
  }

  function hexToHue(hex, offset = 0) {
    const { r, g, b } = hexToRgbNorm(hex);
    const max = Math.max(r, g, b);
    const min = Math.min(r, g, b);
    const d = max - min;
    let h = 0;
    if (d !== 0) {
      if (max === r) h = ((g - b) / d) % 6;
      else if (max === g) h = (b - r) / d + 2;
      else h = (r - g) / d + 4;
      h *= 60;
      if (h < 0) h += 360;
    }
    h = (h + offset) % 360;
    return h < 0 ? h + 360 : h;
  }

  function syncVibeColors() {
    if (!vibeWorkers.length) return;
    if (settings["perf/disableVibe"] || (isEcoPaused && settings["perf/ecoBackground"] !== false)) {
      sendVibeMessage("vibe-animation-worker-disable");
      return;
    }
    sendVibeMessage("vibe-animation-worker-enable");
    if (settings["perf/liteVibe"]) {
      sendVibeMessage("vibe-animation-worker-enable-lite-animation");
    }
    if (settings["theme/enabled"] !== false) {
      const bg = hexToRgbNorm(settings["theme/bgColor"] || "#090D16");
      const hue = hexToHue(settings["theme/accent"] || "#4A9EFF", 40);
      sendVibeMessage("vibe-animation-worker-apply-settings", {
        isYmCustomMod: true,
        backgroundColor: [bg.r, bg.g, bg.b],
      });
      sendVibeMessage("vibe-animation-worker-apply-settings", {
        isYmCustomMod: true,
        collectionHue: hue,
        hue,
        useDefaultHue: false,
      });
    }
  }

  function getOrCreateStyle(id) {
    let el = document.getElementById(id);
    if (!el) {
      el = document.createElement("style");
      el.id = id;
      (document.head || document.documentElement).appendChild(el);
    }
    return el;
  }

  function applyTheme() {
    const style = getOrCreateStyle("ym-mod-theme-style");
    const themeEnabled = settings["theme/enabled"] !== false;
    const accent = settings["theme/accent"] || "#4A9EFF";
    const bgColor = settings["theme/bgColor"] || "#090D16";
    const surfaceColor = settings["theme/surfaceColor"] || "#111827";
    const playerColor = settings["theme/playerColor"] || "#0D1424";
    const textColor = (settings["theme/textColor"] || "").trim();
    const hasWallpaper = (settings["wallpaper/mode"] || "none") !== "none";
    const surfaceAlpha = hasWallpaper ? clampNum(settings["theme/surfaceOpacity"], 10, 100, 82) : 100;
    const playerAlpha = hasWallpaper ? clampNum(settings["theme/playerOpacity"], 15, 100, 88) : 100;
    const headerAlpha = clampNum(settings["theme/headerOpacity"], 0, 100, 45);
    const bannerAlpha = clampNum(settings["theme/bannerGradientOpacity"], 0, 100, 35);
    const headerBlur = settings["perf/liteUi"] ? 0 : clampNum(settings["theme/headerBlur"], 0, 24, 8);
    const curtainColorRaw = (settings["theme/headerColor"] || "").trim();
    const validCurtainColor = /^#[0-9a-fA-F]{3,8}$/.test(curtainColorRaw) ? curtainColorRaw : "";
    const hBg = validCurtainColor || (themeEnabled ? surfaceColor : "#121212");
    const cleanFs = settings["theme/cleanFullscreen"] !== false;
    const fsDim = clampNum(settings["theme/fullscreenBackdropDim"], 0, 90, 0);
    const glassBlur = clampNum(settings["theme/glassBlur"], 0, 35, 14);
    const radius = clampNum(settings["theme/borderRadius"], 0, 28, 16);
    const scale = clampNum(settings["theme/scale"], 0.7, 1.4, 1);

    let css = `:root { --ymModAccent: ${accent}; }\n`;

    if (themeEnabled) {
      const surfaceCss =
        surfaceAlpha < 100
          ? `color-mix(in srgb, ${surfaceColor} ${surfaceAlpha}%, transparent)`
          : surfaceColor;
      const basicCss = hasWallpaper
        ? "transparent"
        : bgColor;
      const playerCss =
        playerAlpha < 100
          ? `color-mix(in srgb, ${playerColor} ${playerAlpha}%, transparent)`
          : playerColor;
      const headerCss =
        headerAlpha === 0
          ? "transparent"
          : `color-mix(in srgb, ${hBg} ${headerAlpha}%, transparent)`;
      const popoverCss = `color-mix(in srgb, ${surfaceColor} 92%, ${accent} 8%)`;

      css += `
        :root {
          --ymModPalette-50: color-mix(in srgb, ${accent} 6%, ${bgColor} 94%);
          --ymModPalette-100: color-mix(in srgb, ${accent} 10%, ${surfaceColor} 90%);
          --ymModPalette-200: color-mix(in srgb, ${accent} 26%, ${surfaceColor} 74%);
          --ymModPalette-300: color-mix(in srgb, ${accent} 40%, ${surfaceColor} 60%);
          --ymModPalette-500: color-mix(in srgb, ${accent} 65%, black 35%);
          --ymModPalette-700: color-mix(in srgb, ${accent} 82%, black 18%);
          --ymModPalette-800: color-mix(in srgb, ${accent} 92%, black 8%);
          --ymModPalette-900: ${accent};
        }
        .ym-dark-theme, .ym-light-theme {
          --ym-background-color-primary-enabled-basic: ${basicCss} !important;
          --ym-background-color-primary-enabled-content: ${surfaceCss} !important;
          --ym-background-color-primary-enabled-popover: ${popoverCss} !important;
          --ym-background-color-primary-enabled-player: ${playerCss} !important;
          --ym-background-color-primary-enabled-header: ${headerCss} !important;
          --ym-controls-color-primary-default-enabled: ${accent} !important;
          --ym-controls-color-primary-default-hovered: color-mix(in srgb, ${accent} 85%, white 15%) !important;
          --ym-controls-color-primary-default-pressed: color-mix(in srgb, ${accent} 80%, black 20%) !important;
          --ym-controls-color-primary-default-disabled: var(--ymModPalette-500) !important;
          --ym-controls-color-primary-outline-enabled: var(--ymModPalette-200) !important;
          --ym-controls-color-primary-outline-hovered: var(--ymModPalette-300) !important;
          --ym-controls-color-primary-outline-selected_stroke: ${accent} !important;
          --ym-controls-color-accent-default-enabled: ${accent} !important;
          --ym-controls-color-accent-text-enabled: ${accent} !important;
          --ym-logo-color-primary-variant: ${accent} !important;
          --ym-logo-color-primary-player: ${accent} !important;
          --ym-radius-size-l: ${Math.max(4, radius - 4)}px !important;
          --ym-radius-size-xl: ${radius}px !important;
        }
      `;

      if (textColor) {
        css += `
          .ym-dark-theme, .ym-light-theme {
            --ym-controls-color-primary-text-enabled: ${textColor} !important;
            --ym-controls-color-primary-text-enabled_variant: ${textColor} !important;
          }
        `;
      }

      if (settings["theme/replacePlayerColor"] !== false) {
        css += `
          section[data-test-id="PLAYERBAR_DESKTOP"] {
            --player-average-color-background: ${playerCss} !important;
          }
        `;
        if (!cleanFs) {
          css += `
            div[data-test-id="FULLSCREEN_PLAYER_MODAL"] {
              --player-average-color-background: ${playerCss} !important;
            }
          `;
        }
      }

      if (hasWallpaper && glassBlur > 0 && !settings["perf/liteUi"]) {
        css += `
          div[class*="Content_main_"],
          div[class*="Content_primary_"],
          div[class*="Content_secondary_"],
          aside[data-test-id="NAVBAR"],
          section[data-test-id="PLAYERBAR_DESKTOP"] {
            backdrop-filter: blur(${glassBlur}px) saturate(120%);
            -webkit-backdrop-filter: blur(${glassBlur}px) saturate(120%);
          }
          div[class*="CommonLayout_compositePlayerBar_"] {
            background-color: transparent !important;
          }
        `;
      }
    } else if (hasWallpaper) {
      // Allow wallpaper to show even if full theme overrides are off
      const alpha = clampNum(settings["theme/surfaceOpacity"], 10, 100, 82);
      css += `
        .ym-dark-theme {
          --ym-background-color-primary-enabled-basic: transparent !important;
          --ym-background-color-primary-enabled-content: rgba(18, 18, 18, ${(alpha / 100).toFixed(2)}) !important;
          --ym-background-color-primary-enabled-player: rgba(20, 20, 20, ${(playerAlpha / 100).toFixed(2)}) !important;
        }
      `;
    }

    // Top page banner gradient curtain (под шапкой плейлиста/альбома/артиста: _averageColorBackground__)
    const bannerBaseColor =
      validCurtainColor ||
      (settings["theme/replacePlayerColor"] !== false && themeEnabled
        ? "var(--ymModPalette-200)"
        : `var(--average-color-background, ${surfaceColor})`);
    if (bannerAlpha === 0) {
      css += `
        div[class*="_averageColorBackground__"] {
          display: none !important;
          opacity: 0 !important;
          background: transparent !important;
        }
        div[class*="PlaylistPageHeader_header_branded_"] {
          background: transparent !important;
        }
      `;
    } else {
      const bannerGrad = `linear-gradient(color-mix(in srgb, ${bannerBaseColor} ${bannerAlpha}%, transparent) 0, transparent 100%)`;
      css += `
        div[class*="_averageColorBackground__"] {
          background: ${bannerGrad} !important;
        }
        div[class*="PlaylistPageHeader_header_branded_"] {
          background: linear-gradient(180deg, color-mix(in srgb, ${bannerBaseColor} ${bannerAlpha}%, transparent) 0, transparent 100%) !important;
        }
      `;
    }

    // Sticky top header curtain ("штора" при скролле и в шапке)
    if (headerAlpha === 0) {
      css += `
        div[class*="StickyHeader_backdrop_"],
        div[class*="InnerHeader_backdrop_"],
        div[class*="BrandedPlaylistHeader_backdrop_"],
        div[class*="PromoLandingHeader_backdrop_"],
        div[class*="TextHeader_backdrop_"] {
          display: none !important;
          opacity: 0 !important;
          background: transparent !important;
          backdrop-filter: none !important;
          -webkit-backdrop-filter: none !important;
        }
      `;
    } else {
      const hOp = (headerAlpha / 100).toFixed(2);
      const hBlurCss = headerBlur > 0 ? `blur(${headerBlur}px)` : "none";
      css += `
        div[class*="StickyHeader_backdrop_"],
        div[class*="InnerHeader_backdrop_"],
        div[class*="BrandedPlaylistHeader_backdrop_"],
        div[class*="PromoLandingHeader_backdrop_"],
        div[class*="TextHeader_backdrop_"] {
          background: linear-gradient(180deg, ${hBg} 0%, transparent 90%) !important;
          backdrop-filter: ${hBlurCss} !important;
          -webkit-backdrop-filter: ${hBlurCss} !important;
        }
        [class*="StickyHeader_container_scrolling_"] div[class*="StickyHeader_backdrop_"],
        [class*="InnerHeader_root_sticky_"] div[class*="InnerHeader_backdrop_"],
        [class*="BrandedPlaylistHeader_root_sticky_"] div[class*="BrandedPlaylistHeader_backdrop_"],
        div[class*="BrandedPlaylistHeader_root_"]:not([class*="BrandedPlaylistHeader_root_blurWithTitle_"]) div[class*="BrandedPlaylistHeader_backdrop_"],
        [class*="TextHeader_stickyItem_scrolling_"] div[class*="TextHeader_backdrop_"],
        [class*="PromoLandingHeader_root_visible_"] div[class*="PromoLandingHeader_backdrop_"] {
          opacity: ${hOp} !important;
        }
      `;
    }

    // Clean fullscreen player: hide Yandex Music UI behind the open track modal so only wallpapers stay visible
    if (cleanFs) {
      const fsBg = hasWallpaper
        ? fsDim > 0
          ? `rgba(0, 0, 0, ${(fsDim / 100).toFixed(2)})`
          : "transparent"
        : fsDim > 0
          ? `color-mix(in srgb, black ${fsDim}%, ${bgColor})`
          : bgColor;
      const fsHas =
        'div[data-test-id="FULLSCREEN_PLAYER_MODAL"], div[data-test-id="FULLSCREEN_VIDEO_PLAYER_MODAL"], div[data-test-id="MOBILE_FULLSCREEN_PLAYER_MODAL"]';
      css += `
        div[data-test-id="FULLSCREEN_PLAYER_MODAL"],
        div[data-test-id="MOBILE_FULLSCREEN_PLAYER_MODAL"],
        div[class*="FullscreenPlayerDesktop_root_"] {
          --player-average-color-background: ${fsBg} !important;
          background: ${fsBg} !important;
          background-color: ${fsBg} !important;
          backdrop-filter: none !important;
          -webkit-backdrop-filter: none !important;
        }
        div[data-test-id="FULLSCREEN_VIDEO_PLAYER_MODAL"],
        div[class*="FullscreenVideoPlayerDesktop_root_"] {
          background: ${fsBg} !important;
          background-color: ${fsBg} !important;
        }
        body:has(${fsHas}) aside[data-test-id="NAVBAR"],
        body:has(${fsHas}) div[class*="NavbarDesktop_root_"],
        body:has(${fsHas}) section[data-test-id="PLAYERBAR_DESKTOP"],
        body:has(${fsHas}) div[data-test-id="MOBILE_PLAYERBAR"],
        body:has(${fsHas}) div[class*="CommonLayout_content_"],
        body:has(${fsHas}) div[class*="CommonLayout_compositePlayerBar_"],
        body:has(${fsHas}) div[class*="CommonLayout_axeBanner_"],
        body:has(${fsHas}) div[class*="DefaultLayout_barBelow_"],
        body:has(${fsHas}) #ym-mod-floating-trigger {
          opacity: 0 !important;
          visibility: hidden !important;
          pointer-events: none !important;
        }
        body:has(${fsHas}) div[class*="CommonLayout_root_"],
        body:has(${fsHas}) div[class*="DefaultLayout_root_"] {
          background: transparent !important;
          background-color: transparent !important;
        }
      `;
    }

    if (settings["perf/disableVibe"]) {
      css += `
        div[data-test-id="VIBE_BLOCK"] {
          height: 30vh !important;
          min-height: 220px !important;
        }
        div[data-test-id="VIBE_ANIMATION"] {
          display: none !important;
        }
      `;
    } else {
      css += `
        div[class*="VibeAnimation_root_"]:after {
          background: transparent !important;
        }
      `;
    }

    if (settings["theme/hideExplicit"]) {
      css += `
        span[class*="Meta_explicitMarkContainer_"],
        svg[class*="ExplicitMarkIcon_"],
        svg[class*="explicitMark_"] {
          display: none !important;
        }
      `;
    }

    if (settings["theme/hidePromo"]) {
      css += `
        div[class*="Content_adContainer_"],
        div[class*="Content_adBanner_"],
        div[class*="Content_sideBanner_"] {
          display: none !important;
        }
      `;
    }

    const hiddenItems = Array.isArray(settings["theme/hideMenuItems"]) ? settings["theme/hideMenuItems"] : [];
    for (const item of hiddenItems) {
      css += `
        aside[data-test-id="NAVBAR"] li:has(a[href="/${CSS.escape(item)}"]) {
          display: none !important;
        }
      `;
    }

    if (scale !== 1) {
      css += `
        div[class*="DefaultLayout_root_"] {
          zoom: ${scale} !important;
        }
      `;
    }

    if (settings["theme/customCss"]) {
      css += `\n/* Custom User CSS */\n${settings["theme/customCss"]}\n`;
    }

    style.textContent = css;
    document.documentElement.classList.toggle("ym-mod-lite-ui", Boolean(settings["perf/liteUi"]));
    syncVibeColors();
  }

  // --- 3. Wallpaper Engine ---
  function ensureWallpaperLayer() {
    if (!document.body) return null;
    let layer = document.getElementById("ym-mod-wallpaper-layer");
    if (!layer) {
      layer = document.createElement("div");
      layer.id = "ym-mod-wallpaper-layer";
      layer.innerHTML = `
        <div id="ym-mod-wallpaper-gradient"></div>
        <img id="ym-mod-wallpaper-media" alt="" decoding="async" />
        <video id="ym-mod-wallpaper-video" autoplay loop muted playsinline></video>
        <div id="ym-mod-wallpaper-dim"></div>
      `;
      document.body.appendChild(layer);
    }
    return layer;
  }

  function applyWallpaper() {
    const layer = ensureWallpaperLayer();
    if (!layer) return;

    const mode = settings["wallpaper/mode"] || "none";
    const imgEl = document.getElementById("ym-mod-wallpaper-media");
    const vidEl = document.getElementById("ym-mod-wallpaper-video");
    const gradEl = document.getElementById("ym-mod-wallpaper-gradient");
    const dimEl = document.getElementById("ym-mod-wallpaper-dim");

    const active = mode !== "none";
    document.documentElement.classList.toggle("ym-mod-has-wallpaper", active);
    layer.classList.toggle("ym-mod-active", active);

    imgEl.classList.remove("ym-mod-visible");
    vidEl.classList.remove("ym-mod-visible");
    gradEl.classList.remove("ym-mod-visible");

    if (!active) {
      if (vidEl.src) {
        vidEl.pause();
        vidEl.removeAttribute("src");
        vidEl.load();
      }
      if (imgEl.src) imgEl.removeAttribute("src");
      return;
    }

    const blur = clampNum(settings["wallpaper/blur"], 0, 40, 12);
    const dim = clampNum(settings["wallpaper/dim"], 0, 95, 45);
    const opacity = clampNum(settings["wallpaper/opacity"], 5, 100, 90);
    const saturate = clampNum(settings["wallpaper/saturate"], 40, 220, 115);
    const fit = settings["wallpaper/fit"] || "cover";
    const filterParts = [];
    if (blur > 0) filterParts.push(`blur(${blur}px)`);
    if (saturate !== 100) filterParts.push(`saturate(${saturate}%)`);
    const filterCss = filterParts.length ? filterParts.join(" ") : "none";
    layer.classList.toggle("ym-mod-blurred", blur > 0);

    dimEl.style.opacity = String(dim / 100);

    if (mode === "gradient") {
      if (vidEl.src) {
        vidEl.pause();
        vidEl.removeAttribute("src");
      }
      gradEl.style.background = settings["wallpaper/gradient"] || GRADIENT_PRESETS[0].value;
      gradEl.style.opacity = String(opacity / 100);
      gradEl.style.filter = filterCss;
      gradEl.classList.add("ym-mod-visible");
      return;
    }

    let sourceUrl = "";
    let isVideo = false;

    if (mode === "file" && settings["wallpaper/assetName"]) {
      sourceUrl = `/ym-mod-assets/wallpapers/${encodeURIComponent(settings["wallpaper/assetName"])}`;
      isVideo = Boolean(settings["wallpaper/isVideo"]);
    } else if (mode === "url" && settings["wallpaper/url"]) {
      sourceUrl = String(settings["wallpaper/url"]).trim();
      isVideo = /\.(mp4|webm)(\?.*)?$/i.test(sourceUrl);
    } else if (mode === "trackCover") {
      sourceUrl = currentCoverWallpaperUrl;
    }

    if (!sourceUrl) {
      // Fallback subtle dark backdrop when waiting for first track cover
      gradEl.style.background = `radial-gradient(circle at 30% 25%, color-mix(in srgb, ${settings["theme/accent"] || "#4A9EFF"} 25%, #090d16), #090d16)`;
      gradEl.style.opacity = String(opacity / 100);
      gradEl.classList.add("ym-mod-visible");
      return;
    }

    if (isVideo) {
      if (imgEl.src) imgEl.removeAttribute("src");
      if (vidEl.getAttribute("data-src") !== sourceUrl) {
        vidEl.setAttribute("data-src", sourceUrl);
        vidEl.src = sourceUrl;
      }
      vidEl.style.objectFit = fit === "tile" ? "cover" : fit;
      vidEl.style.opacity = String(opacity / 100);
      vidEl.style.filter = filterCss;
      vidEl.classList.add("ym-mod-visible");
      if (isEcoPaused && settings["perf/ecoBackground"] !== false) {
        vidEl.pause();
      } else {
        vidEl.play().catch(() => {});
      }
    } else {
      if (vidEl.src) {
        vidEl.pause();
        vidEl.removeAttribute("src");
        vidEl.removeAttribute("data-src");
      }
      if (fit === "tile") {
        imgEl.style.display = "none";
        gradEl.style.background = `url("${sourceUrl}") repeat center / auto`;
        gradEl.style.opacity = String(opacity / 100);
        gradEl.style.filter = filterCss;
        gradEl.classList.add("ym-mod-visible");
      } else {
        imgEl.style.display = "";
        if (imgEl.getAttribute("data-src") !== sourceUrl) {
          imgEl.setAttribute("data-src", sourceUrl);
          imgEl.src = sourceUrl;
        }
        imgEl.style.objectFit = fit;
        imgEl.style.opacity = String(opacity / 100);
        imgEl.style.filter = filterCss;
        imgEl.classList.add("ym-mod-visible");
      }
    }
  }

  // --- 4. Font Engine ---
  function applyFonts() {
    const style = getOrCreateStyle("ym-mod-font-style");
    if (!settings["font/enabled"]) {
      style.textContent = "";
      return;
    }

    let css = "";
    const customAsset = settings["font/customAssetName"];
    const customFam = settings["font/customFamilyName"];
    if (customAsset && customFam) {
      css += `
        @font-face {
          font-family: "${customFam}";
          src: url("/ym-mod-assets/fonts/${encodeURIComponent(customAsset)}");
          font-display: swap;
        }
      `;
    }

    const family = settings["font/family"] || "JetBrains Mono";
    const headingFamily = (settings["font/headingFamily"] || "").trim() || family;
    const sizeScale = clampNum(settings["font/sizeScale"], 80, 130, 100);
    const weight = settings["font/weight"] || "normal";
    const letterSpacing = clampNum(settings["font/letterSpacing"], -1.5, 4, 0);

    const safeBody = `"${family.replace(/"/g, "")}", "YS Text", "Segoe UI", sans-serif`;
    const safeHead = `"${headingFamily.replace(/"/g, "")}", ${safeBody}`;

    css += `
      :root {
        --ym-font-text: ${safeBody} !important;
        --ym-font-family-text: ${safeBody} !important;
        --ym-font-heading: ${safeHead} !important;
      }
      html {
        font-size: ${sizeScale}% !important;
      }
      body *:not(#ym-mod-drawer):not(#ym-mod-drawer *):not(#ym-mod-toast):not(code):not(pre):not(svg):not(svg *) {
        font-family: ${safeBody} !important;
        ${letterSpacing !== 0 ? `letter-spacing: ${letterSpacing}px !important;` : ""}
        ${weight !== "normal" ? `font-weight: ${weight} !important;` : ""}
      }
      h1, h2, h3, h4, [class*="Title_"], [class*="Header_title"], [class*="Heading_"] {
        font-family: ${safeHead} !important;
      }
    `;

    style.textContent = css;
  }

  // --- 5. Event-Driven Player Extractor (Bounded Fiber + DOM Fallback) ---
  function getFiber(el) {
    if (!el) return null;
    for (const k of Object.keys(el)) {
      if (k.startsWith("__reactFiber$")) return el[k];
    }
    return null;
  }

  function findPropInSubtree(startFiber, propName, maxVisits = 220) {
    if (!startFiber) return null;
    const stack = [startFiber];
    let visits = 0;
    while (stack.length && visits < maxVisits) {
      const node = stack.pop();
      if (!node) continue;
      visits++;
      if (node.memoizedProps && Object.prototype.hasOwnProperty.call(node.memoizedProps, propName)) {
        return node.memoizedProps;
      }
      if (node.sibling) stack.push(node.sibling);
      if (node.child) stack.push(node.child);
    }
    return null;
  }

  function searchPlayerProp(playerEl, propName) {
    let cur = getFiber(playerEl);
    if (!cur) return null;
    // Search downward first (usually within ~40 fiber nodes)
    const down = findPropInSubtree(cur, propName, 260);
    if (down) return down;
    // Walk up at most 5 levels without touching document root
    for (let up = 0; up < 5 && cur.return; up++) {
      cur = cur.return;
      if (cur.memoizedProps && Object.prototype.hasOwnProperty.call(cur.memoizedProps, propName)) {
        return cur.memoizedProps;
      }
      const res = findPropInSubtree(cur.child, propName, 180);
      if (res) return res;
    }
    return null;
  }

  function extractPlayerState() {
    const player = document.querySelector('section[data-test-id="PLAYERBAR_DESKTOP"]');
    if (!player) return null;

    const pauseBtn = player.querySelector('button[data-test-id="PAUSE_BUTTON"]');
    const isPlaying = Boolean(pauseBtn);

    let track = null;
    const metaProps = searchPlayerProp(player, "entityMeta");
    const meta = metaProps?.entityMeta;
    if (meta && meta.title && meta.title !== "Промокод Upgrade") {
      track = {
        id: meta.id ? String(meta.id) : "",
        title: String(meta.title),
        version: meta.version ? String(meta.version) : "",
        coverUri: meta.coverUri ? String(meta.coverUri) : "",
        artists: Array.isArray(meta.artists)
          ? meta.artists.map((a) => ({ id: a?.id ? String(a.id) : "", name: String(a?.name || "") })).filter((a) => a.name)
          : [],
        albumTitle: Array.isArray(meta.albums) && meta.albums[0]?.title ? String(meta.albums[0].title) : "",
      };
    } else {
      // Lightweight DOM fallback
      const titleEl = player.querySelector('[data-test-id="TRACK_TITLE"], a[href*="/track/"]');
      const artistEls = player.querySelectorAll('a[href*="/artist/"]');
      const coverEl = player.querySelector('img[src*="avatars.yandex.net"], img[src*="music"]');
      const titleText = titleEl?.textContent?.trim();
      if (titleText && titleText !== "Промокод Upgrade") {
        track = {
          id: "",
          title: titleText,
          version: "",
          coverUri: coverEl?.src || "",
          artists: Array.from(artistEls).map((el) => ({ id: "", name: el.textContent?.trim() || "" })).filter((a) => a.name),
          albumTitle: "",
        };
      }
    }

    if (!track) return null;

    let duration = 0;
    let position = 0;
    const progProps =
      searchPlayerProp(player, "timecodeClassName") ||
      searchPlayerProp(player, "currentTimecodeClassName");
    if (progProps && typeof progProps.duration === "number" && typeof progProps.position === "number") {
      duration = progProps.duration;
      position = progProps.position;
    }

    return { isPlaying, track, duration, position };
  }

  let lastPushSig = "";
  let lastDomQuickKey = "";
  let lastFullSyncAt = 0;
  let playerSyncTimer = null;
  let observedPlayerNode = null;

  function getPlayerDomQuickKey(player) {
    if (!player) return "";
    const playing = player.querySelector('button[data-test-id="PAUSE_BUTTON"]') ? "1" : "0";
    const title = player.querySelector('[data-test-id="TRACK_TITLE"], a[href*="/track/"]')?.textContent?.trim() || "";
    const img = player.querySelector('img[src*="avatars.yandex.net"], img[src*="music"]')?.getAttribute("src") || "";
    return `${playing}|${title}|${img}`;
  }

  function syncPlayerAndRpc(forcePush = false) {
    lastFullSyncAt = Date.now();
    if (observedPlayerNode && document.contains(observedPlayerNode)) {
      lastDomQuickKey = getPlayerDomQuickKey(observedPlayerNode);
    }
    const st = extractPlayerState();
    currentTrackState = st;

    // Update dynamic track cover wallpaper if active
    const newCoverUrl = st?.track?.coverUri
      ? st.track.coverUri.startsWith("http")
        ? st.track.coverUri.replace(/\/\d+x\d+$/, "/1000x1000")
        : `https://${st.track.coverUri.replace(/%%/g, "1000x1000")}`
      : "";

    if (newCoverUrl !== currentCoverWallpaperUrl) {
      currentCoverWallpaperUrl = newCoverUrl;
      if (settings["wallpaper/mode"] === "trackCover") {
        applyWallpaper();
      }
    }

    if (drawerOpen && activeTab === "discord") {
      renderDiscordPreview();
    }

    if (!st) {
      if (lastPushSig !== "EMPTY") {
        lastPushSig = "EMPTY";
        api.sendPlayerState(null);
      }
      return;
    }

    // Clock-compensated bucket: stays constant during steady playback and changes only on seek/pause/track switch
    const startAnchor = st.isPlaying && st.duration > 0 ? Math.round((Date.now() / 1000 - st.position) / 3) : 0;
    const sig = `${st.track.id}|${st.track.title}|${st.isPlaying}|${startAnchor}`;
    if (forcePush || sig !== lastPushSig) {
      lastPushSig = sig;
      api.sendPlayerState(st);
    }
  }

  function attachPlayerObserver() {
    const player = document.querySelector('section[data-test-id="PLAYERBAR_DESKTOP"]');
    if (!player) return;
    if (observedPlayerNode === player) return;
    observedPlayerNode = player;

    let interactDebounce = null;
    const scheduleSync = () => {
      if (interactDebounce) clearTimeout(interactDebounce);
      interactDebounce = setTimeout(() => {
        interactDebounce = null;
        syncPlayerAndRpc(false);
      }, 220);
    };
    player.addEventListener("click", scheduleSync);
    player.addEventListener("pointerup", scheduleSync);
    syncPlayerAndRpc(true);
  }

  // --- 6. Drawer UI & Trigger Placement ---
  function showToast(msg) {
    let toast = document.getElementById("ym-mod-toast");
    if (!toast) {
      toast = document.createElement("div");
      toast.id = "ym-mod-toast";
      document.body.appendChild(toast);
    }
    toast.textContent = msg;
    toast.classList.add("ym-mod-show");
    clearTimeout(toast._t);
    toast._t = setTimeout(() => toast.classList.remove("ym-mod-show"), 2600);
  }

  function clampNum(v, min, max, fallback) {
    const n = Number(v);
    if (!Number.isFinite(n)) return fallback;
    return Math.min(max, Math.max(min, n));
  }

  function toggleDrawer(force) {
    if (!document.getElementById("ym-mod-overlay") || !document.getElementById("ym-mod-drawer")) {
      buildDrawerDOM();
      syncAllInputsFromSettings();
    }
    drawerOpen = typeof force === "boolean" ? force : !drawerOpen;
    const overlay = document.getElementById("ym-mod-overlay");
    const drawer = document.getElementById("ym-mod-drawer");
    if (!overlay || !drawer) return;
    overlay.classList.toggle("ym-mod-open", drawerOpen);
    drawer.classList.toggle("ym-mod-open", drawerOpen);

    if (drawerOpen) {
      if (!fontsLoaded) loadSystemFonts();
      if (activeTab === "discord") renderDiscordPreview();
      startOrStopMetricsPoll();
    } else {
      startOrStopMetricsPoll();
    }
  }

  async function loadSystemFonts() {
    fontsLoaded = true;
    try {
      systemFonts = await api.getSystemFonts();
      renderFontList();
    } catch {
      systemFonts = ["JetBrains Mono", "Minecraft", "Terraria", "Segoe UI", "Arial", "Consolas"];
      renderFontList();
    }
  }

  function startOrStopMetricsPoll() {
    if (metricsTimer) {
      clearInterval(metricsTimer);
      metricsTimer = null;
    }
    if (drawerOpen && activeTab === "perf") {
      refreshMetrics();
      metricsTimer = setInterval(refreshMetrics, 2000);
    }
  }

  async function refreshMetrics() {
    try {
      const m = await api.getMetrics();
      const setTxt = (id, v) => {
        const el = document.getElementById(id);
        if (el) el.textContent = v;
      };
      setTxt("ym-m-total-ram", `${m.totalRamMB} MB`);
      setTxt("ym-m-rend-ram", `${m.rendererRamMB} MB`);
      setTxt("ym-m-gpu-ram", `${m.gpuRamMB} MB`);
      setTxt("ym-m-main-ram", `${m.mainRamMB} MB`);
      setTxt("ym-m-cpu", `${m.cpuPercent}%`);
      setTxt("ym-m-procs", `${m.processCount}`);
    } catch {}
  }

  function updateDiscordStatusBadge() {
    const badge = document.getElementById("ym-mod-discord-badge");
    if (!badge) return;
    badge.className = "ym-mod-status-pill";
    if (!settings["discord/enabled"]) {
      badge.classList.add("ym-mod-status-disconnected");
      badge.textContent = "Отключён";
    } else if (discordStatus.status === "connected") {
      badge.classList.add("ym-mod-status-connected");
      badge.textContent = `Подключён: ${discordStatus.username || "Discord"}`;
    } else if (discordStatus.status === "connecting") {
      badge.classList.add("ym-mod-status-connecting");
      badge.textContent = "Подключение...";
    } else {
      badge.classList.add("ym-mod-status-disconnected");
      badge.textContent = discordStatus.error ? `Нет связи (${discordStatus.error})` : "Discord не запущен";
    }
  }

  function renderDiscordPreview() {
    updateDiscordStatusBadge();
    const modeEl = document.querySelector("#ym-mod-drawer .ym-mod-rpc-listening");
    const coverEl = document.getElementById("ym-mod-rpc-cover");
    const titleEl = document.getElementById("ym-mod-rpc-title");
    const artistEl = document.getElementById("ym-mod-rpc-artist");
    const albumEl = document.getElementById("ym-mod-rpc-album");
    const btnsEl = document.getElementById("ym-mod-rpc-buttons");
    if (modeEl) {
      modeEl.textContent = settings["discord/activityType"] === "playing" ? "Играет" : "Слушает";
    }
    if (!coverEl || !titleEl || !artistEl || !albumEl) return;

    if (btnsEl) {
      btnsEl.innerHTML = "";
      if (currentTrackState?.track) {
        const labels = [];
        if (settings["discord/showButton"] !== false) labels.push("Включить в Яндекс Музыке");
        if (settings["discord/showModButton"] !== false) labels.push("Скачать мод");
        for (const lbl of labels) {
          const badge = document.createElement("span");
          badge.textContent = lbl;
          badge.style.cssText =
            "font-size:10.5px;padding:3px 8px;border-radius:6px;background:rgba(255,255,255,0.08);border:1px solid rgba(255,255,255,0.12);color:#e5e7eb;";
          btnsEl.appendChild(badge);
        }
      }
    }

    if (!currentTrackState?.track) {
      coverEl.style.opacity = "0.25";
      coverEl.removeAttribute("src");
      titleEl.textContent = "Ничего не играет";
      artistEl.textContent = "Включите трек в Яндекс Музыке";
      albumEl.textContent = "";
      return;
    }

    const t = currentTrackState.track;
    const cover = t.coverUri
      ? t.coverUri.startsWith("http")
        ? t.coverUri
        : `https://${t.coverUri.replace(/%%/g, "200x200")}`
      : "";
    if (cover && settings["discord/showCover"] !== false) {
      coverEl.src = cover;
      coverEl.style.opacity = "1";
    } else {
      coverEl.style.opacity = "0.25";
      coverEl.removeAttribute("src");
    }
    const ver = t.version ? ` (${t.version})` : "";
    titleEl.textContent = (currentTrackState.isPlaying ? "" : "[Пауза] ") + t.title + ver;
    artistEl.textContent = t.artists?.map((a) => a.name).join(", ") || "Исполнитель";
    albumEl.textContent = settings["discord/showAlbum"] && t.albumTitle ? `Альбом: ${t.albumTitle}` : "";
  }

  function renderFontList() {
    const listEl = document.getElementById("ym-mod-font-list");
    const searchEl = document.getElementById("ym-mod-font-search");
    const headSel = document.getElementById("ym-mod-heading-font");
    if (!listEl) return;

    const query = (searchEl?.value || "").trim().toLowerCase();
    const current = settings["font/family"] || "";
    const all = [];
    if (settings["font/customFamilyName"]) {
      all.push({ name: settings["font/customFamilyName"], label: `★ Свой файл (${settings["font/customFamilyName"]})` });
    }
    for (const f of systemFonts) {
      if (!query || f.toLowerCase().includes(query)) {
        all.push({ name: f, label: f });
      }
    }

    listEl.innerHTML = "";
    const slice = all.slice(0, 120);
    for (const item of slice) {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "ym-mod-font-item" + (item.name === current ? " ym-mod-selected" : "");
      const nameSpan = document.createElement("span");
      nameSpan.textContent = item.label;
      nameSpan.style.setProperty("font-family", `"${item.name.replace(/"/g, "")}", sans-serif`, "important");
      const previewSpan = document.createElement("span");
      previewSpan.textContent = "Аа Бб";
      previewSpan.style.cssText = "font-size:11px;opacity:.6";
      btn.appendChild(nameSpan);
      btn.appendChild(previewSpan);
      btn.onclick = () => {
        api.setSettingsBatch({ "font/enabled": true, "font/family": item.name });
        document.getElementById("ym-f-enabled").checked = true;
        renderFontList();
      };
      listEl.appendChild(btn);
    }

    if (headSel) {
      const curHead = settings["font/headingFamily"] || "";
      headSel.innerHTML = `<option value="">Как основной шрифт</option>`;
      for (const f of systemFonts.slice(0, 120)) {
        const opt = document.createElement("option");
        opt.value = f;
        opt.textContent = f;
        headSel.appendChild(opt);
      }
      headSel.value = curHead;
    }
  }

  function escapeHtml(s) {
    return String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  }

  function buildDrawerDOM() {
    if (document.getElementById("ym-mod-drawer")) return;

    const overlay = document.createElement("div");
    overlay.id = "ym-mod-overlay";
    overlay.onclick = () => toggleDrawer(false);

    const drawer = document.createElement("aside");
    drawer.id = "ym-mod-drawer";
    drawer.innerHTML = `
      <div class="ym-mod-header">
        <div class="ym-mod-title-group">
          <div class="ym-mod-title">
            <span>YM Studio Mod</span>
            <span class="ym-mod-badge">v2.0 Lite</span>
          </div>
          <div class="ym-mod-subtitle">Темы · Обои · Шрифты · Discord · Оптимизация (Ctrl+M)</div>
        </div>
        <div class="ym-mod-header-actions">
          <button class="ym-mod-icon-btn" id="ym-mod-btn-reload" title="Перезагрузить интерфейс">↻</button>
          <button class="ym-mod-icon-btn" id="ym-mod-btn-close" title="Закрыть">✕</button>
        </div>
      </div>

      <div class="ym-mod-tabs">
        <button class="ym-mod-tab ym-mod-active" data-tab="theme">🎨<span>Тема</span></button>
        <button class="ym-mod-tab" data-tab="wallpaper">🖼️<span>Обои</span></button>
        <button class="ym-mod-tab" data-tab="fonts">🔤<span>Шрифты</span></button>
        <button class="ym-mod-tab" data-tab="discord">🎮<span>Discord</span></button>
        <button class="ym-mod-tab" data-tab="perf">⚡<span>Ресурсы</span></button>
      </div>

      <div class="ym-mod-body">
        <!-- TAB 1: THEME -->
        <div class="ym-mod-panel ym-mod-active" data-panel="theme">
          <div class="ym-mod-card">
            <div class="ym-mod-row">
              <div class="ym-mod-label">Кастомная тема<span class="ym-mod-sublabel">Цвета, стекло, акценты интерфейса</span></div>
              <label class="ym-mod-switch"><input type="checkbox" id="ym-t-enabled"><span class="ym-mod-switch-track"></span></label>
            </div>
            <div class="ym-mod-presets" id="ym-mod-theme-presets"></div>
          </div>

          <div class="ym-mod-card">
            <div class="ym-mod-card-title">Цвета палитры</div>
            <div class="ym-mod-row">
              <span class="ym-mod-label">Акцентный цвет</span>
              <div class="ym-mod-color-row">
                <input type="color" class="ym-mod-color-input" id="ym-t-accent">
                <input type="text" class="ym-mod-input" style="width:92px" id="ym-t-accent-hex">
              </div>
            </div>
            <div class="ym-mod-row">
              <span class="ym-mod-label">Фон окна</span>
              <div class="ym-mod-color-row">
                <input type="color" class="ym-mod-color-input" id="ym-t-bg">
                <input type="text" class="ym-mod-input" style="width:92px" id="ym-t-bg-hex">
              </div>
            </div>
            <div class="ym-mod-row">
              <span class="ym-mod-label">Панели и карточки</span>
              <div class="ym-mod-color-row">
                <input type="color" class="ym-mod-color-input" id="ym-t-surface">
                <input type="text" class="ym-mod-input" style="width:92px" id="ym-t-surface-hex">
              </div>
            </div>
            <div class="ym-mod-row">
              <span class="ym-mod-label">Нижний плеер</span>
              <div class="ym-mod-color-row">
                <input type="color" class="ym-mod-color-input" id="ym-t-player">
                <input type="text" class="ym-mod-input" style="width:92px" id="ym-t-player-hex">
              </div>
            </div>
            <div class="ym-mod-row">
              <div class="ym-mod-label">Красить плеер в цвет темы<span class="ym-mod-sublabel">Заменяет адаптивный фон плеера</span></div>
              <label class="ym-mod-switch"><input type="checkbox" id="ym-t-replace-player"><span class="ym-mod-switch-track"></span></label>
            </div>
          </div>

          <div class="ym-mod-card">
            <div class="ym-mod-card-title">Стекло и геометрия</div>
            <div class="ym-mod-range-wrap">
              <div class="ym-mod-range-head"><span>Прозрачность панелей (при обоях)</span><span class="ym-mod-range-val" id="ym-t-surf-op-v"></span></div>
              <input type="range" class="ym-mod-range" id="ym-t-surf-op" min="15" max="100" step="1">
            </div>
            <div class="ym-mod-range-wrap">
              <div class="ym-mod-range-head"><span>Прозрачность плеера (при обоях)</span><span class="ym-mod-range-val" id="ym-t-play-op-v"></span></div>
              <input type="range" class="ym-mod-range" id="ym-t-play-op" min="20" max="100" step="1">
            </div>
            <div class="ym-mod-range-wrap">
              <div class="ym-mod-range-head"><span>Стеклянное размытие карточек</span><span class="ym-mod-range-val" id="ym-t-blur-v"></span></div>
              <input type="range" class="ym-mod-range" id="ym-t-blur" min="0" max="32" step="1">
            </div>
            <div class="ym-mod-range-wrap">
              <div class="ym-mod-range-head"><span>Закругление углов</span><span class="ym-mod-range-val" id="ym-t-rad-v"></span></div>
              <input type="range" class="ym-mod-range" id="ym-t-rad" min="0" max="28" step="1">
            </div>
            <div class="ym-mod-range-wrap">
              <div class="ym-mod-range-head"><span>Масштаб интерфейса</span><span class="ym-mod-range-val" id="ym-t-scale-v"></span></div>
              <input type="range" class="ym-mod-range" id="ym-t-scale" min="0.75" max="1.35" step="0.05">
            </div>
          </div>

          <div class="ym-mod-card">
            <div class="ym-mod-card-title">Настройки шторки и открытого трека</div>
            <div class="ym-mod-range-wrap">
              <div class="ym-mod-range-head"><span>Прозрачность градиента за шапкой</span><span class="ym-mod-range-val" id="ym-t-banner-op-v"></span></div>
              <input type="range" class="ym-mod-range" id="ym-t-banner-op" min="0" max="100" step="1">
            </div>
            <div class="ym-mod-range-wrap">
              <div class="ym-mod-range-head"><span>Прозрачность верхней шторки (при скролле)</span><span class="ym-mod-range-val" id="ym-t-head-op-v"></span></div>
              <input type="range" class="ym-mod-range" id="ym-t-head-op" min="0" max="100" step="1">
            </div>
            <div class="ym-mod-range-wrap">
              <div class="ym-mod-range-head"><span>Размытие шторки (Blur)</span><span class="ym-mod-range-val" id="ym-t-head-blur-v"></span></div>
              <input type="range" class="ym-mod-range" id="ym-t-head-blur" min="0" max="24" step="1">
            </div>
            <div class="ym-mod-row">
              <span class="ym-mod-label">Свой цвет шторки (пусто = авто)</span>
              <div class="ym-mod-color-wrap">
                <input type="color" class="ym-mod-color" id="ym-t-head-color">
                <input type="text" class="ym-mod-hex" id="ym-t-head-color-hex" placeholder="Авто" maxlength="7">
                <button type="button" class="ym-mod-btn" style="padding:4px 8px;font-size:11px;width:auto" id="ym-t-head-color-reset">Сброс</button>
              </div>
            </div>
            <div class="ym-mod-row">
              <div class="ym-mod-label">Только обои в открытом треке<span class="ym-mod-sublabel">Прячет интерфейс сзади при развороте трека</span></div>
              <label class="ym-mod-switch"><input type="checkbox" id="ym-t-clean-fs"><span class="ym-mod-switch-track"></span></label>
            </div>
            <div class="ym-mod-range-wrap">
              <div class="ym-mod-range-head"><span>Притемнение обоев в открытом треке</span><span class="ym-mod-range-val" id="ym-t-fs-dim-v"></span></div>
              <input type="range" class="ym-mod-range" id="ym-t-fs-dim" min="0" max="90" step="1">
            </div>
          </div>

          <div class="ym-mod-card">
            <div class="ym-mod-card-title">Очистка интерфейса</div>
            <div class="ym-mod-row">
              <span class="ym-mod-label">Скрыть значки «18+» (Explicit)</span>
              <label class="ym-mod-switch"><input type="checkbox" id="ym-t-hide-explicit"><span class="ym-mod-switch-track"></span></label>
            </div>
            <div class="ym-mod-row">
              <span class="ym-mod-label">Скрыть рекламные/промо блоки</span>
              <label class="ym-mod-switch"><input type="checkbox" id="ym-t-hide-promo"><span class="ym-mod-switch-track"></span></label>
            </div>
            <div class="ym-mod-row">
              <span class="ym-mod-label">Скрыть «Концерты» в меню</span>
              <label class="ym-mod-switch"><input type="checkbox" id="ym-t-hide-concerts"><span class="ym-mod-switch-track"></span></label>
            </div>
            <div class="ym-mod-row">
              <span class="ym-mod-label">Скрыть «Подкасты и книги» в меню</span>
              <label class="ym-mod-switch"><input type="checkbox" id="ym-t-hide-nonmusic"><span class="ym-mod-switch-track"></span></label>
            </div>
            <div class="ym-mod-row">
              <span class="ym-mod-label">Скрыть «Детям» в меню</span>
              <label class="ym-mod-switch"><input type="checkbox" id="ym-t-hide-kids"><span class="ym-mod-switch-track"></span></label>
            </div>
          </div>

          <div class="ym-mod-card">
            <div class="ym-mod-card-title">Свой CSS и профиль темы</div>
            <textarea class="ym-mod-textarea ym-mod-mono" id="ym-t-custom-css" placeholder="/* Любые свои CSS-правила */"></textarea>
            <div class="ym-mod-btn-grid">
              <button class="ym-mod-btn ym-mod-btn-primary" id="ym-t-apply-css">Применить CSS</button>
              <button class="ym-mod-btn" id="ym-t-export">Экспорт JSON</button>
            </div>
            <button class="ym-mod-btn" id="ym-t-import">Импорт настроек из буфера</button>
          </div>
        </div>

        <!-- TAB 2: WALLPAPER -->
        <div class="ym-mod-panel" data-panel="wallpaper">
          <div class="ym-mod-card">
            <div class="ym-mod-card-title">Источник обоев</div>
            <select class="ym-mod-select" id="ym-w-mode">
              <option value="none">Без обоев (обычный фон темы)</option>
              <option value="file">Картинка / GIF / Видео с ПК</option>
              <option value="trackCover">Динамические: обложка текущего трека</option>
              <option value="url">По прямой ссылке (URL)</option>
              <option value="gradient">Градиентный фон</option>
            </select>

            <div id="ym-w-file-box" class="ym-mod-row-col">
              <div class="ym-mod-btn-grid">
                <button class="ym-mod-btn ym-mod-btn-primary" id="ym-w-pick-file">Выбрать файл</button>
                <button class="ym-mod-btn ym-mod-btn-danger" id="ym-w-clear-file">Убрать обои</button>
              </div>
              <div class="ym-mod-hint" id="ym-w-file-name">Поддерживаются PNG, JPG, WEBP, GIF, MP4, WebM.</div>
            </div>

            <div id="ym-w-url-box" class="ym-mod-row-col" style="display:none">
              <input type="text" class="ym-mod-input" id="ym-w-url" placeholder="https://example.com/wallpaper.jpg">
              <button class="ym-mod-btn ym-mod-btn-primary" id="ym-w-apply-url">Применить ссылку</button>
            </div>

            <div id="ym-w-grad-box" class="ym-mod-row-col" style="display:none">
              <div class="ym-mod-presets" id="ym-w-grad-presets"></div>
              <input type="text" class="ym-mod-input" id="ym-w-grad-input" placeholder="linear-gradient(135deg, #0f172a, #311042)">
            </div>
          </div>

          <div class="ym-mod-card">
            <div class="ym-mod-card-title">Настройка отображения</div>
            <div class="ym-mod-row">
              <span class="ym-mod-label">Заполнение</span>
              <select class="ym-mod-select" style="width:160px" id="ym-w-fit">
                <option value="cover">Заполнить (Cover)</option>
                <option value="contain">Вписать (Contain)</option>
                <option value="fill">Растянуть (Fill)</option>
                <option value="tile">Плитка (Tile)</option>
              </select>
            </div>
            <div class="ym-mod-range-wrap">
              <div class="ym-mod-range-head"><span>Размытие (Blur)</span><span class="ym-mod-range-val" id="ym-w-blur-v"></span></div>
              <input type="range" class="ym-mod-range" id="ym-w-blur" min="0" max="40" step="1">
            </div>
            <div class="ym-mod-range-wrap">
              <div class="ym-mod-range-head"><span>Затемнение (контраст текста)</span><span class="ym-mod-range-val" id="ym-w-dim-v"></span></div>
              <input type="range" class="ym-mod-range" id="ym-w-dim" min="0" max="90" step="1">
            </div>
            <div class="ym-mod-range-wrap">
              <div class="ym-mod-range-head"><span>Яркость / прозрачность обоев</span><span class="ym-mod-range-val" id="ym-w-opacity-v"></span></div>
              <input type="range" class="ym-mod-range" id="ym-w-opacity" min="10" max="100" step="1">
            </div>
            <div class="ym-mod-range-wrap">
              <div class="ym-mod-range-head"><span>Насыщенность цветов</span><span class="ym-mod-range-val" id="ym-w-sat-v"></span></div>
              <input type="range" class="ym-mod-range" id="ym-w-sat" min="50" max="200" step="5">
            </div>
            <div class="ym-mod-range-wrap">
              <div class="ym-mod-range-head"><span>Прозрачность панелей интерфейса</span><span class="ym-mod-range-val" id="ym-w-surf-op-v"></span></div>
              <input type="range" class="ym-mod-range" id="ym-w-surf-op" min="15" max="100" step="1">
            </div>
            <div class="ym-mod-range-wrap">
              <div class="ym-mod-range-head"><span>Прозрачность градиента за шапкой</span><span class="ym-mod-range-val" id="ym-w-banner-op-v"></span></div>
              <input type="range" class="ym-mod-range" id="ym-w-banner-op" min="0" max="100" step="1">
            </div>
            <div class="ym-mod-range-wrap">
              <div class="ym-mod-range-head"><span>Прозрачность верхней шторки (скролл)</span><span class="ym-mod-range-val" id="ym-w-head-op-v"></span></div>
              <input type="range" class="ym-mod-range" id="ym-w-head-op" min="0" max="100" step="1">
            </div>
            <div class="ym-mod-row">
              <div class="ym-mod-label">Только обои в открытом треке<span class="ym-mod-sublabel">Убирает интерфейс сзади при развороте трека</span></div>
              <label class="ym-mod-switch"><input type="checkbox" id="ym-w-clean-fs"><span class="ym-mod-switch-track"></span></label>
            </div>
            <div class="ym-mod-range-wrap">
              <div class="ym-mod-range-head"><span>Притемнение обоев в открытом треке</span><span class="ym-mod-range-val" id="ym-w-fs-dim-v"></span></div>
              <input type="range" class="ym-mod-range" id="ym-w-fs-dim" min="0" max="90" step="1">
            </div>
          </div>
        </div>

        <!-- TAB 3: FONTS -->
        <div class="ym-mod-panel" data-panel="fonts">
          <div class="ym-mod-card">
            <div class="ym-mod-row">
              <div class="ym-mod-label">Замена шрифтов<span class="ym-mod-sublabel">Любые шрифты Windows или свой файл</span></div>
              <label class="ym-mod-switch"><input type="checkbox" id="ym-f-enabled"><span class="ym-mod-switch-track"></span></label>
            </div>
            <button class="ym-mod-btn ym-mod-btn-primary" id="ym-f-pick-file">Загрузить файл шрифта (.ttf / .otf / .woff2)</button>
            <input type="text" class="ym-mod-input" id="ym-mod-font-search" placeholder="Поиск среди системных шрифтов...">
            <div class="ym-mod-font-list" id="ym-mod-font-list"></div>
          </div>

          <div class="ym-mod-card">
            <div class="ym-mod-card-title">Тонкая настройка текста</div>
            <div class="ym-mod-row-col">
              <span class="ym-mod-label">Шрифт заголовков</span>
              <select class="ym-mod-select" id="ym-mod-heading-font"></select>
            </div>
            <div class="ym-mod-range-wrap">
              <div class="ym-mod-range-head"><span>Размер текста</span><span class="ym-mod-range-val" id="ym-f-size-v"></span></div>
              <input type="range" class="ym-mod-range" id="ym-f-size" min="85" max="125" step="1">
            </div>
            <div class="ym-mod-range-wrap">
              <div class="ym-mod-range-head"><span>Межбуквенный интервал</span><span class="ym-mod-range-val" id="ym-f-ls-v"></span></div>
              <input type="range" class="ym-mod-range" id="ym-f-ls" min="-1" max="3" step="0.2">
            </div>
            <div class="ym-mod-row">
              <span class="ym-mod-label">Толщина шрифта</span>
              <select class="ym-mod-select" style="width:150px" id="ym-f-weight">
                <option value="normal">Обычная</option>
                <option value="500">Средняя (500)</option>
                <option value="600">Полужирная (600)</option>
                <option value="700">Жирная (700)</option>
              </select>
            </div>
          </div>
        </div>

        <!-- TAB 4: DISCORD -->
        <div class="ym-mod-panel" data-panel="discord">
          <div class="ym-mod-card">
            <div class="ym-mod-card-title">
              <span>Статус Discord RPC</span>
              <span class="ym-mod-status-pill ym-mod-status-disconnected" id="ym-mod-discord-badge">Проверка...</span>
            </div>
            <div class="ym-mod-rpc-preview">
              <img class="ym-mod-rpc-cover" id="ym-mod-rpc-cover" alt="">
              <div class="ym-mod-rpc-meta">
                <div class="ym-mod-rpc-listening">Слушает</div>
                <div class="ym-mod-rpc-title" id="ym-mod-rpc-title">Ничего не играет</div>
                <div class="ym-mod-rpc-artist" id="ym-mod-rpc-artist">Включите трек</div>
                <div class="ym-mod-rpc-artist" id="ym-mod-rpc-album"></div>
                <div id="ym-mod-rpc-buttons" style="display:flex;gap:6px;margin-top:6px;flex-wrap:wrap"></div>
              </div>
            </div>
            <button class="ym-mod-btn" id="ym-d-reconnect">Переподключить Discord RPC</button>
          </div>

          <div class="ym-mod-card">
            <div class="ym-mod-card-title">Параметры отображения</div>
            <div class="ym-mod-row">
              <span class="ym-mod-label">Показывать активность в Discord</span>
              <label class="ym-mod-switch"><input type="checkbox" id="ym-d-enabled"><span class="ym-mod-switch-track"></span></label>
            </div>
            <div class="ym-mod-row">
              <span class="ym-mod-label">Формат статуса</span>
              <select class="ym-mod-select" style="width:165px" id="ym-d-activity-type">
                <option value="listening">Слушает (Listening)</option>
                <option value="playing">Играет (Playing)</option>
              </select>
            </div>
            <div class="ym-mod-row">
              <span class="ym-mod-label">В списке участников писать</span>
              <select class="ym-mod-select" style="width:165px" id="ym-d-display">
                <option value="details">Название трека</option>
                <option value="state">Исполнителя</option>
                <option value="name">Яндекс Музыка</option>
              </select>
            </div>
            <div class="ym-mod-row">
              <span class="ym-mod-label">Показывать прогресс / таймер</span>
              <label class="ym-mod-switch"><input type="checkbox" id="ym-d-timestamps"><span class="ym-mod-switch-track"></span></label>
            </div>
            <div class="ym-mod-row">
              <span class="ym-mod-label">Показывать трек на паузе</span>
              <label class="ym-mod-switch"><input type="checkbox" id="ym-d-paused"><span class="ym-mod-switch-track"></span></label>
            </div>
            <div class="ym-mod-row">
              <span class="ym-mod-label">Показывать обложку трека</span>
              <label class="ym-mod-switch"><input type="checkbox" id="ym-d-cover"><span class="ym-mod-switch-track"></span></label>
            </div>
            <div class="ym-mod-row">
              <span class="ym-mod-label">Показывать альбом на обложке</span>
              <label class="ym-mod-switch"><input type="checkbox" id="ym-d-album"><span class="ym-mod-switch-track"></span></label>
            </div>
            <div class="ym-mod-row">
              <span class="ym-mod-label">Кнопка «Включить в Яндекс Музыке»</span>
              <label class="ym-mod-switch"><input type="checkbox" id="ym-d-button"><span class="ym-mod-switch-track"></span></label>
            </div>
            <div class="ym-mod-row">
              <span class="ym-mod-label">Кнопка «Скачать мод» (GitHub)</span>
              <label class="ym-mod-switch"><input type="checkbox" id="ym-d-mod-button"><span class="ym-mod-switch-track"></span></label>
            </div>
            <div class="ym-mod-row-col" style="margin-top:8px">
              <span class="ym-mod-label">Свой Client ID приложения Discord (опционально)</span>
              <div style="display:flex;gap:8px">
                <input type="text" class="ym-mod-input" id="ym-d-client-id" placeholder="1283109459463377011 (по умолчанию)">
                <button class="ym-mod-btn" id="ym-d-client-id-apply" style="white-space:nowrap">Применить</button>
              </div>
              <div class="ym-mod-hint">Если друзья не видят статус даже в режиме «Играет», создайте своё приложение на discord.com/developers/applications и вставьте его Application ID (пустое поле = стандартный ID).</div>
            </div>
            <div class="ym-mod-hint">Примечание: в самом клиенте Discord кнопки активности скрыты при просмотре своего профиля (их видят другие пользователи).</div>
          </div>
        </div>

        <!-- TAB 5: OPTIMIZATION -->
        <div class="ym-mod-panel" data-panel="perf">
          <div class="ym-mod-card">
            <div class="ym-mod-card-title">Монитор ресурсов (в реальном времени)</div>
            <div class="ym-mod-metrics-grid">
              <div class="ym-mod-metric-box"><span class="ym-mod-metric-val" id="ym-m-total-ram">—</span><span class="ym-mod-metric-lbl">Всего RAM</span></div>
              <div class="ym-mod-metric-box"><span class="ym-mod-metric-val" id="ym-m-rend-ram">—</span><span class="ym-mod-metric-lbl">Рендерер</span></div>
              <div class="ym-mod-metric-box"><span class="ym-mod-metric-val" id="ym-m-gpu-ram">—</span><span class="ym-mod-metric-lbl">GPU процесс</span></div>
              <div class="ym-mod-metric-box"><span class="ym-mod-metric-val" id="ym-m-main-ram">—</span><span class="ym-mod-metric-lbl">Main процесс</span></div>
              <div class="ym-mod-metric-box"><span class="ym-mod-metric-val" id="ym-m-cpu">—</span><span class="ym-mod-metric-lbl">CPU сейчас</span></div>
              <div class="ym-mod-metric-box"><span class="ym-mod-metric-val" id="ym-m-procs">—</span><span class="ym-mod-metric-lbl">Процессов</span></div>
            </div>
            <button class="ym-mod-btn ym-mod-btn-primary" id="ym-p-free-mem">⚡ Очистить память и кэш сейчас</button>
          </div>

          <div class="ym-mod-card">
            <div class="ym-mod-card-title">Экономия CPU, GPU и RAM</div>
            <div class="ym-mod-row">
              <div class="ym-mod-label">Эко-режим при сворачивании / в трее<span class="ym-mod-sublabel">Ставит на паузу анимации, WebGL и видео-обои</span></div>
              <label class="ym-mod-switch"><input type="checkbox" id="ym-p-eco-bg"><span class="ym-mod-switch-track"></span></label>
            </div>
            <div class="ym-mod-row">
              <div class="ym-mod-label">Отключить анимацию «Моей волны»<span class="ym-mod-sublabel">Сильно снижает нагрузку на видеокарту и CPU</span></div>
              <label class="ym-mod-switch"><input type="checkbox" id="ym-p-disable-vibe"><span class="ym-mod-switch-track"></span></label>
            </div>
            <div class="ym-mod-row">
              <div class="ym-mod-label">Упрощённая анимация «Моей волны»<span class="ym-mod-sublabel">Лёгкий шейдер вместо тяжёлого рендера</span></div>
              <label class="ym-mod-switch"><input type="checkbox" id="ym-p-lite-vibe"><span class="ym-mod-switch-track"></span></label>
            </div>
            <div class="ym-mod-row">
              <div class="ym-mod-label">Lite UI (без blur и теней)<span class="ym-mod-sublabel">Максимальная плавность на слабых ПК</span></div>
              <label class="ym-mod-switch"><input type="checkbox" id="ym-p-lite-ui"><span class="ym-mod-switch-track"></span></label>
            </div>
            <div class="ym-mod-row">
              <span class="ym-mod-label">Лимит FPS анимаций</span>
              <select class="ym-mod-select" style="width:145px" id="ym-p-fps">
                <option value="0">Нативный (реком.)</option>
                <option value="60">60 FPS</option>
                <option value="30">30 FPS (Эко)</option>
                <option value="24">24 FPS (Ультра)</option>
              </select>
            </div>
            <div class="ym-mod-row">
              <div class="ym-mod-label">Авто-очистка кэша (в фоне и раз в 8 мин)<span class="ym-mod-sublabel">Сдерживает рост RAM при сворачивании</span></div>
              <label class="ym-mod-switch"><input type="checkbox" id="ym-p-autotrim"><span class="ym-mod-switch-track"></span></label>
            </div>
            <div class="ym-mod-row">
              <span class="ym-mod-label">Сворачивать в трей при минимизации</span>
              <label class="ym-mod-switch"><input type="checkbox" id="ym-p-min-tray"><span class="ym-mod-switch-track"></span></label>
            </div>
            <div class="ym-mod-row">
              <span class="ym-mod-label">Закрывать в трей даже на паузе</span>
              <label class="ym-mod-switch"><input type="checkbox" id="ym-p-close-tray"><span class="ym-mod-switch-track"></span></label>
            </div>
          </div>

          <div class="ym-mod-card">
            <div class="ym-mod-card-title">Флаги запуска (нужен перезапуск)</div>
            <div class="ym-mod-row">
              <div class="ym-mod-label">Режим экономии RAM (Low-End Mode)<span class="ym-mod-sublabel">Ограничивает число процессов (до 2) и кеш тайлов</span></div>
              <label class="ym-mod-switch"><input type="checkbox" id="ym-p-lowmem"><span class="ym-mod-switch-track"></span></label>
            </div>
            <div class="ym-mod-row">
              <span class="ym-mod-label">Лимит памяти V8 Heap</span>
              <select class="ym-mod-select" style="width:145px" id="ym-p-heap">
                <option value="256">256 MB (Эко)</option>
                <option value="384">384 MB (Баланс)</option>
                <option value="512">512 MB</option>
                <option value="1024">1024 MB</option>
              </select>
            </div>
            <div class="ym-mod-row">
              <span class="ym-mod-label">Блокировать телеметрию и метрики</span>
              <label class="ym-mod-switch"><input type="checkbox" id="ym-p-telemetry"><span class="ym-mod-switch-track"></span></label>
            </div>
            <div class="ym-mod-row">
              <div class="ym-mod-label">Энергосберегающий GPU (ноутбуки)<span class="ym-mod-sublabel">На стационарных ПК без встройки выключить</span></div>
              <label class="ym-mod-switch"><input type="checkbox" id="ym-p-lowgpu"><span class="ym-mod-switch-track"></span></label>
            </div>
            <div class="ym-mod-row">
              <span class="ym-mod-label">Отключить аппаратное ускорение GPU</span>
              <label class="ym-mod-switch"><input type="checkbox" id="ym-p-nogpu"><span class="ym-mod-switch-track"></span></label>
            </div>
            <div class="ym-mod-row">
              <span class="ym-mod-label">DevTools (Ctrl+Shift+I)</span>
              <label class="ym-mod-switch"><input type="checkbox" id="ym-p-devtools"><span class="ym-mod-switch-track"></span></label>
            </div>
            <div class="ym-mod-btn-grid">
              <button class="ym-mod-btn ym-mod-btn-primary" id="ym-p-restart">Перезапустить приложение</button>
              <button class="ym-mod-btn ym-mod-btn-danger" id="ym-p-reset">Сбросить настройки</button>
            </div>
          </div>
        </div>
      </div>
    `;

    document.body.appendChild(overlay);
    document.body.appendChild(drawer);

    wireDrawerEvents();
  }

  function wireDrawerEvents() {
    document.getElementById("ym-mod-btn-close").onclick = () => toggleDrawer(false);
    document.getElementById("ym-mod-btn-reload").onclick = () => location.reload();

    // Tabs
    for (const tabBtn of document.querySelectorAll("#ym-mod-drawer .ym-mod-tab")) {
      tabBtn.onclick = () => {
        activeTab = tabBtn.getAttribute("data-tab");
        for (const t of document.querySelectorAll("#ym-mod-drawer .ym-mod-tab")) {
          t.classList.toggle("ym-mod-active", t === tabBtn);
        }
        for (const p of document.querySelectorAll("#ym-mod-drawer .ym-mod-panel")) {
          p.classList.toggle("ym-mod-active", p.getAttribute("data-panel") === activeTab);
        }
        if (activeTab === "fonts" && !fontsLoaded) loadSystemFonts();
        if (activeTab === "discord") renderDiscordPreview();
        startOrStopMetricsPoll();
      };
    }

    // Theme presets
    const presetBox = document.getElementById("ym-mod-theme-presets");
    for (const preset of THEME_PRESETS) {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "ym-mod-preset-btn";
      btn.setAttribute("data-preset", preset.id);
      btn.innerHTML = `
        <span class="ym-mod-swatch-pair">
          <span style="flex:1;background:${preset.bgColor}"></span>
          <span style="flex:1;background:${preset.accent}"></span>
        </span>
        <span>${preset.name}</span>
      `;
      btn.onclick = () => {
        api.setSettingsBatch({
          "theme/enabled": true,
          "theme/preset": preset.id,
          "theme/accent": preset.accent,
          "theme/bgColor": preset.bgColor,
          "theme/surfaceColor": preset.surfaceColor,
          "theme/playerColor": preset.playerColor,
        });
        showToast(`Применена тема: ${preset.name}`);
      };
      presetBox.appendChild(btn);
    }

    // Gradient presets
    const gradBox = document.getElementById("ym-w-grad-presets");
    for (const gp of GRADIENT_PRESETS) {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "ym-mod-preset-btn";
      btn.innerHTML = `<span class="ym-mod-swatch-pair" style="background:${gp.value}"></span><span>${gp.name}</span>`;
      btn.onclick = () => {
        api.setSettingsBatch({ "wallpaper/mode": "gradient", "wallpaper/gradient": gp.value });
      };
      gradBox.appendChild(btn);
    }

    // Helper bindings
    const bindCheck = (id, key) => {
      const el = document.getElementById(id);
      el.onchange = () => api.setSetting(key, el.checked);
    };
    const bindSelect = (id, key, parse = (v) => v) => {
      const el = document.getElementById(id);
      el.onchange = () => api.setSetting(key, parse(el.value));
    };
    const bindColor = (colorId, hexId, key) => {
      const c = document.getElementById(colorId);
      const h = document.getElementById(hexId);
      c.oninput = () => {
        h.value = c.value;
        api.setSettingsBatch({ [key]: c.value, "theme/preset": "custom" });
      };
      h.onchange = () => {
        const val = h.value.trim();
        if (/^#[0-9a-fA-F]{6}$/.test(val)) {
          c.value = val;
          api.setSettingsBatch({ [key]: val, "theme/preset": "custom" });
        }
      };
    };
    const bindRange = (id, valId, key, suffix = "", parse = Number) => {
      const el = document.getElementById(id);
      const vEl = document.getElementById(valId);
      el.oninput = () => {
        vEl.textContent = `${el.value}${suffix}`;
        api.setSetting(key, parse(el.value));
      };
    };

    bindCheck("ym-t-enabled", "theme/enabled");
    bindColor("ym-t-accent", "ym-t-accent-hex", "theme/accent");
    bindColor("ym-t-bg", "ym-t-bg-hex", "theme/bgColor");
    bindColor("ym-t-surface", "ym-t-surface-hex", "theme/surfaceColor");
    bindColor("ym-t-player", "ym-t-player-hex", "theme/playerColor");
    bindCheck("ym-t-replace-player", "theme/replacePlayerColor");
    bindRange("ym-t-surf-op", "ym-t-surf-op-v", "theme/surfaceOpacity", "%");
    bindRange("ym-t-play-op", "ym-t-play-op-v", "theme/playerOpacity", "%");
    bindRange("ym-t-banner-op", "ym-t-banner-op-v", "theme/bannerGradientOpacity", "%");
    bindRange("ym-t-head-op", "ym-t-head-op-v", "theme/headerOpacity", "%");
    bindRange("ym-t-head-blur", "ym-t-head-blur-v", "theme/headerBlur", "px");
    bindCheck("ym-t-clean-fs", "theme/cleanFullscreen");
    bindRange("ym-t-fs-dim", "ym-t-fs-dim-v", "theme/fullscreenBackdropDim", "%");

    const hcPicker = document.getElementById("ym-t-head-color");
    const hcHex = document.getElementById("ym-t-head-color-hex");
    hcPicker.oninput = () => {
      hcHex.value = hcPicker.value;
      api.setSetting("theme/headerColor", hcPicker.value);
    };
    hcHex.onchange = () => {
      const val = hcHex.value.trim();
      if (!val) {
        api.setSetting("theme/headerColor", "");
      } else if (/^#[0-9a-fA-F]{6}$/.test(val)) {
        hcPicker.value = val;
        api.setSetting("theme/headerColor", val);
      }
    };
    document.getElementById("ym-t-head-color-reset").onclick = () => {
      hcHex.value = "";
      api.setSetting("theme/headerColor", "");
    };

    bindRange("ym-t-blur", "ym-t-blur-v", "theme/glassBlur", "px");
    bindRange("ym-t-rad", "ym-t-rad-v", "theme/borderRadius", "px");
    bindRange("ym-t-scale", "ym-t-scale-v", "theme/scale", "x", parseFloat);
    bindCheck("ym-t-hide-explicit", "theme/hideExplicit");
    bindCheck("ym-t-hide-promo", "theme/hidePromo");

    const bindMenuToggle = (id, slug) => {
      const el = document.getElementById(id);
      el.onchange = () => {
        const cur = Array.isArray(settings["theme/hideMenuItems"]) ? [...settings["theme/hideMenuItems"]] : [];
        const next = el.checked ? Array.from(new Set([...cur, slug])) : cur.filter((x) => x !== slug);
        api.setSetting("theme/hideMenuItems", next);
      };
    };
    bindMenuToggle("ym-t-hide-concerts", "concerts");
    bindMenuToggle("ym-t-hide-nonmusic", "non-music");
    bindMenuToggle("ym-t-hide-kids", "kids");

    document.getElementById("ym-t-apply-css").onclick = () => {
      api.setSetting("theme/customCss", document.getElementById("ym-t-custom-css").value);
      showToast("Пользовательский CSS применён");
    };

    document.getElementById("ym-t-export").onclick = async () => {
      const exportData = JSON.stringify(settings, null, 2);
      await navigator.clipboard.writeText(exportData);
      showToast("Настройки скопированы в буфер обмена");
    };

    document.getElementById("ym-t-import").onclick = async () => {
      try {
        const raw = await navigator.clipboard.readText();
        const parsed = JSON.parse(raw);
        if (!parsed || typeof parsed !== "object") throw new Error();
        api.setSettingsBatch(parsed);
        showToast("Настройки импортированы!");
      } catch {
        showToast("Ошибка: в буфере невалидный JSON");
      }
    };

    // Wallpapers
    bindSelect("ym-w-mode", "wallpaper/mode");
    bindSelect("ym-w-fit", "wallpaper/fit");
    bindRange("ym-w-blur", "ym-w-blur-v", "wallpaper/blur", "px");
    bindRange("ym-w-dim", "ym-w-dim-v", "wallpaper/dim", "%");
    bindRange("ym-w-opacity", "ym-w-opacity-v", "wallpaper/opacity", "%");
    bindRange("ym-w-sat", "ym-w-sat-v", "wallpaper/saturate", "%");
    bindRange("ym-w-surf-op", "ym-w-surf-op-v", "theme/surfaceOpacity", "%");
    bindRange("ym-w-banner-op", "ym-w-banner-op-v", "theme/bannerGradientOpacity", "%");
    bindRange("ym-w-head-op", "ym-w-head-op-v", "theme/headerOpacity", "%");
    bindCheck("ym-w-clean-fs", "theme/cleanFullscreen");
    bindRange("ym-w-fs-dim", "ym-w-fs-dim-v", "theme/fullscreenBackdropDim", "%");

    document.getElementById("ym-w-pick-file").onclick = async () => {
      const res = await api.pickWallpaperFile();
      if (res?.ok) showToast("Обои установлены!");
    };
    document.getElementById("ym-w-clear-file").onclick = async () => {
      await api.clearWallpaperAsset();
      showToast("Обои отключены");
    };
    document.getElementById("ym-w-apply-url").onclick = () => {
      const u = document.getElementById("ym-w-url").value.trim();
      if (!u) return;
      api.setSettingsBatch({ "wallpaper/mode": "url", "wallpaper/url": u });
      showToast("URL обоев сохранён");
    };
    document.getElementById("ym-w-grad-input").onchange = () => {
      api.setSettingsBatch({
        "wallpaper/mode": "gradient",
        "wallpaper/gradient": document.getElementById("ym-w-grad-input").value.trim(),
      });
    };

    // Fonts
    bindCheck("ym-f-enabled", "font/enabled");
    document.getElementById("ym-f-pick-file").onclick = async () => {
      const res = await api.pickFontFile();
      if (res?.ok) {
        showToast(`Шрифт «${res.displayName}» подключён!`);
        renderFontList();
      }
    };
    document.getElementById("ym-mod-font-search").oninput = () => renderFontList();
    bindSelect("ym-mod-heading-font", "font/headingFamily");
    bindRange("ym-f-size", "ym-f-size-v", "font/sizeScale", "%");
    bindRange("ym-f-ls", "ym-f-ls-v", "font/letterSpacing", "px", parseFloat);
    bindSelect("ym-f-weight", "font/weight");

    // Discord
    bindCheck("ym-d-enabled", "discord/enabled");
    bindSelect("ym-d-activity-type", "discord/activityType");
    bindSelect("ym-d-display", "discord/displayType");
    bindCheck("ym-d-timestamps", "discord/showTimestamps");
    bindCheck("ym-d-paused", "discord/showPaused");
    bindCheck("ym-d-cover", "discord/showCover");
    bindCheck("ym-d-album", "discord/showAlbum");
    bindCheck("ym-d-button", "discord/showButton");
    bindCheck("ym-d-mod-button", "discord/showModButton");
    document.getElementById("ym-d-client-id-apply").onclick = () => {
      const val = document.getElementById("ym-d-client-id").value.trim();
      if (val && !/^\d{17,22}$/.test(val)) {
        showToast("Client ID должен состоять из 17–22 цифр");
        return;
      }
      api.setSetting("discord/clientId", val);
      showToast(val ? "Свой Discord Client ID применён" : "Возвращён стандартный Client ID");
    };
    document.getElementById("ym-d-reconnect").onclick = async () => {
      const st = await api.reconnectDiscord();
      discordStatus = st;
      updateDiscordStatusBadge();
      showToast(st.status === "connected" ? `Подключено к ${st.username}` : "Попытка переподключения отправлена");
    };

    // Optimization
    document.getElementById("ym-p-free-mem").onclick = async () => {
      api.trimWebFrameCache();
      const res = await api.freeMemory();
      await refreshMetrics();
      showToast(`Очищено! Сейчас: ${res.after.totalRamMB} MB (освобождено ~${res.freedMB} MB)`);
    };
    bindCheck("ym-p-eco-bg", "perf/ecoBackground");
    bindCheck("ym-p-disable-vibe", "perf/disableVibe");
    bindCheck("ym-p-lite-vibe", "perf/liteVibe");
    bindCheck("ym-p-lite-ui", "perf/liteUi");
    bindSelect("ym-p-fps", "perf/fpsLimit", Number);
    bindCheck("ym-p-autotrim", "perf/autoTrimMemory");
    bindCheck("ym-p-min-tray", "perf/minimizeToTray");
    bindCheck("ym-p-close-tray", "perf/closeToTrayAlways");
    bindCheck("ym-p-lowmem", "perf/lowMemoryMode");
    bindSelect("ym-p-heap", "perf/v8HeapMB", Number);
    bindCheck("ym-p-telemetry", "perf/blockTelemetry");
    bindCheck("ym-p-lowgpu", "perf/lowPowerGpu");
    bindCheck("ym-p-nogpu", "perf/disableHardwareAcceleration");
    bindCheck("ym-p-devtools", "devtools/enabled");

    document.getElementById("ym-p-restart").onclick = () => api.restartApp();
    document.getElementById("ym-p-reset").onclick = async () => {
      settings = await api.resetSettings();
      syncAllInputsFromSettings();
      applyTheme();
      applyWallpaper();
      applyFonts();
      showToast("Настройки сброшены по умолчанию");
    };
  }

  function syncAllInputsFromSettings() {
    if (!document.getElementById("ym-mod-drawer")) return;
    const setCheck = (id, val) => { const el = document.getElementById(id); if (el) el.checked = Boolean(val); };
    const setVal = (id, val) => { const el = document.getElementById(id); if (el) el.value = val ?? ""; };
    const setRange = (id, valId, val, suffix = "") => {
      const el = document.getElementById(id);
      const vEl = document.getElementById(valId);
      if (el) el.value = val;
      if (vEl) vEl.textContent = `${val}${suffix}`;
    };

    // Theme
    setCheck("ym-t-enabled", settings["theme/enabled"] !== false);
    setVal("ym-t-accent", settings["theme/accent"]);
    setVal("ym-t-accent-hex", settings["theme/accent"]);
    setVal("ym-t-bg", settings["theme/bgColor"]);
    setVal("ym-t-bg-hex", settings["theme/bgColor"]);
    setVal("ym-t-surface", settings["theme/surfaceColor"]);
    setVal("ym-t-surface-hex", settings["theme/surfaceColor"]);
    setVal("ym-t-player", settings["theme/playerColor"]);
    setVal("ym-t-player-hex", settings["theme/playerColor"]);
    setCheck("ym-t-replace-player", settings["theme/replacePlayerColor"] !== false);
    setRange("ym-t-surf-op", "ym-t-surf-op-v", settings["theme/surfaceOpacity"] ?? 82, "%");
    setRange("ym-t-play-op", "ym-t-play-op-v", settings["theme/playerOpacity"] ?? 88, "%");
    setRange("ym-t-banner-op", "ym-t-banner-op-v", settings["theme/bannerGradientOpacity"] ?? 35, "%");
    setRange("ym-t-head-op", "ym-t-head-op-v", settings["theme/headerOpacity"] ?? 45, "%");
    setRange("ym-t-head-blur", "ym-t-head-blur-v", settings["theme/headerBlur"] ?? 8, "px");
    setVal("ym-t-head-color", /^#[0-9a-fA-F]{6}$/.test(settings["theme/headerColor"] || "") ? settings["theme/headerColor"] : (settings["theme/surfaceColor"] || "#111827"));
    setVal("ym-t-head-color-hex", settings["theme/headerColor"] || "");
    setCheck("ym-t-clean-fs", settings["theme/cleanFullscreen"] !== false);
    setRange("ym-t-fs-dim", "ym-t-fs-dim-v", settings["theme/fullscreenBackdropDim"] ?? 0, "%");
    setRange("ym-t-blur", "ym-t-blur-v", settings["theme/glassBlur"] ?? 14, "px");
    setRange("ym-t-rad", "ym-t-rad-v", settings["theme/borderRadius"] ?? 16, "px");
    setRange("ym-t-scale", "ym-t-scale-v", settings["theme/scale"] ?? 1, "x");
    setCheck("ym-t-hide-explicit", settings["theme/hideExplicit"]);
    setCheck("ym-t-hide-promo", settings["theme/hidePromo"]);
    const hidden = Array.isArray(settings["theme/hideMenuItems"]) ? settings["theme/hideMenuItems"] : [];
    setCheck("ym-t-hide-concerts", hidden.includes("concerts"));
    setCheck("ym-t-hide-nonmusic", hidden.includes("non-music"));
    setCheck("ym-t-hide-kids", hidden.includes("kids"));
    setVal("ym-t-custom-css", settings["theme/customCss"] || "");

    for (const btn of document.querySelectorAll("#ym-mod-theme-presets .ym-mod-preset-btn")) {
      btn.classList.toggle("ym-mod-selected", btn.getAttribute("data-preset") === settings["theme/preset"]);
    }

    // Wallpaper
    const wMode = settings["wallpaper/mode"] || "none";
    setVal("ym-w-mode", wMode);
    setVal("ym-w-fit", settings["wallpaper/fit"] || "cover");
    setVal("ym-w-url", settings["wallpaper/url"] || "");
    setVal("ym-w-grad-input", settings["wallpaper/gradient"] || "");
    setRange("ym-w-blur", "ym-w-blur-v", settings["wallpaper/blur"] ?? 12, "px");
    setRange("ym-w-dim", "ym-w-dim-v", settings["wallpaper/dim"] ?? 45, "%");
    setRange("ym-w-opacity", "ym-w-opacity-v", settings["wallpaper/opacity"] ?? 90, "%");
    setRange("ym-w-sat", "ym-w-sat-v", settings["wallpaper/saturate"] ?? 115, "%");
    setRange("ym-w-surf-op", "ym-w-surf-op-v", settings["theme/surfaceOpacity"] ?? 82, "%");
    setRange("ym-w-banner-op", "ym-w-banner-op-v", settings["theme/bannerGradientOpacity"] ?? 35, "%");
    setRange("ym-w-head-op", "ym-w-head-op-v", settings["theme/headerOpacity"] ?? 45, "%");
    setCheck("ym-w-clean-fs", settings["theme/cleanFullscreen"] !== false);
    setRange("ym-w-fs-dim", "ym-w-fs-dim-v", settings["theme/fullscreenBackdropDim"] ?? 0, "%");

    document.getElementById("ym-w-file-box").style.display = wMode === "file" || wMode === "none" ? "flex" : "none";
    document.getElementById("ym-w-url-box").style.display = wMode === "url" ? "flex" : "none";
    document.getElementById("ym-w-grad-box").style.display = wMode === "gradient" ? "flex" : "none";
    document.getElementById("ym-w-file-name").textContent = settings["wallpaper/assetName"]
      ? `Файл: ${settings["wallpaper/assetName"]}`
      : "Поддерживаются PNG, JPG, WEBP, GIF, MP4, WebM.";

    // Fonts
    setCheck("ym-f-enabled", settings["font/enabled"]);
    setRange("ym-f-size", "ym-f-size-v", settings["font/sizeScale"] ?? 100, "%");
    setRange("ym-f-ls", "ym-f-ls-v", settings["font/letterSpacing"] ?? 0, "px");
    setVal("ym-f-weight", settings["font/weight"] || "normal");
    if (fontsLoaded) renderFontList();

    // Discord
    setCheck("ym-d-enabled", settings["discord/enabled"] !== false);
    setVal("ym-d-activity-type", settings["discord/activityType"] || "listening");
    setVal("ym-d-display", settings["discord/displayType"] || "details");
    setCheck("ym-d-timestamps", settings["discord/showTimestamps"] !== false);
    setCheck("ym-d-paused", settings["discord/showPaused"] !== false);
    setCheck("ym-d-cover", settings["discord/showCover"] !== false);
    setCheck("ym-d-album", settings["discord/showAlbum"] !== false);
    setCheck("ym-d-button", settings["discord/showButton"] !== false);
    setCheck("ym-d-mod-button", settings["discord/showModButton"] !== false);
    setVal("ym-d-client-id", settings["discord/clientId"] || "");
    updateDiscordStatusBadge();

    // Perf
    setCheck("ym-p-eco-bg", settings["perf/ecoBackground"] !== false);
    setCheck("ym-p-disable-vibe", settings["perf/disableVibe"]);
    setCheck("ym-p-lite-vibe", settings["perf/liteVibe"]);
    setCheck("ym-p-lite-ui", settings["perf/liteUi"]);
    setVal("ym-p-fps", String(settings["perf/fpsLimit"] ?? 0));
    setCheck("ym-p-autotrim", settings["perf/autoTrimMemory"] !== false);
    setCheck("ym-p-min-tray", settings["perf/minimizeToTray"]);
    setCheck("ym-p-close-tray", settings["perf/closeToTrayAlways"]);
    setCheck("ym-p-lowmem", settings["perf/lowMemoryMode"] !== false);
    setVal("ym-p-heap", String(settings["perf/v8HeapMB"] ?? 256));
    setCheck("ym-p-telemetry", settings["perf/blockTelemetry"] !== false);
    setCheck("ym-p-lowgpu", settings["perf/lowPowerGpu"]);
    setCheck("ym-p-nogpu", settings["perf/disableHardwareAcceleration"]);
    setCheck("ym-p-devtools", settings["devtools/enabled"]);
  }

  function mountSidebarTrigger() {
    const profileAnchor = document.querySelector('div[class*="NavbarDesktopUserWidget_userProfileContainer"]');
    let floating = document.getElementById("ym-mod-floating-trigger");

    if (!floating && document.body) {
      floating = document.createElement("button");
      floating.id = "ym-mod-floating-trigger";
      floating.type = "button";
      floating.title = "Настройки мода (Ctrl+M)";
      floating.innerHTML = `<svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="2"><path d="M12 3l1.9 3.9 4.3.6-3.1 3 .7 4.3L12 12.8l-3.8 2 .7-4.3-3.1-3 4.3-.6L12 3z"/><circle cx="12" cy="18.5" r="2.5"/></svg>`;
      document.body.appendChild(floating);
    }

    if (profileAnchor && profileAnchor.parentNode) {
      if (!document.getElementById("ym-mod-trigger-wrap")) {
        const wrap = document.createElement("div");
        wrap.id = "ym-mod-trigger-wrap";
        const btn = document.createElement("button");
        btn.id = "ym-mod-trigger-btn";
        btn.type = "button";
        btn.title = "Открыть меню мода (Ctrl+M)";
        btn.innerHTML = `
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
            <circle cx="12" cy="12" r="3"></circle>
            <path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 1 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 1 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 1 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9c.26.6.77 1 1.51 1H21a2 2 0 1 1 0 4h-.09c-.74 0-1.25.4-1.51 1z"></path>
          </svg>
          <span class="ym-mod-trigger-label">Тюнинг мода</span>
        `;
        wrap.appendChild(btn);
        profileAnchor.parentNode.insertBefore(wrap, profileAnchor);
      }
      const btnRect = document.getElementById("ym-mod-trigger-btn")?.getBoundingClientRect();
      if (floating) floating.classList.toggle("ym-mod-show", !btnRect || btnRect.height === 0);
    } else if (floating) {
      floating.classList.add("ym-mod-show");
    }
  }

  // --- 7. Bootstrap & Subscriptions ---
  async function bootstrap() {
    settings = await api.getAllSettings();
    discordStatus = await api.getDiscordStatus().catch(() => discordStatus);

    applyTheme();
    applyFonts();

    const onReady = () => {
      ensureWallpaperLayer();
      applyWallpaper();
      buildDrawerDOM();
      syncAllInputsFromSettings();
      mountSidebarTrigger();
      attachPlayerObserver();

      // Single lightweight heartbeat (1.2s): restores DOM nodes if needed and checks 3 shallow selectors (no Fiber walk unless state changes)
      if (playerSyncTimer) clearInterval(playerSyncTimer);
      playerSyncTimer = setInterval(() => {
        if (!document.getElementById("ym-mod-wallpaper-layer")) {
          ensureWallpaperLayer();
          applyWallpaper();
        }
        if (!document.getElementById("ym-mod-drawer") || !document.getElementById("ym-mod-overlay")) {
          buildDrawerDOM();
          syncAllInputsFromSettings();
        }
        if (!document.getElementById("ym-mod-trigger-wrap")) {
          mountSidebarTrigger();
        }
        if (!observedPlayerNode || !document.contains(observedPlayerNode)) {
          attachPlayerObserver();
        } else {
          const quickKey = getPlayerDomQuickKey(observedPlayerNode);
          const needSeekRefresh = currentTrackState?.isPlaying && Date.now() - lastFullSyncAt >= 12000;
          const needDrawerTick = drawerOpen && activeTab === "discord" && currentTrackState?.isPlaying;
          if (quickKey !== lastDomQuickKey || needSeekRefresh || needDrawerTick) {
            syncPlayerAndRpc(false);
          }
        }
      }, 1200);
    };

    const mountAfterHydration = () => {
      let mounted = false;
      const tryMount = () => {
        if (mounted) return;
        const appReady = document.querySelector('div[class*="DefaultLayout_root_"], aside[data-test-id="NAVBAR"], main, section[data-test-id="PLAYERBAR_DESKTOP"]');
        if (!appReady && document.readyState !== "complete") return;
        mounted = true;
        clearInterval(waitTimer);
        onReady();
      };
      const waitTimer = setInterval(tryMount, 150);
      if (document.readyState === "complete") {
        setTimeout(tryMount, 50);
      } else {
        window.addEventListener("load", () => setTimeout(tryMount, 100), { once: true });
      }
      setTimeout(() => {
        if (!mounted) {
          mounted = true;
          clearInterval(waitTimer);
          onReady();
        }
      }, 2500);
    };

    if (document.readyState === "loading") {
      document.addEventListener("DOMContentLoaded", mountAfterHydration, { once: true });
    } else {
      mountAfterHydration();
    }

    window.addEventListener("keydown", (ev) => {
      if ((ev.ctrlKey || ev.metaKey) && !ev.shiftKey && !ev.altKey && ev.code === "KeyM") {
        ev.preventDefault();
        toggleDrawer();
      } else if (ev.key === "Escape" && drawerOpen) {
        toggleDrawer(false);
      }
    });

    // Capture-phase fallback so sidebar/floating triggers never get swallowed by parent handlers
    document.addEventListener(
      "click",
      (ev) => {
        const target = ev.target;
        if (target && typeof target.closest === "function") {
          const trigger = target.closest("#ym-mod-trigger-btn, #ym-mod-floating-trigger");
          if (trigger) {
            ev.preventDefault();
            ev.stopPropagation();
            toggleDrawer();
          }
        }
      },
      true,
    );

    api.onSettingsUpdated((patch) => {
      if (!patch || typeof patch !== "object") return;
      Object.assign(settings, patch);
      const keys = Object.keys(patch);
      if (keys.some((k) => k.startsWith("theme/") || k.startsWith("perf/") || k.startsWith("wallpaper/mode"))) {
        applyTheme();
      }
      if (keys.some((k) => k.startsWith("wallpaper/"))) {
        applyWallpaper();
      }
      if (keys.some((k) => k.startsWith("font/"))) {
        applyFonts();
      }
      if (keys.some((k) => k.startsWith("discord/"))) {
        renderDiscordPreview();
      }
      syncAllInputsFromSettings();
    });

    api.onDiscordStatus((st) => {
      if (!st) return;
      discordStatus = st;
      updateDiscordStatusBadge();
    });

    api.onEcoState((st) => {
      isEcoPaused = Boolean(st?.hidden);
      const ecoActive = isEcoPaused && settings["perf/ecoBackground"] !== false;
      document.documentElement.classList.toggle("ym-eco-paused", ecoActive);
      const vid = document.getElementById("ym-mod-wallpaper-video");
      if (vid && vid.src) {
        if (ecoActive) vid.pause();
        else vid.play().catch(() => {});
      }
      syncVibeColors();
    });

    api.onTrimCache(() => {
      api.trimWebFrameCache();
    });
  }

  bootstrap().catch((err) => console.error("[YM-MOD] Bootstrap error:", err));
})();
