import { expect, it } from "vitest";
import { WasmBridge } from "../wasm-bridge.js";
import type { CellData } from "../terminal-core.js";
type R = () => number;
type F = (x: any) => any;
function rnd(s: number): R {
  return () => {
    s = (s + 0x6d2b79f5) | 0;
    let t = Math.imul(s ^ (s >>> 15), s | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const int = (r: R, a: number, b: number) => a + Math.floor(r() * (b - a + 1));
const pick = <V>(r: R, a: readonly V[]): V => a[Math.floor(r() * a.length)];
function forAll(s: number, n: number, g: F, ok: F, sh: F = () => []): void {
  const r = rnd(s);
  while (n--) {
    let x = g(r),
      why: any;
    const bad = (v: any) => ((why = ok(v)), why !== true);
    if (!bad(x)) continue;
    let y: any;
    while ((y = sh(x).find(bad)) !== undefined) x = y;
    bad(x);
    throw new Error(`counterexample ${JSON.stringify(x)}: ${why}`);
  }
}
const ENC = new TextEncoder();
const same = (a: any, b: any) => JSON.stringify(a) === JSON.stringify(b);
const cellKey = (c: CellData) =>
  `${c.char}|${c.chars}|${c.fg}|${c.bg}|${c.fgRgb}|${c.bgRgb}|${c.flags}|${c.width}`;
const drain = (b: WasmBridge) => {
  const out: string[] = [];
  for (let r: string | null; (r = b.getResponse()) !== null;) out.push(r);
  return out;
};
const lc = (b: WasmBridge) =>
  Array.from({ length: b.getRows() }, (_, r) =>
    Array.from({ length: b.getCols() }, (_, c) => cellKey(b.getCell(r, c))),
  );
const hc = (b: WasmBridge) =>
  Array.from({ length: b.getScrollbackCount() }, (_, o) =>
    Array.from({ length: b.getScrollbackLineLen(o) }, (_, c) =>
      cellKey(b.getScrollbackCell(o, c)),
    ),
  );
let W: WasmBridge, C: WasmBridge, a: WasmBridge, b: WasmBridge;
const q = "\x1b[5n\x1b[6n\x1b[c\x1b[?25$p\x1b]10;?\x07\x1b]11;?\x1b\\";
const QR =
  /^\x1b\[0n\|\x1b\[1;1R\|\x1b\[\?1;2c\|\x1b\[\?25;[12]\$y\|\x1b\]10;.*\|\x1b\]11;/;
const atoms =
  "hello |A|é|e\u0301|界|😀|\u{1F468}\u200D\u{1F469}\u200D\u{1F467}|⚡︎|\r\n|\r|\x1b[31m|\x1b[38;5;208m|\x1b[38;2;255;100;0m|\x1b[48;2;10;20;30m|\x1b[0m|\x1b[H|\x1b[2;3H|\x1b[?25l|\x1b[?25h|\x1b[5n|\x1b[6n|\x1b[c|\x1b[?25$p|\x1b]10;?\x07|\x1b]11;?\x1b\\|\x1b]0;Title\x07|\x1b]8;;https://e.test/x\x1b\\link\x1b]8;;\x1b\\".split(
    "|",
  );
const snap = (b: WasmBridge) => [lc(b), b.getCursor(), b.getTitle()];
const g1 = (r: R) => {
  const s =
    q + Array.from({ length: int(r, 6, 18) }, () => pick(r, atoms)).join("");
  const n = ENC.encode(s).length;
  const c = Array.from({ length: int(r, 0, 6) }, () => int(r, 1, n - 1)).sort(
    (a, b) => a - b,
  );
  return [s, c] as const;
};
const o1 = ([s, cs]: any) => {
  (W.init(24, 8), C.init(24, 8));
  const bs = ENC.encode(s);
  W.writeRaw(bs);
  const ex = drain(W),
    st = snap(W),
    rs: string[] = [];
  const cl = () => rs.push(...drain(C));
  let i = 0;
  for (const cut of [...cs, bs.length])
    (C.writeRaw(bs.subarray(i, cut), cl), (i = cut));
  cl();
  if (!same(rs, ex)) return `resp ${JSON.stringify([s, cs])}`;
  if (!QR.test(rs.slice(0, 6).join("|"))) return "order";
  return same(snap(C), st) || `state ${JSON.stringify([s, cs])}`;
};
const s1 = (v: any) => (v[1].length ? [[v[0], v[1].slice(0, -1)]] : []);
const text = "A| |界|e\u0301|\r\n|\x1b[31m|\x1b[38;5;208m".split("|");
const probe = (x: WasmBridge) => {
  for (let r = 0; r < x.getRows(); r++) x.isDirtyRow(r);
  for (let r = 0; r < x.getRows(); r++)
    for (let c = 0; c < x.getCols(); c++) x.getCell(r, c);
  for (let o = 0; o < x.getScrollbackCount(); o++)
    for (let c = 0; c < x.getScrollbackLineLen(o); c++)
      x.getScrollbackCell(o, c);
};
const full = (x: WasmBridge) => [lc(x), hc(x), x.getCursor()];
const seq = (r: R, lo: number, hi: number, p: any[]) =>
  Array.from({ length: int(r, lo, hi) }, () => pick(r, p)).join("");
const g7 = (r: R) => {
  const ops: any[] = [[int(r, 400, 512), int(r, 100, 200)]];
  for (let i = 0, n = int(r, 5, 9); i < n; i++) {
    if (r() < 0.35) ops.push([int(r, 8, 120), int(r, 3, 40)]);
    else ops.push(seq(r, 8, 40, text));
  }
  ops.push([int(r, 8, 24), int(r, 3, 8)]);
  return ops;
};
const apply = (x: WasmBridge, o: any) =>
  typeof o === "string" ? x.writeRaw(ENC.encode(o)) : x.resize(o[0], o[1]);
const o7 = (ops: any[]) => {
  (a.init(16, 6), b.init(16, 6));
  for (const o of ops) {
    for (const x of [a, b]) apply(x, o);
    probe(a);
  }
  return same(full(b), full(a)) || `twin ${JSON.stringify(ops)}`;
};
const s7 = (ops: any[]) =>
  ops.length > 2 ? [ops.slice(1), ops.slice(0, -1)] : [];
it("preserves chunk invariance and FIFO", async () => {
  [W, C] = await Promise.all([WasmBridge.load(), WasmBridge.load()]);
  forAll(0x105, 25, g1, o1, s1);
});
it("keeps a twin bridge identical through growth", async () => {
  [a, b] = await Promise.all([WasmBridge.load(), WasmBridge.load()]);
  const before = (a as any).memory.buffer.byteLength;
  forAll(0x92, 3, g7, o7, s7);
  expect((a as any).memory.buffer.byteLength).toBeGreaterThan(before);
});
