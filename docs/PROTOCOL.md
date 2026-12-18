# Dragon Browser Host Protocol (as observed)

This document describes how a browser extension talks to the Dragon NaturallySpeaking
browser host (`dgnria_nmhost_FF.exe`, shipped with Dragon 16). It was written from
observing the message traffic and from studying how the vendor's Chrome/Edge extension
behaves, for the purpose of interoperability. Open Dictation Bridge is implemented from
this description; it contains no vendor code.

Status: working notes, Dragon Professional 16.00.200.121, host reports `appVersion` 1.52.0.5019.

## 1. Transport

- WebExtension **native messaging** (stdio, length-prefixed JSON) – standard Firefox API.
- Dragon installs `dgnria_nmhost_FF.exe` in `…\NaturallySpeaking16\Program\`.
- Dragon's own registration (`com.nuance.dgnria`) only allows the vendor's extension ID.
  The executable itself **does not check the caller**: a separate registration under
  `HKCU\Software\Mozilla\NativeMessagingHosts\<own name>` pointing to the same .exe with
  our own extension ID works (verified 2026-12-18).
- One native port serves all tabs. Every message carries `pageId` (we use the Firefox tab id).

## 2. Extension → Dragon ("requests")

Envelope: `{ "pageId": <tab>, "type": "request", "fnName": <name>, "data": <payload> }`

| fnName | data | When |
|---|---|---|
| `connect` | JSON **string** `{"devicePixelRatio": n}` | once per page load (top frame) |
| `disconnect` | – | page unload / tab closed |
| `setSuspendState` | `{ "suspended": bool }` | after connect, and when the tab becomes (in)active |
| `setDictationActive` | `{ "active": bool, "useNatText": bool }` | focus enters / leaves a supported text field |
| `setActiveURL` | `{ "url": string }` | right after `setDictationActive(true)` |
| `onUserInteraction` | `{ "jsonData": "<JSON string>" }` e.g. `{"type":"activateEditor"}`, `{"type":"invoked_click"}` | editor activation, clicks |
| `log` | `{ "logLevel": n, "message": s }` | optional |

`useNatText: true` asks Dragon to fall back to its simple text injection ("NatText")
instead of Full Text Control. We send `false` for fields we fully support.

## 3. Dragon → extension ("delegate calls")

Envelope: `{ "pageId": <tab>, "id": <msgId>, "fnName": <name>, "jsonData": "<JSON string>" }`

Answer: `{ "pageId", "msgId": <id>, "type": "jsDelegate-response", "success": bool, "jsonData": "<JSON string>" }`
(`jsonData` is always a JSON-encoded string, e.g. `"false"`, `"\"\""`, `"null"`.)

| fnName | Input | Answer (decoded) |
|---|---|---|
| `engineStateChanged` | `{engineState, langId, appVersion, strings{…}}` | **no answer** |
| `getSuspendState` | – | `true` if this page is not the focused tab |
| `sync` | – | `null` (page should refresh its clickable list first) |
| `getCommands` | – | array of triggers `{id, trigger, isFullText}` |
| `invokeCommand` | `{ids:[…], recognizedText, handleClick}` | `null`, or `{left, top}` when `handleClick` is false |
| `cancelDisambiguation` | – | no answer needed |
| `getActiveEditorId` | – | string id of the focused editor, `""` if none |
| `getChanges` | – | `{text, selStart, selLength, visibleStart, visibleLength}` |
| `makeChanges` | `{blockStart, blockLength, text, selStart, selLength, formatCommand}` | `null` |
| `getCharacterRectangle` | `{position}` | `{left, top, right, bottom, leftOffset, topOffset}` |
| `getLineParagraphTerminators` | – | `{Line: "\r\n", Paragraph: "\r\n\r\n"}` |
| `getExtensionVersion` | – | `{version}` |
| `getDebugInfo` | – | `{version, windowName, windowUrl}` |

`engineState`: 1 = stopped, 2 = no profile, 3 = ready, 4 = error.
`langId` is a Windows LCID (1031 = German). `strings` contains the localized command
words (`"click %1"` → `"klick %1"`, `"choose %1"` → `"nimm %1"`, `"show links"` …).

### Observed sequence per utterance
`getActiveEditorId` → `getSuspendState` → `sync` → `getCommands`, sent to **every** connected
page. Editing calls (`getChanges`, `makeChanges`, …) only follow when a page reports an
active editor and is not suspended.

## 4. Text model (Full Text Control)

- Text is exchanged as a flat string with **Windows line endings (`\r\n`)**; all offsets
  refer to that string. Browser fields use `\n` internally, so offsets must be converted
  in both directions.
- `getChanges` returns the whole field text plus the current selection.
  `visibleLength: -1` means "whole text is considered visible".
- `makeChanges`: replace `[blockStart, blockStart+blockLength)` with `text`
  (skip if both are empty), then set the selection to `[selStart, selStart+selLength)`.
  Offsets in `selStart` refer to the text **after** the replacement.
- Fields without a selection API (`type=email`, `type=number`) report empty text; text is
  then only appended. Password fields: we deliberately never send their content.

## 5. Coordinates

`getCharacterRectangle` positions Dragon's correction menu. Values are **device pixels**:
`left/top` relative to the frame's viewport × `devicePixelRatio`;
`leftOffset/topOffset` = `mozInnerScreenX/Y × devicePixelRatio` (screen position of that viewport).

## 6. Clickables (click commands)

On Windows the host does the phrase matching itself; the extension only supplies a flat
list of triggers in `getCommands`:

```
{ "id": <number>, "trigger": "<phrase>", "isFullText": <bool> }
```

- **Clickable elements** (links, buttons, check boxes, radio buttons, list boxes, text
  fields …) are reported with `isFullText: true`, one trigger per name the element can be
  called by: its visible text, `aria-label`, `<label>`, `title`, `alt`, `value`, plus a
  generic type word taken from `strings` (`"button"` → "Schaltfläche", `"text link"` →
  "Text-Link", `"image"` → "Bild", `"check box"`, `"radio button"`, `"list box"`,
  `"edit box"`/`"text field"`/`"type text"`). The phrase is *not* prefixed with
  "klick" – Dragon adds the `"click %1"` form and allows partial phrases itself.
  Phrases are reduced to letters, digits, spaces, `.` and `@`.
- **Built-in commands** use `isFullText: false` and the localized string verbatim:
  `"show links"` → "Links anzeigen"; while numbers are shown, `"choose %1"` → "nimm 1",
  "nimm 2" … and `"cancel"` → "{abbrechen|Nummerierung ausblenden}" (Dragon list syntax).
- When a list box (`<select>`) has focus, each option is offered as "nimm <option text>".

`invokeCommand` delivers the ids of **all** triggers that matched the utterance:
- one element → click it, answer `null`;
- several elements (e.g. "klick Schaltfläche") → show numbers next to them, answer `null`;
  the next `getCommands` then contains the "nimm n" triggers;
- `handleClick: false` → do not click, answer `{left, top}` of the element relative to the
  top window's viewport (CSS px) so Dragon can click itself.

`sync` precedes every `getCommands`; the page re-scans visible clickables at that point.
While the user is dictating into the same text field, re-scanning can be skipped.
Pages that are suspended (background tabs) answer an empty command list.
