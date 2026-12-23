const { JSDOM } = require("jsdom");
const fs = require("fs"), path = require("path"), assert = require("assert");
const SRC = path.join(process.argv[2] || "/mnt/user-data/outputs/odb", "extension") + "/";
let pass = 0; const t = (n, f) => { f(); pass++; console.log("  ok -", n); };
const dom = new JSDOM(`<body><div id="ed" contenteditable="true"><p>Hallo <b>schöne</b> Welt</p><p>Zweite Zeile<br>mit Umbruch</p><p><br></p></div></body>`,
  { runScripts: "outside-only", pretendToBeVisual: true });
const w = dom.window, d = w.document;
Object.defineProperty(w.navigator, "platform", { value: "Win32" });
w.eval(fs.readFileSync(SRC + "content/rich-editor.js", "utf8"));
const R = w.ODB.richtext, ed = d.getElementById("ed");
console.log("rich-editor.js");
const sel = d.getSelection();
function place(node, off, node2, off2) { const r = d.createRange(); r.setStart(node, off); r.setEnd(node2 || node, off2 === undefined ? off : off2); sel.removeAllRanges(); sel.addRange(r); }
t("flattens paragraphs, inline formatting and <br>, ignores placeholder <br>", () => {
  assert.strictEqual(R._flatten(ed).text, "Hallo schöne Welt\r\nZweite Zeile\r\nmit Umbruch\r\n");  // empty last paragraph
});
t("getChanges reports selection across formatting", () => {
  const b = d.querySelector("b").firstChild;           // "schöne"
  place(b, 0, b, 6);
  const c = R.getChanges(ed);
  assert.strictEqual(c.text.substr(c.selStart, c.selLength), "schöne");
  assert.strictEqual(c.selStart, 6);
});
t("caret in second paragraph maps to the right offset", () => {
  const z = d.querySelectorAll("p")[1].firstChild;     // "Zweite Zeile"
  place(z, 7);
  assert.strictEqual(R.getChanges(ed).selStart, 19 + 7);
});
t("makeChanges: select a word ('markiere Welt')", () => {
  R.makeChanges(ed, { blockStart: 0, blockLength: 0, text: "", selStart: 13, selLength: 4 });
  assert.strictEqual(sel.toString(), "Welt");
  const c = R.getChanges(ed); assert.strictEqual(c.selStart, 13); assert.strictEqual(c.selLength, 4);
});
t("makeChanges: correct the selected word", () => {
  let inputs = 0; ed.addEventListener("input", () => inputs++);
  R.makeChanges(ed, { blockStart: 13, blockLength: 4, text: "Erde", selStart: 17, selLength: 0 });
  assert.strictEqual(R._flatten(ed).text, "Hallo schöne Erde\r\nZweite Zeile\r\nmit Umbruch\r\n");
  assert.strictEqual(R.getChanges(ed).selStart, 17);
  assert(inputs >= 1);
});
t("makeChanges: dictate at the end, with a line break from Dragon", () => {
  const end = R._flatten(ed).text.indexOf("Umbruch") + 7;
  R.makeChanges(ed, { blockStart: end, blockLength: 0, text: " jetzt\r\nNeu", selStart: end + 11, selLength: 0 });
  assert(R._flatten(ed).text.startsWith("Hallo schöne Erde\r\nZweite Zeile\r\nmit Umbruch jetzt\r\nNeu"));
  assert.strictEqual(R.getChanges(ed).selStart, end + 11);
});
t("makeChanges: delete a word", () => {
  R.makeChanges(ed, { blockStart: 6, blockLength: 7, text: "", selStart: 6, selLength: 0 });
  assert(R._flatten(ed).text.startsWith("Hallo Erde\r\n"));
});
t("getCharacterRectangle returns a rect", () => {
  const r = R.getCharacterRectangle(ed, { position: 3 });
  for (const k of ["left", "top", "right", "bottom"]) assert(Number.isFinite(r[k]));
});
t("Google Docs / Word Online stay in simple dictation mode", () => {
  const mk = url => { const x = new JSDOM(`<div contenteditable="true"></div>`, { url, runScripts: "outside-only" }); x.window.eval(fs.readFileSync(SRC + "content/rich-editor.js", "utf8")); return x.window.ODB.richtext.supportsFullText(x.window.document.body.firstChild); };
  assert.strictEqual(mk("https://docs.google.com/document/d/x"), false);
  assert.strictEqual(mk("https://word-edit.officeapps.live.com/we/wordeditorframe.aspx"), true);
  assert.strictEqual(mk("https://miro.com/app/board/x"), true);
  assert.strictEqual(mk("https://mail.google.com/"), true);
});
t("Word Online: end-of-paragraph mark (span.EOP) is not counted", () => {
  const box = d.createElement("div"); box.setAttribute("contenteditable", "true");
  box.innerHTML = '<p class="Paragraph"><span class="TextRun"><span class="NormalTextRun">Das ist ein Test.</span><span class="NormalTextRun">\u00a0</span></span><span class="EOP">\u00a0</span></p><p class="Paragraph"><span class="TextRun"><span class="NormalTextRun">Zwei</span></span><span class="EOP">\u00a0</span></p>';
  d.body.appendChild(box);
  assert.strictEqual(R._flatten(box).text, "Das ist ein Test. \r\nZwei");
  box.remove();
});
console.log(`\n${pass} tests passed`);
