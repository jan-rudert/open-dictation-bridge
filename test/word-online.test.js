// Word Online mode (click caret): replacement = click at end, delete backwards, insert.
const { JSDOM } = require("jsdom");
const fs = require("fs"), path = require("path"), assert = require("assert");
const SRC = path.join(process.argv[2] || "/mnt/user-data/outputs/odb", "extension") + "/";
let pass = 0;
const t = async (n, f) => { await f(); pass++; console.log("  ok -", n); };
const dom = new JSDOM(`<body><div id="ed" contenteditable="true"><p class="Paragraph"><span class="TextRun"><span class="NormalTextRun">Das ist ein Test für Word.</span></span><span class="EOP">\u00a0</span></p></div></body>`,
  { runScripts: "outside-only", pretendToBeVisual: true, url: "https://euc-word-edit.officeapps.live.com/we/wordeditorframe.aspx" });
const w = dom.window, d = w.document;
Object.defineProperty(w.navigator, "platform", { value: "Win32" });
w.Range.prototype.getClientRects = function () { return [{ left: 10, right: 16, top: 0, bottom: 10, width: 6, height: 10 }]; };
const calls = []; let clicks = 0;
const sel = d.getSelection();
d.execCommand = (cmd, ui, val) => {
  calls.push(cmd);
  const r = sel.getRangeAt(0);
  if (cmd === "delete") {
    if (r.collapsed) { if (r.startOffset === 0) return false; r.setStart(r.startContainer, r.startOffset - 1); }
    r.deleteContents(); return true;
  }
  if (cmd === "insertText") {
    r.deleteContents(); const n = d.createTextNode(val); r.insertNode(n);
    r.setStartAfter(n); r.collapse(true); sel.removeAllRanges(); sel.addRange(r); return true;
  }
  if (cmd === "insertParagraph") {
    let n = r.startContainer; while (n && !(n.nodeType === 1 && n.tagName === "P")) n = n.parentNode;
    const np = d.createElement("p"); np.className = "Paragraph";
    np.innerHTML = '<span class="EOP">\u00a0</span>';
    n.after(np);
    const nr = d.createRange(); nr.setStart(np, 0); nr.collapse(true); sel.removeAllRanges(); sel.addRange(nr);
    return true;
  }
  return false;
};
d.addEventListener("keydown", e => {
  if (e.key !== "Enter") return;
  const r = sel.getRangeAt(0);
  let n = r.startContainer; while (n && !(n.nodeType === 1 && n.tagName === "P")) n = n.parentNode;
  const np = d.createElement("p"); np.className = "Paragraph";
  np.innerHTML = '<span class="EOP">\u00a0</span>';
  n.after(np);
  const nr = d.createRange(); nr.setStart(np, 0); nr.collapse(true); sel.removeAllRanges(); sel.addRange(nr);
  e.preventDefault();
}, true);
w.eval(fs.readFileSync(SRC + "content/rich-editor.js", "utf8"));
const R = w.ODB.richtext, ed = d.getElementById("ed");
ed.addEventListener("mousedown", () => clicks++);
console.log("rich-editor.js (Word Online mode)");
(async () => {
  await t("replace 'Test' by 'Probe': click, 4 x delete, insert; returns a promise", async () => {
    const p = R.makeChanges(ed, { blockStart: 12, blockLength: 4, text: "Probe", selStart: 17, selLength: 0 });
    assert(p && typeof p.then === "function");
    await p;
    assert.strictEqual(R._flatten(ed).text, "Das ist ein Probe für Word.");
    assert.strictEqual(clicks, 1);
    assert.deepStrictEqual(calls, ["delete", "delete", "delete", "delete", "insertText"]);
    assert(/click@16 delete x4:true insertText:true/.test(R._lastPath()), R._lastPath());
  });
  await t("selection only (markiere): no click, no edit", async () => {
    calls.length = 0; clicks = 0;
    const r = R.makeChanges(ed, { blockStart: 0, blockLength: 0, text: "", selStart: 12, selLength: 5 });
    assert.strictEqual(r, null);
    assert.strictEqual(clicks, 0); assert.strictEqual(calls.length, 0);
    assert.strictEqual(sel.toString(), "Probe");
  });
  await t("dictate at the end: click at end, insert only", async () => {
    calls.length = 0; clicks = 0;
    await R.makeChanges(ed, { blockStart: 27, blockLength: 0, text: " Zweiter Satz.", selStart: 41, selLength: 0 });
    assert.strictEqual(R._flatten(ed).text, "Das ist ein Probe für Word. Zweiter Satz.");
    assert.deepStrictEqual(calls, ["insertText"]);
  });
  await t("empty Word paragraphs count as lines (neuer Absatz)", async () => {
    const box = d.createElement("div"); box.setAttribute("contenteditable", "true");
    const para = t => '<p class="Paragraph">' + (t ? '<span class="TextRun"><span class="NormalTextRun">' + t + '</span></span>' : '') + '<span class="EOP">\u00a0</span></p>';
    box.innerHTML = para("Satz.") + para("") + para("");
    d.body.appendChild(box);
    assert.strictEqual(R._flatten(box).text, "Satz.\r\n\r\n");
    box.innerHTML = para("Satz.") + para("") + para("Neu");
    assert.strictEqual(R._flatten(box).text, "Satz.\r\n\r\nNeu");
    box.remove();
  });
  await t("click point at the start of an empty last paragraph is in that paragraph, not top left", async () => {
    const box = d.createElement("div"); box.setAttribute("contenteditable", "true");
    box.innerHTML = '<p class="Paragraph"><span class="TextRun"><span class="NormalTextRun">Satz.</span></span><span class="EOP">\u00a0</span></p>' +
      '<p class="Paragraph"><span class="EOP">\u00a0</span></p><p class="Paragraph" id="last"><span class="EOP">\u00a0</span></p>';
    d.body.appendChild(box);
    const ps = box.querySelectorAll("p");
    ps.forEach((p, i) => { p.getClientRects = () => [{ left: 100, top: 20 * i, width: 500, height: 16, right: 600, bottom: 20 * i + 16 }]; });
    const flat = R._flatten(box);
    const pt = R._caretPoint(box, flat, flat.text.length);
    assert.deepStrictEqual([pt.x, pt.y], [101, 48]);   // third paragraph (top 40) + 8
    box.remove();
  });
  await t("neuer Absatz: two paragraphs, caret reported in the new empty line, next sentence lands there", async () => {
    ed.innerHTML = '<p class="Paragraph"><span class="TextRun"><span class="NormalTextRun">Erster Satz.</span></span><span class="EOP">\u00a0</span></p>';
    calls.length = 0;
    await R.makeChanges(ed, { blockStart: 12, blockLength: 0, text: "\r\n\r\n", selStart: 16, selLength: 0 });
    assert.strictEqual(R._flatten(ed).text, "Erster Satz.\r\n\r\n");
    assert.deepStrictEqual(calls, [], "paragraphs come from the Enter key, not execCommand");
    const c = R.getChanges(ed);
    assert.strictEqual(c.selStart, 16, "caret in the new line, not at the end of the first");
    await R.makeChanges(ed, { blockStart: 16, blockLength: 0, text: "Zweiter Satz.", selStart: 29, selLength: 0 });
    assert.strictEqual(R._flatten(ed).text, "Erster Satz.\r\n\r\nZweiter Satz.");
    assert.strictEqual(ed.querySelectorAll("p")[2].textContent.startsWith("Zweiter"), true);
  });
  await t("Word keeps other paragraphs outside the editable field: Dragon still sees the whole document", async () => {
    const page = d.createElement("div"); page.className = "PageContent";
    page.innerHTML = '<div class="OutlineElement"><p class="Paragraph"><span class="NormalTextRun">Eins</span><span class="EOP">\u00a0</span></p></div>' +
      '<div id="edit2" contenteditable="true"><div class="OutlineElement"><p class="Paragraph"><span class="NormalTextRun">Zwei</span><span class="EOP">\u00a0</span></p></div></div>' +
      '<div class="OutlineElement"><p class="Paragraph"><span class="NormalTextRun">Drei</span><span class="EOP">\u00a0</span></p></div>';
    ed.innerHTML = ""; ed.removeAttribute("contenteditable");
    d.body.appendChild(page);
    const field = d.getElementById("edit2");
    assert.strictEqual(R.contentRoot(field), page);
    const zw = field.querySelector(".NormalTextRun").firstChild;
    const r = d.createRange(); r.setStart(zw, 2); r.collapse(true); sel.removeAllRanges(); sel.addRange(r);
    const c = R.getChanges(field);
    assert.strictEqual(c.text, "Eins\r\nZwei\r\nDrei");
    assert.strictEqual(c.selStart, 8);
    page.remove(); ed.setAttribute("contenteditable", "true");
  });
  console.log(`\n${pass} tests passed`);
})().catch(e => { console.error(e); process.exit(1); });
