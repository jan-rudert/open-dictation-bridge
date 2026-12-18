const { JSDOM } = require("jsdom");
const fs = require("fs"), path = require("path"), assert = require("assert"), vm = require("vm");
const SRC = path.join(__dirname, "..", "extension") + "/";
// run: npm i jsdom && node test/clickables.test.js
let pass = 0;
function t(name, fn) { fn(); pass++; console.log("  ok -", name); }
const STR = { "button": "Schaltfläche", "text link": "Text-Link", "check box": "Kontrollkästchen",
  "list box": "Listenfeld", "edit box": "Eingabefeld", "text field": "Textfeld", "type text": "Text eingeben",
  "radio button": "Optionsfeld", "choose %1": "nimm %1", "show links": "Links anzeigen",
  "cancel": "{abbrechen|Nummerierung ausblenden}" };

// ---------------- clickables.js in jsdom ----------------
const dom = new JSDOM(`<body>
  <a id="l1" href="#a">Über uns</a>
  <a id="l2" href="#b">Kontakt &amp; Anfahrt</a>
  <button id="b1">Suchen</button>
  <button id="b2" aria-label="Menü öffnen"><svg></svg></button>
  <button id="hidden" style="visibility:hidden">Versteckt</button>
  <button id="off">Weit unten</button>
  <label for="cb">Newsletter abonnieren</label><input id="cb" type="checkbox">
  <label for="name">Ihr Name</label><input id="name" type="text">
  <select id="sel"><option>Deutschland</option><option>Österreich</option></select>
  <a id="imglink" href="#c"><img alt="Startseite"></a>
  <input type="hidden" value="x">
</body>`, { runScripts: "outside-only", pretendToBeVisual: true });
const w = dom.window, d = w.document;
// fake layout: every element gets a box in the viewport, except #off (below) and zero-size ones
let y = 10;
const boxes = new Map();
for (const el of d.querySelectorAll("a,button,input,select,label,img")) {
  boxes.set(el, { left: 10, top: y, width: 100, height: 20 }); y += 30;
}
boxes.set(d.getElementById("off"), { left: 10, top: 5000, width: 100, height: 20 });
w.HTMLElement.prototype.getBoundingClientRect = function () {
  const b = boxes.get(this) || { left: 0, top: 0, width: 0, height: 0 };
  return Object.assign({ right: b.left + b.width, bottom: b.top + b.height, x: b.left, y: b.top }, b);
};
d.elementFromPoint = (x, yy) => { for (const [el, b] of boxes) if (yy >= b.top && yy <= b.top + b.height && el.tagName !== "LABEL") return el; return null; };
Object.defineProperty(w, "innerHeight", { value: 800 }); Object.defineProperty(w, "innerWidth", { value: 1200 });
w.mozInnerScreenX = 100; w.mozInnerScreenY = 200;
w.eval(fs.readFileSync(SRC + "content/clickables.js", "utf8"));
const C = w.ODB.clickables;

console.log("clickables.js");
t("safePhrase keeps umlauts, drops punctuation", () => {
  assert.strictEqual(C._safePhrase("Kontakt & Anfahrt"), "Kontakt und Anfahrt");
  assert.strictEqual(C._safePhrase("  Jetzt   kaufen! (2 Stück) – günstig"), "Jetzt kaufen 2 Stück günstig");
  assert.strictEqual(C._safePhrase("info@pia-media.de"), "info@pia media.de");
});
const res = C.collect(STR, d);
const byName = n => res.items.find(i => i.names.includes(n));
t("finds visible links and buttons with names", () => {
  assert.deepStrictEqual([...byName("Über uns").names], ["Text-Link", "Über uns"]);
  assert(byName("Kontakt und Anfahrt"));
  assert.deepStrictEqual([...byName("Suchen").names], ["Schaltfläche", "Suchen"]);
  assert(byName("Menü öffnen"), "aria-label");
  assert(byName("Startseite"), "image link via alt");
});
t("skips hidden, off-screen and hidden inputs", () => {
  assert(!byName("Versteckt")); assert(!byName("Weit unten"));
  assert(!res.items.some(i => i.names.includes("x")));
});
t("form fields named by their label", () => {
  assert(byName("Newsletter abonnieren").names.includes("Kontrollkästchen"));
  const ed = byName("Ihr Name");
  assert(ed.names.includes("Eingabefeld") && ed.names.includes("Textfeld"));
  assert(byName("Listenfeld"));
});
t("screen coordinates include the frame's screen position", () => {
  const it = byName("Über uns"); assert.strictEqual(it.x, 110); assert.strictEqual(it.y, 210);
  assert.strictEqual(res.screenX, 100);
});
t("click fires a real click event", () => {
  let clicked = 0; d.getElementById("b1").addEventListener("click", () => clicked++);
  const r = C.invoke(byName("Suchen").localId, true);
  assert.strictEqual(r.error, undefined); assert.strictEqual(clicked, 1);
});
t("click on text field focuses it", () => {
  C.invoke(byName("Ihr Name").localId, true);
  assert.strictEqual(d.activeElement.id, "name");
});
t("handleClick=false returns screen position, no click", () => {
  let clicked = 0; d.getElementById("b1").addEventListener("click", () => clicked++);
  const r = C.invoke(byName("Suchen").localId, false);
  assert.strictEqual(clicked, 0); assert(r.screen.x > 100 && r.screen.y > 200);
});
t("focused list box offers its options", () => {
  d.getElementById("sel").focus();
  const r2 = C.collect(STR, d);
  assert.deepStrictEqual([...r2.options.map(o => o.name)], ["Deutschland", "Österreich"]);
  let changed = 0; d.getElementById("sel").addEventListener("change", () => changed++);
  C.invoke(r2.options[1].localId, true);
  assert.strictEqual(d.getElementById("sel").value, "Österreich"); assert.strictEqual(changed, 1);
});
t("number labels are drawn and removed", () => {
  const r3 = C.collect(STR, d);
  C.showNumbers([{ localId: r3.items[0].localId, num: 1 }, { localId: r3.items[1].localId, num: 2 }], d);
  assert(C.hasNumbers()); assert(d.querySelector("odb-numbers"));
  C.clearNumbers(); assert(!C.hasNumbers()); assert(!d.querySelector("odb-numbers"));
});

// ---------------- background.js: full click flow with fake Dragon ----------------
console.log("background.js – click commands");
const posted = []; let host = null, rt = null; const frameMsgs = [];
const frameData = {
  0: { screenX: 0, screenY: 100, options: [], items: [
        { localId: 1, kind: "link", names: ["Text Link", "Über uns"], x: 10, y: 150 },
        { localId: 2, kind: "button", names: ["Schaltfläche", "Suchen"], x: 300, y: 150 } ] },
  5: { screenX: 0, screenY: 400, options: [], items: [
        { localId: 7, kind: "button", names: ["Schaltfläche", "Absenden"], x: 50, y: 420 } ] }
};
const B = {
  runtime: { getManifest: () => ({ version: "0.2.0" }),
    connectNative: () => ({ postMessage: m => posted.push(JSON.parse(JSON.stringify(m))),
      onMessage: { addListener: f => host = f }, onDisconnect: { addListener() {} } }),
    onMessage: { addListener: f => rt = f } },
  browserAction: { setBadgeText() {}, setBadgeBackgroundColor() {}, setTitle() {} },
  tabs: { query: async () => [{ id: 61, windowId: 1 }],
    sendMessage: (tab, msg, opts) => { frameMsgs.push({ msg: JSON.parse(JSON.stringify(msg)), frameId: opts.frameId });
      if (msg.type === "odb-collect") return Promise.resolve(JSON.parse(JSON.stringify(frameData[opts.frameId])));
      if (msg.type === "odb-click") return Promise.resolve(msg.handleClick ? { result: null } : { result: null, screen: { x: 60, y: 430 } });
      return Promise.resolve(true); },
    onRemoved: { addListener() {} }, onActivated: { addListener() {} } },
  windows: { WINDOW_ID_NONE: -1, getLastFocused: async () => ({ id: 1 }), onFocusChanged: { addListener() {} }, onRemoved: { addListener() {} } }
};
vm.runInContext(fs.readFileSync(SRC + "background.js", "utf8"), vm.createContext({ browser: B, console, setTimeout, clearTimeout, Promise, JSON, Date, Map, Set, Math }));
const tick = () => new Promise(r => setTimeout(r, 15));
const last = () => posted[posted.length - 1];
let mid = 100;
const call = (fnName, data) => host({ fnName, id: ++mid, pageId: 61, jsonData: data === undefined ? "null\n" : JSON.stringify(data) });
const answer = () => { const a = posted.filter(m => m.msgId === mid).pop(); return a && JSON.parse(a.jsonData); };

(async () => {
  await tick();
  rt({ type: "odb-hello", url: "https://x/", dpr: 1 }, { tab: { id: 61, url: "https://x/" }, frameId: 0 });
  rt({ type: "odb-frame-hello" }, { tab: { id: 61 }, frameId: 0 });
  rt({ type: "odb-frame-hello" }, { tab: { id: 61 }, frameId: 5 });
  host({ fnName: "engineStateChanged", id: 1, pageId: 61, jsonData: JSON.stringify({ engineState: 3, langId: 1031, strings: STR }) });

  call("sync"); await tick();
  t("sync scans all frames and answers", () => {
    assert.deepStrictEqual(frameMsgs.filter(f => f.msg.type === "odb-collect").map(f => f.frameId).sort(), [0, 5]);
    assert.strictEqual(answer(), null);
  });
  call("getCommands");
  const triggers = answer();
  const idOf = name => triggers.filter(x => x.trigger === name).map(x => x.id);
  t("getCommands lists element names + 'Links anzeigen'", () => {
    assert(idOf("Über uns").length === 1 && idOf("Absenden").length === 1);
    assert.strictEqual(idOf("Schaltfläche").length, 2);
    const sl = triggers.find(x => x.trigger === "Links anzeigen"); assert(sl && sl.isFullText === false);
    assert(triggers.filter(x => x.trigger !== "Links anzeigen").every(x => x.isFullText === true));
  });
  call("invokeCommand", { ids: idOf("Über uns"), recognizedText: "klick Über uns", handleClick: true }); await tick();
  t("'klick Über uns' clicks element in top frame", () => {
    const c = frameMsgs.filter(f => f.msg.type === "odb-click").pop();
    assert.strictEqual(c.frameId, 0); assert.strictEqual(c.msg.localId, 1);
    assert.strictEqual(answer(), null);
    assert(posted.some(m => m.fnName === "onUserInteraction" && /invoked_click/.test(m.data.jsonData)));
  });
  call("sync"); await tick(); call("getCommands");
  const tr2 = answer(); const ids2 = tr2.filter(x => x.trigger === "Schaltfläche").map(x => x.id);
  const clicksBefore = frameMsgs.filter(f => f.msg.type === "odb-click").length;
  call("invokeCommand", { ids: ids2, recognizedText: "klick Schaltfläche", handleClick: true }); await tick();
  t("'klick Schaltfläche' (2 matches) shows numbers, no click", () => {
    assert.strictEqual(frameMsgs.filter(f => f.msg.type === "odb-click").length, clicksBefore);
    const shows = frameMsgs.filter(f => f.msg.type === "odb-show-numbers");
    assert.deepStrictEqual(shows.map(s => [s.frameId, s.msg.labels]),
      [[0, [{ localId: 2, num: 1 }]], [5, [{ localId: 7, num: 2 }]]]);
  });
  const collectsBefore = frameMsgs.filter(f => f.msg.type === "odb-collect").length;
  call("sync"); await tick(); call("getCommands");
  const tr3 = answer();
  t("while numbers are shown: no re-scan, 'nimm 1/2' + cancel offered", () => {
    assert.strictEqual(frameMsgs.filter(f => f.msg.type === "odb-collect").length, collectsBefore);
    assert(tr3.some(x => x.trigger === "nimm 1") && tr3.some(x => x.trigger === "nimm 2"));
    assert(tr3.some(x => x.trigger === "{abbrechen|Nummerierung ausblenden}"));
  });
  call("invokeCommand", { ids: [tr3.find(x => x.trigger === "nimm 2").id], recognizedText: "nimm 2", handleClick: true }); await tick();
  t("'nimm 2' clicks the button in frame 5 and clears numbers", () => {
    const c = frameMsgs.filter(f => f.msg.type === "odb-click").pop();
    assert.strictEqual(c.frameId, 5); assert.strictEqual(c.msg.localId, 7);
    assert(frameMsgs.some(f => f.msg.type === "odb-clear-numbers"));
  });
  call("sync"); await tick(); call("getCommands");
  t("numbers gone from trigger list afterwards", () => assert(!answer().some(x => /^nimm \d/.test(x.trigger))));
  const tr4 = answer();
  call("invokeCommand", { ids: [tr4.find(x => x.trigger === "Links anzeigen").id], recognizedText: "Links anzeigen", handleClick: true }); await tick();
  t("'Links anzeigen' numbers all 3 clickables, sorted top to bottom", () => {
    const shows = frameMsgs.filter(f => f.msg.type === "odb-show-numbers").slice(-2);
    const all = shows.flatMap(s => s.msg.labels.map(l => [s.frameId, l.localId, l.num])).sort((a, b) => a[2] - b[2]);
    assert.deepStrictEqual(all, [[0, 1, 1], [0, 2, 2], [5, 7, 3]]);
  });
  call("getCommands"); const tr5 = answer();
  call("invokeCommand", { ids: [tr5.find(x => x.trigger.startsWith("{abbrechen")).id], recognizedText: "abbrechen", handleClick: true }); await tick();
  call("getCommands");
  t("'abbrechen' removes numbers", () => assert(!answer().some(x => /^nimm \d/.test(x.trigger))));
  call("sync"); await tick(); call("getCommands"); const tr6 = answer();
  call("invokeCommand", { ids: tr6.filter(x => x.trigger === "Absenden").map(x => x.id), recognizedText: "klick Absenden", handleClick: false }); await tick();
  t("handleClick=false returns coordinates relative to the top viewport", () => {
    assert.deepStrictEqual(answer(), { left: 60, top: 330 });
  });
  rt({ type: "odb-hello", url: "https://x/", dpr: 1 }, { tab: { id: 54, url: "https://y/" }, frameId: 0 });
  host({ fnName: "getCommands", id: 999, pageId: 54, jsonData: "null\n" });
  t("background tab gets an empty command list", () => assert.strictEqual(last().jsonData, "[]"));
  console.log(`\n${pass} tests passed`);
})().catch(e => { console.error("FAIL", e); process.exit(1); });
