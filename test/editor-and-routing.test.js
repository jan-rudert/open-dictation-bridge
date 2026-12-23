const { JSDOM } = require("jsdom");
const fs = require("fs");
const assert = require("assert");
const SRC = require("path").join(__dirname, "..", "extension") + "/";

let pass = 0;
function t(name, fn) { fn(); pass++; console.log("  ok -", name); }

// ---------------- plaintext editor ----------------
const dom = new JSDOM(`<body><input id="i" type="text"><textarea id="ta"></textarea>
  <input id="pw" type="password"><input id="em" type="email"><input id="ro" readonly><input id="cb" type="checkbox"></body>`,
  { runScripts: "outside-only", pretendToBeVisual: true });
const w = dom.window;
Object.defineProperty(w.navigator, "platform", { value: "Win32" });
w.eval(fs.readFileSync(SRC + "content/plaintext-editor.js", "utf8"));
const P = w.ODB.plaintext;
const $ = id => w.document.getElementById(id);

console.log("plaintext-editor.js");
t("EOL is CRLF on Windows", () => assert.strictEqual(P.EOL, "\r\n"));
t("supported field types", () => {
  assert(P.isSupported($("i")) && P.isSupported($("ta")) && P.isSupported($("pw")) && P.isSupported($("em")));
  assert(!P.isSupported($("ro")) && !P.isSupported($("cb")) && !P.isSupported(w.document.body));
});
t("offset conversion round trip", () => {
  const v = "ab\ncd\n\nef";
  for (let i = 0; i <= v.length; i++) assert.strictEqual(P._toFieldOffset(v, P._toDragonOffset(v, i)), i);
  assert.strictEqual(P._toDragonOffset(v, 3), 4);
  assert.strictEqual(P._toDragonOffset(v, v.length), v.length + 3);
});

const ta = $("ta");
ta.focus();
t("getChanges on empty textarea", () => {
  assert.deepStrictEqual(JSON.parse(JSON.stringify(P.getChanges(ta))),
    { text: "", selStart: 0, selLength: 0, visibleStart: 0, visibleLength: -1 });
});
let inputEvents = 0; ta.addEventListener("input", () => inputEvents++);
t("makeChanges: dictate first sentence (insert at 0)", () => {
  P.makeChanges(ta, { blockStart: 0, blockLength: 0, text: "Hallo Welt", selStart: 10, selLength: 0 });
  assert.strictEqual(ta.value, "Hallo Welt");
  assert.strictEqual(ta.selectionStart, 10);
  assert(inputEvents >= 1, "input event fired");
});
t("makeChanges: new paragraph with CRLF from Dragon", () => {
  P.makeChanges(ta, { blockStart: 10, blockLength: 0, text: "\r\n\r\nZweiter Absatz", selStart: 28, selLength: 0 });
  assert.strictEqual(ta.value, "Hallo Welt\n\nZweiter Absatz");
  const c = P.getChanges(ta);
  assert.strictEqual(c.text, "Hallo Welt\r\n\r\nZweiter Absatz");
  assert.strictEqual(c.selStart, 28);  // end of text in CRLF offsets
});
t("makeChanges: 'markiere Zweiter' -> selection only", () => {
  P.makeChanges(ta, { blockStart: 0, blockLength: 0, text: "", selStart: 14, selLength: 7 });
  assert.strictEqual(ta.value.substring(ta.selectionStart, ta.selectionEnd), "Zweiter");
  const c = P.getChanges(ta);
  assert.strictEqual(c.selStart, 14); assert.strictEqual(c.selLength, 7);
});
t("makeChanges: correction replaces selected word", () => {
  P.makeChanges(ta, { blockStart: 14, blockLength: 7, text: "Dritter", selStart: 21, selLength: 0 });
  assert.strictEqual(ta.value, "Hallo Welt\n\nDritter Absatz");
  assert.strictEqual(ta.selectionStart, ta.value.indexOf(" Absatz"));
});
t("makeChanges: delete ('lösch das')", () => {
  P.makeChanges(ta, { blockStart: 0, blockLength: 6, text: "", selStart: 0, selLength: 0 });
  assert.strictEqual(ta.value, "Welt\n\nDritter Absatz");
});
t("password content is never exposed", () => {
  const pw = $("pw"); pw.focus(); pw.value = "geheim";
  const c = P.getChanges(pw);
  assert.strictEqual(c.text, ""); assert.strictEqual(c.selLength, 0);
  P.makeChanges(pw, { blockStart: 0, blockLength: 0, text: "123", selStart: 3, selLength: 0 });
  assert(pw.value.includes("123"));
});
t("getLineParagraphTerminators", () =>
  assert.deepStrictEqual(JSON.parse(JSON.stringify(P.getLineParagraphTerminators())), { Line: "\r\n", Paragraph: "\r\n\r\n" }));
t("getCharacterRectangle returns a rect", () => {
  ta.focus();
  const r = P.getCharacterRectangle(ta, { position: 3 });
  for (const k of ["left", "top", "right", "bottom"]) assert(Number.isFinite(r[k]), k);
  assert.strictEqual(r.right, r.left + 1);
});

// ---------------- background routing with fake Dragon ----------------
console.log("background.js");
const posted = []; let hostListener = null, disconnectListener = null;
const sent = [];       // tabs.sendMessage calls
let runtimeListener = null;
const browserMock = {
  runtime: {
    getManifest: () => ({ version: "0.1.0" }),
    connectNative: name => { posted.hostName = name; return {
      postMessage: m => posted.push(JSON.parse(JSON.stringify(m))),
      onMessage: { addListener: f => hostListener = f },
      onDisconnect: { addListener: f => disconnectListener = f } }; },
    onMessage: { addListener: f => runtimeListener = f }
  },
  browserAction: { setBadgeText(){}, setBadgeBackgroundColor(){}, setTitle(){} },
  tabs: {
    query: async () => [{ id: 61, windowId: 1 }],
    sendMessage: (tabId, msg, opts) => { sent.push({ tabId, msg, opts });
      return Promise.resolve(msg.fn === "getChanges" ? { result: { text: "abc", selStart: 3, selLength: 0, visibleStart: 0, visibleLength: -1 } } : { result: null }); },
    onRemoved: { addListener(){} }, onActivated: { addListener(){} }
  },
  windows: { WINDOW_ID_NONE: -1, getLastFocused: async () => ({ id: 1 }),
    onFocusChanged: { addListener(){} }, onRemoved: { addListener(){} } }
};
const vm = require("vm");
const ctx = vm.createContext({ browser: browserMock, console, setTimeout, clearTimeout, Promise, JSON, Date });
vm.runInContext(fs.readFileSync(SRC + "background.js", "utf8"), ctx);

(async () => {
  await new Promise(r => setTimeout(r, 10)); // initFocusState
  const tab = (id, frameId = 0, url = "https://example.org/") => ({ tab: { id, url }, frameId, url });
  const fromDragon = m => hostListener(m);
  const last = () => posted[posted.length - 1];

  runtimeListener({ type: "odb-hello", url: "https://example.org/", dpr: 1 }, tab(61));
  runtimeListener({ type: "odb-hello", url: "https://example.org/bg", dpr: 1 }, tab(54));
  t("hello -> connect + setSuspendState for each tab", () => {
    assert.strictEqual(posted.hostName, "io.github.jan_rudert.open_dictation_bridge");
    const c = posted.filter(m => m.fnName === "connect").map(m => m.pageId);
    assert.deepStrictEqual(c, [61, 54]);
    assert.strictEqual(posted[0].data, '{"devicePixelRatio":1}');
  });
  t("suspend state: active tab 61 false, background tab 54 true", () => {
    fromDragon({ fnName: "getSuspendState", id: 0, jsonData: "null\n", pageId: 61 });
    assert.strictEqual(last().jsonData, "false");
    fromDragon({ fnName: "getSuspendState", id: 0, jsonData: "null\n", pageId: 54 });
    assert.strictEqual(last().jsonData, "true");
  });
  t("engineStateChanged gets no answer", () => {
    const n = posted.length;
    fromDragon({ fnName: "engineStateChanged", id: 1, jsonData: '{"engineState":3,"langId":1031}', pageId: 61 });
    assert.strictEqual(posted.length, n);
  });
  t("no editor -> getActiveEditorId returns empty string", () => {
    fromDragon({ fnName: "getActiveEditorId", id: 2, jsonData: "null\n", pageId: 61 });
    assert.strictEqual(last().jsonData, '""'); assert.strictEqual(last().msgId, 2);
  });
  runtimeListener({ type: "odb-editor-state", active: true, editorId: "odb-x1" }, tab(61, 7, "https://example.org/frame"));
  t("focus in field (iframe 7) -> setDictationActive/setActiveURL/onUserInteraction", () => {
    const names = posted.slice(-3).map(m => m.fnName);
    assert.deepStrictEqual(names, ["setDictationActive", "setActiveURL", "onUserInteraction"]);
    assert.deepStrictEqual(posted[posted.length - 3].data, { active: true, useNatText: false });
  });
  t("getActiveEditorId returns the id", () => {
    fromDragon({ fnName: "getActiveEditorId", id: 3, jsonData: "null\n", pageId: 61 });
    assert.strictEqual(last().jsonData, '"odb-x1"');
  });
  await (async () => {
    fromDragon({ fnName: "getChanges", id: 4, jsonData: "null\n", pageId: 61 });
    await new Promise(r => setTimeout(r, 5));
    t("getChanges routed to frame 7 and answered", () => {
      const s = sent[sent.length - 1];
      assert.strictEqual(s.opts.frameId, 7); assert.strictEqual(s.msg.fn, "getChanges"); assert.strictEqual(s.msg.editorId, "odb-x1");
      assert.strictEqual(last().msgId, 4); assert.strictEqual(last().success, true);
      assert.deepStrictEqual(JSON.parse(last().jsonData).text, "abc");
    });
    fromDragon({ fnName: "makeChanges", id: 5, jsonData: '{"blockStart":3,"blockLength":0,"text":" x","selStart":5,"selLength":0}', pageId: 61 });
    await new Promise(r => setTimeout(r, 5));
    t("makeChanges args parsed and forwarded", () => {
      const s = sent[sent.length - 1];
      assert.strictEqual(s.msg.args.text, " x"); assert.strictEqual(last().jsonData, "null");
    });
  })();
  t("stale blur from another frame is ignored", () => {
    const n = posted.length;
    runtimeListener({ type: "odb-editor-state", active: false, editorId: "odb-other" }, tab(61, 0));
    assert.strictEqual(posted.length, n);
  });
  // --- Miro-style flicker: field replaced within a few ms -> Dragon sees nothing
  {
    const before = posted.length;
    runtimeListener({ type: "odb-editor-state", active: false, editorId: "odb-x1" }, tab(61, 7));
    runtimeListener({ type: "odb-editor-state", active: true, editorId: "odb-x2" }, tab(61, 7));
    await new Promise(r => setTimeout(r, 450));
    t("field replaced quickly: no off/on sent to Dragon", () => {
      assert.strictEqual(posted.slice(before).filter(m => m.fnName === "setDictationActive").length, 0);
    });
    t("getActiveEditorId returns the new field's id", () => {
      fromDragon({ fnName: "getActiveEditorId", id: 40, jsonData: "null\n", pageId: 61 });
      assert.strictEqual(last().jsonData, '"odb-x2"');
    });
  }
  t("getLineParagraphTerminators is answered locally, even without a field", () => {
    fromDragon({ fnName: "getLineParagraphTerminators", id: 41, jsonData: "{\"id\":\"\"}\n", pageId: 54 });
    assert.strictEqual(last().success, true);
    assert.deepStrictEqual(JSON.parse(last().jsonData), { Line: "\r\n", Paragraph: "\r\n\r\n" });
  });
  runtimeListener({ type: "odb-editor-state", active: false, editorId: "odb-x2" }, tab(61, 7));
  t("real blur: nothing sent immediately", () => assert.notStrictEqual(last().fnName, "setDictationActive"));
  await new Promise(r => setTimeout(r, 450));
  t("real blur: setDictationActive false after the delay", () => {
    assert.deepStrictEqual(last().data, { active: false, useNatText: false });
  });
  const sentBefore = sent.length;
  fromDragon({ fnName: "makeChanges", id: 8, jsonData: '{"blockStart":0,"blockLength":0,"text":"x","selStart":1,"selLength":0}', pageId: 61 });
  await new Promise(r => setTimeout(r, 20));
  t("edit right after the field closed goes to the last field (not refused)", () => {
    const s = sent[sent.length - 1];
    assert(sent.length > sentBefore); assert.strictEqual(s.opts.frameId, 7); assert.strictEqual(s.msg.editorId, "odb-x2");
    assert.strictEqual(posted.filter(m => m.msgId === 8).pop().success, true);
  });
  // a field that is truly gone: content answers retry, background waits ~1.2 s, then fails
  const origSend = browserMock.tabs.sendMessage;
  browserMock.tabs.sendMessage = (tabId, msg, opts) => { sent.push({ tabId, msg, opts }); return Promise.resolve({ error: "editor no longer focused", retry: true }); };
  fromDragon({ fnName: "getChanges", id: 9, jsonData: "null\n", pageId: 61 });
  await new Promise(r => setTimeout(r, 1500));
  t("still waiting after 1.5 s (no early failure)", () => assert(!posted.some(m => m.msgId === 9)));
  await new Promise(r => setTimeout(r, 1300));
  t("gives up cleanly after ~2.4 s", () => assert.strictEqual(posted.filter(m => m.msgId === 9).pop().success, false));
  browserMock.tabs.sendMessage = origSend;
  t("unknown call answered with failure (Dragon never hangs)", () => {
    fromDragon({ fnName: "somethingNew", id: 10, jsonData: "null", pageId: 61 });
    assert.strictEqual(last().success, false); assert.strictEqual(last().msgId, 10);
  });
  t("getCommands returns empty list", () => {
    fromDragon({ fnName: "getCommands", id: 11, jsonData: "null\n", pageId: 61 });
    assert.strictEqual(last().jsonData, "[]");
  });
  runtimeListener({ type: "odb-editor-state", active: true, editorId: "odb-rich", natText: true }, tab(61, 0));
  t("rich editor -> setDictationActive with useNatText true", () => {
    const m = posted.filter(x => x.fnName === "setDictationActive").pop();
    assert.deepStrictEqual(m.data, { active: true, useNatText: true });
  });
  t("getActiveEditorId returns the rich editor id", () => {
    fromDragon({ fnName: "getActiveEditorId", id: 30, jsonData: "null\n", pageId: 61 });
    assert.strictEqual(last().jsonData, '"odb-rich"');
  });
  runtimeListener({ type: "odb-editor-state", active: false, editorId: "odb-rich" }, tab(61, 0));
  await new Promise(r => setTimeout(r, 450));
  t("leaving rich editor -> setDictationActive false", () => {
    assert.deepStrictEqual(last().data, { active: false, useNatText: false });
  });
  runtimeListener({ type: "odb-bye" }, tab(54));
  t("page unload -> disconnect", () => assert.strictEqual(last().fnName, "disconnect"));
  console.log(`\n${pass} tests passed`);
})().catch(e => { console.error("FAIL", e); process.exit(1); });
