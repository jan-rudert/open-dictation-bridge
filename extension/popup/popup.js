"use strict";
const STATES = { 1: ["gestoppt", "warn"], 2: ["kein Profil geladen", "warn"], 3: ["bereit", "ok"], 4: ["Fehler", "err"] };

function set(id, text, cls) {
  const el = document.getElementById(id);
  el.textContent = text;
  el.className = cls || "";
}

browser.runtime.sendMessage({ type: "odb-status" }).then(s => {
  document.getElementById("version").textContent = "v" + s.version;
  if (s.portError) set("conn", "Fehler: " + s.portError, "err");
  else if (s.connected) set("conn", "verbunden", "ok");
  else set("conn", "noch nicht verbunden (Webseite neu laden)", "warn");

  const st = STATES[s.engine && s.engine.state];
  if (st) {
    const lang = s.engine.langId ? " · Sprache " + s.engine.langId : "";
    set("engine", st[0] + lang, st[1]);
  } else {
    set("engine", "keine Rückmeldung", "warn");
  }
  set("pages", String(s.pages));

  const text = s.log.join("\n");
  document.getElementById("log").textContent = text || "(leer)";
  document.getElementById("copy").onclick = () => navigator.clipboard.writeText(text);
});

browser.runtime.sendMessage({ type: "odb-test-result" }).then(r => {
  if (r && r.diag) {
    const d = document.getElementById("diagResult");
    const txt = r.pending ? "Diagnose läuft …" : "Diagnose um " + r.at + ":\n" + (r.results.length
      ? r.results.map(x => x.text === undefined ? JSON.stringify(x)
        : "Rahmen: " + x.frame + "  Feld: " + x.host + "\nTextlänge: " + x.textLength +
          "  Auswahl: " + JSON.stringify(x.selection) + "\n--- Text ---\n" + x.text +
          "\n--- Aufbau ---\n" + x.structure +
          "\n--- Letzte Änderungen von Dragon ---\n" + (x.history || "(keine)")).join("\n\n")
      : "kein fokussiertes Feld gefunden");
    d.textContent = txt;
    d.parentElement.open = true;
    document.getElementById("copyDiag").onclick = () => navigator.clipboard.writeText(txt);
    return;
  }
  const out = document.getElementById("testResult");
  if (!r) { out.textContent = "(noch kein Test)"; return; }
  if (r.pending) { out.textContent = "Test läuft …"; return; }
  out.textContent = "Test um " + r.at + ":\n" + (r.results.length
    ? r.results.map(x => JSON.stringify(x)).join("\n")
    : "kein fokussiertes Feld gefunden");
});
document.getElementById("diagBtn").onclick = () => {
  browser.tabs.query({ active: true, currentWindow: true }).then(tabs => {
    browser.runtime.sendMessage({ type: "odb-test-insert", tabId: tabs[0].id, diag: true });
    document.getElementById("diagResult").textContent = "Jetzt in den Text klicken …";
    setTimeout(() => window.close(), 600);
  });
};
document.getElementById("testInsert").onclick = () => {
  browser.tabs.query({ active: true, currentWindow: true }).then(tabs => {
    browser.runtime.sendMessage({ type: "odb-test-insert", tabId: tabs[0].id });
    document.getElementById("testResult").textContent = "Jetzt ins Dokument klicken …";
    setTimeout(() => window.close(), 600);
  });
};

browser.tabs.query({ active: true, currentWindow: true })
  .then(tabs => browser.runtime.sendMessage({ type: "odb-commands", tabId: tabs[0] && tabs[0].id }))
  .then(r => {
    document.getElementById("editor").textContent = "Aktives Textfeld: " + r.editor;
    const text = r.names.length
      ? r.names.length + " Namen:\n" + r.names.join("\n")
      : "(noch keine – einmal etwas sagen, dann erneut öffnen)";
    document.getElementById("cmds").textContent = text;
    document.getElementById("copyCmds").onclick = () => navigator.clipboard.writeText(text);
  });

browser.runtime.sendMessage({ type: "odb-replace-result" }).then(r => {
  const out = document.getElementById("replResult");
  if (!r) return;
  const txt = r.pending ? "Absatz-Test läuft …" : "Absatz-Test um " + r.at + ":\n" + (r.results.length
    ? r.results.map(x => "Start: " + x.start + "\n" + x.steps.map(st =>
        st.name + ": " + (st.ergebnis || st.result) + "\n  " + (st.note || "") +
        (st.direkt ? "\n  direkt:   " + st.direkt + "\n  nach 5 s:   " + st.nach_1_5s : "")).join("\n") +
        "\nEnde: " + x.end).join("\n\n")
    : "kein Textfeld gefunden");
  out.textContent = txt;
  out.parentElement.open = true;
  document.getElementById("copyRepl").onclick = () => navigator.clipboard.writeText(txt);
});
document.getElementById("replBtn").onclick = () => {
  browser.tabs.query({ active: true, currentWindow: true }).then(tabs => {
    browser.runtime.sendMessage({ type: "odb-test-replace", tabId: tabs[0].id });
    document.getElementById("replResult").textContent = "Jetzt in den Text klicken …";
    setTimeout(() => window.close(), 600);
  });
};
