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
    if (el && ODB.buffer.isSupported(el)) return { el, natText: false, impl: ODB.buffer };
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
    // Google Docs takes the focus away from its hidden input field now and then; that field is
    // the only text target of the document, so it stays reported while it exists.
    else if (current && current.isConnected && ODB.buffer.isSupported(current)) return;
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
        return Promise.resolve(msg.diag ? diagnoseField() : testInsert());
      case "odb-test-replace":
        return replaceProbe();
    }
    if (msg.type !== "odb-editor") return;
    // Use the field that has focus now; it may be a fresh copy of the one Dragon knows
    // (Miro re-creates its text field while editing).
    let ed = findEditor();
    if (!ed && current && current.isConnected) {
      ed = currentNatText ? { el: current, natText: true, impl: null }
        : { el: current, natText: false, impl: ODB.plaintext.isSupported(current) ? ODB.plaintext
            : ODB.buffer.isSupported(current) ? ODB.buffer : ODB.richtext };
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
    const readText = () => {
      if (ed.impl === ODB.buffer) return ODB.buffer._state().buf;
      try { return ed.impl === ODB.richtext ? ODB.richtext._flatten(ODB.richtext.contentRoot(el)).text : (el.value || ""); }
      catch (e) { return "?"; }
    };
    const record = (msg.fn === "getChanges" || msg.fn === "makeChanges") ? {
      t: new Date().toLocaleTimeString(), fn: msg.fn,
      args: msg.fn === "makeChanges" ? JSON.stringify(msg.args) : "",
      before: msg.fn === "makeChanges" ? readText() : undefined
    } : null;
    const done = result => {
      if (record) {
        if (msg.fn === "getChanges") record.result = JSON.stringify(result);
        else {
          record.after = readText();
          if (ed.impl === ODB.richtext) record.path = ODB.richtext._lastPath();
          if (ed.impl === ODB.buffer) record.path = ODB.buffer._lastPath();
          setTimeout(() => { record.later = readText(); }, 1000);
        }
        editHistory.push(record);
        if (editHistory.length > 12) editHistory.shift();
      }
      return { result };
    };
    const fail = e => {
      if (record) { record.error = String(e && e.message || e); editHistory.push(record); }
      return { error: String(e && e.message || e) };
    };
    try {
      const result = fn(el, msg.args);
      if (result && typeof result.then === "function") return result.then(done, fail);
      return Promise.resolve(done(result));
    } catch (e) {
      return Promise.resolve(fail(e));
    }
  });

  // Last editor calls from Dragon, kept in memory only; shown only by the field diagnosis.
  const editHistory = [];

  /**
   * Diagnostics for online word processors: insert a marker text into the focused editable
   * element of this frame by the browser's editing command and report what happened.
   */
  // Field diagnosis (popup button): shows the text as we read it and the field's structure.
  // Contains document text, so it only runs on the user's explicit request and is never logged.
  function diagnoseField() {
    try { return diagnoseFieldInner(); }
    catch (e) { return { frame: location.hostname, error: String(e && e.message || e) }; }
  }
  function diagnoseFieldInner() {
    let el = deepActiveElement();
    let how = "focus";
    if (!el || !(el.isContentEditable || document.designMode === "on")) {
      // No focused editable element: look for the largest editable area in this frame.
      let best = null, bestArea = 0;
      for (const c of document.querySelectorAll("[contenteditable]:not([contenteditable=false])")) {
        if (!c.isContentEditable) continue;
        const r = c.getBoundingClientRect();
        if (r.width * r.height > bestArea) { best = c; bestArea = r.width * r.height; }
      }
      if (!best) return { frame: location.hostname, focused: document.hasFocus(), editable: false };
      el = best; how = "search";
    }
    const host = ODB.richtext.contentRoot(el) || el;
    let flatText = "", sel = null;
    try {
      flatText = ODB.richtext._flatten(host).text;
      const c = ODB.richtext.getChanges(host);
      sel = { start: c.selStart, length: c.selLength };
    } catch (e) { flatText = "error: " + e.message; }
    const lines = [];
    const walk = (node, depth) => {
      if (lines.length >= 200 || depth > 12) return;
      for (const ch of node.childNodes) {
        if (lines.length >= 200) return;
        const pad = "  ".repeat(depth);
        if (ch.nodeType === 3) {
          const t = ch.nodeValue;
          if (t.length) lines.push(pad + "\"" + t.replace(/\u00a0/g, "\u2423").replace(/\n/g, "\\n").slice(0, 60) + "\" (" + t.length + ")");
        } else if (ch.nodeType === 1) {
          const cs = ch.ownerDocument.defaultView.getComputedStyle(ch);
          const r = ch.getBoundingClientRect();
          const flags = [];
          if (cs.display === "none") flags.push("display:none");
          if (cs.visibility === "hidden") flags.push("hidden");
          if (r.width === 0 && r.height === 0) flags.push("0x0");
          if (ch.getAttribute("aria-hidden") === "true") flags.push("aria-hidden");
          if (ch.getAttribute("contenteditable") === "false") flags.push("ce=false");
          const cls = typeof ch.className === "string" && ch.className ? "." + ch.className.trim().split(/\s+/).slice(0, 3).join(".") : "";
          lines.push(pad + "<" + ch.tagName.toLowerCase() + cls + ">" + (flags.length ? " [" + flags.join(",") + "]" : ""));
          walk(ch, depth + 1);
        }
      }
    };
    walk(host, 0);
    // surroundings: where are the other paragraphs? (Word keeps only the current one editable)
    const desc = n => n.tagName.toLowerCase() + (n.id ? "#" + n.id : "") +
      (typeof n.className === "string" && n.className.trim() ? "." + n.className.trim().split(/\s+/).slice(0, 3).join(".") : "");
    const around = [];
    let a = host, depth = 0;
    while (a && a.nodeType === 1 && depth < 10) {
      around.push(desc(a) + "  Kinder:" + a.childElementCount + "  p:" + a.querySelectorAll("p").length +
        "  Textlänge:" + (a.textContent || "").length);
      a = a.parentElement; depth++;
    }
    const count = sel => { try { return document.querySelectorAll(sel).length; } catch (e) { return "?"; } };
    around.push("Dokument gesamt: p=" + count("p") + "  p.Paragraph=" + count("p.Paragraph") +
      "  [class*=Paragraph]=" + count("[class*=Paragraph]") + "  .OutlineElement=" + count(".OutlineElement") +
      "  [contenteditable]=" + count("[contenteditable]") + "  iframe=" + count("iframe") +
      "  Textlänge body=" + (document.body ? document.body.textContent.length : 0));
    // text snippets of paragraph-like elements outside the field (first 8)
    const outside = Array.from(document.querySelectorAll("p, [class*=Paragraph]"))
      .filter(n => !host.contains(n)).slice(0, 8)
      .map(n => desc(n) + ": " + JSON.stringify((n.textContent || "").slice(0, 40)));
    lines.push("--- Umgebung ---", ...around, "--- Absätze außerhalb des Felds ---", ...(outside.length ? outside : ["(keine)"]));
    return {
      frame: location.hostname,
      host: host.tagName.toLowerCase() + (host.id ? "#" + host.id : "") + " (" + how + ")",
      textLength: flatText.length,
      selection: sel,
      text: flatText.replace(/\r\n/g, "\u23ce\n"),
      history: editHistory.map(h => h.t + " " + h.fn +
        (h.args ? "\n  Auftrag: " + h.args : "") +
        (h.result ? "\n  Antwort: " + h.result : "") +
        (h.before !== undefined ? "\n  vorher:  " + JSON.stringify(h.before) : "") +
        (h.path ? "\n  Weg:     " + h.path : "") +
        (h.after !== undefined ? "\n  nachher: " + JSON.stringify(h.after) : "") +
        (h.later !== undefined ? "\n  nach 1 s: " + (h.later === h.after ? "(unverändert)" : JSON.stringify(h.later)) : "") +
        (h.error ? "\n  Fehler: " + h.error : "")).join("\n"),
      structure: lines.join("\n")
    };
  }

  /**
   * Replace test (popup button) for Word Online: needs the words "eins zwei drei" in the
   * document. Tries three ways to make the editor accept a replacement of a selected word,
   * and reports the text 1.5 s after each attempt (Word reverts edits it did not accept).
   */
  async function replaceProbe() {
    const R = ODB.richtext;
    let el = deepActiveElement();
    if (!el || !el.isContentEditable) {
      el = document.querySelector("#WACViewPanel_EditingElement") ||
        Array.from(document.querySelectorAll("[contenteditable]")).find(c => c.isContentEditable);
    }
    if (!el || !el.isContentEditable) return { frame: location.hostname, editable: false };
    let host = R.editingHost(el);
    const win = window, doc = document;
    const sleep = ms => new Promise(r => setTimeout(r, ms));
    // Word may replace its nodes after a change: find the editing field again
    const refreshHost = () => {
      const f = document.querySelector("#WACViewPanel_EditingElement");
      if (f && f.isContentEditable) host = R.editingHost(f);
      else if (!host.isConnected) { const a = deepActiveElement(); if (a && a.isContentEditable) host = R.editingHost(a); }
    };
    const text = () => { refreshHost(); return R._flatten(host).text.replace(/\r\n/g, " | "); };
    const find = word => {
      const flat = R._flatten(host);
      const i = flat.text.indexOf(word);
      return i < 0 ? null : { flat, start: i, end: i + word.length };
    };
    const rectAt = (flat, index) => {
      const p = R._pointAt(flat, index);
      const range = doc.createRange();
      range.setStart(p.node, p.offset); range.collapse(true);
      const rs = range.getClientRects();
      const r = rs.length ? rs[0] : range.getBoundingClientRect();
      return { x: r.left + 1, y: r.top + r.height / 2 };
    };
    const mouse = (type, pt, buttons) => {
      const target = doc.elementFromPoint(pt.x, pt.y) || host;
      const init = { clientX: pt.x, clientY: pt.y, bubbles: true, cancelable: true, composed: true, button: 0, buttons, view: win };
      const P = win.PointerEvent || win.MouseEvent;
      if (type !== "click") target.dispatchEvent(new P(type.replace("mouse", "pointer"), Object.assign({ pointerType: "mouse", isPrimary: true }, init)));
      target.dispatchEvent(new win.MouseEvent(type, init));
    };
    const key = (type, k, code) => host.dispatchEvent(new win.KeyboardEvent(type,
      { key: k, code: k, keyCode: code, which: code, bubbles: true, cancelable: true, composed: true }));
    const out = { frame: location.hostname, start: text(), steps: [] };
    const step = async (name, word, marker, fn) => {
      const f = find(word);
      if (!f) { out.steps.push({ name, result: "Wort \"" + word + "\" nicht gefunden" }); return; }
      let note = "";
      try { note = await fn(f, marker) || ""; } catch (e) { note = "Fehler: " + e.message; }
      const right = text();
      await sleep(1500);
      const later = text();
      out.steps.push({ name, note, direkt: right, nach_1_5s: later,
        ergebnis: later.includes(marker) ? "BLEIBT" : (right.includes(marker) ? "zurückgenommen" : "nicht eingefügt") });
    };
    const clickAt = async (index) => {
      const pt = R._caretPoint(host, R._flatten(host), index);
      mouse("mousedown", pt, 1); mouse("mouseup", pt, 0); mouse("click", pt, 0);
      await sleep(150);
      R._setSelection(host, R._flatten(host), index, index);
    };
    // Paragraph test: at the end of the text, try ways to start a new line, then type a marker.
    // Checked after 5 s (Word re-renders from its own model later than 1 s).
    const paras = () => { refreshHost(); return host.querySelectorAll("p").length; };
    const para = async (name, marker, fn) => {
      try { await paraInner(name, marker, fn); }
      catch (e) { out.steps.push({ name, result: "Fehler: " + e.message }); }
    };
    const paraInner = async (name, marker, fn) => {
      refreshHost();
      const flat = R._flatten(host);
      const end = flat.text.length;
      await clickAt(end);
      const before = paras();
      let note = "";
      try { note = String(fn()); } catch (e) { note = "Fehler: " + e.message; }
      await sleep(150);
      const afterCmd = paras();
      note += " / Absätze: " + before + " -> " + afterCmd;
      refreshHost();
      const flat2 = R._flatten(host);
      await clickAt(flat2.text.length);
      note += " / insert:" + doc.execCommand("insertText", false, marker);
      const right = text();
      await sleep(5000);
      const later = text();
      out.steps.push({ name, note, direkt: right, nach_1_5s: later + "  (Absätze jetzt: " + paras() + ")",
        ergebnis: later.includes(marker) ? (paras() > before ? "BLEIBT, neue Zeile" : "BLEIBT, aber keine neue Zeile") : "zurückgenommen" });
    };
    const enter = () => {
      refreshHost();
      const t = deepActiveElement() || host;
      const init = { key: "Enter", code: "Enter", keyCode: 13, which: 13, bubbles: true, cancelable: true, composed: true };
      t.dispatchEvent(new win.KeyboardEvent("keydown", init));
      const r = t.dispatchEvent(new win.KeyboardEvent("keypress", init));
      t.dispatchEvent(new win.KeyboardEvent("keyup", init));
      return "keypress:" + r;
    };
    await para("G1 Eingabetaste", "[1]", enter);
    await para("G2 Eingabetaste", "[2]", enter);
    out.end = text();
    return out;
  }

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
    const keyDispatch = (target, text) => {
      let ok = true;
      for (const ch of text) {
        const code = ch.charCodeAt(0);
        const init = { key: ch, char: ch, charCode: code, keyCode: code, which: code, bubbles: true, cancelable: true, composed: true };
        target.dispatchEvent(new win.KeyboardEvent("keydown", init));
        ok = target.dispatchEvent(new win.KeyboardEvent("keypress", init)) && ok;
        target.dispatchEvent(new win.KeyboardEvent("keyup", init));
      }
      return ok;
    };
    // [E+] editing command in one piece, then a Shift key press (no character) as a nudge
    attempt("Eplus_execCommand_nudge", () => {
      const r = document.execCommand("insertText", false, " [E+] ");
      const sh = { key: "Shift", code: "ShiftLeft", keyCode: 16, which: 16, bubbles: true, cancelable: true, composed: true };
      el.dispatchEvent(new win.KeyboardEvent("keydown", sh));
      el.dispatchEvent(new win.KeyboardEvent("keyup", sh));
      return r;
    });
    info.fieldAfterEplus = len();
    // [K] individual key presses
    attempt("K_keys", () => keyDispatch(el, " [K] "));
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
