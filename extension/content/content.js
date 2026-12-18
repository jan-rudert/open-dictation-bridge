/*
 * Open Dictation Bridge – content script (runs in every frame)
 * Reports which text field has focus and executes Dragon's editing calls on it.
 *
 * SPDX-License-Identifier: MIT
 */
"use strict";

(function () {
  if (window.__odbInitialized) return;
  window.__odbInitialized = true;

  const ODB = window.ODB;
  const isTop = window.top === window.self;
  const editorIds = new WeakMap();
  let current = null;       // element currently reported as active editor
  let blurTimer = null;

  function send(msg) {
    browser.runtime.sendMessage(msg).catch(() => { /* background restarting */ });
  }

  function editorIdFor(el) {
    let id = editorIds.get(el);
    if (!id) {
      id = "odb-" + Math.random().toString(36).slice(2, 10);
      editorIds.set(el, id);
    }
    return id;
  }

  /** document.activeElement, descending into open shadow roots */
  function deepActiveElement() {
    let el = document.activeElement;
    while (el && el.shadowRoot && el.shadowRoot.activeElement) el = el.shadowRoot.activeElement;
    return el;
  }

  function findEditor() {
    const el = deepActiveElement();
    if (el && ODB.plaintext.isSupported(el)) return el;
    return null;
  }

  function activate(el) {
    if (current === el) return;
    if (current) deactivate();
    current = el;
    send({ type: "odb-editor-state", active: true, editorId: editorIdFor(el) });
  }

  function deactivate() {
    if (!current) return;
    const id = editorIdFor(current);
    current = null;
    send({ type: "odb-editor-state", active: false, editorId: id });
  }

  function refresh() {
    const el = findEditor();
    if (el) activate(el);
    else deactivate();
  }

  document.addEventListener("focusin", () => {
    clearTimeout(blurTimer);
    refresh();
  }, true);

  document.addEventListener("focusout", () => {
    // Defer: focus may be moving to another field in this frame.
    clearTimeout(blurTimer);
    blurTimer = setTimeout(refresh, 60);
  }, true);

  // Dragon's editing calls, routed here by the background script
  browser.runtime.onMessage.addListener(msg => {
    if (!msg || msg.type !== "odb-editor") return;
    const el = findEditor();
    if (!el || editorIdFor(el) !== msg.editorId) {
      return Promise.resolve({ error: "editor no longer focused" });
    }
    const fn = ODB.plaintext[msg.fn];
    if (typeof fn !== "function") return Promise.resolve({ error: "unknown call " + msg.fn });
    try {
      return Promise.resolve({ result: fn(el, msg.args) });
    } catch (e) {
      return Promise.resolve({ error: String(e && e.message || e) });
    }
  });

  if (isTop) {
    const hello = () => send({ type: "odb-hello", url: location.href, dpr: window.devicePixelRatio || 1 });
    hello();
    window.addEventListener("pagehide", () => send({ type: "odb-bye" }));
    window.addEventListener("pageshow", ev => {
      if (!ev.persisted) return;   // restored from back/forward cache
      current = null;
      hello();
      refresh();
    });
  }

  // A field may already be focused when the script loads
  if (document.hasFocus()) refresh();
})();
