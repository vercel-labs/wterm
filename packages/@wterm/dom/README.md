# @wterm/dom

DOM renderer, input handler, and orchestrator for [wterm](https://github.com/vercel-labs/wterm) — a terminal emulator for the web. No framework required.

Re-exports everything from `@wterm/core`, so this is the only package you need for vanilla JS usage.

## Install

```bash
npm install @wterm/dom
```

## Usage

```html
<div id="terminal"></div>

<script type="module">
  import { WTerm } from "@wterm/dom";
  import "@wterm/dom/css";

  const term = new WTerm(document.getElementById("terminal"));
  await term.init();
</script>
```

The built-in WASM binary is embedded in the package and imported only when needed — no extra setup required. Bundlers with code splitting emit it as a JavaScript chunk; deploy all emitted assets. Ghostty and custom `wasmUrl` loads do not request that chunk. To serve it separately instead, pass `wasmUrl`. The built-in core shares compilation across terminals while keeping their memory independent. Custom URLs are cached; use versioned URLs when updating the binary. See [WASM loading](../core/README.md#wasmbridge) for cache limits and streaming behavior.

## Scrollback rendering

History uses a bounded window of mounted rows. Scrolling reuses overlapping row
elements, and unchanged text and links keep their DOM nodes when output arrives.
The renderer compares generated content before updating the DOM, avoiding
temporary row construction and HTML parsing for retained rows. History content,
cell metadata, and backgrounds still refresh when needed; selection and copy
retain their existing behavior.

Partial row redraws reuse matching cell spans when most of the row is unchanged,
reducing layout work for Unicode text. When span styles and column widths stay
the same, text changes update existing text nodes without reparsing HTML.
Wide cells, graphemes, and box drawing
keep their column widths, and links and text decorations remain intact.

## Input accessibility

The terminal's input is a native multiline textbox named **Terminal** by default. Set `aria-label`, `aria-labelledby`, `aria-describedby`, or `aria-description` on the host element to name or describe that input. Changes stay synchronized; referenced labels and descriptions use the browser's normal ARIA precedence. For example:

```html
<h2 id="shell-heading">Build shell</h2>
<p id="shell-help">Commands run in the selected session.</p>
<div id="terminal" aria-labelledby="shell-heading" aria-describedby="shell-help"></div>
```

After initialization, the host defaults to `role="group"`; the textarea is the editable control. If you previously assigned `role="textbox"` and `aria-multiline` to the host yourself, remove those attributes or use `role="group"`. Explicit host roles are otherwise preserved. Do not hide the input from assistive technology.

Host `tabindex` applies to the input: `0` enables normal page tab entry and `-1` removes that tab stop. When supplied, WTerm sets the host itself to `-1` to avoid a duplicate stop and restores the latest requested value on destruction. Without `tabindex`, the input uses `0`. Use `term.focus()` for programmatic focus. Tab and Shift+Tab inside input still go to the terminal application for completion/navigation. Label and tab-order changes do not move focus.

**Keyboard exit:** Press **Escape**, then **Tab** to move focus to the next page control, or **Escape**, then **Shift+Tab** to move backward. There is no timeout between the keys. Any other key except Shift, a pointer press, paste, text input, composition, or loss of focus cancels the sequence. Escape still reaches the application unless it clears Select All. Ordinary Tab and Shift+Tab keep their terminal behavior. The browser determines the next focus target; WTerm does not send the exit Tab or a release from a key pressed outside the terminal to the application.

The input's accessible description includes the exit instructions after any host-provided description. Host `aria-describedby` references take precedence over `aria-description`.

Mounted output remains readable separately from input. Use `readText()` to present retained history in an accessible reader; live output announcements are off by default. Ancestor `aria-hidden` and `inert` still control whether a terminal is available.

## WebGL renderer

Pass `renderer: "webgl"` to paint live output on a WebGL2 canvas. Full-screen
redraws, images and large pane grids stop paying for DOM layout on every frame,
and all terminals on a page share one WebGL2 context. DOM text stays current for
selection, browser find and screen readers: it catches up when output goes
quiet and whenever the pointer or wheel touches the terminal. Selection, search
and scrolled-back history show the DOM text until the next live output. Without
WebGL2 the option falls back to `"dom"`.

## Inactive panes

Use `renderingPaused: true` when creating an inactive pane and
`term.setRenderingPaused(paused)` to change it. React, Vue, and Svelte expose
the same reactive prop. Parsing, history, core resizing, replies, titles, and
bells continue while painting is paused. Resuming schedules the latest state
on the next eligible frame without replaying output. Hidden browser documents
also pause painting; returning does not override the pane option.

Hosts still manage visibility, focus, `inert`, and `aria-hidden`; CSS visibility
alone does not pause rendering. New search scans, `readText()`, and Select All
wait for a paint before starting, and retain their normal cancellation rules.
Pending output announcements are discarded. Synchronized-output holds and
their recovery timeout still apply.

## Many terminals on one page

Each terminal using the built-in core is a separate WebAssembly instance. In
Chrome, a page can hold about a hundred live instances before the next `init()`
rejects with `WebAssembly.instantiate(): Out of memory`, although each one uses
about 2 MB. `destroy()` releases the instance, so the limit counts terminals
that exist at the same time.

`renderingPaused` stops painting but keeps the instance. For a page that can
show many terminals, such as a transcript or a log viewer, create each terminal
when it scrolls into view and destroy it when it leaves. Keep the output it
received and write it into a new terminal when it comes back. The built-in core
retains 1,000 scrollback lines, so that is all a new terminal needs. The
[ACP agent example](https://github.com/vercel-labs/wterm/tree/main/examples/acp-agent)
works this way.

## Output announcements

Set `announceOutput: true` in vanilla JavaScript, or pass the `announceOutput`
prop in React, Vue, or Svelte, to opt into polite screen-reader announcements.
It defaults to `false`. Change it without restarting the terminal using
`term.setOutputAnnouncements(enabled)` or the reactive component prop. The
local workspace provides an **Announce output** checkbox for each session.

Only the focused terminal in the active browser document announces output.
Leaving terminal input, opening the output reader, hiding the document, or
turning the option off clears pending announcements. Returning starts from
current text without replaying output received in the background.

Changes are sampled after painting at most once every 500 ms. Announcements
contain whole changed physical rows, with Unicode cells intact and trailing
padding removed; they can include shell echo or redrawn text. Recently scrolled
rows are included within the capture bounds. Unchanged text, styling changes,
and erased blank rows stay silent. Resizing and switching screens establish a
new baseline. Intermediate redraws can be coalesced, so this is a summary of
screen changes, not a lossless transcript. Use `readText()` to inspect retained
output explicitly.

Each burst allows at most 20 changed rows or 4,000 UTF-16 code units. When the
limit is exceeded, one notice replaces the text and announcements pause until
new terminal input, focus reentry, or toggling the option off and on. The DOM
retains only the latest batch. Captures are also bounded to 32,768 cells and
65,536 UTF-16 code units; oversized captures or output pruned before it can be
read produce the same pause notice without announcing partial text. Custom
cores should expose `getScrollbackDiscardedCount()` to avoid rereading shifted
rows when their history limit is reached. Route writes and resizes through
WTerm so announcements follow completed paints.

## WebMCP

Set `webmcp` to let agents in the browser drive the terminal through
[WebMCP](https://github.com/webmachinelearning/webmcp). It is off by default and
does nothing without a WebMCP provider.

```ts
const term = new WTerm(element, {
  webmcp: { name: "shell", description: "Project shell" },
  onData: (data) => socket.send(data),
});
```

All terminals in a document share four tools: `list_terminals`,
`read_terminal` (screen or scrollback text, optionally after waiting for text or
idle output), `type_in_terminal`, and `press_terminal_keys` (for example
`"Ctrl+C"` or `"ArrowUp"`, encoded for the program's current keyboard modes).
Agent input follows the keyboard path to `onData`. Pass `readOnly: true` to
expose only the read tools. Failed calls return `{"error": "..."}` because
providers drop thrown messages. Change the options later with
`term.setWebMCP(options)`, or withdraw the terminal with `term.setWebMCP(false)`.
See [WebMCP](https://wterm.dev/webmcp) for tool inputs and security guidance.

## WebSocket transport

`WebSocketTransport`, re-exported from `@wterm/core`, bounds outgoing data to
1 MiB and 1,024 queued messages by default. Use `onBackpressure` to pause
producers and catch buffer-limit `RangeError` to report input that was not
accepted. See the [transport contract](../core/README.md#websockettransport)
for configuration, queue properties, and reconnect/close behavior.

## Reading terminal output

`readText({ signal? })` returns a `Promise<string>` containing a plain-text snapshot of all retained history and the active screen, including unmounted rows. It preserves complete Unicode cells, joins confirmed soft wraps, keeps hard line breaks and blank rows, and trims hard-line padding. Cores without wrap metadata keep physical row breaks.

```ts
const controller = new AbortController();
const text = await term.readText({ signal: controller.signal });
// Display text in a labelled, read-only textarea or another accessible reader.
// controller.abort() cancels a pending capture.
```

Capture runs in small batches after the current frame paints. It does not focus the terminal, change selection, write to the clipboard, or mount extra history. A completed string stays unchanged when output arrives, history is pruned, or the terminal is resized or destroyed.

A write, resize, destruction, or newer `readText()` request rejects a pending capture with `AbortError`; an aborted signal rejects with its reason. Retry when output settles. Uninitialized terminals reject with an error. Capture is capped at 16,777,216 UTF-16 code units; larger output rejects with `RangeError` and never returns a partial result. Keep any previous snapshot until a replacement succeeds. Route core writes and resizes through WTerm so pending captures are invalidated correctly.

Framework users call `readText()` on their WTerm instance. The local workspace's **Read output** button opens a native read-only text area for keyboard navigation and copying, with **Refresh** and **Close** controls. Closing releases the snapshot and cancels pending work. This is an explicitly requested snapshot; it does not announce live output automatically.

## API

### `WTerm`

The main terminal class.

```ts
new WTerm(element: HTMLElement, options?: WTermOptions)
```

**Options:**

| Option | Type | Default | Description |
|---|---|---|---|
| `cols` | `number` | Measured or `80` | Initial column count; omitted dimensions are measured before core initialization when auto-resizing |
| `rows` | `number` | Measured or `24` | Initial row count; hidden or unmeasurable containers use the fallback |
| `wasmUrl` | `string` | — | Optional URL to serve the WASM binary separately (embedded by default) |
| `autoResize` | `boolean` | `true` | Auto-resize based on container dimensions |
| `maxImageWidth` | `number` | — | Maximum rendered Kitty image width in CSS pixels. Images larger than the limit are scaled down proportionally. |
| `maxImageHeight` | `number` | — | Maximum rendered Kitty image height in CSS pixels. Images larger than the limit are scaled down proportionally. |
| `cursorBlink` | `boolean` | Application-controlled | Force blinking on (`true`) or off (`false`); omit to follow the terminal (initially steady) |
| `announceOutput` | `boolean` | `false` | Politely announce bounded text changes while terminal input has focus; mutable via `setOutputAnnouncements()` |
| `scrollbackLines` | `number` | core default | Lines of history the core keeps (1,000 for the built-in and Ghostty cores); mutable without restarting |
| `renderingPaused` | `boolean` | `false` | Suspend painting for an inactive pane while parsing and terminal effects continue; mutable without restarting |
| `renderer` | `"dom" \| "webgl"` | `"dom"` | Paint live output with WebGL2 while DOM text keeps selection, search and screen readers; falls back to `"dom"` without WebGL2; fixed at mount |
| `webmcp` | `boolean \| WebMCPOptions` | `false` | Let in-page agents list, read, and type into the terminal through WebMCP; mutable without restarting. See [WebMCP](https://wterm.dev/webmcp). |
| `debug` | `boolean` | `false` | Enable debug mode. Exposes a `DebugAdapter` on the instance (`wt.debug`) for inspecting escape sequences, cell data, render performance, and unhandled CSI sequences. |
| `onData` | `(data: string) => void` | — | Called when the terminal produces data (user input or host response). When omitted, input is echoed back automatically. |
| `onBinary` | `(data: Uint8Array) => void` | — | Called with raw X10 mouse bytes when supplied. Send the bytes unchanged to a binary-capable transport. |
| `onTitle` | `(title: string) => void` | — | Called when the terminal title changes |
| `onBell` | `(count: number) => void` | — | Called with the number of BEL controls since the last delivery |
| `onClipboardWrite` | `(text: string) => void` | — | Application clipboard-write request; the host chooses whether to accept it |
| `onShellIntegration` | `(state: ShellIntegrationState) => void` | — | Latest shell-reported command state; requires OSC 133 and a supporting core |
| `onWorkingDirectory` | `(uri: string) => void` | — | Shell-reported OSC 7 URI; empty clears it. Requires a supporting core. |
| `onResize` | `(cols: number, rows: number) => void` | — | Called with the applied grid dimensions after resize or when initialization changes the requested size |
| `onSearchChange` | `(state: SearchState) => void` | — | Receives search progress, count, and active match changes |

**Methods:**

| Method | Description |
|---|---|
| `init(): Promise<WTerm>` | Load WASM and start rendering |
| `write(data: string \| Uint8Array)` | Write data to the terminal |
| `resize(cols, rows)` | Resize the terminal grid |
| `focus()` | Focus the terminal element |
| `setOutputAnnouncements(enabled)` | Enable or stop polite output announcements without moving focus |
| `setScrollbackLines(lines)` | Change how many lines of history the core keeps, dropping the oldest |
| `setRenderingPaused(paused)` | Pause pane painting while parsing and terminal effects continue; resuming schedules the latest state |
| `setWebMCP(options)` | Expose the terminal to in-page agents with `true` or `WebMCPOptions`, or withdraw it with `false` |
| `fit()` | Resize the grid to the element's current content box and font metrics; hidden or uninitialized terminals stay unchanged |
| `search(query, { caseSensitive? })` | Start plain-text search over retained history and the active screen |
| `findNext()` / `findPrevious()` | Select and reveal a match, wrapping at either end; return false if there are none |
| `scrollToRow(row, offsetPx?)` | Scroll so retained history `row` (0 = oldest retained row) is first visible, offset by `offsetPx` (default `0`), mounting target rows in the same render |
| `scrollToPrompt(-1 \| 1)` | Scroll to the previous/next shell prompt from the viewport top; returns whether scrolling moved |
| `getSearchState()` | Get query, caseSensitive, count, activeIndex, searching, and limited |
| `getSelectionText(): string \| null` | Read selected text with terminal line and cell semantics; returns null when unavailable |
| `hasSelection(): boolean` | Whether a copyable selection exists, including a Select All still scanning |
| `selectWord({ row, col }): boolean` | Select a word at a retained-buffer cell, including confirmed soft wraps |
| `selectLine(row): boolean` | Select the complete logical line containing a retained-buffer row |
| `selectRectangle(start, end): boolean` | Select inclusive column and row bounds, preserving spaces and physical line breaks |
| `readText(options?): Promise<string>` | Capture retained output without changing selection; accepts an optional `signal` |
| `selectAll(): Promise<boolean>` | Select all retained history and the active screen |
| `clearSelection()` | Clear custom selection and this terminal's native selection |
| `clearSearch()` | Cancel search and remove highlights |
| `destroy()` | Clean up event listeners and DOM |

After `init()` or `resize()`, `term.cols` and `term.rows` reflect the grid size
the core actually uses. Use these values, or the values passed to `onResize`,
when sizing a connected PTY. The built-in core currently supports up to
1024 columns and 512 rows; larger requests are clamped to those limits.

When a terminal application enables mouse tracking (1000, 1002, or 1003), WTerm sends reports in the active encoding. UTF-8 (1005), SGR (1006), urxvt (1015), and SGR pixel (1016) reports reach `onData`; forward those strings through a UTF-8 transport. Mode 1016 reports 1-based CSS-pixel coordinates relative to the visible grid, independent of device pixel ratio. Mode 1003 reports unpressed pointer movement once per cell for cell formats and once per CSS pixel for 1016.

X10 reports use `onBinary` when supplied, so raw bytes reach a binary-capable transport unchanged. Without `onBinary`, ASCII-only X10 reports reach `onData`; coordinates requiring non-ASCII bytes are skipped rather than changed by UTF-8 encoding. X10 coordinates above 223 and UTF-8 coordinates above 2015 cannot be represented and are skipped. Shift retains native text selection. Focus reports reach `onData` when mode 1004 is active.

Mouse reports come from the live terminal grid. Clicks and wheel gestures over
scrollback rows stay with the browser, and wheel gestures keep scrolling history
until the terminal reaches the bottom. When mouse tracking is active, hold
Shift while scrolling to move through history from the live viewport. A drag
started in the live grid still reports its release if the pointer leaves it.

`onBell` runs as BEL output is written, including during synchronized output.
Several bells in one write chunk are delivered as one count. BEL used to end
an OSC sequence does not ring. WTerm does not play sound automatically; the
host chooses whether to play sound, show a visual alert, or ignore the event.

Both cores expose application-requested block, bar, and underline cursors through
`CursorState.shape` and blink mode through `CursorState.blinking`. The renderer
updates these independently of dirty text rows, preserves cell colors during
blink-off frames, and shows a steady outline when unfocused. Custom cores can
omit the new fields for the existing steady block fallback. `cursorBlink`
overrides blinking when explicitly set; shape always follows the core.

WTerm implements the Kitty keyboard protocol when the active core exposes negotiated flags. The built-in and Ghostty cores support query, push, pop, set, OR, and NOT operations, with independent state for the primary and alternate screens. Cores without `kittyKeyboardFlags()` keep the legacy keyboard path unchanged.

When the browser identifies a printable AltGr key, WTerm lets its committed character pass through native text input even in Kitty keyboard mode. This also covers Control+Alt text typed with the right Alt key when the browser does not expose AltGraph state. Control+Alt chords without either AltGr signal retain their Kitty encoding.

Without Kitty keyboard negotiation, Shift, Alt, and Control modifiers on arrow,
Home/End, Insert/Delete, Page Up/Down, and F1–F12 keys use xterm-style CSI
sequences. Unmodified application cursor keys still use SS3 when the core
requests application mode. Browser-reserved shortcuts may never reach WTerm.

While the terminal is focused, handled key presses do not bubble to page-level
shortcut listeners. Control+K can reach the terminal instead of opening search.

Without Kitty keyboard negotiation, Control+Space sends NUL, Control+/ sends
US, Control+? sends DEL, and Control+Backspace sends BS. Control+Alt printable input stays on the
native text path in this mode so keyboard layouts using AltGr can enter
characters.

When an application enables xterm `modifyOtherKeys` level 2 (`CSI > 4 ; 2 m`)
and Kitty keyboard mode is not negotiated, keys whose legacy encoding loses a
modifier are sent as `CSI 27 ; modifier ; code ~`: Control and Alt with
characters, including Control+letter, Shift with letters and Space, Shift+Tab,
Alt+Tab, Alt+Enter, and Backspace with any modifier except Control alone. Other
keys keep their legacy encoding, and Meta shortcuts stay with the browser.
`CSI ? 4 m` reports the level, other `CSI > Pp m` changes return to legacy
input, and RIS resets it. Vim enables this mode for xterm terminals to map keys
such as Control+Shift+E apart from Control+E.

Browser keyboard events do not expose every native field the protocol can carry. WTerm reports physical functional and modifier keys from `KeyboardEvent.code`, text from `KeyboardEvent.key`, and shifted alternates when available. It does not invent the base-layout alternate, cannot synthesize release events the browser never delivers, and limits associated text to the current press event.

During IME composition, tentative text appears at the terminal cursor in the
browser's input field. The connected application receives only the committed
text. When composition starts while reading scrollback, WTerm returns to the
live viewport so the text and candidate window stay near the cursor.

On touch-first devices, the transparent input target stays at the terminal
cursor so tapping can open the soft keyboard and native paste menu. Holding
Backspace continues deleting through repeated browser input events. Paste
still follows the application's bracketed-paste mode when enabled.

WTerm honors synchronized output mode (CSI `?2026`) by painting the block atomically when the mode closes. Each synchronized block can hold rendering for at most one second from its opening sequence. Ordinary payload does not extend that deadline. If the deadline expires, WTerm resumes painting until a fresh synchronized block begins.

The built-in and Ghostty cores answer `CSI ?2026$p` with the mode's current set/reset status. WTerm forwards this and other core responses through `onData`, so a connected application can detect synchronized output support.

Ordinary writes schedule `requestAnimationFrame` directly. Multiple writes before the frame are coalesced into one render.

When a core provides `CellData.underlineStyle`, the renderer paints single,
double, curly, dotted, or dashed underlines; `"none"` suppresses the underline.
`underlineRgb` sets its resolved RGB color, otherwise it follows the displayed
foreground. Strikethrough remains solid in the text color when combined with
an underline. Decorations preserve text selection, cell widths, links, and
scrollback. Ghostty provides these fields; cores that omit them retain single
underlines through the existing `0x08` flag.

When a terminal core supplies `CellData.chars`, the renderer paints that complete grapheme string instead of only the cell's base code point.

When a core supplies OSC 8 metadata through `CellData.linkUri` and `CellData.linkKey`, the renderer groups the covered cells into native anchors. Only absolute HTTP and HTTPS URIs become clickable. Invalid, relative, and executable schemes render as ordinary terminal text.
While hovering an anchor, holding Command on macOS or Control on Windows and Linux reveals its underline and pointer cursor. Plain clicks remain terminal interaction. Command-click, Control-click, or native keyboard activation when an anchor receives focus opens the link. Modified link activation remains available while SGR mouse tracking is active and is not forwarded to the terminal application.

WTerm answers xterm/Kitty pixel geometry queries (`CSI 14 t` and `CSI 16 t`) from the rendered terminal element and forwards the reports through `onData`, so Kitty graphics clients can size and place images in the browser.

Queries can span text and byte writes, including while rendering is paused.
Ordinary byte output is scanned directly without creating a decoded string copy.

Scrollback normally keeps only the visible rows plus overscan mounted in the DOM. Up to 1,000 selected history rows can also stay mounted, separately from a distant viewport. Gaps remain virtualized. Native browser find and accessibility inspect mounted rows, not every retained history row. Small scrolls reuse the mounted overscan window until the viewport approaches its edge. Larger scrolls update the window, while new output follows the exact bottom only when the terminal was already there.

Use `term.scrollToRow(row, offsetPx?)` to jump to any retained row (`0` is the oldest retained row) with an optional pixel offset (default `0`). WTerm mounts the target rows in the same render frame before moving `scrollTop`, avoiding a blank frame when jumping outside the current overscan window. The target is clamped to the valid scroll range, adjusts for scrollback rows discarded before the frame renders, and stops following output unless the resolved target lands within 5 px of the bottom (WTerm's bottom-pinning threshold). Calls before `init()`, after `destroy()`, on the alternate screen, or with non-finite arguments are ignored. Calls while rendering is paused or synchronized output is held apply on the next eligible render unless a manual user scroll withdraws the target first.

With the built-in and Ghostty cores, scrolling reuses the content of overlapping history rows and reads only rows entering the window. Output, theme changes, resize, and history changes refresh the content. Custom cores without a discarded-history count refresh mounted history on every render.

WTerm owns scrollback anchoring when old history is discarded. The package stylesheet disables browser-native scroll anchoring on the terminal scroller so rollover produces one deterministic adjustment across browsers.

### Selecting and copying text

Use the browser's normal selection and Copy action. WTerm supplies plain text for a native selection, including retained history between two mounted endpoints. When a retained row is wider than the current grid, only the cells that fit are copied and the row keeps its physical break. With Ghostty, confirmed soft wraps are joined, so a wrapped command copies as one line; explicit newlines remain `\n`. Cores without row-wrap metadata, including the built-in core, keep physical row breaks.

Copy preserves complete cell graphemes, emoji, CJK, block glyphs, and box-drawing characters. Selecting part of a multi-code-point cell copies that whole cell. Wide-cell continuations and flagged right-edge spacer heads add no text. Hyperlinks copy their displayed text without HTML or URLs. Trailing ASCII spaces are removed when selection reaches a hard row's right edge; spaces within text, across soft wraps, or at a partially selected row end are preserved.

```ts
const text = term.getSelectionText();
if (text !== null) {
  // Use in your own selection actions; this method does not write the clipboard.
  console.log(text);
}
```

The method reads the painted text, including while synchronized output holds a newer frame. Filling unmounted history needs a current frame and a selection of at most 1,000 physical rows and 1,048,576 UTF-16 units. It returns `null` for a collapsed or unavailable selection, selections extending outside this terminal, multiple ranges, or a gap it cannot fill. In those cases, Copy keeps the browser's normal behavior. Input-field selections and previously handled copy events are also left to the host. An all-padding selection can return an empty string.

`hasSelection()` reports the state Copy uses. It is `true` for a native selection wholly inside the terminal and for a Select All or rectangular selection, including one whose scan is still running, so it answers before `getSelectionText()` stops returning `null`. It stays `true` after `selectAll()` resolves and returns to `false` when output, input, or `clearSelection()` drops the selection. A host that decides keys before WTerm does can check it to learn whether Escape will clear a selection rather than reach the application.

With Ghostty's current WASM binary, WTerm tracks both selection edges through output scrolling and resize/reflow and restores the native highlight, including backward selections. If selected text changes, an edge is discarded, or the application resets or switches screens, the selection clears. The copied text stays tied to what was selected. Resize reports applied dimensions immediately and rebuilds the DOM on the next paint frame.

Preservation covers native selections of at most 1,000 physical rows and 1,048,576 UTF-16 units. Reflow beyond the row limit clears a tracked selection. Larger selections, cores without `trackPosition`, and new selections made while an older frame awaits rendering retain native browser behavior and may change or clear on rendering. Select after the current frame has painted for tracked preservation. Native selection begins in mounted text. The method is available through the underlying WTerm instance in every framework binding.

#### Words and logical lines

Double-click a word or path to select it. Triple-click a row to select its complete logical line, including confirmed soft wraps and unmounted history. Single-click dragging keeps native browser selection. Hold Shift to select live text when an application reports mouse input; history stays selectable without Shift. Modified link clicks retain their normal behavior.

```ts
// Coordinates start at the oldest retained row; columns are terminal cells.
term.selectWord({ row: 10, col: 4 });
term.selectLine(10);
console.log(term.getSelectionText());
```

Both methods return `true` when a native selection is created. They return `false` for invalid coordinates, an unavailable or pending frame, or a range beyond 1,000 physical rows or 1,048,576 UTF-16 units. Mouse gestures fall back to browser selection in those cases. Route writes and resizes through WTerm and select after painting. Successful selection replaces Select All and releases terminal input focus so normal Copy works across browsers. Framework users access these methods through their WTerm instance.

Words use Ghostty's default boundary characters: spaces, tabs, quotes, backticks, vertical bars (including `│`), colons, semicolons, commas, parentheses, square/curly/angle brackets, and dollar signs. Adjacent boundary characters form their own run. Slashes, dots, hyphens, underscores, and Unicode text remain together. Either half of a wide glyph selects its complete grapheme. Line selection preserves indentation, trims trailing hard-line padding on copy, and excludes the next explicit newline. Unknown wrap boundaries, including the built-in core's, stop expansion at the physical row. These native selections use the preservation behavior described above.

#### Rectangular selection

Hold Alt (Option on macOS) and drag to copy columns from tables or logs. Hold Shift+Alt in the live screen of a mouse-reporting application. Drag beyond the top or bottom edge to scroll through history.

```ts
term.selectRectangle({ row: 10, col: 4 }, { row: 14, col: 12 });
const text = term.getSelectionText();
term.clearSelection();
```

Corners are inclusive and may be supplied in either direction. Row zero is the oldest retained physical row; columns are terminal cells. Each selected row becomes a separate line, even across soft wraps. Selected spaces, including trailing padding, remain intact. Wide glyphs intersecting either edge expand to the complete grapheme, and highlights follow that expansion.

`selectRectangle(start, end)` focuses terminal input and returns `true` when the complete snapshot is ready. Copy with Cmd+C, Ctrl+C, or Ctrl+Shift+C; Escape clears it. The method returns `false` for invalid coordinates, an unavailable or pending frame, or an oversized rectangle. A rejected request leaves the previous selection intact unless focus handling changes the terminal. Bounds are 1,000 rows, 1,048,576 UTF-16 units, and `rowCount * (selectedWidth + 1) <= 65,536`. No truncated prefix is exposed.

The snapshot includes unmounted history without mounting extra rows. Only mounted rows are highlighted, using `--term-selection-bg`. Scrolling preserves it; any WTerm write or resize, new input, pointer selection, focus outside the terminal, replacement selection, or destruction clears it. Route core mutations through WTerm and select after painting. Framework users access this method through their WTerm instance.

#### Select All

Press **Cmd+A** or **Ctrl+Shift+A** while terminal input is focused to select all retained history and the active screen. **Ctrl+A** still reaches the shell. Copy with **Cmd+C**, **Ctrl+C**, or **Ctrl+Shift+C**. The shortcuts also work with Kitty keyboard mode. Escape clears Select All without sending Escape to the application.

```ts
if (await term.selectAll()) {
  console.log(term.getSelectionText());
}
term.clearSelection();
```

`selectAll(): Promise<boolean>` captures the complete buffer in cancellable batches after painting. It resolves `true` when ready, or `false` if unavailable, cancelled, or too large. It uses the same line/cell semantics as native Copy and includes blank screen rows. Only the active screen and its retained history are included; discarded history and the inactive screen are excluded. Virtual highlights do not mount extra rows or create a browser DOM selection. Set `--term-selection-bg` to customize their color. These methods are available through the underlying WTerm instance in every framework binding.

Select All retains at most 16,777,216 UTF-16 units. It never exposes or copies a truncated prefix. While preparing, `getSelectionText()` returns `null` and Copy is withheld; `hasSelection()` is already `true`. Wait until “Selecting terminal text…” disappears before copying. A visible status reports cancellation during capture or failure. Selection remains intact while scrolling. Any `write` or `resize`, new input, pointer selection, focus outside the terminal, replacement selection, or destruction clears it. Route core mutations through WTerm. `clearSelection()` also clears a native selection wholly inside this terminal, leaving selections elsewhere untouched.

### Terminal search

```ts
term.onSearchChange = ({ count, activeIndex, searching, limited }) => {
  console.log({ count, activeIndex, searching, limited });
};
term.search("connection refused", { caseSensitive: false });
// Call from your Find controls:
term.findNext();
term.findPrevious();
term.clearSearch();
```

Search reads all retained rows, including unmounted history, in cancellable batches. Scanning yields to browser tasks after a soft 4 ms budget so input and rendering can continue. It uses message tasks where available to avoid nested-timer delays during long searches, with a timer fallback. Single-character cells that cannot start or continue a match skip coordinate bookkeeping, reducing work for sparse or absent matches. Matches appear in chronological order; the first result is selected and revealed. `activeIndex` is zero-based, or -1 with no results. Navigation wraps among the matches found so far. Highlights preserve native text nodes and selection. Set `--term-search-match`, `--term-search-active`, and `--term-search-border` to customize their colors.

Ghostty joins confirmed soft wraps, including the history/screen boundary. Explicit newlines and unknown row boundaries separate matches; the built-in core currently searches each physical row independently. Search uses cell grapheme strings, omits wide-cell continuations and flagged spacer heads, and highlights the entire cell for partial-grapheme matches. Spaces, including terminal blank-cell padding, are literal; queries do not span hard line breaks. Regular expressions are not interpreted.

Case-insensitive matching is the default. It lowercases each Unicode code point independently using JavaScript's locale-independent `toLowerCase()`, without normalization or full case folding: `é` differs from `e` plus a combining acute, `ß` differs from `ss`, and final sigma differs from sigma. Lowercase expansions retain their original cell positions.

Queries are limited to 1,024 UTF-16 code units (`RangeError` otherwise). Up to 10,000 matches are retained; `limited` becomes true when another match exists. Narrow the query to reach additional matches. Empty queries cancel search. Output, pruning, resize, and screen switches clear stale results and restart after painting; continuous changes can delay completion. Refresh selects the first new result without scrolling away from the user's position. Synchronized output is searched after its paint is released. Destroying WTerm cancels outstanding work. Route mutations through WTerm's `write` and `resize` methods so search can track them.

`SearchOptions` and `SearchState` are exported from `@wterm/dom` and the framework packages. Framework users can access these methods and `onSearchChange` through the underlying WTerm instance. The host owns Find controls and shortcuts; the local workspace includes both.

### Terminal images

The DOM renderer consumes the optional `TerminalCore.getGraphicsState()` and
`getGraphicsImage()` methods when both are present. It creates a separate,
absolute canvas overlay for visible pinned placements, using copied RGBA bytes
and the same retained-row coordinates as text and scrollback. Images are
pointer-transparent, non-focusable, and `aria-hidden`; terminal rows remain the
semantic surface for selection, copy, keyboard input, and screen readers.

The built-in core deliberately does not provide image data. Use
`@wterm/ghostty` for direct Kitty Graphics Protocol PNG/RGB/RGBA output. Image
state is transient and is isolated per primary/alternate screen. Replacement,
deletion, scrollback movement, resize, and screen changes invalidate the layer;
off-screen placements are not materialized, and canvases do not add scroll
height. Implicit Kitty placements (the common auto-sized form) align with the
terminal content origin and reserve their rendered height in the visual text
flow, so a prompt produced after an image appears under the image instead of
behind it.

Set `maxImageWidth` and/or `maxImageHeight` on `WTerm` to constrain rendered
image dimensions in CSS pixels; the image keeps its aspect ratio and is never
scaled up. These are display limits and do not reduce decoded image memory.

Image pixels are decorative until an accessible description contract exists.
Applications should provide equivalent textual context when image meaning is
important. Unsupported protocols and non-direct Kitty media are ignored safely.
The browser overlay caps each destination canvas to the active terminal's pixel
area and enforces a 32 MiB total backing-store budget, independently of the
Ghostty decoded-image budget; placements that do not fit are skipped.

### `WebSocketTransport`

Connect to a PTY backend over WebSocket (re-exported from `@wterm/core`).

```ts
import { WTerm, WebSocketTransport } from "@wterm/dom";

const term = new WTerm(el, { cols: 80, rows: 24 });
await term.init();

const ws = new WebSocketTransport({
  url: "ws://localhost:8080/pty",
  onData: (data) => term.write(data),
});

ws.connect();
term.onData = (data) => ws.send(data);
```

## Themes

Import the stylesheet and apply a theme class to the terminal element:

```js
import "@wterm/dom/css";
```

Built-in themes: `theme-solarized-dark`, `theme-monokai`, `theme-light`. Apply via class name:

```js
element.classList.add("theme-monokai");
```

All colors use CSS custom properties (`--term-fg`, `--term-bg`, `--term-color-0` through `--term-color-15`, etc.) so you can define your own theme with plain CSS.

In the DOM renderer, `--term-block-bg` sets the background of the part a block element (`▀` through `▟`) leaves empty, when the cell keeps the default background. It falls back to `--term-bg`, and an application background set with OSC 11 takes precedence. To let the page show through a translucent terminal, set both:

```css
#terminal {
  background: transparent;
  --term-block-bg: transparent;
}
```

Text drawn in the default background color, such as inverse cells and the text under a focused block cursor, keeps `--term-bg`.

Applications can set the default foreground, background, and cursor colors
with OSC `10`, `11`, and `12`, in both cores. The background reaches the
container's padding and the cells that keep it, so a full-screen application
draws no frame in the CSS theme color around its own. OSC `110`, `111`, and
`112` reset the corresponding color to the current CSS theme, including theme
changes made while an override was active. Explicit SGR cell colors are
unaffected. Inverse cells swap the actual foreground/background, including
default colors, in both cores.

Application overrides are separate from `--term-fg`, `--term-bg`, and
`--term-cursor`; the renderer never overwrites these host theme properties.
Updates follow normal rendering, including synchronized output and paused
panes. Destroying the terminal removes its overrides. Older Ghostty WASM
binaries retain CSS theme defaults.

For direct `Renderer` use, pass `{ colorHost: element }` if the themed host
differs from the grid container. Otherwise overrides apply to the supplied
container. `WTerm` supplies its host automatically. Custom cores can expose
`getColorOverrides()` as described in `@wterm/core`.

Use a monospace font through `--term-font-family`. Cells use its measured width,
so braille, box drawing, and other fallback glyphs cannot push later columns out
of alignment. Wide characters occupy two cells. Glyph ink can extend past a
cell's advance, preserving italic and fallback glyphs without moving adjacent
columns; the viewport still clips output at its edges. Fractional
`--term-row-height` values are preserved during initialization. Widths update
when fonts load or the font size changes, including
with `autoResize: false`. Unicode text remains selectable and OSC 8 links keep
their text together.

Common light, heavy, and rounded box-drawing characters keep their strokes
connected across cell edges even when the selected font leaves gaps. The
characters remain selectable and copy as text.

The cursor keeps its active appearance while the mouse is pressed in the
terminal, including native text selection. After release, its appearance follows
input focus; clicking without selecting text focuses the terminal input.

Colored and reversed cells keep their backgrounds within their columns, including
the last column and rows in scrollback. A complete row with one shared, opaque
background extends that color to the container's right edge, so full-width
status bars stay filled. Mixed, dim, or hidden cells do not change the background
behind neighboring cells or other rows.

## Updating host colors

Use `wt.setThemeColors(colors)` to update a running terminal's foreground,
background, cursor, and 16 ANSI colors together. The method sets the corresponding
CSS custom properties and forwards the defaults to a supporting core. It repaints
live and retained rows without writing escape sequences, restarting the parser,
or clearing application color overrides. Painting still respects synchronized
output, hidden pages, and paused panes.

```ts
wt.setThemeColors({
  foreground: 0x383a42,
  background: 0xfafafa,
  cursor: 0x526fff,
  palette: [
    0x383a42, 0xe45649, 0x50a14f, 0xc18401,
    0x4078f2, 0xa626a4, 0x0184bc, 0xa0a1a7,
    0x4f525e, 0xe45649, 0x50a14f, 0xc18401,
    0x4078f2, 0xa626a4, 0x0184bc, 0xffffff,
  ],
});
```

`TerminalThemeColors` uses opaque integer RGB values from `0` to `0xffffff`
and exactly 16 palette entries; invalid values throw `RangeError` before changes
are applied. Values are copied and can be set before `init()`. Indices 16–255 and
explicit RGB cell colors are unchanged. Application overrides take precedence;
OSC resets return to the latest host defaults. The inline properties set by this
method take precedence over theme classes; call it again to change those colors.
Pass `null` to remove them and return to the CSS theme.

OSC 10 and OSC 11 color queries are answered, in both cores, with the colors
the terminal element's CSS resolves to when the query arrives, so theme classes
and `prefers-color-scheme` changes need no extra calls. Colors set with
`setThemeColors()` take precedence until it is called with `null`.

With Ghostty, use the updated bundled WASM asset to synchronize indexed colors
and foreground/background query replies. Older WASM assets retain their existing
engine defaults. Custom cores may implement the optional
`TerminalCore.setThemeColors()` hook; without it only the CSS defaults update.
Framework users can call the same method on the WTerm instance from `onReady`
or their imperative handle's `instance`.

## Application clipboard requests

With Ghostty, `onClipboardWrite(text)` receives OSC 52 writes as output is
parsed, including while rendering is paused or synchronized. WTerm never reads
or writes the browser clipboard automatically. A missing handler discards the
request; attaching one later does not replay it. The handler is mutable.

Show the requested text and apply your host policy before calling
`navigator.clipboard.writeText(text)` from a user action. Keep a stable preview
if newer requests arrive, and handle browser permission failures. The local
workspace demonstrates this with **Review clipboard request** and **Copy**.

Ghostty accepts the default or `c` selector and valid base64-encoded UTF-8 up to
65,536 decoded bytes. Empty text requests a clear. Queries, unsupported
selectors, invalid text, and oversized requests are ignored. Several writes
within one parsed chunk may coalesce to the latest valid request. The built-in
core, custom cores without `getClipboardWrite()`, and older Ghostty WASM assets
produce no requests.

## Working directories

With Ghostty, `onWorkingDirectory(uri)` receives raw OSC 7 directory reports, including
while rendering is paused. An empty string clears the value.
Treat the URI as untrusted metadata. See
[Working directories](https://wterm.dev/configuration#working-directories) for
the contract, limits, and shell setup.

## Shell integration

With Ghostty and a shell that emits OSC 133 markers, `onShellIntegration(state)`
receives the latest `{ phase, exitCode }` as output is parsed, including in hidden
panes and synchronized output. `phase` is `unknown`, `prompt`, `input`, `running`,
or `complete`. The last reported exit code survives prompt redraws until the
next command starts; absent or invalid codes are `null`. A terminal reset
reports `unknown` and clears the code. Multiple markers in a parser chunk
coalesce into one current-state snapshot, so this callback is not a command log.
The built-in core, custom cores without the optional hook, and older Ghostty
binaries do not report shell state. Shell configuration is owned by the host.
See [Shell integration](https://wterm.dev/configuration#shell-integration).

Call `term.scrollToPrompt(-1)` for the previous prompt or `term.scrollToPrompt(1)`
for the next. Navigation starts at the viewport's top row and stops at either
end without wrapping. It uses retained OSC 133 metadata, including unmounted
history, groups multiline prompts, and follows Ghostty reflow and pruning.
Prompts in the live screen scroll to the bottom as far as the viewport permits.
It preserves focus, selection, and the Find query, and sends no shell input.
The method returns `false` when no scrolling occurs, including unsupported cores
or older WASM, the alternate screen, hidden/paused terminals, and synchronized
output that is holding a paint. The library installs no navigation shortcuts.

## License

Apache-2.0
