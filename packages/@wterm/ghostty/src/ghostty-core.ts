import type {
  CellData,
  CursorState,
  TerminalColorOverrides,
  TerminalThemeColors,
  ThemeColorsOptions,
  ShellIntegrationState,
  UnhandledSequence,
  TerminalCore,
  TerminalGraphicsState,
  TerminalImageData,
  TerminalResourceState,
  TerminalRowMetadata,
  TerminalPosition,
  TrackedTerminalPosition,
} from "@wterm/core";
import {
  type GhosttyWasm,
  type WasmCellData,
  loadGhosttyWasm,
  isBlankCellBytes,
  parseCellInto,
  writeString as wasmWriteString,
  writeBytes as wasmWriteBytes,
  allocBuffer,
  freeBuffer,
  CELL_BYTES,
  CELL_BYTES_V2,
  GRAPHICS_IMAGE_BYTES,
  GRAPHICS_PLACEMENT_BYTES,
  readGraphicsImages,
  readGraphicsPlacements,
} from "./wasm-bindings.js";

const DEFAULT_COLOR = 256;
const GRAPHEME_BUFFER_BYTES = 256;
const HYPERLINK_BUFFER_BYTES = 1024;
const DEFAULT_FOREGROUND = "#d4d4d4";
const DEFAULT_BACKGROUND = "#1e1e1e";
const SHELL_PHASES: readonly ShellIntegrationState["phase"][] = [
  "unknown",
  "prompt",
  "input",
  "running",
  "complete",
];
/** Maximum decoded bytes accepted for one direct Kitty image. */
export const MAX_IMAGE_BYTES = 32 * 1024 * 1024;
const DEFAULT_IMAGE_STORAGE_LIMIT = MAX_IMAGE_BYTES;
const MAX_WASM_U32 = 0xffffffff;

const WTERM_FLAG_BOLD = 0x01;
const WTERM_FLAG_DIM = 0x02;
const WTERM_FLAG_ITALIC = 0x04;
const WTERM_FLAG_UNDERLINE = 0x08;
const WTERM_FLAG_BLINK = 0x10;
const WTERM_FLAG_REVERSE = 0x20;
const WTERM_FLAG_INVISIBLE = 0x40;
const WTERM_FLAG_STRIKETHROUGH = 0x80;

// Our WASM layer packs flags in the same order as wterm (see wasm_api.zig):
//   bold=1, faint=2, italic=4, underline=8, blink=16, inverse=32,
//   invisible=64, strikethrough=128
// This matches wterm's layout exactly, so no remapping is needed.
const _FLAG_SANITY_CHECK = [
  WTERM_FLAG_BOLD,
  WTERM_FLAG_DIM,
  WTERM_FLAG_ITALIC,
  WTERM_FLAG_UNDERLINE,
  WTERM_FLAG_BLINK,
  WTERM_FLAG_REVERSE,
  WTERM_FLAG_INVISIBLE,
  WTERM_FLAG_STRIKETHROUGH,
];
void _FLAG_SANITY_CHECK;

function packRgb(r: number, g: number, b: number): number {
  return (r << 16) | (g << 8) | b;
}

function hashRowWords(
  words: Uint32Array,
  start: number,
  count: number,
): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < count; i++) {
    h = Math.imul(h ^ words[start + i], 0x01000193);
  }
  return h;
}

function hashRowBytes(bytes: Uint8Array, start: number, count: number): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < count; i += 4) {
    const word =
      bytes[start + i] |
      (bytes[start + i + 1] << 8) |
      (bytes[start + i + 2] << 16) |
      (bytes[start + i + 3] << 24);
    h = Math.imul(h ^ word, 0x01000193);
  }
  return h;
}

function finalizeRowHash(h: number, aux: string | null): number {
  if (aux !== null) {
    h = Math.imul(h ^ aux.length, 0x01000193);
    for (let i = 0; i < aux.length; i++) {
      h = Math.imul(h ^ aux.charCodeAt(i), 0x01000193);
    }
  }
  h ^= h >>> 16;
  h = Math.imul(h, 0x85ebca6b);
  h ^= h >>> 13;
  h = Math.imul(h, 0xc2b2ae35);
  h ^= h >>> 16;
  return h >>> 0;
}

function isBetterRowShift(
  matches: number,
  shift: number,
  bestMatches: number,
  bestShift: number,
): boolean {
  if (matches !== bestMatches) return matches > bestMatches;
  if (bestShift === 0) return false;
  const dist = shift < 0 ? -shift : shift;
  const bestDist = bestShift < 0 ? -bestShift : bestShift;
  return dist < bestDist || (dist === bestDist && shift > bestShift);
}

const BLANK_CELL: CellData = {
  char: 32,
  fg: DEFAULT_COLOR,
  bg: DEFAULT_COLOR,
  flags: 0,
  width: 1,
};

export interface GhosttyOptions {
  wasmPath?: string;
  /** Scrollback budget in bytes. Ignored when `scrollbackLines` is set. */
  scrollbackLimit?: number;
  /** Lines of history to keep (default: 1000 unless `scrollbackLimit` is set). */
  scrollbackLines?: number;
  foregroundColor?: string;
  backgroundColor?: string;
  /** Decoded Kitty image bytes per screen. Zero disables image support. */
  imageStorageLimit?: number;
}

const DEFAULT_SCROLLBACK_LINES = 1000;

function assertScrollbackLines(lines: number): void {
  if (!Number.isInteger(lines) || lines < 0 || lines > 0xffffffff)
    throw new RangeError(`Invalid scrollback line count: ${lines}`);
}

function parseColor(value: string, option: string): number {
  if (!/^#[0-9a-f]{6}$/i.test(value)) {
    throw new Error(`@wterm/ghostty: ${option} must be a #RRGGBB color`);
  }
  return Number.parseInt(value.slice(1), 16);
}

function imageStorageLimit(options: GhosttyOptions): number {
  const value = options.imageStorageLimit ?? DEFAULT_IMAGE_STORAGE_LIMIT;
  if (!Number.isSafeInteger(value) || value < 0 || value > MAX_WASM_U32) {
    throw new Error(
      "@wterm/ghostty: imageStorageLimit must be an integer between 0 and 4294967295",
    );
  }
  return value;
}

function cloneGraphicsState(
  state: TerminalGraphicsState,
): TerminalGraphicsState {
  return {
    generation: state.generation,
    images: state.images.map((image) => ({ ...image })),
    placements: state.placements.map((placement) => ({ ...placement })),
  };
}

/**
 * Terminal core powered by libghostty built from source. Implements the
 * same `TerminalCore` interface as wterm's built-in Zig core, providing
 * full-featured VT emulation including proper Unicode grapheme handling,
 * all SGR attributes, terminal modes, and more.
 *
 * @example
 * ```ts
 * import { WTerm } from '@wterm/dom';
 * import { GhosttyCore } from '@wterm/ghostty';
 *
 * const core = await GhosttyCore.load();
 * const term = new WTerm(el, { core });
 * await term.init();
 * ```
 */
export class GhosttyCore implements TerminalCore {
  private wasm: GhosttyWasm;
  private termPtr = 0;
  private readonly _cellBytes: number;
  private _options: GhosttyOptions;
  private _foregroundRgb: number;
  private _backgroundRgb: number;
  private _themeColors: TerminalThemeColors | null = null;
  private _scrollbackLines: number | null;

  private _viewportBufPtr = 0;
  private _viewportBufSize = 0;
  private _viewportView: DataView | null = null;
  private _viewportBytes: Uint8Array | null = null;
  private _viewportWords: Uint32Array | null = null;
  private _viewportStale = true;
  private _cols = 0;
  private _rows = 0;

  // Reusable scratch buffer for zero-allocation internal cell decoding.
  private _parsedCell: WasmCellData = {
    codepoint: 0,
    fgR: 0,
    fgG: 0,
    fgB: 0,
    bgR: 0,
    bgG: 0,
    bgB: 0,
    flags: 0,
    width: 0,
    colorFlags: 0,
    hasGrapheme: false,
    hasHyperlink: false,
    spacerHead: false,
  };
  private readonly _textDecoder = new TextDecoder();

  // Live row identity & content-dirty tracking relative to the last clearDirty().
  private _nextRowId = 0;
  private _rowTrackingStale = true;
  private _baselineValid = false;
  private _baselineDirty = true;
  private _baselineCols = 0;
  private _baselineRows = 0;
  private _baselineAltScreen = false;
  private _baselineScrollTotal = 0;
  private _baselineBytes = new Uint8Array(0);
  private _baselineWords = new Uint32Array(0);
  private _baselineRowIds = new Uint32Array(0);
  private _baselineRowHasAux = new Uint8Array(0);
  private _nextBaselineRowHasAux = new Uint8Array(0);
  private _baselineRowAux: (string | null)[] = [];
  private _nextBaselineRowAux: (string | null)[] = [];
  private _currentRowIds = new Uint32Array(0);
  private _currentRowContentDirty = new Uint8Array(0);
  private _currentSourceRow = new Int32Array(0);
  private _currentRowAux: (string | null)[] = [];
  private _sameInPlace = new Uint8Array(0);
  private _currentRowHashes = new Uint32Array(0);
  private _baselineRowHashes = new Uint32Array(0);
  private _baselineHashNext = new Int32Array(0);
  private _shiftCounts = new Int32Array(0);

  // One decoded scrollback row, reused across the per-column reads the
  // renderer does for that row.
  private _scrollbackBufPtr = 0;
  private _scrollbackBufSize = 0;
  private _scrollbackView: DataView | null = null;
  private _scrollbackOffset = -1;
  private _scrollbackLen = 0;
  private _graphemeBufPtr = 0;
  private _graphemeBufSize = GRAPHEME_BUFFER_BYTES;
  private _hyperlinkBufPtr = 0;
  private _hyperlinkBufSize = HYPERLINK_BUFFER_BYTES;
  private _graphicsBufPtr = 0;
  private _graphicsBufSize = 0;
  private _graphicsState: TerminalGraphicsState | null = null;
  private _disposed = false;
  private _positionOwner = {};

  private constructor(wasm: GhosttyWasm, options: GhosttyOptions) {
    this.wasm = wasm;
    this._cellBytes =
      wasm.exports.get_viewport_v2 && wasm.exports.get_scrollback_line_v2
        ? CELL_BYTES_V2
        : CELL_BYTES;
    this._options = options;
    this._foregroundRgb = parseColor(
      options.foregroundColor ?? DEFAULT_FOREGROUND,
      "foregroundColor",
    );
    this._backgroundRgb = parseColor(
      options.backgroundColor ?? DEFAULT_BACKGROUND,
      "backgroundColor",
    );
    if (options.scrollbackLines !== undefined) {
      assertScrollbackLines(options.scrollbackLines);
      if (!wasm.exports.set_scrollback_lines)
        throw new Error("This WASM build cannot set scrollback in lines");
    }
    this._scrollbackLines =
      options.scrollbackLines ??
      (options.scrollbackLimit === undefined &&
      wasm.exports.set_scrollback_lines
        ? DEFAULT_SCROLLBACK_LINES
        : null);
  }

  /**
   * Load the ghostty-vt WASM binary and create a new `GhosttyCore`.
   * The returned core is ready to be passed as the `core` option to `WTerm`.
   */
  static async load(options: GhosttyOptions = {}): Promise<GhosttyCore> {
    const wasm = await loadGhosttyWasm(options.wasmPath);
    return new GhosttyCore(wasm, options);
  }

  // -- Lifecycle --

  init(cols: number, rows: number): void {
    if (this._disposed) return;
    if (this.termPtr !== 0) this._deinitTerminal();
    this._cols = cols;
    this._rows = rows;
    const scrollback = this._options.scrollbackLimit ?? 10000;
    this.termPtr = this.wasm.exports.init(
      cols,
      rows,
      scrollback,
      this._foregroundRgb,
      this._backgroundRgb,
      imageStorageLimit(this._options),
    );
    if (this.termPtr === 0) return;
    if (this._scrollbackLines !== null)
      this.wasm.exports.set_scrollback_lines?.(
        this.termPtr,
        this._scrollbackLines,
      );
    if (this._themeColors) this.setThemeColors(this._themeColors);
    if (this._graphemeBufPtr !== 0)
      freeBuffer(this.wasm, this._graphemeBufPtr, this._graphemeBufSize);
    this._graphemeBufPtr = allocBuffer(this.wasm, GRAPHEME_BUFFER_BYTES);
    if (this._hyperlinkBufPtr !== 0) {
      freeBuffer(this.wasm, this._hyperlinkBufPtr, this._hyperlinkBufSize);
    }
    this._hyperlinkBufSize = HYPERLINK_BUFFER_BYTES;
    this._hyperlinkBufPtr = allocBuffer(this.wasm, HYPERLINK_BUFFER_BYTES);
    this._allocViewportBuffer();
    this._resetRowTracking();
    this._invalidate();
  }

  resize(cols: number, rows: number): void {
    if (this._disposed || this.termPtr === 0) return;
    this._cols = cols;
    this._rows = rows;
    this.wasm.exports.resize(this.termPtr, cols, rows);
    this._allocViewportBuffer();
    this._resetRowTracking();
    this._invalidate();
  }

  // -- I/O --

  getColorOverrides(): TerminalColorOverrides {
    const read = this.wasm.exports.get_color_override;
    const colors: TerminalColorOverrides = {};
    if (this._disposed || this.termPtr === 0 || !read) return colors;
    for (const [index, key] of (
      ["foreground", "background", "cursor"] as const
    ).entries()) {
      const value = read(this.termPtr, index);
      if (value >= 0) colors[key] = value;
    }
    return colors;
  }

  writeString(str: string, afterChunk?: () => void): void {
    if (this._disposed || this.termPtr === 0) return;
    wasmWriteString(this.wasm, this.termPtr, str, afterChunk);
    this._invalidate();
  }

  writeRaw(data: Uint8Array, afterChunk?: () => void): void {
    if (this._disposed || this.termPtr === 0) return;
    wasmWriteBytes(this.wasm, this.termPtr, data, afterChunk);
    this._invalidate();
  }

  // -- Grid --

  trackPosition(position: TerminalPosition): TrackedTerminalPosition | null {
    const { track_position, resolve_position, release_position } =
      this.wasm.exports;
    if (
      this._disposed ||
      !this.termPtr ||
      !track_position ||
      !resolve_position ||
      !release_position ||
      !Number.isInteger(position.row) ||
      position.row < 0 ||
      position.row > MAX_WASM_U32 ||
      !Number.isInteger(position.col) ||
      position.col < 0 ||
      position.col >= 65536
    )
      return null;
    const ptr = this.termPtr;
    const owner = this._positionOwner;
    const handle = track_position(ptr, position.row, position.col);
    if (!handle) return null;
    let disposed = false;
    const tracked: TrackedTerminalPosition = {
      resolve: () => {
        if (disposed || owner !== this._positionOwner) return null;
        const value = resolve_position(ptr, handle);
        if (value < 0) return null;
        return { row: Math.floor(value / 65536), col: value % 65536 };
      },
      dispose: () => {
        if (disposed) return;
        disposed = true;
        if (owner === this._positionOwner) release_position(ptr, handle);
      },
    };
    return tracked;
  }

  getRowMetadata(row: number): TerminalRowMetadata | null {
    return this._readRowMetadata(this.wasm.exports.get_row_wraps, row);
  }

  getRowId(row: number): number | null {
    if (
      this._disposed ||
      this.termPtr === 0 ||
      !Number.isInteger(row) ||
      row < 0 ||
      row >= this._rows
    )
      return null;
    this._ensureViewport();
    this._ensureRowTracking();
    const id = this._currentRowIds[row];
    return id === 0 ? null : id;
  }

  isRowContentDirty(row: number): boolean {
    if (
      this._disposed ||
      this.termPtr === 0 ||
      !Number.isInteger(row) ||
      row < 0 ||
      row >= this._rows
    )
      return false;
    this._ensureViewport();
    this._ensureRowTracking();
    return this._currentRowContentDirty[row] !== 0;
  }

  getCell(row: number, col: number): CellData {
    if (
      this._disposed ||
      this.termPtr === 0 ||
      !(row >= 0 && row < this._rows && col >= 0 && col < this._cols)
    )
      return BLANK_CELL;
    this._ensureViewport();
    const view = this._viewportView;
    if (!view) return BLANK_CELL;

    const byteOffset = (row * this._cols + col) * this._cellBytes;
    if (byteOffset + this._cellBytes > this._viewportBufSize) return BLANK_CELL;

    return this._decodeCell(view, byteOffset, row, col, false);
  }

  isDirtyRow(row: number): boolean {
    if (
      this._disposed ||
      this.termPtr === 0 ||
      !Number.isInteger(row) ||
      row < 0 ||
      row >= this._rows
    )
      return false;
    this._ensureViewport();
    return (this.wasm.exports.is_dirty_row?.(this.termPtr, row) ?? 0) !== 0;
  }

  clearDirty(): void {
    if (this._disposed || this.termPtr === 0) return;
    this._ensureViewport();
    this._ensureRowTracking();
    this._commitRowBaseline();
    this.wasm.exports.clear_dirty?.(this.termPtr);
    this._rowTrackingStale = false;
  }

  getCols(): number {
    return this._cols;
  }

  getRows(): number {
    return this._rows;
  }

  // -- Cursor --

  getCursor(): CursorState {
    if (this._disposed || this.termPtr === 0) {
      return { row: 0, col: 0, visible: false };
    }
    this._ensureViewport();
    const shape = this.wasm.exports.get_cursor_shape?.(this.termPtr) ?? 0;
    return {
      row: this.wasm.exports.get_cursor_row(this.termPtr),
      col: this.wasm.exports.get_cursor_col(this.termPtr),
      visible: this.wasm.exports.get_cursor_visible(this.termPtr) !== 0,
      shape: shape === 1 ? "underline" : shape === 2 ? "bar" : "block",
      blinking:
        (this.wasm.exports.get_cursor_blinking?.(this.termPtr) ?? 0) !== 0,
    };
  }

  // -- Modes --

  cursorKeysApp(): boolean {
    if (this._disposed || this.termPtr === 0) return false;
    return this.wasm.exports.cursor_keys_app(this.termPtr) !== 0;
  }

  bracketedPaste(): boolean {
    if (this._disposed || this.termPtr === 0) return false;
    return this.wasm.exports.bracketed_paste(this.termPtr) !== 0;
  }

  usingAltScreen(): boolean {
    if (this._disposed || this.termPtr === 0) return false;
    return this.wasm.exports.using_alt_screen(this.termPtr) !== 0;
  }

  mouseTracking(): 0 | 1000 | 1002 | 1003 {
    if (this._disposed || this.termPtr === 0) return 0;
    const mode = this.wasm.exports.mouse_tracking(this.termPtr);
    return mode === 1000 || mode === 1002 || mode === 1003 ? mode : 0;
  }

  mouseSgr(): boolean {
    if (this._disposed || this.termPtr === 0) return false;
    return this.wasm.exports.mouse_sgr(this.termPtr) !== 0;
  }

  mouseEncoding(): "x10" | "utf8" | "sgr" | "urxvt" | "sgr-pixels" | null {
    if (this._disposed || this.termPtr === 0) return null;
    const mode = this.wasm.exports.mouse_encoding?.(this.termPtr);
    if (mode === undefined) return this.mouseSgr() ? "sgr" : null;
    switch (mode) {
      case 0:
        return "x10";
      case 1:
        return "utf8";
      case 2:
        return "sgr";
      case 3:
        return "urxvt";
      case 4:
        return "sgr-pixels";
      default:
        return null;
    }
  }

  focusEvents(): boolean {
    if (this._disposed || this.termPtr === 0) return false;
    return this.wasm.exports.focus_events(this.termPtr) !== 0;
  }

  synchronizedOutput(): boolean {
    if (this._disposed || this.termPtr === 0) return false;
    return this.wasm.exports.synchronized_output(this.termPtr) !== 0;
  }

  synchronizedOutputGeneration(): number {
    if (this._disposed || this.termPtr === 0) return 0;
    return this.wasm.exports.synchronized_output_generation(this.termPtr);
  }

  modifyOtherKeys(): 0 | 2 {
    if (this._disposed || this.termPtr === 0) return 0;
    return this.wasm.exports.modify_other_keys?.(this.termPtr) === 2 ? 2 : 0;
  }

  kittyKeyboardFlags(): number {
    if (this._disposed || this.termPtr === 0) return 0;
    return this.wasm.exports.kitty_keyboard_flags?.(this.termPtr) ?? 0;
  }

  getGraphicsState(): TerminalGraphicsState | null {
    if (this._disposed || this.termPtr === 0) return null;
    const generation = this.wasm.exports.graphics_generation?.(this.termPtr);
    const imageCount =
      this.wasm.exports.graphics_image_count?.(this.termPtr) ?? 0;
    const placementCount =
      this.wasm.exports.graphics_placement_count?.(this.termPtr) ?? 0;
    if (generation === undefined || !Number.isSafeInteger(generation))
      return null;
    if (
      !Number.isSafeInteger(imageCount) ||
      !Number.isSafeInteger(placementCount) ||
      imageCount < 0 ||
      placementCount < 0
    )
      return null;
    // The WASM record exports are intentionally bounded. Do not expose a
    // silently truncated snapshot when a malformed or unexpectedly large
    // backend reports more records than the adapter can copy.
    if (imageCount > 16384 || placementCount > 16384) return null;
    const imageCapacity = imageCount;
    const placementCapacity = placementCount;
    if (
      !Number.isSafeInteger(imageCapacity) ||
      !Number.isSafeInteger(placementCapacity)
    )
      return null;
    const size =
      imageCapacity * GRAPHICS_IMAGE_BYTES +
      placementCapacity * GRAPHICS_PLACEMENT_BYTES;
    if (!Number.isSafeInteger(size)) return null;
    if (size === 0) {
      if (this._graphicsBufPtr !== 0)
        freeBuffer(this.wasm, this._graphicsBufPtr, this._graphicsBufSize);
      this._graphicsBufPtr = 0;
      this._graphicsBufSize = 0;
      const result: TerminalGraphicsState = {
        generation,
        images: [],
        placements: [],
      };
      this._graphicsState = result;
      return cloneGraphicsState(result);
    }
    if (size !== this._graphicsBufSize || this._graphicsBufPtr === 0) {
      if (this._graphicsBufPtr !== 0)
        freeBuffer(this.wasm, this._graphicsBufPtr, this._graphicsBufSize);
      this._graphicsBufSize = size;
      this._graphicsBufPtr = allocBuffer(this.wasm, size);
    }
    if (this._graphicsBufPtr === 0) return null;
    try {
      const images = readGraphicsImages(
        this.wasm,
        this.termPtr,
        this._graphicsBufPtr,
        imageCapacity,
      );
      const placements = readGraphicsPlacements(
        this.wasm,
        this.termPtr,
        this._graphicsBufPtr + imageCapacity * GRAPHICS_IMAGE_BYTES,
        placementCapacity,
      );
      const result = {
        generation,
        images: images.map((image) => ({ ...image })),
        placements: placements.map((placement) => ({ ...placement })),
      };
      this._graphicsState = result;
      return cloneGraphicsState(result);
    } catch {
      return null;
    }
  }

  getGraphicsImage(imageId: number, version: number): TerminalImageData | null {
    if (this._disposed || this.termPtr === 0) return null;
    const state = this._graphicsState ?? this.getGraphicsState();
    const image = state?.images.find(
      (value) => value.imageId === imageId && value.version === version,
    );
    if (
      !image ||
      !this.wasm.exports.graphics_image_size ||
      !this.wasm.exports.graphics_image_copy
    )
      return null;
    let size: number;
    try {
      size = this.wasm.exports.graphics_image_size(
        this.termPtr,
        imageId,
        version,
      );
    } catch {
      return null;
    }
    const expectedSize = image.width * image.height * 4;
    if (
      !Number.isSafeInteger(size) ||
      size <= 0 ||
      !Number.isSafeInteger(expectedSize) ||
      size !== expectedSize
    )
      return null;
    const ptr = allocBuffer(this.wasm, size);
    if (ptr === 0) return null;
    try {
      const copied = this.wasm.exports.graphics_image_copy(
        this.termPtr,
        imageId,
        version,
        ptr,
        size,
      );
      if (copied !== size) return null;
      const rgba = new Uint8Array(
        this.wasm.exports.memory.buffer,
        ptr,
        copied,
      ).slice();
      return {
        imageId,
        version,
        width: image.width,
        height: image.height,
        rgba,
      };
    } catch {
      return null;
    } finally {
      freeBuffer(this.wasm, ptr, size);
    }
  }

  getResourceState(): TerminalResourceState {
    const limit = imageStorageLimit(this._options);
    if (
      this._disposed ||
      !this.termPtr ||
      !this.wasm.exports.graphics_image_count
    )
      return {};
    const state = this.getGraphicsState();
    const used = this.wasm.exports.graphics_bytes_used?.(this.termPtr) ?? 0;
    const capacity =
      this.wasm.exports.graphics_capacity?.(this.termPtr) ?? limit;
    const rejected = this.wasm.exports.graphics_rejected?.(this.termPtr) ?? 0;
    const evicted = this.wasm.exports.graphics_evicted?.(this.termPtr) ?? 0;
    return {
      graphics: {
        capacity: Number.isSafeInteger(capacity) ? capacity : limit,
        used: Number.isSafeInteger(used) ? used : 0,
        imageCount: state?.images.length ?? 0,
        placementCount: state?.placements.length ?? 0,
        rejected: Number.isSafeInteger(rejected) ? rejected : 0,
        evicted: Number.isSafeInteger(evicted) ? evicted : 0,
        saturated: limit > 0 && used >= limit,
      },
    };
  }

  dispose(): void {
    if (this._disposed) return;
    this._disposed = true;
    this._deinitTerminal();
    this._cols = 0;
    this._rows = 0;
  }

  private _deinitTerminal(): void {
    this._positionOwner = {};
    if (this.termPtr !== 0) {
      try {
        this.wasm.exports.deinit(this.termPtr);
      } catch {
        // Disposal is best-effort when an older or already-invalid WASM
        // instance is supplied by an application.
      }
    }
    this.termPtr = 0;
    for (const [ptr, size] of [
      [this._viewportBufPtr, this._viewportBufSize],
      [this._scrollbackBufPtr, this._scrollbackBufSize],
      [this._graphemeBufPtr, this._graphemeBufSize],
      [this._hyperlinkBufPtr, this._hyperlinkBufSize],
      [this._graphicsBufPtr, this._graphicsBufSize],
    ] as const)
      if (ptr !== 0) freeBuffer(this.wasm, ptr, size);
    this._viewportBufPtr =
      this._scrollbackBufPtr =
      this._graphemeBufPtr =
      this._hyperlinkBufPtr =
      this._graphicsBufPtr =
        0;
    this._viewportBufSize = this._scrollbackBufSize = this._graphicsBufSize = 0;
    this._viewportView = this._scrollbackView = null;
    this._viewportBytes = null;
    this._viewportWords = null;
    this._scrollbackOffset = -1;
    this._scrollbackLen = 0;
    this._viewportStale = true;
    this._graphicsState = null;
    this._resetRowTracking();
  }

  // -- Side outputs --

  getTitle(): string | null {
    if (this._disposed || this.termPtr === 0) return null;
    const { get_title_len, get_title_ptr, memory } = this.wasm.exports;
    if (!get_title_len || !get_title_ptr) return null;
    const len = get_title_len(this.termPtr);
    if (len < 0) return null;
    return new TextDecoder().decode(
      new Uint8Array(memory.buffer, get_title_ptr(this.termPtr), len),
    );
  }

  getBellCount(): number {
    if (this._disposed || this.termPtr === 0) return 0;
    return this.wasm.exports.get_bell_count?.(this.termPtr) ?? 0;
  }

  getWorkingDirectory(): string | null {
    if (this._disposed || this.termPtr === 0) return null;
    const { get_working_directory_len, get_working_directory_ptr, memory } =
      this.wasm.exports;
    if (!get_working_directory_len || !get_working_directory_ptr) return null;
    const len = get_working_directory_len(this.termPtr);
    if (!Number.isInteger(len) || len < 0 || len > 2047) return null;
    return new TextDecoder("utf-8", { ignoreBOM: true }).decode(
      new Uint8Array(
        memory.buffer,
        get_working_directory_ptr(this.termPtr),
        len,
      ),
    );
  }

  getClipboardWrite(): string | null {
    if (this._disposed || this.termPtr === 0) return null;
    const { get_clipboard_write_len, get_clipboard_write_ptr, memory } =
      this.wasm.exports;
    if (!get_clipboard_write_len || !get_clipboard_write_ptr) return null;
    const len = get_clipboard_write_len(this.termPtr);
    if (len < 0) return null;
    return new TextDecoder("utf-8", { ignoreBOM: true }).decode(
      new Uint8Array(memory.buffer, get_clipboard_write_ptr(this.termPtr), len),
    );
  }

  findPrompt(row: number, direction: -1 | 1): number | null {
    const find = this.wasm.exports.find_prompt;
    if (
      this._disposed ||
      this.termPtr === 0 ||
      !find ||
      !Number.isInteger(row) ||
      row < 0 ||
      row > MAX_WASM_U32 ||
      (direction !== -1 && direction !== 1)
    )
      return null;
    const result = find(this.termPtr, row, direction);
    return Number.isInteger(result) && result >= 0 ? result : null;
  }

  getShellIntegrationState(): ShellIntegrationState | null {
    if (this._disposed || this.termPtr === 0) return null;
    const { get_shell_phase, get_shell_exit_code } = this.wasm.exports;
    if (!get_shell_phase || !get_shell_exit_code) return null;
    const phase = get_shell_phase(this.termPtr);
    if (!Number.isInteger(phase) || phase < 0 || phase >= SHELL_PHASES.length)
      return null;
    const exitCode = get_shell_exit_code(this.termPtr);
    return {
      phase: SHELL_PHASES[phase],
      exitCode: Number.isInteger(exitCode) ? exitCode : null,
    };
  }

  getResponse(): string | null {
    if (this._disposed || this.termPtr === 0) return null;
    const bufSize = 4096;
    const bufPtr = allocBuffer(this.wasm, bufSize);
    if (bufPtr === 0) return null;
    const len = this.wasm.exports.read_response(this.termPtr, bufPtr, bufSize);
    if (len === 0) {
      freeBuffer(this.wasm, bufPtr, bufSize);
      return null;
    }
    const bytes = new Uint8Array(this.wasm.exports.memory.buffer, bufPtr, len);
    const text = new TextDecoder().decode(bytes);
    freeBuffer(this.wasm, bufPtr, bufSize);
    return text;
  }

  // -- Scrollback --

  getScrollbackCount(): number {
    if (this._disposed || this.termPtr === 0) return 0;
    return this.wasm.exports.get_scrollback_count(this.termPtr);
  }

  getScrollbackDiscardedCount(): number {
    if (this._disposed || this.termPtr === 0) return 0;
    return this.wasm.exports.get_scrollback_discarded_count(this.termPtr);
  }

  getScrollbackCell(offset: number, col: number): CellData {
    if (this._disposed || this.termPtr === 0 || !(col >= 0)) return BLANK_CELL;
    const len = this._ensureScrollbackLine(offset);
    const view = this._scrollbackView;
    if (!view || col >= len) return BLANK_CELL;

    return this._decodeCell(view, col * this._cellBytes, offset, col, true);
  }

  getScrollbackLineLen(offset: number): number {
    if (this._disposed || this.termPtr === 0) return 0;
    return this._ensureScrollbackLine(offset);
  }

  getScrollbackRowMetadata(offset: number): TerminalRowMetadata | null {
    return this._readRowMetadata(
      this.wasm.exports.get_scrollback_row_wraps,
      offset,
    );
  }

  // -- Debug --

  getUnhandledSequences(): UnhandledSequence[] {
    return [];
  }

  // -- Internal helpers --

  private _readRowMetadata(
    read: ((ptr: number, index: number) => number) | undefined,
    index: number,
  ): TerminalRowMetadata | null {
    if (
      this._disposed ||
      this.termPtr === 0 ||
      !read ||
      !Number.isInteger(index) ||
      index < 0 ||
      index > MAX_WASM_U32
    )
      return null;
    const flags = read(this.termPtr, index);
    if (flags < 0) return null;
    return {
      wrapsToNext: (flags & 1) !== 0,
      continuesPrevious: (flags & 2) !== 0,
    };
  }

  /** Lines of history to keep; extra lines are dropped from the oldest end. */
  setScrollbackLines(lines: number): void {
    assertScrollbackLines(lines);
    const apply = this.wasm.exports.set_scrollback_lines;
    if (!apply)
      throw new Error("This WASM build cannot set scrollback in lines");
    if (this._disposed) return;
    this._scrollbackLines = lines;
    if (this.termPtr) apply(this.termPtr, lines);
  }

  /** Update host defaults while preserving application overrides and parser state. */
  setThemeColors(
    colors: TerminalThemeColors,
    options?: ThemeColorsOptions,
  ): void {
    const values = [
      colors.foreground,
      colors.background,
      colors.cursor,
      ...colors.palette,
    ];
    if (
      colors.palette.length !== 16 ||
      values.some(
        (value) => !Number.isInteger(value) || value < 0 || value > 0xffffff,
      )
    )
      throw new RangeError(
        "Theme colors must be 24-bit RGB values with exactly 16 palette entries",
      );
    if (this._disposed) return;
    this._themeColors = { ...colors, palette: [...colors.palette] };
    this._foregroundRgb = colors.foreground;
    this._backgroundRgb = colors.background;
    const apply = this.wasm.exports.set_theme_colors;
    if (!this.termPtr || !apply) return;
    const bytes = values.length * 4;
    const ptr = allocBuffer(this.wasm, bytes);
    try {
      const view = new DataView(this.wasm.exports.memory.buffer, ptr, bytes);
      values.forEach((value, index) => view.setUint32(index * 4, value, true));
      apply(this.termPtr, ptr, options?.quiet ? 1 : 0);
      this._resetRowTracking();
      this._invalidate();
    } finally {
      freeBuffer(this.wasm, ptr, bytes);
    }
  }

  private _decodeCell(
    view: DataView,
    byteOffset: number,
    rowOrOffset: number,
    col: number,
    scrollback: boolean,
  ): CellData {
    if (isBlankCellBytes(view, byteOffset, this._cellBytes)) return BLANK_CELL;

    const cell = parseCellInto(
      view,
      byteOffset,
      this._parsedCell,
      this._cellBytes,
    );
    const result: CellData = {
      char: cell.codepoint || 32,
      fg: DEFAULT_COLOR,
      bg: DEFAULT_COLOR,
      flags: cell.flags,
      width: cell.width,
    };
    if (cell.underlineStyle !== undefined)
      result.underlineStyle = cell.underlineStyle;
    if (cell.underlineRgb !== undefined)
      result.underlineRgb = cell.underlineRgb;
    if (cell.hasGrapheme) {
      result.chars = scrollback
        ? this._readScrollbackGrapheme(rowOrOffset, col)
        : this._readGrapheme(rowOrOffset, col);
    }
    if (cell.spacerHead) result.spacerHead = true;
    if (cell.hasHyperlink)
      Object.assign(result, this._readHyperlink(rowOrOffset, col, scrollback));
    if (cell.colorFlags & 1)
      result.fgRgb = packRgb(cell.fgR, cell.fgG, cell.fgB);
    if (cell.colorFlags & 2)
      result.bgRgb = packRgb(cell.bgR, cell.bgG, cell.bgB);
    return result;
  }

  private _allocRowId(): number {
    const next = (this._nextRowId + 1) >>> 0;
    this._nextRowId = next === 0 ? 1 : next;
    return this._nextRowId;
  }

  private _resetRowTracking(): void {
    this._baselineValid = false;
    this._baselineDirty = true;
    this._baselineCols = 0;
    this._baselineRows = 0;
    this._baselineAltScreen = false;
    this._baselineScrollTotal = 0;
    this._rowTrackingStale = true;
    this._baselineRowAux.fill(null);
    this._nextBaselineRowAux.fill(null);
    this._currentRowAux.fill(null);
  }

  private _ensureRowTrackingBuffers(rows: number, viewportSize: number): void {
    if (this._currentRowIds.length < rows) {
      this._currentRowIds = new Uint32Array(rows);
      this._currentRowContentDirty = new Uint8Array(rows);
      this._currentSourceRow = new Int32Array(rows);
      this._baselineRowIds = new Uint32Array(rows);
      this._baselineRowHasAux = new Uint8Array(rows);
      this._nextBaselineRowHasAux = new Uint8Array(rows);
      this._sameInPlace = new Uint8Array(rows);
      this._currentRowHashes = new Uint32Array(rows);
      this._baselineRowHashes = new Uint32Array(rows);
      this._baselineHashNext = new Int32Array(rows);
      this._shiftCounts = new Int32Array(rows * 2);
    }
    if (this._baselineBytes.length < viewportSize) {
      this._baselineBytes = new Uint8Array(viewportSize);
      this._baselineWords = new Uint32Array(
        this._baselineBytes.buffer,
        0,
        viewportSize >>> 2,
      );
    }
    if (this._currentRowAux.length !== rows) {
      this._currentRowAux = new Array<string | null>(rows).fill(null);
      this._baselineRowAux = new Array<string | null>(rows).fill(null);
      this._nextBaselineRowAux = new Array<string | null>(rows).fill(null);
    }
  }

  private _getScrollTotal(): number {
    const count = this.wasm.exports.get_scrollback_count?.(this.termPtr) ?? 0;
    const discarded =
      this.wasm.exports.get_scrollback_discarded_count?.(this.termPtr) ?? 0;
    return count + discarded;
  }

  private _getViewportBytes(): Uint8Array {
    const buf = this.wasm.exports.memory.buffer;
    if (this._viewportBytes?.buffer !== buf) {
      this._viewportBytes = new Uint8Array(
        buf,
        this._viewportBufPtr,
        this._viewportBufSize,
      );
      this._viewportWords =
        (this._viewportBufPtr & 3) === 0
          ? new Uint32Array(
              buf,
              this._viewportBufPtr,
              this._viewportBufSize >>> 2,
            )
          : null;
    }
    return this._viewportBytes;
  }

  private _rowBytesEqual(
    currentRow: number,
    baselineRow: number,
    rowBytes: number,
  ): boolean {
    const currentBytes = this._getViewportBytes();
    const currentWords = this._viewportWords;
    if (currentWords) {
      const rowWords = rowBytes >>> 2;
      const curStart = currentRow * rowWords;
      const baseStart = baselineRow * rowWords;
      const baselineWords = this._baselineWords;
      for (let i = 0; i < rowWords; i++) {
        if (currentWords[curStart + i] !== baselineWords[baseStart + i])
          return false;
      }
      return true;
    }
    const baselineBytes = this._baselineBytes;
    const curStart = currentRow * rowBytes;
    const baseStart = baselineRow * rowBytes;
    for (let i = 0; i < rowBytes; i++) {
      if (currentBytes[curStart + i] !== baselineBytes[baseStart + i])
        return false;
    }
    return true;
  }

  private _rowHasAux(row: number, rowBytes: number): boolean {
    const bytes = this._getViewportBytes();
    const start = row * rowBytes;
    const cols = this._cols;
    const cellBytes = this._cellBytes;
    for (let col = 0; col < cols; col++) {
      if ((bytes[start + col * cellBytes + 13] & 3) !== 0) return true;
    }
    return false;
  }

  private _readRowAux(row: number, rowBytes: number): string {
    const cols = this._cols;
    const cellBytes = this._cellBytes;
    const start = row * rowBytes;
    let out = "";
    for (let col = 0; col < cols; col++) {
      const contentFlags =
        this._getViewportBytes()[start + col * cellBytes + 13];
      if ((contentFlags & 3) === 0) continue;
      const grapheme =
        contentFlags & 1 ? (this._readGrapheme(row, col) ?? "") : "";
      const link =
        contentFlags & 2 ? (this._readRawHyperlink(row, col, false) ?? "") : "";
      out += `${col}:${grapheme.length}:${grapheme}:${link.length}:${link};`;
    }
    return out;
  }

  private _getCurrentRowAux(row: number, rowBytes: number): string {
    let aux = this._currentRowAux[row];
    if (aux === null) {
      aux = this._readRowAux(row, rowBytes);
      this._currentRowAux[row] = aux;
    }
    return aux;
  }

  private _rowsMatch(
    currentRow: number,
    baselineRow: number,
    rowBytes: number,
  ): boolean {
    if (!this._rowBytesEqual(currentRow, baselineRow, rowBytes)) return false;
    if (this._baselineRowHasAux[baselineRow] === 0) return true;
    return (
      this._getCurrentRowAux(currentRow, rowBytes) ===
      this._baselineRowAux[baselineRow]
    );
  }

  private _hashCurrentRow(row: number, rowBytes: number): number {
    const bytes = this._getViewportBytes();
    const words = this._viewportWords;
    const h = words
      ? hashRowWords(words, row * (rowBytes >>> 2), rowBytes >>> 2)
      : hashRowBytes(bytes, row * rowBytes, rowBytes);
    const aux = this._rowHasAux(row, rowBytes)
      ? this._getCurrentRowAux(row, rowBytes)
      : null;
    return finalizeRowHash(h, aux);
  }

  private _hashBaselineRow(
    row: number,
    rowBytes: number,
    useWords: boolean,
  ): number {
    const h = useWords
      ? hashRowWords(
          this._baselineWords,
          row * (rowBytes >>> 2),
          rowBytes >>> 2,
        )
      : hashRowBytes(this._baselineBytes, row * rowBytes, rowBytes);
    const aux =
      this._baselineRowHasAux[row] !== 0 ? this._baselineRowAux[row] : null;
    return finalizeRowHash(h, aux);
  }

  private _findBestRowShift(
    firstChanged: number,
    lastChanged: number,
    changedCount: number,
    rowBytes: number,
  ): number {
    const span = lastChanged - firstChanged;
    const inPlaceMatches = span + 1 - changedCount;
    const maxDist = changedCount - 1;

    this._getViewportBytes();
    const useWords = this._viewportWords !== null;
    const curHashes = this._currentRowHashes;
    const baseHashes = this._baselineRowHashes;
    const baselineHashNext = this._baselineHashNext;
    const baseHashHead = new Map<number, number>();

    for (let r = firstChanged; r <= lastChanged; r++) {
      curHashes[r] = this._hashCurrentRow(r, rowBytes);
      const baseHash = this._hashBaselineRow(r, rowBytes, useWords);
      baseHashes[r] = baseHash;
      const prev = baseHashHead.get(baseHash);
      baselineHashNext[r] = prev === undefined ? -1 : prev;
      baseHashHead.set(baseHash, r);
    }

    const shiftCounts = this._shiftCounts;
    shiftCounts.fill(0, span - maxDist, span + maxDist + 1);

    for (let r = firstChanged; r <= lastChanged; r++) {
      let b = baseHashHead.get(curHashes[r]);
      while (b !== undefined && b !== -1) {
        const shift = b - r;
        if (shift < -maxDist) break;
        if (shift !== 0 && shift <= maxDist) {
          shiftCounts[shift + span]++;
        }
        b = baselineHashNext[b];
      }
    }

    let bestShift = 0;
    let bestMatches = inPlaceMatches;

    // Verify candidate shifts from highest hash-match count downward so exact
    // row comparisons only run on promising shifts instead of all O(rows^2) pairs.
    while (true) {
      let candidateShift = 0;
      let candidateCount = 0;

      for (let dist = 1; dist <= maxDist; dist++) {
        if (!isBetterRowShift(span + 1 - dist, dist, bestMatches, bestShift)) {
          break;
        }
        for (let dir = 0; dir < 2; dir++) {
          const shift = dir === 0 ? dist : -dist;
          const count = shiftCounts[span + shift];
          if (
            count > 0 &&
            isBetterRowShift(count, shift, bestMatches, bestShift) &&
            (candidateShift === 0 ||
              isBetterRowShift(count, shift, candidateCount, candidateShift))
          ) {
            candidateShift = shift;
            candidateCount = count;
          }
        }
      }

      if (candidateShift === 0) break;
      shiftCounts[span + candidateShift] = -1;

      const rStart =
        candidateShift < 0 ? firstChanged - candidateShift : firstChanged;
      const rEnd =
        candidateShift > 0 ? lastChanged - candidateShift : lastChanged;
      let matches = 0;
      let remaining = candidateCount;
      for (let r = rStart; r <= rEnd; r++) {
        const prevIdx = r + candidateShift;
        if (curHashes[r] !== baseHashes[prevIdx]) continue;
        if (this._rowsMatch(r, prevIdx, rowBytes)) {
          matches++;
        }
        remaining--;
        if (
          !isBetterRowShift(
            matches + remaining,
            candidateShift,
            bestMatches,
            bestShift,
          )
        ) {
          break;
        }
      }

      if (isBetterRowShift(matches, candidateShift, bestMatches, bestShift)) {
        bestMatches = matches;
        bestShift = candidateShift;
      }
    }

    return bestShift;
  }

  private _ensureRowTracking(): void {
    if (!this._rowTrackingStale) return;
    const rows = this._rows;
    const cols = this._cols;
    if (rows <= 0 || cols <= 0) {
      this._rowTrackingStale = false;
      return;
    }
    const rowBytes = cols * this._cellBytes;
    const viewportSize = rows * rowBytes;
    this._ensureRowTrackingBuffers(rows, viewportSize);
    this._currentRowAux.fill(null);

    const altScreen =
      (this.wasm.exports.using_alt_screen?.(this.termPtr) ?? 0) !== 0;

    if (
      this._viewportBufPtr === 0 ||
      !this._baselineValid ||
      this._baselineCols !== cols ||
      this._baselineRows !== rows ||
      this._baselineAltScreen !== altScreen
    ) {
      for (let r = 0; r < rows; r++) {
        this._currentRowIds[r] = this._allocRowId();
        this._currentRowContentDirty[r] = 1;
        this._currentSourceRow[r] = -1;
      }
      this._rowTrackingStale = false;
      return;
    }

    const scrollTotal = this._getScrollTotal();
    const rawScrollDelta = altScreen
      ? 0
      : scrollTotal - this._baselineScrollTotal;
    const scrollDelta = rawScrollDelta > 0 ? rawScrollDelta : 0;

    if (scrollDelta > 0) {
      const kept = rows - scrollDelta;
      for (let r = 0; r < kept; r++) {
        const prevIdx = r + scrollDelta;
        const unchanged = this._rowsMatch(r, prevIdx, rowBytes);
        this._currentRowIds[r] = this._baselineRowIds[prevIdx];
        this._currentRowContentDirty[r] = unchanged ? 0 : 1;
        this._currentSourceRow[r] = unchanged ? prevIdx : -1;
      }
      for (let r = Math.max(0, kept); r < rows; r++) {
        this._currentRowIds[r] = this._allocRowId();
        this._currentRowContentDirty[r] = 1;
        this._currentSourceRow[r] = -1;
      }
      this._rowTrackingStale = false;
      return;
    }

    let changedCount = 0;
    let firstChanged = rows;
    let lastChanged = -1;

    for (let r = 0; r < rows; r++) {
      if (this._rowsMatch(r, r, rowBytes)) {
        this._sameInPlace[r] = 1;
      } else {
        this._sameInPlace[r] = 0;
        changedCount++;
        if (r < firstChanged) firstChanged = r;
        lastChanged = r;
      }
    }

    if (changedCount === 0) {
      for (let r = 0; r < rows; r++) {
        this._currentRowIds[r] = this._baselineRowIds[r];
        this._currentRowContentDirty[r] = 0;
        this._currentSourceRow[r] = r;
      }
      this._rowTrackingStale = false;
      return;
    }

    // Lock rows outside the changed span at their exact positions.
    for (let r = 0; r < firstChanged; r++) {
      this._currentRowIds[r] = this._baselineRowIds[r];
      this._currentRowContentDirty[r] = 0;
      this._currentSourceRow[r] = r;
    }
    for (let r = lastChanged + 1; r < rows; r++) {
      this._currentRowIds[r] = this._baselineRowIds[r];
      this._currentRowContentDirty[r] = 0;
      this._currentSourceRow[r] = r;
    }

    if (firstChanged === lastChanged) {
      this._currentRowIds[firstChanged] = this._baselineRowIds[firstChanged];
      this._currentRowContentDirty[firstChanged] = 1;
      this._currentSourceRow[firstChanged] = -1;
      this._rowTrackingStale = false;
      return;
    }

    // Search for the best monotonic shift within the changed span (e.g.
    // DECSTBM scroll regions or alternate-screen scrolls where scrollback
    // counters do not change, and Ghostty may not flag shifted rows dirty).
    const bestShift = this._findBestRowShift(
      firstChanged,
      lastChanged,
      changedCount,
      rowBytes,
    );

    if (bestShift !== 0) {
      const curHashes = this._currentRowHashes;
      const baseHashes = this._baselineRowHashes;
      for (let r = firstChanged; r <= lastChanged; r++) {
        const prevIdx = r + bestShift;
        if (
          prevIdx >= firstChanged &&
          prevIdx <= lastChanged &&
          curHashes[r] === baseHashes[prevIdx] &&
          this._rowsMatch(r, prevIdx, rowBytes)
        ) {
          this._currentRowIds[r] = this._baselineRowIds[prevIdx];
          this._currentRowContentDirty[r] = 0;
          this._currentSourceRow[r] = prevIdx;
        } else {
          this._currentRowIds[r] = this._allocRowId();
          this._currentRowContentDirty[r] = 1;
          this._currentSourceRow[r] = -1;
        }
      }
    } else {
      for (let r = firstChanged; r <= lastChanged; r++) {
        const unchanged = this._sameInPlace[r] !== 0;
        this._currentRowIds[r] = this._baselineRowIds[r];
        this._currentRowContentDirty[r] = unchanged ? 0 : 1;
        this._currentSourceRow[r] = unchanged ? r : -1;
      }
    }

    this._rowTrackingStale = false;
  }

  private _commitRowBaseline(): void {
    const rows = this._rows;
    const cols = this._cols;
    if (rows <= 0 || cols <= 0 || this._viewportBufPtr === 0) return;
    if (this._baselineValid && !this._baselineDirty) {
      this._currentRowContentDirty.fill(0, 0, rows);
      return;
    }

    const rowBytes = cols * this._cellBytes;
    const viewportSize = rows * rowBytes;
    this._ensureRowTrackingBuffers(rows, viewportSize);

    // Copy viewport bytes first so any memory growth triggered while reading
    // grapheme/hyperlink aux data cannot detach the committed snapshot.
    this._baselineBytes.set(this._getViewportBytes());
    this._baselineRowIds.set(this._currentRowIds.subarray(0, rows));

    const nextHasAux = this._nextBaselineRowHasAux;
    const nextAux = this._nextBaselineRowAux;
    for (let r = 0; r < rows; r++) {
      const source = this._currentSourceRow[r];
      if (this._baselineValid && source >= 0) {
        nextHasAux[r] = this._baselineRowHasAux[source];
        nextAux[r] = this._baselineRowAux[source];
      } else if (this._rowHasAux(r, rowBytes)) {
        nextHasAux[r] = 1;
        nextAux[r] = this._currentRowAux[r] ?? this._readRowAux(r, rowBytes);
      } else {
        nextHasAux[r] = 0;
        nextAux[r] = null;
      }
      this._currentSourceRow[r] = r;
    }

    this._nextBaselineRowHasAux = this._baselineRowHasAux;
    this._baselineRowHasAux = nextHasAux;
    this._nextBaselineRowAux = this._baselineRowAux;
    this._baselineRowAux = nextAux;

    this._currentRowContentDirty.fill(0, 0, rows);
    this._baselineValid = true;
    this._baselineDirty = false;
    this._baselineCols = cols;
    this._baselineRows = rows;
    this._baselineAltScreen =
      (this.wasm.exports.using_alt_screen?.(this.termPtr) ?? 0) !== 0;
    this._baselineScrollTotal = this._getScrollTotal();
  }

  private _invalidate(): void {
    this._viewportStale = true;
    this._rowTrackingStale = true;
    this._baselineDirty = true;
    this._scrollbackOffset = -1;
    // Graphics state is an O(records) snapshot. Mark it stale here and let
    // the renderer/resource inspector request it when it is actually needed.
    this._graphicsState = null;
  }

  private _decodeGrapheme(len: number): string | undefined {
    if (len === 0 || this._graphemeBufPtr === 0) return undefined;
    return this._textDecoder.decode(
      new Uint8Array(
        this.wasm.exports.memory.buffer,
        this._graphemeBufPtr,
        len,
      ),
    );
  }

  private _ensureGraphemeBuffer(required: number): void {
    if (required <= this._graphemeBufSize) return;
    if (this._graphemeBufPtr !== 0) {
      freeBuffer(this.wasm, this._graphemeBufPtr, this._graphemeBufSize);
    }
    this._graphemeBufSize = required;
    this._graphemeBufPtr = allocBuffer(this.wasm, required);
  }

  private _ensureHyperlinkBuffer(required: number): void {
    if (required <= this._hyperlinkBufSize) return;
    if (this._hyperlinkBufPtr !== 0) {
      freeBuffer(this.wasm, this._hyperlinkBufPtr, this._hyperlinkBufSize);
    }
    this._hyperlinkBufSize = required;
    this._hyperlinkBufPtr = allocBuffer(this.wasm, required);
  }

  private _readRawHyperlink(
    rowOrOffset: number,
    col: number,
    scrollback: boolean,
  ): string | undefined {
    if (this._hyperlinkBufPtr === 0) return undefined;
    const read = scrollback
      ? this.wasm.exports.get_scrollback_hyperlink
      : this.wasm.exports.get_viewport_hyperlink;
    if (!read) return undefined;
    let len = read(
      this.termPtr,
      rowOrOffset,
      col,
      this._hyperlinkBufPtr,
      this._hyperlinkBufSize,
    );
    if (len > this._hyperlinkBufSize) {
      this._ensureHyperlinkBuffer(len);
      if (this._hyperlinkBufPtr === 0) return undefined;
      len = read(
        this.termPtr,
        rowOrOffset,
        col,
        this._hyperlinkBufPtr,
        this._hyperlinkBufSize,
      );
    }
    if (len === 0 || len > this._hyperlinkBufSize) return undefined;
    return this._textDecoder.decode(
      new Uint8Array(
        this.wasm.exports.memory.buffer,
        this._hyperlinkBufPtr,
        len,
      ),
    );
  }

  private _readHyperlink(
    rowOrOffset: number,
    col: number,
    scrollback: boolean,
  ): { linkUri: string; linkId?: string; linkKey: string } | undefined {
    const text = this._readRawHyperlink(rowOrOffset, col, scrollback);
    if (!text) return undefined;
    const [linkUri, linkId = "", implicitId = ""] = text.split("\0");
    if (!linkUri) return undefined;
    const linkKey = linkId
      ? `e\0${linkId}\0${linkUri}`
      : `g\0${implicitId}\0${linkUri}`;
    return {
      linkUri,
      linkId: linkId || undefined,
      linkKey,
    };
  }

  private _readGrapheme(row: number, col: number): string | undefined {
    if (this._graphemeBufPtr === 0 || !this.wasm.exports.get_viewport_grapheme)
      return undefined;
    let len = this.wasm.exports.get_viewport_grapheme(
      this.termPtr,
      row,
      col,
      this._graphemeBufPtr,
      this._graphemeBufSize,
    );
    if (len > this._graphemeBufSize) {
      this._ensureGraphemeBuffer(len);
      len = this.wasm.exports.get_viewport_grapheme(
        this.termPtr,
        row,
        col,
        this._graphemeBufPtr,
        this._graphemeBufSize,
      );
    }
    return this._decodeGrapheme(len);
  }

  private _readScrollbackGrapheme(
    offset: number,
    col: number,
  ): string | undefined {
    if (
      this._graphemeBufPtr === 0 ||
      !this.wasm.exports.get_scrollback_grapheme
    )
      return undefined;
    let len = this.wasm.exports.get_scrollback_grapheme(
      this.termPtr,
      offset,
      col,
      this._graphemeBufPtr,
      this._graphemeBufSize,
    );
    if (len > this._graphemeBufSize) {
      this._ensureGraphemeBuffer(len);
      len = this.wasm.exports.get_scrollback_grapheme(
        this.termPtr,
        offset,
        col,
        this._graphemeBufPtr,
        this._graphemeBufSize,
      );
    }
    return this._decodeGrapheme(len);
  }

  private _allocViewportBuffer(): void {
    if (this._viewportBufPtr !== 0) {
      freeBuffer(this.wasm, this._viewportBufPtr, this._viewportBufSize);
    }
    this._viewportBufSize = this._cols * this._rows * this._cellBytes;
    this._viewportBufPtr = allocBuffer(this.wasm, this._viewportBufSize);
    this._viewportView = null;
    this._viewportBytes = null;
    this._viewportWords = null;
    this._viewportStale = true;

    if (this._scrollbackBufPtr !== 0) {
      freeBuffer(this.wasm, this._scrollbackBufPtr, this._scrollbackBufSize);
    }
    this._scrollbackBufSize = this._cols * this._cellBytes;
    this._scrollbackBufPtr = allocBuffer(this.wasm, this._scrollbackBufSize);
    this._scrollbackView = null;
    this._scrollbackOffset = -1;
  }

  /**
   * Decode one scrollback row into the shared buffer, at most once per row
   * per invalidation, and return its length. The renderer reads a row column
   * by column, so without this each cell would cost a page-list walk.
   */
  private _ensureScrollbackLine(offset: number): number {
    if (this._scrollbackBufPtr === 0) return 0;

    if (this._scrollbackOffset !== offset) {
      const read =
        this._cellBytes === CELL_BYTES_V2
          ? this.wasm.exports.get_scrollback_line_v2!
          : this.wasm.exports.get_scrollback_line;
      this._scrollbackLen = read(
        this.termPtr,
        offset,
        this._scrollbackBufPtr,
        this._cols,
      );
      this._scrollbackOffset = offset;
    }

    // Growing WASM memory detaches the view, and a cached row outlives any
    // grow an unrelated read triggers in between, so check on hits too.
    if (this._scrollbackView?.buffer !== this.wasm.exports.memory.buffer) {
      this._scrollbackView = new DataView(
        this.wasm.exports.memory.buffer,
        this._scrollbackBufPtr,
        this._scrollbackBufSize,
      );
    }
    return this._scrollbackLen;
  }

  private _ensureViewport(): void {
    if (this._viewportStale) {
      this.wasm.exports.update(this.termPtr);
      const read =
        this._cellBytes === CELL_BYTES_V2
          ? this.wasm.exports.get_viewport_v2!
          : this.wasm.exports.get_viewport;
      read(this.termPtr, this._viewportBufPtr);
      this._viewportStale = false;
      // The update may have grown memory; rebuild over the current buffer.
      this._viewportView = null;
      this._viewportBytes = null;
      this._viewportWords = null;
    }
    // Reading memory.buffer for every cell is costly. Memory growth detaches
    // the old buffer, and a detached view throws on byteLength.
    if (this._viewportView) {
      try {
        this._viewportView.byteLength;
        return;
      } catch {
        this._viewportView = null;
      }
    }
    this._viewportView = new DataView(
      this.wasm.exports.memory.buffer,
      this._viewportBufPtr,
      this._viewportBufSize,
    );
  }
}
