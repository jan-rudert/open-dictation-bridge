/*
 * Open Dictation Bridge – rich text editor support (contenteditable)
 * Full Text Control for formatted editors such as Miro's sticky notes or webmail.
 *
 * The editor's DOM is flattened into one string (Windows line endings for line and
 * block breaks) with a map from every string position back to a DOM position.
 * Changes are made through the browser's editing commands so that the page's own
 * editor sees them as user input.
 *
 * SPDX-License-Identifier: MIT
 */
"use strict";

(function (root) {
  const ODB = root.ODB = root.ODB || {};
  if (ODB.richtext) return;

  const IS_WINDOWS = /^Win/i.test((root.navigator && root.navigator.platform) || "Win");
  const EOL = IS_WINDOWS ? "\r\n" : "\n";

  const BLOCK_TAGS = new Set(["ADDRESS", "ARTICLE", "ASIDE", "BLOCKQUOTE", "DD", "DIV", "DL", "DT",
    "FIELDSET", "FIGCAPTION", "FIGURE", "FOOTER", "FORM", "H1", "H2", "H3", "H4", "H5", "H6",
    "HEADER", "HR", "LI", "MAIN", "NAV", "OL", "P", "PRE", "SECTION", "TABLE", "TBODY", "TD",
    "TH", "THEAD", "TR", "UL"]);
  const SKIP_TAGS = new Set(["SCRIPT", "STYLE", "TEMPLATE", "NOSCRIPT", "IMG", "SVG", "CANVAS",
    "VIDEO", "AUDIO", "IFRAME", "OBJECT", "INPUT", "TEXTAREA", "SELECT", "BUTTON"]);

  /** Hosts where formatted editing is not reliable: simple dictation mode instead. */
  // Word Online (officeapps) is tried with Full Text Control since 0.5.2: its editing div accepts execCommand.
  const NATTEXT_HOSTS = ["docs.google.com"];

  function hostMatches(hostname, list) {
    return list.some(h => hostname === h || hostname.endsWith("." + h));
  }

  /** The outermost editable element containing el (the "editing host"). */
  function editingHost(el) {
    const doc = el.ownerDocument;
    if (doc.designMode === "on") return doc.body;
    let h = el;
    while (h.parentElement && h.parentElement.isContentEditable) h = h.parentElement;
    return h;
  }

  function isEditable(el) {
    return !!el && el.nodeType === 1 && (el.isContentEditable || el.ownerDocument.designMode === "on");
  }

  /** Full Text Control is offered unless the site is known to need simple dictation. */
  function supportsFullText(el) {
    const loc = el.ownerDocument.location;
    return !hostMatches((loc && loc.hostname) || "", NATTEXT_HOSTS);
  }

  // ---------------------------------------------------------------------------
  // Flattening

  function isBlock(el, win) {
    if (BLOCK_TAGS.has(el.tagName)) return true;
    try {
      const d = win.getComputedStyle(el).display;
      return d === "block" || d === "list-item" || d === "flex" || d === "grid" ||
             d === "table" || d === "table-row" || d === "flow-root";
    } catch (e) {
      return false;
    }
  }

  function isHidden(el, win) {
    try {
      return win.getComputedStyle(el).display === "none";
    } catch (e) {
      return false;
    }
  }

  function childIndex(node) {
    let i = 0;
    for (let n = node.previousSibling; n; n = n.previousSibling) i++;
    return i;
  }

  /** A <br> that only keeps an otherwise empty line open (e.g. <p><br></p>) adds no text. */
  function isPlaceholderBr(br, win) {
    let n = br;
    while (n) {
      for (let s = n.nextSibling; s; s = s.nextSibling) {
        if (s.nodeType === 3 && s.data.replace(/[\n\r\t ]/g, "").length) return false;
        if (s.nodeType === 1) {
          if (isBlock(s, win)) return true;
          if (s.tagName === "BR" || (s.textContent || "").trim().length) return false;
        }
      }
      const p = n.parentNode;
      if (!p || p.nodeType !== 1 || isBlock(p, win) || p.isContentEditable === false) return true;
      n = p;
    }
    return true;
  }

  /**
   * Flatten the editor. Returns { text, points, starts, ends }:
   *   points[i] = DOM position {node, offset} just before character i (points[text.length] = end)
   *   starts / ends: node -> string index where the node begins / ends
   */
  // Word Online marks every paragraph end with an invisible <span class="EOP">&nbsp;</span>.
  function isEndOfParagraphMark(el) {
    return !!(el.classList && el.classList.contains("EOP"));
  }

  function flatten(rootEl) {
    const win = rootEl.ownerDocument.defaultView;
    let text = "";
    const points = [];
    const starts = new Map();
    const ends = new Map();
    let last = { node: rootEl, offset: 0 };
    let pendingBreak = false;

    function flushBreak() {
      if (pendingBreak && text.length && !text.endsWith(EOL)) {
        for (let i = 0; i < EOL.length; i++) points.push(last);
        text += EOL;
      }
      pendingBreak = false;
    }

    function visit(node) {
      if (node.nodeType === 3) {
        const data = node.data;
        let pre = false;
        try {
          const ws = win.getComputedStyle(node.parentElement).whiteSpace;
          pre = ws.startsWith("pre") || ws === "break-spaces";
        } catch (e) { /* detached */ }
        if (!pre && /^[\s]*$/.test(data) && /[\n\r]/.test(data)) {
          // formatting whitespace between tags: not part of the visible text
          starts.set(node, text.length);
          ends.set(node, text.length);
          return;
        }
        if (data.length) flushBreak();
        starts.set(node, text.length);
        for (let i = 0; i < data.length; i++) {
          let ch = data[i];
          if (ch === "\u00A0") ch = " ";
          else if (!pre && (ch === "\n" || ch === "\r" || ch === "\t")) ch = " ";
          text += ch;
          points.push({ node, offset: i });
        }
        ends.set(node, text.length);
        if (data.length) last = { node, offset: data.length };
        return;
      }
      if (node.nodeType !== 1) return;
      const el = node;
      if (el !== rootEl && (SKIP_TAGS.has(el.tagName) || isHidden(el, win) || isEndOfParagraphMark(el))) {
        starts.set(el, text.length);
        ends.set(el, text.length);
        return;
      }
      const block = el !== rootEl && isBlock(el, win);
      if (block) pendingBreak = true;

      if (el.tagName === "BR") {
        const parent = el.parentNode;
        const idx = childIndex(el);
        if (!isPlaceholderBr(el, win)) {
          flushBreak();
          starts.set(el, text.length);
          const before = { node: parent, offset: idx };
          for (let i = 0; i < EOL.length; i++) points.push(before);
          text += EOL;
        } else {
          starts.set(el, text.length);
        }
        ends.set(el, text.length);
        last = { node: parent, offset: idx + 1 };
        return;
      }

      if (block) flushBreak();
      starts.set(el, text.length);
      if (!el.firstChild && el !== rootEl) last = { node: el, offset: 0 };
      for (let c = el.firstChild; c; c = c.nextSibling) visit(c);
      ends.set(el, text.length);
      if (block) pendingBreak = true;
    }

    visit(rootEl);
    if (!points.length) last = { node: rootEl, offset: 0 };
    points.push(last);
    return { text, points, starts, ends };
  }

  /** DOM position -> string index */
  function indexOf(flat, rootEl, node, offset) {
    if (!node || !rootEl.contains(node)) return flat.text.length;
    if (node.nodeType === 3) {
      if (!flat.starts.has(node)) return flat.text.length;
      const s = flat.starts.get(node), e = flat.ends.get(node);
      return Math.min(s + offset, e);
    }
    if (offset < node.childNodes.length) {
      const child = node.childNodes[offset];
      if (flat.starts.has(child)) return flat.starts.get(child);
    }
    return flat.ends.has(node) ? flat.ends.get(node) : flat.text.length;
  }

  function pointAt(flat, index) {
    const i = Math.max(0, Math.min(index, flat.points.length - 1));
    return flat.points[i];
  }

  function selectionOf(rootEl) {
    const doc = rootEl.ownerDocument;
    const rootNode = rootEl.getRootNode();
    return (rootNode && typeof rootNode.getSelection === "function" ? rootNode.getSelection() : null) ||
           doc.getSelection();
  }

  function setSelection(rootEl, flat, start, end) {
    const sel = selectionOf(rootEl);
    const a = pointAt(flat, start), b = pointAt(flat, end);
    const range = rootEl.ownerDocument.createRange();
    range.setStart(a.node, a.offset);
    range.setEnd(b.node, b.offset);
    sel.removeAllRanges();
    sel.addRange(range);
    return range;
  }

  // ---------------------------------------------------------------------------
  // Full Text Control calls

  function getChanges(el) {
    const rootEl = editingHost(el);
    const flat = flatten(rootEl);
    let s = 0, e = 0;
    const sel = selectionOf(rootEl);
    if (sel && sel.rangeCount) {
      const r = sel.getRangeAt(0);
      s = indexOf(flat, rootEl, r.startContainer, r.startOffset);
      e = indexOf(flat, rootEl, r.endContainer, r.endOffset);
      if (e < s) { const t = s; s = e; e = t; }
    } else {
      s = e = flat.text.length;
    }
    return { text: flat.text, selStart: s, selLength: e - s, visibleStart: 0, visibleLength: -1 };
  }

  function insertManually(rootEl, text) {
    const doc = rootEl.ownerDocument;
    const sel = selectionOf(rootEl);
    if (!sel || !sel.rangeCount) return;
    const range = sel.getRangeAt(0);
    range.deleteContents();
    let lastNode = null;
    if (text) {
      const frag = doc.createDocumentFragment();
      text.split("\n").forEach((part, i) => {
        if (i) frag.appendChild(lastNode = doc.createElement("br"));
        if (part) frag.appendChild(lastNode = doc.createTextNode(part));
      });
      range.insertNode(frag);
    }
    const after = doc.createRange();
    if (lastNode) after.setStartAfter(lastNode); else after.setStart(range.startContainer, range.startOffset);
    after.collapse(true);
    sel.removeAllRanges();
    sel.addRange(after);
    const Ev = doc.defaultView.InputEvent || doc.defaultView.Event;
    rootEl.dispatchEvent(new Ev("input", { bubbles: true, inputType: text ? "insertText" : "deleteContentBackward", data: text || null }));
  }

  // Last path taken by replaceSelection (shown by the field diagnosis).
  let lastPath = "";

  function replaceSelection(rootEl, text) {
    const doc = rootEl.ownerDocument;
    const sel = selectionOf(rootEl);
    const hasRange = !!(sel && sel.rangeCount && !sel.getRangeAt(0).collapsed);
    const steps = [];
    let ok = true;
    try {
      // Replace in two steps: delete the selected text, then insert at the caret.
      // Word Online reverts a one-step replacement of a selection, but accepts both steps.
      if (hasRange) {
        const d = doc.execCommand("delete", false);
        steps.push("delete:" + d);
        ok = d;
      }
      if (ok && text) {
        const i = doc.execCommand("insertText", false, text);
        steps.push("insertText:" + i);
        ok = i;
      }
    } catch (e) {
      steps.push("error:" + (e && e.message));
      ok = false;
    }
    if (!ok) { insertManually(rootEl, text); steps.push("manual"); }
    lastPath = steps.join(" ") || "nothing";
  }

  function makeChanges(el, args) {
    args = args || {};
    const rootEl = editingHost(el);
    const text = String(args.text || "").replace(/\r\n/g, "\n").replace(/\r/g, "\n");
    const blockStart = args.blockStart | 0;
    const blockLength = args.blockLength | 0;
    const selStart = args.selStart | 0;
    const selLength = args.selLength | 0;
    lastPath = "selection only";

    if (blockLength !== 0 || text.length) {
      const flat = flatten(rootEl);
      setSelection(rootEl, flat, blockStart, blockStart + Math.max(0, blockLength));
      replaceSelection(rootEl, text);
    }

    const flat2 = flatten(rootEl);
    setSelection(rootEl, flat2, selStart, selStart + Math.max(0, selLength));

    if (args.formatCommand) {
      try { rootEl.ownerDocument.execCommand(String(args.formatCommand), false, null); } catch (e) { /* unsupported */ }
    }
    return null;
  }

  function getCharacterRectangle(el, args) {
    const rootEl = editingHost(el);
    const doc = rootEl.ownerDocument;
    const win = doc.defaultView;
    const dpr = win.devicePixelRatio || 1;
    const flat = flatten(rootEl);
    const index = Math.max(0, Math.min((args && args.position) | 0, flat.text.length));
    const p = pointAt(flat, index);

    let rect = null;
    try {
      const range = doc.createRange();
      if (p.node.nodeType === 3 && p.offset < p.node.data.length) {
        range.setStart(p.node, p.offset);
        range.setEnd(p.node, p.offset + 1);
      } else {
        range.setStart(p.node, p.offset);
        range.collapse(true);
      }
      const rects = range.getClientRects ? range.getClientRects() : [];
      if (rects.length) rect = rects[0];
      else if (range.getBoundingClientRect) {
        const b = range.getBoundingClientRect();
        if (b && (b.width || b.height)) rect = b;
      }
    } catch (e) { /* fall back to the element box */ }
    if (!rect) {
      const host = p.node.nodeType === 1 ? p.node : p.node.parentElement || rootEl;
      rect = host.getBoundingClientRect();
    }

    const left = Math.floor(rect.left * dpr);
    const top = Math.floor(rect.top * dpr);
    const out = { left, top, right: left + 1, bottom: top + 1 };
    if (typeof win.mozInnerScreenX === "number") {
      out.leftOffset = Math.floor(win.mozInnerScreenX * dpr);
      out.topOffset = Math.floor(win.mozInnerScreenY * dpr);
    }
    return out;
  }

  function getLineParagraphTerminators() {
    return { Line: EOL, Paragraph: EOL + EOL };
  }

  ODB.richtext = {
    EOL,
    isEditable,
    supportsFullText,
    editingHost,
    getChanges,
    makeChanges,
    getCharacterRectangle,
    getLineParagraphTerminators,
    _flatten: flatten,
    _lastPath: () => lastPath,
    _setSelection: setSelection,
    _pointAt: pointAt
  };
})(typeof window !== "undefined" ? window : globalThis);
