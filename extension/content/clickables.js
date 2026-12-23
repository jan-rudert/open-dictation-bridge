/*
 * Open Dictation Bridge – clickable elements ("klick …", "Links anzeigen", "nimm n")
 * Collects visible clickable elements in this frame, names them, clicks them and
 * draws the number labels used for disambiguation.
 *
 * SPDX-License-Identifier: MIT
 */
"use strict";

(function (root) {
  const ODB = root.ODB = root.ODB || {};
  if (ODB.clickables) return;

  const MAX_ITEMS = 1500;
  const MAX_WORDS = 10;
  const TEXT_INPUT_TYPES = new Set(["", "text", "search", "email", "url", "tel", "password", "number"]);

  const SELECTOR = [
    "a[href]", "area[href]", "button", "summary", "select", "textarea",
    "input:not([type=hidden])",
    "[role=button]", "[role=link]", "[role=tab]", "[role=menuitem]", "[role=menuitemcheckbox]",
    "[role=menuitemradio]", "[role=checkbox]", "[role=radio]", "[role=switch]", "[role=option]",
    "[role=treeitem]", "[role=combobox]", "[role=textbox]",
    "[onclick]", "[contenteditable=''], [contenteditable=true]"
  ].join(",");

  /** localId -> element, rebuilt on every collect() */
  let elementsById = new Map();
  let nextLocalId = 1;

  // ---------------------------------------------------------------------------
  // Names

  /** Reduce a label to something Dragon can say: letters, digits, space, "." and "@". */
  function safePhrase(raw) {
    if (!raw) return "";
    let t = String(raw)
      .replace(/ & /g, " und ")
      .replace(/[\u00A0\s]+/g, " ")
      .replace(/[-|_\[\]\/\\:;,!?()"'«»„“”‚‘’…•·+*=<>#~^]/g, " ")
      .replace(/[^\p{L}\p{N} .@]/gu, "")
      .replace(/ +/g, " ")
      .trim();
    const words = t.split(" ");
    if (words.length > MAX_WORDS) t = words.slice(0, MAX_WORDS).join(" ");
    return t;
  }

  function textOf(el) {
    if (!el) return "";
    // innerText respects CSS visibility; textContent as fallback for detached / SVG nodes
    const t = (typeof el.innerText === "string" ? el.innerText : el.textContent) || "";
    return t.length > 300 ? t.slice(0, 300) : t;
  }

  function labelledByText(el) {
    const ids = (el.getAttribute("aria-labelledby") || "").split(/\s+/).filter(Boolean);
    const doc = el.ownerDocument;
    return ids.map(id => { const n = doc.getElementById(id); return n ? n.textContent : ""; }).join(" ");
  }

  function labelText(el) {
    const parts = [];
    if (el.labels) for (const l of el.labels) parts.push(textOf(l));
    return parts.join(" ");
  }

  function imageAlt(el) {
    const img = el.querySelector && el.querySelector("img[alt], svg[aria-label]");
    if (!img) return "";
    return img.getAttribute("alt") || img.getAttribute("aria-label") || "";
  }

  /** Determine the kind of clickable, or null if the element should be skipped. */
  function kindOf(el) {
    const tag = el.tagName;
    const role = (el.getAttribute("role") || "").toLowerCase();
    if (tag === "INPUT") {
      const type = (el.getAttribute("type") || "").toLowerCase();
      if (type === "checkbox" || role === "switch") return "checkbox";
      if (type === "radio") return "radio";
      if (["button", "submit", "reset", "image"].includes(type)) return "button";
      if (TEXT_INPUT_TYPES.has(type)) return el.readOnly || el.disabled ? null : "editor";
      return null; // range, color, file …
    }
    if (tag === "TEXTAREA") return el.readOnly || el.disabled ? null : "editor";
    if (tag === "SELECT") return el.disabled ? null : "listbox";
    if (tag === "BUTTON" || tag === "SUMMARY") return el.disabled ? null : "button";
    if (role === "button") return "button";
    if (role === "checkbox" || role === "switch" || role === "menuitemcheckbox") return "checkbox";
    if (role === "radio" || role === "menuitemradio") return "radio";
    if (role === "textbox" || role === "combobox" || el.isContentEditable) return "editor";
    if (tag === "A" || tag === "AREA" || role) return "link";
    if (el.hasAttribute("onclick")) return "link";
    return null;
  }

  /**
   * Elements that only show a hand cursor (custom buttons, colour swatches …).
   * Only the outermost element of such a group counts, so a button with an icon inside
   * is one target.
   */
  function isPointerTarget(el, win) {
    let cs;
    try { cs = win.getComputedStyle(el); } catch (e) { return false; }
    if (cs.cursor !== "pointer") return false;
    const p = el.parentElement;
    if (p) {
      try { if (win.getComputedStyle(p).cursor === "pointer") return false; } catch (e) { /* ignore */ }
    }
    return true;
  }

  const TYPE_WORDS = {
    link: ["text link"],
    button: ["button"],
    checkbox: ["check box"],
    radio: ["radio button"],
    listbox: ["list box"],
    editor: ["edit box", "text field", "type text"]
  };

  function namesFor(el, kind, strings) {
    const raw = [];
    const add = s => { if (s) raw.push(s); };

    add(el.getAttribute("aria-label"));
    add(labelledByText(el));
    if (kind === "editor" || kind === "listbox" || kind === "checkbox" || kind === "radio") {
      add(labelText(el));
      add(el.getAttribute("placeholder"));
      add(el.getAttribute("name"));
    }
    if (kind === "checkbox" || kind === "radio") add(labelText(el));
    if (kind === "link" || kind === "button" || kind === "pointer") {
      add(textOf(el));
      if (el.tagName === "INPUT") add(el.value || el.getAttribute("alt"));
      add(imageAlt(el));
    }
    if (el.tagName === "AREA") add(el.getAttribute("alt"));
    add(el.getAttribute("title"));

    const names = [];
    for (const key of TYPE_WORDS[kind] || []) names.push(strings[key] || key);
    for (const r of raw) {
      const p = safePhrase(r);
      if (p && !names.some(n => n.toLowerCase() === p.toLowerCase())) names.push(p);
    }
    return names.filter(Boolean);   // type words stay as Dragon sent them (e.g. "Text-Link")
  }

  // ---------------------------------------------------------------------------
  // Visibility

  function visibleRect(el, win) {
    const r = el.getBoundingClientRect();
    if (r.width < 2 || r.height < 2) return null;
    const vw = win.innerWidth, vh = win.innerHeight;
    const left = Math.max(r.left, 0), top = Math.max(r.top, 0);
    const right = Math.min(r.right, vw), bottom = Math.min(r.bottom, vh);
    if (right - left < 2 || bottom - top < 2) return null; // outside viewport
    const cs = win.getComputedStyle(el);
    if (cs.visibility === "hidden" || cs.visibility === "collapse" || parseFloat(cs.opacity) === 0) return null;
    // Is the element (or one of its children) actually on top at its centre?
    const cx = (left + right) / 2, cy = (top + bottom) / 2;
    const rootNode = el.getRootNode();
    const hitRoot = typeof rootNode.elementFromPoint === "function" ? rootNode : el.ownerDocument;
    const hit = hitRoot.elementFromPoint(cx, cy);
    if (hit && hit !== el && !el.contains(hit) && !hit.contains(el)) {
      // labels / custom checkboxes often cover the real input: accept if hit is its label
      if (!(el.labels && Array.from(el.labels).some(l => l.contains(hit)))) return null;
    }
    return r;
  }

  /** All matching elements, including inside open shadow roots. */
  function queryAllDeep(doc) {
    const out = [];
    const visit = root => {
      for (const el of root.querySelectorAll(SELECTOR)) out.push(el);
      for (const host of root.querySelectorAll("*")) {
        if (host.shadowRoot) visit(host.shadowRoot);
      }
    };
    visit(doc);
    return out;
  }

  // ---------------------------------------------------------------------------
  // Public API

  /**
   * Scan the frame. Returns items with screen coordinates (CSS px) so the
   * background script can sort across frames without knowing frame offsets.
   */
  function collect(strings, doc) {
    doc = doc || root.document;
    const win = doc.defaultView;
    strings = strings || {};
    elementsById = new Map();
    const sx = typeof win.mozInnerScreenX === "number" ? win.mozInnerScreenX : 0;
    const sy = typeof win.mozInnerScreenY === "number" ? win.mozInnerScreenY : 0;

    const items = [];
    const seen = new Set();
    const candidates = queryAllDeep(doc);
    const known = new Set(candidates);
    // elements with a hand cursor that no selector found
    let checked = 0;
    for (const el of doc.querySelectorAll("div, span, li, svg, i, img, td")) {
      if (candidates.length > MAX_ITEMS * 2 || ++checked > 6000) break;
      if (known.has(el) || el.closest("a[href], button, [role=button], [role=link]")) continue;
      if (isPointerTarget(el, win)) candidates.push(el);
    }
    for (const el of candidates) {
      if (items.length >= MAX_ITEMS) break;
      if (seen.has(el)) continue;
      seen.add(el);
      const kind = kindOf(el) || (known.has(el) ? null : "pointer");
      if (!kind) continue;
      // skip elements nested inside another clickable of the same kind (e.g. span in a link)
      const outer = el.parentElement && el.parentElement.closest("a[href], button");
      if (outer && kind === "link" && el.tagName !== "A") continue;
      const r = visibleRect(el, win);
      if (!r) continue;
      const names = namesFor(el, kind, strings);   // may be empty: then reachable via numbers only
      const localId = nextLocalId++;
      elementsById.set(localId, el);
      items.push({ localId, kind, names, x: sx + r.left, y: sy + r.top });
    }

    // Options of a focused list box: "nimm <option>"
    const options = [];
    const active = deepActiveElement(doc);
    if (active && active.tagName === "SELECT" && !active.disabled) {
      for (const opt of active.options) {
        const p = safePhrase(opt.text);
        if (!p || opt.disabled) continue;
        const localId = nextLocalId++;
        elementsById.set(localId, opt);
        options.push({ localId, name: p });
      }
    }

    return { items, options, screenX: sx, screenY: sy };
  }

  function deepActiveElement(doc) {
    let el = doc.activeElement;
    while (el && el.shadowRoot && el.shadowRoot.activeElement) el = el.shadowRoot.activeElement;
    return el;
  }

  function fire(el, type, init) {
    const win = el.ownerDocument.defaultView;
    const isPointer = type.startsWith("pointer");
    const Ctor = isPointer && win.PointerEvent ? win.PointerEvent : win.MouseEvent;
    const base = { bubbles: true, cancelable: true, composed: true, view: win, button: 0, detail: 1 };
    if (isPointer) Object.assign(base, { pointerId: 1, pointerType: "mouse", isPrimary: true, width: 1, height: 1 });
    if (type === "mouseover" || type === "mouseenter" || type === "pointerover" || type === "pointerenter") base.detail = 0;
    el.dispatchEvent(new Ctor(type, Object.assign(base, init)));
  }

  /** The innermost element at the centre of el (where a real click would land), if it belongs to el. */
  function clickTargetIn(el, pos) {
    const rootNode = el.getRootNode();
    const hitRoot = typeof rootNode.elementFromPoint === "function" ? rootNode : el.ownerDocument;
    let hit = null;
    try { hit = hitRoot.elementFromPoint(pos.clientX, pos.clientY); } catch (e) { hit = null; }
    while (hit && hit.shadowRoot && hit.shadowRoot.elementFromPoint) {
      const inner = hit.shadowRoot.elementFromPoint(pos.clientX, pos.clientY);
      if (!inner || inner === hit) break;
      hit = inner;
    }
    return hit && (el === hit || el.contains(hit)) ? hit : el;
  }

  /** Click like a user would: pointer + mouse events, focus, then click(). */
  function clickElement(el) {
    const r = el.getBoundingClientRect();
    const pos = { clientX: r.left + r.width / 2, clientY: r.top + r.height / 2 };
    const kind = kindOf(el);

    if (kind === "editor" || kind === "listbox") {
      el.focus();
      if (kind === "editor" && typeof el.setSelectionRange === "function") {
        try { const n = el.value.length; el.setSelectionRange(n, n); } catch (e) { /* email/number */ }
      }
      fire(el, "mousedown", pos); fire(el, "mouseup", pos);
      if (kind === "editor") fire(el, "click", pos);
      return;
    }

    const target = clickTargetIn(el, pos);
    fire(target, "pointerover", pos); fire(target, "pointerenter", pos);
    fire(target, "mouseover", pos); fire(target, "mouseenter", pos);
    fire(target, "pointermove", pos); fire(target, "mousemove", pos);
    fire(target, "pointerdown", Object.assign({ buttons: 1 }, pos));
    fire(target, "mousedown", Object.assign({ buttons: 1 }, pos));
    if (typeof el.focus === "function") el.focus({ preventScroll: true });
    fire(target, "pointerup", pos); fire(target, "mouseup", pos);
    fire(target, "click", pos);
  }

  function selectOption(opt) {
    const sel = opt.closest("select");
    if (!sel) return;
    sel.value = opt.value;
    opt.selected = true;
    sel.dispatchEvent(new Event("input", { bubbles: true }));
    sel.dispatchEvent(new Event("change", { bubbles: true }));
  }

  /** Execute a click for an id from the last collect(). */
  function invoke(localId, handleClick) {
    const el = elementsById.get(localId);
    if (!el || !el.isConnected) return { error: "element gone" };
    if (el.tagName === "OPTION") {
      selectOption(el);
      return { result: null };
    }
    if (!handleClick) {
      const win = el.ownerDocument.defaultView;
      const r = el.getBoundingClientRect();
      return {
        result: null,
        screen: {
          x: (win.mozInnerScreenX || 0) + r.left + Math.min(10, r.width / 2),
          y: (win.mozInnerScreenY || 0) + r.top + Math.min(10, r.height / 2)
        }
      };
    }
    clickElement(el);
    return { result: null };
  }

  // ---------------------------------------------------------------------------
  // Number labels

  let overlayHost = null;

  function clearNumbers() {
    if (overlayHost) {
      try { if (overlayHost.matches(":popover-open")) overlayHost.hidePopover(); } catch (e) { /* ignore */ }
      overlayHost.remove();
    }
    overlayHost = null;
  }

  function showNumbers(labels, doc) {
    doc = doc || root.document;
    clearNumbers();
    if (!labels || !labels.length) return;
    overlayHost = doc.createElement("odb-numbers");
    // Fixed full-viewport layer. Where the Popover API exists it goes into the browser's
    // top layer, so it also covers menus that pages put there (e.g. Miro's colour palette).
    overlayHost.style.cssText = "all: initial; position: fixed; inset: 0; width: 100vw; height: 100vh;" +
      "margin: 0; padding: 0; border: 0; background: transparent; overflow: visible;" +
      "z-index: 2147483647; pointer-events: none;";
    const shadow = overlayHost.attachShadow({ mode: "closed" });
    const style = doc.createElement("style");
    style.textContent = ".n{position:fixed;font:bold 13px/1 Arial,sans-serif;color:#000;" +
      "background:#ffeb3b;border:1px solid #000;border-radius:3px;padding:2px 4px;" +
      "box-shadow:0 1px 2px rgba(0,0,0,.4);white-space:nowrap}";
    shadow.appendChild(style);
    for (const { localId, num } of labels) {
      const el = elementsById.get(localId);
      if (!el || !el.isConnected) continue;
      const r = el.getBoundingClientRect();
      const tag = doc.createElement("div");
      tag.className = "n";
      tag.textContent = String(num);
      tag.style.left = Math.max(0, r.left - 4) + "px";
      tag.style.top = Math.max(0, r.top - 4) + "px";
      shadow.appendChild(tag);
    }
    (doc.body || doc.documentElement).appendChild(overlayHost);
    if (typeof overlayHost.showPopover === "function") {
      try {
        overlayHost.setAttribute("popover", "manual");
        overlayHost.showPopover();
      } catch (e) { /* stays a normal fixed layer */ }
    }
  }

  ODB.clickables = {
    collect, invoke, showNumbers, clearNumbers,
    hasNumbers: () => !!overlayHost,
    _safePhrase: safePhrase
  };
})(typeof window !== "undefined" ? window : globalThis);
