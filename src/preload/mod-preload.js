(function initCustomModPreload() {
  "use strict";
  const modElectron = require("electron");

  function subscribe(channel, cb) {
    if (typeof cb !== "function") return () => {};
    const listener = (_ev, data) => cb(data);
    modElectron.ipcRenderer.on(channel, listener);
    return () => modElectron.ipcRenderer.removeListener(channel, listener);
  }

  modElectron.contextBridge.exposeInMainWorld("ymCustomMod", {
    getAllSettings: () => modElectron.ipcRenderer.invoke("ymCustomMod:getAllSettings"),
    setSetting: (key, value) => modElectron.ipcRenderer.send("ymCustomMod:setSetting", key, value),
    setSettingsBatch: (patch) => modElectron.ipcRenderer.send("ymCustomMod:setSettingsBatch", patch),
    resetSettings: (sectionPrefix) => modElectron.ipcRenderer.invoke("ymCustomMod:resetSettings", sectionPrefix),
    onSettingsUpdated: (cb) => subscribe("ymCustomMod:settingsUpdated", cb),

    pickWallpaperFile: () => modElectron.ipcRenderer.invoke("ymCustomMod:pickWallpaperFile"),
    clearWallpaperAsset: () => modElectron.ipcRenderer.invoke("ymCustomMod:clearWallpaperAsset"),
    pickFontFile: () => modElectron.ipcRenderer.invoke("ymCustomMod:pickFontFile"),
    getSystemFonts: () => modElectron.ipcRenderer.invoke("ymCustomMod:getSystemFonts"),

    sendPlayerState: (state) => modElectron.ipcRenderer.send("ymCustomMod:playerState", state),
    getDiscordStatus: () => modElectron.ipcRenderer.invoke("ymCustomMod:getDiscordStatus"),
    reconnectDiscord: () => modElectron.ipcRenderer.invoke("ymCustomMod:reconnectDiscord"),
    onDiscordStatus: (cb) => subscribe("ymCustomMod:discordStatus", cb),

    getMetrics: () => modElectron.ipcRenderer.invoke("ymCustomMod:getMetrics"),
    freeMemory: () => modElectron.ipcRenderer.invoke("ymCustomMod:freeMemory"),
    onEcoState: (cb) => subscribe("ymCustomMod:ecoState", cb),
    onTrimCache: (cb) => subscribe("ymCustomMod:trimCache", cb),
    trimWebFrameCache: () => {
      try {
        modElectron.webFrame.clearCache();
        return true;
      } catch {
        return false;
      }
    },

    restartApp: () => modElectron.ipcRenderer.send("ymCustomMod:restartApp"),
    toggleDevTools: () => modElectron.ipcRenderer.send("ymCustomMod:toggleDevTools"),
  });
})();
