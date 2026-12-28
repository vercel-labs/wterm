import { it, vi } from "vitest";
import { WasmBridge, type CellData, type TerminalCore } from "@wterm/core";
import * as T from "../theme-query.js";
import { WTerm } from "../wterm.js";
import { Renderer } from "../renderer.js";
import { scanSearch } from "../search.js";
import { scanText } from "../text-capture.js";
import { InputHandler } from "../input.js";
import { encodeKittyKey } from "../kitty-keys.js";
type R = () => number;
type C = CellData;
type P = Partial<C>;
type F = (x: any) => any;
type Q = { id: number; cells: C[]; w?: boolean; c?: boolean };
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
const seq = (r: R, a: number, b: number, p: any[]) =>
  Array.from({ length: int(r, a, b) }, () => pick(r, p)).join("");
const BASE: P = { fg: 256, bg: 256, flags: 0, width: 1 };
const STYLES: P[] = [
  { fg: 196, bg: 21, flags: 1 },
  { fg: 2, bg: 4, flags: 40, underlineStyle: "curly" },
  { fg: 256, bg: 256, flags: 192, fgRgb: 0x112233, bgRgb: 0x445566 },
];
const POOL = Array.from(`aAbBcC <>&"' 界字─│┌╋╭┗▀▄█░▒▓`);
const META = "<img src=x>";
const LIBS = "https://e|http://o|javascript:a|data:x".split("|");
const PASTE = "a|\x1b|\x1b[201~|\x1b[31m|\x07|\x00|é|界|\r\n".split("|");
const KEYS = "a|A|1|!|é|界".split("|");
const ATOMS =
  "\x1b]10;?\x07|\x1b]11;?\x1b\\|\x1b]12;?\x07|\x1b]110;?\x07|\x1b]111;?\x1b\\|\x1b]112;?\x07|\x1b[?996n|\x1b]10;?;?\x07|\x1b]11;?;?\x1b\\|\x1b]11;#112233\x07|\x1b]0;t\x07|\x1b[31m|ok |世界|\r\n".split(
    "|",
  );
const ACT = ["press", "repeat", "release"] as const;
const LOCK: any = { CapsLock: 1, NumLock: 2 };
const KU = /^\x1b\[(\d+)(?::\d+)?(?:;(\d*)(?::(\d))?)?(?:;[\d:]*)?u$/;
const INPUT = new InputEvent("input", { bubbles: true });
const mk = (ch: string, x: P = {}): C =>
  Object.assign({ ...BASE }, { char: ch.charCodeAt(0) }, x);
const rich = (r: R, ch: string, w = 1): C => ({
  ...mk(ch, pick(r, STYLES)),
  width: w,
  linkUri: r() < 0.3 ? pick(r, LIBS) : undefined,
});
const rowOf = (r: R, cols: number): C[] => {
  const cs: C[] = [];
  while (cs.length < cols) {
    const w = r() < 0.17 && cs.length + 1 < cols;
    cs.push(rich(r, w ? "界字"[int(r, 0, 1)] : pick(r, POOL), w ? 2 : 1));
    if (w) cs.push(mk("\0", { width: 0, spacerHead: true }));
  }
  return cs;
};
const keyEv = (key: string, m = 0, x: any = {}) => {
  const o: any = { key, code: "KeyA" };
  for (let i = 0; i < 4; i++)
    o[["shiftKey", "altKey", "ctrlKey", "metaKey"][i]] = !!(m & (1 << i));
  return new KeyboardEvent("keydown", Object.assign(o, x));
};
const makeCore = (live: Q[], hist: Q[]) => {
  const dirty = new Set<number>();
  const meta = (q: Q) => ({ wrapsToNext: !!q.w, continuesPrevious: !!q.c });
  const core = {
    init: () => {},
    writeString: () => {},
    writeRaw: () => {},
    getTitle: () => null,
    getResponse: () => null,
    getCols: () => live[0].cells.length,
    getRows: () => live.length,
    getCell: (r: number, c: number) => live[r].cells[c],
    getScrollbackCount: () => hist.length,
    getScrollbackLineLen: (o: number) => hist[o].cells.length,
    getScrollbackCell: (o: number, c: number) => hist[o].cells[c],
    getRowMetadata: (r: number) => meta(live[r]),
    getScrollbackRowMetadata: (o: number) => meta(hist[o]),
    getRowId: (r: number) => live[r].id,
    isDirtyRow: (r: number) => dirty.has(live[r].id),
    clearDirty: () => dirty.clear(),
    getCursor: () => ({ row: 0, col: 0, visible: true }),
  } as unknown as TerminalCore;
  return { core, dirty };
};
const fold = (s: string, cs: boolean) =>
  cs ? s : Array.from(s, (c) => c.toLowerCase()).join("");
const cellText = (c: C) => c.chars ?? String.fromCodePoint(c.char || 32);
const naiveSearch = (rows: Q[], q: string, cs: boolean) => {
  const n = fold(q, cs),
    out: any[] = [];
  let seg: any[] = [];
  const flush = () => {
    const s = seg.map((e) => e.ch).join("");
    for (let i = s.indexOf(n); i >= 0; i = s.indexOf(n, i + 1))
      out.push({ start: seg[i].p, end: seg[i + n.length - 1].p });
    seg = [];
  };
  rows.forEach((row, i) => {
    if (i && !(rows[i - 1].w && row.c)) flush();
    row.cells.forEach((cell, col) => {
      if (!cell.width || cell.spacerHead) return;
      const end = Math.min(row.cells.length, col + cell.width);
      const p = { row: i, col, endCol: end };
      for (const ch of fold(cellText(cell), cs)) seg.push({ ch, p });
    });
  });
  flush();
  return out;
};
const rowText = (r: Q) =>
  r.cells
    .filter((c) => c.width && !c.spacerHead)
    .map(cellText)
    .join("")
    .replace(r.w ? /$/ : / +$/, "");
const naiveText = (a: Q[]) =>
  a
    .map((r, i) => (i && !(a[i - 1].w && r.c) ? "\n" : "") + rowText(r))
    .join("");
const textOf = (c: TerminalCore) => {
  const it = scanText(c);
  for (let n = it.next(); ; n = it.next()) if (n.done) return n.value;
};
const bridge = await WasmBridge.load();
bridge.init(80, 24);
const sn = (ps: any[]) => {
  const s = new T.ThemeQueryScanner();
  return ps.reduce((b, p) => b | s.scan(p), 0);
};
const ct = (d: any, cs: number[]) =>
  [...cs, d.length].map((n, i, a) => d.slice(i ? a[i - 1] : 0, n));
const g2 = (r: R) => {
  const s = seq(r, 2, 8, ATOMS),
    bs = ENC.encode(s);
  const k = (n: number) =>
    Array.from({ length: int(r, 0, 5) }, () => int(r, 1, n - 1)).sort(
      (a, b) => a - b,
    );
  return [s, bs, k(s.length), k(bs.length)] as const;
};
const o2 = ([s, bs, a, b]: any) => {
  const w = sn([s]);
  const ok =
    sn(ct(s, a)) === w &&
    sn(ct(bs, b)) === w &&
    sn([...s]) === w &&
    sn([...bs].map((z) => Uint8Array.of(z))) === w;
  (bridge.init(20, 4), bridge.writeRaw(bs));
  let rep = false;
  while (bridge.getResponse() !== null) rep = true;
  return (
    (ok && ((w & 15) !== 0) === rep) || `theme ${JSON.stringify([s, a, b])}`
  );
};
const ru = globalThis.requestAnimationFrame;
const S = { s: false, g: 0, p: 0 };
const sc = makeCore([{ id: 1, cells: [mk(" ")] }], []).core as any;
sc.synchronizedOutput = () => S.s;
sc.synchronizedOutputGeneration = () => S.g;
sc.clearDirty = () => S.p++;
const g6 = (r: R) => seq(r, 5, 11, Array.from("begwhf"));
const o6 = (ops: string) => {
  (vi.clearAllTimers(), (S.s = false), (S.g = 0), (S.p = 0));
  const el = document.body.appendChild(document.createElement("div"));
  const w = new WTerm(el, { core: sc, cols: 1, rows: 1, autoResize: false });
  (void w.init(), (S.p = 0));
  const Q = { a: 0, b: 0, c: 0, d: 0, e: 0, f: "" };
  for (const op of ops) {
    if (op === "h" || op === "f") {
      const ms = op === "h" ? 500 : 1000;
      ((Q.d += ms), vi.advanceTimersByTime(ms));
      if (Q.a === 1 && Q.c <= Q.d) ((Q.a = 2), Q.e++);
    } else {
      if (op === "e") S.s = false;
      else if (!S.s || op === "g") ((S.s = true), S.g++);
      if (!S.s) ((Q.a = 0), Q.e++);
      else if (!Q.a || (Q.a === 2 && S.g !== Q.b))
        ((Q.a = 1), (Q.b = S.g), (Q.c = Q.d + 1e3));
      else if (S.g !== Q.b) ((Q.b = S.g), (Q.c = Q.d + 1e3));
      else if (Q.a === 2) Q.e++;
      w.write("x");
    }
    if (S.p !== Q.e) Q.f = `${ops} ${Q.d} ${Q.a} ${S.p}/${Q.e}`;
  }
  (w.destroy(), el.remove(), vi.clearAllTimers());
  return Q.f || true;
};
const g8 = (r: R) => {
  let id = 0;
  const [cols, rows, hist] = [int(r, 4, 9), int(r, 2, 4), int(r, 1, 5)];
  const mkRow = (): Q => ({ id: id++, cells: rowOf(r, cols) });
  const lv = Array.from({ length: rows }, mkRow);
  const hs = Array.from({ length: hist }, mkRow);
  (hs[0].cells[0] = rich(r, META)).chars = META;
  const ops: any[] = Array.from({ length: int(r, 3, 6) }, () =>
    r() < 0.3
      ? [1, mkRow()]
      : [0, int(r, 0, rows - 1), int(r, 0, cols - 1), rich(r, pick(r, POOL))],
  );
  return { lv, hs, ops };
};
const snap8 = (e: HTMLElement) =>
  `${e.innerHTML}${e.textContent}${e.querySelectorAll(".term-row").length}`;
const o8 = (v: any) => {
  const el = document.body.appendChild(document.createElement("div"));
  const lv = v.lv.map((x: Q) => ({ ...x, cells: x.cells.slice() }));
  const hs = v.hs.map((x: Q) => ({ ...x, cells: x.cells.slice() }));
  const { core, dirty } = makeCore(lv, hs);
  const inc = new Renderer(el);
  inc.render(core);
  for (const o of v.ops) {
    inc.beforeMutation(core);
    if (o[0]) (hs.unshift(lv.shift()!), lv.push(o[1]), dirty.add(o[1].id));
    else ((lv[o[1]].cells[o[2]] = o[3]), dirty.add(lv[o[1]].id));
    inc.render(core);
  }
  const be = snap8(el);
  const lk = [...el.querySelectorAll("a.term-link")].every((x) =>
    /^https?:/.test((x as HTMLAnchorElement).href),
  );
  (inc.destroy(), el.replaceChildren(), new Renderer(el).render(core));
  const ok =
    be === snap8(el) &&
    lk &&
    !!el.textContent?.includes(META) &&
    !el.querySelector("img");
  el.remove();
  return ok || "renderer mismatch";
};
const s8 = (v: any) =>
  v.ops.length ? [{ ...v, ops: v.ops.slice(0, -1) }] : [];
const CH = Array.from("aAbBcC界");
const g9 = (r: R) => {
  const [cols, hist] = [int(r, 3, 9), int(r, 0, 5)];
  const all: Q[] = Array.from({ length: hist + int(r, 1, 3) }, (_, id) => ({
    id,
    cells: rowOf(r, cols),
    w: r() < 0.4,
    c: r() < 0.5,
  }));
  return { all, hist, q: seq(r, 1, 4, CH), cs: r() < 0.5 };
};
const o9 = (v: any) => {
  const { all, hist, q, cs } = v;
  const { core } = makeCore(all.slice(hist), all.slice(0, hist).reverse());
  const got = [...scanSearch(core, q, cs)].filter(Boolean);
  if (!same(got, naiveSearch(all, q, cs))) return `search ${q}`;
  const t = textOf(core),
    e = naiveText(all);
  return t === e || `text ${JSON.stringify([t, e])}`;
};
const el = document.body.appendChild(document.createElement("div"));
const rw = el.appendChild(document.createElement("div"));
rw.className = "term-row";
const got: string[] = [];
const pg = (d: string) => got.push(d);
const sz = () => ({ charWidth: 8, rowHeight: 16 });
const ih = new InputHandler(el, pg, () => bridge, sz);
const ta = el.querySelector("textarea")!;
rw.getBoundingClientRect = () =>
  ({ left: 10, top: 20, width: 96, height: 32 }) as DOMRect;
const gP = (r: R) => seq(r, 0, 8, PASTE);
const oP = (p: string) => {
  ((got.length = 0), ih.sendPaste(p));
  return (
    /^\x1b\[200~([^\x1b]*)\x1b\[201~$/.exec(got.join(""))?.[1] ===
      p.replace(/\x1b/g, "") || JSON.stringify(p)
  );
};
const gK = (r: R) => [pick(r, KEYS), int(r, 0, 31), int(r, 0, 255)];
const oK = ([key, f, x]: any) => {
  const [act, mods, locks] = [x % 3, (x >> 2) & 15, x >> 6];
  const ev = keyEv(key, mods);
  (ev as any).getModifierState = (m: string) => !!(locks & (LOCK[m] ?? 0));
  const out = encodeKittyKey(ev, f, ACT[act]);
  const mod = 1 + mods + (locks & 1) * 64 + (locks & 2) * 64;
  const type = f & 2 && act ? act + 1 : 0;
  const cp = key.toLowerCase().codePointAt(0);
  if (f === 0 && out !== null) return "flags0";
  if (f & 8 && !(act === 2 && !(f & 2)) && out === null) return "no csi-u";
  if (out?.includes("\x1b")) {
    const m = out.match(KU);
    if (!m || +m[1] !== cp || +(m[2] || 1) !== mod || +(m[3] || 0) !== type)
      return `csi ${out}`;
  }
  ((got.length = 0), (ta.value = ""));
  const ag = keyEv(key, 6, { bubbles: true, cancelable: true });
  (ag as any).getModifierState = (m: string) => m === "AltGraph";
  (ta.dispatchEvent(ag), (ta.value = key), ta.dispatchEvent(INPUT));
  if (ag.defaultPrevented || !same(got, [key])) return `alt ${key} ${f}`;
  return true;
};
const view = el.ownerDocument.defaultView!;
const rep = (target: EventTarget, e: MouseEvent) => {
  ((got.length = 0), target.dispatchEvent(e));
  const m = got[0]?.match(/^\x1b\[<(\d+);(\d+);(\d+)([Mm])$/);
  return m ? `${m[2]},${m[3]},${m[4]}` : "";
};
const cl = (p: number, l: number, s: number, n: number) =>
  Math.max(1, Math.min(n, Math.floor((p - l) / s) + 1));
const mev = (type: string, x: number, y: number, b: number) =>
  new MouseEvent(type, { clientX: x, clientY: y, buttons: b, button: 0 });
const gM = (r: R) => {
  const [cs, rs] = [int(r, 1, 12), int(r, 1, 6)];
  const c = (l: number, s: number) =>
    pick(r, [l - 45.5, l - 0.25, l + r() * s, l + s + 80.75]);
  return [cs, rs, c(10, cs * 8), c(20, rs * 16)];
};
const oM = ([cs, rs, mx, my]: any) => {
  bridge.resize(cs, rs);
  const d = mev("mousedown", 14, 28, 1),
    m = mev("mousemove", mx, my, 1);
  const want = (e: MouseEvent, f: string) =>
    `${cl(e.clientX, 10, 8, cs)},${cl(e.clientY, 20, 16, rs)},${f}`;
  const ok = rep(el, d) === want(d, "M") && rep(view, m) === want(m, "M");
  return ok || `mouse ${JSON.stringify([cs, rs, mx, my])}`;
};
it("theme query chunks", () => forAll(0x253, 25, g2, o2));
it("mode 2026 matches hold state machine", () => {
  vi.useFakeTimers();
  globalThis.requestAnimationFrame = ((cb: any) => (cb(0), 1)) as any;
  forAll(0x106, 40, g6, o6);
  ((globalThis.requestAnimationFrame = ru), vi.useRealTimers());
});
it("renderer incremental", () => forAll(0x94, 12, g8, o8, s8));
it("search and text oracles", () => forAll(0x183, 30, g9, o9));
it("paste, Kitty, AltGr and mouse inputs keep safety invariants", () => {
  bridge.writeRaw(ENC.encode("\x1b[?2004h\x1b[?1002h\x1b[?1006h"));
  forAll(0x33, 20, gP, oP);
  forAll(0x107, 64, gK, oK);
  forAll(0x162, 30, gM, oM);
  (ih.destroy(), el.remove());
});
