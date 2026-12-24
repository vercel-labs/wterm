import { beforeEach, describe, expect, it } from "vitest";
import { WasmBridge } from "../wasm-bridge.js";

describe("application color overrides", () => {
  let bridge: WasmBridge;

  beforeEach(async () => {
    bridge = await WasmBridge.load();
    bridge.init(20, 4);
  });

  it("reports nothing while the host theme supplies every color", () => {
    expect(bridge.getColorOverrides()).toEqual({});
  });

  it("keeps the background an OSC 11 set asks for until OSC 111 restores it", () => {
    bridge.writeString("\x1b]11;rgb:2626/2626/2626\x07");
    expect(bridge.getColorOverrides()).toEqual({ background: 0x262626 });
    expect(bridge.getResponse()).toBeNull();
    bridge.writeString("\x1b]111\x07");
    expect(bridge.getColorOverrides()).toEqual({});
  });

  it("answers an OSC 11 query with the color the application pinned", () => {
    bridge.writeString("\x1b]11;rgb:2626/2626/2626\x07");
    bridge.writeString("\x1b]11;?\x07");
    expect(bridge.getResponse()).toBe("\x1b]11;rgb:2626/2626/2626\x07");
  });

  it("keeps OSC 10 and 12 colors until OSC 110 and 112 restore them", () => {
    bridge.writeString("\x1b]10;#0a0b0c\x07\x1b]12;rgb:f/0/0\x07");
    expect(bridge.getColorOverrides()).toEqual({
      foreground: 0x0a0b0c,
      cursor: 0xff0000,
    });
    bridge.writeString("\x1b]110\x07\x1b]112\x07");
    expect(bridge.getColorOverrides()).toEqual({});
  });

  it("treats OSC 110, 111 and 112 with an empty parameter as the reset", () => {
    bridge.writeString(
      "\x1b]10;#0a0b0c\x07\x1b]11;#262626\x07\x1b]12;#ff0000\x07",
    );
    expect(bridge.getColorOverrides()).toEqual({
      foreground: 0x0a0b0c,
      background: 0x262626,
      cursor: 0xff0000,
    });
    bridge.writeString("\x1b]110;\x07\x1b]111;\x07\x1b]112;\x07");
    expect(bridge.getColorOverrides()).toEqual({});
  });

  it("drops every override when the terminal resets", () => {
    bridge.writeString("\x1b]11;#262626\x07");
    bridge.init(20, 4);
    expect(bridge.getColorOverrides()).toEqual({});
  });
});
