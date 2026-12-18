/*
 * Open Dictation Bridge – plain text editor support (<input>, <textarea>)
 * Implements the Full Text Control calls for simple fields.
 * Text exchanged with Dragon uses Windows line endings; fields use "\n".
 *
 * SPDX-License-Identifier: MIT
 */
"use strict";

(function (root) {
  const ODB = root.ODB = root.ODB || {};
  if (ODB.plaintext) return;

  const IS_WINDOWS = /^Win/i.test((root.navigator && root.navigator.platform) || "Win");
  const EOL = IS_WINDOWS ? "\r\n" : "\n";

  const INPUT_TYPES = new Set(["", "text", "search", "email", "url", "tel", "password", "number"]);

  function inputType(el) {
    return (el.getAttribute("type") || "").toLowerCase();
  }

  /** Is this element a text field we handle? */
  function isSupported(el) {
    if (!el || el.nodeType !== 1) return false;
    const tag = el.tagName;
    if (tag === "TEXTAREA") return !el.readOnly && !el.disabled;
    if (tag === "INPUT") return INPUT_TYPES.has(inputType(el)) && !el.readOnly && !el.disabled;
    return false;
  }

  function hasSelectionApi(el) {
    try {
      return typeof el.selectionStart === "number";
    } catch (e) {
      return false;
    }
  }

  function isPrivate(el) {
    return el.tagName === "INPUT" && inputType(el) === "password";
  }

  // ---- line-ending aware offset conversion --------------------------------

  /** Field offset ("\n") -> Dragon offset (EOL). */
  function toDragonOffset(value, index) {
    if (EOL.length === 1) return index;
    let extra = 0;
    const end = Math.min(index, value.length);
    for (let i = 0; i < end; i++) if (value.charCodeAt(i) === 10) extra++;
    return index + extra * (EOL.length - 1);
  }

  /** Dragon offset (EOL) -> field offset ("\n"). */
  function toFieldOffset(value, index) {
    if (EOL.length === 1) return Math.min(index, value.length);
    let pos = 0;
    for (let i = 0; i < value.length; i++) {
      if (pos >= index) return i;
      pos += value.charCodeAt(i) === 10 ? EOL.length : 1;
    }
    return value.length;
  }

  function toDragonText(value) {
    return EOL === "\n" ? value : value.replace(/\n/g, EOL);
  }

  function fromDragonText(text) {
    return String(text || "").replace(/\r\n/g, "\n").replace(/\r/g, "\n");
  }

  // ---- editing -------------------------------------------------------------

  /**
   * Replace [start, end) with text, preferring the browser's own editing command so that
   * undo works and web frameworks (React, Angular …) notice the change.
   */
  function replaceRange(el, start, end, text) {
    const doc = el.ownerDocument;
    const before = el.value;
    const expected = before.slice(0, start) + text + before.slice(end);

    el.setSelectionRange(start, end);
    let done = false;
    try {
      done = text.length
        ? doc.execCommand("insertText", false, text)
        : (start !== end ? doc.execCommand("delete", false) : true);
    } catch (e) {
      done = false;
    }
    if (done && el.value === expected) return;
    if (done && el.value !== before) return; // page filtered the input (maxlength, masks) – accept

    // Fallback: direct manipulation plus synthetic input event
    el.setRangeText(text, start, end, "end");
    el.dispatchEvent(new (doc.defaultView.InputEvent || Event)("input", {
      bubbles: true, inputType: text ? "insertText" : "deleteContentBackward", data: text || null
    }));
  }

  function appendWithoutSelectionApi(el, text) {
    const doc = el.ownerDocument;
    let done = false;
    try {
      done = doc.execCommand("insertText", false, text);
    } catch (e) {
      done = false;
    }
    if (!done) {
      el.value = el.value + text;
      el.dispatchEvent(new Event("input", { bubbles: true }));
    }
  }

  // ---- Full Text Control calls ---------------------------------------------

  function getChanges(el) {
    if (!hasSelectionApi(el) || isPrivate(el)) {
      return { text: "", selStart: 0, selLength: 0, visibleStart: 0, visibleLength: 0 };
    }
    const value = el.value;
    const s = toDragonOffset(value, el.selectionStart);
    const e = toDragonOffset(value, el.selectionEnd);
    return {
      text: toDragonText(value),
      selStart: s,
      selLength: e - s,
      visibleStart: 0,
      visibleLength: -1
    };
  }

  function makeChanges(el, args) {
    args = args || {};
    const text = fromDragonText(args.text);
    const blockStart = args.blockStart | 0;
    const blockLength = args.blockLength | 0;
    const selStart = args.selStart | 0;
    const selLength = args.selLength | 0;

    if (!hasSelectionApi(el) || isPrivate(el)) {
      // email / number / password: we never exposed the content, so only append
      if (text) {
        if (isPrivate(el) && hasSelectionApi(el)) {
          replaceRange(el, el.selectionStart, el.selectionEnd, text);
        } else {
          appendWithoutSelectionApi(el, text);
        }
      }
      return null;
    }

    if (blockLength !== 0 || text.length) {
      const value = el.value;
      const a = toFieldOffset(value, blockStart);
      const b = toFieldOffset(value, blockStart + blockLength);
      replaceRange(el, a, Math.max(a, b), text);
    }

    const value = el.value;
    const ss = toFieldOffset(value, selStart);
    const se = toFieldOffset(value, selStart + selLength);
    el.setSelectionRange(ss, Math.max(ss, se));
    scrollCaretIntoView(el, ss);
    return null;
  }

  function getLineParagraphTerminators() {
    return { Line: EOL, Paragraph: EOL + EOL };
  }

  // ---- geometry --------------------------------------------------------------

  const MIRROR_PROPS = [
    "boxSizing", "width", "height", "overflowX", "overflowY",
    "borderTopWidth", "borderRightWidth", "borderBottomWidth", "borderLeftWidth", "borderStyle",
    "paddingTop", "paddingRight", "paddingBottom", "paddingLeft",
    "fontStyle", "fontVariant", "fontWeight", "fontStretch", "fontSize", "fontSizeAdjust",
    "lineHeight", "fontFamily", "textAlign", "textTransform", "textIndent",
    "letterSpacing", "wordSpacing", "tabSize", "direction"
  ];

  /** Caret position for a field offset, relative to the frame's viewport (CSS px). */
  function caretViewportPoint(el, index) {
    const doc = el.ownerDocument;
    const win = doc.defaultView;
    const cs = win.getComputedStyle(el);
    const mirror = doc.createElement("div");
    const ms = mirror.style;
    for (const p of MIRROR_PROPS) ms[p] = cs[p];
    ms.position = "absolute";
    ms.visibility = "hidden";
    ms.top = "0";
    ms.left = "-99999px";
    ms.overflow = "hidden";
    if (el.tagName === "TEXTAREA") {
      ms.whiteSpace = "pre-wrap";
      ms.overflowWrap = "break-word";
    } else {
      ms.whiteSpace = "pre";
    }

    const value = el.value;
    mirror.textContent = value.substring(0, index);
    const marker = doc.createElement("span");
    marker.textContent = value.substring(index) || "\u200b";
    mirror.appendChild(marker);
    (doc.body || doc.documentElement).appendChild(mirror);

    const left = marker.offsetLeft + parseFloat(cs.borderLeftWidth || 0);
    const top = marker.offsetTop + parseFloat(cs.borderTopWidth || 0);
    let lineHeight = parseFloat(cs.lineHeight);
    if (!isFinite(lineHeight)) lineHeight = parseFloat(cs.fontSize) * 1.2;
    mirror.remove();

    const r = el.getBoundingClientRect();
    return {
      left: r.left + left - el.scrollLeft,
      top: r.top + top - el.scrollTop,
      lineHeight
    };
  }

  function getCharacterRectangle(el, args) {
    const win = el.ownerDocument.defaultView;
    const dpr = win.devicePixelRatio || 1;
    let index = 0;
    if (hasSelectionApi(el) && !isPrivate(el)) {
      index = toFieldOffset(el.value, (args && args.position) | 0);
    }
    const p = caretViewportPoint(el, index);
    const left = Math.floor(p.left * dpr);
    const top = Math.floor(p.top * dpr);
    const rect = { left, top, right: left + 1, bottom: top + 1 };
    if (typeof win.mozInnerScreenX === "number") {
      rect.leftOffset = Math.floor(win.mozInnerScreenX * dpr);
      rect.topOffset = Math.floor(win.mozInnerScreenY * dpr);
    }
    return rect;
  }

  function scrollCaretIntoView(el, index) {
    try {
      const p = caretViewportPoint(el, index);
      const r = el.getBoundingClientRect();
      const margin = 20;
      if (p.left > r.right - margin) el.scrollLeft += p.left - r.right + margin * 2;
      else if (p.left < r.left + margin) el.scrollLeft -= r.left - p.left + margin * 2;
      if (p.top + p.lineHeight > r.bottom) el.scrollTop += p.top + p.lineHeight - r.bottom + margin;
      else if (p.top < r.top) el.scrollTop -= r.top - p.top + margin;
    } catch (e) { /* cosmetic only */ }
  }

  ODB.plaintext = {
    EOL,
    isSupported,
    getChanges,
    makeChanges,
    getCharacterRectangle,
    getLineParagraphTerminators,
    _toDragonOffset: toDragonOffset,
    _toFieldOffset: toFieldOffset
  };
})(typeof window !== "undefined" ? window : globalThis);
