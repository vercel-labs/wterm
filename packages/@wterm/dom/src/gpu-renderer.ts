import type { CellData, TerminalCore } from "@wterm/core";

const DEFAULT_COLOR = 256;
const FLAG_BOLD = 0x01;
const FLAG_DIM = 0x02;
const FLAG_ITALIC = 0x04;
const FLAG_UNDERLINE = 0x08;
const FLAG_REVERSE = 0x20;
const FLAG_INVISIBLE = 0x40;
const FLAG_STRIKETHROUGH = 0x80;

// Per-instance decoration bits read by the shader. The low three hold the
// underline style, numbered as in UNDERLINE_STYLES.
const DECO_UNDERLINE_STYLE = 7;
const DECO_STRIKE = 8;
const DECO_COLOR_GLYPH = 16;
const DECO_CURSOR_BAR = 32;
const DECO_CURSOR_UNDERLINE = 64;
const DECO_CURSOR_HOLLOW = 128;
const UNDERLINE_STYLES: Record<string, number> = {
  single: 1,
  double: 2,
  curly: 3,
  dotted: 4,
  dashed: 5,
};

// Words per instance: cell (col | row << 16), bg rgba, fg rgba, glyph slot,
// block element mask and decorations (mask | deco << 16), span in cells,
// underline rgba (alpha 0 follows the text color).
const STRIDE = 7;
const ATLAS_SIZE = 2048;
// Shared render target; one browser frame of terminals packs into it.
const TILE_SIZE = 4096;

const VERTEX = `#version 300 es
layout(location = 0) in vec2 corner;
layout(location = 1) in uint cell;
layout(location = 2) in uint bg;
layout(location = 3) in uint fg;
layout(location = 4) in uint slot;
layout(location = 5) in uint misc;
layout(location = 6) in uint span;
layout(location = 7) in uint ul;
uniform vec2 cellSize;
uniform vec2 viewSize;
uniform vec2 slotSize;
uniform float atlasSize;
out vec2 vLocal;
out vec2 vUv;
flat out vec2 vOrigin;
flat out vec4 vBg;
flat out vec4 vFg;
flat out vec4 vUl;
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
  vUv = (slotOrigin + corner * vec2(cellSize.x * w, cellSize.y)) / atlasSize;
  vLocal = corner * vec2(w, 1.0);
  vOrigin = origin;
  vBg = unpack(bg);
  vFg = unpack(fg);
  vUl = unpack(ul);
  vMisc = misc;
  vSpan = w;
}`;

const FRAGMENT = `#version 300 es
precision highp float;
in vec2 vLocal;
in vec2 vUv;
flat in vec2 vOrigin;
flat in vec4 vBg;
flat in vec4 vFg;
flat in vec4 vUl;
flat in uint vMisc;
flat in float vSpan;
uniform sampler2D atlas;
uniform vec2 cellSize;
// Underline top, line thickness and strikethrough center, in device pixels
// from the row top: see lineMetrics().
uniform vec3 lines;
// Dot and dash unit, raw thickness of styled lines, offset of the second
// double line, unused.
uniform vec4 styled;
// Curly underline: half wavelength and Bezier control point distance.
uniform vec2 wave;
uniform vec4 cursorColor;
out vec4 color;
// Coverage of the pixel centered on p by the span [a, b).
float band(float p, float a, float b) {
  return clamp(min(b, p + 0.5) - max(a, p - 0.5), 0.0, 1.0);
}
// A row offset moved to a whole device pixel, where DOM rows paint lines.
float snapY(float y) {
  return floor(vOrigin.y + y + 0.5) - vOrigin.y;
}
// Chromium's wavy line: per wavelength one cubic from the axis to the axis,
// both control points half way along, one depth below and one above.
float curly(vec2 p, float axis, float depth) {
  float len = 2.0 * wave.x;
  float u = mod(vOrigin.x + p.x, len) / len;
  float t = u;
  for (int i = 0; i < 4; i++) {
    float f = 1.5 * t * (1.0 - t) + t * t * t;
    t = clamp(t - (f - u) / (1.5 - 3.0 * t + 3.0 * t * t), 0.0, 1.0);
  }
  float y = 3.0 * depth * t * (1.0 - t) * (1.0 - 2.0 * t);
  float slope = 3.0 * depth * (1.0 - 6.0 * t + 6.0 * t * t) / (len * (1.5 - 3.0 * t + 3.0 * t * t));
  float d = abs(p.y - axis - y) / sqrt(1.0 + slope * slope);
  return clamp(styled.y * 0.5 - d + 0.5, 0.0, 1.0);
}
float underline(uint style, vec2 p) {
  float th = lines.y;
  if (style == 1u) {
    float top = min(snapY(lines.x), cellSize.y - th);
    return band(p.y, top, top + th);
  }
  if (style == 2u) {
    float top = min(snapY(lines.x), cellSize.y - th - styled.z);
    return max(band(p.y, top, top + th), band(p.y, top + styled.z, top + styled.z + th));
  }
  if (style == 3u) {
    // DOM waves may hang into the next row, which paints over this one here.
    // A wave too deep for the room under the text flattens to fit instead.
    // Its peaks lie 0.2887 of the control distance off the axis.
    float room = cellSize.y - lines.x;
    float depth = min(wave.y, max(room - styled.y, 1.0) / 0.5774);
    float reach = depth * 0.2887 + styled.y * 0.5;
    return curly(p, min(lines.x + wave.y * 0.5, cellSize.y - reach), depth);
  }
  // Dotted and dashed run on whole device pixels from the terminal's left edge.
  float mid = min(snapY(lines.x) + th * 0.5, cellSize.y - styled.y * 0.5);
  float x = floor(vOrigin.x + p.x);
  float on = style == 4u ? step(mod(x, 2.0 * styled.x), styled.x - 0.5)
    : step(mod(x, 5.0 * styled.x), 3.0 * styled.x - 0.5);
  return on * band(p.y, mid - styled.y * 0.5, mid + styled.y * 0.5);
}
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
  uint ulStyle = deco & ${DECO_UNDERLINE_STYLE}u;
  if (ulStyle != 0u) {
    vec4 ulColor = vUl.a > 0.0 ? vec4(vUl.rgb, 1.0) : vFg;
    c = mix(c, ulColor, underline(ulStyle, vLocal * cellSize));
  }
  if ((deco & ${DECO_STRIKE}u) != 0u) {
    float top = snapY(lines.z - lines.y * 0.5);
    c = mix(c, vFg, band(py, top, top + lines.y));
  }
  float cursorThick = max(2.0, floor(cellSize.x / 8.0));
  if ((deco & ${DECO_CURSOR_BAR}u) != 0u && vLocal.x * cellSize.x < cursorThick) c = cursorColor;
  if ((deco & ${DECO_CURSOR_UNDERLINE}u) != 0u && py >= cellSize.y - cursorThick) c = cursorColor;
  if ((deco & ${DECO_CURSOR_HOLLOW}u) != 0u) {
    vec2 px = vLocal * cellSize;
    float edge = min(min(px.x, cellSize.x * vSpan - px.x), min(px.y, cellSize.y - px.y));
    if (edge < max(1.0, floor(cellSize.x / 10.0))) c = cursorColor;
  }
  color = c;
}`;

export interface GpuMetrics {
  charWidth: number;
  rowHeight: number;
  fontFamily: string;
  fontSize: number;
  fontWeight?: string;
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

/**
 * Where DOM rows paint text decorations, in device pixels from the row top:
 * Chromium's auto thickness is a tenth of the font size, at least one CSS
 * pixel and floored to whole pixels; underlines start half of it (at least one
 * pixel) below the baseline, and line-through is centered a third of the
 * ascent above it.
 */
export function lineMetrics(
  fontSize: number,
  ascent: number,
  baseline: number,
  dpr: number,
): {
  underlineTop: number;
  thickness: number;
  strikeCenter: number;
  dotUnit: number;
  styledThickness: number;
  doubleOffset: number;
  waveStep: number;
  waveDepth: number;
} {
  const raw = Math.max(1, fontSize / 10);
  const thickness = Math.floor(raw);
  const unit = Math.round(raw);
  return {
    underlineTop: baseline + Math.max(1, Math.ceil(thickness / 2)) * dpr,
    thickness: Math.max(1, Math.round(thickness * dpr)),
    strikeCenter: baseline - (ascent * dpr) / 3,
    // Dotted and dashed lines keep the unrounded thickness; dots and dashes
    // are one and three whole units long.
    dotUnit: unit * dpr,
    styledThickness: raw * dpr,
    doubleOffset: (unit + 1) * dpr,
    // Chromium's wavy decoration sizing, in CSS pixels.
    waveStep: (0.5 + Math.round(2 * raw + 0.5)) * dpr,
    waveDepth: (0.5 + Math.round(3 * raw + 0.5)) * dpr,
  };
}

function underlineStyle(cell: CellData): number {
  const style =
    cell.underlineStyle ?? (cell.flags & FLAG_UNDERLINE ? "single" : "none");
  return UNDERLINE_STYLES[style] ?? 0;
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

/** Glyph atlas for one font at one device pixel ratio, shared by terminals. */
class GlyphAtlas {
  readonly texture: WebGLTexture;
  readonly cellW: number;
  readonly cellH: number;
  readonly slotW: number;
  readonly slotH: number;
  /** Rounded CSS ascent of the regular font. */
  readonly ascent: number;
  /** Baseline in device pixels from the row top, where DOM rows place it. */
  readonly baseline: number;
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
    private font: { family: string; size: number; weight?: string },
    readonly dpr: number,
    charWidth: number,
    rowHeight: number,
  ) {
    this.cellW = charWidth * dpr;
    this.cellH = rowHeight * dpr;
    this.slotW = Math.ceil(this.cellW);
    this.slotH = Math.ceil(this.cellH);
    // Wide glyphs take two adjacent slots, so rows hold an even number.
    this.slotsPerRow = Math.floor(ATLAS_SIZE / this.slotW) & ~1;
    this.canvas = new OffscreenCanvas(ATLAS_SIZE, ATLAS_SIZE);
    this.ctx = this.canvas.getContext("2d")!;
    // CSS line boxes use font metrics rounded to whole CSS pixels and floor
    // the half-leading, so the baseline sits on a whole CSS pixel.
    this.ctx.font = `${this.weight(false)}${font.size}px ${font.family}`;
    const fm = this.ctx.measureText("M");
    this.ascent = Math.round(fm.fontBoundingBoxAscent);
    const descent = Math.round(fm.fontBoundingBoxDescent);
    this.baseline =
      (Math.floor((rowHeight - this.ascent - descent) / 2) + this.ascent) * dpr;
    this.texture = gl.createTexture()!;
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

  private weight(bold: boolean): string {
    if (bold) return "bold ";
    const w = this.font.weight;
    return w && w !== "400" && w !== "normal" ? `${w} ` : "";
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
    ctx.rect(x, y, Math.ceil(this.cellW * span), this.slotH);
    ctx.clip();
    ctx.font = `${italic ? "italic " : ""}${this.weight(bold)}${this.font.size * this.dpr}px ${this.font.family}`;
    ctx.textBaseline = "alphabetic";
    ctx.fillStyle = "#fff";
    ctx.fillText(text, x, y + this.baseline);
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

/**
 * One WebGL2 context for every terminal on the page. Browsers keep only about
 * sixteen live contexts, so per-terminal contexts fail on large pane grids.
 */
class GpuContext {
  private static shared: GpuContext | null | undefined;
  readonly gl: WebGL2RenderingContext;
  readonly canvas: OffscreenCanvas;
  readonly program: WebGLProgram;
  readonly quad: WebGLBuffer;
  readonly uniforms: Record<string, WebGLUniformLocation | null> = {};
  private atlases = new Map<string, GlyphAtlas>();
  private batch: {
    target: CanvasRenderingContext2D;
    x: number;
    y: number;
    w: number;
    h: number;
  }[] = [];
  private shelfX = 0;
  private shelfY = 0;
  private shelfH = 0;
  private probe: HTMLDivElement | null = null;
  private probeObserver: ResizeObserver | null = null;
  private flushScheduled = false;
  lost = false;

  static get(): GpuContext | null {
    if (GpuContext.shared === undefined) {
      try {
        GpuContext.shared = GpuContext.create();
      } catch {
        GpuContext.shared = null;
      }
    }
    if (GpuContext.shared?.lost) GpuContext.shared = null;
    return GpuContext.shared;
  }

  private static create(): GpuContext | null {
    if (typeof OffscreenCanvas === "undefined") return null;
    const canvas = new OffscreenCanvas(TILE_SIZE, TILE_SIZE);
    if (typeof canvas.transferToImageBitmap !== "function") return null;
    const gl = canvas.getContext("webgl2", {
      alpha: false,
      antialias: false,
      depth: false,
      premultipliedAlpha: false,
      preserveDrawingBuffer: false,
    });
    return gl ? new GpuContext(canvas, gl) : null;
  }

  private constructor(canvas: OffscreenCanvas, gl: WebGL2RenderingContext) {
    this.canvas = canvas;
    this.gl = gl;
    canvas.addEventListener("webglcontextlost", (e) => {
      e.preventDefault();
      this.lost = true;
    });
    this.program = link(gl, VERTEX, FRAGMENT);
    for (const name of [
      "cellSize",
      "viewSize",
      "slotSize",
      "atlasSize",
      "atlas",
      "lines",
      "styled",
      "wave",
      "cursorColor",
    ])
      this.uniforms[name] = gl.getUniformLocation(this.program, name);
    this.quad = gl.createBuffer()!;
    gl.bindBuffer(gl.ARRAY_BUFFER, this.quad);
    gl.bufferData(
      gl.ARRAY_BUFFER,
      new Float32Array([0, 0, 1, 0, 0, 1, 1, 1]),
      gl.STATIC_DRAW,
    );
  }

  get contextLost(): boolean {
    return this.lost || this.gl.isContextLost();
  }

  /**
   * Reserves a tile for one terminal's frame. Frames drawn in the same browser
   * frame share one snapshot of the tile canvas, copied out in `flush`.
   */
  tile(w: number, h: number): { x: number; y: number } | null {
    if (w > TILE_SIZE || h > TILE_SIZE) return null;
    if (this.shelfX + w > TILE_SIZE) {
      this.shelfX = 0;
      this.shelfY += this.shelfH;
      this.shelfH = 0;
    }
    if (this.shelfY + h > TILE_SIZE) {
      this.flush();
      return this.tile(w, h);
    }
    const at = { x: this.shelfX, y: this.shelfY };
    this.shelfX += w;
    this.shelfH = Math.max(this.shelfH, h);
    return at;
  }

  present(
    target: CanvasRenderingContext2D,
    x: number,
    y: number,
    w: number,
    h: number,
  ): void {
    this.batch.push({ target, x, y, w, h });
    this.scheduleFlush();
  }

  /** Copies every queued tile to its terminal canvas. */
  flush(): void {
    this.flushScheduled = false;
    for (const t of this.batch)
      t.target.drawImage(this.canvas, t.x, t.y, t.w, t.h, 0, 0, t.w, t.h);
    this.batch.length = 0;
    this.shelfX = 0;
    this.shelfY = 0;
    this.shelfH = 0;
  }

  // Resize observers run after this frame's animation callbacks and before
  // paint, so every terminal that rendered this frame lands in one flush.
  private scheduleFlush(): void {
    if (this.flushScheduled) return;
    this.flushScheduled = true;
    if (!this.probe) {
      this.probe = document.createElement("div");
      this.probe.style.cssText =
        "position:fixed;left:0;top:0;height:0;width:0;visibility:hidden;pointer-events:none";
      this.probe.setAttribute("aria-hidden", "true");
      this.probeObserver = new ResizeObserver(() => {
        if (this.flushScheduled) this.flush();
      });
    }
    if (!this.probe.isConnected) {
      document.body.appendChild(this.probe);
      this.probeObserver!.observe(this.probe);
    }
    this.probe.style.width = this.probe.style.width === "1px" ? "2px" : "1px";
  }

  atlas(metrics: GpuMetrics, dpr: number): GlyphAtlas {
    const key = `${metrics.fontFamily}|${metrics.fontSize}|${metrics.fontWeight ?? ""}|${metrics.charWidth}|${metrics.rowHeight}|${dpr}`;
    let atlas = this.atlases.get(key);
    if (!atlas) {
      atlas = new GlyphAtlas(
        this.gl,
        {
          family: metrics.fontFamily,
          size: metrics.fontSize,
          weight: metrics.fontWeight,
        },
        dpr,
        metrics.charWidth,
        metrics.rowHeight,
      );
      this.atlases.set(key, atlas);
    }
    return atlas;
  }
}

function link(
  gl: WebGL2RenderingContext,
  vs: string,
  fs: string,
): WebGLProgram {
  const compile = (type: number, src: string) => {
    const s = gl.createShader(type)!;
    gl.shaderSource(s, src);
    gl.compileShader(s);
    if (!gl.getShaderParameter(s, gl.COMPILE_STATUS))
      throw new Error(gl.getShaderInfoLog(s) ?? "shader");
    return s;
  };
  const p = gl.createProgram()!;
  gl.attachShader(p, compile(gl.VERTEX_SHADER, vs));
  gl.attachShader(p, compile(gl.FRAGMENT_SHADER, fs));
  gl.linkProgram(p);
  if (!gl.getProgramParameter(p, gl.LINK_STATUS))
    throw new Error(gl.getProgramInfoLog(p) ?? "link");
  return p;
}

/**
 * One terminal's cells on the shared context. Each frame is one instanced
 * draw, handed to this terminal's canvas as an ImageBitmap without a copy.
 */
export class GpuGrid {
  readonly canvas: HTMLCanvasElement;
  private output: CanvasRenderingContext2D;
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

  static create(): GpuGrid | null {
    const ctx = GpuContext.get();
    if (!ctx) return null;
    const canvas = document.createElement("canvas");
    const output = canvas.getContext("2d", { alpha: false });
    if (!output) return null;
    try {
      return new GpuGrid(ctx, canvas, output);
    } catch {
      return null;
    }
  }

  private constructor(
    ctx: GpuContext,
    canvas: HTMLCanvasElement,
    output: CanvasRenderingContext2D,
  ) {
    this.ctx = ctx;
    this.canvas = canvas;
    this.output = output;
    canvas.className = "term-gpu-canvas";
    canvas.setAttribute("aria-hidden", "true");
    const gl = ctx.gl;
    this.vao = gl.createVertexArray()!;
    gl.bindVertexArray(this.vao);
    gl.bindBuffer(gl.ARRAY_BUFFER, ctx.quad);
    gl.enableVertexAttribArray(0);
    gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);
    this.instances = gl.createBuffer()!;
    gl.bindBuffer(gl.ARRAY_BUFFER, this.instances);
    for (let i = 0; i < STRIDE; i++) {
      gl.enableVertexAttribArray(1 + i);
      gl.vertexAttribIPointer(1 + i, 1, gl.UNSIGNED_INT, STRIDE * 4, i * 4);
      gl.vertexAttribDivisor(1 + i, 1);
    }
    gl.bindVertexArray(null);
  }

  get contextLost(): boolean {
    return this.ctx.contextLost;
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
      const width = Math.ceil(cols * metrics.charWidth * dpr);
      const height = Math.ceil(rows * metrics.rowHeight * dpr);
      this.canvas.style.width = `${width / dpr}px`;
      this.canvas.style.height = `${height / dpr}px`;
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
      const continuesWide =
        cell.width === 0 &&
        col > 0 &&
        (core.getCell(row, col - 1).width ?? 1) === 2;
      if (continuesWide) {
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
      const clippedWide = cell.width === 2 && col + 1 >= this.cols;
      const wide = cell.width === 2 && !clippedWide;
      const text =
        hidden || clippedWide || cell.width === 0
          ? ""
          : ((cell as CellData & { chars?: string }).chars ??
            (cell.char > 32 ? String.fromCodePoint(cell.char) : ""));
      const mask = text && text.length <= 2 ? blockMask(cell.char) : 0;
      let deco = 0;
      let ul = 0;
      if (!hidden) {
        deco |= underlineStyle(cell);
        if (flags & FLAG_STRIKETHROUGH) deco |= DECO_STRIKE;
        if (deco && cell.underlineRgb !== undefined) {
          const rgb =
            flags & FLAG_DIM
              ? blend(cell.underlineRgb, bg, 0.5)
              : cell.underlineRgb;
          ul = ((rgb << 8) | 0xff) >>> 0;
        }
      }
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
      data[o + 6] = ul;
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

  /** Whether a grid of this size fits the shared render target. */
  static fits(
    cols: number,
    rows: number,
    charWidth: number,
    rowHeight: number,
  ): boolean {
    const dpr = window.devicePixelRatio || 1;
    return (
      Math.ceil(cols * charWidth * dpr) <= TILE_SIZE &&
      Math.ceil(rows * rowHeight * dpr) <= TILE_SIZE
    );
  }

  setCursor(cursor: GpuCursor | null): void {
    this.cursor = cursor;
  }

  draw(): void {
    const ctx = this.ctx;
    if (ctx.contextLost || !this.metrics || !this.atlas) return;
    const gl = ctx.gl;
    const m = this.metrics;
    const width = Math.ceil(this.cols * m.charWidth * this.dpr);
    const height = Math.ceil(this.rows * m.rowHeight * this.dpr);
    const tile = ctx.tile(width, height);
    if (!tile) return;
    // GL's origin is bottom-left; tiles are addressed from the top for drawImage.
    const tileY = TILE_SIZE - tile.y - height;
    gl.viewport(tile.x, tileY, width, height);
    const bg = this.palette!.bg;
    gl.enable(gl.SCISSOR_TEST);
    gl.scissor(tile.x, tileY, width, height);
    gl.clearColor(
      ((bg >> 16) & 255) / 255,
      ((bg >> 8) & 255) / 255,
      (bg & 255) / 255,
      1,
    );
    gl.clear(gl.COLOR_BUFFER_BIT);
    gl.disable(gl.SCISSOR_TEST);
    gl.useProgram(ctx.program);
    this.atlas.bind(0);
    gl.uniform1i(ctx.uniforms.atlas, 0);
    gl.uniform2f(
      ctx.uniforms.cellSize,
      m.charWidth * this.dpr,
      m.rowHeight * this.dpr,
    );
    gl.uniform2f(ctx.uniforms.viewSize, width, height);
    const line = lineMetrics(
      m.fontSize,
      this.atlas.ascent,
      this.atlas.baseline,
      this.dpr,
    );
    gl.uniform3f(
      ctx.uniforms.lines,
      line.underlineTop,
      line.thickness,
      line.strikeCenter,
    );
    gl.uniform4f(
      ctx.uniforms.styled,
      line.dotUnit,
      line.styledThickness,
      line.doubleOffset,
      0,
    );
    gl.uniform2f(ctx.uniforms.wave, line.waveStep, line.waveDepth);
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
    let o =
      c?.visible && c.row < this.rows && c.col < this.cols
        ? (c.row * this.cols + c.col) * STRIDE
        : -1;
    if (
      o >= STRIDE &&
      this.data[o + 5] === 0 &&
      c!.col > 0 &&
      this.data[o - STRIDE + 5] === 2
    ) {
      o -= STRIDE;
    }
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
    if (this.canvas.width !== width || this.canvas.height !== height) {
      this.canvas.width = width;
      this.canvas.height = height;
    }
    ctx.present(this.output, tile.x, tile.y, width, height);
  }

  destroy(): void {
    const gl = this.ctx.gl;
    gl.deleteBuffer(this.instances);
    gl.deleteVertexArray(this.vao);
    this.canvas.remove();
  }
}

function blend(a: number, b: number, t: number): number {
  const ch = (s: number) =>
    Math.round(((a >> s) & 255) * (1 - t) + ((b >> s) & 255) * t) << s;
  return ch(16) | ch(8) | ch(0);
}
