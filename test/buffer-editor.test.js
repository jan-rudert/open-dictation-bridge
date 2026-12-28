// Buffer mode (Google Docs): Dragon's changes become key presses at the editor's caret.
const { JSDOM } = require("jsdom");
const fs = require("fs"), path = require("path"), assert = require("assert");
const SRC = path.join(process.argv[2] || "/mnt/user-data/outputs/odb", "extension") + "/";
let pass = 0; const t = (n, f) => { f(); pass++; console.log("  ok -", n); };
const dom = new JSDOM(`<body><div id="f" contenteditable="true"></div></body>`,
  { runScripts: "outside-only", pretendToBeVisual: true, url: "https://docs.google.com/document/d/x/edit" });
const w = dom.window, d = w.document;
Object.defineProperty(w.HTMLElement.prototype, "isContentEditable", { get() { return !!this.closest("[contenteditable=true]"); } });
w.eval(fs.readFileSync(SRC + "content/buffer-editor.js", "utf8"));
const B = w.ODB.buffer, f = d.getElementById("f");
// a fake Google Docs: keeps its own text and caret, reacts to key presses only
let doc = "", cur = 0; const keys = [];
f.addEventListener("keydown", e => {
  keys.push(e.key);
  if (e.key === "Backspace" && cur > 0) { doc = doc.slice(0, cur - 1) + doc.slice(cur); cur--; }
  else if (e.key === "Enter") { doc = doc.slice(0, cur) + "\n" + doc.slice(cur); cur++; }
  else if (e.key === "ArrowLeft") cur = Math.max(0, cur - 1);
  else if (e.key === "ArrowRight") cur = Math.min(doc.length, cur + 1);
  assert.notStrictEqual(e.keyCode, 93, "never the context-menu key code");
});
f.addEventListener("keypress", e => {
  assert(!["ArrowLeft", "ArrowRight", "Backspace"].includes(e.key), "no keypress for " + e.key);
  if (e.charCode && e.charCode >= 32) { doc = doc.slice(0, cur) + String.fromCharCode(e.charCode) + doc.slice(cur); cur++; }
});
console.log("buffer-editor.js");
t("only Google Docs fields", () => { assert(B.isSupported(f)); });
t("dictate, then a paragraph, then more", () => {
  B.makeChanges(f, { blockStart: 0, blockLength: 0, text: "Hallo Welt.", selStart: 11, selLength: 0 });
  B.makeChanges(f, { blockStart: 11, blockLength: 0, text: "\r\n\r\n", selStart: 15, selLength: 0 });
  B.makeChanges(f, { blockStart: 15, blockLength: 0, text: "Zweiter [Satz].", selStart: 30, selLength: 0 });
  assert.strictEqual(doc, "Hallo Welt.\n\nZweiter [Satz].");
  assert.strictEqual(B.getChanges().text, "Hallo Welt.\r\n\r\nZweiter [Satz].");
});
t("markiere Welt, then Probe: caret moves back, word replaced, caret back to the end", () => {
  B.makeChanges(f, { blockStart: 0, blockLength: 0, text: "", selStart: 6, selLength: 4 });   // select only
  B.makeChanges(f, { blockStart: 6, blockLength: 4, text: "Probe", selStart: 11, selLength: 0 });
  assert.strictEqual(doc, "Hallo Probe.\n\nZweiter [Satz].");
  assert.strictEqual(B.getChanges().text, "Hallo Probe.\r\n\r\nZweiter [Satz].");
  // next dictation goes to the end again
  const end = B.getChanges().text.length;
  B.makeChanges(f, { blockStart: end, blockLength: 0, text: " Ende", selStart: end + 5, selLength: 0 });
  assert.strictEqual(doc, "Hallo Probe.\n\nZweiter [Satz]. Ende");
});
t("lösch das: delete the last words with Backspace", () => {
  const b = B.getChanges().text; const s = b.length - 5;
  B.makeChanges(f, { blockStart: s, blockLength: 5, text: "", selStart: s, selLength: 0 });
  assert.strictEqual(doc, "Hallo Probe.\n\nZweiter [Satz].");
});
t("a user click resets the buffer", () => {
  B._reset();
  assert.strictEqual(B.getChanges().text, "");
});
console.log(`\n${pass} tests passed`);
