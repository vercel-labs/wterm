import type { TerminalCore } from "@wterm/core";
import * as buffer from "./buffer.js";

const MAX_TEXT_LENGTH = 16 * 1024 * 1024;

/** Copy cell text in small batches without mounting retained history. */
export function* scanText(
  core: TerminalCore,
  limit = MAX_TEXT_LENGTH,
  startRow = 0,
  endRow = buffer.retainedRowCount(core),
  maxHistoryCols = Infinity,
): Generator<void, string> {
  const history = core.getScrollbackCount();
  const parts: string[] = [];
  let chunk = "";
  let length = 0;
  let work = 0;
  let previousWrap = false;
  const append = (text: string) => {
    length += text.length;
    if (length > limit)
      throw new RangeError(
        "Terminal text exceeds 16,777,216 UTF-16 code units",
      );
    chunk += text;
    if (chunk.length >= 8192) {
      parts.push(chunk);
      chunk = "";
    }
  };
  for (let row = startRow; row < endRow; row++) {
    const info = buffer.rowInfo(core, history, row, maxHistoryCols);
    if (row > startRow && !(previousWrap && info.metadata?.continuesPrevious))
      append("\n");
    previousWrap = info.metadata?.wrapsToNext ?? false;
    append(
      buffer.extractRowText(
        core,
        history,
        row,
        0,
        info.cols,
        !previousWrap,
        info,
      ),
    );
    work += info.cols + 1;
    while (work >= 256) {
      work -= 256;
      yield;
    }
  }
  parts.push(chunk);
  return parts.join("");
}

/**
 * Read retained history rows between two mounted rows. Rows wider than the
 * grid are clipped to the mounted width, so the text matches what the mounted
 * rows show. Returns null for a range outside retained history or one that
 * exceeds the remaining text budget.
 */
export function readHistoryText(
  core: TerminalCore,
  start: number,
  end: number,
  limit: number,
) {
  const history = core.getScrollbackCount();
  if (start < 0 || end > history || start >= end) return null;
  const cols = core.getCols();
  const scan = scanText(core, limit, start, end, cols);
  try {
    let result = scan.next();
    while (!result.done) result = scan.next();
    return {
      text: result.value,
      continuesPrevious: buffer.rowInfo(core, history, start, cols).metadata
        ?.continuesPrevious,
      wrapsToNext: buffer.rowInfo(core, history, end - 1, cols).metadata
        ?.wrapsToNext,
    };
  } catch (error) {
    if (error instanceof RangeError) return null;
    throw error;
  }
}

function aborted(message: string): DOMException {
  return new DOMException(message, "AbortError");
}

/** One cancellable capture, resumed only after WTerm paints its current state. */
export class TextCapture {
  private request: {
    resolve: (text: string) => void;
    reject: (error: unknown) => void;
    signal?: AbortSignal;
    abort: () => void;
    scan: Generator<void, string> | null;
  } | null = null;
  private task: ReturnType<typeof buffer.runSliced> | null = null;

  read(signal?: AbortSignal): Promise<string> {
    this.cancel(aborted("Replaced by another text capture"));
    if (signal?.aborted) return Promise.reject(signal.reason);
    return new Promise((resolve, reject) => {
      const abort = () => this.cancel(signal?.reason);
      this.request = { resolve, reject, signal, abort, scan: null };
      signal?.addEventListener("abort", abort, { once: true });
    });
  }

  resume(core: TerminalCore): void {
    const request = this.request;
    if (!request || request.scan) return;
    const scan = (request.scan = scanText(core));
    let text = "";
    this.task = buffer.runSliced(
      () => {
        try {
          const next = scan.next();
          if (next.done) text = next.value;
          return !!next.done;
        } catch (error) {
          this.cancel(error);
          return true;
        }
      },
      () => {
        this.release();
        request.resolve(text);
      },
    );
  }

  cancel(error?: unknown): void {
    const request = this.request;
    if (!request) return;
    this.release();
    request.reject(
      error === undefined
        ? aborted("Terminal changed during text capture")
        : error,
    );
  }

  private release(): void {
    this.task?.cancel();
    this.task = null;
    this.request?.signal?.removeEventListener("abort", this.request.abort);
    this.request?.scan?.return("");
    this.request = null;
  }
}
