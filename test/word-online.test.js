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
  return false;
};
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
  console.log(`\n${pass} tests passed`);
})().catch(e => { console.error(e); process.exit(1); });
