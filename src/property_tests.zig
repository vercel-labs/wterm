const std = @import("std");
const testing = std.testing;
const cell_mod = @import("cell.zig");
const grid_mod = @import("grid.zig");
const grapheme_mod = @import("grapheme.zig");
const scrollback_mod = @import("scrollback.zig");
const Terminal = @import("terminal.zig").Terminal;
const Grid = grid_mod.Grid;
const Scrollback = scrollback_mod.Scrollback;
const Cell = cell_mod.Cell;
const ep = testing.expectEqual;
const ok = testing.expect;
const deep = testing.expectEqualDeep;
const strings = testing.expectEqualStrings;
const slices = testing.expectEqualSlices;
fn seeded(seed: u64) std.Random.DefaultPrng { return std.Random.DefaultPrng.init(0x9e3779b97f4a7c15 ^ seed *% 0xbf58476d1ce4e5b9); }

const Fixture = struct {
    term: Terminal,
    alt: Grid,
    sb: Scrollback,
    fn init(self: *Fixture, cols: u16, rows: u16, limit: u32) void {
        self.term = Terminal.init(cols, rows); self.alt = Grid.init(cols, rows); self.sb = .{ .limit = limit };
        self.term.alt_grid = &self.alt; self.term.scrollback = &self.sb;
    }
    fn deinit(self: *Fixture) void {
        _ = self.sb.setLimit(0); self.term.clusters.deinit(grid_mod.allocator); self.term.grid.deinit(); self.alt.deinit();
    }
};

fn checkCells(term: *const Terminal, cells: []const Cell) !void {
    var c: usize = 0;
    while (c < cells.len) : (c += 1) {
        const cell = cells[c];
        try ok(cell.width <= cell_mod.WIDTH_WIDE);
        if (cell.width == cell_mod.WIDTH_WIDE) { try ok(c + 1 < cells.len); try ep(cells[c + 1].width, cell_mod.WIDTH_CONTINUATION); }
        if (cell.width == cell_mod.WIDTH_CONTINUATION) { try ok(c > 0); try ep(cells[c - 1].width, cell_mod.WIDTH_WIDE); }
        if (cell.char & grapheme_mod.CLUSTER_BIT != 0) try ok(term.clusters.get(cell.char & ~grapheme_mod.CLUSTER_BIT) != null);
        if (cell.link != 0) try ok(term.hyperlinks.get(cell.link) != null);
        if (cell.fg > cell_mod.DEFAULT_COLOR) try ok(term.colors.get(cell.fg) != null);
        if (cell.bg > cell_mod.DEFAULT_COLOR) try ok(term.colors.get(cell.bg) != null);
    }
}

fn checkGrid(term: *const Terminal, g: *const Grid, cols: u16, rows: u16) !void {
    try ep(g.cols, cols); try ep(g.rows, rows); try ok(g.stride >= cols);
    try ok(g.capacity_rows != 0 and g.capacity_rows & (g.capacity_rows - 1) == 0 and g.capacity_rows >= rows and g.top_row < g.capacity_rows);
    var r: u16 = 0;
    while (r < rows) : (r += 1) {
        try ok(g.getWrapped(r) <= 2); const id = g.getRowId(r); try ok(id != 0);
        var k: u16 = r + 1; while (k < rows) : (k += 1) try ok(g.getRowId(k) != id);
        try checkCells(term, g.rowConst(r)[0..cols]);
    }
}

fn checkInvariants(t: *const Terminal, sb: *const Scrollback) !void {
    try ok(t.cursor_row < t.rows); try ok(t.cursor_col < t.cols);
    try ok(t.scroll_top < t.scroll_bottom and t.scroll_bottom <= t.rows);
    if (t.wrap_pending) try ep(t.cursor_col, t.cols - 1);
    try checkGrid(t, &t.grid, t.cols, t.rows);
    if (t.alt_grid) |ag| {
        try ok(ag.capacity_rows != 0 and ag.capacity_rows & (ag.capacity_rows - 1) == 0 and ag.top_row < ag.capacity_rows and ag.capacity_rows >= ag.rows and ag.stride >= ag.cols);
        if (t.using_alt_screen) try checkGrid(t, ag, t.cols, t.rows);
    }
    try ok(sb.count <= sb.lines.len and sb.count <= sb.limit);
    var i: u32 = 0;
    while (i < sb.count) : (i += 1) {
        const line = sb.getLine(i) orelse return error.TestUnexpectedResult; try ok(line.len <= line.capacity and line.len <= grid_mod.MAX_COLS and line.wrapped <= 2); try checkCells(t, line.cells[0..line.len]);
    }
}

const rand_text = [_][]const u8{ "a", "abcdefgh", "界", "👨‍👩‍👧", "e\u{301}", "x\r\ny", "\x1bM\x1bD\x1bE", "\x1b_a\x1b\\", "\x1b[31\x18m" };
const sgr_modes = [_]u16{ 0, 1, 4, 7, 31, 44 };
fn applyOp(t: *Terminal, rng: std.Random) void {
    var b: [64]u8 = undefined;
    if (rng.uintLessThan(u8, 12) == 0) {
        const c: u16 = if (rng.uintLessThan(u8, 3) == 0) 1 else rng.intRangeAtMost(u16, 1, 20); const r: u16 = if (rng.uintLessThan(u8, 3) == 0) 1 else rng.intRangeAtMost(u16, 1, 10);
        t.resize(c, r); return;
    }
    const s: []const u8 = switch (rng.uintLessThan(u8, 17)) {
        0...4 => rand_text[rng.uintLessThan(usize, rand_text.len)],
        5 => std.fmt.bufPrint(&b, "\x1b[{d};{d}H", .{ rng.intRangeAtMost(u16, 1, 40), rng.intRangeAtMost(u16, 1, 40) }) catch unreachable,
        6 => std.fmt.bufPrint(&b, "\x1b[{d}{c}", .{ rng.intRangeAtMost(u16, 1, 20), "ABCDEFGH"[rng.uintLessThan(u8, 8)] }) catch unreachable,
        7 => std.fmt.bufPrint(&b, "\x1b[{d}{c}", .{ rng.intRangeAtMost(u16, 0, 2), "JK"[rng.uintLessThan(u8, 2)] }) catch unreachable,
        8 => std.fmt.bufPrint(&b, "\x1b[{d}{c}", .{ rng.intRangeAtMost(u16, 1, 4), "@PMX"[rng.uintLessThan(u8, 4)] }) catch unreachable,
        9 => std.fmt.bufPrint(&b, "\x1b[{d};{d}r", .{ rng.intRangeAtMost(u16, 1, 12), rng.intRangeAtMost(u16, 1, 12) }) catch unreachable,
        10 => std.fmt.bufPrint(&b, "\x1b[{d}{c}", .{ rng.intRangeAtMost(u16, 1, 6), "STLM"[rng.uintLessThan(u8, 4)] }) catch unreachable,
        11 => std.fmt.bufPrint(&b, "\x1b[{d}m", .{sgr_modes[rng.uintLessThan(u8, 6)]}) catch unreachable,
        12 => std.fmt.bufPrint(&b, "\x1b[38;2;{d};{d};{d};48;5;{d}m", .{ rng.int(u8), rng.int(u8), rng.int(u8), rng.int(u8) }) catch unreachable,
        13 => if (rng.boolean()) "\x1b[?1049h" else "\x1b[?1049l",
        14 => std.fmt.bufPrint(&b, "\x1b]8;;https://e.test/{d}\x07", .{rng.intRangeAtMost(u16, 0, 99)}) catch unreachable,
        15 => "\x1b]8;;\x07",
        else => "\x1b]10;?\x07",
    };
    t.write(s);
}

test "terminal invariants hold across 200 seeded operation streams" {
    var seed: u64 = 0;
    while (seed < 200) : (seed += 1) {
        errdefer std.debug.print("invariant seed={d}\n", .{seed});
        var prng = seeded(seed); const rng = prng.random();
        var f: Fixture = undefined; f.init(rng.intRangeAtMost(u16, 2, 16), rng.intRangeAtMost(u16, 2, 7), 12); defer f.deinit();
        var n: u8 = 0; const steps = 15 + rng.uintLessThan(u8, 15);
        while (n < steps) : (n += 1) {
            applyOp(&f.term, rng); if (n == 7) f.term.resize(1, 1); if (n == 12) f.term.resize(12, 5); try checkInvariants(&f.term, &f.sb);
        }
    }
}

const stream_pool = [_][]const u8{
    "界", "中", "▀▄█", "👨‍👩‍👧", "e\u{301}", "\x1b]8;;\x07", "\x1b]10;?\x07", "\x1b]11;?\x1b\\", "\x1b]52;c;SGVsbG8=\x07",
    "\x1b_APC payload;\x1b\\", "\x07", "\x1bM", "\x18", "\x1a", "\xC3\x28\xE2\x82\xFF\xFE", "\x1b", "\x1b[0m", "\x1b[1;4:0;31m", "\x1b[?1049h", "\x1b[?1049l", "\x1b[2J", "\x1b[5A", "\x1b[3P",
};
fn app(buf: []u8, n: *usize, s: []const u8) void { @memcpy(buf[n.* .. n.* + s.len], s); n.* += s.len; }
fn fmtApp(buf: []u8, n: *usize, comptime f: []const u8, args: anytype) void { n.* += (std.fmt.bufPrint(buf[n.*..], f, args) catch unreachable).len; }
fn buildStream(buf: []u8, rng: std.Random) []const u8 {
    var n: usize = 0; const count = 14 + rng.uintLessThan(usize, 14); var i: usize = 0;
    while (i < count) : (i += 1) {
        switch (rng.uintLessThan(u8, 12)) {
            0...4 => { const len = 1 + rng.uintLessThan(u8, 8); var j: u8 = 0; while (j < len) : (j += 1) { buf[n] = 'a' + rng.uintLessThan(u8, 26); n += 1; } },
            5 => app(buf, &n, stream_pool[rng.uintLessThan(usize, stream_pool.len)]),
            6 => fmtApp(buf, &n, "\x1b[{d};{d}H", .{ rng.intRangeAtMost(u16, 1, 30), rng.intRangeAtMost(u16, 1, 30) }),
            7 => fmtApp(buf, &n, "\x1b[{d};{d}K", .{ rng.intRangeAtMost(u16, 0, 2), rng.intRangeAtMost(u16, 1, 4) }),
            8 => fmtApp(buf, &n, "\x1b[{d};{d};{d}m", .{ rng.intRangeAtMost(u16, 0, 9), rng.intRangeAtMost(u16, 30, 49), rng.intRangeAtMost(u16, 90, 107) }),
            9 => fmtApp(buf, &n, "\x1b[38;2;{d};{d};{d};48;5;{d}m", .{ rng.int(u8), rng.int(u8), rng.int(u8), rng.int(u8) }),
            10 => fmtApp(buf, &n, "\x1b[38:2::{d}:{d}:{d}m", .{ rng.int(u8), rng.int(u8), rng.int(u8) }),
            else => fmtApp(buf, &n, "\x1b]8;;https://e.test/{d}\x07", .{rng.intRangeAtMost(u16, 0, 999)}),
        }
    }
    return buf[0..n];
}

fn sameCell(ta: *const Terminal, ca: Cell, tb: *const Terminal, cb: Cell) !void {
    try ep(ca.char, cb.char); try ep(ca.width, cb.width); try ep(ca.flags, cb.flags); try ep(ca.fg, cb.fg); try ep(ca.bg, cb.bg); try ep(ca.link, cb.link);
    if (ca.char & grapheme_mod.CLUSTER_BIT != 0) {
        const a = ta.clusters.get(ca.char & ~grapheme_mod.CLUSTER_BIT) orelse return error.TestUnexpectedResult; const b = tb.clusters.get(cb.char & ~grapheme_mod.CLUSTER_BIT) orelse return error.TestUnexpectedResult; try strings(a, b);
    }
    if (ca.link != 0) {
        const a = ta.hyperlinks.get(ca.link) orelse return error.TestUnexpectedResult; const b = tb.hyperlinks.get(cb.link) orelse return error.TestUnexpectedResult;
        try strings(a.uri[0..a.uri_len], b.uri[0..b.uri_len]); try strings(a.id[0..a.id_len], b.id[0..b.id_len]);
    }
    if (ca.fg > cell_mod.DEFAULT_COLOR) try ep(ta.colors.get(ca.fg), tb.colors.get(cb.fg));
    if (ca.bg > cell_mod.DEFAULT_COLOR) try ep(ta.colors.get(ca.bg), tb.colors.get(cb.bg));
}

fn sameGrid(ta: *const Terminal, ga: *const Grid, tb: *const Terminal, gb: *const Grid) !void {
    try ep(ga.cols, gb.cols); try ep(ga.rows, gb.rows); try ep(ga.top_row, gb.top_row);
    var r: u16 = 0;
    while (r < ga.rows) : (r += 1) {
        try ep(ga.isDirty(r), gb.isDirty(r)); try ep(ga.getWrapped(r), gb.getWrapped(r)); var c: u16 = 0;
        while (c < ga.cols) : (c += 1) try sameCell(ta, ga.getCell(r, c), tb, gb.getCell(r, c));
    }
}

fn sameTerminal(a: *Terminal, b: *Terminal) !void {
    try ep(a.cols, b.cols); try ep(a.rows, b.rows); try ep(a.cursor_row, b.cursor_row); try ep(a.cursor_col, b.cursor_col);
    try ep(a.wrap_pending, b.wrap_pending); try ep(a.cursor_visible, b.cursor_visible); try ep(a.cursor_shape, b.cursor_shape); try ep(a.cursor_blinking, b.cursor_blinking);
    try ep(a.auto_wrap, b.auto_wrap); try ep(a.origin_mode, b.origin_mode); try ep(a.cursor_keys_app, b.cursor_keys_app); try ep(a.bracketed_paste, b.bracketed_paste);
    try ep(a.mouse_tracking, b.mouse_tracking); try ep(a.mouse_encoding, b.mouse_encoding); try ep(a.private_mode_bits, b.private_mode_bits);
    try ep(a.focus_events, b.focus_events); try ep(a.report_color_scheme, b.report_color_scheme); try ep(a.synchronized_output, b.synchronized_output); try ep(a.linefeed_mode, b.linefeed_mode);
    try ep(a.using_alt_screen, b.using_alt_screen); try ep(a.scroll_top, b.scroll_top); try ep(a.scroll_bottom, b.scroll_bottom);
    try ep(a.current_fg, b.current_fg); try ep(a.current_bg, b.current_bg); try ep(a.current_flags, b.current_flags); try ep(a.current_link, b.current_link);
    try ep(a.parser.state, b.parser.state); try ep(a.parser.param_count, b.parser.param_count); try ep(a.parser.params_full, b.parser.params_full);
    try ep(a.parser.osc_len, b.parser.osc_len); try ep(a.parser.apc_len, b.parser.apc_len);
    try ep(a.parser.osc_bel, b.parser.osc_bel); try ep(a.parser.osc_truncated, b.parser.osc_truncated); try ep(a.parser.apc_truncated, b.parser.apc_truncated);
    try strings(a.title_buf[0..a.title_len], b.title_buf[0..b.title_len]);
    try slices(u16, a.parser.params[0..a.parser.param_count], b.parser.params[0..b.parser.param_count]);
    try sameGrid(a, &a.grid, b, &b.grid);
    if (a.alt_grid) |ag| try sameGrid(a, ag, b, b.alt_grid orelse return error.TestUnexpectedResult) else try ok(b.alt_grid == null);
    if (a.scrollback) |sa| {
        const sb = b.scrollback orelse return error.TestUnexpectedResult;
        try ep(sa.count, sb.count); try ep(sa.discarded, sb.discarded); try ep(sa.clears, sb.clears);
        var i: u32 = 0;
        while (i < sa.count) : (i += 1) {
            const la = sa.getLine(i) orelse return error.TestUnexpectedResult; const lb = sb.getLine(i) orelse return error.TestUnexpectedResult; try ep(la.len, lb.len); try ep(la.wrapped, lb.wrapped); var c: u32 = 0;
            while (c < la.len) : (c += 1) try sameCell(a, la.cells[c], b, lb.cells[c]);
        }
    } else try ok(b.scrollback == null);
    while (a.response_count > 0 or b.response_count > 0) {
        try ok(a.response_count > 0 and b.response_count > 0); try ep(a.responseLen(), b.responseLen()); try strings(a.responsePtr()[0..a.responseLen()], b.responsePtr()[0..b.responseLen()]); a.popResponse(); b.popResponse();
    }
}

fn chunksMatch(bytes: []const u8, split_seed: u64, bytewise: bool) bool {
    var whole: Fixture = undefined; whole.init(12, 4, 8); defer whole.deinit(); var chunked: Fixture = undefined; chunked.init(12, 4, 8); defer chunked.deinit();
    whole.term.write(bytes); var prng = seeded(split_seed); const rng = prng.random(); var off: usize = 0;
    while (off < bytes.len) { const n = if (bytewise) 1 else @min(bytes.len - off, @as(usize, 1 + rng.uintLessThan(u8, 9))); chunked.term.write(bytes[off .. off + n]); off += n; }
    sameTerminal(&whole.term, &chunked.term) catch return false;
    return true;
}

test "chunk splits match whole writes and bytewise writes" {
    var seed: u64 = 0;
    while (seed < 200) : (seed += 1) {
        var prng = seeded(seed); var buf: [4096]u8 = undefined; const bytes = buildStream(&buf, prng.random());
        const split_seed = seed *% 0x9e3779b97f4a7c15;
        const split_ok = chunksMatch(bytes, split_seed, false); const byte_ok = chunksMatch(bytes, split_seed, true);
        if (split_ok and byte_ok) continue;
        const bytewise = !byte_ok; var start: usize = 0; var end: usize = bytes.len;
        while (start < end and end - start > 1) {
            if (!chunksMatch(bytes[start .. end - 1], split_seed, bytewise)) { end -= 1; continue; }
            if (!chunksMatch(bytes[start + 1 .. end], split_seed, bytewise)) { start += 1; continue; }
            break;
        }
        std.debug.print("chunk seed={d} bytewise={} bytes={any}\n", .{ seed, bytewise, bytes[start..end] });
        return error.TestUnexpectedResult;
    }
}

fn appendCellText(t: *const Terminal, cell: Cell, buf: []u8, len: *usize) !void {
    if (cell.width == cell_mod.WIDTH_CONTINUATION) return;
    if (cell.char & grapheme_mod.CLUSTER_BIT != 0) { const s = t.clusters.get(cell.char & ~grapheme_mod.CLUSTER_BIT) orelse return error.TestUnexpectedResult; @memcpy(buf[len.* .. len.* + s.len], s); len.* += s.len; }
    else len.* += std.unicode.utf8Encode(@intCast(cell.char), buf[len.*..]) catch return error.TestUnexpectedResult;
}

fn appendRowText(t: *const Terminal, cells: []const Cell, marker: u8, buf: []u8, len: *usize) !void {
    var eff = cells.len; if (marker != 0) { if (marker == grid_mod.WRAPPED_PADDED and eff > 0) eff -= 1; } else while (eff > 0 and std.meta.eql(cells[eff - 1], Cell{})) eff -= 1;
    for (cells[0..eff]) |cell| try appendCellText(t, cell, buf, len); if (marker == 0) { buf[len.*] = '\n'; len.* += 1; }
}

fn collectLogical(t: *const Terminal, sb: *const Scrollback, buf: []u8) ![]const u8 {
    var len: usize = 0; var i: u32 = sb.count;
    while (i > 0) { i -= 1; const line = sb.getLine(i) orelse return error.TestUnexpectedResult; try appendRowText(t, line.cells[0..line.len], line.wrapped, buf, &len); }
    var r: u16 = 0;
    while (r < t.rows) : (r += 1) try appendRowText(t, t.grid.rowConst(r)[0..t.cols], t.grid.getWrapped(r), buf, &len);
    return std.mem.trimEnd(u8, buf[0..len], "\n");
}

test "scrollback reflow preserves logical lines across seeded resizes" {
    var seed: u64 = 0;
    while (seed < 150) : (seed += 1) {
        errdefer std.debug.print("reflow seed={d}\n", .{seed});
        var prng = seeded(seed); const rng = prng.random();
        const cols = rng.intRangeAtMost(u16, 4, 20); const rows = rng.intRangeAtMost(u16, 3, 8);
        var f: Fixture = undefined; f.init(cols, rows, 512); defer f.deinit();
        var input: [4096]u8 = undefined; var expected: [4096]u8 = undefined; var in_len: usize = 0; var exp_len: usize = 0; const line_count = 4 + rng.uintLessThan(u8, 4); var li: u8 = 0;
        while (li < line_count) : (li += 1) {
            const chars = 1 + rng.uintLessThan(u8, @intCast(cols + 8)); var j: u8 = 0;
            while (j < chars) : (j += 1) {
                if (rng.uintLessThan(u8, 4) == 0) { app(&input, &in_len, "界"); app(&expected, &exp_len, "界"); }
                else { const ch = 'a' + rng.uintLessThan(u8, 26); input[in_len] = ch; in_len += 1; expected[exp_len] = ch; exp_len += 1; }
            }
            if (li + 1 < line_count) { app(&input, &in_len, "\r\n"); expected[exp_len] = '\n'; exp_len += 1; }
        }
        f.term.write(input[0..in_len]); var out: [8192]u8 = undefined;
        try checkInvariants(&f.term, &f.sb); try strings(try collectLogical(&f.term, &f.sb, &out), expected[0..exp_len]);
        var step: u8 = 0;
        while (step < 6) : (step += 1) {
            const next_cols: u16 = if (step == 0) 2 else rng.intRangeAtMost(u16, 2, 22); const next_rows: u16 = if (step == 0) 2 else rng.intRangeAtMost(u16, 2, 10);
            f.term.resize(next_cols, next_rows); try checkInvariants(&f.term, &f.sb); try strings(try collectLogical(&f.term, &f.sb, &out), expected[0..exp_len]);
        }
        f.term.resize(cols, rows); try checkInvariants(&f.term, &f.sb); try strings(try collectLogical(&f.term, &f.sb, &out), expected[0..exp_len]);
    }
}

test "scrollback ring matches reference slice model" {
    var seed: u64 = 0;
    while (seed < 100) : (seed += 1) {
        errdefer std.debug.print("scrollback seed={d}\n", .{seed});
        var prng = seeded(seed ^ 0xabcdef); const rng = prng.random();
        var sb: Scrollback = .{ .limit = 3 + rng.uintLessThan(u32, 7) }; defer _ = sb.setLimit(0);
        var ref: [32]u32 = undefined; var ref_wrapped: [32]u8 = undefined; var ref_len: usize = 0; var discarded: u32 = 0;
        var step: u8 = 0; const steps = 20 + rng.uintLessThan(u8, 20);
        while (step < steps) : (step += 1) {
            switch (rng.uintLessThan(u8, 10)) {
                0...5 => {
                    const val = 1 + rng.uintLessThan(u32, 1000); const wrapped = rng.uintLessThan(u8, 3); const row = [_]Cell{Cell{ .char = val }}; sb.push(&row, 1, wrapped);
                    if (sb.limit == 0) discarded += 1
                    else if (ref_len == sb.limit) { std.mem.copyForwards(u32, ref[0 .. ref_len - 1], ref[1..ref_len]); std.mem.copyForwards(u8, ref_wrapped[0 .. ref_len - 1], ref_wrapped[1..ref_len]); ref[ref_len - 1] = val; ref_wrapped[ref_len - 1] = wrapped; discarded += 1; }
                    else { ref[ref_len] = val; ref_wrapped[ref_len] = wrapped; ref_len += 1; }
                },
                6, 7 => { const had = ref_len > 0; try ep(sb.pop() != null, had); if (had) ref_len -= 1; },
                else => {
                    const limit = rng.uintLessThan(u32, 12); try ok(sb.setLimit(limit));
                    if (limit < ref_len) { const drop = ref_len - limit; std.mem.copyForwards(u32, ref[0 .. ref_len - drop], ref[drop..ref_len]); std.mem.copyForwards(u8, ref_wrapped[0 .. ref_len - drop], ref_wrapped[drop..ref_len]); ref_len = limit; discarded += @intCast(drop); }
                },
            }
            try ep(sb.count, ref_len); try ep(sb.discarded, discarded); var off: u32 = 0;
            while (off < ref_len) : (off += 1) { const line = sb.getLine(off) orelse return error.TestUnexpectedResult; try ep(line.len, 1); try ep(line.wrapped, ref_wrapped[ref_len - 1 - off]); try ep(line.cells[0].char, ref[ref_len - 1 - off]); }
            try ok(sb.getLine(@intCast(ref_len)) == null);
        }
    }
}

const RefColor = union(enum) { none, index: u16, rgb: u32 };
const RefStyle = struct { flags: u8 = 0, fg: RefColor = .none, bg: RefColor = .none };
fn expectColor(t: *const Terminal, actual: u16, want: RefColor) !void {
    switch (want) {
        .none => try ep(actual, cell_mod.DEFAULT_COLOR),
        .index => |i| try ep(actual, i),
        .rgb => |rgb| { try ok(actual > cell_mod.DEFAULT_COLOR); try ep(t.colors.get(actual) orelse return error.TestUnexpectedResult, rgb); },
    }
}
fn expectStyle(t: *const Terminal, cell: Cell, want: RefStyle) !void { try ep(cell.flags, want.flags); try expectColor(t, cell.fg, want.fg); try expectColor(t, cell.bg, want.bg); }
fn writeFmt(t: *Terminal, b: []u8, comptime f: []const u8, args: anytype) void { t.write(std.fmt.bufPrint(b, f, args) catch unreachable); }
fn sgrStep(t: *Terminal, rng: std.Random, s: *RefStyle) void {
    var b: [64]u8 = undefined;
    switch (rng.uintLessThan(u8, 30)) {
        0 => { s.* = .{}; t.write("\x1b[0m"); },
        1 => { s.flags |= cell_mod.FLAG_BOLD; t.write("\x1b[1m"); },
        2 => { s.flags |= cell_mod.FLAG_DIM; t.write("\x1b[2m"); },
        3 => { s.flags |= cell_mod.FLAG_ITALIC; t.write("\x1b[3m"); },
        4 => { s.flags |= cell_mod.FLAG_UNDERLINE; t.write("\x1b[4m"); },
        5 => { s.flags |= cell_mod.FLAG_BLINK; t.write("\x1b[5m"); },
        6 => { s.flags |= cell_mod.FLAG_REVERSE; t.write("\x1b[7m"); },
        7 => { s.flags |= cell_mod.FLAG_INVISIBLE; t.write("\x1b[8m"); },
        8 => { s.flags |= cell_mod.FLAG_STRIKETHROUGH; t.write("\x1b[9m"); },
        9 => { s.flags &= ~(cell_mod.FLAG_BOLD | cell_mod.FLAG_DIM); t.write("\x1b[22m"); },
        10 => { s.flags &= ~cell_mod.FLAG_ITALIC; t.write("\x1b[23m"); },
        11 => { s.flags &= ~cell_mod.FLAG_UNDERLINE; t.write("\x1b[24m"); },
        12 => { s.flags &= ~cell_mod.FLAG_BLINK; t.write("\x1b[25m"); },
        13 => { s.flags &= ~cell_mod.FLAG_REVERSE; t.write("\x1b[27m"); },
        14 => { s.flags &= ~cell_mod.FLAG_INVISIBLE; t.write("\x1b[28m"); },
        15 => { s.flags &= ~cell_mod.FLAG_STRIKETHROUGH; t.write("\x1b[29m"); },
        16 => { const n = rng.uintLessThan(u8, 8); s.fg = .{ .index = n }; writeFmt(t, &b, "\x1b[{d}m", .{30 + n}); },
        17 => { const n = rng.uintLessThan(u8, 8); s.bg = .{ .index = n }; writeFmt(t, &b, "\x1b[{d}m", .{40 + n}); },
        18 => { const n = rng.uintLessThan(u8, 8); s.fg = .{ .index = 8 + n }; writeFmt(t, &b, "\x1b[{d}m", .{90 + n}); },
        19 => { const n = rng.uintLessThan(u8, 8); s.bg = .{ .index = 8 + n }; writeFmt(t, &b, "\x1b[{d}m", .{100 + n}); },
        20 => { s.fg = .none; t.write("\x1b[39m"); },
        21 => { s.bg = .none; t.write("\x1b[49m"); },
        22 => { const n = rng.int(u8); s.fg = .{ .index = n }; writeFmt(t, &b, "\x1b[38;5;{d}m", .{n}); },
        23 => { const n = rng.int(u8); s.bg = .{ .index = n }; writeFmt(t, &b, "\x1b[48;5;{d}m", .{n}); },
        24 => { const r = rng.int(u8); const g = rng.int(u8); const bl = rng.int(u8); s.fg = .{ .rgb = (@as(u32, r) << 16) | (@as(u32, g) << 8) | bl }; writeFmt(t, &b, "\x1b[38;2;{d};{d};{d}m", .{ r, g, bl }); },
        25 => { const r = rng.int(u8); const g = rng.int(u8); const bl = rng.int(u8); s.bg = .{ .rgb = (@as(u32, r) << 16) | (@as(u32, g) << 8) | bl }; writeFmt(t, &b, "\x1b[48;2;{d};{d};{d}m", .{ r, g, bl }); },
        26 => { const r = rng.int(u8); const g = rng.int(u8); const bl = rng.int(u8); s.fg = .{ .rgb = (@as(u32, r) << 16) | (@as(u32, g) << 8) | bl }; s.flags |= cell_mod.FLAG_BOLD; writeFmt(t, &b, "\x1b[38:2::{d}:{d}:{d};1m", .{ r, g, bl }); },
        27 => { const r = rng.int(u8); const g = rng.int(u8); const bl = rng.int(u8); s.bg = .{ .rgb = (@as(u32, r) << 16) | (@as(u32, g) << 8) | bl }; s.flags |= cell_mod.FLAG_ITALIC; writeFmt(t, &b, "\x1b[48:2:{d}:{d}:{d};3m", .{ r, g, bl }); },
        28 => { const r = rng.int(u8); const g = rng.int(u8); const bl = rng.int(u8); writeFmt(t, &b, "\x1b[58;2;{d};{d};{d}m", .{ r, g, bl }); },
        else => { const r = rng.int(u8); const g = rng.int(u8); const bl = rng.int(u8); writeFmt(t, &b, "\x1b[58:2::{d}:{d}:{d}m", .{ r, g, bl }); },
    }
}
test "SGR truecolor matches reference style oracle" {
    var seed: u64 = 0;
    while (seed < 150) : (seed += 1) {
        errdefer std.debug.print("sgr seed={d}\n", .{seed});
        var prng = seeded(seed ^ 0x55aa); const rng = prng.random();
        var t = Terminal.init(64, 4); defer { t.clusters.deinit(grid_mod.allocator); t.grid.deinit(); }
        var style: RefStyle = .{}; var expected: [32]RefStyle = undefined;
        const count = 4 + rng.uintLessThan(u8, 12); var i: u8 = 0;
        while (i < count) : (i += 1) { sgrStep(&t, rng, &style); t.write("A"); expected[i] = style; }
        try ep(t.cursor_row, 0); try ep(t.cursor_col, count); var c: u16 = 0;
        while (c < count) : (c += 1) { const cell = t.grid.getCell(0, c); try ep(cell.char, 'A'); try expectStyle(&t, cell, expected[c]); }
    }
}

const KittyModel = struct {
    flags: [8]u5 = [_]u5{0} ** 8, index: u3 = 0,
    fn current(self: *const KittyModel) u5 { return self.flags[self.index]; }
    fn push(self: *KittyModel, v: u5) void { self.index +%= 1; self.flags[self.index] = v; }
    fn pop(self: *KittyModel, n: u16) void { if (n >= self.flags.len) { self.* = .{}; return; } var i: u16 = 0; while (i < n) : (i += 1) { self.flags[self.index] = 0; self.index -%= 1; } }
    fn set(self: *KittyModel, v: u5, mode: u16) void { switch (mode) { 1 => self.flags[self.index] = v, 2 => self.flags[self.index] |= v, 3 => self.flags[self.index] &= ~v, else => {} } }
};
test "kitty flag stack matches reference across seeded operations" {
    var seed: u64 = 0;
    while (seed < 200) : (seed += 1) {
        errdefer std.debug.print("kitty seed={d}\n", .{seed});
        var prng = seeded(seed ^ 0x1234); const rng = prng.random();
        var t = Terminal.init(8, 2); defer { t.clusters.deinit(grid_mod.allocator); t.grid.deinit(); }
        var m: KittyModel = .{}; var b: [32]u8 = undefined; var step: u8 = 0; const steps = 12 + rng.uintLessThan(u8, 16);
        while (step < steps) : (step += 1) {
            switch (rng.uintLessThan(u8, 7)) {
                0, 1 => { const v = rng.uintLessThan(u8, 32); writeFmt(&t, &b, "\x1b[>{d}u", .{v}); m.push(@intCast(v)); },
                2 => { const n = rng.intRangeAtMost(u16, 1, 10); writeFmt(&t, &b, "\x1b[<{d}u", .{n}); m.pop(n); },
                3 => { const v = rng.uintLessThan(u8, 32); const mode = rng.intRangeAtMost(u16, 1, 3); writeFmt(&t, &b, "\x1b[={d};{d}u", .{ v, mode }); m.set(@intCast(v), mode); },
                4 => { t.write("\x1b[<u"); m.pop(1); },
                5 => { t.write("\x1bc"); m = .{}; },
                else => { t.write("\x1b[?u"); const want = std.fmt.bufPrint(&b, "\x1b[?{d}u", .{m.current()}) catch unreachable; try ep(t.responseLen(), @as(u8, @intCast(want.len))); try strings(want, t.responsePtr()[0..t.responseLen()]); t.popResponse(); },
            }
            try ep(t.kittyKeyboardFlags(), m.current()); try ep(t.primary_kitty_keyboard.index, m.index); try deep(t.primary_kitty_keyboard.flags, m.flags);
        }
    }
}

test "grid ring wrap and normalize matches reference" {
    var seed: u64 = 0;
    while (seed < 64) : (seed += 1) {
        errdefer std.debug.print("ring seed={d}\n", .{seed});
        var prng = seeded(seed ^ 0x7777); const rng = prng.random();
        const cols: u16 = 3; const rows: u16 = 3; var g = Grid.init(cols, rows); defer g.deinit();
        var cells: [rows][cols]Cell = undefined; var wrapped: [rows]u8 = undefined; var dirty: [rows]u8 = undefined; var ids: [rows]?u32 = undefined;
        var r: u16 = 0;
        while (r < rows) : (r += 1) {
            wrapped[r] = @intCast(r % 3); dirty[r] = @intCast(r % 2); ids[r] = @as(u32, 0x8000_0000) + @as(u32, @intCast(seed * 16 + r)); g.setRowId(r, ids[r].?);
            var c: u16 = 0;
            while (c < cols) : (c += 1) { cells[r][c] = Cell{ .char = 'a' + r + c, .fg = r, .bg = c, .flags = @intCast(c) }; g.setCell(r, c, cells[r][c]); }
            g.setWrapped(r, wrapped[r]); g.setDirty(r, dirty[r]);
        }
        var step: u8 = 0; const steps: u8 = @as(u8, @intCast(g.capacity_rows)) * 2 + 8;
        while (step < steps) : (step += 1) {
            if (rng.uintLessThan(u8, 4) == 0) {
                const rr = rng.uintLessThan(u16, rows); g.clearRow(rr); var c: u16 = 0;
                while (c < cols) : (c += 1) cells[rr][c] = Cell{}; wrapped[rr] = 0; dirty[rr] = 1; ids[rr] = null;
            } else {
                const n = rng.intRangeAtMost(u16, 1, rows); g.scrollUp(0, rows, n, Cell{}); var k: u16 = 0;
                while (k < rows) : (k += 1) {
                    if (k + n < rows) { cells[k] = cells[k + n]; wrapped[k] = wrapped[k + n]; dirty[k] = dirty[k + n]; ids[k] = ids[k + n]; }
                    else { cells[k] = [_]Cell{Cell{}} ** cols; wrapped[k] = 0; dirty[k] = 1; ids[k] = null; }
                }
            }
            r = 0;
            while (r < rows) : (r += 1) {
                try ep(g.getWrapped(r), wrapped[r]); try ep(g.isDirty(r), dirty[r]); if (ids[r]) |id| try ep(g.getRowId(r), id);
                var c: u16 = 0; while (c < cols) : (c += 1) try deep(g.getCell(r, c), cells[r][c]);
                var k: u16 = r + 1; while (k < rows) : (k += 1) try ok(g.getRowId(k) != g.getRowId(r));
            }
            if (rng.boolean() or step + 1 == steps) {
                g.normalize(); try ep(g.top_row, 0); r = 0;
                while (r < rows) : (r += 1) {
                    try ep(g.wrapped[r], wrapped[r]); try ep(g.dirty[r], dirty[r]); if (ids[r]) |id| try ep(g.row_ids[r], id);
                    var c: u16 = 0; while (c < cols) : (c += 1) try deep(g.cells[@as(usize, r) * g.stride + c], cells[r][c]);
                }
            }
        }
    }
}
