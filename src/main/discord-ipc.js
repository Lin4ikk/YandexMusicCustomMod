"use strict";

const net = require("net");
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const { EventEmitter } = require("events");

const IPC_OP = {
  HANDSHAKE: 0,
  FRAME: 1,
  CLOSE: 2,
  PING: 3,
  PONG: 4,
};

function getTempDir() {
  const candidate =
    process.env.XDG_RUNTIME_DIR ||
    process.env.TMPDIR ||
    process.env.TMP ||
    process.env.TEMP ||
    "/tmp";
  try {
    return fs.realpathSync(candidate);
  } catch {
    return candidate;
  }
}

function getCandidateSocketPaths() {
  const paths = [];
  if (process.platform === "win32") {
    for (let i = 0; i < 10; i++) {
      paths.push(`\\\\?\\pipe\\discord-ipc-${i}`);
    }
    return paths;
  }

  const base = getTempDir();
  for (let i = 0; i < 10; i++) {
    paths.push(path.join(base, `discord-ipc-${i}`));
    if (process.platform === "linux") {
      paths.push(path.join(base, "snap.discord", `discord-ipc-${i}`));
      paths.push(path.join(base, "app", "com.discordapp.Discord", `discord-ipc-${i}`));
    }
  }
  return paths;
}

function tryConnectSocket(socketPath, timeoutMs = 1200) {
  return new Promise((resolve, reject) => {
    if (process.platform !== "win32" && !fs.existsSync(socketPath)) {
      return reject(new Error("Socket path does not exist"));
    }

    const socket = net.createConnection(socketPath);
    let settled = false;

    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      socket.destroy();
      reject(new Error("IPC connect timeout"));
    }, timeoutMs);

    const onError = (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.removeAllListeners();
      socket.destroy();
      reject(err || new Error("IPC connect failed"));
    };

    socket.once("error", onError);
    socket.once("connect", () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.removeListener("error", onError);
      resolve(socket);
    });
  });
}

function encodeFrame(op, payload) {
  const body =
    payload === undefined || payload === null
      ? Buffer.alloc(0)
      : Buffer.isBuffer(payload)
        ? payload
        : Buffer.from(JSON.stringify(payload), "utf8");
  const header = Buffer.allocUnsafe(8);
  header.writeInt32LE(op, 0);
  header.writeInt32LE(body.length, 4);
  return Buffer.concat([header, body]);
}

function formatActivity(activity) {
  const formatted = {
    type: activity.type ?? 2,
  };
  if (activity.instance !== undefined) {
    formatted.instance = Boolean(activity.instance);
  }

  if (activity.name) formatted.name = activity.name;
  if (activity.details) formatted.details = activity.details;
  if (activity.state) formatted.state = activity.state;
  if (activity.detailsUrl) formatted.details_url = activity.detailsUrl;
  if (activity.stateUrl) formatted.state_url = activity.stateUrl;
  if (activity.statusDisplayType !== undefined) {
    formatted.status_display_type = activity.statusDisplayType;
  }

  if (activity.startTimestamp || activity.endTimestamp) {
    formatted.timestamps = {};
    if (activity.startTimestamp instanceof Date) {
      formatted.timestamps.start = activity.startTimestamp.getTime();
    } else if (typeof activity.startTimestamp === "number") {
      formatted.timestamps.start = activity.startTimestamp;
    }
    if (activity.endTimestamp instanceof Date) {
      formatted.timestamps.end = activity.endTimestamp.getTime();
    } else if (typeof activity.endTimestamp === "number") {
      formatted.timestamps.end = activity.endTimestamp;
    }
  }

  if (
    activity.largeImageKey ||
    activity.smallImageKey ||
    activity.largeImageText ||
    activity.smallImageText
  ) {
    formatted.assets = {};
    if (activity.largeImageKey) formatted.assets.large_image = activity.largeImageKey;
    if (activity.smallImageKey) formatted.assets.small_image = activity.smallImageKey;
    if (activity.largeImageText) formatted.assets.large_text = activity.largeImageText;
    if (activity.smallImageText) formatted.assets.small_text = activity.smallImageText;
  }

  if (Array.isArray(activity.buttons) && activity.buttons.length) {
    formatted.buttons = activity.buttons;
  }

  return formatted;
}

class DiscordIpcClient extends EventEmitter {
  constructor(options = {}) {
    super();
    this.clientId = String(options.clientId || "");
    this.socket = null;
    this.user = null;
    this.rxBuffer = Buffer.alloc(0);
    this.pending = new Map();
    this.destroyed = false;
  }

  _rejectAllPending(reason) {
    const err = reason instanceof Error ? reason : new Error(String(reason || "IPC closed"));
    for (const [nonce, entry] of this.pending.entries()) {
      clearTimeout(entry.timer);
      entry.reject(err);
      this.pending.delete(nonce);
    }
  }

  _sendFrame(op, payload) {
    if (!this.socket || this.socket.destroyed || !this.socket.writable) {
      throw new Error("Discord IPC socket is not writable");
    }
    this.socket.write(encodeFrame(op, payload));
  }

  request(cmd, args) {
    if (!this.socket || this.socket.destroyed) {
      return Promise.reject(new Error("Discord IPC not connected"));
    }
    const nonce = crypto.randomUUID();
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(nonce);
        reject(new Error(`Discord IPC timeout for ${cmd}`));
      }, 5000);
      timer.unref?.();

      this.pending.set(nonce, { resolve, reject, timer });
      try {
        this._sendFrame(IPC_OP.FRAME, { cmd, args, nonce });
      } catch (err) {
        clearTimeout(timer);
        this.pending.delete(nonce);
        reject(err);
      }
    });
  }

  async setActivity(activity) {
    if (!activity) return this.clearActivity();
    return this.request("SET_ACTIVITY", {
      pid: process.pid || 0,
      activity: formatActivity(activity),
    });
  }

  async clearActivity() {
    return this.request("SET_ACTIVITY", {
      pid: process.pid || 0,
    });
  }

  async login() {
    if (this.destroyed) {
      throw new Error("Client already destroyed");
    }

    const candidates = getCandidateSocketPaths();
    let socket = null;
    for (const sockPath of candidates) {
      try {
        socket = await tryConnectSocket(sockPath);
        if (socket) break;
      } catch {
        // Probe next IPC slot
      }
    }

    if (!socket) {
      throw new Error("Discord не запущен или IPC сокет недоступен");
    }

    this.socket = socket;
    this.rxBuffer = Buffer.alloc(0);

    return new Promise((resolve, reject) => {
      let handshakeDone = false;

      const handshakeTimer = setTimeout(() => {
        if (handshakeDone) return;
        handshakeDone = true;
        this.destroy().catch(() => {});
        reject(new Error("Discord IPC handshake timeout"));
      }, 5000);
      handshakeTimer.unref?.();

      const failHandshake = (err) => {
        if (!handshakeDone) {
          handshakeDone = true;
          clearTimeout(handshakeTimer);
          reject(err instanceof Error ? err : new Error(String(err || "Handshake failed")));
        }
      };

      const handleMessage = (op, payloadBuf) => {
        if (op === IPC_OP.PING) {
          try {
            this._sendFrame(IPC_OP.PONG, payloadBuf);
          } catch {}
          return;
        }

        if (op === IPC_OP.CLOSE) {
          let closeReason = "Closed by Discord";
          try {
            const parsed = JSON.parse(payloadBuf.toString("utf8"));
            if (parsed?.message) closeReason = String(parsed.message);
          } catch {}
          failHandshake(new Error(closeReason));
          this._rejectAllPending(closeReason);
          this.emit("close", closeReason);
          return;
        }

        if (op !== IPC_OP.FRAME) return;

        let msg;
        try {
          msg = JSON.parse(payloadBuf.toString("utf8"));
        } catch {
          return;
        }

        if (msg.cmd === "DISPATCH" && msg.evt === "READY") {
          const userData = msg.data?.user || {};
          this.user = {
            ...userData,
            setActivity: (activity) => this.setActivity(activity),
            clearActivity: () => this.clearActivity(),
          };
          if (!handshakeDone) {
            handshakeDone = true;
            clearTimeout(handshakeTimer);
            this.emit("ready");
            resolve(this.user);
          }
          return;
        }

        if (msg.nonce && this.pending.has(msg.nonce)) {
          const entry = this.pending.get(msg.nonce);
          this.pending.delete(msg.nonce);
          clearTimeout(entry.timer);
          if (msg.evt === "ERROR") {
            entry.reject(new Error(msg.data?.message || "Discord RPC error"));
          } else {
            entry.resolve(msg);
          }
          return;
        }

        if (msg.evt === "ERROR" && !handshakeDone) {
          failHandshake(new Error(msg.data?.message || "Discord handshake rejected"));
        }
      };

      socket.on("data", (chunk) => {
        this.rxBuffer = Buffer.concat([this.rxBuffer, chunk]);
        while (this.rxBuffer.length >= 8) {
          const op = this.rxBuffer.readInt32LE(0);
          const len = this.rxBuffer.readInt32LE(4);
          if (len < 0 || len > 10 * 1024 * 1024) {
            this.destroy().catch(() => {});
            failHandshake(new Error("Malformed Discord IPC packet length"));
            return;
          }
          if (this.rxBuffer.length < 8 + len) break;
          const payloadBuf = this.rxBuffer.subarray(8, 8 + len);
          this.rxBuffer = this.rxBuffer.subarray(8 + len);
          handleMessage(op, payloadBuf);
        }
      });

      socket.on("error", (err) => {
        failHandshake(err);
        this._rejectAllPending(err);
        this.emit("error", err);
      });

      socket.on("close", () => {
        const wasDone = handshakeDone;
        this.socket = null;
        this.user = null;
        failHandshake(new Error("Discord IPC closed before READY"));
        this._rejectAllPending("Socket closed");
        if (wasDone && !this.destroyed) {
          this.emit("disconnected");
        }
      });

      try {
        this._sendFrame(IPC_OP.HANDSHAKE, {
          v: 1,
          client_id: this.clientId,
        });
      } catch (err) {
        failHandshake(err);
      }
    });
  }

  async destroy() {
    this.destroyed = true;
    this._rejectAllPending("Client destroyed");
    this.removeAllListeners();
    const sock = this.socket;
    this.socket = null;
    this.user = null;
    if (sock && !sock.destroyed) {
      await new Promise((resolve) => {
        sock.once("close", resolve);
        sock.destroy();
        setTimeout(resolve, 150).unref?.();
      });
    }
  }
}

module.exports = {
  DiscordIpcClient,
  Client: DiscordIpcClient,
  IPC_OP,
  encodeFrame,
  formatActivity,
};
