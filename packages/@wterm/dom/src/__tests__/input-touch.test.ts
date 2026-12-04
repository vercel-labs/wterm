import type { TerminalCore } from "@wterm/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { InputHandler } from "../input.js";

describe("touch input", () => {
  let container: HTMLElement;
  let textarea: HTMLTextAreaElement;
  let handler: InputHandler;
  let received: string[];
  let bridge: TerminalCore | null;
  let matchMediaDescriptor: PropertyDescriptor | undefined;

  beforeEach(() => {
    matchMediaDescriptor = Object.getOwnPropertyDescriptor(
      window,
      "matchMedia",
    );
    Object.defineProperty(window, "matchMedia", {
      configurable: true,
      value: (query: string) => ({ matches: query === "(pointer: coarse)" }),
    });
    container = document.createElement("div");
    document.body.appendChild(container);
    received = [];
    bridge = null;
    handler = new InputHandler(
      container,
      (data) => received.push(data),
      () => bridge,
      () => ({ charWidth: 8, rowHeight: 17 }),
    );
    textarea = container.querySelector("textarea")!;
    handler.focus();
  });

  afterEach(() => {
    vi.useRealTimers();
    handler.destroy();
    container.remove();
    if (matchMediaDescriptor) {
      Object.defineProperty(window, "matchMedia", matchMediaDescriptor);
    } else {
      Reflect.deleteProperty(window, "matchMedia");
    }
  });

  function deleteInput(): void {
    textarea.value = "";
    textarea.dispatchEvent(
      new InputEvent("input", { inputType: "deleteContentBackward" }),
    );
  }

  function edit(value: string, inputType: string): void {
    textarea.value = value;
    textarea.dispatchEvent(new InputEvent("input", { inputType }));
  }

  function keydown(key: string): KeyboardEvent {
    const event = new KeyboardEvent("keydown", {
      key,
      code: key,
      cancelable: true,
    });
    textarea.dispatchEvent(event);
    return event;
  }

  function paste(clipboardData?: { getData: () => string }): Event {
    const event = new Event("paste", { cancelable: true });
    if (clipboardData) {
      Object.defineProperty(event, "clipboardData", { value: clipboardData });
    }
    textarea.dispatchEvent(event);
    return event;
  }

  it("keeps a touchable input target at the cursor", () => {
    expect(textarea.style.left).toBe("0px");
    expect(textarea.style.opacity).toBe("1");
    expect(textarea.style.pointerEvents).toBe("auto");
    expect(textarea.style.width).toBe("var(--term-cell-width, 1ch)");
    expect(textarea.style.height).toBe("var(--term-row-height)");
    expect(textarea.value).toBe("\u200b");
    expect(textarea.selectionStart).toBe(1);
  });

  it("reports the initial Backspace once and each input-only repeat", () => {
    vi.useFakeTimers();
    expect(keydown("Backspace").defaultPrevented).toBe(false);
    expect(received).toEqual(["\x7f"]);

    deleteInput();
    expect(received).toEqual(["\x7f"]);
    deleteInput();
    deleteInput();
    vi.advanceTimersByTime(100);
    expect(received).toEqual(["\x7f", "\x7f", "\x7f"]);
    expect(textarea.value).toBe("\u200b");
  });

  it("accepts input-only deletion and preserves Kitty encoding", () => {
    vi.useFakeTimers();
    bridge = {
      kittyKeyboardFlags: () => 31,
      cursorKeysApp: () => false,
    } as TerminalCore;
    deleteInput();
    vi.advanceTimersByTime(100);
    expect(received).toEqual(["\x1b[127u"]);

    const backspace = keydown("Backspace");
    deleteInput();
    expect(backspace.defaultPrevented).toBe(false);
    expect(received).toEqual(["\x1b[127u", "\x1b[127u"]);
  });

  it("waits briefly before sending an input-only deletion of the placeholder", () => {
    vi.useFakeTimers();
    deleteInput();
    expect(received).toEqual([]);
    vi.advanceTimersByTime(100);
    expect(received).toEqual(["\x7f"]);
    expect(textarea.value).toBe("\u200b");
  });

  it("sends a waiting deletion before the next input", () => {
    deleteInput();
    edit("\u200bx", "insertText");
    expect(received).toEqual(["\x7f", "x"]);
  });

  it("ignores the placeholder a keyboard deletes as trailing space before Enter", () => {
    vi.useFakeTimers();
    const paste = new Event("paste", { cancelable: true });
    Object.defineProperty(paste, "clipboardData", {
      value: { getData: () => "git status" },
    });
    textarea.dispatchEvent(paste);
    deleteInput();
    keydown("Enter");
    edit("\u200b\n", "insertLineBreak");
    vi.advanceTimersByTime(1000);
    expect(received).toEqual(["git status", "\r"]);
  });

  it("lets unmapped keys reach the textarea and keeps what they insert", () => {
    expect(keydown("Unidentified").defaultPrevented).toBe(false);
    edit("\u200bhello", "insertText");
    expect(received).toEqual(["hello"]);
    expect(textarea.value).toBe("\u200bhello");
  });

  it("does not resend a word the keyboard recomposes before a space", () => {
    edit("\u200bl", "insertText");
    edit("\u200bls", "insertText");
    textarea.dispatchEvent(new CompositionEvent("compositionstart"));
    edit("\u200bls", "insertCompositionText");
    textarea.dispatchEvent(
      new CompositionEvent("compositionend", { data: "ls" }),
    );
    edit("\u200bls ", "insertText");
    expect(received).toEqual(["l", "s", " "]);
  });

  it("sends a keyboard's correction as deletes and the corrected text", () => {
    textarea.dispatchEvent(new CompositionEvent("compositionstart"));
    edit("\u200bt", "insertCompositionText");
    edit("\u200bte", "insertCompositionText");
    edit("\u200bteh", "insertCompositionText");
    edit("\u200bthe", "insertCompositionText");
    textarea.dispatchEvent(
      new CompositionEvent("compositionend", { data: "the" }),
    );
    expect(received).toEqual(["t", "e", "h", "\x7f\x7f", "he"]);
  });

  it("deletes typed text one character per Backspace", () => {
    edit("\u200bls", "insertText");
    edit("\u200bl", "deleteContentBackward");
    expect(received).toEqual(["ls", "\x7f"]);
  });

  it("deletes every code point of a grapheme the keyboard removed", () => {
    edit("\u200b\u2764\ufe0f", "insertText");
    edit("\u200b", "deleteContentBackward");
    expect(received).toEqual(["\u2764\ufe0f", "\x7f\x7f"]);
  });

  it("deletes a multi-codepoint emoji one code point per Backspace", () => {
    const family = "\u{1f468}\u200d\u{1f469}\u200d\u{1f467}";
    edit(`\u200b${family}`, "insertText");
    edit("\u200b", "deleteContentBackward");
    expect(received).toEqual([family, "\x7f".repeat(5)]);
  });

  it("replaces the placeholder with inserted text without a Backspace", () => {
    edit("hello", "insertText");
    expect(received).toEqual(["hello"]);
    expect(textarea.value).toBe("\u200bhello");

    vi.useFakeTimers();
    handler.resetTouchInput();
    deleteInput();
    expect(received).toEqual(["hello"]);
    vi.advanceTimersByTime(100);
    expect(received).toEqual(["hello", "\x7f"]);
  });

  it("does not count the placeholder when a selection is replaced", () => {
    edit("\u200bhello", "insertText");
    edit("x", "insertReplacementText");
    expect(received).toEqual(["hello", "\x7f\x7f\x7f\x7f\x7f", "x"]);
    expect(textarea.value).toBe("\u200bx");
  });

  it("sends Enter once when the keyboard inserts its line break", () => {
    edit("\u200bls", "insertText");
    expect(keydown("Enter").defaultPrevented).toBe(false);
    edit("\u200bls\n", "insertLineBreak");
    expect(received).toEqual(["ls", "\r"]);
    expect(textarea.value).toBe("\u200b");
  });

  it("sends a line break without an Enter key as Enter", () => {
    edit("\u200bls", "insertText");
    edit("\u200bls\n", "insertLineBreak");
    expect(received).toEqual(["ls", "\r"]);
    expect(textarea.value).toBe("\u200b");
  });

  it("sends a correction that arrives with the line break before Enter", () => {
    edit("\u200bteh", "insertText");
    keydown("Enter");
    edit("\u200bthe\n", "insertLineBreak");
    expect(received).toEqual(["teh", "\x7f\x7f", "he", "\r"]);
  });

  it("sends Enter on keyup when no line break arrives", () => {
    edit("\u200bls", "insertText");
    keydown("Enter");
    expect(received).toEqual(["ls"]);
    textarea.dispatchEvent(new KeyboardEvent("keyup", { key: "Enter" }));
    expect(received).toEqual(["ls", "\r"]);
    expect(textarea.value).toBe("\u200b");
    edit("\u200bx", "insertText");
    expect(received).toEqual(["ls", "\r", "x"]);
  });

  it("sends a Kitty Enter press before its release", () => {
    bridge = {
      kittyKeyboardFlags: () => 31,
      cursorKeysApp: () => false,
    } as TerminalCore;
    keydown("Enter");
    edit("\u200b\n", "insertLineBreak");
    textarea.dispatchEvent(
      new KeyboardEvent("keyup", { key: "Enter", code: "Enter" }),
    );
    expect(received).toEqual(["\x1b[13u", "\x1b[13;1:3u"]);
  });

  it("sends multi-line text from the keyboard as a paste", () => {
    bridge = { bracketedPaste: () => true } as TerminalCore;
    edit("\u200bab\ncd", "insertText");
    expect(received).toEqual(["\x1b[200~ab\ncd\x1b[201~"]);
    expect(textarea.value).toBe("\u200b");
  });

  it("sends a line break without an Enter key or line-break input as a paste", () => {
    bridge = { bracketedPaste: () => true } as TerminalCore;
    edit("\u200bls\n", "insertText");
    expect(received).toEqual(["\x1b[200~ls\n\x1b[201~"]);
  });

  it("sends Enter typed inside a composition as Enter", () => {
    textarea.dispatchEvent(new CompositionEvent("compositionstart"));
    edit("\u200bhi", "insertCompositionText");
    textarea.dispatchEvent(
      new KeyboardEvent("keydown", {
        key: "Enter",
        code: "Enter",
        isComposing: true,
        cancelable: true,
      }),
    );
    edit("\u200bhi\n", "insertCompositionText");
    textarea.dispatchEvent(
      new CompositionEvent("compositionend", { data: "hi" }),
    );
    expect(received).toEqual(["hi", "\r"]);
  });

  it("sends dropped text as a paste", () => {
    bridge = { bracketedPaste: () => true } as TerminalCore;
    edit("\u200bhi", "insertFromDrop");
    expect(received).toEqual(["\x1b[200~hi\x1b[201~"]);
  });

  it("forgets typed text after an intercepted paste", () => {
    edit("\u200bgi", "insertText");
    const paste = new Event("paste", { cancelable: true });
    Object.defineProperty(paste, "clipboardData", {
      value: { getData: () => "t status" },
    });
    textarea.dispatchEvent(paste);
    expect(textarea.value).toBe("\u200b");
    expect(received).toEqual(["gi", "t status"]);
  });

  it("sends nothing more when Enter splits the typed text", () => {
    edit("\u200bls -la", "insertText");
    keydown("Enter");
    edit("\u200bls\n -la", "insertLineBreak");
    expect(received).toEqual(["ls -la", "\r"]);
    expect(textarea.value).toBe("\u200b");
  });

  it("sends only Enter when the line break lands before the placeholder", () => {
    bridge = { bracketedPaste: () => true } as TerminalCore;
    expect(keydown("Enter").defaultPrevented).toBe(false);
    edit("\n\u200b", "insertLineBreak");
    expect(received).toEqual(["\r"]);
    expect(textarea.value).toBe("\u200b");
  });

  it("sends only Enter for a line break before the placeholder without a key press", () => {
    bridge = { bracketedPaste: () => true } as TerminalCore;
    edit("\n\u200b", "insertLineBreak");
    expect(received).toEqual(["\r"]);
    expect(textarea.value).toBe("\u200b");
  });

  it("drops a waiting placeholder deletion before an input-only line break", () => {
    vi.useFakeTimers();
    deleteInput();
    expect(received).toEqual([]);
    edit("\u200b\n", "insertLineBreak");
    expect(received).toEqual(["\r"]);
    vi.advanceTimersByTime(1000);
    expect(received).toEqual(["\r"]);
    expect(textarea.value).toBe("\u200b");
  });

  it("drops a waiting placeholder deletion before an input-only paragraph break", () => {
    vi.useFakeTimers();
    deleteInput();
    expect(received).toEqual([]);
    edit("\u200b\n", "insertParagraph");
    expect(received).toEqual(["\r"]);
    vi.advanceTimersByTime(1000);
    expect(received).toEqual(["\r"]);
  });

  it("forgets typed text after a key the terminal handles", () => {
    edit("\u200bgi", "insertText");
    expect(keydown("Tab").defaultPrevented).toBe(true);
    expect(textarea.value).toBe("\u200b");
    edit("\u200bt", "insertText");
    expect(received).toEqual(["gi", "\t", "t"]);
  });

  it("forgets typed text on blur", () => {
    edit("\u200bls", "insertText");
    textarea.blur();
    handler.focus();
    expect(textarea.value).toBe("\u200b");
    edit("\u200bx", "insertText");
    expect(received).toEqual(["ls", "x"]);
  });

  it("starts over after a long line ends in a space", () => {
    const word = "a".repeat(300);
    edit(`\u200b${word} `, "insertText");
    expect(received).toEqual([`${word} `]);
    expect(textarea.value).toBe("\u200b");
  });

  it("accepts native paste when clipboardData is unavailable", () => {
    bridge = { bracketedPaste: () => true } as TerminalCore;
    const paste = new Event("paste", { cancelable: true });
    textarea.dispatchEvent(paste);
    expect(paste.defaultPrevented).toBe(false);
    edit("\u200bhello\x1b[201~", "insertFromPaste");
    expect(received).toEqual(["\x1b[200~hello[201~\x1b[201~"]);
  });

  it("forgets a native paste before the next edit", () => {
    bridge = { bracketedPaste: () => true } as TerminalCore;
    const paste = new Event("paste", { cancelable: true });
    textarea.dispatchEvent(paste);
    expect(paste.defaultPrevented).toBe(false);
    edit("\u200bsecret", "insertFromPaste");
    expect(received).toEqual(["\x1b[200~secret\x1b[201~"]);
    // The paste belongs to the terminal now, so the input target starts over
    // and the next edit cannot diff against the pasted text.
    expect(textarea.value).toBe("\u200b");
    edit("\u200bhello", "insertText");
    expect(received).toEqual(["\x1b[200~secret\x1b[201~", "hello"]);
  });

  it("keeps pasted zero-width spaces when the paste follows the placeholder", () => {
    bridge = { bracketedPaste: () => true } as TerminalCore;
    expect(paste().defaultPrevented).toBe(false);
    edit("\u200bfoo\u200bbar", "insertFromPaste");
    expect(received).toEqual(["\x1b[200~foo\u200bbar\x1b[201~"]);
    expect(textarea.value).toBe("\u200b");
  });

  it("keeps pasted zero-width spaces when the paste replaces the placeholder", () => {
    bridge = { bracketedPaste: () => true } as TerminalCore;
    expect(paste().defaultPrevented).toBe(false);
    edit("foo\u200bbar", "insertFromPaste");
    expect(received).toEqual(["\x1b[200~foo\u200bbar\x1b[201~"]);
    expect(textarea.value).toBe("\u200b");
    edit("\u200bx", "insertText");
    expect(received).toEqual(["\x1b[200~foo\u200bbar\x1b[201~", "x"]);
  });

  it("keeps pasted zero-width spaces when the placeholder trails the paste", () => {
    bridge = { bracketedPaste: () => true } as TerminalCore;
    expect(paste().defaultPrevented).toBe(false);
    edit("foo\u200bbar\u200b", "insertFromPaste");
    expect(received).toEqual(["\x1b[200~foo\u200bbar\x1b[201~"]);
    expect(textarea.value).toBe("\u200b");
  });

  it("sends a clipboardData-less paste during composition as a paste and starts over", () => {
    bridge = { bracketedPaste: () => true } as TerminalCore;
    textarea.dispatchEvent(new CompositionEvent("compositionstart"));
    expect(paste().defaultPrevented).toBe(false);
    edit("\u200bpasted", "insertText");
    expect(received).toEqual(["\x1b[200~pasted\x1b[201~"]);
    expect(textarea.value).toBe("\u200b");
    edit("\u200bx", "insertText");
    expect(received).toEqual(["\x1b[200~pasted\x1b[201~", "x"]);
    expect(textarea.value).toBe("\u200bx");
  });

  it("sends a clipboardData-less paste that arrives as an insertText as a paste", () => {
    bridge = { bracketedPaste: () => true } as TerminalCore;
    expect(paste().defaultPrevented).toBe(false);
    edit("\u200bsecret", "insertText");
    expect(received).toEqual(["\x1b[200~secret\x1b[201~"]);
    expect(textarea.value).toBe("\u200b");
    edit("\u200bx", "insertText");
    expect(received).toEqual(["\x1b[200~secret\x1b[201~", "x"]);
  });

  it("keeps a clipboardData-less paste for the input that follows compositionend", () => {
    bridge = { bracketedPaste: () => true } as TerminalCore;
    textarea.dispatchEvent(new CompositionEvent("compositionstart"));
    expect(paste().defaultPrevented).toBe(false);
    textarea.dispatchEvent(
      new CompositionEvent("compositionend", { data: "" }),
    );
    edit("\u200bsecret", "insertText");
    expect(received).toEqual(["\x1b[200~secret\x1b[201~"]);
    expect(textarea.value).toBe("\u200b");
    edit("\u200bx", "insertText");
    expect(received).toEqual(["\x1b[200~secret\x1b[201~", "x"]);
  });

  it("starts the input target over when a clipboardData-less paste adds no text", () => {
    edit("\u200bhi", "insertText");
    expect(received).toEqual(["hi"]);
    expect(paste({ getData: () => "" }).defaultPrevented).toBe(false);
    edit("\u200bhi", "insertText");
    expect(received).toEqual(["hi"]);
    expect(textarea.value).toBe("\u200b");
    edit("\u200bx", "insertText");
    expect(received).toEqual(["hi", "x"]);
  });

  it("sends preedit as it changes and replaces it on conversion", () => {
    textarea.dispatchEvent(new CompositionEvent("compositionstart"));
    expect(textarea.value).toBe("\u200b");
    edit("\u200b\u306b\u307b\u3093\u3054", "insertCompositionText");
    expect(received).toEqual(["\u306b\u307b\u3093\u3054"]);
    edit("\u200b\u65e5\u672c\u8a9e", "insertCompositionText");
    textarea.dispatchEvent(
      new CompositionEvent("compositionend", { data: "\u65e5\u672c\u8a9e" }),
    );
    edit("\u200b\u65e5\u672c\u8a9e", "insertText");
    expect(received).toEqual([
      "\u306b\u307b\u3093\u3054",
      "\x7f\x7f\x7f\x7f",
      "\u65e5\u672c\u8a9e",
    ]);
  });
});
