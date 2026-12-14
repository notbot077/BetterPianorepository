// BetterPiano — Tauri bridge.
//
// script.js was written against Electron: it calls require('electron').ipcRenderer
// .invoke(channel, arg) for native render saving and the custom file explorer.
// Instead of rewriting script.js, this file (loaded BEFORE it) fakes that tiny
// API on top of Tauri's invoke(). In a normal browser window.__TAURI__ doesn't
// exist, so this file does nothing and the site behaves exactly as before.
(function () {
  const T = window.__TAURI__;
  if (!T || !T.core || typeof T.core.invoke !== "function") return;

  window.__IS_TAURI__ = true;
  const invoke = T.core.invoke;

  const routes = {
    "render-save-start": (a) =>
      invoke("render_save_start", { suggestedName: a.suggestedName, ext: a.ext }),
    // chunk is an ArrayBuffer -> sent as a raw binary body, no JSON overhead
    "render-save-chunk": (a) =>
      invoke("render_save_chunk", a.chunk, {
        headers: { "x-stream-id": String(a.streamId) },
      }),
    "render-save-finish": (id) => invoke("render_save_finish", { streamId: id }),
    "render-save-abort": (id) => invoke("render_save_abort", { streamId: id }),
    "fs-list-dir": (p) => invoke("fs_list_dir", { dirPath: p == null ? null : p }),
    "fs-list-drives": () => invoke("fs_list_drives"),
    "fs-home-dir": () => invoke("fs_home_dir"),
  };

  const ipcRenderer = {
    invoke(channel, arg) {
      const route = routes[channel];
      if (!route) return Promise.reject(new Error("Unknown IPC channel: " + channel));
      // Tauri rejects with plain strings; callers expect err.message.
      return route(arg).catch((e) => {
        throw new Error(typeof e === "string" ? e : (e && e.message) || String(e));
      });
    },
  };

  window.require = function (name) {
    if (name === "electron") return { ipcRenderer };
    throw new Error("require('" + name + "') is not available in the Tauri build");
  };

  // target="_blank" links (Discord, SoundFont credits, ...) -> system browser.
  document.addEventListener(
    "click",
    (e) => {
      const a = e.target && e.target.closest && e.target.closest("a[href]");
      if (!a) return;
      const href = a.href || "";
      if (/^https?:/i.test(href) && (a.target === "_blank" || a.origin !== location.origin)) {
        e.preventDefault();
        invoke("plugin:opener|open_url", { url: href }).catch(() => {});
      }
    },
    true
  );

  // The desktop app doesn't need "Download the desktop app" entries.
  const style = document.createElement("style");
  style.textContent =
    '#downloadAppBtn, a[href$="download.html"], .menu-card[href$="download.html"] { display: none !important; }';
  (document.head || document.documentElement).appendChild(style);
})();
