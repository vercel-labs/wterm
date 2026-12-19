import type { CellData, TerminalCore, TerminalRowMetadata } from "@wterm/core";
const BLANK: CellData = { char: 0, fg: 256, bg: 256, flags: 0 };
export interface RowInfo {
  history: boolean;
  index: number;
  cols: number;
  clipped: boolean;
  metadata: TerminalRowMetadata | null;
}
type BulkRowCore = TerminalCore & {
  readRowText?(
    history: boolean,
    index: number,
    startCol: number,
    endCol: number,
    trimTrailing: boolean,
  ): string | null;
};
/** Retained rows: scrollback history plus the live grid. */
export function retainedRowCount(core: TerminalCore): number {
  return core.getScrollbackCount() + core.getRows();
}
/** Resolve a retained row to its core index, width and wrap metadata. */
export function rowInfo(
  core: TerminalCore,
  history: number,
  row: number,
  maxHistoryCols = Infinity,
): RowInfo {
  if (row < history) {
    const index = history - 1 - row;
    const length = core.getScrollbackLineLen(index);
    const clipped = length > maxHistoryCols;
    return {
      history: true,
      index,
      cols: clipped ? maxHistoryCols : length,
      clipped,
      metadata: clipped
        ? null
        : (core.getScrollbackRowMetadata?.(index) ?? null),
    };
  }
  return {
    history: false,
    index: row - history,
    cols: core.getCols(),
    clipped: false,
    metadata: core.getRowMetadata?.(row - history) ?? null,
  };
}
/** Read a retained row range through the core's bulk text path when provided. */
export function readBulkRowText(
  core: TerminalCore,
  info: RowInfo,
  startCol: number,
  endCol: number,
  trimTrailing: boolean,
): string | null {
  const hasOwn = Object.prototype.hasOwnProperty;
  if (
    !hasOwn.call(core, "readRowText") &&
    hasOwn.call(core, info.history ? "getScrollbackCell" : "getCell")
  )
    return null;
  return (
    (core as BulkRowCore).readRowText?.(
      info.history,
      info.index,
      startCol,
      endCol,
      trimTrailing,
    ) ?? null
  );
}
/** Read a cell from a row resolved by rowInfo. */
export function readCell(core: TerminalCore, info: RowInfo, col: number) {
  return info.history
    ? core.getScrollbackCell(info.index, col)
    : core.getCell(info.index, col);
}
/** Read a retained cell; a column past a history line's stored width is blank. */
export function readRowCell(
  core: TerminalCore,
  history: number,
  row: number,
  col: number,
): CellData {
  if (row < history) {
    const index = history - 1 - row;
    return col < core.getScrollbackLineLen(index)
      ? core.getScrollbackCell(index, col)
      : BLANK;
  }
  return core.getCell(row - history, col);
}
/** False for wide continuation cells and spacer heads, which hold no text. */
export function hasCellText(cell: CellData): boolean {
  return cell.width !== 0 && !cell.spacerHead;
}
/** Canonical text for a cell, with a fast path for ASCII code points. */
export function cellText(cell: CellData): string {
  if (cell.chars !== undefined) return cell.chars;
  const code = cell.char || 32;
  return code < 0x80 ? String.fromCharCode(code) : String.fromCodePoint(code);
}
function spacesOnly(text: string): boolean {
  if (text.length === 0) return false;
  for (let index = 0; index < text.length; index++)
    if (text.charCodeAt(index) !== 32) return false;
  return true;
}
/** Extract a retained row's text between two columns, trimming trailing spaces on request. */
export function extractRowText(
  core: TerminalCore,
  history: number,
  row: number,
  startCol: number,
  endCol: number,
  trimTrailing: boolean,
  info = rowInfo(core, history, row, endCol),
): string {
  const bulk = readBulkRowText(core, info, startCol, endCol, trimTrailing);
  if (bulk !== null && !info.clipped) return bulk;
  const fromHistory = info.history;
  const rowIndex = info.index;
  const clipped = info.clipped;
  let text = "";
  let last = 0;
  for (let col = startCol; col < endCol; col++) {
    const cell = fromHistory
      ? core.getScrollbackCell(rowIndex, col)
      : core.getCell(rowIndex, col);
    if (cell.width === 0 || cell.spacerHead) continue;
    if (clipped && cell.width === 2 && col + 1 === endCol) continue;
    if (cell.chars === undefined) {
      const code = cell.char || 32;
      text +=
        code < 0x80 ? String.fromCharCode(code) : String.fromCodePoint(code);
      if (!trimTrailing || code !== 32) last = text.length;
    } else {
      text += cell.chars;
      if (!trimTrailing || !spacesOnly(cell.chars)) last = text.length;
    }
  }
  return trimTrailing ? text.slice(0, last) : text;
}
/** Drive `stepper` in 4 ms task slices until it returns true, then call `onDone`. */
export function runSliced(
  stepper: () => boolean,
  onDone?: () => void,
): { cancel(): void } {
  let stopped = false;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let channel: MessageChannel | null = null;
  const stop = () => {
    if (stopped) return;
    stopped = true;
    if (timer !== null) clearTimeout(timer);
    timer = null;
    if (channel !== null) {
      channel.port1.onmessage = null;
      channel.port1.close();
      channel.port2.close();
      channel = null;
    }
  };
  const schedule = () => {
    if (stopped) return;
    if (typeof MessageChannel === "undefined") {
      timer = setTimeout(() => tick(), 0);
    } else {
      channel ??= new MessageChannel();
      channel.port1.onmessage = () => tick();
      channel.port2.postMessage(null);
    }
  };
  const tick = () => {
    if (stopped) return;
    timer = null;
    const deadline = performance.now() + 4;
    for (let batch = 0; batch < 32 && !stopped; batch++) {
      if (stepper()) {
        if (stopped) return;
        stop();
        onDone?.();
        return;
      }
      if (performance.now() >= deadline) break;
    }
    schedule();
  };
  schedule();
  return { cancel: stop };
}
