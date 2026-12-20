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
  type GhosttyExports,
  type GhosttyWasm,
  TransferBuffer,
  loadGhosttyWasm,
  parseCell,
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

type ReadBuffer = { ptr: number; size: number };

function packRgb(r: number, g: number, b: number): number {
  return (r << 16) | (g << 8) | b;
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
const CELL_WIDTH_OFFSET = 11;
const CELL_CONTENT_OFFSET = 13;
const ROW_TEXT_CHUNK = 8192;
let rowTextScratch = new Uint16Array(0);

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
  private _viewportStale = true;
  private _cols = 0;
  private _rows = 0;

  // One decoded scrollback row, reused across the per-column reads the
  // renderer does for that row.
  private _scrollbackBufPtr = 0;
  private _scrollbackBufSize = 0;
  private _scrollbackView: DataView | null = null;
  private _scrollbackOffset = -1;
  private _scrollbackLen = 0;
  private _graphemeBuf: ReadBuffer = { ptr: 0, size: GRAPHEME_BUFFER_BYTES };
  private _hyperlinkBuf: ReadBuffer = { ptr: 0, size: HYPERLINK_BUFFER_BYTES };
  private _graphicsBufPtr = 0;
  private _graphicsBufSize = 0;
  private _graphicsState: TerminalGraphicsState | null = null;
  private _disposed = false;
  private _positionOwner = {};
  private readonly _transfer: TransferBuffer;
  private readonly _encoder = new TextEncoder();
  private readonly _decoder = new TextDecoder();
  private readonly _rawDecoder = new TextDecoder("utf-8", { ignoreBOM: true });

  private constructor(wasm: GhosttyWasm, options: GhosttyOptions) {
    this.wasm = wasm;
    this._transfer = new TransferBuffer(wasm, this._encoder);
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
    this._graphemeBuf.size = GRAPHEME_BUFFER_BYTES;
    this._graphemeBuf.ptr = allocBuffer(this.wasm, GRAPHEME_BUFFER_BYTES);
    this._hyperlinkBuf.size = HYPERLINK_BUFFER_BYTES;
    this._hyperlinkBuf.ptr = allocBuffer(this.wasm, HYPERLINK_BUFFER_BYTES);
    this._allocViewportBuffer();
    this._invalidate();
  }

  resize(cols: number, rows: number): void {
    if (this._disposed || this.termPtr === 0) return;
    const unchanged = cols === this._cols && rows === this._rows;
    this._cols = cols;
    this._rows = rows;
    this.wasm.exports.resize(this.termPtr, cols, rows);
    if (!unchanged) this._allocViewportBuffer();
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
    this._transfer.writeString(this.termPtr, str, afterChunk);
    this._invalidate();
  }

  writeRaw(data: Uint8Array, afterChunk?: () => void): void {
    if (this._disposed || this.termPtr === 0) return;
    this._transfer.writeBytes(this.termPtr, data, afterChunk);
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

  getCell(row: number, col: number): CellData {
    if (
      this._disposed ||
      this.termPtr === 0 ||
      row < 0 ||
      col < 0 ||
      row >= this._rows ||
      col >= this._cols
    )
      return BLANK_CELL;
    this._ensureViewport();
    const byteOffset = (row * this._cols + col) * this._cellBytes;
    const view = this._viewportView;
    if (!view || byteOffset + this._cellBytes > this._viewportBufSize)
      return BLANK_CELL;
    return this._cell(view, byteOffset, row, col, false);
  }

  /** Read a row range directly from WASM memory without per-cell objects. */
  readRowText(
    history: boolean,
    index: number,
    startCol: number,
    endCol: number,
    trimTrailing: boolean,
  ): string | null {
    if (
      !this.termPtr ||
      !Number.isInteger(index) ||
      index < 0 ||
      index > MAX_WASM_U32
    )
      return null;
    let view: DataView | null;
    let rowOffset = 0;
    let lineLen: number;
    if (history) {
      const len = this._ensureScrollbackLine(index);
      if (len === 0 && index >= this.getScrollbackCount()) return null;
      view = this._scrollbackView;
      lineLen = len;
    } else {
      if (index >= this._rows) return null;
      this._ensureViewport();
      view = this._viewportView;
      rowOffset = index * this._cols * this._cellBytes;
      lineLen = this._cols;
    }
    if (!view) return null;
    const start = Math.max(0, Math.min(lineLen, Math.trunc(startCol) || 0));
    let end = Math.max(0, Math.min(lineLen, Math.trunc(endCol) || 0));
    if (trimTrailing) {
      while (end > start) {
        const off = rowOffset + (end - 1) * this._cellBytes;
        const content = view.getUint8(off + CELL_CONTENT_OFFSET);
        if ((content & 4) !== 0) {
          end--;
          continue;
        }
        if (view.getUint8(off + CELL_WIDTH_OFFSET) === 0 || (content & 1) !== 0)
          break;
        const cp = view.getUint32(off, true);
        if (cp !== 0 && cp !== 32) break;
        end--;
      }
    }
    if (end <= start) return "";
    const len = end - start;
    if (rowTextScratch.length < len)
      rowTextScratch = new Uint16Array(Math.max(len, 256));
    let fast = true;
    for (let col = start; col < end; col++) {
      const off = rowOffset + col * this._cellBytes;
      const width = view.getUint8(off + CELL_WIDTH_OFFSET);
      const content = view.getUint8(off + CELL_CONTENT_OFFSET);
      const cp = view.getUint32(off, true);
      if (width === 0 || (content & 5) !== 0 || cp > 0xffff) {
        fast = false;
        break;
      }
      rowTextScratch[col - start] = cp || 32;
    }
    if (fast) {
      let out = "";
      for (let i = 0; i < len; i += ROW_TEXT_CHUNK)
        out += String.fromCharCode.apply(
          null,
          rowTextScratch.subarray(
            i,
            Math.min(len, i + ROW_TEXT_CHUNK),
          ) as unknown as number[],
        );
      return out;
    }
    const read = history
      ? this.wasm.exports.get_scrollback_grapheme
      : this.wasm.exports.get_viewport_grapheme;
    let out = "";
    for (let col = start; col < end; col++) {
      const off = rowOffset + col * this._cellBytes;
      const content = view.getUint8(off + CELL_CONTENT_OFFSET);
      if (view.getUint8(off + CELL_WIDTH_OFFSET) === 0 || (content & 4) !== 0)
        continue;
      const cp = view.getUint32(off, true);
      const grapheme =
        (content & 1) !== 0
          ? this._readUtf8(read, index, col, this._graphemeBuf)
          : undefined;
      if (view.buffer !== this.wasm.exports.memory.buffer) {
        if (history) {
          this._scrollbackView = null;
          this._ensureScrollbackLine(index);
          view = this._scrollbackView;
        } else {
          this._viewportView = null;
          this._ensureViewport();
          view = this._viewportView;
        }
        if (!view) return null;
      }
      out += grapheme ?? String.fromCodePoint(cp || 32);
    }
    return out;
  }

  isDirtyRow(row: number): boolean {
    if (this._disposed || this.termPtr === 0) return false;
    this._ensureViewport();
    return this.wasm.exports.is_dirty_row(this.termPtr, row) !== 0;
  }

  clearDirty(): void {
    if (this._disposed || this.termPtr === 0) return;
    this.wasm.exports.clear_dirty(this.termPtr);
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
    if (imageCount > 16384 || placementCount > 16384) return null;
    const size =
      imageCount * GRAPHICS_IMAGE_BYTES +
      placementCount * GRAPHICS_PLACEMENT_BYTES;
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
        imageCount,
      );
      const placements = readGraphicsPlacements(
        this.wasm,
        this.termPtr,
        this._graphicsBufPtr + imageCount * GRAPHICS_IMAGE_BYTES,
        placementCount,
      );
      const result = { generation, images, placements };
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
    const imageCount = this.wasm.exports.graphics_image_count(this.termPtr);
    const placementCount =
      this.wasm.exports.graphics_placement_count?.(this.termPtr) ?? 0;
    const used = this.wasm.exports.graphics_bytes_used?.(this.termPtr) ?? 0;
    const capacity =
      this.wasm.exports.graphics_capacity?.(this.termPtr) ?? limit;
    const rejected = this.wasm.exports.graphics_rejected?.(this.termPtr) ?? 0;
    const evicted = this.wasm.exports.graphics_evicted?.(this.termPtr) ?? 0;
    return {
      graphics: {
        capacity: Number.isSafeInteger(capacity) ? capacity : limit,
        used: Number.isSafeInteger(used) ? used : 0,
        imageCount: Number.isSafeInteger(imageCount) ? imageCount : 0,
        placementCount: Number.isSafeInteger(placementCount)
          ? placementCount
          : 0,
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
      [this._graphicsBufPtr, this._graphicsBufSize],
    ] as const)
      if (ptr !== 0) freeBuffer(this.wasm, ptr, size);
    for (const buf of [this._graphemeBuf, this._hyperlinkBuf]) {
      if (buf.ptr !== 0) freeBuffer(this.wasm, buf.ptr, buf.size);
      buf.ptr = 0;
      buf.size = 0;
    }
    this._transfer.free();
    this._viewportBufPtr = this._scrollbackBufPtr = this._graphicsBufPtr = 0;
    this._viewportBufSize = this._scrollbackBufSize = this._graphicsBufSize = 0;
    this._viewportView = this._scrollbackView = null;
    this._scrollbackOffset = -1;
    this._scrollbackLen = 0;
    this._viewportStale = true;
    this._graphicsState = null;
  }

  // -- Side outputs --

  getTitle(): string | null {
    if (this._disposed || this.termPtr === 0) return null;
    const { get_title_len, get_title_ptr } = this.wasm.exports;
    if (!get_title_len || !get_title_ptr) return null;
    const len = get_title_len(this.termPtr);
    if (len < 0) return null;
    return this._decode(get_title_ptr(this.termPtr), len);
  }

  getBellCount(): number {
    if (this._disposed || this.termPtr === 0) return 0;
    return this.wasm.exports.get_bell_count?.(this.termPtr) ?? 0;
  }

  getWorkingDirectory(): string | null {
    if (this._disposed || this.termPtr === 0) return null;
    const { get_working_directory_len, get_working_directory_ptr } =
      this.wasm.exports;
    if (!get_working_directory_len || !get_working_directory_ptr) return null;
    const len = get_working_directory_len(this.termPtr);
    if (!Number.isInteger(len) || len < 0 || len > 2047) return null;
    return this._decode(get_working_directory_ptr(this.termPtr), len, true);
  }

  getClipboardWrite(): string | null {
    if (this._disposed || this.termPtr === 0) return null;
    const { get_clipboard_write_len, get_clipboard_write_ptr } =
      this.wasm.exports;
    if (!get_clipboard_write_len || !get_clipboard_write_ptr) return null;
    const len = get_clipboard_write_len(this.termPtr);
    if (len < 0) return null;
    return this._decode(get_clipboard_write_ptr(this.termPtr), len, true);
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
    const bufPtr = this._transfer.ensure(bufSize);
    if (bufPtr === 0) return null;
    const len = this.wasm.exports.read_response(this.termPtr, bufPtr, bufSize);
    return len === 0 || len > bufSize ? null : this._decode(bufPtr, len);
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
    if (this._disposed || this.termPtr === 0) return BLANK_CELL;
    const len = this._ensureScrollbackLine(offset);
    const view = this._scrollbackView;
    if (!view || col < 0 || col >= len) return BLANK_CELL;
    return this._cell(view, col * this._cellBytes, offset, col, true);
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
      this._invalidate();
    } finally {
      freeBuffer(this.wasm, ptr, bytes);
    }
  }

  private _invalidate(): void {
    this._viewportStale = true;
    this._scrollbackOffset = -1;
    // Graphics state is an O(records) snapshot. Mark it stale here and let
    // the renderer/resource inspector request it when it is actually needed.
    this._graphicsState = null;
  }

  private _decode(ptr: number, len: number, raw = false): string {
    return (raw ? this._rawDecoder : this._decoder).decode(
      new Uint8Array(this.wasm.exports.memory.buffer, ptr, len),
    );
  }

  private _cell(
    view: DataView,
    byteOffset: number,
    index: number,
    col: number,
    scrollback: boolean,
  ): CellData {
    const cell = parseCell(view, byteOffset, this._cellBytes);
    if (
      (cell.codepoint | cell.flags | cell.colorFlags) === 0 &&
      !(cell.hasHyperlink || cell.spacerHead) &&
      cell.width !== 0
    )
      return BLANK_CELL;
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
    if (cell.hasGrapheme)
      result.chars = this._readUtf8(
        scrollback
          ? this.wasm.exports.get_scrollback_grapheme
          : this.wasm.exports.get_viewport_grapheme,
        index,
        col,
        this._graphemeBuf,
      );
    if (cell.spacerHead) result.spacerHead = true;
    if (cell.hasHyperlink)
      Object.assign(result, this._readHyperlink(index, col, scrollback));
    if (cell.colorFlags & 1)
      result.fgRgb = packRgb(cell.fgR, cell.fgG, cell.fgB);
    if (cell.colorFlags & 2)
      result.bgRgb = packRgb(cell.bgR, cell.bgG, cell.bgB);
    return result;
  }

  private _readUtf8(
    read: GhosttyExports["get_viewport_grapheme"] | undefined,
    index: number,
    col: number,
    buf: ReadBuffer,
  ): string | undefined {
    if (!read || buf.ptr === 0) return undefined;
    let len = read(this.termPtr, index, col, buf.ptr, buf.size);
    if (len > buf.size) {
      if (buf.ptr !== 0) freeBuffer(this.wasm, buf.ptr, buf.size);
      buf.size = len;
      buf.ptr = allocBuffer(this.wasm, len);
      if (buf.ptr === 0) return undefined;
      len = read(this.termPtr, index, col, buf.ptr, buf.size);
    }
    if (len <= 0 || len > buf.size) return undefined;
    return this._decode(buf.ptr, len);
  }

  private _readHyperlink(
    rowOrOffset: number,
    col: number,
    scrollback: boolean,
  ): { linkUri: string; linkId?: string; linkKey: string } | undefined {
    const read = scrollback
      ? this.wasm.exports.get_scrollback_hyperlink
      : this.wasm.exports.get_viewport_hyperlink;
    const text = this._readUtf8(read, rowOrOffset, col, this._hyperlinkBuf);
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

  private _allocViewportBuffer(): void {
    if (this._viewportBufPtr !== 0) {
      freeBuffer(this.wasm, this._viewportBufPtr, this._viewportBufSize);
    }
    this._viewportBufSize = this._cols * this._rows * this._cellBytes;
    this._viewportBufPtr = allocBuffer(this.wasm, this._viewportBufSize);
    this._viewportView = null;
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
    }
    if (this._viewportView?.buffer === this.wasm.exports.memory.buffer) return;
    this._viewportView = new DataView(
      this.wasm.exports.memory.buffer,
      this._viewportBufPtr,
      this._viewportBufSize,
    );
  }
}
