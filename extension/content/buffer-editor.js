/*
 * Open Dictation Bridge - buffer mode for editors that draw their text (Google Docs).
 *
 * The editor's text cannot be read, so Dragon gets a buffer: the text dictated since the user
 * last clicked or typed. Dragon's changes are applied at the editor's own caret with synthetic
 * key presses (the editor accepts those): characters, Backspace, Enter, arrow keys.
 * Line breaks in the buffer are CRLF like everywhere else; in the editor one break = one Enter.
 */
(function (global) {
  "use strict";
  const ODB = global.ODB = global.ODB || {};

  const BUFFER_HOSTS = ["docs.google.com"];
  const EOL = "\r\n";

  function hostMatches(hostname, list) {
    return list.some(h => hostname === h || hostname.endsWith("." + h));
  }

  /** The hidden text-input field of Google Docs (contenteditable inside its input iframe). */
  function isSupported(el) {
    if (!el || el.nodeType !== 1 || !el.isContentEditable) return false;
    const loc = el.ownerDocument.location;
    return hostMatches((loc && loc.hostname) || "", BUFFER_HOSTS);
  }

  // --- buffer state (one field per frame) -------------------------------------------------
  let buf = "";            // Dragon's view of the text, CRLF line ends
  let selStart = 0, selLength = 0;
  let caret = 0;           // where the editor's real caret is, as an index into buf
  let lastPath = "";

  function reset() { buf = ""; selStart = selLength = caret = 0; }

  // The user clicked or typed: the buffer no longer describes the caret's surroundings.
  // Only a click or a key that moves the caret or edits around it invalidates the buffer.
  // Other real keys (Dragon presses Escape, Shift, Ctrl… for its own commands) do not;
  // characters the user types are added to the buffer at the caret.
  const RESET_KEYS = new Set(["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown", "Home", "End",
    "PageUp", "PageDown", "Enter", "Backspace", "Delete", "Tab"]);
  function watch(doc) {
    try {
      doc.addEventListener("mousedown", e => { if (e.isTrusted) { reset(); lastReset = "click"; } }, true);
      doc.addEventListener("keydown", e => {
        if (!e.isTrusted) return;
        if (RESET_KEYS.has(e.key) || ((e.ctrlKey || e.metaKey) && /^[axvzy]$/i.test(e.key))) {
          reset(); lastReset = "key " + e.key;
        }
      }, true);
      doc.addEventListener("keypress", e => {
        if (!e.isTrusted || !e.charCode || e.ctrlKey || e.metaKey || e.altKey) return;
        const ch = String.fromCharCode(e.charCode);
        buf = buf.slice(0, caret) + ch + buf.slice(caret);
        caret++; selStart = caret; selLength = 0;
      }, true);
    } catch (e) { /* not accessible */ }
  }
  let lastReset = "";
  if (typeof document !== "undefined") {
    watch(document);
    try { if (global.parent && global.parent !== global) watch(global.parent.document); } catch (e) { /* cross-origin */ }
  }

  // --- key presses ---------------------------------------------------------------------------
  const KEYS = {
    Backspace: 8, Enter: 13, ArrowLeft: 37, ArrowRight: 39
  };

  function keyCodeFor(ch) {
    if (/^[a-z]$/i.test(ch)) return ch.toUpperCase().charCodeAt(0);
    if (/^[0-9]$/.test(ch)) return ch.charCodeAt(0);
    if (ch === " ") return 32;
    return 0;   // never a code that means a special key (e.g. 93 = context menu)
  }

  function fire(target, type, init) {
    const win = target.ownerDocument.defaultView;
    return target.dispatchEvent(new win.KeyboardEvent(type, Object.assign(
      { bubbles: true, cancelable: true, composed: true, view: win }, init)));
  }

  function typeChar(target, ch) {
    const code = ch.charCodeAt(0);
    const kc = keyCodeFor(ch);
    fire(target, "keydown", { key: ch, keyCode: kc, which: kc });
    fire(target, "keypress", { key: ch, char: ch, charCode: code, keyCode: code, which: code });
    fire(target, "keyup", { key: ch, keyCode: kc, which: kc });
  }

  // Like real Firefox: no keypress for arrows and Backspace (a keypress with code 37 would be
  // read as "%"); Enter gets a keypress with keyCode and charCode 13.
  function pressKey(target, name, times) {
    const kc = KEYS[name];
    for (let i = 0; i < times; i++) {
      fire(target, "keydown", { key: name, code: name, keyCode: kc, which: kc });
      if (name === "Enter") fire(target, "keypress", { key: name, code: name, keyCode: 13, which: 13, charCode: 13 });
      fire(target, "keyup", { key: name, code: name, keyCode: kc, which: kc });
    }
  }

  // number of editor steps between two buffer indexes (CRLF = one step)
  const steps = (a, b) => buf.slice(Math.min(a, b), Math.max(a, b)).replace(/\r\n/g, "\n").length;

  function moveCaret(target, to) {
    if (to < caret) pressKey(target, "ArrowLeft", steps(to, caret));
    else if (to > caret) pressKey(target, "ArrowRight", steps(caret, to));
    caret = to;
  }

  // --- Full Text Control calls -----------------------------------------------------------------

  function getChanges() {
    return { text: buf, selStart, selLength, visibleStart: 0, visibleLength: -1 };
  }

  function makeChanges(el, args) {
    args = args || {};
    const text = String(args.text || "").replace(/\r\n/g, "\n").replace(/\r/g, "\n");
    const start = Math.max(0, Math.min(args.blockStart | 0, buf.length));
    const end = Math.max(start, Math.min(start + Math.max(0, args.blockLength | 0), buf.length));
    const log = [];
    if (end > start || text) {
      moveCaret(el, end);
      const del = steps(start, end);
      if (del) { pressKey(el, "Backspace", del); log.push("bs x" + del); }
      for (const ch of text) {
        if (ch === "\n") pressKey(el, "Enter", 1);
        else typeChar(el, ch);
      }
      if (text) log.push("typed " + text.length);
      const inserted = text.replace(/\n/g, EOL);
      buf = buf.slice(0, start) + inserted + buf.slice(end);
      caret = start + inserted.length;
    }
    selStart = Math.max(0, Math.min(args.selStart | 0, buf.length));
    selLength = Math.max(0, Math.min(args.selLength | 0, buf.length - selStart));
    // a selection cannot be shown in the editor; only a plain caret is moved there
    if (!selLength && selStart !== caret) { moveCaret(el, selStart); log.push("caret->" + selStart); }
    lastPath = log.join(" ") || "selection only";
    return null;
  }

  function getCharacterRectangle(el) {
    const win = el.ownerDocument.defaultView;
    const dpr = win.devicePixelRatio || 1;
    // the field is off-screen; report the top-left of the visible page area instead
    const left = 40 * dpr, top = 120 * dpr;
    const rect = { left, top, right: left + 1, bottom: top + 1 };
    let w = win;
    try { while (w.parent && w.parent !== w) w = w.parent; } catch (e) { /* cross-origin */ }
    if (typeof w.mozInnerScreenX === "number") {
      rect.leftOffset = Math.floor(w.mozInnerScreenX * dpr);
      rect.topOffset = Math.floor(w.mozInnerScreenY * dpr);
    }
    return rect;
  }

  function getLineParagraphTerminators() {
    return { Line: EOL, Paragraph: EOL + EOL };
  }

  ODB.buffer = {
    isSupported,
    getChanges,
    makeChanges,
    getCharacterRectangle,
    getLineParagraphTerminators,
    _reset: reset,
    _state: () => ({ buf, selStart, selLength, caret }),
    _lastPath: () => lastPath + (lastReset ? " (Puffer zuletzt geleert: " + lastReset + ")" : "")
  };
})(typeof window !== "undefined" ? window : globalThis);
