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
const FRAME_TIMEOUT_MS = 500;
// Editors such as Miro's re-create their text field while it is being edited. A field that
// disappears and comes back within this time is not reported to Dragon as "left".
const DEACTIVATE_DELAY_MS = 400;
// If Dragon sends an edit while the field is gone (Miro closes and reopens it), wait for it
// to come back instead of failing: up to EDITOR_WAIT_TRIES x EDITOR_WAIT_MS.
const EDITOR_WAIT_MS = 150;
const EDITOR_WAIT_TRIES = 16;
// A field that was active within this time may still receive Dragon's pending edits.
const RECENT_EDITOR_MS = 10000;
const EOL = "\r\n";
// Command ids: built-ins below 1000, page elements from 1000 upwards
const CMD_SHOW_LINKS = 100;
const CMD_CANCEL = 101;
const CMD_CHOOSE_BASE = 200;   // "nimm n" = 200 + n
const MAX_NUMBERS = 700;
const DEFAULT_STRINGS = {
  "button": "button", "cancel": "cancel", "check box": "check box", "choose %1": "choose %1",
  "click %1": "click %1", "edit box": "edit box", "image": "image", "list box": "list box",
  "radio button": "radio button", "show links": "show links", "text field": "text field",
  "text link": "text link", "type text": "type text"
};

/** tabId -> page state, see getPage() */
const pages = new Map();
/** windowId -> active tabId */
const activeTabByWindow = new Map();
let lastFocusedWindowId = null;

let port = null;
let portError = null;
let reconnectTimer = null;
let engine = { state: null, langId: null, appVersion: null };
let strings = Object.assign({}, DEFAULT_STRINGS);
let nextCommandId = 1000;
let lastReplaceTest = null;
let lastInsertTest = null;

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
    page = {
      url: "", dpr: 1,
      editorFrameId: null, editorId: "",
      frames: new Set([0]),
      topScreen: { x: 0, y: 0 },
      commands: null,          // { byId: Map(id -> targetKey), targets: Map(key -> target), triggers: [] }
      syncedEditorId: null,    // skip re-scanning while dictating into the same field
      numbers: new Map()       // shown number -> targetKey
    };
    pages.set(tabId, page);
  }
  return page;
}

function connectPage(tabId) {
  const page = getPage(tabId);
  request(tabId, "connect", JSON.stringify({ devicePixelRatio: page.dpr }));
  request(tabId, "setSuspendState", { suspended: isSuspended(tabId) });
  if (page.editorId) {
    request(tabId, "setDictationActive", { active: true, useNatText: !!page.editorNatText });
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
        strings = Object.assign({}, DEFAULT_STRINGS, d.strings || {});
      } catch (e) {
        log("bad engineStateChanged payload");
      }
      updateBadge();
      // Dragon is ready for this page only now: an active field reported before (e.g. right after
      // a reload) is ignored by Dragon, so report it again.
      if (page && page.editorId) {
        request(tabId, "setDictationActive", { active: true, useNatText: !!page.editorNatText });
        request(tabId, "setActiveURL", { url: page.url });
        request(tabId, "onUserInteraction", { jsonData: JSON.stringify({ type: "activateEditor" }) });
        log("editor re-reported after engine state");
      }
      return; // no answer expected
    }
    case "getSuspendState":
      return respond(msg, true, isSuspended(tabId));
    case "getActiveEditorId":
      return respond(msg, true, page && page.editorId ? page.editorId : "");
    case "sync":
      return syncPage(tabId).then(() => respond(msg, true, null),
                                  e => { log("sync failed:", String(e)); respond(msg, true, null); });
    case "getCommands":
      return respond(msg, true,
        page && page.commands && !isSuspended(tabId) ? page.commands.triggers : []);
    case "invokeCommand":
      return invokeCommand(msg, page).catch(e => {
        log("invokeCommand failed:", String(e));
        respond(msg, true, null);
      });
    case "cancelDisambiguation":
      if (page) clearNumbers(tabId, page);
      return;
    case "getLineParagraphTerminators":
      // always the same answer; never fail here (Dragon gives up on the field if it does)
      return respond(msg, true, { Line: EOL, Paragraph: EOL + EOL });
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

function forwardToEditor(msg, page, attempt) {
  attempt = attempt || 0;
  const retry = () => setTimeout(() => forwardToEditor(msg, pages.get(msg.pageId), attempt + 1), EDITOR_WAIT_MS);
  let frameId = page ? page.editorFrameId : null;
  let editorId = page ? page.editorId : "";
  if (page && frameId === null && page.lastEditor &&
      Date.now() - page.lastEditor.at < RECENT_EDITOR_MS) {
    // field just closed: the content script uses whatever field is focused (or still there)
    frameId = page.lastEditor.frameId;
    editorId = page.lastEditor.editorId;
  }
  if (!page || frameId === null) {
    if (page && attempt < EDITOR_WAIT_TRIES) return retry();
    return respond(msg, false, "no active editor");
  }
  let args = null;
  try {
    args = msg.jsonData ? JSON.parse(msg.jsonData) : null;
  } catch (e) {
    return respond(msg, false, "bad arguments");
  }
  browser.tabs.sendMessage(msg.pageId,
    { type: "odb-editor", fn: msg.fnName, args, editorId },
    { frameId })
    .then(res => {
      if (!res) return respond(msg, false, "no response from page");
      if (res.error && res.retry && attempt < EDITOR_WAIT_TRIES) {
        if (attempt === 0) log("field gone, waiting for it:", msg.fnName);
        return retry();
      }
      if (attempt > 0 && !res.error) log("field back after", attempt * EDITOR_WAIT_MS, "ms");
      if (res.error) return respond(msg, false, res.error);
      respond(msg, true, res.result);
    })
    .catch(e => respond(msg, false, String(e && e.message || e)));
}

// ---------------------------------------------------------------------------
// Click commands

function formatString(fmt, arg) {
  return String(fmt).replace("%1", arg);
}

function withTimeout(promise, ms) {
  return Promise.race([promise, new Promise((_, rej) => setTimeout(() => rej(new Error("timeout")), ms))]);
}

function sendToFrame(tabId, frameId, msg) {
  return browser.tabs.sendMessage(tabId, msg, { frameId });
}

/** Re-scan clickables in all frames of the tab and rebuild the trigger list. */
async function syncPage(tabId) {
  const page = pages.get(tabId);
  if (!page || isSuspended(tabId)) return;
  if (page.numbers.size) return;                       // numbers refer to the current scan
  if (page.editorId && page.syncedEditorId === page.editorId && page.commands) return;

  const frameIds = Array.from(page.frames);
  const results = await Promise.all(frameIds.map(fid =>
    withTimeout(sendToFrame(tabId, fid, { type: "odb-collect", strings }), FRAME_TIMEOUT_MS)
      .then(res => ({ fid, res }))
      .catch(e => {
        if (!/timeout/.test(String(e))) page.frames.delete(fid);  // frame is gone
        return { fid, res: null };
      })));

  const byId = new Map();
  const targets = new Map();
  const triggers = [];
  const chooseFmt = strings["choose %1"];

  for (const { fid, res } of results) {
    if (!res) continue;
    if (fid === 0) page.topScreen = { x: res.screenX || 0, y: res.screenY || 0 };
    for (const item of res.items || []) {
      const key = fid + ":" + item.localId;
      targets.set(key, { frameId: fid, localId: item.localId, x: item.x, y: item.y });
      for (const name of item.names) {
        const id = nextCommandId++;
        byId.set(id, key);
        triggers.push({ id, trigger: name, isFullText: true });
      }
    }
    for (const opt of res.options || []) {
      const key = fid + ":" + opt.localId;
      targets.set(key, { frameId: fid, localId: opt.localId, x: 0, y: 0, option: true });
      const id = nextCommandId++;
      byId.set(id, key);
      triggers.push({ id, trigger: formatString(chooseFmt, opt.name), isFullText: false });
    }
  }
  if (nextCommandId > 1e9) nextCommandId = 1000;

  triggers.push({ id: CMD_SHOW_LINKS, trigger: strings["show links"], isFullText: false });
  page.commands = { byId, targets, triggers };
  page.syncedEditorId = page.editorId;
  log("synced", targets.size, "clickables,", triggers.length, "triggers");
}

/** Add / remove the "nimm n" and cancel triggers. */
function setNumberTriggers(page) {
  if (!page.commands) return;
  const base = page.commands.triggers.filter(t => !(t.id === CMD_CANCEL || (t.id > CMD_CHOOSE_BASE && t.id < 1000)));
  if (page.numbers.size) {
    for (const num of page.numbers.keys()) {
      base.push({ id: CMD_CHOOSE_BASE + num, trigger: formatString(strings["choose %1"], num), isFullText: false });
    }
    base.push({ id: CMD_CANCEL, trigger: strings["cancel"], isFullText: false });
  }
  page.commands.triggers = base;
}

function showNumbers(tabId, page, keys) {
  clearNumbers(tabId, page);
  const list = keys.map(k => ({ key: k, t: page.commands.targets.get(k) }))
    .filter(e => e.t && !e.t.option)
    .sort((a, b) => (Math.abs(a.t.y - b.t.y) > 8 ? a.t.y - b.t.y : a.t.x - b.t.x))
    .slice(0, MAX_NUMBERS);
  const labelsByFrame = new Map();
  list.forEach((e, i) => {
    const num = i + 1;
    page.numbers.set(num, e.key);
    if (!labelsByFrame.has(e.t.frameId)) labelsByFrame.set(e.t.frameId, []);
    labelsByFrame.get(e.t.frameId).push({ localId: e.t.localId, num });
  });
  for (const [fid, labels] of labelsByFrame) {
    sendToFrame(tabId, fid, { type: "odb-show-numbers", labels }).catch(() => {});
  }
  setNumberTriggers(page);
  log("showing", page.numbers.size, "numbers");
}

function clearNumbers(tabId, page) {
  if (!page.numbers.size) return;
  page.numbers.clear();
  for (const fid of page.frames) {
    sendToFrame(tabId, fid, { type: "odb-clear-numbers" }).catch(() => {});
  }
  setNumberTriggers(page);
}

async function clickTarget(msg, tabId, page, key, handleClick) {
  const t = page.commands && page.commands.targets.get(key);
  if (!t) return respond(msg, true, null);
  const res = await sendToFrame(tabId, t.frameId, { type: "odb-click", localId: t.localId, handleClick });
  page.syncedEditorId = null;  // page may have changed: re-scan on next utterance
  if (!handleClick && res && res.screen) {
    return respond(msg, true, {
      left: Math.round(res.screen.x - page.topScreen.x),
      top: Math.round(res.screen.y - page.topScreen.y)
    });
  }
  respond(msg, true, null);
  if (handleClick) request(tabId, "onUserInteraction", { jsonData: JSON.stringify({ type: "invoked_click" }) });
}

async function invokeCommand(msg, page) {
  const tabId = msg.pageId;
  if (!page || !page.commands) return respond(msg, true, null);
  let args = {};
  try { args = JSON.parse(msg.jsonData) || {}; } catch (e) { /* ignore */ }
  log("command:", JSON.stringify(args.recognizedText || ""), "ids", (args.ids || []).length);
  const ids = Array.isArray(args.ids) ? args.ids : (args.id !== undefined ? [args.id] : []);
  const handleClick = args.handleClick !== false;

  // built-in commands take precedence
  for (const id of ids) {
    if (id === CMD_SHOW_LINKS) {
      const all = Array.from(page.commands.targets.keys());
      showNumbers(tabId, page, all);
      return respond(msg, true, null);
    }
    if (id === CMD_CANCEL) {
      clearNumbers(tabId, page);
      return respond(msg, true, null);
    }
    if (id > CMD_CHOOSE_BASE && id < 1000) {
      const key = page.numbers.get(id - CMD_CHOOSE_BASE);
      clearNumbers(tabId, page);
      return key ? clickTarget(msg, tabId, page, key, handleClick) : respond(msg, true, null);
    }
  }

  const keys = [];
  for (const id of ids) {
    const key = page.commands.byId.get(id);
    if (key && !keys.includes(key)) keys.push(key);
  }
  if (keys.length === 0) return respond(msg, true, null);
  if (keys.length === 1) {
    clearNumbers(tabId, page);
    return clickTarget(msg, tabId, page, keys[0], handleClick);
  }
  showNumbers(tabId, page, keys);
  respond(msg, true, null);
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
  if (msg.type === "odb-commands") {
    const page = pages.get(msg.tabId);
    const names = page && page.commands ? page.commands.triggers.map(t => t.trigger) : [];
    return Promise.resolve({
      names: Array.from(new Set(names)).sort((a, b) => a.localeCompare(b, "de")),
      editor: page && page.editorId ? (page.editorNatText ? "einfacher Diktiermodus" : "Full Text Control") : "kein Textfeld aktiv"
    });
  }
  if (msg.type === "odb-test-insert") {
    const tabId = msg.tabId;
    const page = pages.get(tabId);
    const frameIds = page ? Array.from(page.frames) : [0];
    const diag = !!msg.diag;
    lastInsertTest = { pending: true, diag, results: [] };
    setTimeout(async () => {
      // ask all frames at once (Word Online has many frames)
      const answers = await Promise.all(frameIds.map(fid =>
        withTimeout(sendToFrame(tabId, fid, { type: "odb-test-insert", diag }), diag ? 4000 : 1000)
          .then(r => ({ fid, r }), e => ({ fid, e }))));
      const results = [];
      for (const { fid, r, e } of answers) {
        if (e) { if (diag) results.push({ frameId: fid, error: String(e && e.message || e) }); continue; }
        if (r && (r.focused || r.editable || r.text !== undefined || r.error)) results.push(Object.assign({ frameId: fid }, r));
      }
      lastInsertTest = { pending: false, diag, at: new Date().toLocaleTimeString(), results };
      if (diag) log("field diagnosis:", results.length, "frame(s), text not logged");
      else log("insert test:", JSON.stringify(results));
    }, diag ? 3000 : 4000);
    return Promise.resolve(true);
  }
  if (msg.type === "odb-test-replace") {
    const tabId = msg.tabId;
    const page = pages.get(tabId);
    const frameIds = page ? Array.from(page.frames) : [0];
    lastReplaceTest = { pending: true };
    setTimeout(async () => {
      const answers = await Promise.all(frameIds.map(fid =>
        withTimeout(sendToFrame(tabId, fid, { type: "odb-test-replace" }), 40000).then(r => r, () => null)));
      const results = answers.filter(r => r && r.steps);
      lastReplaceTest = { pending: false, at: new Date().toLocaleTimeString(), results };
      log("replace test:", results.length, "frame(s), text not logged");
    }, 3000);
    return Promise.resolve(true);
  }
  if (msg.type === "odb-replace-result") {
    return Promise.resolve(lastReplaceTest);
  }
  if (msg.type === "odb-test-result") {
    return Promise.resolve(lastInsertTest);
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
    case "odb-frame-hello":
      getPage(tabId).frames.add(frameId);
      return;
    case "odb-frame-bye": {
      const page = pages.get(tabId);
      if (page && frameId !== 0) page.frames.delete(frameId);
      return;
    }
    case "odb-user-interaction": {
      const page = pages.get(tabId);
      if (page) clearNumbers(tabId, page);
      return;
    }
    case "odb-editor-state": {
      const page = getPage(tabId);
      if (msg.active) {
        const wasPendingOff = !!page.deactivateTimer;
        clearTimeout(page.deactivateTimer);
        page.deactivateTimer = null;
        if (page.editorFrameId === frameId && page.editorId === msg.editorId) return;
        const switching = !!page.editorId || wasPendingOff;
        page.editorFrameId = frameId;
        page.editorId = msg.editorId;
        page.editorNatText = !!msg.natText;
        page.lastEditor = { frameId, editorId: msg.editorId, at: Date.now() };
        page.url = sender.tab.url || page.url;
        if (switching && page.lastReportedNatText === page.editorNatText) {
          // field replaced (e.g. Miro re-render) or moved: Dragon keeps dictating, no off/on
          log("editor replaced:", page.editorId);
          return;
        }
        page.lastReportedNatText = page.editorNatText;
        request(tabId, "setDictationActive", { active: true, useNatText: page.editorNatText });
        request(tabId, "setActiveURL", { url: sender.url || page.url });
        request(tabId, "onUserInteraction", { jsonData: JSON.stringify({ type: "activateEditor" }) });
      } else if (page.editorFrameId === frameId && page.editorId === msg.editorId) {
        clearTimeout(page.deactivateTimer);
        page.deactivateTimer = setTimeout(() => {
          page.deactivateTimer = null;
          page.lastEditor = { frameId, editorId: msg.editorId, at: Date.now() };
          page.editorFrameId = null;
          page.editorId = "";
          page.editorNatText = false;
          page.lastReportedNatText = null;
          request(tabId, "setDictationActive", { active: false, useNatText: false });
        }, DEACTIVATE_DELAY_MS);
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
