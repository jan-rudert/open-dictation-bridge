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
  let currentNatText = false;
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

  /**
   * Rich editors (contenteditable: Miro, webmail, Google Docs' input frame, Word Online …)
   * are not under Full Text Control yet. For them Dragon is switched to its simple
   * dictation mode ("NatText"), as the vendor extension does.
   */
  function isRichEditor(el) {
    if (!el || el.nodeType !== 1) return false;
    if (el.isContentEditable) return true;
    if (document.designMode === "on") return true;
    const role = (el.getAttribute("role") || "").toLowerCase();
    return role === "textbox" && !el.readOnly;
  }

  function findEditor() {
    const el = deepActiveElement();
    if (el && ODB.plaintext.isSupported(el)) return { el, natText: false, impl: ODB.plaintext };
    if (el && ODB.richtext.isEditable(el)) {
      const host = ODB.richtext.editingHost(el);
      return ODB.richtext.supportsFullText(host)
        ? { el: host, natText: false, impl: ODB.richtext }
        : { el: host, natText: true, impl: null };
    }
    if (el && isRichEditor(el)) return { el, natText: true, impl: null };
    return null;
  }

  function activate(el, natText) {
    if (current === el && currentNatText === natText) return;
    // switching fields: report the new one only; the background script handles the change
    current = el;
    currentNatText = natText;
    send({ type: "odb-editor-state", active: true, editorId: editorIdFor(el), natText });
  }

  function deactivate() {
    if (!current) return;
    const id = editorIdFor(current);
    current = null;
    send({ type: "odb-editor-state", active: false, editorId: id });
  }

  function refresh() {
    const ed = findEditor();
    if (ed) activate(ed.el, ed.natText);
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

  // Messages from the background script
  browser.runtime.onMessage.addListener(msg => {
    if (!msg) return;
    switch (msg.type) {
      case "odb-collect":
        return Promise.resolve(ODB.clickables.collect(msg.strings));
      case "odb-click":
        return Promise.resolve(ODB.clickables.invoke(msg.localId, msg.handleClick));
      case "odb-show-numbers":
        ODB.clickables.showNumbers(msg.labels);
        return Promise.resolve(true);
      case "odb-clear-numbers":
        ODB.clickables.clearNumbers();
        return Promise.resolve(true);
      case "odb-test-insert":
        return Promise.resolve(testInsert());
    }
    if (msg.type !== "odb-editor") return;
    // Use the field that has focus now; it may be a fresh copy of the one Dragon knows
    // (Miro re-creates its text field while editing).
    let ed = findEditor();
    if (!ed && current && current.isConnected) {
      ed = currentNatText ? { el: current, natText: true, impl: null }
        : { el: current, natText: false, impl: ODB.plaintext.isSupported(current) ? ODB.plaintext : ODB.richtext };
    }
    if (!ed) return Promise.resolve({ error: "editor no longer focused", retry: true });
    const el = ed.el;
    if (ed.natText) {
      // simple dictation mode: Dragon types itself; only line ends are answered
      if (msg.fn === "getLineParagraphTerminators") {
        return Promise.resolve({ result: ODB.plaintext.getLineParagraphTerminators() });
      }
      return Promise.resolve({ error: "not available in simple dictation mode" });
    }
    const fn = ed.impl[msg.fn];
    if (typeof fn !== "function") return Promise.resolve({ error: "unknown call " + msg.fn });
    try {
      return Promise.resolve({ result: fn(el, msg.args) });
    } catch (e) {
      return Promise.resolve({ error: String(e && e.message || e) });
    }
  });

  /**
   * Diagnostics for online word processors: insert a marker text into the focused editable
   * element of this frame by the browser's editing command and report what happened.
   */
  function testInsert() {
    const el = deepActiveElement();
    const info = {
      frame: (location.hostname || location.href).slice(0, 60),
      isTop,
      focused: document.hasFocus(),
      tag: el ? el.tagName.toLowerCase() + (el.id ? "#" + el.id : "") +
        (el.className && typeof el.className === "string" ? "." + el.className.split(/\s+/).slice(0, 2).join(".") : "") : null,
      editable: !!el && (el.isContentEditable || document.designMode === "on" ||
        (el.tagName === "TEXTAREA") || (el.tagName === "INPUT")),
      methods: {}
    };
    if (!info.editable) return info;
    const win = window;
    const len = () => (el.isContentEditable || document.designMode === "on" ? (el.textContent || "") : (el.value || "")).length;
    const attempt = (name, fn) => {
      const before = len();
      let r;
      try { r = fn(); } catch (e) { r = "error: " + e.message; }
      info.methods[name] = { returned: r, fieldChanged: len() - before };
    };
    // [P] paste event with clipboard data
    attempt("P_paste", () => {
      const dt = new win.DataTransfer();
      dt.setData("text/plain", " [P] ");
      return el.dispatchEvent(new win.ClipboardEvent("paste", { clipboardData: dt, bubbles: true, cancelable: true }));
    });
    // [K] individual key presses
    attempt("K_keys", () => {
      let ok = true;
      for (const ch of " [K] ") {
        const code = ch.charCodeAt(0);
        const init = { key: ch, char: ch, charCode: code, keyCode: code, which: code, bubbles: true, cancelable: true, composed: true };
        el.dispatchEvent(new win.KeyboardEvent("keydown", init));
        ok = el.dispatchEvent(new win.KeyboardEvent("keypress", init)) && ok;
        el.dispatchEvent(new win.KeyboardEvent("keyup", init));
      }
      return ok;
    });
    // [B] beforeinput / input events
    attempt("B_beforeinput", () => {
      const a = el.dispatchEvent(new win.InputEvent("beforeinput", { inputType: "insertText", data: " [B] ", bubbles: true, cancelable: true, composed: true }));
      el.dispatchEvent(new win.InputEvent("input", { inputType: "insertText", data: " [B] ", bubbles: true, composed: true }));
      return a;
    });
    // [E] browser editing command (first test)
    attempt("E_execCommand", () => document.execCommand("insertText", false, " [E] "));
    return info;
  }

  // Any real mouse / keyboard action cancels shown numbers
  const userInteraction = ev => {
    if (ev.isTrusted && ODB.clickables.hasNumbers()) send({ type: "odb-user-interaction" });
  };
  document.addEventListener("mousedown", userInteraction, true);
  document.addEventListener("keydown", userInteraction, true);

  // Every frame registers itself so the background script can scan all frames
  send({ type: "odb-frame-hello" });
  window.addEventListener("pagehide", () => send({ type: "odb-frame-bye" }));
  window.addEventListener("pageshow", ev => { if (ev.persisted) send({ type: "odb-frame-hello" }); });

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
