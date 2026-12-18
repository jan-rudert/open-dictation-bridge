# Open Dictation Bridge

Full Text Control for **Dragon NaturallySpeaking** in **Firefox**: dictate, select and correct
text in web forms by voice, the way Dragon's own extension does in Chrome and Edge.

> Independent open-source project. Not affiliated with, endorsed by or supported by
> Nuance Communications or Microsoft. "Dragon" and "NaturallySpeaking" are trademarks
> of their respective owners. Requires a licensed Dragon installation.

## How it works

Dragon 16 still ships a browser host for Firefox (`dgnria_nmhost_FF.exe`) but no longer a
working Firefox extension. Open Dictation Bridge is a new extension, written from scratch,
that talks to that host via Firefox's standard native-messaging interface.
See [docs/PROTOCOL.md](docs/PROTOCOL.md).

## Status

| Version | Scope |
|---|---|
| 0.1 | Text fields and text areas: dictate, "select …", correct, delete |
| 0.2 | Click commands: "click …", "show links", "choose n", list box options |
| 0.3 | Simple dictation mode for rich editors; command list in popup |
| 0.4 | Full Text Control in rich editors (contenteditable, e.g. Miro, webmail); hand-cursor targets; more realistic clicks |
| later | Google Docs, Microsoft 365 web, Miro |

Tested with Dragon Professional 16.00.200 and Firefox ESR 153 on Windows 11.

## Installation (development version)

1. Register the Dragon host for your Windows user (no admin rights needed):
   ```
   powershell -ExecutionPolicy Bypass -File native-host\install.ps1
   ```
2. Load the extension in Firefox: `about:debugging#/runtime/this-firefox` →
   "Load Temporary Add-on…" → `extension\manifest.json`.
3. Start Dragon, open any web page, click into a text field and dictate.

To remove: `native-host\uninstall.ps1`.

## Privacy

The extension only exchanges text with Dragon on your own computer. Nothing is sent to
any server. Password field contents are never read. The debug log in the toolbar popup
records message types and lengths, never the text itself.

## License

MIT – see [LICENSE](LICENSE).
