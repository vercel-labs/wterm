import type { CellData, TerminalCore } from "@wterm/core";

const DEFAULT_COLOR = 256;
const FLAG_BOLD = 0x01;
const FLAG_DIM = 0x02;
const FLAG_ITALIC = 0x04;
const FLAG_UNDERLINE = 0x08;
const FLAG_REVERSE = 0x20;
const FLAG_INVISIBLE = 0x40;
const FLAG_STRIKETHROUGH = 0x80;

// Per-instance decoration bits read by the shader.
const DECO_UNDERLINE = 1;
const DECO_STRIKE = 2;
const DECO_COLOR_GLYPH = 4;
const DECO_CURSOR_BAR = 8;
const DECO_CURSOR_UNDERLINE = 16;
const DECO_CURSOR_HOLLOW = 32;

// Words per instance: cell (col | row << 16), bg rgba, fg rgba, glyph slot,
// block element mask and decorations (mask | deco << 16), span in cells.
const STRIDE = 6;
const ATLAS_SIZE = 2048;
// Bound the backing buffer at high DPR or extreme terminal sizes.
const MAX_GRID_SIZE = 4096;

const VERTEX = `#version 300 es
layout(location = 0) in vec2 corner;
layout(location = 1) in uint cell;
layout(location = 2) in uint bg;
layout(location = 3) in uint fg;
layout(location = 4) in uint slot;
layout(location = 5) in uint misc;
layout(location = 6) in uint span;
uniform vec2 cellSize;
uniform vec2 viewSize;
uniform vec2 slotSize;
uniform float atlasSize;
out vec2 vLocal;
out vec2 vUv;
flat out vec4 vBg;
flat out vec4 vFg;
flat out uint vMisc;
flat out float vSpan;
vec4 unpack(uint c) {
  return vec4(float((c >> 24) & 255u), float((c >> 16) & 255u), float((c >> 8) & 255u), float(c & 255u)) / 255.0;
}
void main() {
  float w = float(span);
  vec2 origin = vec2(float(cell & 65535u), float(cell >> 16)) * cellSize;
  vec2 pos = origin + corner * vec2(cellSize.x * w, cellSize.y);
  gl_Position = vec4(pos / viewSize * vec2(2.0, -2.0) + vec2(-1.0, 1.0), 0.0, 1.0);
  vec2 slotOrigin = vec2(float(slot & 65535u), float(slot >> 16)) * slotSize;
  vUv = (slotOrigin + corner * vec2(slotSize.x * w, slotSize.y)) / atlasSize;
  vLocal = corner * vec2(w, 1.0);
  vBg = unpack(bg);
  vFg = unpack(fg);
  vMisc = misc;
  vSpan = w;
}`;

const FRAGMENT = `#version 300 es
precision highp float;
in vec2 vLocal;
in vec2 vUv;
flat in vec4 vBg;
flat in vec4 vFg;
flat in uint vMisc;
flat in float vSpan;
uniform sampler2D atlas;
uniform vec2 cellSize;
uniform vec4 cursorColor;
out vec4 color;
float block(uint mask, vec2 p) {
  // Eighths of the cell, bit per region: see blockMask().
  uint kind = mask & 255u;
  uint arg = (mask >> 8) & 255u;
  if (kind == 1u) return step(1.0 - float(arg) / 8.0, p.y);   // lower n/8
  if (kind == 2u) return step(p.x, float(arg) / 8.0);         // left n/8
  if (kind == 3u) return step(p.y, float(arg) / 8.0);         // upper n/8
  if (kind == 4u) return step(1.0 - float(arg) / 8.0, p.x);   // right n/8
  if (kind == 5u) {                                           // quadrants
    uint q = (p.y < 0.5 ? 0u : 2u) + (p.x < 0.5 ? 0u : 1u);
    return float((arg >> q) & 1u);
  }
  if (kind == 6u) return float(arg) / 4.0;                    // shades
  return 0.0;
}
void main() {
  uint mask = vMisc & 65535u;
  uint deco = vMisc >> 16;
  vec4 c = vBg;
  if (mask != 0u) {
    c = mix(vBg, vFg, block(mask, vec2(vLocal.x, vLocal.y)));
  } else {
    vec4 t = texture(atlas, vUv);
    if ((deco & ${DECO_COLOR_GLYPH}u) != 0u) c = vec4(mix(vBg.rgb, t.rgb / max(t.a, 0.001), t.a), 1.0);
    else c = mix(vBg, vFg, t.a);
  }
  float py = vLocal.y * cellSize.y;
  float thick = max(1.0, floor(cellSize.y / 16.0));
  if ((deco & ${DECO_UNDERLINE}u) != 0u && py >= cellSize.y - 2.0 * thick && py < cellSize.y - thick) c = vFg;
  if ((deco & ${DECO_STRIKE}u) != 0u && abs(py - cellSize.y * 0.5) < thick * 0.5 + 0.5) c = vFg;
  float cursorThick = max(2.0, floor(cellSize.x / 8.0));
  if ((deco & ${DECO_CURSOR_BAR}u) != 0u && vLocal.x * cellSize.x < cursorThick) c = cursorColor;
  if ((deco & ${DECO_CURSOR_UNDERLINE}u) != 0u && py >= cellSize.y - cursorThick) c = cursorColor;
  if ((deco & ${DECO_CURSOR_HOLLOW}u) != 0u) {
    vec2 px = vLocal * cellSize;
    float edge = min(min(px.x, cellSize.x - px.x), min(px.y, cellSize.y - px.y));
    if (edge < max(1.0, floor(cellSize.x / 10.0))) c = cursorColor;
  }
  color = c;
}`;

export interface GpuMetrics {
  charWidth: number;
  rowHeight: number;
  fontFamily: string;
  fontSize: number;
}

export interface GpuPalette {
  fg: number;
  bg: number;
  cursor: number;
  ansi: number[];
}

/** Returns the procedural block mask for U+2580–U+259F, or 0 for glyphs. */
function blockMask(cp: number): number {
  if (cp < 0x2580 || cp > 0x259f) return 0;
  const m = (kind: number, arg: number) => kind | (arg << 8);
  if (cp === 0x2580) return m(3, 4);
  if (cp >= 0x2581 && cp <= 0x2588) return m(1, cp - 0x2580);
  if (cp >= 0x2589 && cp <= 0x258f) return m(2, 0x2590 - cp);
  if (cp === 0x2590) return m(4, 4);
  if (cp >= 0x2591 && cp <= 0x2593) return m(6, cp - 0x2590);
  if (cp === 0x2594) return m(3, 1);
  if (cp === 0x2595) return m(4, 1);
  // Quadrants: bit 0 upper-left, 1 upper-right, 2 lower-left, 3 lower-right.
  const quads: Record<number, number> = {
    0x2596: 4,
    0x2597: 8,
    0x2598: 1,
    0x2599: 13,
    0x259a: 9,
    0x259b: 7,
    0x259c: 11,
    0x259d: 2,
    0x259e: 6,
    0x259f: 14,
  };
  return m(5, quads[cp]);
}

function cubeColor(index: number): number {
  if (index < 232) {
    const n = index - 16;
    return (
      ((Math.floor(n / 36) * 51) << 16) |
      (((Math.floor(n / 6) % 6) * 51) << 8) |
      ((n % 6) * 51)
    );
  }
  const level = (index - 232) * 10 + 8;
  return (level << 16) | (level << 8) | level;
}

export type GpuCursor = {
  row: number;
  col: number;
  shape: string;
  visible: boolean;
  focused: boolean;
};

/** Glyph atlas for one terminal font at one device pixel ratio. */
class GlyphAtlas {
  readonly texture: WebGLTexture;
  readonly slotW: number;
  readonly slotH: number;
  private canvas: OffscreenCanvas;
  private ctx: OffscreenCanvasRenderingContext2D;
  private slots = new Map<string, number>();
  private nextSlot = 2;
  private slotsPerRow: number;
  private dirty = true;
  /** Bumped when the atlas is cleared; grids rebuild their slot references. */
  generation = 0;

  constructor(
    private gl: WebGL2RenderingContext,
    private font: { family: string; size: number },
    readonly dpr: number,
    charWidth: number,
    rowHeight: number,
  ) {
    this.slotW = Math.ceil(charWidth * dpr);
    this.slotH = Math.ceil(rowHeight * dpr);
    // Wide glyphs take two adjacent slots, so rows hold an even number.
    this.slotsPerRow = Math.floor(ATLAS_SIZE / this.slotW) & ~1;
    this.canvas = new OffscreenCanvas(ATLAS_SIZE, ATLAS_SIZE);
    const ctx = this.canvas.getContext("2d");
    const texture = ctx && gl.createTexture();
    if (!ctx || !texture) throw new Error("Could not create the glyph atlas");
    this.ctx = ctx;
    this.texture = texture;
    gl.bindTexture(gl.TEXTURE_2D, this.texture);
    gl.texImage2D(
      gl.TEXTURE_2D,
      0,
      gl.RGBA,
      ATLAS_SIZE,
      ATLAS_SIZE,
      0,
      gl.RGBA,
      gl.UNSIGNED_BYTE,
      null,
    );
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
  }

  private clear(): void {
    // Slots 0 and 1 stay empty: blank cells sample nothing.
    this.slots.clear();
    this.nextSlot = 2;
    this.ctx.clearRect(0, 0, ATLAS_SIZE, ATLAS_SIZE);
    this.dirty = true;
    this.generation++;
  }

  /** Packed slot coordinate, with bit 31 set for color (emoji) glyphs. */
  slot(text: string, bold: boolean, italic: boolean, wide: boolean): number {
    const key = `${bold ? "b" : ""}${italic ? "i" : ""}${wide ? "w" : ""}${text}`;
    const known = this.slots.get(key);
    if (known !== undefined) return known;
    const span = wide ? 2 : 1;
    if (span === 2 && this.nextSlot % this.slotsPerRow === this.slotsPerRow - 1)
      this.nextSlot++;
    const capacity = this.slotsPerRow * Math.floor(ATLAS_SIZE / this.slotH);
    if (this.nextSlot + span > capacity) this.clear();
    const index = this.nextSlot;
    this.nextSlot += span;
    const x = (index % this.slotsPerRow) * this.slotW;
    const y = Math.floor(index / this.slotsPerRow) * this.slotH;
    const ctx = this.ctx;
    ctx.save();
    ctx.beginPath();
    ctx.rect(x, y, this.slotW * span, this.slotH);
    ctx.clip();
    ctx.font = `${italic ? "italic " : ""}${bold ? "bold " : ""}${this.font.size * this.dpr}px ${this.font.family}`;
    // Center the font box in the row the way CSS line-height does.
    ctx.textBaseline = "alphabetic";
    ctx.fillStyle = "#fff";
    const fm = ctx.measureText("M");
    const ascent = fm.fontBoundingBoxAscent;
    const descent = fm.fontBoundingBoxDescent;
    ctx.fillText(text, x, y + (this.slotH - (ascent + descent)) / 2 + ascent);
    ctx.restore();
    const color =
      /\p{Extended_Pictographic}/u.test(text) &&
      !/^[\u0000-\u024f]+$/.test(text);
    const coord =
      (index % this.slotsPerRow) | (Math.floor(index / this.slotsPerRow) << 16);
    const packed = color ? (coord | 0x80000000) >>> 0 : coord;
    this.slots.set(key, packed);
    this.dirty = true;
    return packed;
  }

  bind(unit: number): void {
    const gl = this.gl;
    gl.activeTexture(gl.TEXTURE0 + unit);
    gl.bindTexture(gl.TEXTURE_2D, this.texture);
    if (this.dirty) {
      gl.texSubImage2D(
        gl.TEXTURE_2D,
        0,
        0,
        0,
        gl.RGBA,
        gl.UNSIGNED_BYTE,
        this.canvas,
      );
      this.dirty = false;
    }
  }
}

class GpuContext {
  readonly program: WebGLProgram;
  readonly quad: WebGLBuffer;
  readonly uniforms: Record<string, WebGLUniformLocation | null> = {};
  private glyphs: { key: string; atlas: GlyphAtlas } | null = null;

  constructor(readonly gl: WebGL2RenderingContext) {
    const quad = gl.createBuffer();
    if (!quad) throw new Error("Could not create the quad buffer");
    this.quad = quad;
    this.program = link(gl, VERTEX, FRAGMENT);
    for (const name of [
      "cellSize",
      "viewSize",
      "slotSize",
      "atlasSize",
      "atlas",
      "cursorColor",
    ])
      this.uniforms[name] = gl.getUniformLocation(this.program, name);
    gl.bindBuffer(gl.ARRAY_BUFFER, this.quad);
    gl.bufferData(
      gl.ARRAY_BUFFER,
      new Float32Array([0, 0, 1, 0, 0, 1, 1, 1]),
      gl.STATIC_DRAW,
    );
  }

  atlas(metrics: GpuMetrics, dpr: number): GlyphAtlas {
    const key = `${metrics.fontFamily}|${metrics.fontSize}|${metrics.charWidth}|${metrics.rowHeight}|${dpr}`;
    if (this.glyphs?.key === key) return this.glyphs.atlas;
    const atlas = new GlyphAtlas(
      this.gl,
      { family: metrics.fontFamily, size: metrics.fontSize },
      dpr,
      metrics.charWidth,
      metrics.rowHeight,
    );
    if (this.glyphs) this.gl.deleteTexture(this.glyphs.atlas.texture);
    this.glyphs = { key, atlas };
    return atlas;
  }

  destroy(): void {
    if (this.glyphs) this.gl.deleteTexture(this.glyphs.atlas.texture);
    this.gl.deleteBuffer(this.quad);
    this.gl.deleteProgram(this.program);
  }
}

function link(
  gl: WebGL2RenderingContext,
  vs: string,
  fs: string,
): WebGLProgram {
  const program = gl.createProgram();
  if (!program) throw new Error("Could not create the shader program");
  try {
    for (const [type, source] of [
      [gl.VERTEX_SHADER, vs],
      [gl.FRAGMENT_SHADER, fs],
    ] as const) {
      const shader = gl.createShader(type);
      if (!shader) throw new Error("Could not create the shader");
      try {
        gl.shaderSource(shader, source);
        gl.compileShader(shader);
        if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS))
          throw new Error(gl.getShaderInfoLog(shader) ?? "shader");
        gl.attachShader(program, shader);
      } finally {
        gl.deleteShader(shader);
      }
    }
    gl.linkProgram(program);
    if (!gl.getProgramParameter(program, gl.LINK_STATUS))
      throw new Error(gl.getProgramInfoLog(program) ?? "link");
    return program;
  } catch (error) {
    gl.deleteProgram(program);
    throw error;
  }
}

/**
 * Draw directly into the terminal's displayed WebGL canvas. Copying a tile
 * from a shared offscreen framebuffer to a 2D canvas can force a readback.
 */
export class GpuGrid {
  readonly canvas: HTMLCanvasElement;
  private ctx: GpuContext;
  private vao: WebGLVertexArrayObject;
  private instances: WebGLBuffer;
  private atlas: GlyphAtlas | null = null;
  private atlasGeneration = -1;
  private data = new Uint32Array(0);
  private cols = 0;
  private rows = 0;
  private dpr = 1;
  private metrics: GpuMetrics | null = null;
  private palette: GpuPalette | null = null;
  private cursor: GpuCursor | null = null;

  static create(onContextLost: () => void): GpuGrid | null {
    // Glyphs are still rasterized into an offscreen 2D atlas.
    if (typeof OffscreenCanvas === "undefined") return null;
    const canvas = document.createElement("canvas");
    canvas.width = canvas.height = 1;
    let gl: WebGL2RenderingContext | null = null;
    try {
      gl = canvas.getContext("webgl2", {
        alpha: false,
        antialias: false,
        depth: false,
        premultipliedAlpha: false,
        preserveDrawingBuffer: false,
      });
      return gl ? new GpuGrid(new GpuContext(gl), canvas, onContextLost) : null;
    } catch {
      gl?.getExtension("WEBGL_lose_context")?.loseContext();
      return null;
    }
  }

  private constructor(
    ctx: GpuContext,
    canvas: HTMLCanvasElement,
    private onContextLost: () => void,
  ) {
    this.ctx = ctx;
    this.canvas = canvas;
    canvas.className = "term-gpu-canvas";
    canvas.setAttribute("aria-hidden", "true");
    const gl = ctx.gl;
    const vao = gl.createVertexArray();
    const instances = gl.createBuffer();
    if (!vao || !instances)
      throw new Error("Could not create the grid buffers");
    this.vao = vao;
    this.instances = instances;
    gl.bindVertexArray(this.vao);
    gl.bindBuffer(gl.ARRAY_BUFFER, ctx.quad);
    gl.enableVertexAttribArray(0);
    gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);
    gl.bindBuffer(gl.ARRAY_BUFFER, this.instances);
    for (let i = 0; i < STRIDE; i++) {
      gl.enableVertexAttribArray(1 + i);
      gl.vertexAttribIPointer(1 + i, 1, gl.UNSIGNED_INT, STRIDE * 4, i * 4);
      gl.vertexAttribDivisor(1 + i, 1);
    }
    gl.bindVertexArray(null);
    canvas.addEventListener("webglcontextlost", onContextLost);
  }

  get contextLost(): boolean {
    return this.ctx.gl.isContextLost();
  }

  /** Sizes the canvas and picks the atlas; true when every row must be rebuilt. */
  configure(
    cols: number,
    rows: number,
    metrics: GpuMetrics,
    palette: GpuPalette,
  ): boolean {
    const dpr = window.devicePixelRatio || 1;
    const atlas = this.ctx.atlas(metrics, dpr);
    const paletteChanged =
      !this.palette ||
      this.palette.fg !== palette.fg ||
      this.palette.bg !== palette.bg ||
      this.palette.cursor !== palette.cursor ||
      this.palette.ansi.some((c, i) => c !== palette.ansi[i]);
    const atlasChanged =
      atlas !== this.atlas || atlas.generation !== this.atlasGeneration;
    const sizeChanged =
      cols !== this.cols ||
      rows !== this.rows ||
      dpr !== this.dpr ||
      (metrics !== this.metrics &&
        (metrics.charWidth !== this.metrics?.charWidth ||
          metrics.rowHeight !== this.metrics?.rowHeight));
    this.palette = palette;
    this.metrics = metrics;
    this.atlas = atlas;
    this.atlasGeneration = atlas.generation;
    if (sizeChanged) {
      this.cols = cols;
      this.rows = rows;
      this.dpr = dpr;
      this.data = new Uint32Array(cols * rows * STRIDE);
      const w = cols * metrics.charWidth;
      const h = rows * metrics.rowHeight;
      this.canvas.style.width = `${w}px`;
      this.canvas.style.height = `${h}px`;
      const width = Math.round(w * dpr);
      const height = Math.round(h * dpr);
      if (this.canvas.width !== width) this.canvas.width = width;
      if (this.canvas.height !== height) this.canvas.height = height;
      const gl = this.ctx.gl;
      gl.bindBuffer(gl.ARRAY_BUFFER, this.instances);
      gl.bufferData(gl.ARRAY_BUFFER, this.data.byteLength, gl.DYNAMIC_DRAW);
    }
    return sizeChanged || paletteChanged || atlasChanged;
  }

  private rgb(
    index: number,
    rgb: number | undefined,
    fallback: number,
  ): number {
    if (rgb !== undefined) return rgb;
    if (index === DEFAULT_COLOR) return fallback;
    if (index < 16) return this.palette!.ansi[index];
    return cubeColor(index);
  }

  /** Rewrites one row's instances from the core. */
  updateRow(core: TerminalCore, row: number): void {
    const p = this.palette!;
    const atlas = this.atlas!;
    const data = this.data;
    let o = row * this.cols * STRIDE;
    for (let col = 0; col < this.cols; col++, o += STRIDE) {
      const cell: CellData = core.getCell(row, col);
      data[o] = col | (row << 16);
      if (cell.width === 0) {
        data[o + 5] = 0;
        continue;
      }
      const flags = cell.flags;
      let fg = this.rgb(cell.fg, cell.fgRgb, p.fg);
      let bg = this.rgb(cell.bg, cell.bgRgb, p.bg);
      if (flags & FLAG_REVERSE) [fg, bg] = [bg, fg];
      // Concealed cells paint only their background, like visibility:hidden
      // text in the DOM path. Color glyphs ignore fg, so drop the glyph itself.
      const hidden = (flags & FLAG_INVISIBLE) !== 0;
      // Dim blends toward the background on the CPU so the shader keeps one mix.
      if (flags & FLAG_DIM) fg = blend(fg, bg, 0.5);
      const wide = cell.width === 2 && col + 1 < this.cols;
      const text = hidden
        ? ""
        : ((cell as CellData & { chars?: string }).chars ??
          (cell.char > 32 ? String.fromCodePoint(cell.char) : ""));
      const mask = text && text.length <= 2 ? blockMask(cell.char) : 0;
      let deco = 0;
      if (!hidden && flags & FLAG_UNDERLINE) deco |= DECO_UNDERLINE;
      if (!hidden && flags & FLAG_STRIKETHROUGH) deco |= DECO_STRIKE;
      let slot = 0;
      if (!mask && text) {
        const packed = atlas.slot(
          text,
          (flags & FLAG_BOLD) !== 0,
          (flags & FLAG_ITALIC) !== 0,
          wide,
        );
        slot = packed & 0x7fffffff;
        if (packed & 0x80000000) deco |= DECO_COLOR_GLYPH;
      }
      data[o + 1] = ((bg << 8) | 0xff) >>> 0;
      data[o + 2] = ((fg << 8) | 0xff) >>> 0;
      data[o + 3] = slot;
      data[o + 4] = (mask | (deco << 16)) >>> 0;
      data[o + 5] = wide ? 2 : 1;
    }
  }

  /** The atlas was cleared for space since these rows were written. */
  get atlasStale(): boolean {
    return (
      this.atlas !== null && this.atlas.generation !== this.atlasGeneration
    );
  }

  /** Accepts the current atlas after rebuilding every row against it. */
  acknowledgeAtlas(): void {
    if (this.atlas) this.atlasGeneration = this.atlas.generation;
  }

  /** Whether a grid of this size fits the backing-buffer budget. */
  static fits(
    cols: number,
    rows: number,
    charWidth: number,
    rowHeight: number,
  ): boolean {
    const dpr = window.devicePixelRatio || 1;
    return (
      Math.round(cols * charWidth * dpr) <= MAX_GRID_SIZE &&
      Math.round(rows * rowHeight * dpr) <= MAX_GRID_SIZE
    );
  }

  setCursor(cursor: GpuCursor | null): void {
    this.cursor = cursor;
  }

  draw(): void {
    const ctx = this.ctx;
    if (this.contextLost || !this.metrics || !this.atlas) return;
    const gl = ctx.gl;
    const m = this.metrics;
    gl.viewport(0, 0, gl.drawingBufferWidth, gl.drawingBufferHeight);
    gl.useProgram(ctx.program);
    this.atlas.bind(0);
    gl.uniform1i(ctx.uniforms.atlas, 0);
    gl.uniform2f(
      ctx.uniforms.cellSize,
      m.charWidth * this.dpr,
      m.rowHeight * this.dpr,
    );
    gl.uniform2f(ctx.uniforms.viewSize, this.canvas.width, this.canvas.height);
    gl.uniform2f(ctx.uniforms.slotSize, this.atlas.slotW, this.atlas.slotH);
    gl.uniform1f(ctx.uniforms.atlasSize, ATLAS_SIZE);
    const cur = this.palette!.cursor;
    gl.uniform4f(
      ctx.uniforms.cursorColor,
      ((cur >> 16) & 255) / 255,
      ((cur >> 8) & 255) / 255,
      (cur & 255) / 255,
      1,
    );
    gl.bindVertexArray(this.vao);
    gl.bindBuffer(gl.ARRAY_BUFFER, this.instances);
    const c = this.cursor;
    const o =
      c?.visible && c.row < this.rows && c.col < this.cols
        ? (c.row * this.cols + c.col) * STRIDE
        : -1;
    if (o >= 0) {
      const saved = this.data.slice(o, o + STRIDE);
      if (!c!.focused) {
        this.data[o + 4] =
          (this.data[o + 4] | (DECO_CURSOR_HOLLOW << 16)) >>> 0;
      } else if (c!.shape === "block") {
        // Inverted cell: the glyph takes the background over the cursor color.
        this.data[o + 2] = this.data[o + 1];
        this.data[o + 1] = ((cur << 8) | 0xff) >>> 0;
      } else {
        const bit =
          c!.shape === "bar" ? DECO_CURSOR_BAR : DECO_CURSOR_UNDERLINE;
        this.data[o + 4] = (this.data[o + 4] | (bit << 16)) >>> 0;
      }
      gl.bufferSubData(gl.ARRAY_BUFFER, 0, this.data);
      this.data.set(saved, o);
    } else {
      gl.bufferSubData(gl.ARRAY_BUFFER, 0, this.data);
    }
    gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, 4, this.cols * this.rows);
    gl.bindVertexArray(null);
  }

  destroy(): void {
    this.canvas.removeEventListener("webglcontextlost", this.onContextLost);
    const gl = this.ctx.gl;
    gl.deleteBuffer(this.instances);
    gl.deleteVertexArray(this.vao);
    this.ctx.destroy();
    this.canvas.remove();
    // Free the live context slot without treating intentional loss as a failure.
    if (!gl.isContextLost())
      gl.getExtension("WEBGL_lose_context")?.loseContext();
  }
}

function blend(a: number, b: number, t: number): number {
  const ch = (s: number) =>
    Math.round(((a >> s) & 255) * (1 - t) + ((b >> s) & 255) * t) << s;
  return ch(16) | ch(8) | ch(0);
}
