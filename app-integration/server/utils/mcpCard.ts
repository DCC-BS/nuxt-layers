import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";

/** MIME type that marks a resource as an MCP App for the host. */
export const MCP_APP_MIME_TYPE = "text/html;profile=mcp-app";

export interface ResultCardOptions {
    /** Name in the card header and the page title, e.g. "TextMate". */
    appName: string;
    /** Name of the string field in `structuredContent` that holds the result. */
    resultField: string;
    /** Shown while the tool runs. */
    waiting: string;
    /** Shown when the call failed and the tool gave no message. */
    failed: string;
    /** Shown when the host cancelled the call. */
    cancelled: string;
    /** Title of the folded block with the text the person sent (the tool argument `text`). */
    sourceLabel: string;
    /** Label of the button that opens the app (needs `app_url` in the result). */
    openLabel: string;
    /**
     * Source of `function headline(data) { ... }`, which returns the small text next to the
     * app name (languages, action). Written by the app, never built from user input.
     */
    headlineScript?: string;
    /**
     * What the "open" button puts into the app's URL. `text` is the result or the tool's input
     * text (long ones are left out: a URL must stay short); `params` maps a query parameter
     * to a field of `structuredContent`.
     */
    deepLink?: {
        text?: "result" | "input";
        params?: Record<string, string>;
    };
}

function escapeHtml(value: string): string {
    return value
        .replace(/&/g, "&amp;")
        .replace(/</g, "&lt;")
        .replace(/>/g, "&gt;")
        .replace(/"/g, "&quot;");
}

/** JSON that is safe inside a `<script>` element. */
function scriptJson(value: unknown): string {
    return JSON.stringify(value)
        .replace(/</g, "\\u003c")
        .replace(/\u2028/g, "\\u2028")
        .replace(/\u2029/g, "\\u2029");
}

/**
 * The result card: one self-contained HTML document that a host renders in a sandboxed
 * iframe (MCP Apps, spec 2026-01-26). It speaks the app side of the protocol over postMessage
 * by itself, so the build needs no bundler step and the file makes no external requests (the
 * host sets `default-src 'none'`).
 *
 * Data in: `ui/notifications/tool-input` (the arguments, for the source text) and
 * `ui/notifications/tool-result` (`structuredContent`). Out: `ui/open-link` for the open button.
 */
export function buildResultCard(options: ResultCardOptions): string {
    const config = {
        resultField: options.resultField,
        waiting: options.waiting,
        failed: options.failed,
        cancelled: options.cancelled,
        appName: options.appName,
        deepLink: {
            text: options.deepLink?.text ?? null,
            params: options.deepLink?.params ?? {},
        },
    };
    const appName = escapeHtml(options.appName);

    return String.raw`<!doctype html>
<html lang="de">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${appName}</title>
<style>
  :root { color-scheme: light dark; --bg:#fff; --fg:#1b1f24; --muted:#5b6672; --line:#d9dee4; --soft:#f4f6f8; --accent:#0a5aa8; --accent-fg:#fff; }
  :root[data-theme="dark"] { --bg:#1e2227; --fg:#e8ebee; --muted:#9aa5b1; --line:#3a424b; --soft:#262b31; --accent:#6ab0f3; --accent-fg:#0d1217; }
  * { box-sizing: border-box; }
  html, body { margin:0; background:transparent; color:var(--fg); font:14px/1.5 system-ui, -apple-system, "Segoe UI", sans-serif; }
  .card { background:var(--bg); border:1px solid var(--line); border-radius:12px; overflow:hidden; }
  .head { display:flex; align-items:center; gap:8px; padding:10px 14px; border-bottom:1px solid var(--line); background:var(--soft); font-size:13px; color:var(--muted); }
  .head strong { color:var(--fg); font-weight:600; }
  .body { padding:14px; white-space:pre-wrap; word-wrap:break-word; overflow-wrap:anywhere; max-height:420px; overflow:auto; }
  .source { padding:0 14px 12px; color:var(--muted); font-size:12px; white-space:pre-wrap; overflow-wrap:anywhere; }
  .source summary { cursor:pointer; user-select:none; }
  .source div { margin-top:6px; max-height:160px; overflow:auto; }
  .actions { display:flex; flex-wrap:wrap; gap:8px; padding:10px 14px; border-top:1px solid var(--line); }
  button { font:inherit; cursor:pointer; border-radius:8px; padding:6px 12px; border:1px solid var(--line); background:var(--bg); color:var(--fg); }
  button:hover { background:var(--soft); }
  button.primary { background:var(--accent); border-color:var(--accent); color:var(--accent-fg); }
  button.primary:hover { filter:brightness(1.08); }
  .note { margin-left:auto; align-self:center; font-size:12px; color:var(--muted); }
  .wait, .error { padding:14px; color:var(--muted); }
  .error { color:#b3261e; }
  [hidden] { display:none !important; }
</style>
</head>
<body>
<div class="card" id="card">
  <div class="head"><strong>${appName}</strong><span id="headline"></span></div>
  <div class="wait" id="wait"></div>
  <div class="error" id="error" hidden></div>
  <div class="body" id="result" hidden></div>
  <details class="source" id="source-box" hidden><summary>${escapeHtml(options.sourceLabel)}</summary><div id="source"></div></details>
  <div class="actions" id="actions" hidden>
    <button class="primary" id="copy" type="button">Kopieren</button>
    <button id="open" type="button" hidden>${escapeHtml(options.openLabel)}</button>
    <span class="note" id="note" aria-live="polite"></span>
  </div>
</div>
<script>
(function () {
  "use strict";
  var CONFIG = ${scriptJson(config)};
  var PROTOCOL_VERSION = "2026-01-26";
  var nextId = 1;
  var pending = {};
  var state = { input: null, result: null };

  ${options.headlineScript ?? 'function headline(data) { return ""; }'}

  function post(message) {
    message.jsonrpc = "2.0";
    window.parent.postMessage(message, "*");
  }
  function request(method, params) {
    return new Promise(function (resolve, reject) {
      var id = nextId++;
      pending[id] = { resolve: resolve, reject: reject };
      post({ id: id, method: method, params: params });
    });
  }
  function notify(method, params) {
    post({ method: method, params: params || {} });
  }

  var el = function (id) { return document.getElementById(id); };
  el("wait").textContent = CONFIG.waiting;

  function applyContext(context) {
    if (context && (context.theme === "dark" || context.theme === "light")) {
      document.documentElement.setAttribute("data-theme", context.theme);
    }
  }

  function inputText() {
    return state.input && typeof state.input.text === "string" ? state.input.text : "";
  }

  function deepLink(appUrl, data) {
    var url;
    try { url = new URL(appUrl); } catch (e) { return appUrl; }
    var added = {};
    var text = CONFIG.deepLink.text === "result" ? data[CONFIG.resultField]
      : CONFIG.deepLink.text === "input" ? inputText() : "";
    // Long texts do not fit a URL: open the app without one rather than with a cut-off text.
    if (text && encodeURIComponent(text).length <= 1800) {
      added.text = text;
    }
    Object.keys(CONFIG.deepLink.params).forEach(function (name) {
      var value = data[CONFIG.deepLink.params[name]];
      if (value) { added[name] = value; }
    });
    // Keep the query and the fragment the configured URL already has.
    var parts = url.search ? url.search.slice(1).split("&") : [];
    parts = parts.filter(function (part) {
      return !Object.prototype.hasOwnProperty.call(added, decodeURIComponent(part.split("=")[0]));
    });
    Object.keys(added).forEach(function (name) {
      parts.push(encodeURIComponent(name) + "=" + encodeURIComponent(added[name]));
    });
    url.search = parts.join("&");
    return url.href;
  }

  function showError(message) {
    el("wait").hidden = true;
    el("error").textContent = message;
    el("error").hidden = false;
    reportSize();
  }

  function render() {
    var result = state.result;
    if (!result) { return; }
    if (result.isError) {
      var first = (result.content || [])[0];
      showError(first && first.text ? first.text : CONFIG.failed);
      return;
    }
    var data = result.structuredContent;
    if (!data || typeof data[CONFIG.resultField] !== "string") {
      showError("Das Ergebnis konnte nicht angezeigt werden.");
      return;
    }
    el("headline").textContent = headline(data) || "";
    el("wait").hidden = true;
    el("result").textContent = data[CONFIG.resultField];
    el("result").hidden = false;
    var sourceText = inputText();
    if (sourceText) {
      el("source").textContent = sourceText;
      el("source-box").hidden = false;
    }
    if (data.app_url) {
      el("open").hidden = false;
      el("open").onclick = function () {
        request("ui/open-link", { url: deepLink(data.app_url, data) }).catch(function () {
          el("note").textContent = "Link konnte nicht geöffnet werden.";
        });
      };
    }
    el("copy").onclick = function () { copy(data[CONFIG.resultField]); };
    el("actions").hidden = false;
    reportSize();
  }

  function copy(text) {
    function done(ok) {
      el("note").textContent = ok ? "Kopiert" : "Kopieren nicht möglich: Text markieren und Strg+C drücken.";
      setTimeout(function () { el("note").textContent = ""; }, 3000);
    }
    // The sandbox may deny the async clipboard API, so fall back to a selected textarea.
    var legacy = function () {
      var area = document.createElement("textarea");
      area.value = text;
      area.style.position = "fixed";
      area.style.opacity = "0";
      document.body.appendChild(area);
      area.select();
      var ok = false;
      try { ok = document.execCommand("copy"); } catch (e) { ok = false; }
      document.body.removeChild(area);
      done(ok);
    };
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(text).then(function () { done(true); }, legacy);
    } else {
      legacy();
    }
  }

  var lastHeight = 0;
  function reportSize() {
    var height = Math.ceil(document.documentElement.getBoundingClientRect().height);
    if (height !== lastHeight) {
      lastHeight = height;
      notify("ui/notifications/size-changed", { width: Math.ceil(window.innerWidth), height: height });
    }
  }

  window.addEventListener("message", function (event) {
    if (event.source !== window.parent) { return; }
    var message = event.data;
    if (!message || message.jsonrpc !== "2.0") { return; }

    if (message.method) {
      var isRequest = message.id !== undefined && message.id !== null;
      if (message.method === "ui/notifications/tool-input") {
        state.input = message.params && message.params.arguments;
        render();
      } else if (message.method === "ui/notifications/tool-result") {
        state.result = message.params;
        render();
      } else if (message.method === "ui/notifications/tool-cancelled") {
        showError(CONFIG.cancelled);
      } else if (message.method === "ui/notifications/host-context-changed") {
        applyContext(message.params);
      } else if (message.method === "ui/resource-teardown" || message.method === "ping") {
        if (isRequest) { post({ id: message.id, result: {} }); }
      } else if (isRequest) {
        post({ id: message.id, error: { code: -32601, message: "Method not found" } });
      }
      return;
    }

    var waiting = pending[message.id];
    if (waiting) {
      delete pending[message.id];
      if (message.error) { waiting.reject(new Error(message.error.message || "error")); }
      else { waiting.resolve(message.result); }
    }
  });

  if (window.ResizeObserver) { new ResizeObserver(reportSize).observe(document.body); }

  request("ui/initialize", {
    appInfo: { name: CONFIG.appName + "-card", version: "1.0.0" },
    appCapabilities: {},
    protocolVersion: PROTOCOL_VERSION
  }).then(function (result) {
    applyContext(result && result.hostContext);
    notify("ui/notifications/initialized");
    reportSize();
  }).catch(function () {
    showError("Die Anzeige konnte nicht gestartet werden.");
  });
})();
</script>
</body>
</html>
`;
}

export interface RegisterCardOptions extends ResultCardOptions {
    /** Resource id inside the server, e.g. "text-card". */
    name: string;
    /** `ui://<app>/<name>`: the tool's `_meta.ui.resourceUri` points at it. */
    uri: string;
    title: string;
    description: string;
}

/** Registers the result card as an MCP App resource and returns its URI for the tool's `_meta`. */
export function registerResultCard(
    server: McpServer,
    options: RegisterCardOptions,
): string {
    const html = buildResultCard(options);
    server.registerResource(
        options.name,
        options.uri,
        {
            title: options.title,
            description: options.description,
            mimeType: MCP_APP_MIME_TYPE,
        },
        async (uri) => ({
            contents: [
                {
                    uri: uri.href,
                    mimeType: MCP_APP_MIME_TYPE,
                    text: html,
                    // No network access at all: the card needs none.
                    _meta: { ui: { csp: {}, prefersBorder: false } },
                },
            ],
        }),
    );
    return options.uri;
}
