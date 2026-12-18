const { JSDOM } = require("jsdom");
const fs = require("fs"), path = require("path"), assert = require("assert");
const SRC = path.join(__dirname, "..", "extension") + "/";
let pass = 0; const t = (n, f) => { f(); pass++; console.log("  ok -", n); };
const dom = new JSDOM(`<body>
  <div id="sw1" style="cursor:pointer"></div>
  <div id="sw2" style="cursor:pointer"><span id="inner" style="cursor:pointer">x</span></div>
  <div id="tool" role="button" aria-label="Stift"><svg id="icon"></svg></div>
  <div id="plain">nur Text</div></body>`, { runScripts: "outside-only", pretendToBeVisual: true });
const w = dom.window, d = w.document;
const boxes = new Map([["sw1", 10], ["sw2", 40], ["inner", 40], ["tool", 70], ["icon", 70], ["plain", 100]].map(([id, y]) => [d.getElementById(id), { left: 10, top: y, width: 20, height: 20 }]));
w.Element.prototype.getBoundingClientRect = function () { const b = boxes.get(this) || { left: 0, top: 0, width: 0, height: 0 }; return Object.assign({ right: b.left + b.width, bottom: b.top + b.height }, b); };
d.elementFromPoint = (x, y) => { let best = null; for (const [el, b] of boxes) if (y >= b.top && y <= b.top + b.height) best = el; return best; };
Object.defineProperty(w, "innerHeight", { value: 800 }); Object.defineProperty(w, "innerWidth", { value: 1200 });
w.eval(fs.readFileSync(SRC + "content/clickables.js", "utf8"));
const C = w.ODB.clickables;
console.log("clickables.js – Miro-style elements");
const res = C.collect({ button: "Schaltfläche" }, d);
const idsOf = el => res.items.filter(i => i.y === boxes.get(el).top);
t("hand-cursor elements without name are found (numbers only)", () => {
  const s1 = idsOf(d.getElementById("sw1")); assert.strictEqual(s1.length, 1); assert.strictEqual(s1[0].names.length, 0);
});
t("nested hand-cursor elements count once (outermost)", () => {
  assert.strictEqual(res.items.filter(i => i.y === 40).length, 1);
});
t("plain text is not a target", () => assert.strictEqual(res.items.filter(i => i.y === 100).length, 0));
t("click lands on the innermost element with pointerType mouse", () => {
  const ev = [];
  d.getElementById("icon").addEventListener("pointerdown", e => ev.push("icon:" + e.type + ":" + e.pointerType));
  d.getElementById("tool").addEventListener("click", e => ev.push("tool:click:" + e.target.id));
  const tool = res.items.find(i => i.names.includes("Stift"));
  C.invoke(tool.localId, true);
  assert(ev.includes("tool:click:icon"), JSON.stringify(ev));
  assert(ev.some(e => e.startsWith("icon:pointerdown")), JSON.stringify(ev));
});
console.log(`\n${pass} tests passed`);
