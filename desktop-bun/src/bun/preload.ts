// 生成注入 Electrobun 原生 WebView 的 Preload 脚本：
// 1. 令牌严格保存在闭包内（绝不挂到 window），仅对同源 /api/* 请求自动附加 X-Desktop-Token；
// 2. 暴露 window.weduboardDesktop 接口，供前端调用双屏投屏、全局抓题、本地文件夹选择等原生能力。
export function buildPreloadScript(desktopToken: string, platform: string): string {
	const tok = JSON.stringify(desktopToken);
	const plat = JSON.stringify(platform);

	return `(function () {
  if (window !== window.top) return;
  if (window.__weduboardPreloadInstalled) return;
  window.__weduboardPreloadInstalled = true;

  const TOKEN = ${tok};
  const origFetch = window.fetch.bind(window);

  function isSameOriginApi(input) {
    try {
      const raw = typeof input === "string" ? input : (input && input.url) || "";
      if (!raw) return false;
      const u = new URL(raw, window.location.origin);
      return u.origin === window.location.origin && u.pathname.startsWith("/api/");
    } catch {
      return false;
    }
  }

  window.fetch = function (input, init) {
    if (!isSameOriginApi(input)) {
      return origFetch(input, init);
    }
    const headers = new Headers(
      (init && init.headers) || (typeof Request !== "undefined" && input instanceof Request ? input.headers : undefined)
    );
    headers.set("X-Desktop-Token", TOKEN);
    return origFetch(input, Object.assign({}, init || {}, { headers: headers }));
  };

  const grabListeners = new Set();
  const projectorListeners = new Set();
  const updateListeners = new Set();
  const confirmExitListeners = new Set();
  let sseStarted = false;

  function startDesktopEventStream() {
    if (sseStarted) return;
    sseStarted = true;
    (async function loop() {
      for (;;) {
        try {
          const res = await origFetch("/api/desktop/events", {
            headers: { "X-Desktop-Token": TOKEN, Accept: "text/event-stream" },
            cache: "no-store",
          });
          if (!res.ok || !res.body) {
            await new Promise((r) => setTimeout(r, 1500));
            continue;
          }
          const reader = res.body.getReader();
          const dec = new TextDecoder();
          let buf = "";
          let evName = "";
          let dataLines = [];
          const flush = () => {
            if (!dataLines.length) {
              evName = "";
              return;
            }
            const raw = dataLines.join("\\n");
            dataLines = [];
            const name = evName;
            evName = "";
            try {
              const payload = JSON.parse(raw);
              if (name === "quick-grab-image") {
                for (const fn of grabListeners) fn(payload);
              } else if (name === "projector-changed") {
                for (const fn of projectorListeners) fn(payload);
              } else if (name === "updater-status") {
                for (const fn of updateListeners) fn(payload);
              } else if (name === "confirm-exit") {
                for (const fn of confirmExitListeners) fn(payload);
              }
            } catch {}
          };
          for (;;) {
            const part = await reader.read();
            if (part.done) break;
            buf += dec.decode(part.value, { stream: true });
            let nl;
            while ((nl = buf.indexOf("\\n")) >= 0) {
              const line = buf.slice(0, nl).replace(/\\r$/, "");
              buf = buf.slice(nl + 1);
              if (line === "") flush();
              else if (line.startsWith("event:")) evName = line.slice(6).trim();
              else if (line.startsWith("data:")) dataLines.push(line.slice(5).replace(/^ /, ""));
            }
          }
          flush();
        } catch {}
        await new Promise((r) => setTimeout(r, 1500));
      }
    })();
  }

  async function postJson(url, body) {
    const res = await origFetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Desktop-Token": TOKEN },
      body: JSON.stringify(body || {}),
    });
    return res.json();
  }

  async function getJson(url) {
    const res = await origFetch(url, {
      headers: { "X-Desktop-Token": TOKEN },
      cache: "no-store",
    });
    return res.json();
  }

  // 原生 WebView 剪贴板兜底：支持 macOS 下 Cmd+V（原生事件未触发时自动兜底）与 Ctrl+V 直接粘贴到输入框
  function editableInputOf(node) {
    if (!node || !(node instanceof HTMLElement)) return null;
    if (node.tagName === "TEXTAREA") return node.disabled || node.readOnly ? null : node;
    if (node.tagName === "INPUT") {
      const t = (node.type || "text").toLowerCase();
      if (t === "checkbox" || t === "radio" || t === "button" || t === "submit" || t === "file" || t === "range" || t === "color") return null;
      return node.disabled || node.readOnly ? null : node;
    }
    return null;
  }

  function insertTextIntoField(el, text) {
    if (!text) return;
    const isTextarea = el.tagName === "TEXTAREA";
    const isNumber = !isTextarea && (el.type || "").toLowerCase() === "number";
    let next;
    let caret = null;
    if (isNumber) {
      next = text.trim();
    } else {
      const start = typeof el.selectionStart === "number" ? el.selectionStart : el.value.length;
      const end = typeof el.selectionEnd === "number" ? el.selectionEnd : el.value.length;
      next = el.value.slice(0, start) + text + el.value.slice(end);
      caret = start + text.length;
    }
    const proto = isTextarea ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
    const desc = Object.getOwnPropertyDescriptor(proto, "value");
    if (desc && desc.set) desc.set.call(el, next);
    else el.value = next;
    if (caret !== null) {
      try {
        el.setSelectionRange(caret, caret);
      } catch {}
    }
    el.dispatchEvent(new Event("input", { bubbles: true }));
  }

  async function readDesktopClipboardText() {
    try {
      const j = await getJson("/api/desktop/clipboard-text");
      return typeof j?.text === "string" ? j.text : "";
    } catch {
      return "";
    }
  }

  window.addEventListener(
    "keydown",
    function (e) {
      if (e.altKey || !e.key) return;
      const key = e.key.toLowerCase();
      if (key !== "v") return;
      const isMac = ${plat} === "darwin";
      const isCtrlOnly = e.ctrlKey && !e.metaKey;
      const isMetaOnly = e.metaKey && !e.ctrlKey;
      if (!isCtrlOnly && !(isMac && isMetaOnly)) return;

      const active = editableInputOf(e.target) || editableInputOf(document.activeElement);
      if (!active) return;

      // macOS 下原生不识别 Ctrl+V 粘贴：直接读取系统剪贴板写入当前输入框
      if (isMac && isCtrlOnly) {
        e.preventDefault();
        void readDesktopClipboardText().then(function (txt) {
          if (txt && document.activeElement === active) insertTextIntoField(active, txt);
        });
        return;
      }

      // Cmd+V / 非 macOS Ctrl+V：若原生 paste 事件正常触发则不干预；若 60ms 内未触发且值未变则自动兜底
      const beforeVal = active.value;
      let pasted = false;
      const onNativePaste = function () {
        pasted = true;
      };
      window.addEventListener("paste", onNativePaste, { capture: true, once: true });
      setTimeout(function () {
        window.removeEventListener("paste", onNativePaste, { capture: true });
        if (pasted || active.value !== beforeVal || document.activeElement !== active) return;
        void readDesktopClipboardText().then(function (txt) {
          if (txt && active.value === beforeVal && document.activeElement === active) {
            insertTextIntoField(active, txt);
          }
        });
      }, 60);
    },
    true
  );

  Object.defineProperty(window, "weduboardDesktop", {
    value: Object.freeze({
      isDesktop: true,
      runtime: "electrobun",
      platform: ${plat},
      openExternal: function (url) {
        return postJson("/api/desktop/open-external", { url: url });
      },
      toggleProjector: function () {
        return postJson("/api/desktop/projector/toggle", {});
      },
      getProjectorState: function () {
        return getJson("/api/desktop/projector/state");
      },
      quickGrab: function () {
        return postJson("/api/desktop/quick-grab", {});
      },
      pickFolder: function () {
        return postJson("/api/desktop/pick-folder", {});
      },
      onQuickGrabImage: function (cb) {
        grabListeners.add(cb);
        startDesktopEventStream();
        return function () {
          grabListeners.delete(cb);
        };
      },
      onProjectorChanged: function (cb) {
        projectorListeners.add(cb);
        startDesktopEventStream();
        return function () {
          projectorListeners.delete(cb);
        };
      },
      getUpdateState: function () {
        return getJson("/api/desktop/update/state");
      },
      checkForUpdate: function () {
        return postJson("/api/desktop/update/check", {});
      },
      downloadUpdate: function () {
        return postJson("/api/desktop/update/download", {});
      },
      applyUpdate: function () {
        return postJson("/api/desktop/update/apply", {});
      },
      onUpdateStatus: function (cb) {
        updateListeners.add(cb);
        startDesktopEventStream();
        return function () {
          updateListeners.delete(cb);
        };
      },
      onConfirmExit: function (cb) {
        confirmExitListeners.add(cb);
        startDesktopEventStream();
        return function () {
          confirmExitListeners.delete(cb);
        };
      },
      respondExitConfirm: function (confirm) {
        return postJson("/api/desktop/exit/respond", { confirm: Boolean(confirm) });
      },
    }),
    configurable: false,
    writable: false,
  });
})();`;
}
