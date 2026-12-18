/*
 * Open Dictation Bridge – background script
 * Owns the single native-messaging connection to Dragon's browser host and routes
 * Dragon's calls to the tab / frame that holds the focused text field.
 * Protocol: see docs/PROTOCOL.md
 *
 * SPDX-License-Identifier: MIT
 */
"use strict";

const HOST_NAME = "io.github.jan_rudert.open_dictation_bridge";
const VERSION = browser.runtime.getManifest().version;
const ENGINE = { STOPPED: 1, NO_PROFILE: 2, READY: 3, ERROR: 4 };
const RECONNECT_DELAY_MS = 3000;
const EDITOR_CALLS = new Set(["getChanges", "makeChanges", "getCharacterRectangle", "getLineParagraphTerminators"]);

/** tabId -> { url, dpr, editorFrameId, editorId } */
const pages = new Map();
/** windowId -> active tabId */
const activeTabByWindow = new Map();
let lastFocusedWindowId = null;

let port = null;
let portError = null;
let reconnectTimer = null;
let engine = { state: null, langId: null, appVersion: null };

// ---------------------------------------------------------------------------
// Logging (never logs field contents, only sizes)

const logLines = [];
let debugEnabled = false;

function log(...parts) {
  const line = new Date().toLocaleTimeString() + "  " +
    parts.map(p => (typeof p === "string" ? p : JSON.stringify(p))).join(" ");
  logLines.push(line);
  if (logLines.length > 500) logLines.shift();
  if (debugEnabled) console.log("[ODB]", line);
}

function summarize(msg) {
  if (!msg) return msg;
  const copy = Object.assign({}, msg);
  for (const key of ["jsonData", "data"]) {
    if (typeof copy[key] === "string" && copy[key].length > 120) {
      copy[key] = "<" + copy[key].length + " chars>";
    }
  }
  if (copy.fnName === "makeChanges" || copy.fnName === "getChanges" ||
      copy.type === "jsDelegate-response") {
    if (typeof copy.jsonData === "string" && /"text"/.test(copy.jsonData)) {
      copy.jsonData = "<text payload, " + copy.jsonData.length + " chars>";
    }
  }
  return copy;
}

// ---------------------------------------------------------------------------
// Toolbar badge

function updateBadge() {
  let text = "", color = "#757575", title = "Open Dictation Bridge";
  if (portError) {
    text = "ERR"; color = "#c62828";
    title += " – keine Verbindung zu Dragon: " + portError;
  } else if (engine.state === ENGINE.READY) {
    text = "ON"; color = "#2e7d32";
    title += " – Dragon bereit";
  } else if (engine.state === ENGINE.NO_PROFILE) {
    text = "…"; color = "#f9a825";
    title += " – Dragon: kein Profil geladen";
  } else if (port) {
    text = "…"; color = "#757575";
    title += " – warte auf Dragon";
  }
  browser.browserAction.setBadgeText({ text });
  browser.browserAction.setBadgeBackgroundColor({ color });
  browser.browserAction.setTitle({ title });
}

// ---------------------------------------------------------------------------
// Native port

function openPort() {
  if (port) return port;
  log("connectNative", HOST_NAME);
  portError = null;
  port = browser.runtime.connectNative(HOST_NAME);
  port.onMessage.addListener(onHostMessage);
  port.onDisconnect.addListener(p => {
    portError = (p && p.error && p.error.message) || "Verbindung beendet";
    log("native port disconnected:", portError);
    port = null;
    engine = { state: null, langId: null, appVersion: null };
    updateBadge();
    scheduleReconnect();
  });
  updateBadge();
  return port;
}

function scheduleReconnect() {
  if (reconnectTimer || pages.size === 0) return;
  reconnectTimer = setTimeout(() => {
    reconnectTimer = null;
    log("reconnecting", pages.size, "page(s)");
    for (const tabId of pages.keys()) connectPage(tabId);
  }, RECONNECT_DELAY_MS);
}

function post(msg) {
  try {
    openPort().postMessage(msg);
    log("→", summarize(msg));
  } catch (e) {
    log("post failed:", String(e));
  }
}

function request(tabId, fnName, data) {
  const msg = { pageId: tabId, type: "request", fnName };
  if (data !== undefined) msg.data = data;
  post(msg);
}

function respond(hostMsg, success, result) {
  post({
    pageId: hostMsg.pageId,
    msgId: hostMsg.id,
    type: "jsDelegate-response",
    success: !!success,
    jsonData: JSON.stringify(result === undefined ? null : result)
  });
}

// ---------------------------------------------------------------------------
// Pages

function getPage(tabId) {
  let page = pages.get(tabId);
  if (!page) {
    page = { url: "", dpr: 1, editorFrameId: null, editorId: "" };
    pages.set(tabId, page);
  }
  return page;
}

function connectPage(tabId) {
  const page = getPage(tabId);
  request(tabId, "connect", JSON.stringify({ devicePixelRatio: page.dpr }));
  request(tabId, "setSuspendState", { suspended: isSuspended(tabId) });
  if (page.editorId) {
    request(tabId, "setDictationActive", { active: true, useNatText: false });
    request(tabId, "setActiveURL", { url: page.url });
  }
}

function disconnectPage(tabId) {
  if (!pages.has(tabId)) return;
  if (port) request(tabId, "disconnect");
  pages.delete(tabId);
}

function isSuspended(tabId) {
  if (lastFocusedWindowId === null) return false;
  return activeTabByWindow.get(lastFocusedWindowId) !== tabId;
}

function broadcastSuspendState() {
  if (!port) return;
  for (const tabId of pages.keys()) {
    request(tabId, "setSuspendState", { suspended: isSuspended(tabId) });
  }
}

// ---------------------------------------------------------------------------
// Dragon -> extension

function onHostMessage(msg) {
  log("←", summarize(msg));
  if (!msg || msg.pageId === undefined || msg.pageId === null) return;

  const tabId = msg.pageId;
  const page = pages.get(tabId);

  switch (msg.fnName) {
    case "engineStateChanged": {
      try {
        const d = JSON.parse(msg.jsonData);
        engine = { state: d.engineState, langId: d.langId, appVersion: d.appVersion };
      } catch (e) {
        log("bad engineStateChanged payload");
      }
      updateBadge();
      return; // no answer expected
    }
    case "getSuspendState":
      return respond(msg, true, isSuspended(tabId));
    case "getActiveEditorId":
      return respond(msg, true, page && page.editorId ? page.editorId : "");
    case "sync":
      return respond(msg, true, null);
    case "getCommands":
      return respond(msg, true, []); // clickables: v0.2
    case "invokeCommand":
      return respond(msg, true, null);
    case "cancelDisambiguation":
      return;
    case "getExtensionVersion":
      return respond(msg, true, { version: VERSION });
    case "getDebugInfo":
      return respond(msg, true, { version: VERSION, windowName: "", windowUrl: page ? page.url : "" });
    default:
      if (EDITOR_CALLS.has(msg.fnName)) return forwardToEditor(msg, page);
      log("unsupported call:", msg.fnName);
      return respond(msg, false, "not supported: " + msg.fnName);
  }
}

function forwardToEditor(msg, page) {
  if (!page || page.editorFrameId === null) {
    return respond(msg, false, "no active editor");
  }
  let args = null;
  try {
    args = msg.jsonData ? JSON.parse(msg.jsonData) : null;
  } catch (e) {
    return respond(msg, false, "bad arguments");
  }
  browser.tabs.sendMessage(msg.pageId,
    { type: "odb-editor", fn: msg.fnName, args, editorId: page.editorId },
    { frameId: page.editorFrameId })
    .then(res => {
      if (!res) return respond(msg, false, "no response from page");
      if (res.error) return respond(msg, false, res.error);
      respond(msg, true, res.result);
    })
    .catch(e => respond(msg, false, String(e && e.message || e)));
}

// ---------------------------------------------------------------------------
// Content scripts -> background

browser.runtime.onMessage.addListener((msg, sender) => {
  if (!msg || typeof msg.type !== "string") return;

  // popup
  if (msg.type === "odb-status") {
    return Promise.resolve({
      version: VERSION,
      connected: !!port,
      portError,
      engine,
      pages: pages.size,
      log: logLines.slice(-200),
      debugEnabled
    });
  }
  if (msg.type === "odb-set-debug") {
    debugEnabled = !!msg.enabled;
    return Promise.resolve(true);
  }

  if (!sender.tab) return;
  const tabId = sender.tab.id;
  const frameId = sender.frameId || 0;

  switch (msg.type) {
    case "odb-hello": {        // top frame loaded
      const page = getPage(tabId);
      page.url = msg.url || sender.url || "";
      page.dpr = msg.dpr || 1;
      connectPage(tabId);
      return;
    }
    case "odb-bye":            // top frame unloading
      disconnectPage(tabId);
      return;
    case "odb-editor-state": {
      const page = getPage(tabId);
      if (msg.active) {
        if (page.editorFrameId === frameId && page.editorId === msg.editorId) return;
        page.editorFrameId = frameId;
        page.editorId = msg.editorId;
        page.url = sender.tab.url || page.url;
        request(tabId, "setDictationActive", { active: true, useNatText: false });
        request(tabId, "setActiveURL", { url: sender.url || page.url });
        request(tabId, "onUserInteraction", { jsonData: JSON.stringify({ type: "activateEditor" }) });
      } else if (page.editorFrameId === frameId && page.editorId === msg.editorId) {
        page.editorFrameId = null;
        page.editorId = "";
        request(tabId, "setDictationActive", { active: false, useNatText: false });
      }
      return;
    }
  }
});

// ---------------------------------------------------------------------------
// Tab / window focus tracking

browser.tabs.onRemoved.addListener(tabId => disconnectPage(tabId));

browser.tabs.onActivated.addListener(({ tabId, windowId }) => {
  activeTabByWindow.set(windowId, tabId);
  broadcastSuspendState();
});

browser.windows.onFocusChanged.addListener(windowId => {
  // Ignore WINDOW_ID_NONE: Dragon's own windows (e.g. correction menu) take focus briefly.
  if (windowId === browser.windows.WINDOW_ID_NONE) return;
  lastFocusedWindowId = windowId;
  broadcastSuspendState();
});

browser.windows.onRemoved.addListener(windowId => activeTabByWindow.delete(windowId));

async function initFocusState() {
  const tabs = await browser.tabs.query({ active: true });
  for (const t of tabs) activeTabByWindow.set(t.windowId, t.id);
  try {
    const w = await browser.windows.getLastFocused();
    lastFocusedWindowId = w.id;
  } catch (e) { /* ignore */ }
}

initFocusState();
updateBadge();
