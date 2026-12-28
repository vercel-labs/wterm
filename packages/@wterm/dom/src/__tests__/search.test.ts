import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { GhosttyCore } from "../../../ghostty/src/ghostty-core.js";
import { scanSearch, SearchController, type SearchState } from "../search.js";
import { WTerm } from "../wterm.js";

const wasm = readFileSync(
  resolve(process.cwd(), "../ghostty/wasm/ghostty-vt.wasm"),
);
let core: GhosttyCore;
let terminal: WTerm | undefined;
let element: HTMLDivElement;
beforeEach(async () => {
  // Fake timers do not drive native MessagePorts. Exercise the timer fallback
  // here; the message-task tests below control dispatch explicitly.
  vi.stubGlobal("MessageChannel", undefined);
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => new Response(wasm)),
  );
  core = await GhosttyCore.load({
    wasmPath: "https://wterm.test/search.wasm",
    scrollbackLimit: 1024,
  });
  core.init(6, 4);
  element = document.createElement("div");
  document.body.appendChild(element);
});
afterEach(() => {
  terminal?.destroy();
  terminal = undefined;
  core.dispose();
  element.remove();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});
function find(query: string, caseSensitive = false) {
  return Array.from(scanSearch(core, query, caseSensitive)).filter(
    (match) => match !== null,
  );
}
async function mount() {
  vi.useFakeTimers();
  terminal = new WTerm(element, { core, cols: 6, rows: 4, autoResize: false });
  await terminal.init();
  return terminal;
}

describe("cell-aware search", () => {
  it("finds overlapping matches across soft wraps and the history/live boundary", () => {
    core.writeString("abababababababa\r\nlast");
    core.resize(6, 2);
    expect(core.getScrollbackCount()).toBe(2);
    const matches = find("ababa");
    expect(matches).toHaveLength(6);
    expect(matches[4]).toEqual({
      start: { row: 1, col: 2, endCol: 3 },
      end: { row: 2, col: 0, endCol: 1 },
    });
  });

  it("never joins explicit newlines or unknown wrap boundaries", () => {
    core.writeString("abcdef\r\nghijkl");
    expect(find("fgh")).toEqual([]);
    core.init(6, 4);
    core.writeString("abcdefgh");
    expect(find("fgh")).toHaveLength(1);
    core.getRowMetadata = () => null;
    expect(find("fgh")).toEqual([]);
  });

  it("keeps match coordinates after gaps, failed prefixes, and overlapping matches", () => {
    core.init(6, 2);
    const text = "abax---abababa---abax---ababa";
    core.writeString(text);
    const starts: number[] = [];
    for (
      let start = text.indexOf("ababa");
      start !== -1;
      start = text.indexOf("ababa", start + 1)
    )
      starts.push(start);
    const position = (index: number) => ({
      row: Math.floor(index / 6),
      col: index % 6,
      endCol: (index % 6) + 1,
    });
    expect(find("ababa")).toEqual(
      starts.map((start) => ({
        start: position(start),
        end: position(start + 4),
      })),
    );
    expect(starts).toHaveLength(3);
  });

  it("omits wide-character spacer heads in live rows and history", () => {
    core.writeString("abcde界!");
    expect(core.getCell(0, 5).spacerHead).toBe(true);
    expect(find("de界!")).toEqual([
      {
        start: { row: 0, col: 3, endCol: 4 },
        end: { row: 1, col: 2, endCol: 3 },
      },
    ]);
    expect(find("de 界")).toEqual([]);
    core.writeString("\r\n1\r\n2\r\n3\r\n4");
    expect(find("de界!")).toHaveLength(1);
    expect(
      core.getScrollbackCell(core.getScrollbackCount() - 1, 5).spacerHead,
    ).toBe(true);
  });

  it("maps combining marks, surrogate pairs and wide cells to whole cells", () => {
    core.init(30, 4);
    core.writeString("e\u0301界😀x");
    expect(find("\u0301界😀")).toEqual([
      {
        start: { row: 0, col: 0, endCol: 1 },
        end: { row: 0, col: 3, endCol: 5 },
      },
    ]);
    expect(find("x")[0].start.col).toBe(5);
    expect(find("é")).toEqual([]);
  });

  it("uses per-code-point lowercase without normalization or full case folding", () => {
    core.init(30, 4);
    core.writeString("İ Σς ß AaA");
    expect(find("i\u0307")[0].start.col).toBe(0);
    expect(find("σ")).toHaveLength(1);
    expect(find("ss")).toHaveLength(0);
    expect(find("aa")).toHaveLength(2);
    expect(find("Aa", true)).toHaveLength(1);
    core.init(30, 4);
    core.writeString("ΟΣ Ος 𐐀𐐁");
    // Lowercasing the whole query would incorrectly turn the final Σ into ς.
    expect(find("ΟΣ")).toEqual(find("οσ"));
    expect(find("ΟΣ")).toHaveLength(1);
    expect(find("𐐨𐐩")).toHaveLength(1);
    expect(find("𐐨𐐩", true)).toHaveLength(0);
  });

  it("retains real spaces, treats query metacharacters literally, and yields on blank history", () => {
    core.writeString("a  b.*");
    expect(find("  ")[0].start.col).toBe(1);
    expect(find(".*")).toHaveLength(1);
    core.writeString("\r\n".repeat(1000));
    const scanner = scanSearch(core, "missing", true);
    expect(scanner.next()).toEqual({ value: null, done: false });
  });
});

describe("search task scheduling", () => {
  function tasks() {
    const pending: (() => void)[] = [];
    const channels: TestChannel[] = [];
    class TestChannel {
      port1 = { onmessage: null as (() => void) | null, close: vi.fn() };
      port2 = {
        postMessage: () => pending.push(this.port1.onmessage!),
        close: vi.fn(),
      };
      constructor() {
        channels.push(this);
      }
    }
    vi.stubGlobal("MessageChannel", TestChannel);
    return { pending, channels };
  }

  it("uses the time budget rather than stopping after a fixed cell count", () => {
    const { pending, channels } = tasks();
    core.init(1000, 20);
    vi.spyOn(performance, "now").mockReturnValue(0);
    const controller = new SearchController(() => {});
    controller.search("absent", {});
    controller.resume(core);
    expect(controller.snapshot().searching).toBe(true);
    pending.shift()!();
    expect(controller.snapshot()).toMatchObject({ count: 0, searching: false });
    expect(pending).toHaveLength(0);
    expect(channels[0].port1.close).toHaveBeenCalledOnce();
    expect(channels[0].port2.close).toHaveBeenCalledOnce();
  });

  it("keeps a match chosen while a replacement scan is still running", () => {
    const { pending } = tasks();
    core.init(100, 20);
    core.writeString("target ".repeat(20));
    let clock = 0;
    vi.spyOn(performance, "now").mockImplementation(() => clock);
    const getCell = core.getCell.bind(core);
    vi.spyOn(core, "getCell").mockImplementation((row, col) => {
      clock += 0.01;
      return getCell(row, col);
    });
    const controller = new SearchController(() => {});
    controller.search("target", {});
    controller.resume(core);
    while (pending.length) pending.shift()!();
    expect(controller.snapshot()).toMatchObject({
      count: 20,
      activeIndex: 0,
      searching: false,
    });

    controller.navigate(1);
    controller.refresh();
    controller.resume(core);
    pending.shift()!();
    expect(controller.snapshot().searching).toBe(true);
    controller.navigate(1);
    expect(controller.snapshot().activeIndex).toBe(2);
    while (pending.length) pending.shift()!();
    expect(controller.snapshot()).toMatchObject({
      count: 20,
      activeIndex: 2,
      searching: false,
    });
  });

  it("keeps the selected match when scrollback eviction shifts its row", () => {
    const { pending } = tasks();
    core.init(6, 4);
    core.writeString("lead\r\ntargA\r\nfiller\r\ntargB\r\nx\r\ny\r\nz");
    expect(core.getScrollbackCount()).toBe(3);
    const controller = new SearchController(() => {});
    controller.search("targ", {});
    controller.resume(core);
    while (pending.length) pending.shift()!();
    expect(controller.snapshot()).toMatchObject({ count: 2, activeIndex: 0 });
    expect(controller.matches[0].start.row).toBe(1);

    // Drop the line above the selected match: row 1 becomes row 0 and the old
    // coordinate comparison would slide the selection onto targB.
    core.setScrollbackLines(2);
    expect(core.getScrollbackDiscardedCount()).toBe(1);
    controller.refresh();
    controller.resume(core);
    while (pending.length) pending.shift()!();
    expect(controller.snapshot()).toMatchObject({
      count: 2,
      activeIndex: 0,
      searching: false,
    });
    expect(controller.matches[0].start.row).toBe(0);
  });

  it("shifts retained matches when eviction outruns the replacement scan", () => {
    const { pending } = tasks();
    core.init(6, 4);
    core.writeString("lead\r\ntargA\r\nfiller\r\ntargB\r\nx\r\ny\r\nz");
    expect(core.getScrollbackCount()).toBe(3);
    const controller = new SearchController(() => {});
    controller.search("targ", {});
    controller.resume(core);
    while (pending.length) pending.shift()!();
    expect(controller.matches.map((match) => match.start.row)).toEqual([1, 3]);
    const activeRow = () =>
      controller.matches[controller.snapshot().activeIndex].start.row;

    // Output evicts the line above targA while no replacement slice has run, so
    // the retained rows still drive highlights and findNext()/findPrevious().
    core.setScrollbackLines(2);
    expect(core.getScrollbackDiscardedCount()).toBe(1);
    controller.refresh(core);
    expect(pending).toHaveLength(0);
    expect(controller.snapshot()).toMatchObject({
      count: 2,
      activeIndex: 0,
      searching: true,
    });
    // targA moves from row 1 to row 0 and targB from row 3 to row 2.
    expect(controller.matches.map((match) => match.start.row)).toEqual([0, 2]);
    expect(activeRow()).toBe(0);
    expect(controller.navigate(1)).toBe(true);
    expect(activeRow()).toBe(2);
    expect(controller.navigate(-1)).toBe(true);
    expect(activeRow()).toBe(0);

    // The replacement scan agrees with the rows the highlights already show.
    controller.resume(core);
    while (pending.length) pending.shift()!();
    expect(controller.snapshot()).toMatchObject({
      count: 2,
      activeIndex: 0,
      searching: false,
    });
    expect(controller.matches.map((match) => match.start.row)).toEqual([0, 2]);

    // Another line leaves history: targA scrolled out and only targB survives.
    core.setScrollbackLines(1);
    expect(core.getScrollbackDiscardedCount()).toBe(2);
    controller.refresh(core);
    expect(pending).toHaveLength(0);
    expect(controller.snapshot()).toMatchObject({
      count: 1,
      activeIndex: 0,
      searching: true,
    });
    expect(controller.matches.map((match) => match.start.row)).toEqual([1]);
    expect(controller.navigate(1)).toBe(true);
    expect(activeRow()).toBe(1);
    expect(controller.navigate(-1)).toBe(true);
    expect(activeRow()).toBe(1);

    controller.resume(core);
    while (pending.length) pending.shift()!();
    expect(controller.snapshot()).toMatchObject({
      count: 1,
      activeIndex: 0,
      searching: false,
    });
    expect(controller.matches.map((match) => match.start.row)).toEqual([1]);
  });

  it("never publishes a draft collected across a buffer change", () => {
    const { pending } = tasks();
    core.init(100, 20);
    core.writeString("target ".repeat(20));
    let clock = 0;
    vi.spyOn(performance, "now").mockImplementation(() => clock);
    const getCell = core.getCell.bind(core);
    vi.spyOn(core, "getCell").mockImplementation((row, col) => {
      clock += 0.01;
      return getCell(row, col);
    });
    const controller = new SearchController(() => {});
    controller.search("target", {});
    controller.resume(core);
    while (pending.length) pending.shift()!();
    expect(controller.snapshot()).toMatchObject({
      count: 20,
      activeIndex: 0,
      searching: false,
    });

    // A replacement scan reads part of the old buffer, then the buffer is
    // replaced under it. The partial draft must never be published.
    controller.refresh();
    controller.resume(core);
    pending.shift()!();
    expect(controller.snapshot().count).toBe(20);
    core.init(100, 20);
    core.writeString("target");
    controller.refresh();
    // Every slice must either keep the last complete snapshot or publish one
    // taken after the change; a count the buffer never held fails here.
    while (pending.length) {
      pending.shift()!();
      expect(controller.snapshot().count).toBe(20);
    }
    expect(controller.snapshot().searching).toBe(true);

    controller.resume(core);
    while (pending.length) pending.shift()!();
    expect(controller.snapshot()).toMatchObject({
      count: 1,
      activeIndex: 0,
      searching: false,
    });
  });

  it("completes a fresh scan once output stops invalidating it", () => {
    const { pending } = tasks();
    core.init(100, 20);
    core.writeString("target ".repeat(20));
    const expected = Array.from(scanSearch(core, "target", false)).filter(
      (match) => match !== null,
    ).length;
    let clock = 0;
    vi.spyOn(performance, "now").mockImplementation(() => clock);
    const getCell = core.getCell.bind(core);
    vi.spyOn(core, "getCell").mockImplementation((row, col) => {
      clock += 0.01;
      return getCell(row, col);
    });
    const controller = new SearchController(() => {});
    controller.search("target", {});
    controller.resume(core);
    // Output invalidates the scan before each slice lands and the host resumes
    // it after every paint; a fresh generation must still finish once the
    // writes stop instead of starving behind them.
    for (let writes = 0; writes < 40; writes++) {
      controller.refresh();
      while (pending.length) pending.shift()!();
      controller.resume(core);
    }
    while (pending.length) pending.shift()!();
    expect(expected).toBeGreaterThan(0);
    expect(controller.snapshot()).toMatchObject({
      count: expected,
      searching: false,
    });
  });

  it.each(["cancel", "replace"])(
    "yields for input and honors reentrant %s without delivering stale tasks",
    (action) => {
      const { pending, channels } = tasks();
      core.init(1000, 20);
      core.writeString("target");
      let clock = 0;
      vi.spyOn(performance, "now").mockImplementation(() => clock);
      const getCell = core.getCell.bind(core);
      const reads = vi.spyOn(core, "getCell").mockImplementation((row, col) => {
        clock += 0.01;
        return getCell(row, col);
      });
      const changed = vi.fn((reveal: boolean) => {
        if (!reveal) return;
        if (action === "cancel") controller.cancel();
        else {
          controller.search("absent", {});
          controller.resume(core);
        }
      });
      const controller = new SearchController(changed);
      controller.search("target", {});
      controller.resume(core);
      expect(reads).not.toHaveBeenCalled();
      const stale = pending.shift()!;
      stale();
      expect(reads.mock.calls.length).toBeGreaterThan(0);
      expect(reads.mock.calls.length).toBeLessThan(1000);
      expect(channels[0].port1.close).toHaveBeenCalledOnce();
      expect(channels[0].port2.close).toHaveBeenCalledOnce();
      expect(controller.snapshot()).toMatchObject({
        query: action === "cancel" ? "target" : "absent",
        count: 0,
        searching: action === "replace",
      });
      changed.mockClear();
      reads.mockClear();
      stale();
      expect(reads).not.toHaveBeenCalled();
      expect(changed).not.toHaveBeenCalled();
      while (pending.length) pending.shift()!();
      expect(controller.snapshot().searching).toBe(false);
      for (const channel of channels) {
        expect(channel.port1.close).toHaveBeenCalledOnce();
        expect(channel.port2.close).toHaveBeenCalledOnce();
      }
    },
  );
});

describe("search lifecycle", () => {
  it("publishes incremental results, wraps navigation, and clears or replaces work", async () => {
    const term = await mount();
    term.write("target\r\ntarget");
    const states = vi.fn();
    term.onSearchChange = states;
    term.search("target");
    expect(term.getSearchState().searching).toBe(true);
    await vi.runAllTimersAsync();
    expect(term.getSearchState()).toMatchObject({
      count: 2,
      activeIndex: 0,
      searching: false,
    });
    term.findPrevious();
    expect(term.getSearchState().activeIndex).toBe(1);
    term.findNext();
    expect(term.getSearchState().activeIndex).toBe(0);
    term.search("target");
    term.search("absent");
    await vi.runAllTimersAsync();
    expect(term.getSearchState()).toMatchObject({ query: "absent", count: 0 });
    term.search("target");
    term.clearSearch();
    await vi.runAllTimersAsync();
    expect(term.getSearchState()).toMatchObject({
      query: "",
      count: 0,
      searching: false,
    });
    expect(term.findNext()).toBe(false);
    expect(states).toHaveBeenCalled();
  });

  it("invalidates results synchronously on output, reflow, pruning and screen switches", async () => {
    const term = await mount();
    term.write("abcdefghijk");
    term.search("efgh");
    await vi.runAllTimersAsync();
    expect(term.getSearchState().count).toBe(1);
    term.resize(4, 4);
    expect(term.getSearchState().count).toBe(0);
    await vi.runAllTimersAsync();
    expect(term.getSearchState().count).toBe(1);
    term.write("\x1b[?1049h");
    await vi.runAllTimersAsync();
    expect(term.getSearchState().count).toBe(0);
    term.write("\x1b[?1049l");
    await vi.runAllTimersAsync();
    expect(term.getSearchState().count).toBe(1);
    term.write("x".repeat(120000));
    expect(core.getScrollbackDiscardedCount()).toBeGreaterThan(0);
    await vi.runAllTimersAsync();
    expect(term.getSearchState().count).toBe(0);
  });

  it("waits for synchronized output to paint and cancels on destruction", async () => {
    const term = await mount();
    term.write("\x1b[?2026htarget");
    term.search("target");
    await vi.advanceTimersByTimeAsync(100);
    expect(term.getSearchState()).toMatchObject({ count: 0, searching: true });
    term.write("\x1b[?2026l");
    await vi.runAllTimersAsync();
    expect(term.getSearchState().count).toBe(1);
    const changed = vi.fn();
    term.onSearchChange = changed;
    term.search("target");
    changed.mockClear();
    term.destroy();
    await vi.runAllTimersAsync();
    expect(changed).not.toHaveBeenCalled();
    expect(term.findNext()).toBe(false);
    expect(term.getSearchState()).toMatchObject({ count: 0, searching: false });
  });

  it("does not publish matches for a synchronized frame before it paints", async () => {
    vi.useFakeTimers();
    let clock = 0;
    vi.spyOn(performance, "now").mockImplementation(() => clock);
    const getCell = core.getCell.bind(core);
    vi.spyOn(core, "getCell").mockImplementation((row, col) => {
      clock += 0.01;
      return getCell(row, col);
    });
    terminal = new WTerm(element, {
      core,
      cols: 100,
      rows: 20,
      autoResize: false,
    });
    await terminal.init();
    const term = terminal;
    term.write("target");
    term.search("target");
    await vi.runAllTimersAsync();
    expect(term.getSearchState()).toMatchObject({ count: 1, searching: false });

    // Start a rescan, let exactly one slice land, then hold the frame.
    term.write(" target");
    await vi.advanceTimersToNextTimerAsync();
    await vi.advanceTimersToNextTimerAsync();
    expect(term.getSearchState()).toMatchObject({ count: 1, searching: true });
    term.write("\x1b[?2026h");
    const published: SearchState[] = [];
    term.onSearchChange = (state) => published.push(state);
    await vi.advanceTimersByTimeAsync(300);
    expect(term.getSearchState().count).toBe(1);
    expect(published.every((state) => state.count === 1)).toBe(true);

    term.write("\x1b[?2026l");
    await vi.runAllTimersAsync();
    expect(term.getSearchState()).toMatchObject({
      count: 2,
      activeIndex: 0,
      searching: false,
    });
  });

  it("drops match coordinates as soon as the alternate screen takes over", async () => {
    const term = await mount();
    term.write("target");
    term.search("target");
    await vi.runAllTimersAsync();
    expect(term.getSearchState()).toMatchObject({ count: 1, activeIndex: 0 });

    // The switch is visible to the core before any paint, so primary-screen
    // coordinates must not survive onto the alternate screen.
    term.write("\x1b[?1049h");
    expect(term.getSearchState()).toMatchObject({ count: 0, activeIndex: -1 });
    await vi.runAllTimersAsync();
    expect(term.getSearchState().count).toBe(0);

    term.write("\x1b[?1049l");
    await vi.runAllTimersAsync();
    expect(term.getSearchState()).toMatchObject({ count: 1, activeIndex: 0 });
  });

  it("limits result memory and rejects overlong queries without replacing the current search", async () => {
    vi.useFakeTimers();
    core.init(1000, 20);
    core.writeString("a".repeat(11000));
    const controller = new SearchController(() => {});
    controller.search("a", {});
    controller.resume(core);
    await vi.runAllTimersAsync();
    expect(controller.snapshot()).toMatchObject({
      count: 10000,
      limited: true,
      searching: false,
    });
    expect(() => controller.search("x".repeat(1025), {})).toThrow(RangeError);
    expect(controller.snapshot().query).toBe("a");
  });

  it("allows the host to cancel from a progress callback", async () => {
    vi.useFakeTimers();
    core.writeString("abc");
    const controller = new SearchController(() => {
      if (controller.snapshot().count) controller.search("", {});
    });
    controller.search("a", {});
    controller.resume(core);
    await vi.runAllTimersAsync();
    expect(controller.snapshot()).toMatchObject({
      count: 0,
      query: "",
      searching: false,
    });
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe("retained search results", () => {
  it("keeps the active match and navigation alive while output queues a rescan", async () => {
    const term = await mount();
    term.write("target\r\ntarget\r\ntarget");
    term.search("target");
    await vi.runAllTimersAsync();
    expect(term.getSearchState()).toMatchObject({
      count: 3,
      activeIndex: 0,
      searching: false,
    });
    term.findNext();
    expect(term.getSearchState().activeIndex).toBe(1);

    term.write("more output\r\n");
    expect(term.getSearchState()).toMatchObject({
      count: 3,
      activeIndex: 1,
      searching: true,
    });

    const seen: SearchState[] = [];
    term.onSearchChange = (state) => seen.push(state);
    for (let i = 0; i < 25; i++) term.write(`output ${i}\r\n`);
    expect(seen.some((state) => state.count === 0)).toBe(false);
    expect(term.findNext()).toBe(true);
    expect(term.getSearchState().activeIndex).toBe(2);

    term.onSearchChange = null;
    await vi.runAllTimersAsync();
    expect(term.getSearchState()).toMatchObject({
      count: 3,
      activeIndex: 2,
      searching: false,
    });
  });

  it("moves retained highlights when output evicts scrollback before the rescan", async () => {
    const term = await mount();
    term.write("lead\r\ntargA\r\nfiller\r\ntargB\r\nx\r\ny\r\nz");
    term.search("targ");
    await vi.runAllTimersAsync();
    expect(term.getSearchState()).toMatchObject({ count: 2, activeIndex: 0 });
    expect(term.findNext()).toBe(true);
    expect(term.getSearchState().activeIndex).toBe(1);

    // History shrinks, then the next write evicts targA's row. Nothing repaints
    // or rescans before this call returns, so the retained matches must already
    // describe the new rows.
    core.setScrollbackLines(1);
    term.write("\r\n");
    expect(term.getSearchState()).toMatchObject({
      count: 1,
      activeIndex: 0,
      searching: true,
    });
    expect(term.findNext()).toBe(true);
    expect(term.getSearchState().activeIndex).toBe(0);
    expect(term.findPrevious()).toBe(true);
    expect(term.getSearchState().activeIndex).toBe(0);

    await vi.runAllTimersAsync();
    expect(term.getSearchState()).toMatchObject({
      count: 1,
      activeIndex: 0,
      searching: false,
    });
  });

  it("clears the previous query's results as soon as the query changes", async () => {
    const term = await mount();
    term.write("target");
    term.search("target");
    await vi.runAllTimersAsync();
    expect(term.getSearchState().count).toBe(1);
    term.search("absent");
    expect(term.getSearchState()).toMatchObject({
      query: "absent",
      count: 0,
      activeIndex: -1,
      searching: true,
    });
    await vi.runAllTimersAsync();
    expect(term.getSearchState()).toMatchObject({
      count: 0,
      activeIndex: -1,
      searching: false,
    });
  });

  it("resolves a lost active match in the last navigation direction", async () => {
    vi.useFakeTimers();
    core.init(6, 4);
    core.writeString("a    a");
    const controller = new SearchController(() => {});
    controller.search("a", {});
    controller.resume(core);
    await vi.runAllTimersAsync();
    expect(controller.snapshot()).toMatchObject({ count: 2, activeIndex: 0 });
    controller.navigate(-1);
    expect(controller.snapshot().activeIndex).toBe(1);

    core.init(6, 4);
    core.writeString("a a");
    controller.refresh();
    controller.resume(core);
    await vi.runAllTimersAsync();
    expect(controller.snapshot()).toMatchObject({
      count: 2,
      activeIndex: 1,
      searching: false,
    });
  });
});

describe("bulk row text search", () => {
  const rows = ["skip", "target", "abcd", "efgh", "ΟΣ", "end  ", "other"];
  const history = 2;
  const cols = 6;
  const meta = [
    { continuesPrevious: false, wrapsToNext: true },
    { continuesPrevious: true, wrapsToNext: false },
  ];
  function build(withBulk: boolean) {
    const cell = (s: string, c: number) => ({ char: s.charCodeAt(c) || 32 });
    const getCell = vi.fn((r: number, c: number) => cell(rows[history + r], c));
    const getScrollbackCell = vi.fn((o: number, c: number) =>
      cell(rows[history - 1 - o], c),
    );
    const readRowText = vi.fn(
      (h: boolean, i: number, s: number, e: number, trim: boolean) => {
        const source = rows[h ? history - 1 - i : history + i];
        const text = source.padEnd(cols, " ").slice(s, e);
        return trim ? text.replace(/ +$/, "") : text;
      },
    );
    const core = {
      getScrollbackCount: () => history,
      getRows: () => rows.length - history,
      getCols: () => cols,
      getScrollbackLineLen: (o: number) => rows[history - 1 - o].length,
      getCell,
      getScrollbackCell,
      getRowMetadata: (r: number) => meta[r] ?? null,
      ...(withBulk ? { readRowText } : {}),
    } as unknown as Parameters<typeof scanSearch>[0];
    return { core, getCell, getScrollbackCell, readRowText };
  }
  const find = (
    core: Parameters<typeof scanSearch>[0],
    query: string,
    sensitive = false,
  ) =>
    Array.from(scanSearch(core, query, sensitive)).filter(
      (match) => match !== null,
    );

  it("skips non-matching standalone rows without reading cells", () => {
    const m = build(true);
    const cells = m.getCell.mock.calls;
    const sb = m.getScrollbackCell.mock.calls;
    const bulk = m.readRowText.mock.calls;
    expect(find(m.core, "target")).toHaveLength(1);
    expect(cells.every(([row]) => row < 2)).toBe(true);
    expect(sb.every(([offset]) => offset === 0)).toBe(true);
    expect(bulk.some(([h, i]) => !h && i < 2)).toBe(false);
  });

  it("matches with and without bulk text across wraps, spaces and case", () => {
    const fast = build(true);
    const slow = build(false);
    for (const query of ["target", "cd  ef", "end   ", "οσ", "absent"]) {
      const sensitive = query === "end   " || query === "absent";
      expect(find(fast.core, query, sensitive)).toEqual(
        find(slow.core, query, sensitive),
      );
    }
    for (const query of ["cd  ef", "end   ", "οσ"])
      expect(find(fast.core, query)).toHaveLength(1);
  });
});
