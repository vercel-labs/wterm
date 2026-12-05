import type { TerminalCore } from "@wterm/core";

export interface SearchOptions {
  /** Defaults to false. Uses locale-independent, per-code-point lowercase. */
  caseSensitive?: boolean;
}

export interface SearchState {
  query: string;
  caseSensitive: boolean;
  /** Number of matches found so far, up to 10,000. */
  count: number;
  /** Zero-based match index, or -1 when there are no matches. */
  activeIndex: number;
  searching: boolean;
  /** More than 10,000 matches exist; narrow the query to see more. */
  limited: boolean;
}

interface Position {
  row: number;
  col: number;
  endCol: number;
}

/** Internal coordinates, relative to the oldest currently retained row. */
export interface SearchMatch {
  start: Position;
  end: Position;
}

function fold(text: string, caseSensitive: boolean): string {
  if (caseSensitive) return text;
  // Most cells contain one ASCII/BMP character. Avoid creating an array for
  // every cell, while preserving per-code-point (not contextual) lowercase.
  if (text.length <= 1) return text.toLowerCase();
  let folded = "";
  for (const char of text) folded += char.toLowerCase();
  return folded;
}

/** Streams cells without materializing history or an arbitrarily long line. */
export function* scanSearch(
  core: TerminalCore,
  query: string,
  caseSensitive: boolean,
): Generator<SearchMatch | null> {
  const needle = fold(query, caseSensitive);
  if (!needle) return;
  const prefix = new Uint32Array(needle.length);
  for (let i = 1, length = 0; i < needle.length; i++) {
    while (length > 0 && needle[i] !== needle[length])
      length = prefix[length - 1];
    if (needle[i] === needle[length]) length++;
    prefix[i] = length;
  }
  const positions = new Array<Position>(needle.length);
  const history = core.getScrollbackCount();
  let matched = 0;
  let index = 0;
  let work = 0;
  let previousWrap = false;
  let previousMatch: SearchMatch | undefined;
  for (let row = 0; row < history + core.getRows(); row++) {
    const offset = history - 1 - row;
    const metadata =
      row < history
        ? core.getScrollbackRowMetadata?.(offset)
        : core.getRowMetadata?.(row - history);
    if (!previousWrap || !metadata?.continuesPrevious) matched = 0;
    previousWrap = metadata?.wrapsToNext ?? false;
    const cols =
      row < history ? core.getScrollbackLineLen(offset) : core.getCols();
    for (let col = 0; col < cols; col++) {
      // Yield even for blank/continuation cells, so empty history is bounded too.
      if (++work >= 256) {
        work = 0;
        yield null;
      }
      const cell =
        row < history
          ? core.getScrollbackCell(offset, col)
          : core.getCell(row - history, col);
      if (cell.width === 0 || cell.spacerHead) continue;
      const text = fold(
        cell.chars ?? String.fromCodePoint(cell.char || 32),
        caseSensitive,
      );
      // With no prefix in progress, an unrelated single-unit cell cannot
      // contribute coordinates. A later full match replaces every ring slot.
      if (matched === 0 && text.length === 1 && text !== needle[0]) continue;
      const position = {
        row,
        col,
        endCol: Math.min(cols, col + (cell.width ?? 1)),
      };
      for (let unit = 0; unit < text.length; unit++) {
        if (++work >= 256) {
          work = 0;
          yield null;
        }
        positions[index++ % needle.length] = position;
        while (matched > 0 && text[unit] !== needle[matched])
          matched = prefix[matched - 1];
        if (text[unit] === needle[matched]) matched++;
        if (matched === needle.length) {
          const match = {
            start: positions[(index - needle.length) % needle.length],
            end: position,
          };
          // Several code points in one grapheme may match the same cell.
          if (
            !previousMatch ||
            previousMatch.start.row !== match.start.row ||
            previousMatch.start.col !== match.start.col ||
            previousMatch.end.row !== match.end.row ||
            previousMatch.end.endCol !== match.end.endCol
          ) {
            yield match;
            previousMatch = match;
          }
          matched = prefix[matched - 1];
        }
      }
    }
    if (++work >= 256) {
      work = 0;
      yield null;
    }
  }
}

function comparePositions(a: Position, b: Position): number {
  return a.row - b.row || a.col - b.col;
}

interface AbsoluteMatch {
  start: Position;
  end: Position;
}

/**
 * Moves retained-buffer coordinates onto the core's absolute row numbering so
 * two scans of the same buffer agree even when scrollback lines were evicted.
 */
function absoluteMatch(match: SearchMatch, discarded: number): AbsoluteMatch {
  return {
    start: {
      row: discarded + match.start.row,
      col: match.start.col,
      endCol: match.start.endCol,
    },
    end: {
      row: discarded + match.end.row,
      col: match.end.col,
      endCol: match.end.endCol,
    },
  };
}

/** Owns cancellation and small scan slices; WTerm resumes only after painting. */
export class SearchController {
  matches: SearchMatch[] = [];
  private state: SearchState = {
    query: "",
    caseSensitive: false,
    count: 0,
    activeIndex: -1,
    searching: false,
    limited: false,
  };
  private timer: ReturnType<typeof setTimeout> | null = null;
  private channel: MessageChannel | null = null;
  private scan: Generator<SearchMatch | null> | null = null;
  /** A fresh scan is queued for the current query. */
  private pending = false;
  /** Direction of the latest navigation, used to resolve a lost active match. */
  private direction: 1 | -1 = 1;
  /** Bumped whenever the buffer a scan reads may have changed under it. */
  private generation = 0;
  /** Scrollback lines dropped before the retained row that `matches` starts at. */
  private discarded = 0;
  /** The host holds scanning, as while a synchronized frame is unpainted. */
  private held = false;
  private revealFirst = false;

  constructor(private changed: (reveal: boolean) => void) {}

  snapshot(): SearchState {
    return { ...this.state };
  }

  search(query: string, options: SearchOptions): void {
    if (query.length > 1024)
      throw new RangeError("Search query exceeds 1,024 UTF-16 code units");
    this.state.query = query;
    this.state.caseSensitive = options.caseSensitive ?? false;
    this.revealFirst = true;
    this.cancel();
    this.pending = this.state.searching = query.length > 0;
    this.changed(false);
  }

  /**
   * Content changed under the same query. Keep the last published matches and
   * active match navigable while a new scan replaces them atomically.
   */
  refresh(core?: TerminalCore): void {
    if (!this.state.query) return;
    this.translate(core);
    this.generation++;
    this.pending = true;
    this.state.searching = true;
    this.changed(false);
  }

  /**
   * Streaming output can evict scrollback while a replacement scan is still
   * pending. Move the retained matches onto the current row numbering in one
   * step, dropping the ones that scrolled out of history, so highlights and
   * navigation never target unrelated rows until the replacement scan publishes.
   */
  private translate(core: TerminalCore | undefined): void {
    if (!core || !this.matches.length) return;
    const discarded = core.getScrollbackDiscardedCount?.() ?? 0;
    const shift = discarded - this.discarded;
    if (shift <= 0) return;
    const previous =
      this.state.activeIndex >= 0
        ? absoluteMatch(this.matches[this.state.activeIndex], this.discarded)
        : undefined;
    const matches: SearchMatch[] = [];
    for (const match of this.matches) {
      // A match whose start row left history can no longer be found by a scan.
      if (match.start.row < shift) continue;
      matches.push({
        start: { ...match.start, row: match.start.row - shift },
        end: { ...match.end, row: match.end.row - shift },
      });
    }
    this.matches = matches;
    this.discarded = discarded;
    this.state.count = matches.length;
    this.state.activeIndex = this.resolveActive(previous, matches, discarded);
  }

  /**
   * Stop scanning without dropping the published matches, as while the host
   * holds output: unpainted content must not publish new results.
   */
  pause(): void {
    if (!this.state.query) return;
    this.held = true;
    this.generation++;
    this.clearTask();
    this.scan?.return(undefined);
    this.scan = null;
    this.pending = true;
    this.state.searching = true;
  }

  /** Drop the current query's results; a later scan starts from scratch. */
  invalidate(): void {
    this.cancel();
    this.pending = this.state.searching = this.state.query.length > 0;
    this.changed(false);
  }

  resume(core: TerminalCore): void {
    this.held = false;
    if (!this.pending || this.scan) return;
    this.pending = false;
    const generation = this.generation;
    const discarded = core.getScrollbackDiscardedCount?.() ?? 0;
    const scan = (this.scan = scanSearch(
      core,
      this.state.query,
      this.state.caseSensitive,
    ));
    // A replacement scan collects into a draft and publishes it in one step;
    // the first scan streams matches so hosts can reveal one as it appears.
    const replacing = this.matches.length > 0;
    const draft: SearchMatch[] = replacing ? [] : this.matches;
    let limited = false;
    const tick = () => {
      if (this.scan !== scan) return;
      this.timer = null;
      if (generation !== this.generation) {
        // The buffer changed mid-scan, so the draft holds matches from mixed
        // generations. Drop it rather than publishing a list that never
        // coexisted, and let the next resume scan the newest state cleanly.
        scan.return(undefined);
        this.scan = null;
        this.clearTask();
        if (!replacing) {
          this.matches = [];
          this.state.count = 0;
          this.state.activeIndex = -1;
          this.state.limited = false;
        }
        this.state.searching = this.pending;
        this.changed(false);
        return;
      }
      const deadline = performance.now() + 4;
      let done = false;
      do {
        const next = scan.next();
        if (next.done) {
          done = true;
          break;
        }
        if (next.value) {
          if (draft.length === 10000) {
            limited = true;
            done = true;
            break;
          }
          draft.push(next.value);
          if (!replacing) {
            this.matches = draft;
            this.discarded = discarded;
            this.state.count = draft.length;
            if (this.state.activeIndex === -1) this.state.activeIndex = 0;
          }
        }
      } while (performance.now() < deadline);
      let reveal = false;
      if (!replacing) {
        this.state.count = draft.length;
        reveal = this.revealFirst && draft.length > 0;
        if (reveal) {
          this.revealFirst = false;
          this.state.activeIndex = 0;
        }
      } else if (done) {
        const previous =
          this.state.activeIndex >= 0
            ? absoluteMatch(
                this.matches[this.state.activeIndex],
                this.discarded,
              )
            : undefined;
        this.matches = draft;
        this.discarded = discarded;
        this.state.count = draft.length;
        this.state.activeIndex = this.resolveActive(previous, draft, discarded);
      }
      if (done) this.state.limited = limited;
      this.state.searching = !done || this.pending;
      if (done) {
        scan.return(undefined);
        this.scan = null;
        this.clearTask();
      }
      this.changed(reveal);
      // A host callback can cancel, replace the query, write, or destroy WTerm.
      if (this.scan === scan) this.schedule(tick);
      else if (!this.scan && this.pending && !this.held) this.resume(core);
    };
    this.schedule(tick);
  }

  /**
   * Keep the active match by absolute identity, so an evicted scrollback line
   * cannot slide the selection onto its neighbour, or pick the nearest survivor
   * in the last navigation direction.
   */
  private resolveActive(
    previous: AbsoluteMatch | undefined,
    matches: SearchMatch[],
    discarded: number,
  ): number {
    if (!matches.length) return -1;
    if (!previous) return 0;
    const current = (index: number) => absoluteMatch(matches[index], discarded);
    for (let i = 0; i < matches.length; i++) {
      const { start, end } = current(i);
      if (
        start.row === previous.start.row &&
        start.col === previous.start.col &&
        end.row === previous.end.row &&
        end.col === previous.end.col
      )
        return i;
    }
    const order = (index: number) =>
      comparePositions(current(index).start, previous.start);
    if (this.direction === 1) {
      for (let i = 0; i < matches.length; i++) if (order(i) > 0) return i;
      return 0;
    }
    for (let i = matches.length - 1; i >= 0; i--) if (order(i) < 0) return i;
    return matches.length - 1;
  }

  private schedule(tick: () => void): void {
    // A task boundary lets input and painting run between 4 ms slices without
    // the minimum delay browsers impose on repeatedly nested zero-delay timers.
    if (typeof MessageChannel === "undefined") {
      this.timer = setTimeout(tick, 0);
    } else {
      const channel = (this.channel ??= new MessageChannel());
      channel.port1.onmessage = tick;
      channel.port2.postMessage(null);
    }
  }

  private clearTask(): void {
    if (this.timer !== null) clearTimeout(this.timer);
    this.timer = null;
    if (this.channel) {
      this.channel.port1.onmessage = null;
      this.channel.port1.close();
      this.channel.port2.close();
      this.channel = null;
    }
  }

  navigate(direction: 1 | -1): boolean {
    if (!this.matches.length) return false;
    this.direction = direction;
    const active = this.state.activeIndex;
    this.state.activeIndex =
      active === -1
        ? direction === 1
          ? 0
          : this.matches.length - 1
        : (active + direction + this.matches.length) % this.matches.length;
    this.revealFirst = false;
    this.changed(true);
    return true;
  }

  cancel(): void {
    this.clearTask();
    this.scan?.return(undefined);
    this.scan = null;
    this.generation++;
    this.held = false;
    this.pending = false;
    this.matches = [];
    this.state.count = 0;
    this.state.activeIndex = -1;
    this.state.searching = false;
    this.state.limited = false;
  }
}
