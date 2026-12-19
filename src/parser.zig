pub const MAX_PARAMS: u8 = 16;
pub const MAX_INTERMEDIATES: u8 = 2;
pub const MAX_OSC: u16 = 512;
pub const MAX_APC: u16 = 16384;

pub const Action = enum {
    none,
    print,
    execute,
    csi_dispatch,
    esc_dispatch,
    osc_dispatch,
    unsupported_apc,
};

pub const State = enum {
    ground,
    utf8,
    escape,
    escape_intermediate,
    csi_param,
    csi_intermediate,
    csi_ignore,
    osc_string,
    apc_string,
    apc_escape,
};

pub const Parser = struct {
    state: State = .ground,

    // Data associated with the last action
    print_char: u21 = 0,
    execute_byte: u8 = 0,

    // CSI / ESC collected data
    params: [MAX_PARAMS]u16 = [_]u16{0} ** MAX_PARAMS,
    param_count: u8 = 0,
    params_full: bool = false,
    subparam: [MAX_PARAMS]bool = [_]bool{false} ** MAX_PARAMS,
    intermediates: [MAX_INTERMEDIATES]u8 = [_]u8{0} ** MAX_INTERMEDIATES,
    intermediate_count: u8 = 0,
    csi_private: u8 = 0,

    // OSC collected data
    osc_data: [MAX_OSC]u8 = undefined,
    osc_len: u16 = 0,
    osc_truncated: bool = false,
    /// The OSC ended with BEL rather than ST, so replies end the same way.
    osc_bel: bool = false,
    apc_len: u16 = 0,
    apc_truncated: bool = false,

    // UTF-8 decoder
    utf8_buf: [4]u8 = undefined,
    utf8_remaining: u3 = 0,
    utf8_expected: u3 = 0,

    pub fn feed(self: *Parser, byte: u8) Action {
        // ESC always starts a new sequence (except in OSC where ST = ESC \ terminates)
        if (byte == 0x1B) {
            if (self.state == .osc_string) {
                self.state = .escape;
                self.osc_bel = false;
                return .osc_dispatch;
            }
            if (self.state == .apc_string or self.state == .apc_escape) {
                self.state = .apc_escape;
                return .none;
            }
            self.enterEscape();
            return .none;
        }

        // CAN (0x18) and SUB (0x1A) cancel any sequence
        if (byte == 0x18 or byte == 0x1A) {
            self.state = .ground;
            return .none;
        }

        return switch (self.state) {
            .ground => self.handleGround(byte),
            .utf8 => self.handleUtf8(byte),
            .escape => self.handleEscape(byte),
            .escape_intermediate => self.handleEscapeIntermediate(byte),
            .csi_param => self.handleCsiParam(byte),
            .csi_intermediate => self.handleCsiIntermediate(byte),
            .csi_ignore => self.handleCsiIgnore(byte),
            .osc_string => self.handleOscString(byte),
            .apc_string => self.handleApcString(byte),
            .apc_escape => self.handleApcEscape(byte),
        };
    }

    /// Consumes CSI digits and separators, leaving other bytes for feed.
    pub fn feedCsiParams(self: *Parser, data: []const u8) usize {
        var offset: usize = 0;
        while (offset < data.len) {
            const byte = data[offset];
            if (byte >= '0' and byte <= '9') {
                if (self.param_count == 0) self.param_count = 1;
                const index = self.param_count - 1;
                var value = self.params[index];
                while (offset < data.len and data[offset] >= '0' and data[offset] <= '9') : (offset += 1) {
                    value = value *| 10 +| @as(u16, data[offset] - '0');
                }
                if (!self.params_full) self.params[index] = value;
            } else if (byte == ';' or byte == ':') {
                _ = self.handleCsiParam(byte);
                offset += 1;
            } else break;
        }
        return offset;
    }

    fn enterEscape(self: *Parser) void {
        self.state = .escape;
        self.intermediate_count = 0;
        self.csi_private = 0;
    }

    /// Starts collecting CSI parameters. Parameter slots are cleared as they
    /// are entered, so handlers only ever see slots below `param_count`.
    pub fn enterCsi(self: *Parser) void {
        self.state = .csi_param;
        self.param_count = 0;
        self.params_full = false;
        self.intermediate_count = 0;
        self.csi_private = 0;
        self.params[0] = 0;
        self.subparam[0] = false;
    }

    // -- Ground state --

    fn handleGround(self: *Parser, byte: u8) Action {
        if (byte < 0x20) {
            self.execute_byte = byte;
            return .execute;
        }
        if (byte < 0x7F) {
            self.print_char = byte;
            return .print;
        }
        if (byte == 0x7F) {
            self.execute_byte = 0x7F;
            return .execute;
        }

        // UTF-8 multi-byte sequences
        if (byte >= 0xC0 and byte <= 0xDF) {
            self.utf8_buf[0] = byte;
            self.utf8_expected = 2;
            self.utf8_remaining = 1;
            self.state = .utf8;
            return .none;
        }
        if (byte >= 0xE0 and byte <= 0xEF) {
            self.utf8_buf[0] = byte;
            self.utf8_expected = 3;
            self.utf8_remaining = 2;
            self.state = .utf8;
            return .none;
        }
        if (byte >= 0xF0 and byte <= 0xF7) {
            self.utf8_buf[0] = byte;
            self.utf8_expected = 4;
            self.utf8_remaining = 3;
            self.state = .utf8;
            return .none;
        }

        return .none;
    }

    // -- UTF-8 continuation --

    fn handleUtf8(self: *Parser, byte: u8) Action {
        if (byte >= 0x80 and byte <= 0xBF) {
            const idx = self.utf8_expected - self.utf8_remaining;
            self.utf8_buf[idx] = byte;
            self.utf8_remaining -= 1;
            if (self.utf8_remaining == 0) {
                self.state = .ground;
                if (decodeUtf8Valid(self.utf8_buf[0..self.utf8_expected])) |cp| {
                    self.print_char = cp;
                    return .print;
                }
                return .none;
            }
            return .none;
        }
        // Invalid continuation: go back to ground and reprocess
        self.state = .ground;
        return self.handleGround(byte);
    }

    // -- Escape state --

    fn handleEscape(self: *Parser, byte: u8) Action {
        if (byte == '[') {
            self.enterCsi();
            return .none;
        }
        if (byte == ']') {
            self.state = .osc_string;
            self.osc_len = 0;
            self.osc_truncated = false;
            return .none;
        }
        if (byte == '_') {
            self.state = .apc_string;
            self.apc_len = 0;
            self.apc_truncated = false;
            return .none;
        }
        if (byte >= 0x20 and byte <= 0x2F) {
            self.collectIntermediate(byte);
            self.state = .escape_intermediate;
            return .none;
        }
        if (byte >= 0x30 and byte <= 0x7E) {
            self.execute_byte = byte;
            self.state = .ground;
            return .esc_dispatch;
        }
        // C0 controls during escape
        if (byte < 0x20) {
            self.execute_byte = byte;
            return .execute;
        }
        self.state = .ground;
        return .none;
    }

    // -- Escape intermediate --

    fn handleEscapeIntermediate(self: *Parser, byte: u8) Action {
        if (byte >= 0x20 and byte <= 0x2F) {
            self.collectIntermediate(byte);
            return .none;
        }
        if (byte >= 0x30 and byte <= 0x7E) {
            self.execute_byte = byte;
            self.state = .ground;
            return .esc_dispatch;
        }
        if (byte < 0x20) {
            self.execute_byte = byte;
            return .execute;
        }
        self.state = .ground;
        return .none;
    }

    // -- CSI param state --

    fn handleCsiParam(self: *Parser, byte: u8) Action {
        if (byte >= '0' and byte <= '9') {
            if (!self.params_full) {
                const idx = if (self.param_count == 0) blk: {
                    self.param_count = 1;
                    break :blk @as(u8, 0);
                } else self.param_count - 1;
                const digit: u16 = byte - '0';
                self.params[idx] = self.params[idx] *| 10 +| digit;
            }
            return .none;
        }
        if (byte == ';' or byte == ':') {
            if (self.param_count < MAX_PARAMS) {
                if (self.param_count == 0) self.param_count = 1;
                const next = self.param_count;
                self.param_count += 1;
                self.params[next] = 0;
                self.subparam[next] = byte == ':';
            } else {
                self.params_full = true;
            }
            return .none;
        }
        if (byte == '?' or byte == '>' or byte == '<' or byte == '=' or byte == '!') {
            self.csi_private = byte;
            return .none;
        }
        if (byte >= 0x20 and byte <= 0x2F) {
            self.collectIntermediate(byte);
            self.state = .csi_intermediate;
            return .none;
        }
        if (byte >= 0x40 and byte <= 0x7E) {
            self.execute_byte = byte;
            self.state = .ground;
            return .csi_dispatch;
        }
        // C0 controls during CSI
        if (byte < 0x20) {
            self.execute_byte = byte;
            return .execute;
        }
        self.state = .csi_ignore;
        return .none;
    }

    // -- CSI intermediate --

    fn handleCsiIntermediate(self: *Parser, byte: u8) Action {
        if (byte >= 0x20 and byte <= 0x2F) {
            self.collectIntermediate(byte);
            return .none;
        }
        if (byte >= 0x40 and byte <= 0x7E) {
            self.execute_byte = byte;
            self.state = .ground;
            return .csi_dispatch;
        }
        if (byte < 0x20) {
            self.execute_byte = byte;
            return .execute;
        }
        self.state = .csi_ignore;
        return .none;
    }

    // -- CSI ignore --

    fn handleCsiIgnore(self: *Parser, byte: u8) Action {
        if (byte >= 0x40 and byte <= 0x7E) {
            self.state = .ground;
        }
        return .none;
    }

    // -- OSC string --

    fn handleOscString(self: *Parser, byte: u8) Action {
        if (byte == 0x07) {
            self.state = .ground;
            self.osc_bel = true;
            return .osc_dispatch;
        }
        if (byte >= 0x20 and byte != 0x7F) {
            if (self.osc_len < MAX_OSC) {
                self.osc_data[self.osc_len] = byte;
                self.osc_len += 1;
            } else {
                self.osc_truncated = true;
            }
        }
        return .none;
    }

    fn handleApcString(self: *Parser, byte: u8) Action {
        if (byte >= 0x20 and byte != 0x7F) {
            if (self.apc_len < MAX_APC) {
                self.apc_len += 1;
            } else {
                self.apc_truncated = true;
            }
        }
        return .none;
    }

    /// Collects OSC payload bytes until BEL, ESC, CAN or SUB, which are left
    /// for `feed` to handle.
    pub fn feedOscString(self: *Parser, data: []const u8) usize {
        var i: usize = 0;
        while (i < data.len) : (i += 1) {
            const byte = data[i];
            if (byte == 0x07 or byte == 0x1B or byte == 0x18 or byte == 0x1A) break;
            if (byte >= 0x20 and byte != 0x7F) {
                if (self.osc_len < MAX_OSC) {
                    self.osc_data[self.osc_len] = byte;
                    self.osc_len += 1;
                } else {
                    self.osc_truncated = true;
                }
            }
        }
        return i;
    }

    /// Counts APC payload bytes until ESC, CAN or SUB, which are left for
    /// `feed` to handle.
    pub fn feedApcString(self: *Parser, data: []const u8) usize {
        var i: usize = 0;
        while (i < data.len) : (i += 1) {
            const byte = data[i];
            if (byte == 0x1B or byte == 0x18 or byte == 0x1A) break;
            if (byte >= 0x20 and byte != 0x7F) {
                if (self.apc_len < MAX_APC) {
                    self.apc_len += 1;
                } else {
                    self.apc_truncated = true;
                }
            }
        }
        return i;
    }

    fn handleApcEscape(self: *Parser, byte: u8) Action {
        if (byte == '\\') {
            self.state = .ground;
            return .unsupported_apc;
        }
        self.state = .ground;
        // An ESC that is not followed by ST starts a fresh escape sequence;
        // reprocess its following byte so malformed APC data cannot swallow
        // an ordinary CSI/ESC command.
        return self.handleEscape(byte);
    }

    // -- Helpers --

    fn collectIntermediate(self: *Parser, byte: u8) void {
        if (self.intermediate_count < MAX_INTERMEDIATES) {
            self.intermediates[self.intermediate_count] = byte;
            self.intermediate_count += 1;
        }
    }

    pub fn getParam(self: *const Parser, idx: u8, default: u16) u16 {
        if (idx >= self.param_count) return default;
        const val = self.params[idx];
        return if (val == 0) default else val;
    }
};

/// Bytes in the UTF-8 sequence a lead byte starts, as the ground state reads it; 0 when not a lead.
pub fn utf8SequenceLength(lead: u8) u8 {
    if (lead >= 0xC0 and lead <= 0xDF) return 2;
    if (lead >= 0xE0 and lead <= 0xEF) return 3;
    if (lead >= 0xF0 and lead <= 0xF7) return 4;
    return 0;
}

pub fn utf8Continuations(bytes: []const u8) bool {
    for (bytes) |b| if (b < 0x80 or b > 0xBF) return false;
    return true;
}

/// Decodes one complete UTF-8 sequence, rejecting overlong forms, surrogates
/// and values above U+10FFFF.
pub fn decodeUtf8Valid(bytes: []const u8) ?u21 {
    if (bytes.len == 0) return null;
    const b0 = bytes[0];
    if (b0 < 0x80) return if (bytes.len == 1) b0 else null;
    const expected: usize = switch (b0) {
        0xC2...0xDF => 2,
        0xE0...0xEF => 3,
        0xF0...0xF4 => 4,
        else => return null,
    };
    if (bytes.len != expected) return null;
    var i: usize = 1;
    while (i < expected) : (i += 1) {
        if (bytes[i] < 0x80 or bytes[i] > 0xBF) return null;
    }
    const cp: u21 = switch (expected) {
        2 => (@as(u21, b0 & 0x1F) << 6) | @as(u21, bytes[1] & 0x3F),
        3 => (@as(u21, b0 & 0x0F) << 12) | (@as(u21, bytes[1] & 0x3F) << 6) | @as(u21, bytes[2] & 0x3F),
        4 => (@as(u21, b0 & 0x07) << 18) | (@as(u21, bytes[1] & 0x3F) << 12) | (@as(u21, bytes[2] & 0x3F) << 6) | @as(u21, bytes[3] & 0x3F),
        else => return null,
    };
    if (expected == 3 and (cp < 0x800 or (cp >= 0xD800 and cp <= 0xDFFF))) return null;
    if (expected == 4 and (cp < 0x10000 or cp > 0x10FFFF)) return null;
    return cp;
}

pub fn decodeUtf8(bytes: []const u8) u21 {
    return decodeUtf8Valid(bytes) orelse 0xFFFD;
}

test "bulk CSI parameters match bytewise parsing across every split" {
    const testing = @import("std").testing;
    const inputs = [_][]const u8{
        "m",
        ";m",
        "1;;3;m",
        "38;2;12;34;56;48;2;78;90;123m",
        "38;5;255;48;5;16m",
        "4:0;38:2::12:34:56m\x1b[4;0m",
        "65534;65535;65536;999999999999m",
        "0;" ** 15 ++ "1;2m",
        "0;" ** 15 ++ "1:2m",
        "12?3>4m",
        "<1;2=3m",
        "!p",
        "12\x073m",
        "1\x182m",
        "1\x1a2m",
        "12\x1b[3m",
        "5 q",
        "1$2mX",
        "1\x7f2mX",
        "1\x802mX",
    };
    for (inputs) |input| {
        for (0..input.len + 1) |split| {
            var fast = Parser{};
            var slow = Parser{};
            for ("\x1b[") |byte| {
                _ = fast.feed(byte);
                _ = slow.feed(byte);
            }
            for ([_][]const u8{ input[0..split], input[split..] }) |chunk| {
                var offset: usize = 0;
                while (offset < chunk.len) {
                    if (fast.state == .csi_param) {
                        const count = fast.feedCsiParams(chunk[offset..]);
                        for (chunk[offset .. offset + count]) |byte| {
                            try testing.expectEqual(Action.none, slow.feed(byte));
                        }
                        offset += count;
                    }
                    try testing.expectEqualDeep(slow.params, fast.params);
                    try testing.expectEqualDeep(slow.subparam, fast.subparam);
                    try testing.expectEqual(slow.param_count, fast.param_count);
                    try testing.expectEqual(slow.params_full, fast.params_full);
                    if (offset < chunk.len) {
                        const byte = chunk[offset];
                        try testing.expectEqual(slow.feed(byte), fast.feed(byte));
                        try testing.expectEqual(slow.print_char, fast.print_char);
                        try testing.expectEqual(slow.execute_byte, fast.execute_byte);
                        offset += 1;
                    }
                }
                try testing.expectEqual(slow.state, fast.state);
                try testing.expectEqual(slow.csi_private, fast.csi_private);
                try testing.expectEqual(slow.intermediate_count, fast.intermediate_count);
                try testing.expectEqualDeep(slow.intermediates, fast.intermediates);
            }
        }
    }
}

test "OSC marks payloads that exceed the collection buffer as truncated" {
    const testing = @import("std").testing;
    var parser = Parser{};
    _ = parser.feed(0x1b);
    _ = parser.feed(']');
    var i: usize = 0;
    while (i < MAX_OSC + 1) : (i += 1) {
        _ = parser.feed('x');
    }
    try testing.expect(parser.osc_truncated);
    try testing.expectEqual(MAX_OSC, parser.osc_len);
}

test "unsupported APC is consumed across split writes and resumes text" {
    const testing = @import("std").testing;
    var parser = Parser{};
    for ([_]u8{ 0x1b, '_' }) |byte| try testing.expectEqual(Action.none, parser.feed(byte));
    for ("Gf=100;QUJD") |byte| try testing.expectEqual(Action.none, parser.feed(byte));
    try testing.expectEqual(Action.none, parser.feed(0x1b));
    try testing.expectEqual(Action.unsupported_apc, parser.feed('\\'));
    try testing.expectEqual(Action.print, parser.feed('X'));
    try testing.expectEqual(@as(u21, 'X'), parser.print_char);
}

test "cancelled and oversized APC payloads do not leak bytes" {
    const testing = @import("std").testing;
    var parser = Parser{};
    for ([_]u8{ 0x1b, '_' }) |byte| _ = parser.feed(byte);
    for (0..MAX_APC + 100) |_| _ = parser.feed('A');
    try testing.expect(parser.apc_truncated);
    _ = parser.feed(0x18);
    try testing.expectEqual(State.ground, parser.state);
    try testing.expectEqual(Action.print, parser.feed('Z'));

    for ([_]u8{ 0x1b, '_' }) |byte| _ = parser.feed(byte);
    _ = parser.feed('G');
    _ = parser.feed(0x1a);
    try testing.expectEqual(State.ground, parser.state);
    try testing.expectEqual(Action.print, parser.feed('Y'));
}

test "parameters past MAX_PARAMS stay out of the last slot" {
    const testing = @import("std").testing;
    const input = "0;" ** 15 ++ "1;2m";
    var slow = Parser{};
    for ("\x1b[") |byte| _ = slow.feed(byte);
    for (input) |byte| _ = slow.feed(byte);
    try testing.expectEqual(@as(u8, MAX_PARAMS), slow.param_count);
    try testing.expect(slow.params_full);
    try testing.expectEqual(@as(u16, 1), slow.params[MAX_PARAMS - 1]);
    var fast = Parser{};
    for ("\x1b[") |byte| _ = fast.feed(byte);
    _ = fast.feedCsiParams(input);
    _ = fast.feed('m');
    try testing.expectEqual(@as(u8, MAX_PARAMS), fast.param_count);
    try testing.expect(fast.params_full);
    try testing.expectEqual(@as(u16, 1), fast.params[MAX_PARAMS - 1]);
}

test "strict UTF-8 decoding rejects overlong, surrogate and out-of-range forms" {
    const testing = @import("std").testing;
    const invalid = [_][]const u8{
        &.{0x80},                   &.{ 0xC0, 0x80 },          &.{ 0xC1, 0xBF },
        &.{0xC3},                   &.{ 0xE0, 0x80, 0x80 },    &.{ 0xE0, 0x9F, 0xBF },
        &.{ 0xED, 0xA0, 0x80 },     &.{ 0xED, 0xBF, 0xBF },    &.{ 0xE2, 0x82 },
        &.{ 0xE2, 0x28, 0xA1 },     &.{ 0xE2, 0x82, 0x28 },    &.{ 0xF0, 0x80, 0x80, 0x80 },
        &.{ 0xF0, 0x8F, 0xBF, 0xBF }, &.{ 0xF4, 0x90, 0x80, 0x80 }, &.{ 0xF5, 0x80, 0x80, 0x80 },
        &.{ 0xF7, 0xBF, 0xBF, 0xBF }, &.{ 0xF8, 0x88, 0x80, 0x80 }, &.{0xFF},
        &.{ 0xC2, 0x41 },           &.{ 0xC2, 0x80, 0x80 },
    };
    for (invalid) |bytes| try testing.expectEqual(@as(?u21, null), decodeUtf8Valid(bytes));
    try testing.expectEqual(@as(?u21, 'A'), decodeUtf8Valid("A"));
    try testing.expectEqual(@as(?u21, 0x80), decodeUtf8Valid("\xC2\x80"));
    try testing.expectEqual(@as(?u21, 0x7FF), decodeUtf8Valid("\xDF\xBF"));
    try testing.expectEqual(@as(?u21, 0x800), decodeUtf8Valid("\xE0\xA0\x80"));
    try testing.expectEqual(@as(?u21, 0xD7FF), decodeUtf8Valid("\xED\x9F\xBF"));
    try testing.expectEqual(@as(?u21, 0xE000), decodeUtf8Valid("\xEE\x80\x80"));
    try testing.expectEqual(@as(?u21, 0xFFFF), decodeUtf8Valid("\xEF\xBF\xBF"));
    try testing.expectEqual(@as(?u21, 0x10000), decodeUtf8Valid("\xF0\x90\x80\x80"));
    try testing.expectEqual(@as(?u21, 0x10FFFF), decodeUtf8Valid("\xF4\x8F\xBF\xBF"));
}

test "every Unicode scalar value round-trips through strict UTF-8" {
    const std = @import("std");
    var buf: [4]u8 = undefined;
    var cp: u21 = 0;
    while (cp <= 0x10FFFF) : (cp += 1) {
        if (cp >= 0xD800 and cp <= 0xDFFF) continue;
        const len = std.unicode.utf8Encode(cp, &buf) catch return error.TestUnexpectedResult;
        if (len == 1) {
            if (buf[0] >= 0x80) return error.TestUnexpectedResult;
        } else {
            if (utf8SequenceLength(buf[0]) != @as(u8, @intCast(len))) return error.TestUnexpectedResult;
            if (!utf8Continuations(buf[1..len])) return error.TestUnexpectedResult;
        }
        if ((decodeUtf8Valid(buf[0..len]) orelse 0) != cp) return error.TestUnexpectedResult;
        if (decodeUtf8(buf[0..len]) != cp) return error.TestUnexpectedResult;
    }
}
