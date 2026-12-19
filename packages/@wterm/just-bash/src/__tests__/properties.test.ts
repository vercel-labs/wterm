import { beforeAll, describe, expect, it, vi } from "vitest";
import stringWidth from "string-width";
import { BashShell } from "../index.js";
import { WasmBridge } from "../../../core/src/index.js";

const mockExec = vi.fn();
vi.mock("just-bash", () => {
  class MockBash {
    exec = mockExec;
    constructor(_options?: unknown) {}
  }
  return { Bash: MockBash };
});
const COLS = 320,
  ROWS = 20,
  PROMPT = "$ ";
const OK = { stdout: "", stderr: "", exitCode: 0, env: { PWD: "/home/user" } };
const seg = new Intl.Segmenter(undefined, { granularity: "grapheme" });
const split = (text: string) => [...seg.segment(text)].map((s) => s.segment);
const set = (items: string) => new Set(items.split("|"));
const fake = (stdout = ""): Res => ({ stdout, stderr: "", exitCode: 0 });
type Res = { stdout: string; stderr: string; exitCode: number; env?: any };
type B = { g: string[]; i: number };
type E = B & { k: string; l: boolean; h: string[]; p: number; d: B | null };
type Pend = { resolve: (r: Res) => void; rev: number; promise: Promise<void> };
type Exec = { resolve: (r: Res) => void; command: string };
type Gen = (seed: number) => string[];
type Check = (actions: string[]) => Promise<void>;
const mk = (h: string[] = []): E => {
  return { g: [], i: 0, k: "", l: false, h, p: -1, d: null };
};
function rng(seed: number): () => number {
  let a = (seed + 0x6d2b79f5) >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const pick = <T>(r: () => number, xs: readonly T[]): T =>
  xs[Math.floor(r() * xs.length)]!;
async function shrink<T>(xs: T[], fails: (c: T[]) => Promise<boolean>) {
  for (let i = 0; i < xs.length; i++) {
    const next = [...xs.slice(0, i), ...xs.slice(i + 1)];
    if (await fails(next)) return shrink(next, fails);
  }
  return xs;
}
async function forAll(seeds: number, gen: Gen, check: Check): Promise<void> {
  for (let seed = 0; seed < seeds; seed++) {
    const a = gen(seed);
    try {
      await check(a);
    } catch (error) {
      const fails = (n: string[]) =>
        check(n).then(
          () => false,
          () => true,
        );
      const m = await shrink(a, fails);
      throw new Error(`seed ${seed}; minimal=${JSON.stringify(m)}; ${error}`);
    }
  }
}
function readCells(b: WasmBridge, r: number, f: number, t = b.getCols()) {
  let s = "";
  for (let c = f; c < t; c++) {
    const x = b.getCell(r, c);
    if (x.width) s += x.chars ?? String.fromCodePoint(x.char || 32);
  }
  return s;
}
function assertTerminal(b: WasmBridge, p: string, l: string, pre: string) {
  const { row, col } = b.getCursor();
  const w = stringWidth(p);
  const shown = readCells(b, row, w).replace(/ +$/u, "");
  const want = stringWidth(p + pre);
  if (readCells(b, row, 0, w) !== p) throw new Error("bad prompt");
  if (shown !== l.replace(/ +$/u, "")) throw new Error(`line ${shown}`);
  if (col !== want) throw new Error(`col ${col} != ${want}`);
}
function assertModel(b: WasmBridge, p: string, m: E): void {
  assertTerminal(b, p, m.g.join(""), m.g.slice(0, m.i).join(""));
}
async function makeShell(
  b: WasmBridge,
  p: (cwd: string) => string,
  w?: (d: string) => void,
) {
  const shell = new BashShell({ prompt: p });
  await shell.attach(w ?? ((d) => b.writeString(d)));
  return shell;
}
const KILL = set("\x1b\x7f|\x1b\b|\x17");
/** Apply one keystroke to the independent grapheme-cluster line editor model. */
function edit(m: E, data: string): void {
  if (!KILL.has(data) && data !== "\x15" && data !== "\x0b") m.l = false;
  const word = (dir: -1 | 1) => {
    let x = m.i;
    const ws = (s: string) => /^\s+$/u.test(s);
    if (dir < 0) while (x > 0 && ws(m.g[x - 1]!)) x--;
    if (dir < 0) while (x > 0 && !ws(m.g[x - 1]!)) x--;
    if (dir > 0) while (x < m.g.length && ws(m.g[x]!)) x++;
    if (dir > 0) while (x < m.g.length && !ws(m.g[x]!)) x++;
    return x;
  };
  const insert = (text: string) => {
    const add = split(text);
    m.g.splice(m.i, 0, ...add);
    m.i += add.length;
  };
  const erase = (s: number) => {
    const removed = m.g.splice(s, m.i - s).join("");
    m.i = s;
    return removed;
  };
  const rec = (text: string, backward: boolean) => {
    if (!text) return void (m.l = false);
    m.k = m.l ? (backward ? text + m.k : m.k + text) : text;
    m.l = true;
  };
  const show = (line: string, cur = split(line).length) => {
    m.g = split(line);
    m.i = cur;
  };
  const up = () => {
    if (!m.h.length) return;
    if (m.p < 0) ((m.d = { g: [...m.g], i: m.i }), (m.p = m.h.length));
    if (m.p > 0) show(m.h[--m.p]!);
  };
  const down = () => {
    if (m.p < 0) return;
    if (++m.p < m.h.length) return show(m.h[m.p]!);
    m.p = -1;
    const d = m.d;
    m.d = null;
    d ? ((m.g = [...d.g]), (m.i = d.i)) : show("", 0);
  };
  const back = () => m.i > 0 && m.g.splice(--m.i, 1);
  const wl = () => (m.i = word(-1));
  const wr = () => (m.i = word(1));
  const del = () => m.i < m.g.length && m.g.splice(m.i, 1);
  const ops: Record<string, () => unknown> = {};
  const add = (keys: string, fn: () => unknown) =>
    keys.split("|").forEach((k) => (ops[k] = fn));
  ops["\x1b[A"] = up;
  ops["\x1b[B"] = down;
  add("\x7f|\b", back);
  add("\x1b[3~", del);
  add("\x1b[D", () => m.i > 0 && m.i--);
  add("\x1b[C", () => m.i < m.g.length && m.i++);
  add("\x1b[1;3D|\x1b[1;5D|\x1bb", wl);
  add("\x1b[1;3C|\x1b[1;5C|\x1bf", wr);
  add("\x01|\x1b[H|\x1bOH", () => (m.i = 0));
  add("\x05|\x1b[F|\x1bOF", () => (m.i = m.g.length));
  add("\x17|\x1b\x7f|\x1b\b", () => rec(erase(word(-1)), true));
  add("\x15", () => rec(erase(0), true));
  add("\x0b", () => rec(m.g.splice(m.i).join(""), false));
  add("\x19", () => m.k && insert(m.k));
  const op = ops[data];
  if (op) op();
  else if (!data.startsWith("\x1b[") && !data.startsWith("\x1bO")) insert(data);
}
const LINE_TOKENS = [
  ...split("abcx1 -_.~$;漢日e\u0301👨‍👩‍👧‍👦🇺🇸"),
  ..."ab|cd ef|漢字|h 👩‍💻".split("|"),
];
const LINE_CONTROLS =
  "\x1b[D|\x1b[C|\x1b[H|\x1b[F|\x01|\x05|\x1b[1;3D|\x1b[1;3C|\x1b[1;5D|\x1b[1;5C|\x1bb|\x1bf|\x1bOH|\x1bOF|\x7f|\b|\x1b[3~|\x17|\x1b\x7f|\x1b\b|\x15|\x0b|\x19|\x1b[A|\x1b[B".split(
    "|",
  );
const LINE_UNSUPPORTED = "\x1b[1;2D|\x1b[5~|\x1bOP|\x1b[99;99R".split("|");
const HISTORY = ["a", "bb", "ccc"];
function lineActions(seed: number): string[] {
  const r = rng(seed);
  return Array.from({ length: 30 + Math.floor(r() * 31) }, () => {
    const roll = r();
    return roll < 0.55
      ? pick(r, LINE_TOKENS)
      : pick(r, roll < 0.9 ? LINE_CONTROLS : LINE_UNSUPPORTED);
  });
}
async function checkLine(actions: string[], bridge: WasmBridge): Promise<void> {
  bridge.init(COLS, ROWS);
  mockExec.mockReset();
  mockExec.mockResolvedValue(OK);
  const shell = await makeShell(bridge, () => PROMPT);
  for (const c of HISTORY) await shell.handleInput(c + "\r");
  mockExec.mockClear();
  const model = mk([...HISTORY]);
  for (const action of actions) {
    await shell.handleInput(action);
    edit(model, action);
    assertModel(bridge, PROMPT, model);
  }
  await shell.handleInput("\r");
  const command = model.g.join("");
  if (command.trim()) {
    expect(mockExec).toHaveBeenCalledTimes(1);
    expect(mockExec.mock.calls[0]?.[0]).toBe(command);
  } else expect(mockExec).not.toHaveBeenCalled();
  expect(shell.cwd).toBe("/home/user");
  assertTerminal(bridge, PROMPT, "", "");
}
const FIXTURE = ["file.txt", "fileA", "fileB", "mydir"];
const DIRS = new Set(["mydir"]);
const TAB_ALPHABET = split("filetxABmydr .");
const TAB_MOVES = "\x1b[D|\x1b[C|\x1b[H|\x1b[F".split("|");
function tabActions(seed: number): string[] {
  const r = rng(seed);
  const candidate = pick(r, FIXTURE);
  const cut = 1 + Math.floor(r() * candidate.length);
  const suffix = r() < 0.5 ? candidate.slice(cut) : "";
  const tail = r() < 0.3 ? " flag" : "";
  const line =
    (r() < 0.5 ? "cat " : "") + candidate.slice(0, cut) + suffix + tail;
  const actions = [line, ...Array(suffix.length + tail.length).fill("\x1b[D")];
  for (let i = 0; i < 26; i++) {
    const roll = r();
    actions.push(
      roll < 0.35
        ? pick(r, TAB_ALPHABET)
        : roll < 0.55
          ? pick(r, TAB_MOVES)
          : roll < 0.8
            ? "@TAB"
            : pick(r, ["@NEW", "@OLD"]),
    );
  }
  return actions;
}
/** Apply the reference completion result for the word before the cursor. */
function complete(m: E, f: string[], d: Set<string>) {
  const line = m.g.join("");
  const offset = m.g.slice(0, m.i).join("").length;
  const word = line.slice(0, offset).split(/\s+/).at(-1) ?? "";
  const tokenStart = offset - word.length;
  const hits = f.filter((x) => x.startsWith(word));
  let token = "",
    comp = "",
    dir = false;
  if (hits.length === 1) {
    token = hits[0]!;
    comp = token.slice(word.length);
    dir = d.has(token);
  } else if (hits.length > 1) {
    let c = hits[0]!;
    for (const h of hits) while (!h.startsWith(c)) c = c.slice(0, -1);
    comp = c.slice(word.length);
    if (comp) token = c;
  }
  if (!token) return { token: "", start: tokenStart };
  const suffix = /^\S*/u.exec(line.slice(offset))?.[0] ?? "";
  let overlap = 0;
  for (const { index, segment } of seg.segment(suffix)) {
    const n = index + segment.length;
    if (n <= comp.length && comp.endsWith(suffix.slice(0, n))) overlap = n;
  }
  const ins = comp.slice(0, comp.length - overlap);
  let next = line.slice(0, offset) + ins + line.slice(offset);
  let nextOffset = offset + ins.length + overlap;
  let expected = token;
  if (dir && next[nextOffset - 1] !== "/" && next[nextOffset] !== "/") {
    next = next.slice(0, nextOffset) + "/" + next.slice(nextOffset);
    nextOffset++;
    expected += "/";
  }
  m.g = split(next);
  m.i = split(next.slice(0, nextOffset)).length;
  const start = split(next.slice(0, tokenStart)).length;
  return { token: expected, start };
}
async function checkTab(actions: string[], bridge: WasmBridge): Promise<void> {
  bridge.init(COLS, ROWS);
  mockExec.mockReset();
  const pending: Pend[] = [];
  mockExec.mockImplementation((script: string) => {
    if (script.startsWith("ls -1a"))
      return new Promise<Res>((resolve) =>
        pending.push({ resolve, rev: 0, promise: Promise.resolve() }),
      );
    const dir = script.startsWith("test -d") && script.includes("mydir");
    return Promise.resolve(fake(dir ? "DIR\n" : ""));
  });
  const shell = await makeShell(bridge, () => PROMPT);
  const model = mk();
  let rev = 0;
  const settle = async (entry: Pend) => {
    const valid = entry.rev === rev;
    entry.resolve(fake(FIXTURE.join("\n") + "\n"));
    await entry.promise;
    if (valid) {
      const { token, start } = complete(model, FIXTURE, DIRS);
      const got = model.g.slice(start, model.i).join("");
      if (token && got !== token) throw new Error(`token ${got} != ${token}`);
    }
    assertModel(bridge, PROMPT, model);
  };
  for (const action of actions) {
    if (action === "@TAB") {
      const promise = shell.handleInput("\t");
      rev++;
      const entry = pending.at(-1);
      if (!entry) throw new Error("tab did not request a listing");
      entry.rev = rev;
      entry.promise = promise;
    } else if (action === "@NEW" || action === "@OLD") {
      const entry = action === "@NEW" ? pending.pop() : pending.shift();
      if (entry) await settle(entry);
    } else {
      await shell.handleInput(action);
      rev++;
      edit(model, action);
      assertModel(bridge, PROMPT, model);
    }
  }
  while (pending.length) await settle(pending.pop()!);
}
const CMD_CHARS = split("abcdefghijklmnopqrstuvwxyz ");
function interruptActions(seed: number): string[] {
  const r = rng(seed);
  return Array.from({ length: 3 + Math.floor(r() * 3) }, () => {
    let command = "";
    const length = 3 + Math.floor(r() * 6);
    for (let i = 0; i < length; i++) command += pick(r, CMD_CHARS);
    const presses = r() < 0.4 ? 2 : 1;
    return `${command.trim() || "cmd"}#${presses}#${Math.floor(r() * 4)}`;
  });
}
async function checkInterrupts(
  actions: string[],
  bridge: WasmBridge,
): Promise<void> {
  bridge.init(COLS, ROWS);
  mockExec.mockReset();
  const pending: Exec[] = [];
  mockExec.mockImplementation(
    (command: string) =>
      new Promise<Res>((resolve) => {
        pending.push({ resolve, command });
      }),
  );
  const output: string[] = [];
  const write = (data: string) => (output.push(data), bridge.writeString(data));
  const promptText = "/home/user> ";
  const shell = await makeShell(bridge, (cwd) => `${cwd}> `, write);
  let submissions = 0;
  for (const action of actions) {
    const [command, pressesRaw, delayRaw] = action.split("#");
    const presses = Number(pressesRaw);
    const delay = Number(delayRaw);
    await shell.handleInput(command!);
    const mark = output.length;
    const submitting = shell.handleInput("\r");
    submissions++;
    const exec = pending.shift();
    if (!exec) throw new Error("submission did not start an execution");
    expect(exec.command).toBe(command);
    expect(mockExec).toHaveBeenCalledTimes(submissions);
    for (let i = 0; i < presses; i++) await shell.handleInput("\x03");
    for (let i = 0; i < delay; i++) await Promise.resolve();
    const late = fake(`OUT${submissions}\n`);
    late.stderr = `ERR${submissions}\n`;
    late.env = { PWD: `/leak/${submissions}` };
    exec.resolve(late);
    await submitting;
    const chunk = output.slice(mark).join("");
    if (/OUT|ERR|\/leak/.test(chunk)) throw new Error(`leaked: ${chunk}`);
    if (chunk.split("^C\r\n").length - 1 !== 1) throw new Error(chunk);
    expect(shell.cwd).toBe("/home/user");
    assertTerminal(bridge, promptText, "", "");
  }
}
describe("BashShell properties", () => {
  let bridge: WasmBridge;
  beforeAll(async () => {
    bridge = await WasmBridge.load();
    bridge.init(COLS, ROWS);
  });
  it("matches the reference line editor across 150 seeded action sequences", async () => {
    await forAll(150, lineActions, (actions) => checkLine(actions, bridge));
  }, 30_000);
  it("keeps async tab completions revision-safe with correct cursor and suffix overlap", async () => {
    await forAll(80, tabActions, (actions) => checkTab(actions, bridge));
  }, 30_000);
  it("interrupts delayed executions without leaking output or cwd", async () => {
    await forAll(60, interruptActions, (actions) =>
      checkInterrupts(actions, bridge),
    );
  }, 30_000);
});
