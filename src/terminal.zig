const std = @import("std");
const cell_mod = @import("cell.zig");
const grid_mod = @import("grid.zig");
const parser_mod = @import("parser.zig");
const scrollback_mod = @import("scrollback.zig");
const hyperlink_mod = @import("hyperlink.zig");
const grapheme_mod = @import("grapheme.zig");
const color_mod = @import("color.zig");
const unicode_width = @import("unicode_width.zig");
const charset_mod = @import("charset.zig");

const Cell = cell_mod.Cell;
const Grid = grid_mod.Grid;
const Parser = parser_mod.Parser;
const Action = parser_mod.Action;
const Scrollback = scrollback_mod.Scrollback;

pub const DEBUG_LOG_MAX: u8 = 32;
pub const RESPONSE_MAX_BYTES: usize = 64;
pub const RESPONSE_QUEUE_MAX: u16 = 2048;

const KittyFlagStack = struct {
    flags: [8]u5 = [_]u5{0} ** 8,
    index: u3 = 0,

    fn current(self: *const KittyFlagStack) u5 {
        return self.flags[self.index];
    }

    fn push(self: *KittyFlagStack, flags: u5) void {
        self.index +%= 1;
        self.flags[self.index] = flags;
    }

    fn pop(self: *KittyFlagStack, count: u16) void {
        if (count >= self.flags.len) {
            self.* = .{};
            return;
        }
        var remaining = count;
        while (remaining > 0) : (remaining -= 1) {
            self.flags[self.index] = 0;
            self.index -%= 1;
        }
    }

    fn set(self: *KittyFlagStack, flags: u5, mode: u16) void {
        switch (mode) {
            1 => self.flags[self.index] = flags,
            2 => self.flags[self.index] |= flags,
            3 => self.flags[self.index] &= ~flags,
            else => {},
        }
    }
};

pub const DebugLogEntry = struct {
    final_byte: u8 = 0,
    private_marker: u8 = 0,
    param_count: u8 = 0,
    _pad: u8 = 0,
    params: [4]u16 = [_]u16{0} ** 4,
};

comptime {
    if (@sizeOf(DebugLogEntry) != 12)
        @compileError("DebugLogEntry size changed — update wasm-bridge.ts entrySize");
}

pub const CursorShape = enum(u8) { block, underline, bar };

pub const MouseEncoding = enum(u8) {
    x10 = 0,
    utf8 = 1,
    sgr = 2,
    urxvt = 3,
    sgr_pixels = 4,
};

// DECSET reports keep independent states even when mouse modes share one
// effective tracking mode or wire encoding.
/// Dark when the relative luminance (Rec. 709 weights) is below one half.
fn isDarkColor(rgb: u32) bool {
    const r: u32 = (rgb >> 16) & 0xff;
    const g: u32 = (rgb >> 8) & 0xff;
    const b: u32 = rgb & 0xff;
    return 2126 * r + 7152 * g + 722 * b < 10000 * 128;
}

/// Parses the color of an OSC 10, 11 or 12 parameter: `#rgb`, `#rrggbb`,
/// `#rrrgggbbb`, `#rrrrggggbbbb`, or `rgb:` with 1 to 4 hex digits per channel
/// separated by `/`. `rgba:` is read as `rgb:`, dropping the alpha.
fn parseOscColor(param: []const u8) ?u32 {
    if (param.len == 0) return null;
    if (param[0] == '#') {
        const digits = param[1..];
        const width = switch (digits.len) {
            3, 6, 9, 12 => digits.len / 3,
            else => return null,
        };
        const r = hexChannel(digits[0..width]) orelse return null;
        const g = hexChannel(digits[width .. width * 2]) orelse return null;
        const b = hexChannel(digits[width * 2 ..]) orelse return null;
        return (@as(u32, r) << 16) | (@as(u32, g) << 8) | b;
    }
    const channels = if (std.mem.startsWith(u8, param, "rgb:")) param[4..] else if (std.mem.startsWith(u8, param, "rgba:")) param[5..] else return null;
    var it = std.mem.splitScalar(u8, channels, '/');
    const r = hexChannel(it.next() orelse return null) orelse return null;
    const g = hexChannel(it.next() orelse return null) orelse return null;
    const b = hexChannel(it.next() orelse return null) orelse return null;
    return (@as(u32, r) << 16) | (@as(u32, g) << 8) | b;
}

/// One channel of an OSC color as 0 to 255: 1 to 4 hex digits, scaled so the
/// widest value of each width fills the byte.
fn hexChannel(digits: []const u8) ?u8 {
    if (digits.len == 0 or digits.len > 4) return null;
    var value: u32 = 0;
    for (digits) |digit| {
        const nibble: u32 = switch (digit) {
            '0'...'9' => digit - '0',
            'a'...'f' => digit - 'a' + 10,
            'A'...'F' => digit - 'A' + 10,
            else => return null,
        };
        value = (value << 4) | nibble;
    }
    const max: u32 = (@as(u32, 1) << @intCast(digits.len * 4)) - 1;
    return @intCast((value * 255) / max);
}

fn privateModeBit(mode: u16) ?u4 {
    return switch (mode) {
        47 => 0,
        1000 => 1,
        1002 => 2,
        1003 => 3,
        1005 => 4,
        1006 => 5,
        1015 => 6,
        1016 => 7,
        1047 => 8,
        1048 => 9,
        1049 => 10,
        else => null,
    };
}

// Mouse modes occupy bits 1–7; soft reset leaves alternate-screen state alone.
const mouse_private_mode_bits: u16 = 0x00fe;

/// The code points of the grapheme printed last, as displayed after character
/// set mapping, which REP (`CSI Ps b`) prints again. Any other dispatched
/// command ends it.
const PrintedGraphic = struct {
    bytes: [grapheme_mod.MAX_CLUSTER_CODEPOINTS * 4]u8 = undefined,
    len: usize = 0,

    fn set(self: *PrintedGraphic, codepoint: u21) void {
        self.len = std.unicode.utf8Encode(codepoint, &self.bytes) catch {
            self.len = 0;
            return;
        };
    }

    fn append(self: *PrintedGraphic, codepoint: u21) void {
        // Keep room for a whole encoding; a grapheme at the cluster limit, like
        // the cell's cluster, stops growing here.
        if (self.bytes.len - self.len < 4) return;
        const n = std.unicode.utf8Encode(codepoint, self.bytes[self.len..]) catch return;
        self.len += n;
    }
};

pub const Terminal = struct {
    grid: Grid,
    parser: Parser = .{},
    scrollback: ?*Scrollback = null,
    hyperlinks: hyperlink_mod.Table = .{},
    clusters: grapheme_mod.ClusterTable = .{},
    /// Segments printed code points; reset by anything that is not a print.
    segmenter: grapheme_mod.Segmenter = .{},
    /// Cell holding the cluster the next code point may extend.
    cluster_row: u16 = 0,
    cluster_col: u16 = 0,
    colors: color_mod.Table = .{},

    cols: u16,
    rows: u16,

    cursor_row: u16 = 0,
    cursor_col: u16 = 0,
    cursor_visible: bool = true,
    cursor_shape: CursorShape = .block,
    cursor_blinking: bool = false,
    wrap_pending: bool = false,
    last_print: ?PrintedGraphic = null,

    saved_cursor_row: u16 = 0,
    saved_cursor_col: u16 = 0,
    /// DECSC snapshots the origin and pending-wrap modes alongside the cursor.
    saved_origin_mode: bool = false,
    saved_wrap_pending: bool = false,
    saved_fg: u16 = cell_mod.DEFAULT_COLOR,
    saved_bg: u16 = cell_mod.DEFAULT_COLOR,
    saved_flags: u8 = 0,

    /// Host theme defaults reported to OSC 10 and OSC 11 queries.
    theme_fg: u32 = 0xd4d4d4,
    theme_bg: u32 = 0x1e1e1e,
    /// Colors an application pinned with OSC 10, 11 or 12; null shows the theme.
    override_fg: ?u32 = null,
    override_bg: ?u32 = null,
    override_cursor: ?u32 = null,
    current_fg: u16 = cell_mod.DEFAULT_COLOR,
    current_bg: u16 = cell_mod.DEFAULT_COLOR,
    current_flags: u8 = 0,
    current_link: u16 = 0,

    charset: charset_mod.State = .{},
    // DECSC character-set snapshots belong to their screen.
    saved_charset: [2]charset_mod.State = [_]charset_mod.State{.{}} ** 2,
    alt_saved_charset: charset_mod.State = .{},

    scroll_top: u16 = 0,
    scroll_bottom: u16 = 0,

    auto_wrap: bool = true,
    origin_mode: bool = false,
    /// IRM (`CSI 4 h`): printing shifts the rest of the row to the right.
    insert_mode: bool = false,
    cursor_keys_app: bool = false,
    bracketed_paste: bool = false,
    mouse_tracking: u16 = 0,
    mouse_encoding: MouseEncoding = .x10,
    private_mode_bits: u16 = 0,
    focus_events: bool = false,
    /// Mode 2031: report dark/light changes of the theme background.
    report_color_scheme: bool = false,
    synchronized_output: bool = false,
    synchronized_output_generation: u32 = 0,
    linefeed_mode: bool = false,

    // Alternate screen buffer (pointer to avoid doubling struct size)
    alt_grid: ?*Grid = null,
    alt_saved_cursor_row: u16 = 0,
    alt_saved_cursor_col: u16 = 0,
    alt_saved_cursor_shape: CursorShape = .block,
    alt_saved_fg: u16 = cell_mod.DEFAULT_COLOR,
    alt_saved_bg: u16 = cell_mod.DEFAULT_COLOR,
    alt_saved_flags: u8 = 0,
    alt_saved_link: u16 = 0,
    using_alt_screen: bool = false,
    /// xterm modifyOtherKeys level 2 (`CSI > 4 ; 2 m`); other levels encode as legacy.
    modify_other_keys_2: bool = false,
    primary_kitty_keyboard: KittyFlagStack = .{},
    alternate_kitty_keyboard: KittyFlagStack = .{},

    // Title (from OSC 0 / 2)
    title_buf: [256]u8 = undefined,
    title_len: u16 = 0,
    title_changed: bool = false,

    // BEL controls waiting for the host.
    bell_count: u32 = 0,

    // Bounded FIFO for DSR and similar host-to-application replies.
    // When full, new responses are dropped so accepted responses stay ordered.
    response_queue: [RESPONSE_QUEUE_MAX][RESPONSE_MAX_BYTES]u8 = undefined,
    response_lens: [RESPONSE_QUEUE_MAX]u8 = [_]u8{0} ** RESPONSE_QUEUE_MAX,
    response_head: u16 = 0,
    response_tail: u16 = 0,
    response_count: u16 = 0,

    // Ring buffer of unhandled/ignored CSI sequences for debug introspection
    debug_log: [DEBUG_LOG_MAX]DebugLogEntry = [_]DebugLogEntry{.{}} ** DEBUG_LOG_MAX,
    debug_log_idx: u8 = 0,
    debug_log_count: u32 = 0,

    tab_stops: [grid_mod.MAX_COLS]u8 = initTabStops(),

    pub fn init(cols: u16, rows: u16) Terminal {
        return Terminal{
            .grid = Grid.init(cols, rows),
            .cols = cols,
            .rows = rows,
            .scroll_bottom = rows,
        };
    }

    /// Returns a blank (space) cell carrying only the current SGR background.
    /// Foreground and flags are intentionally omitted: ECMA-48 BCE specifies
    /// that erased cells inherit only the background color, not other attrs.
    fn blankCell(self: *const Terminal) Cell {
        return Cell{ .bg = self.current_bg };
    }

    fn continuationCell(self: *const Terminal) Cell {
        return Cell{
            .char = 0,
            .fg = self.current_fg,
            .bg = self.current_bg,
            .flags = self.current_flags,
            .width = cell_mod.WIDTH_CONTINUATION,
            .link = self.current_link,
        };
    }

    /// Copy a scrollback line back into the viewport, padded or truncated to the
    /// current width. The line was stored at whatever width was current when it
    /// left, which need not be this one.
    fn setRowFromScrollback(
        self: *Terminal,
        row: u16,
        line: *const scrollback_mod.ScrollbackLine,
        width: u16,
    ) void {
        var c: u16 = 0;
        while (c < width) : (c += 1) {
            self.grid.getRow(row)[c] = if (c < line.len) line.cells[c] else Cell{};
        }
        self.grid.sanitizeWideRowWidth(row, width, Cell{});
        self.grid.dirty[row] = 1;
        self.grid.wrapped[row] = if (line.len == width) line.wrapped else 0;
    }

    /// Rewraps primary-screen history and rows at a new width, moving rows
    /// between scrollback and the grid as their wrapped height changes.
    /// Returns false, changing nothing, when the work buffers cannot be allocated.
    fn reflowPrimary(self: *Terminal, cols: u16, rows: u16) bool {
        const alloc = grid_mod.allocator;
        const sb = self.scrollback.?;
        const old_cols = self.cols;

        // Rows below both the cursor and the last written row are not content.
        var last_row: u16 = self.cursor_row;
        var r: u16 = self.rows;
        while (r > self.cursor_row + 1) {
            r -= 1;
            if (!rowIsBlank(self.grid.rowConst(r)[0..old_cols])) {
                last_row = r;
                break;
            }
        }

        // Join source rows into logical lines.
        var cells: std.ArrayList(Cell) = .empty;
        defer cells.deinit(alloc);
        var starts: std.ArrayList(u32) = .empty;
        defer starts.deinit(alloc);
        var cursor_line: u32 = 0;
        var cursor_offset: u32 = 0;

        const source_count: u32 = sb.count + last_row + 1;
        var line_open = false;
        var i: u32 = 0;
        while (i < source_count) : (i += 1) {
            const src = self.sourceRow(i, old_cols);
            if (!line_open) {
                starts.append(alloc, @intCast(cells.items.len)) catch return false;
                line_open = true;
            }
            if (i == sb.count + self.cursor_row) {
                cursor_line = @intCast(starts.items.len - 1);
                cursor_offset = @as(u32, @intCast(cells.items.len)) - starts.items[starts.items.len - 1] +
                    self.cursor_col + @intFromBool(self.wrap_pending);
            }
            var len = src.cells.len;
            if (src.wrapped != 0) {
                // Only a marked padding cell is dropped; a printed space stays.
                if (src.wrapped == WRAPPED_PADDED and len > 0) len -= 1;
            } else {
                len = trimmedLen(src.cells);
                line_open = false;
            }
            cells.appendSlice(alloc, src.cells[0..len]) catch return false;
        }
        starts.append(alloc, @intCast(cells.items.len)) catch return false;

        // Rewrap at the new width, recording where the cursor lands.
        var out = Rewrap{ .cols = cols };
        defer out.deinit(alloc);
        var cursor_out_row: u32 = 0;
        var cursor_out_col: u32 = 0;
        var cursor_pending = false;

        var li: u32 = 0;
        while (li + 1 < starts.items.len) : (li += 1) {
            const line = cells.items[starts.items[li]..starts.items[li + 1]];
            out.newRow(alloc, 0) catch return false;
            const is_cursor_line = li == cursor_line;
            var col: u32 = 0;
            var ci: u32 = 0;
            while (ci < line.len) {
                var cell = line[ci];
                var take: u32 = 1;
                var span: u32 = 1;
                if (cell.width == cell_mod.WIDTH_WIDE) {
                    if (cols < 2) {
                        cell = Cell{};
                    } else {
                        span = 2;
                    }
                    if (ci + 1 < line.len and line[ci + 1].width == cell_mod.WIDTH_CONTINUATION) take = 2;
                } else if (cell.width == cell_mod.WIDTH_CONTINUATION) {
                    // An orphaned continuation carries no glyph.
                    cell = Cell{};
                }
                if (col + span > cols) {
                    // A wide glyph that does not fit leaves a padding cell.
                    out.newRow(alloc, if (col < cols) WRAPPED_PADDED else WRAPPED) catch return false;
                    col = 0;
                }
                if (is_cursor_line and cursor_offset >= ci and cursor_offset < ci + take) {
                    cursor_out_row = out.lastRow();
                    cursor_out_col = col;
                }
                const row = out.row(out.lastRow());
                row[col] = cell;
                if (span == 2) {
                    row[col + 1] = if (take == 2) line[ci + 1] else Cell{
                        .char = 0,
                        .fg = cell.fg,
                        .bg = cell.bg,
                        .flags = cell.flags,
                        .width = cell_mod.WIDTH_CONTINUATION,
                        .link = cell.link,
                    };
                }
                ci += take;
                col += span;
            }
            if (is_cursor_line and cursor_offset >= line.len) {
                // The cursor sits past the content; extend with blank rows.
                var target = col + (cursor_offset - @as(u32, @intCast(line.len)));
                while (target > cols) {
                    out.newRow(alloc, WRAPPED) catch return false;
                    target -= cols;
                }
                cursor_out_row = out.lastRow();
                if (target == cols) {
                    cursor_out_col = cols - 1;
                    cursor_pending = true;
                } else {
                    cursor_out_col = target;
                }
            }
        }

        const total = out.rowCount();
        // Anchor the output to the bottom so rows below the cursor are kept;
        // a cursor that lands in history stays on the top row.
        const grid_start: u32 = if (total > rows) total - rows else 0;

        const discarded = sb.discarded;
        sb.reset();
        var hr: u32 = 0;
        while (hr < grid_start) : (hr += 1) {
            const row = out.row(hr);
            // A wrapped row keeps its trailing spaces: they belong to the line.
            const marker = out.wrapped.items[hr];
            sb.push(row, if (marker != 0) cols else trimmedLen(row), marker);
        }
        sb.discarded +%= discarded;

        self.cols = cols;
        self.rows = rows;
        self.grid.cols = cols;
        self.grid.rows = rows;
        var gr: u16 = 0;
        while (gr < rows) : (gr += 1) {
            const src = grid_start + gr;
            if (src < total) {
                @memcpy(self.grid.getRow(gr)[0..cols], out.row(src));
                self.grid.wrapped[gr] = out.wrapped.items[src];
                self.grid.dirty[gr] = 1;
            } else {
                self.grid.clearRow(gr);
            }
        }
        self.cursor_row = if (cursor_out_row >= grid_start) @intCast(cursor_out_row - grid_start) else 0;
        self.cursor_col = @intCast(cursor_out_col);
        self.wrap_pending = cursor_pending;
        return true;
    }

    const SourceRow = struct { cells: []const Cell, wrapped: u8 };

    /// Row `index` of history followed by the grid, oldest first.
    fn sourceRow(self: *const Terminal, index: u32, width: u16) SourceRow {
        const sb = self.scrollback.?;
        if (index < sb.count) {
            const line = sb.getLine(sb.count - 1 - index).?;
            return .{ .cells = line.cells[0..line.len], .wrapped = line.wrapped };
        }
        const row: u16 = @intCast(index - sb.count);
        return .{ .cells = self.grid.rowConst(row)[0..width], .wrapped = self.grid.wrapped[row] };
    }

    fn logUnhandled(self: *Terminal, final: u8, private_marker: u8) void {
        var entry = DebugLogEntry{
            .final_byte = final,
            .private_marker = private_marker,
        };
        entry.param_count = self.parser.param_count;
        const copy_count: u8 = if (self.parser.param_count > 4) 4 else self.parser.param_count;
        var i: u8 = 0;
        while (i < copy_count) : (i += 1) {
            entry.params[i] = self.parser.params[i];
        }
        self.debug_log[self.debug_log_idx] = entry;
        self.debug_log_idx = (self.debug_log_idx + 1) % DEBUG_LOG_MAX;
        self.debug_log_count +|= 1;
    }

    /// Reset in-place without creating large stack temporaries.
    /// Preserves scrollback and alt_grid pointers (set by the host layer).
    pub fn reset(self: *Terminal, cols: u16, rows: u16) void {
        self.grid.reset(cols, rows);
        self.parser = .{};
        self.segmenter = .{};
        self.cluster_row = 0;
        self.cluster_col = 0;
        self.cols = cols;
        self.rows = rows;
        self.cursor_row = 0;
        self.cursor_col = 0;
        self.cursor_visible = true;
        self.cursor_shape = .block;
        self.cursor_blinking = false;
        self.wrap_pending = false;
        self.saved_cursor_row = 0;
        self.saved_cursor_col = 0;
        self.saved_origin_mode = false;
        self.saved_wrap_pending = false;
        self.saved_fg = cell_mod.DEFAULT_COLOR;
        self.saved_bg = cell_mod.DEFAULT_COLOR;
        self.saved_flags = 0;
        self.current_fg = cell_mod.DEFAULT_COLOR;
        self.current_bg = cell_mod.DEFAULT_COLOR;
        self.current_flags = 0;
        self.current_link = 0;
        self.charset = .{};
        self.saved_charset = [_]charset_mod.State{.{}} ** 2;
        self.alt_saved_charset = .{};
        self.scroll_top = 0;
        self.scroll_bottom = rows;
        self.auto_wrap = true;
        self.origin_mode = false;
        self.insert_mode = false;
        self.last_print = null;
        self.cursor_keys_app = false;
        self.bracketed_paste = false;
        self.mouse_tracking = 0;
        self.mouse_encoding = .x10;
        self.private_mode_bits = 0;
        self.report_color_scheme = false;
        self.focus_events = false;
        self.synchronized_output = false;
        self.linefeed_mode = false;
        self.alt_saved_cursor_row = 0;
        self.alt_saved_cursor_col = 0;
        self.alt_saved_cursor_shape = .block;
        self.alt_saved_fg = cell_mod.DEFAULT_COLOR;
        self.alt_saved_bg = cell_mod.DEFAULT_COLOR;
        self.alt_saved_flags = 0;
        self.alt_saved_link = 0;
        self.using_alt_screen = false;
        self.primary_kitty_keyboard = .{};
        self.alternate_kitty_keyboard = .{};
        self.modify_other_keys_2 = false;
        self.title_len = 0;
        self.title_changed = false;
        self.bell_count = 0;
        self.override_fg = null;
        self.override_bg = null;
        self.override_cursor = null;
        self.response_head = 0;
        self.response_tail = 0;
        self.response_count = 0;
        self.tab_stops = initTabStops();
    }

    // -- Public API --

    pub fn write(self: *Terminal, data: []const u8) void {
        var i: usize = 0;
        while (i < data.len) {
            if (self.parser.state == .ground) {
                const n = self.printRun(data[i..]);
                if (n > 0) {
                    i += n;
                    continue;
                }
            } else if (self.parser.state == .csi_param) {
                i += self.parser.feedCsiParams(data[i..]);
                if (i == data.len) break;
            }
            self.processByte(data[i]);
            i += 1;
        }
    }

    /// Writes a run of printable text straight into the cursor row and returns
    /// the bytes consumed. It stops, leaving the rest to printChar, at anything
    /// that needs printChar's care: control bytes, partial or invalid UTF-8,
    /// a mapped charset, a pending wrap, the last column, or a cell that is
    /// already part of a wide pair.
    fn printRun(self: *Terminal, data: []const u8) usize {
        // Only plain ASCII maps code points to themselves; British and DEC
        // graphics take the printChar path. Insert mode shifts the row for each
        // character, which the run cannot do in place.
        if (self.wrap_pending or self.insert_mode or self.charset.single_shift != null or
            self.charset.slots[self.charset.gl] != .ascii) return 0;
        std.debug.assert(self.cursor_row < self.rows);
        const cols = self.cols;
        const row = self.grid.getRow(self.cursor_row);
        var col: u16 = self.cursor_col;
        var i: usize = 0;
        // Printable ASCII opens its own cluster, so its segmentation, its REP
        // graphic, and the segmenter state it leaves are all settled once the
        // run stops or a code point has to see them.
        var opens_cluster = self.asciiOpensCluster();
        var uncommitted: ?u8 = null;
        while (i < data.len) {
            const b = data[i];
            // The fast path overwrites cells in place, so it needs a narrow cell
            // before the last column. Scanning only the cells the row has left
            // keeps a long write linear instead of rescanning its tail at every
            // stop.
            if (opens_cluster and b >= 0x20 and b < 0x7F and col + 1 < cols and
                row[col].width == cell_mod.WIDTH_NARROW)
            {
                const avail = cols - 1 - col;
                const run = parser_mod.printableAsciiRun(data[i..@min(data.len, i + avail)]);
                var taken: usize = 0;
                while (taken < run and row[col].width == cell_mod.WIDTH_NARROW) : (taken += 1) {
                    row[col] = .{
                        .char = data[i + taken],
                        .fg = self.current_fg,
                        .bg = self.current_bg,
                        .flags = self.current_flags,
                        .width = cell_mod.WIDTH_NARROW,
                        .link = self.current_link,
                    };
                    col += 1;
                }
                if (taken == 0) break;
                uncommitted = data[i + taken - 1];
                i += taken;
                if (taken < run) break;
                continue;
            }
            if (uncommitted) |graphic| {
                self.commitAsciiRun(col, graphic);
                uncommitted = null;
                opens_cluster = self.asciiOpensCluster();
            }
            var cp: u21 = undefined;
            var len: usize = 1;
            if (b >= 0x20 and b < 0x7F) {
                cp = b;
            } else {
                len = parser_mod.utf8SequenceLength(b);
                if (len < 2 or i + len > data.len or !parser_mod.utf8Continuations(data[i + 1 .. i + len])) break;
                cp = parser_mod.decodeUtf8(data[i .. i + len]);
            }
            const width: u16 = if (cp < unicode_width.first_wide) 1 else unicode_width.displayWidth(cp);
            if (col + width >= cols) break;
            if (row[col].width != cell_mod.WIDTH_NARROW) break;
            if (width == 2 and row[col + 1].width != cell_mod.WIDTH_NARROW) break;
            // Checked last so a code point handed back to printChar is segmented once.
            if (!self.segmenter.breaksBefore(cp)) {
                self.cursor_col = col;
                if (self.extendCluster(cp)) {
                    self.extendGraphic(cp);
                } else {
                    // printChar opens a new cluster for a code point that cannot
                    // attach here, so hand the rest of the run back to it.
                    self.segmenter = .{};
                    break;
                }
                col = self.cursor_col;
                i += len;
                if (self.wrap_pending) break;
                opens_cluster = self.asciiOpensCluster();
                continue;
            }
            self.cluster_row = self.cursor_row;
            self.cluster_col = col;
            self.recordGraphic(cp);
            row[col] = .{
                .char = cp,
                .fg = self.current_fg,
                .bg = self.current_bg,
                .flags = self.current_flags,
                .width = @intCast(width),
                .link = self.current_link,
            };
            if (width == 2) row[col + 1] = self.continuationCell();
            col += width;
            i += len;
            opens_cluster = self.asciiOpensCluster();
        }
        if (uncommitted) |graphic| self.commitAsciiRun(col, graphic);
        if (i > 0) {
            self.cursor_col = col;
            self.grid.dirty[self.cursor_row] = 1;
        }
        return i;
    }

    /// True when a printable ASCII code point starts a cluster instead of
    /// extending one: GB9b keeps a prepend code point's cluster open.
    fn asciiOpensCluster(self: *const Terminal) bool {
        return if (self.segmenter.prev) |prev| prev.gcb != .prepend else true;
    }

    /// Applies the segmenter state, open cluster, and REP graphic that a run of
    /// printable ASCII would have left one code point at a time. `col` is the
    /// column after the last cell the run wrote.
    fn commitAsciiRun(self: *Terminal, col: u16, graphic: u21) void {
        self.segmenter = .{ .prev = grapheme_mod.props(graphic) };
        self.cluster_row = self.cursor_row;
        self.cluster_col = col - 1;
        self.recordGraphic(graphic);
    }

    pub fn responsePtr(self: *const Terminal) [*]const u8 {
        return &self.response_queue[self.response_head];
    }

    pub fn responseLen(self: *const Terminal) u8 {
        if (self.response_count == 0) return 0;
        return self.response_lens[self.response_head];
    }

    pub fn popResponse(self: *Terminal) void {
        if (self.response_count == 0) return;
        self.response_lens[self.response_head] = 0;
        self.response_head = (self.response_head + 1) % RESPONSE_QUEUE_MAX;
        self.response_count -= 1;
    }

    fn enqueueResponse(self: *Terminal, response: []const u8) void {
        if (self.response_count == RESPONSE_QUEUE_MAX) return;
        const len = @min(response.len, RESPONSE_MAX_BYTES);
        @memcpy(self.response_queue[self.response_tail][0..len], response[0..len]);
        self.response_lens[self.response_tail] = @intCast(len);
        self.response_tail = (self.response_tail + 1) % RESPONSE_QUEUE_MAX;
        self.response_count += 1;
    }

    pub fn resize(self: *Terminal, new_cols: u16, new_rows: u16) void {
        const cols = if (new_cols > grid_mod.MAX_COLS) grid_mod.MAX_COLS else if (new_cols == 0) 1 else new_cols;
        const rows = if (new_rows > grid_mod.MAX_ROWS) grid_mod.MAX_ROWS else if (new_rows == 0) 1 else new_rows;

        const old_cols = self.cols;
        const old_rows = self.rows;

        if (cols == old_cols and rows == old_rows) return;
        // Rows and columns can move under the open cluster.
        self.segmenter = .{};

        // An allocation failure leaves both the active and inactive screens at
        // their old size. The host can read the applied dimensions afterward.
        self.grid.ensureCapacity(cols, rows) catch return;
        if (self.using_alt_screen) {
            self.alt_grid.?.ensureCapacity(cols, rows) catch return;
        }

        const reflowed = cols != old_cols and !self.using_alt_screen and
            self.scrollback != null and self.reflowPrimary(cols, rows);
        // Without reflow, the new right edge no longer marks a known wrap.
        if (!reflowed and cols != old_cols) @memset(self.grid.wrapped[0..old_rows], 0);
        // Clear cells beyond the new column width for each preserved row
        if (!reflowed and cols < old_cols) {
            const preserve_rows = if (rows < old_rows) rows else old_rows;
            var r: u16 = 0;
            while (r < preserve_rows) : (r += 1) {
                var c: u16 = cols;
                while (c < old_cols) : (c += 1) {
                    self.grid.getRow(r)[c] = Cell{};
                }
            }
        }

        // Shrinking vertically drops rows off the top into scrollback, not off
        // the bottom: the viewport is a window onto history, and the window
        // keeps the newest rows. Blank trailing rows below the cursor are
        // discarded first so a shrink that fits does not push live content.
        var restored: u16 = 0;
        if (!reflowed and rows < old_rows) {
            // Scroll only as far as it takes to keep the cursor on screen, so a
            // shrink at a fresh prompt pushes nothing and rows below the cursor
            // are discarded rather than preserved.
            const from_top: u16 = if (self.cursor_row >= rows)
                self.cursor_row - rows + 1
            else
                0;

            if (from_top > 0) {
                if (!self.using_alt_screen and self.scrollback != null) {
                    const push_cols = if (cols < old_cols) cols else old_cols;
                    var r: u16 = 0;
                    while (r < from_top) : (r += 1) {
                        // These rows may have skipped the truncation loop above,
                        // which only covers the rows the grid keeps. Repair at
                        // the width they are stored with, or a pair split by that
                        // width survives in history as a wide cell with no
                        // continuation.
                        self.grid.sanitizeWideRowWidth(r, push_cols, Cell{});
                        self.scrollback.?.push(self.grid.getRow(r), push_cols, self.grid.wrapped[r]);
                    }
                }
                self.grid.scrollUp(0, old_rows, from_top, Cell{});
                self.cursor_row = if (self.cursor_row > from_top)
                    self.cursor_row - from_top
                else
                    0;
            }
        }

        self.cols = cols;
        self.rows = rows;
        self.grid.cols = cols;
        self.grid.rows = rows;

        // Growing vertically is the inverse: refill from the top out of history
        // before blanking anything, so shrink then grow is identity on the
        // visible content.
        if (!reflowed and rows > old_rows) {
            const gained = rows - old_rows;
            if (!self.using_alt_screen and self.scrollback != null) {
                const available = self.scrollback.?.count;
                restored = if (gained > available) @intCast(available) else gained;
            }
            if (restored > 0) {
                self.grid.scrollDown(0, old_rows + restored, restored, Cell{});
                var i: u16 = 0;
                while (i < restored) : (i += 1) {
                    // pop returns newest first, so fill the inserted band from
                    // the bottom up to restore chronological order.
                    const line = self.scrollback.?.pop() orelse break;
                    self.setRowFromScrollback(restored - 1 - i, line, cols);
                }
                self.cursor_row += restored;
            }
            var r: u16 = old_rows + restored;
            while (r < rows) : (r += 1) {
                self.grid.clearRow(r);
            }
        }

        // Clear newly exposed columns when growing horizontally
        if (!reflowed and cols > old_cols) {
            const preserve_rows = if (old_rows < rows) old_rows else rows;
            var r2: u16 = 0;
            while (r2 < preserve_rows) : (r2 += 1) {
                var c: u16 = old_cols;
                while (c < cols) : (c += 1) {
                    self.grid.getRow(r2)[c] = Cell{};
                }
                self.grid.dirty[r2] = 1;
            }
        }
        self.scroll_top = 0;
        self.scroll_bottom = rows;

        var sr: u16 = 0;
        while (sr < rows) : (sr += 1) {
            self.grid.sanitizeWideRowWidth(sr, self.cols, Cell{});
        }

        if (self.cursor_col >= cols) self.cursor_col = cols - 1;
        if (self.cursor_row >= rows) self.cursor_row = rows - 1;

        // Mark all rows dirty so the renderer picks up the changes
        var r: u16 = 0;
        while (r < rows) : (r += 1) {
            self.grid.dirty[r] = 1;
        }
        if (self.using_alt_screen) self.alt_grid.?.resizeView(cols, rows);
    }

    // -- Byte processing --

    fn processByte(self: *Terminal, byte: u8) void {
        const action = self.parser.feed(byte);
        if (action != .none and action != .print) self.segmenter = .{};
        switch (action) {
            .none => {},
            .print => self.printChar(self.parser.print_char),
            .execute => {
                self.last_print = null;
                self.executeControl(self.parser.execute_byte);
            },
            .csi_dispatch => {
                // REP itself reads the graphic printed last; every other CSI
                // command ends it.
                if (!self.isRepeatCsi()) self.last_print = null;
                self.handleCsi();
            },
            .esc_dispatch => {
                self.last_print = null;
                self.handleEsc();
            },
            .osc_dispatch => {
                self.last_print = null;
                self.handleOsc();
            },
            .unsupported_apc => self.last_print = null,
        }
    }

    /// True when the CSI being dispatched is REP (`CSI Ps b`).
    fn isRepeatCsi(self: *const Terminal) bool {
        return self.parser.execute_byte == 'b' and self.parser.csi_private == 0 and
            self.parser.intermediate_count == 0;
    }

    // -- Print --

    fn printChar(self: *Terminal, codepoint: u21) void {
        self.printMapped(self.charset.map(codepoint));
    }

    /// Prints a code point the character set already mapped, so REP replays the
    /// graphic that was displayed instead of mapping the raw input again.
    fn printMapped(self: *Terminal, mapped: u21) void {
        if (!self.segmenter.breaksBefore(mapped)) {
            if (self.extendCluster(mapped)) {
                self.extendGraphic(mapped);
                return;
            }
            // The cluster is no longer before the cursor. A zero-width
            // continuation has no cell to attach to and is dropped, as in
            // ghostty; the segmenter still holds the grapheme, so the
            // continuations after it are dropped too.
            const gcb = grapheme_mod.props(mapped).gcb;
            if (gcb == .extend or gcb == .zwj) return;
        }

        if (self.wrap_pending and self.auto_wrap) {
            self.cursor_col = 0;
            self.doLinefeed(WRAPPED);
        }

        var char = mapped;
        var width: u8 = if (char < unicode_width.first_wide) cell_mod.WIDTH_NARROW else unicode_width.displayWidth(char);
        if (width == cell_mod.WIDTH_WIDE and self.cols < 2) {
            // A one-column grid cannot hold a wide pair. Consume a blank
            // cell instead, preserving the usual cursor and wrapping behavior.
            char = ' ';
            width = cell_mod.WIDTH_NARROW;
        }

        if (width == cell_mod.WIDTH_WIDE and self.cursor_col + 1 >= self.cols) {
            if (self.auto_wrap) {
                const blank = self.blankCell();
                self.grid.clearWideCellAt(self.cursor_row, self.cursor_col, blank);
                self.grid.setCell(self.cursor_row, self.cursor_col, blank);
                self.cursor_col = 0;
                self.doLinefeed(WRAPPED_PADDED);
            } else {
                self.segmenter = .{};
                return;
            }
        }

        // IRM (`CSI 4 h`) opens `width` columns before the new character and
        // shifts the rest of the row right, dropping what passes the last column.
        if (self.insert_mode) {
            self.grid.insertCells(self.cursor_row, self.cursor_col, width, self.blankCell());
        }

        // Overwriting a narrow cell with a narrow one cannot split a wide pair.
        if (width == cell_mod.WIDTH_WIDE or self.grid.getCell(self.cursor_row, self.cursor_col).width != cell_mod.WIDTH_NARROW) {
            const blank = self.blankCell();
            self.grid.clearWideCellAt(self.cursor_row, self.cursor_col, blank);
            if (width == cell_mod.WIDTH_WIDE) {
                self.grid.clearWideCellAt(self.cursor_row, self.cursor_col + 1, blank);
            }
        }

        self.cluster_row = self.cursor_row;
        self.cluster_col = self.cursor_col;
        self.recordGraphic(char);
        self.grid.setCell(self.cursor_row, self.cursor_col, Cell{
            .char = @intCast(char),
            .fg = self.current_fg,
            .bg = self.current_bg,
            .flags = self.current_flags,
            .width = width,
            .link = self.current_link,
        });

        if (width == cell_mod.WIDTH_WIDE) {
            self.grid.setCell(self.cursor_row, self.cursor_col + 1, self.continuationCell());
        }

        if (self.cursor_col + width < self.cols) {
            self.cursor_col += width;
        } else if (self.auto_wrap) {
            self.cursor_col = self.cols - 1;
            self.wrap_pending = true;
        } else {
            self.cursor_col = self.cols - 1;
        }
    }

    /// REP (`CSI Ps b`) prints the grapheme printed last Ps more times. With no
    /// preceding graphic it prints nothing.
    fn repeatPrecedingChar(self: *Terminal, n: u16) void {
        const graphic = self.last_print orelse return;
        const count: u32 = if (n == 0) 1 else n;
        if (self.repeatPlainChar(&graphic, count)) return;
        var copy: u32 = 0;
        while (copy < count) : (copy += 1) self.replayRepeatCopy(&graphic);
    }

    /// Prints one copy of a graphic by replaying its code points, the way REP
    /// works one grapheme at a time. The copy is its own grapheme, so it does
    /// not merge with the graphic REP repeats, but its code points join into
    /// one cluster.
    fn replayRepeatCopy(self: *Terminal, graphic: *const PrintedGraphic) void {
        self.segmenter = .{};
        var offset: usize = 0;
        while (offset < graphic.len) {
            const seq_len = std.unicode.utf8ByteSequenceLength(graphic.bytes[offset]) catch break;
            if (offset + seq_len > graphic.len) break;
            const cp = std.unicode.utf8Decode(graphic.bytes[offset .. offset + seq_len]) catch break;
            offset += seq_len;
            self.printMapped(cp);
        }
    }

    /// Fills a run of copies of the graphic printed last when that graphic is a
    /// single narrow code point. Returns false for every other graphic, which
    /// the caller replays one copy at a time: a wider one can take two cells,
    /// one that joins with itself merges the copies into a single cluster, and
    /// insert or no-wrap modes move other cells with every copy.
    fn repeatPlainChar(self: *Terminal, graphic: *const PrintedGraphic, count: u32) bool {
        if (!self.auto_wrap or self.insert_mode) return false;
        const codepoint = aloneCodePoint(graphic) orelse return false;
        if (codepoint >= unicode_width.first_wide) return false;
        if (grapheme_mod.props(codepoint).gcb != .other) return false;
        const cell = Cell{
            .char = @intCast(codepoint),
            .fg = self.current_fg,
            .bg = self.current_bg,
            .flags = self.current_flags,
            .width = cell_mod.WIDTH_NARROW,
            .link = self.current_link,
        };
        self.fillRepeat(cell, count);
        // REP leaves the segmenter where its last copy left it, so a code point
        // after the run joins or breaks as it would have.
        _ = self.segmenter.breaksBefore(codepoint);
        self.recordGraphic(codepoint);
        return true;
    }

    /// The single code point a graphic holds, or null when it holds several or
    /// does not decode.
    fn aloneCodePoint(graphic: *const PrintedGraphic) ?u21 {
        if (graphic.len == 0) return null;
        const len = std.unicode.utf8ByteSequenceLength(graphic.bytes[0]) catch return null;
        if (len != graphic.len) return null;
        return std.unicode.utf8Decode(graphic.bytes[0..len]) catch null;
    }

    /// Prints `count` copies of `cell` from the cursor a row at a time, leaving
    /// the cursor and the cluster where the last copy put them. A run that
    /// fills the screen repeats one lap, so the laps that only rewrite cells the
    /// screen already holds are recorded in history instead of drawn.
    fn fillRepeat(self: *Terminal, cell: Cell, count: u32) void {
        const blank = self.blankCell();
        const cols: u32 = self.cols;
        const bottom: u32 = self.scroll_bottom;
        const start_row: u32 = self.cursor_row;
        // The laps that fill the region have to be walked. After that the run
        // settles as soon as it has scrolled out the rows it did not write: the
        // ones above where it started, or every row when it started below the
        // region and only scrolls it.
        const settled: u32 = if (start_row >= bottom)
            bottom - self.scroll_top + 1
        else if (start_row > self.scroll_top)
            start_row - self.scroll_top + 1
        else
            1;
        var left = count;
        var row: u32 = self.cursor_row;
        var col: u32 = self.cursor_col;
        var pending = self.wrap_pending;
        var scrolls: u32 = 0;

        while (left > 0) {
            if (pending) {
                // The copy after a full row starts the next one, scrolling the
                // region when the row it leaves ends it.
                self.grid.wrapped[row] = WRAPPED;
                pending = false;
                col = 0;
                if (row + 1 < bottom) {
                    row += 1;
                } else {
                    self.scrollRepeatRow();
                    scrolls += 1;
                }
                continue;
            }
            const written = @min(left, cols - col);
            self.writeRepeatCells(row, col, written, cell, blank);
            left -= written;
            self.cluster_row = @intCast(row);
            self.cluster_col = @intCast(col + written - 1);
            col += written;
            if (col < cols) break;
            // The last column keeps the cursor until the next copy wraps.
            col = cols - 1;
            pending = true;
            // Only a wrap at the bottom of the region repeats a lap, and only
            // after the run has scrolled out the rows it did not write.
            if (left < cols or scrolls < settled or row + 1 < bottom) continue;
            const marker = self.repeatLapMarker(row, cell) orelse continue;
            const laps = left / cols;
            left %= cols;
            // The laps only move history. The copy after them scrolls the row
            // the run just filled and starts the next one, as it would have.
            self.pushRepeatRows(laps, marker);
            self.grid.advanceScrollRowIds(self.scroll_top, self.scroll_bottom, laps);
            if (left == 0) break;
            continue;
        }
        self.cursor_row = @intCast(row);
        self.cursor_col = @intCast(col);
        self.wrap_pending = pending;
    }

    /// Writes `copies` narrow cells from `start` on `row`, blanking the wide
    /// pairs a print per copy would split at either end of the run.
    fn writeRepeatCells(self: *Terminal, row: u32, start: u32, copies: u32, cell: Cell, blank: Cell) void {
        const index: u16 = @intCast(row);
        const line = self.grid.getRow(index);
        const begin: u16 = @intCast(start);
        const end: u16 = @intCast(start + copies);
        if (line[begin].width != cell_mod.WIDTH_NARROW) self.grid.clearWideCellAt(index, begin, blank);
        @memset(line[begin..end], cell);
        // A wide pair whose head the run overwrote cannot keep its tail.
        if (end < self.cols and line[end].width == cell_mod.WIDTH_CONTINUATION) line[end] = blank;
        // A write to the last column replaces any wide-glyph padding there.
        if (end == self.cols and self.grid.wrapped[index] == WRAPPED_PADDED) self.grid.wrapped[index] = WRAPPED;
        self.grid.dirty[index] = 1;
    }

    /// Scrolls the scroll region up one row the way a linefeed does, pushing the
    /// row that leaves the top of it.
    fn scrollRepeatRow(self: *Terminal) void {
        self.pushRepeatRows(1, self.grid.wrapped[self.scroll_top]);
        self.grid.scrollUp(self.scroll_top, self.scroll_bottom, 1, self.blankCell());
    }

    /// Records the row `count` scrolls push out of the top of the region. Those
    /// scrolls leave the screen as they found it, so only the history they keep
    /// moves.
    fn pushRepeatRows(self: *Terminal, count: u32, marker: u8) void {
        if (self.scroll_top != 0 or self.using_alt_screen) return;
        if (self.scrollback) |sb| {
            sb.pushRepeat(self.grid.rowConst(0), self.cols, marker, count);
        }
    }

    /// The marker of the row a lap of copies scrolls out of the region, or null
    /// when that lap changes the screen. A lap leaves the screen as it found it
    /// once every row it moves holds the cells it writes: a cursor on the
    /// region's last row fills that row before it wraps, and a cursor below the
    /// region only scrolls rows that came in blank.
    fn repeatLapMarker(self: *const Terminal, cursor_row: u32, cell: Cell) ?u8 {
        const last: u16 = self.scroll_bottom - 1;
        const fills = cursor_row == last;
        const pattern = if (fills) cell else self.blankCell();
        const marker: u8 = if (fills) WRAPPED else 0;
        const stop: u16 = if (fills) last else self.scroll_bottom;
        var row: u16 = self.scroll_top;
        while (row < stop) : (row += 1) {
            if (self.grid.wrapped[row] != marker) return null;
            for (self.grid.rowConst(row)[0..self.cols]) |stored| {
                if (!sameRepeatCell(stored, pattern)) return null;
            }
        }
        return marker;
    }

    /// Starts the graphic REP repeats with the code point printed now.
    fn recordGraphic(self: *Terminal, codepoint: u21) void {
        if (self.last_print) |*graphic| {
            // Reuse the existing buffer instead of copying a fresh one per cell.
            graphic.len = 0;
            graphic.set(codepoint);
            return;
        }
        var graphic = PrintedGraphic{};
        graphic.set(codepoint);
        self.last_print = graphic;
    }

    /// Adds a continuation code point to the graphic REP repeats.
    fn extendGraphic(self: *Terminal, codepoint: u21) void {
        if (self.last_print) |*graphic| {
            graphic.append(codepoint);
        } else {
            self.recordGraphic(codepoint);
        }
    }

    /// Appends a code point to the cluster printed last, widening it when VS16,
    /// a second regional indicator, or a ZWJ-joined pictograph turns it into
    /// emoji presentation, and narrowing it when VS15 selects text presentation.
    /// Returns false when the cluster no longer sits before the cursor; the
    /// caller then opens a new cluster.
    fn extendCluster(self: *Terminal, cp: u21) bool {
        const row = self.cluster_row;
        const col = self.cluster_col;
        if (row >= self.rows or col >= self.cols) return false;
        var cell = self.grid.getCell(row, col);
        if (cell.width == cell_mod.WIDTH_CONTINUATION) return false;
        if (!self.clusterAtCursor(cell.width)) return false;

        var buf: [grapheme_mod.MAX_CLUSTER_CODEPOINTS * 4]u8 = undefined;
        var len: usize = 0;
        if (cell.char & grapheme_mod.CLUSTER_BIT != 0) {
            const existing = self.clusters.get(cell.char & ~grapheme_mod.CLUSTER_BIT) orelse return false;
            @memcpy(buf[0..existing.len], existing);
            len = existing.len;
        } else {
            len = std.unicode.utf8Encode(@intCast(cell.char), &buf) catch return false;
        }
        const stored = std.unicode.utf8CountCodepoints(buf[0..len]) catch return false;
        const after_zwj = len >= 3 and std.mem.eql(u8, buf[len - 3 .. len], "\u{200D}");
        if (stored < grapheme_mod.MAX_CLUSTER_CODEPOINTS) {
            len += std.unicode.utf8Encode(cp, buf[len..]) catch return false;
            if (self.clusters.intern(grid_mod.allocator, buf[0..len])) |index| {
                cell.char = grapheme_mod.CLUSTER_BIT | index;
            }
        }

        const widens = cell.width == cell_mod.WIDTH_NARROW and
            (cp == 0xFE0F or grapheme_mod.props(cp).gcb == .regional_indicator or
                (after_zwj and grapheme_mod.props(cp).ext_pict)) and
            col + 1 < self.cols;
        if (widens) {
            const blank = self.blankCell();
            // Insert mode keeps the rest of the row after the grapheme, so the
            // extra column it takes has to be opened, not overwritten.
            if (self.insert_mode) self.grid.insertCells(row, col + 1, 1, blank);
            self.grid.clearWideCellAt(row, col + 1, blank);
            cell.width = cell_mod.WIDTH_WIDE;
            self.grid.setCell(row, col + 1, Cell{
                .char = 0,
                .fg = cell.fg,
                .bg = cell.bg,
                .flags = cell.flags,
                .width = cell_mod.WIDTH_CONTINUATION,
                .link = cell.link,
            });
            if (col + 2 < self.cols) {
                self.cursor_col = col + 2;
            } else if (self.auto_wrap) {
                self.cursor_col = self.cols - 1;
                self.wrap_pending = true;
            } else {
                self.cursor_col = self.cols - 1;
            }
        } else if (cp == 0xFE0E and cell.width == cell_mod.WIDTH_WIDE) {
            // Text presentation: VS15 on an emoji variation base takes one cell.
            const base = std.unicode.utf8Decode(buf[0..(std.unicode.utf8ByteSequenceLength(buf[0]) catch 1)]) catch 0;
            if (grapheme_mod.props(base).emoji_vs_base) {
                cell.width = cell_mod.WIDTH_NARROW;
                // Insert mode keeps the rest of the row after the grapheme, so
                // the column the narrow form frees closes up.
                if (self.insert_mode) {
                    self.grid.deleteCells(row, col + 1, 1, self.blankCell());
                } else {
                    self.grid.setCell(row, col + 1, self.blankCell());
                }
                // Like ghostty, a cursor on the last column stays there.
                if (self.cursor_col != self.cols - 1) self.cursor_col = col + 1;
                self.wrap_pending = false;
            }
        }
        self.grid.setCell(row, col, cell);
        return true;
    }

    /// True when the cluster printed last occupies the cells right before the
    /// cursor, so a continuation code point attaches to it. A wide cluster that
    /// ends at the edge leaves the cursor on its last column instead.
    fn clusterAtCursor(self: *const Terminal, width: u8) bool {
        if (self.cluster_row != self.cursor_row) return false;
        const end: u16 = self.cluster_col + width;
        if (end == self.cursor_col) return true;
        return self.cursor_col == self.cols - 1 and end >= self.cols and
            (self.wrap_pending or !self.auto_wrap);
    }

    // -- C0 control codes --

    fn executeControl(self: *Terminal, byte: u8) void {
        switch (byte) {
            0x07 => self.bell_count +|= 1, // BEL
            0x08, 0x7F => self.backspace(),
            0x09 => self.horizontalTab(),
            0x0A, 0x0B, 0x0C => {
                self.doLinefeed(0);
                if (self.linefeed_mode) self.carriageReturn();
            },
            0x0D => self.carriageReturn(),
            0x0E => self.charset.gl = 1, // SO / LS1
            0x0F => self.charset.gl = 0, // SI / LS0
            else => {},
        }
    }

    fn backspace(self: *Terminal) void {
        if (self.cursor_col > 0) {
            self.cursor_col -= 1;
            self.wrap_pending = false;
        }
    }

    fn horizontalTab(self: *Terminal) void {
        var col = self.cursor_col + 1;
        while (col < self.cols) : (col += 1) {
            if (self.tab_stops[col] == 1) break;
        }
        self.cursor_col = if (col >= self.cols) self.cols - 1 else col;
        self.wrap_pending = false;
    }

    fn doLinefeed(self: *Terminal, wrap: u8) void {
        self.wrap_pending = false;
        // An explicit line break can replace a wrap from an earlier write.
        if (self.grid.wrapped[self.cursor_row] != wrap) {
            self.grid.wrapped[self.cursor_row] = wrap;
            self.grid.dirty[self.cursor_row] = 1;
        }
        if (self.cursor_row + 1 >= self.scroll_bottom) {
            if (!self.using_alt_screen and self.scroll_top == 0) {
                if (self.scrollback) |sb| {
                    sb.push(self.grid.getRow(self.scroll_top), self.cols, self.grid.wrapped[self.scroll_top]);
                }
            }
            self.grid.scrollUp(self.scroll_top, self.scroll_bottom, 1, self.blankCell());
        } else {
            self.cursor_row += 1;
        }
    }

    fn carriageReturn(self: *Terminal) void {
        self.cursor_col = 0;
        self.wrap_pending = false;
    }

    // -- ESC dispatch --

    fn handleEsc(self: *Terminal) void {
        const byte = self.parser.execute_byte;
        if (self.parser.intermediate_count > 0) {
            if (self.parser.intermediate_count != 1) return;
            switch (self.parser.intermediates[0]) {
                '(', ')', '*', '+' => |intermediate| {
                    if (charset_mod.Charset.fromDesignator(byte)) |charset| {
                        self.charset.slots[intermediate - '('] = charset;
                    }
                },
                '#' => if (byte == '8') self.decaln(),
                else => {},
            }
            // An unsupported designation must not dispatch its final byte
            // as a bare ESC command (e.g. ESC ( c must not reset the screen).
            return;
        }

        switch (byte) {
            '7' => self.saveCursor(),
            '8' => self.restoreCursor(),
            'D' => self.doLinefeed(0),
            'E' => {
                self.carriageReturn();
                self.doLinefeed(0);
            },
            'M' => self.reverseIndex(),
            'c' => self.fullReset(),
            'H' => self.setTabStop(),
            'n' => self.charset.gl = 2, // LS2
            'o' => self.charset.gl = 3, // LS3
            'N' => self.charset.single_shift = 2, // SS2
            'O' => self.charset.single_shift = 3, // SS3
            else => {},
        }
    }

    fn decaln(self: *Terminal) void {
        var r: u16 = 0;
        while (r < self.rows) : (r += 1) {
            var c: u16 = 0;
            while (c < self.cols) : (c += 1) {
                self.grid.setCell(r, c, Cell{ .char = 'E' });
            }
        }
        self.cursor_row = 0;
        self.cursor_col = 0;
    }

    fn setTabStop(self: *Terminal) void {
        if (self.cursor_col < grid_mod.MAX_COLS) {
            self.tab_stops[self.cursor_col] = 1;
        }
    }

    fn saveCursor(self: *Terminal) void {
        self.saved_cursor_row = self.cursor_row;
        self.saved_cursor_col = self.cursor_col;
        self.saved_origin_mode = self.origin_mode;
        self.saved_wrap_pending = self.wrap_pending;
        self.saved_fg = self.current_fg;
        self.saved_bg = self.current_bg;
        self.saved_flags = self.current_flags;
        self.saved_charset[@intFromBool(self.using_alt_screen)] = self.charset;
    }

    fn restoreCursor(self: *Terminal) void {
        // DECRC puts the origin mode back before the row is placed, so the row
        // it saved lands inside the margins the way xterm's CursorSet does.
        self.origin_mode = self.saved_origin_mode;
        self.cursor_row = self.savedRow(self.saved_cursor_row);
        self.cursor_col = @min(self.saved_cursor_col, self.cols - 1);
        self.current_fg = self.saved_fg;
        self.current_bg = self.saved_bg;
        self.current_flags = self.saved_flags;
        self.charset = self.saved_charset[@intFromBool(self.using_alt_screen)];
        self.wrap_pending = self.saved_wrap_pending;
    }

    /// The absolute row DECRC restores: clamped to the screen, or to the
    /// scrolling region while origin mode is on.
    fn savedRow(self: *const Terminal, row: u16) u16 {
        const last = @min(self.lastRow(), self.rows - 1);
        if (!self.origin_mode) return @min(row, last);
        return std.math.clamp(row, @min(self.scroll_top, last), last);
    }

    fn reverseIndex(self: *Terminal) void {
        if (self.cursor_row == self.scroll_top) {
            self.grid.scrollDown(self.scroll_top, self.scroll_bottom, 1, self.blankCell());
        } else if (self.cursor_row > 0) {
            self.cursor_row -= 1;
        }
    }

    fn fullReset(self: *Terminal) void {
        self.reset(self.cols, self.rows);
        if (self.scrollback) |sb| sb.clearLastWrap();
    }

    // -- CSI dispatch --

    fn handleCsi(self: *Terminal) void {
        const final = self.parser.execute_byte;

        // DECSCUSR is CSI Ps SP q; bare CSI q controls keyboard LEDs.
        if (final == 'q' and self.parser.csi_private == 0 and
            self.parser.intermediate_count == 1 and self.parser.intermediates[0] == ' ')
        {
            if (self.parser.param_count <= 1) {
                const style = self.parser.getParam(0, 0);
                if (style <= 6) {
                    self.cursor_shape = switch (style) {
                        3, 4 => .underline,
                        5, 6 => .bar,
                        else => .block,
                    };
                    // Zero restores wterm's default steady block cursor.
                    self.cursor_blinking = style == 1 or style == 3 or style == 5;
                }
            }
            return;
        }

        if (final == 'c') {
            if (self.parser.csi_private == 0 and self.parser.intermediate_count == 0) {
                // VT100 with the advanced video option, matching Ghostty's DA1 reply.
                self.enqueueResponse("\x1b[?1;2c");
            } else {
                self.logUnhandled(final, self.parser.csi_private);
            }
            return;
        }

        if (final == 'u' and switch (self.parser.csi_private) {
            '?', '>', '<', '=' => true,
            else => false,
        }) {
            self.handleKittyKeyboard();
            return;
        }
        if (self.parser.csi_private == '?' and final == 'm' and self.parser.intermediate_count == 0) {
            // XTQMODKEYS: only the modifyOtherKeys resource is reported.
            if (self.parser.param_count == 1 and self.parser.getParam(0, 0) == 4) {
                self.enqueueResponse(if (self.modify_other_keys_2) "\x1b[>4;2m" else "\x1b[>4;0m");
            }
            return;
        }
        if (self.parser.csi_private == '?') {
            self.handlePrivateMode(final);
            return;
        }
        if (self.parser.csi_private == '!' and final == 'p') {
            self.softReset();
            return;
        }
        if (self.parser.csi_private == '>' and final == 'm' and self.parser.intermediate_count == 0) {
            self.setModifyKeys();
            return;
        }
        if (self.parser.csi_private == '>' and final == 'n' and self.parser.intermediate_count == 0) {
            // Disabling any modifier resource returns other keys to legacy.
            self.modify_other_keys_2 = false;
            return;
        }
        if (self.parser.csi_private == '>') {
            self.logUnhandled(final, '>');
            return;
        }

        switch (final) {
            'A' => self.cursorUp(self.parser.getParam(0, 1)),
            'B' => self.cursorDown(self.parser.getParam(0, 1)),
            'C' => self.cursorForward(self.parser.getParam(0, 1)),
            'D' => self.cursorBackward(self.parser.getParam(0, 1)),
            'E' => {
                self.cursorDown(self.parser.getParam(0, 1));
                self.cursor_col = 0;
            },
            'F' => {
                self.cursorUp(self.parser.getParam(0, 1));
                self.cursor_col = 0;
            },
            'G' => self.cursorToColumn(self.parser.getParam(0, 1)),
            'H', 'f' => self.cursorPosition(self.parser.getParam(0, 1), self.parser.getParam(1, 1)),
            'J' => self.eraseInDisplay(self.parser.getParam(0, 0)),
            'K' => self.eraseInLine(self.parser.getParam(0, 0)),
            'L' => self.insertLines(self.parser.getParam(0, 1)),
            'M' => self.deleteLines(self.parser.getParam(0, 1)),
            'P' => self.deleteChars(self.parser.getParam(0, 1)),
            'S' => self.scrollUpN(self.parser.getParam(0, 1)),
            'T' => self.scrollDownN(self.parser.getParam(0, 1)),
            'X' => self.eraseChars(self.parser.getParam(0, 1)),
            'a' => self.cursorForward(self.parser.getParam(0, 1)),
            'b' => self.repeatPrecedingChar(self.parser.getParam(0, 1)),
            'd' => self.cursorToRow(self.parser.getParam(0, 1)),
            'e' => self.cursorDown(self.parser.getParam(0, 1)),
            'g' => self.clearTabStop(self.parser.getParam(0, 0)),
            'h' => self.handleMode(true),
            'l' => self.handleMode(false),
            'm' => self.handleSgr(),
            'n' => self.handleDeviceStatus(),
            'r' => self.setScrollRegion(self.parser.getParam(0, 1), self.parser.getParam(1, self.rows)),
            's' => self.saveCursor(),
            't' => {}, // window manipulation - ignore
            'u' => self.restoreCursor(),
            '@' => self.insertBlanks(self.parser.getParam(0, 1)),
            '`' => self.cursorToColumn(self.parser.getParam(0, 1)),
            else => self.logUnhandled(final, 0),
        }
    }

    /// XTMODKEYS `CSI > Pp ; Pv m`. Like Ghostty, any valid resource change
    /// leaves level 2 unless it sets modifyOtherKeys (Pp 4) to level 2.
    fn setModifyKeys(self: *Terminal) void {
        if (self.parser.param_count == 0) {
            self.modify_other_keys_2 = false;
            return;
        }
        if (self.parser.param_count > 2) return;
        const resource = self.parser.getParam(0, 0);
        switch (resource) {
            0, 1, 2, 4 => {},
            else => return,
        }
        self.modify_other_keys_2 = resource == 4 and self.parser.param_count == 2 and
            self.parser.getParam(1, 0) == 2;
    }

    fn activeKittyKeyboard(self: *Terminal) *KittyFlagStack {
        return if (self.using_alt_screen)
            &self.alternate_kitty_keyboard
        else
            &self.primary_kitty_keyboard;
    }

    pub fn kittyKeyboardFlags(self: *Terminal) u5 {
        return self.activeKittyKeyboard().current();
    }

    fn handleKittyKeyboard(self: *Terminal) void {
        const stack = self.activeKittyKeyboard();
        switch (self.parser.csi_private) {
            '?' => {
                var buf: [RESPONSE_MAX_BYTES]u8 = undefined;
                const response = std.fmt.bufPrint(
                    &buf,
                    "\x1b[?{d}u",
                    .{stack.current()},
                ) catch return;
                self.enqueueResponse(response);
            },
            '>' => {
                const value = if (self.parser.param_count == 1)
                    self.parser.getParam(0, 0)
                else
                    0;
                if (value <= 31) stack.push(@intCast(value));
            },
            '<' => {
                const count = if (self.parser.param_count == 1)
                    self.parser.getParam(0, 1)
                else
                    1;
                stack.pop(count);
            },
            '=' => {
                const value = self.parser.getParam(0, 0);
                const mode = self.parser.getParam(1, 1);
                if (value <= 31 and mode >= 1 and mode <= 3) {
                    stack.set(@intCast(value), mode);
                }
            },
            else => unreachable,
        }
    }

    fn handlePrivateMode(self: *Terminal, final: u8) void {
        if (final == 'p' and self.parser.intermediate_count == 1 and
            self.parser.intermediates[0] == '$')
        {
            if (self.parser.param_count == 1 and !self.parser.subparam[0]) {
                self.reportPrivateMode(self.parser.params[0]);
            }
            return;
        }
        if (self.parser.intermediate_count != 0) {
            self.logUnhandled(final, '?');
            return;
        }
        switch (final) {
            'h' => self.setPrivateMode(true),
            'l' => self.setPrivateMode(false),
            'n' => {
                if (self.parser.param_count == 1 and !self.parser.subparam[0] and
                    self.parser.params[0] == 996)
                {
                    self.reportColorScheme();
                } else self.logUnhandled(final, '?');
            },
            else => self.logUnhandled(final, '?'),
        }
    }

    /// SM/RM (`CSI Ps h`, `CSI Ps l`) for the non-private modes. Only IRM has
    /// an effect; the rest stay in the unhandled log.
    fn handleMode(self: *Terminal, enabled: bool) void {
        const final: u8 = if (enabled) 'h' else 'l';
        if (self.parser.intermediate_count != 0) {
            self.logUnhandled(final, 0);
            return;
        }
        const count = if (self.parser.param_count == 0) @as(u8, 1) else self.parser.param_count;
        var i: u8 = 0;
        while (i < count) : (i += 1) {
            switch (self.parser.getParam(i, 0)) {
                4 => self.insert_mode = enabled,
                else => self.logUnhandled(final, 0),
            }
        }
    }

    /// DECOM (`CSI ? 6 h`, `CSI ? 6 l`). Toggling it homes the cursor: the top
    /// of the scrolling region when set, the top of the screen when reset.
    fn setOriginMode(self: *Terminal, enabled: bool) void {
        self.origin_mode = enabled;
        self.cursor_row = if (enabled) self.scroll_top else 0;
        self.cursor_col = 0;
        self.wrap_pending = false;
    }

    fn setPrivateMode(self: *Terminal, enabled: bool) void {
        var i: u8 = 0;
        const count = if (self.parser.param_count == 0) @as(u8, 1) else self.parser.param_count;
        while (i < count) : (i += 1) {
            const mode = self.parser.params[i];
            if (privateModeBit(mode)) |bit| {
                const mask = @as(u16, 1) << bit;
                if (enabled) self.private_mode_bits |= mask else self.private_mode_bits &= ~mask;
            }
            switch (mode) {
                1 => self.cursor_keys_app = enabled,
                6 => self.setOriginMode(enabled),
                7 => self.auto_wrap = enabled,
                12 => self.cursor_blinking = enabled,
                20 => self.linefeed_mode = enabled,
                25 => self.cursor_visible = enabled,
                47 => self.switchScreen(enabled, false),
                1000 => self.setMouseTracking(1000, enabled),
                1002 => self.setMouseTracking(1002, enabled),
                1003 => self.setMouseTracking(1003, enabled),
                1004 => self.focus_events = enabled,
                1005 => self.mouse_encoding = if (enabled) .utf8 else .x10,
                1006 => self.mouse_encoding = if (enabled) .sgr else .x10,
                1015 => self.mouse_encoding = if (enabled) .urxvt else .x10,
                1016 => self.mouse_encoding = if (enabled) .sgr_pixels else .x10,
                1047 => self.switchScreen(enabled, false),
                1048 => {
                    if (enabled) self.saveCursor() else self.restoreCursor();
                },
                1049 => self.switchScreen(enabled, true),
                2004 => self.bracketed_paste = enabled,
                2031 => self.report_color_scheme = enabled,
                2026 => {
                    if (enabled and !self.synchronized_output) {
                        self.synchronized_output_generation +%= 1;
                    }
                    self.synchronized_output = enabled;
                },
                else => {},
            }
        }
    }

    fn reportPrivateMode(self: *Terminal, mode: u16) void {
        const active: ?bool = switch (mode) {
            1 => self.cursor_keys_app,
            6 => self.origin_mode,
            7 => self.auto_wrap,
            12 => self.cursor_blinking,
            25 => self.cursor_visible,
            1004 => self.focus_events,
            2004 => self.bracketed_paste,
            2026 => self.synchronized_output,
            2031 => self.report_color_scheme,
            else => if (privateModeBit(mode)) |bit|
                self.private_mode_bits & (@as(u16, 1) << bit) != 0
            else
                null,
        };
        const status: u8 = if (active) |enabled| (if (enabled) @as(u8, 1) else 2) else 0;
        var buf: [RESPONSE_MAX_BYTES]u8 = undefined;
        const response = std.fmt.bufPrint(&buf, "\x1b[?{d};{d}$y", .{ mode, status }) catch return;
        self.enqueueResponse(response);
    }

    fn setMouseTracking(self: *Terminal, mode: u16, enabled: bool) void {
        if (enabled) {
            self.mouse_tracking = mode;
        } else if (self.mouse_tracking == mode) {
            self.mouse_tracking = 0;
        }
    }

    fn switchScreen(self: *Terminal, alt: bool, save_cursor: bool) void {
        if (alt == self.using_alt_screen) return;
        const ag = self.alt_grid orelse return;

        if (alt) {
            ag.ensureCapacity(self.cols, self.rows) catch return;
            self.alt_saved_cursor_shape = self.cursor_shape;
            self.alt_saved_link = self.current_link;
            self.current_link = 0;
            if (save_cursor) self.saveCursorToAlt();
            std.mem.swap(Grid, &self.grid, ag);
            self.grid.reset(self.cols, self.rows);
            self.using_alt_screen = true;
        } else {
            std.mem.swap(Grid, &self.grid, ag);
            self.using_alt_screen = false;
            self.current_link = self.alt_saved_link;
            if (save_cursor) {
                self.restoreCursorFromAlt();
                self.cursor_shape = self.alt_saved_cursor_shape;
            }
            var r: u16 = 0;
            while (r < self.rows) : (r += 1) {
                self.grid.dirty[r] = 1;
            }
        }
        self.scroll_top = 0;
        self.scroll_bottom = self.rows;
    }

    fn saveCursorToAlt(self: *Terminal) void {
        self.alt_saved_cursor_row = self.cursor_row;
        self.alt_saved_cursor_col = self.cursor_col;
        self.alt_saved_fg = self.current_fg;
        self.alt_saved_bg = self.current_bg;
        self.alt_saved_flags = self.current_flags;
        self.alt_saved_charset = self.charset;
    }

    fn restoreCursorFromAlt(self: *Terminal) void {
        self.cursor_row = @min(self.alt_saved_cursor_row, self.rows - 1);
        self.cursor_col = @min(self.alt_saved_cursor_col, self.cols - 1);
        self.current_fg = self.alt_saved_fg;
        self.current_bg = self.alt_saved_bg;
        self.current_flags = self.alt_saved_flags;
        self.charset = self.alt_saved_charset;
        self.wrap_pending = false;
    }

    fn softReset(self: *Terminal) void {
        self.charset = .{};
        self.saved_charset[@intFromBool(self.using_alt_screen)] = .{};
        self.cursor_visible = true;
        self.origin_mode = false;
        self.insert_mode = false;
        self.auto_wrap = true;
        self.cursor_keys_app = false;
        self.bracketed_paste = false;
        self.mouse_tracking = 0;
        self.mouse_encoding = .x10;
        self.private_mode_bits &= ~mouse_private_mode_bits;
        self.focus_events = false;
        self.synchronized_output = false;
        self.scroll_top = 0;
        self.scroll_bottom = self.rows;
        self.resetStyle();
    }

    fn handleDeviceStatus(self: *Terminal) void {
        if (self.parser.csi_private != 0 or self.parser.intermediate_count != 0 or
            self.parser.param_count != 1 or self.parser.subparam[0]) return;

        switch (self.parser.params[0]) {
            5 => self.enqueueResponse("\x1b[0n"),
            6 => {
                // CPR – Cursor Position Report: ESC [ row ; col R. Origin
                // mode reports the row relative to the top margin.
                const row = if (self.origin_mode and self.cursor_row >= self.scroll_top)
                    self.cursor_row - self.scroll_top + 1
                else
                    self.cursor_row + 1;
                const col = self.cursor_col + 1;
                var buf: [64]u8 = undefined;
                var len: u8 = 0;
                buf[len] = 0x1B;
                len += 1;
                buf[len] = '[';
                len += 1;
                len = appendU16(buf[0..], len, row);
                buf[len] = ';';
                len += 1;
                len = appendU16(buf[0..], len, col);
                buf[len] = 'R';
                len += 1;
                self.enqueueResponse(buf[0..len]);
            },
            else => {},
        }
    }

    // -- Cursor movement --

    fn cursorUp(self: *Terminal, n: u16) void {
        const amount = if (n == 0) 1 else n;
        // Origin mode keeps a relative move inside the scrolling region.
        const floor: u16 = if (self.origin_mode) self.scroll_top else 0;
        self.cursor_row = if (self.cursor_row <= floor or amount >= self.cursor_row - floor)
            floor
        else
            self.cursor_row - amount;
        self.wrap_pending = false;
    }

    fn cursorDown(self: *Terminal, n: u16) void {
        const amount = if (n == 0) 1 else n;
        const max = self.lastRow();
        self.cursor_row = if (self.cursor_row >= max or amount > max - self.cursor_row)
            max
        else
            self.cursor_row + amount;
        self.wrap_pending = false;
    }

    /// The last row a relative move may reach: the bottom margin in origin
    /// mode, the screen bottom otherwise.
    fn lastRow(self: *const Terminal) u16 {
        if (!self.origin_mode) return self.rows - 1;
        const bottom = if (self.scroll_bottom == 0) self.rows else self.scroll_bottom;
        return bottom - 1;
    }

    fn cursorForward(self: *Terminal, n: u16) void {
        const amount = if (n == 0) 1 else n;
        const max = self.cols - 1;
        self.cursor_col = if (self.cursor_col + amount > max) max else self.cursor_col + amount;
        self.wrap_pending = false;
    }

    fn cursorBackward(self: *Terminal, n: u16) void {
        const amount = if (n == 0) 1 else n;
        self.cursor_col = if (amount > self.cursor_col) 0 else self.cursor_col - amount;
        self.wrap_pending = false;
    }

    fn cursorPosition(self: *Terminal, row_param: u16, col_param: u16) void {
        const r = if (row_param == 0) 0 else row_param - 1;
        const c = if (col_param == 0) 0 else col_param - 1;
        self.cursor_row = self.resolveRow(r);
        self.cursor_col = if (c >= self.cols) self.cols - 1 else c;
        self.wrap_pending = false;
    }

    fn cursorToColumn(self: *Terminal, col_param: u16) void {
        const c = if (col_param == 0) 0 else col_param - 1;
        self.cursor_col = if (c >= self.cols) self.cols - 1 else c;
        self.wrap_pending = false;
    }

    fn cursorToRow(self: *Terminal, row_param: u16) void {
        const r = if (row_param == 0) 0 else row_param - 1;
        self.cursor_row = self.resolveRow(r);
        self.wrap_pending = false;
    }

    /// A zero-based row for CUP, HVP, and VPA. In origin mode it counts from
    /// the top margin and stops at the bottom margin, as DECOM specifies.
    fn resolveRow(self: *const Terminal, r: u16) u16 {
        if (!self.origin_mode) return if (r >= self.rows) self.rows - 1 else r;
        const bottom = if (self.scroll_bottom == 0) self.rows else self.scroll_bottom;
        const row = @as(u32, self.scroll_top) + r;
        return if (row + 1 >= bottom) bottom - 1 else @intCast(row);
    }

    // -- Erase operations --

    // The preceding row owns the wrap into a row we are about to replace.
    fn breakWrapBefore(self: *Terminal, row: u16) void {
        if (row == 0) {
            if (self.using_alt_screen) return;
            if (self.scrollback) |sb| sb.clearLastWrap();
        } else if (self.grid.wrapped[row - 1] != 0) {
            self.grid.wrapped[row - 1] = 0;
            self.grid.dirty[row - 1] = 1;
        }
    }

    fn eraseInDisplay(self: *Terminal, mode: u16) void {
        const blank = self.blankCell();
        switch (mode) {
            0 => {
                if (self.cursor_col == 0) self.breakWrapBefore(self.cursor_row);
                self.grid.clearRangeAs(self.cursor_row, self.cursor_col, self.cols, blank);
                var r = self.cursor_row + 1;
                while (r < self.rows) : (r += 1) {
                    self.grid.clearRowAs(r, blank);
                }
            },
            1 => {
                self.breakWrapBefore(0);
                var r: u16 = 0;
                while (r < self.cursor_row) : (r += 1) {
                    self.grid.clearRowAs(r, blank);
                }
                self.grid.clearRangeAs(self.cursor_row, 0, self.cursor_col + 1, blank);
            },
            2, 3 => {
                self.breakWrapBefore(0);
                var r: u16 = 0;
                while (r < self.rows) : (r += 1) {
                    self.grid.clearRowAs(r, blank);
                }
                if (mode == 3) {
                    if (self.scrollback) |sb| sb.reset();
                }
            },
            else => {},
        }
    }

    fn eraseInLine(self: *Terminal, mode: u16) void {
        const blank = self.blankCell();
        if (mode == 2 or (mode == 0 and self.cursor_col == 0) or
            (mode == 1 and self.cursor_col + 1 == self.cols))
            self.breakWrapBefore(self.cursor_row);
        switch (mode) {
            0 => self.grid.clearRangeAs(self.cursor_row, self.cursor_col, self.cols, blank),
            1 => self.grid.clearRangeAs(self.cursor_row, 0, self.cursor_col + 1, blank),
            2 => self.grid.clearRowAs(self.cursor_row, blank),
            else => {},
        }
    }

    fn eraseChars(self: *Terminal, n: u16) void {
        const count = @min(if (n == 0) 1 else n, self.cols - self.cursor_col);
        const end = self.cursor_col + count;
        self.grid.clearRangeAs(self.cursor_row, self.cursor_col, end, self.blankCell());
    }

    // -- Insert / delete --

    fn insertLines(self: *Terminal, n: u16) void {
        if (self.cursor_row < self.scroll_top or self.cursor_row >= self.scroll_bottom) return;
        self.breakWrapBefore(self.cursor_row);
        self.grid.scrollDown(self.cursor_row, self.scroll_bottom, if (n == 0) 1 else n, self.blankCell());
        // The last shifted row lost its continuation below the margin.
        self.breakWrapBefore(self.scroll_bottom);
        self.cursor_col = 0;
        self.wrap_pending = false;
    }

    fn deleteLines(self: *Terminal, n: u16) void {
        if (self.cursor_row < self.scroll_top or self.cursor_row >= self.scroll_bottom) return;
        self.breakWrapBefore(self.cursor_row);
        // The old bottom row will precede a new blank row.
        self.breakWrapBefore(self.scroll_bottom);
        self.grid.scrollUp(self.cursor_row, self.scroll_bottom, if (n == 0) 1 else n, self.blankCell());
        self.cursor_col = 0;
        self.wrap_pending = false;
    }

    fn deleteChars(self: *Terminal, n: u16) void {
        self.grid.deleteCells(self.cursor_row, self.cursor_col, if (n == 0) 1 else n, self.blankCell());
    }

    fn insertBlanks(self: *Terminal, n: u16) void {
        self.grid.insertCells(self.cursor_row, self.cursor_col, if (n == 0) 1 else n, self.blankCell());
    }

    fn scrollUpN(self: *Terminal, n: u16) void {
        const count = if (n == 0) 1 else n;
        if (!self.using_alt_screen and self.scroll_top == 0) {
            if (self.scrollback) |sb| {
                var i: u16 = 0;
                while (i < count and i < self.scroll_bottom - self.scroll_top) : (i += 1) {
                    sb.push(self.grid.getRow(self.scroll_top + i), self.cols, self.grid.wrapped[self.scroll_top + i]);
                }
            }
        }
        self.grid.scrollUp(self.scroll_top, self.scroll_bottom, count, self.blankCell());
    }

    fn scrollDownN(self: *Terminal, n: u16) void {
        self.grid.scrollDown(self.scroll_top, self.scroll_bottom, if (n == 0) 1 else n, self.blankCell());
    }

    // -- Scroll region --

    fn setScrollRegion(self: *Terminal, top_param: u16, bottom_param: u16) void {
        const top = if (top_param == 0) 0 else top_param - 1;
        const bottom = if (bottom_param > self.rows) self.rows else bottom_param;
        if (top < bottom) {
            self.scroll_top = top;
            self.scroll_bottom = bottom;
            self.cursor_row = if (self.origin_mode) top else 0;
            self.cursor_col = 0;
            self.wrap_pending = false;
        }
    }

    /// Sets the host theme defaults. With mode 2031 on and `report` set, a
    /// background that crosses between dark and light is reported to the
    /// application.
    pub fn setThemeColors(self: *Terminal, foreground: u32, background: u32, report: bool) void {
        const was_dark = isDarkColor(self.theme_bg);
        self.theme_fg = foreground & 0xffffff;
        self.theme_bg = background & 0xffffff;
        if (report and self.report_color_scheme and isDarkColor(self.theme_bg) != was_dark) {
            self.reportColorScheme();
        }
    }

    /// CSI ? 997 ; 1 n for a dark theme, CSI ? 997 ; 2 n for a light one.
    fn reportColorScheme(self: *Terminal) void {
        self.enqueueResponse(if (isDarkColor(self.theme_bg)) "\x1b[?997;1n" else "\x1b[?997;2n");
    }

    fn reportThemeColor(self: *Terminal, number: u8, rgb: u32) void {
        var buf: [RESPONSE_MAX_BYTES]u8 = undefined;
        const channel = struct {
            fn get(value: u32, shift: u5) u16 {
                return @as(u16, @intCast((value >> shift) & 0xff)) * 257;
            }
        };
        const out = std.fmt.bufPrint(&buf, "\x1b]{d};rgb:{x:0>4}/{x:0>4}/{x:0>4}{s}", .{
            number,
            channel.get(rgb, 16),
            channel.get(rgb, 8),
            channel.get(rgb, 0),
            if (self.parser.osc_bel) "\x07" else "\x1b\\",
        }) catch return;
        self.enqueueResponse(out);
    }

    /// The color an OSC 10, 11 or 12 query answers: the application override
    /// while it is set, the host theme otherwise. The cursor follows the
    /// foreground until an application names it, since the host theme sends no
    /// cursor color.
    fn queryColor(self: *const Terminal, number: u8) u32 {
        return switch (number) {
            10 => self.override_fg orelse self.theme_fg,
            11 => self.override_bg orelse self.theme_bg,
            else => self.override_cursor orelse self.override_fg orelse self.theme_fg,
        };
    }

    /// Pins the default color an application asked for with OSC 10, 11 or 12.
    fn setColorOverride(self: *Terminal, number: u8, rgb: u32) void {
        switch (number) {
            10 => self.override_fg = rgb & 0xffffff,
            11 => self.override_bg = rgb & 0xffffff,
            12 => self.override_cursor = rgb & 0xffffff,
            else => {},
        }
    }

    /// Drops the override OSC 110, 111 or 112 resets.
    fn clearColorOverride(self: *Terminal, number: u8) void {
        switch (number) {
            10 => self.override_fg = null,
            11 => self.override_bg = null,
            12 => self.override_cursor = null,
            else => {},
        }
    }

    /// The application color override for OSC number 10, 11 or 12, or null
    /// while the host theme shows.
    pub fn colorOverride(self: *const Terminal, number: u8) ?u32 {
        return switch (number) {
            10 => self.override_fg,
            11 => self.override_bg,
            12 => self.override_cursor,
            else => null,
        };
    }

    // -- Tab stops --

    fn clearTabStop(self: *Terminal, mode: u16) void {
        switch (mode) {
            0 => {
                if (self.cursor_col < grid_mod.MAX_COLS)
                    self.tab_stops[self.cursor_col] = 0;
            },
            3 => {
                var i: u16 = 0;
                while (i < grid_mod.MAX_COLS) : (i += 1) {
                    self.tab_stops[i] = 0;
                }
            },
            else => {},
        }
    }

    // -- SGR (Select Graphic Rendition) --

    fn handleSgr(self: *Terminal) void {
        if (self.parser.param_count == 0) {
            self.resetStyle();
            return;
        }

        var i: u8 = 0;
        while (i < self.parser.param_count) {
            const p = self.parser.params[i];
            switch (p) {
                0 => self.resetStyle(),
                1 => self.current_flags |= cell_mod.FLAG_BOLD,
                2 => self.current_flags |= cell_mod.FLAG_DIM,
                3 => self.current_flags |= cell_mod.FLAG_ITALIC,
                4 => {
                    if (i + 1 < self.parser.param_count and self.parser.subparam[i + 1]) {
                        const sub = self.parser.params[i + 1];
                        if (sub == 0) {
                            self.current_flags &= ~cell_mod.FLAG_UNDERLINE;
                        } else {
                            self.current_flags |= cell_mod.FLAG_UNDERLINE;
                        }
                        i += 1;
                    } else {
                        self.current_flags |= cell_mod.FLAG_UNDERLINE;
                    }
                },
                5 => self.current_flags |= cell_mod.FLAG_BLINK,
                7 => self.current_flags |= cell_mod.FLAG_REVERSE,
                8 => self.current_flags |= cell_mod.FLAG_INVISIBLE,
                9 => self.current_flags |= cell_mod.FLAG_STRIKETHROUGH,
                22 => self.current_flags &= ~(cell_mod.FLAG_BOLD | cell_mod.FLAG_DIM),
                23 => self.current_flags &= ~cell_mod.FLAG_ITALIC,
                24 => self.current_flags &= ~cell_mod.FLAG_UNDERLINE,
                25 => self.current_flags &= ~cell_mod.FLAG_BLINK,
                27 => self.current_flags &= ~cell_mod.FLAG_REVERSE,
                28 => self.current_flags &= ~cell_mod.FLAG_INVISIBLE,
                29 => self.current_flags &= ~cell_mod.FLAG_STRIKETHROUGH,
                30...37 => self.current_fg = @intCast(p - 30),
                38 => {
                    i += self.parseExtendedColor(i, &self.current_fg);
                },
                39 => self.current_fg = cell_mod.DEFAULT_COLOR,
                40...47 => self.current_bg = @intCast(p - 40),
                48 => {
                    i += self.parseExtendedColor(i, &self.current_bg);
                },
                49 => self.current_bg = cell_mod.DEFAULT_COLOR,
                90...97 => self.current_fg = @intCast(p - 90 + 8),
                100...107 => self.current_bg = @intCast(p - 100 + 8),
                else => {
                    // Skip colon sub-parameters we don't handle
                    while (i + 1 < self.parser.param_count and self.parser.subparam[i + 1]) {
                        i += 1;
                    }
                },
            }
            i += 1;
        }
    }

    /// Parses 38;5;n (256-color) and 38;2;r;g;b (24-bit color)
    fn parseExtendedColor(self: *Terminal, start: u8, color: *u16) u8 {
        if (start + 1 >= self.parser.param_count) return 0;
        const kind = self.parser.params[start + 1];
        if (kind == 5 and start + 2 < self.parser.param_count) {
            color.* = self.parser.params[start + 2];
            return 2;
        }
        if (kind == 2 and start + 4 < self.parser.param_count) {
            const r = self.parser.params[start + 2];
            const g = self.parser.params[start + 3];
            const b_val = self.parser.params[start + 4];
            if (r > 255 or g > 255 or b_val > 255) return 4;
            const rgb = (@as(u32, r) << 16) | (@as(u32, g) << 8) | b_val;
            color.* = self.colors.intern(rgb) orelse
                rgbTo256(@intCast(r), @intCast(g), @intCast(b_val));
            return 4;
        }
        return 0;
    }

    fn resetStyle(self: *Terminal) void {
        self.current_fg = cell_mod.DEFAULT_COLOR;
        self.current_bg = cell_mod.DEFAULT_COLOR;
        self.current_flags = 0;
    }

    // -- OSC --

    fn handleOsc(self: *Terminal) void {
        if (self.parser.osc_len < 2) return;
        const data = self.parser.osc_data[0..self.parser.osc_len];

        // OSC 10, 11 and 12 report or set the default foreground, background
        // and cursor colors. Each `?` queries the next color, as in
        // `OSC 10 ; ? ; ?`, and a color sets an override for it.
        if (data.len >= 3 and data[0] == '1' and
            (data[1] == '0' or data[1] == '1' or data[1] == '2') and data[2] == ';')
        {
            var number: u8 = if (data[1] == '0') 10 else if (data[1] == '1') 11 else 12;
            var it = std.mem.splitScalar(u8, data[3..], ';');
            while (it.next()) |param| : (number += 1) {
                if (number > 12) break;
                if (std.mem.eql(u8, param, "?")) {
                    self.reportThemeColor(number, self.queryColor(number));
                } else if (parseOscColor(param)) |rgb| {
                    self.setColorOverride(number, rgb);
                }
            }
            return;
        }

        // OSC 110, 111 and 112 drop the override, so the theme shows again.
        // An application may spell the reset `OSC 111 ; ST`, so an empty
        // parameter resets like the bare form, and `OSC 111 ; ? ST` reports the
        // color showing at that point, as the OSC 10, 11 and 12 query does.
        if (data.len >= 3 and data[0] == '1' and data[1] == '1' and
            (data[2] == '0' or data[2] == '1' or data[2] == '2') and
            (data.len == 3 or data[3] == ';'))
        {
            const number: u8 = if (data[2] == '0') 10 else if (data[2] == '1') 11 else 12;
            var it = std.mem.splitScalar(u8, if (data.len == 3) "" else data[4..], ';');
            while (it.next()) |param| {
                if (std.mem.eql(u8, param, "?")) {
                    self.reportThemeColor(number, self.queryColor(number));
                } else if (param.len == 0) {
                    self.clearColorOverride(number);
                }
            }
            return;
        }

        if ((data[0] == '0' or data[0] == '2') and data[1] == ';') {
            const title = data[2..];
            const len = if (title.len > self.title_buf.len) self.title_buf.len else title.len;
            var j: u16 = 0;
            while (j < len) : (j += 1) {
                self.title_buf[j] = title[j];
            }
            self.title_len = @intCast(len);
            self.title_changed = true;
            return;
        }

        if (data[0] == '8' and data[1] == ';') {
            if (self.parser.osc_truncated) {
                self.current_link = 0;
                return;
            }
            const params_end = std.mem.indexOfScalarPos(u8, data, 2, ';') orelse {
                self.current_link = 0;
                return;
            };
            const params = data[2..params_end];
            const uri = data[params_end + 1 ..];
            if (uri.len == 0) {
                self.current_link = 0;
                return;
            }

            var explicit_id: ?[]const u8 = null;
            var params_it = std.mem.splitScalar(u8, params, ':');
            while (params_it.next()) |param| {
                if (std.mem.startsWith(u8, param, "id=") and param.len > 3) {
                    explicit_id = param[3..];
                    break;
                }
            }
            self.current_link = self.hyperlinks.open(uri, explicit_id);
        }
    }

    // -- Tab stops --

    fn initTabStops() [grid_mod.MAX_COLS]u8 {
        var stops = [_]u8{0} ** grid_mod.MAX_COLS;
        var i: u16 = 8;
        while (i < grid_mod.MAX_COLS) : (i += 8) {
            stops[i] = 1;
        }
        return stops;
    }
};

fn appendU16(buf: []u8, start: u8, val: u16) u8 {
    var v = val;
    var tmp: [5]u8 = undefined;
    var count: u8 = 0;
    if (v == 0) {
        buf[start] = '0';
        return start + 1;
    }
    while (v > 0) : (count += 1) {
        tmp[count] = @intCast(v % 10 + '0');
        v /= 10;
    }
    var pos = start;
    var i = count;
    while (i > 0) {
        i -= 1;
        buf[pos] = tmp[i];
        pos += 1;
    }
    return pos;
}

fn rowIsBlank(cells: []const Cell) bool {
    for (cells) |cell| {
        if (!std.meta.eql(cell, Cell{})) return false;
    }
    return true;
}

/// True when two cells hold the same code point, colors, flags, width, and link.
fn sameRepeatCell(a: Cell, b: Cell) bool {
    return std.mem.eql(u8, std.mem.asBytes(&a), std.mem.asBytes(&b));
}

fn trimmedLen(cells: []const Cell) u16 {
    var len = cells.len;
    while (len > 0 and std.meta.eql(cells[len - 1], Cell{})) len -= 1;
    return @intCast(len);
}

/// Output rows of a reflow, each `cols` cells wide.
const WRAPPED = grid_mod.WRAPPED;
const WRAPPED_PADDED = grid_mod.WRAPPED_PADDED;

const Rewrap = struct {
    cols: u16,
    cells: std.ArrayList(Cell) = .empty,
    wrapped: std.ArrayList(u8) = .empty,

    fn deinit(self: *Rewrap, alloc: std.mem.Allocator) void {
        self.cells.deinit(alloc);
        self.wrapped.deinit(alloc);
    }

    /// Starts a row; a nonzero `marker` records how the previous row wraps into it.
    fn newRow(self: *Rewrap, alloc: std.mem.Allocator, marker: u8) !void {
        if (marker != 0) self.wrapped.items[self.wrapped.items.len - 1] = marker;
        try self.cells.appendNTimes(alloc, Cell{}, self.cols);
        try self.wrapped.append(alloc, 0);
    }

    fn rowCount(self: *const Rewrap) u32 {
        return @intCast(self.wrapped.items.len);
    }

    fn lastRow(self: *const Rewrap) u32 {
        return self.rowCount() - 1;
    }

    fn row(self: *const Rewrap, index: u32) []Cell {
        const start = @as(usize, index) * self.cols;
        return self.cells.items[start .. start + self.cols];
    }
};

fn rgbTo256(r: u8, g: u8, b: u8) u16 {
    // Check grayscale ramp first
    if (r == g and g == b) {
        if (r < 8) return 16;
        if (r > 248) return 231;
        const idx = @min(23, (@as(u32, r) - 8) / 10);
        return @as(u16, @intCast(idx)) + 232;
    }
    // Map to 6x6x6 color cube (indices 16-231)
    const ri: u16 = @intCast((@as(u32, r) * 5 + 127) / 255);
    const gi: u16 = @intCast((@as(u32, g) * 5 + 127) / 255);
    const bi: u16 = @intCast((@as(u32, b) * 5 + 127) / 255);
    return 16 + ri * 36 + gi * 6 + bi;
}

test {
    _ = grapheme_mod;
    _ = color_mod;
}

test "truecolor SGR keeps exact RGB values" {
    var t = Terminal.init(80, 24);
    t.write("\x1b[38;2;255;100;0mA\x1b[0m \x1b[48;2;10;20;30mB\x1b[0m");
    try std.testing.expectEqual(@as(u32, 0xff6400), t.colors.get(t.grid.getCell(0, 0).fg).?);
    try std.testing.expectEqual(@as(u32, 0x0a141e), t.colors.get(t.grid.getCell(0, 2).bg).?);
    try std.testing.expectEqual(cell_mod.DEFAULT_COLOR, t.grid.getCell(0, 2).fg);
}

test "basic print" {
    var t = Terminal.init(80, 24);
    t.write("Hello");
    const h = t.grid.getCell(0, 0);
    const e = t.grid.getCell(0, 1);
    try @import("std").testing.expectEqual(@as(u32, 'H'), h.char);
    try @import("std").testing.expectEqual(@as(u32, 'e'), e.char);
    try @import("std").testing.expectEqual(@as(u16, 5), t.cursor_col);
}

test "OSC 8 stamps exact cells and closes on BEL or ST" {
    const testing = std.testing;
    var t = Terminal.init(20, 2);
    t.write("\x1b]8;id=docs;https://example.com\x07LINK\x1b]8;;\x1b\\ plain");

    const link = t.grid.getCell(0, 0).link;
    try testing.expect(link != 0);
    try testing.expectEqual(link, t.grid.getCell(0, 3).link);
    try testing.expectEqual(@as(u16, 0), t.grid.getCell(0, 4).link);
    const entry = t.hyperlinks.get(link).?;
    try testing.expectEqualStrings("https://example.com", entry.uri[0..entry.uri_len]);
    try testing.expectEqualStrings("docs", entry.id[0..entry.id_len]);
}

test "OSC 8 overwrite erase and truncation fail closed" {
    const testing = std.testing;
    var t = Terminal.init(20, 2);
    t.write("\x1b]8;;https://example.com\x1b\\LINK\x1b]8;;\x1b\\");
    try testing.expect(t.grid.getCell(0, 0).link != 0);
    t.write("\rX\x1b[K");
    try testing.expectEqual(@as(u16, 0), t.grid.getCell(0, 0).link);
    try testing.expectEqual(@as(u16, 0), t.grid.getCell(0, 1).link);

    t.write("\r\n\x1b]8;;https://old.example\x1b\\");
    try testing.expect(t.current_link != 0);
    t.write("\x1b]8;;");
    var i: usize = 0;
    while (i < parser_mod.MAX_OSC + 1) : (i += 1) t.write("x");
    t.write("\x07Y");
    try testing.expectEqual(@as(u16, 0), t.grid.getCell(1, 0).link);

    t.write("\x1b]8;;https://old.example\x1b\\");
    try testing.expect(t.current_link != 0);
    t.write("\x1b]8;malformed\x07Z");
    try testing.expectEqual(@as(u16, 0), t.grid.getCell(1, 1).link);

    t.write("\x1b[H\x1b]8;;https://active.example\x1b\\LINK");
    t.write("\r\x1b[K");
    try testing.expectEqual(@as(u16, 0), t.grid.getCell(0, 0).link);
    t.write("Q");
    try testing.expect(t.grid.getCell(0, 0).link != 0);
}

test "OSC 8 implicit opens keep distinct identity" {
    const testing = std.testing;
    var t = Terminal.init(20, 2);
    t.write("\x1b]8;;https://example.com\x1b\\A\x1b]8;;\x1b\\");
    t.write("\x1b]8;;https://example.com\x1b\\B\x1b]8;;\x1b\\");
    try testing.expect(t.grid.getCell(0, 0).link != t.grid.getCell(0, 1).link);
}

test "OSC 8 covers wide cells and keeps active link state screen-local" {
    const testing = std.testing;
    var alt = Grid.init(20, 2);
    var t = Terminal.init(20, 2);
    t.alt_grid = &alt;

    t.write("\x1b]8;;https://example.com/wide\x1b\\界");
    const primary_link = t.grid.getCell(0, 0).link;
    try testing.expect(primary_link != 0);
    try testing.expectEqual(primary_link, t.grid.getCell(0, 1).link);

    t.write("\x1b[?1049h\x1b[H");
    try testing.expectEqual(@as(u16, 0), t.grid.getCell(0, 0).link);
    t.write("A");
    try testing.expectEqual(@as(u16, 0), t.grid.getCell(0, 0).link);
    t.write("\x1b]8;;https://example.com/alt\x1b\\B");
    const alt_link = t.grid.getCell(0, 1).link;
    try testing.expect(alt_link != 0);

    t.write("\x1b[?1049l");
    try testing.expectEqual(primary_link, t.grid.getCell(0, 0).link);
    try testing.expectEqual(@as(u32, '界'), t.grid.getCell(0, 0).char);
    t.write("C");
    try testing.expectEqual(primary_link, t.grid.getCell(0, 2).link);
}

test "OSC 8 identities remain stable across RIS" {
    const testing = std.testing;
    var t = Terminal.init(20, 2);
    t.write("\x1b]8;;https://a.example\x1b\\A\x1b]8;;\x1b\\");
    const first_link = t.grid.getCell(0, 0).link;
    try testing.expect(first_link != 0);

    t.write("\x1bc");
    t.write("\x1b]8;;https://b.example\x1b\\B\x1b]8;;\x1b\\");
    const second_link = t.grid.getCell(0, 0).link;
    try testing.expect(second_link != 0);
    try testing.expect(first_link != second_link);
    try testing.expectEqualStrings(
        "https://a.example",
        t.hyperlinks.get(first_link).?.uri[0..t.hyperlinks.get(first_link).?.uri_len],
    );
    try testing.expectEqualStrings(
        "https://b.example",
        t.hyperlinks.get(second_link).?.uri[0..t.hyperlinks.get(second_link).?.uri_len],
    );
}

test "DEC special graphics translates fragmented output with style and links intact" {
    var t = Terminal.init(32, 2);
    const input = "\x1b[1;31;44m\x1b]8;;https://example.com\x07\x1b(0_`abcdefghijklmnopqrstuvwxyz{|}~";
    for (input) |byte| t.write(&.{byte});
    try expectRowCells(&t, 0, "_◆▒␉␌␍␊°±␤␋┘┐┌└┼⎺⎻─⎼⎽├┤┴┬│≤≥π≠£·");
    const link = t.grid.getCell(0, 0).link;
    try std.testing.expect(link != 0);
    for (0..32) |col| {
        const cell = t.grid.getCell(0, @intCast(col));
        try std.testing.expectEqual(@as(u8, 1), cell.width);
        try std.testing.expectEqual(@as(u16, 1), cell.fg);
        try std.testing.expectEqual(@as(u16, 4), cell.bg);
        try std.testing.expectEqual(cell_mod.FLAG_BOLD, cell.flags);
        try std.testing.expectEqual(link, cell.link);
    }
    t.write("\x1b(B\r\nqxa");
    try std.testing.expectEqual(@as(u32, 'q'), t.grid.getCell(1, 0).char);
    try std.testing.expectEqual(@as(u32, 'x'), t.grid.getCell(1, 1).char);
    try std.testing.expectEqual(@as(u32, 'a'), t.grid.getCell(1, 2).char);
}

test "G0 and G1 designation and locking shifts leave the cursor and existing cells alone" {
    var t = Terminal.init(8, 2);
    t.write("q");
    t.grid.clearDirty();
    t.write("\x1b)0\x0e");
    try std.testing.expectEqual(@as(u16, 1), t.cursor_col);
    try std.testing.expectEqual(@as(u8, 0), t.grid.dirty[0]);
    try std.testing.expectEqual(@as(u32, 'q'), t.grid.getCell(0, 0).char);
    t.write("qx\x0fq\x1b(0q\x1b(Bq");
    try expectRowCells(&t, 0, "q─│q─q  ");
}

test "G2 and G3 support single and locking shifts and the British set" {
    var t = Terminal.init(12, 2);
    t.write("\x1b*0\x1b+Aq\x1bNqq\x1bO##\x1bnq\x1bo#\x0f#");
    try expectRowCells(&t, 0, "q─q£#─£#    ");
    t.write("\r\n\x1bN\rqq");
    try expectRowCells(&t, 1, "─q          ");
    t.write("\r\x1bN qq");
    try expectRowCells(&t, 1, " qq         ");
}

test "character set translation preserves UTF-8 and wide-cell pairing" {
    var t = Terminal.init(8, 2);
    const input = "\x1b(0é界🙂q";
    for (input) |byte| t.write(&.{byte});
    try expectRowCells(&t, 0, "é界\x00🙂\x00─  ");
    try std.testing.expectEqual(@as(u16, 6), t.cursor_col);
    t.write("\x1b(B\r\n\x1b*0\x1bN界q");
    try expectRowCells(&t, 1, "界\x00q     ");
}

test "cursor saves restore all character set designations and pending single shifts" {
    var t = Terminal.init(8, 2);
    t.write("\x1b)0\x0e\x1b7\x1b)B\x0f\x1b8q");
    try expectRowCells(&t, 0, "─       ");
    t.write("\x0f\x1b*0\x1bN\x1b[sq\x1b*B\x1b[uqq");
    try expectRowCells(&t, 0, "──q     ");
}

test "alternate screen cursor restoration preserves primary character sets" {
    var alt = Grid.init(8, 2);
    var t = Terminal.init(8, 2);
    t.alt_grid = &alt;
    t.write("\x1b(0\x1b7\x1b[?1049hq");
    try expectRowCells(&t, 0, "─       ");
    t.write("\x1b(B\x1b[H\x1b7q\x1b[?1049lq");
    try expectRowCells(&t, 0, "─       ");
    // Saving an alternate-screen charset must not overwrite primary DECSC.
    t.write("\x1b(B\x1b8q");
    try expectRowCells(&t, 0, "─       ");
    t.write("\x1b[?47h\x1b(B\x1b[?47lq");
    try expectRowCells(&t, 0, "─q      ");
}

test "hard and soft resets clear character set designations and saved shifts" {
    for ([_][]const u8{ "\x1bc", "\x1b[!p" }) |reset_sequence| {
        var t = Terminal.init(8, 2);
        t.write("\x1b(0\x1b)0\x1b*0\x1b+0\x0e\x1bN\x1b7");
        t.write(reset_sequence);
        t.write("q\x0eq\x1bnq\x1boq\x1bNq\x1bOq");
        try expectRowCells(&t, 0, "qqqqqq  ");
        t.write("\x1b8q");
        try std.testing.expectEqual(@as(u32, 'q'), t.grid.getCell(0, 0).char);
    }
}

test "unsupported and cancelled designations do not execute bare ESC commands" {
    var t = Terminal.init(8, 2);
    t.write("AB\x1b7CD\x1b(0\x1b(c\x1b(D\x1b(8\x1b(7\x1b( M\x1b((Bq");
    try expectRowCells(&t, 0, "ABCD─   ");
    try std.testing.expectEqual(@as(u16, 0), t.cursor_row);
    try std.testing.expectEqual(@as(u16, 5), t.cursor_col);
    t.write("\x1b(\x18q\x1b(\x1b(Bq");
    try expectRowCells(&t, 0, "ABCD──q ");
    t.write("\x1b8q");
    try expectRowCells(&t, 0, "ABqD──q ");
}

test "wide characters advance by two cells" {
    const testing = @import("std").testing;
    var t = Terminal.init(80, 24);
    t.write("\xF0\x9F\x93\x81");
    try testing.expectEqual(@as(u16, 2), t.cursor_col);
    try testing.expectEqual(cell_mod.WIDTH_WIDE, t.grid.getCell(0, 0).width);
    try testing.expectEqual(cell_mod.WIDTH_CONTINUATION, t.grid.getCell(0, 1).width);

    t.write("abcd");
    t.write("\x1b[1;4Hx");
    try testing.expectEqual(@as(u32, 0x1F4C1), t.grid.getCell(0, 0).char);
    try testing.expectEqual(@as(u32, 'a'), t.grid.getCell(0, 2).char);
    try testing.expectEqual(@as(u32, 'x'), t.grid.getCell(0, 3).char);
    try testing.expectEqual(@as(u32, 'c'), t.grid.getCell(0, 4).char);
    try testing.expectEqual(@as(u32, 'd'), t.grid.getCell(0, 5).char);
}

test "CJK and fullwidth characters advance by two cells" {
    const testing = @import("std").testing;
    var t = Terminal.init(80, 24);
    t.write("\xE4\xB8\xAD");
    try testing.expectEqual(@as(u16, 2), t.cursor_col);
    try testing.expectEqual(cell_mod.WIDTH_WIDE, t.grid.getCell(0, 0).width);
    try testing.expectEqual(cell_mod.WIDTH_CONTINUATION, t.grid.getCell(0, 1).width);

    t.write("\xEF\xBC\xA1");
    try testing.expectEqual(@as(u16, 4), t.cursor_col);
    try testing.expectEqual(cell_mod.WIDTH_WIDE, t.grid.getCell(0, 2).width);
    try testing.expectEqual(cell_mod.WIDTH_CONTINUATION, t.grid.getCell(0, 3).width);
}

test "printing over wide character clears both cells" {
    const testing = @import("std").testing;
    var t = Terminal.init(80, 24);
    t.write("\xF0\x9F\x93\x81ab");
    t.write("\x1b[1;2Hx");
    try testing.expectEqual(@as(u32, ' '), t.grid.getCell(0, 0).char);
    try testing.expectEqual(cell_mod.WIDTH_NARROW, t.grid.getCell(0, 0).width);
    try testing.expectEqual(@as(u32, 'x'), t.grid.getCell(0, 1).char);
    try testing.expectEqual(cell_mod.WIDTH_NARROW, t.grid.getCell(0, 1).width);
    try testing.expectEqual(@as(u32, 'a'), t.grid.getCell(0, 2).char);
}

fn expectRowCells(t: *const Terminal, row: u16, expected: []const u8) !void {
    var chars = (try std.unicode.Utf8View.init(expected)).iterator();
    var col: u16 = 0;
    while (chars.nextCodepoint()) |char| : (col += 1) {
        const cell = t.grid.getCell(row, col);
        try std.testing.expectEqual(@as(u32, char), cell.char);
        try std.testing.expectEqual(if (char == 0) cell_mod.WIDTH_CONTINUATION else unicode_width.displayWidth(char), cell.width);
    }
    try std.testing.expectEqual(t.cols, col);
}

test "character edits shift exact columns across wide pairs" {
    const cases = [_]struct { input: []const u8, col: u16, edit: []const u8, expected: []const u8 }{
        .{ .input = "A界BC", .col = 1, .edit = "\x1b[P", .expected = "A BC    " },
        .{ .input = "A界BC", .col = 2, .edit = "\x1b[P", .expected = "A BC    " },
        .{ .input = "A界BC", .col = 1, .edit = "\x1b[2P", .expected = "ABC     " },
        .{ .input = "A界語BC", .col = 2, .edit = "\x1b[2P", .expected = "A  BC   " },
        .{ .input = "A界語BC", .col = 2, .edit = "\x1b[P", .expected = "A 語\x00BC  " },
        .{ .input = "A界語BC", .col = 0, .edit = "\x1b[P", .expected = "界\x00語\x00BC  " },
        .{ .input = "A界BC", .col = 2, .edit = "\x1b[0P", .expected = "A BC    " },
        .{ .input = "ABCDEF界", .col = 7, .edit = "\x1b[P", .expected = "ABCDEF  " },
        .{ .input = "A界BC", .col = 2, .edit = "\x1b[65535P", .expected = "A       " },
        .{ .input = "A界BC", .col = 1, .edit = "\x1b[@", .expected = "A 界\x00BC  " },
        .{ .input = "A界BC", .col = 2, .edit = "\x1b[@", .expected = "A   BC  " },
        .{ .input = "A界語BC", .col = 2, .edit = "\x1b[@", .expected = "A   語\x00BC" },
        .{ .input = "A界BC", .col = 2, .edit = "\x1b[0@", .expected = "A   BC  " },
        .{ .input = "ABCDE界F", .col = 1, .edit = "\x1b[@", .expected = "A BCDE界\x00" },
        .{ .input = "ABCDE界F", .col = 1, .edit = "\x1b[2@", .expected = "A  BCDE " },
        .{ .input = "ABCDEF界", .col = 7, .edit = "\x1b[@", .expected = "ABCDEF  " },
        .{ .input = "A界BC", .col = 2, .edit = "\x1b[65535@", .expected = "A       " },
        .{ .input = "A界BC", .col = 0, .edit = "\x1b[65535@", .expected = "        " },
        .{ .input = "A界BC", .col = 2, .edit = "\x1b[65535X", .expected = "A       " },
    };
    for (cases) |case| {
        var t = Terminal.init(8, 2);
        t.write(case.input);
        t.cursorPosition(1, case.col + 1);
        t.grid.clearDirty();
        t.write(case.edit);
        try expectRowCells(&t, 0, case.expected);
        try expectRowCells(&t, 1, "        ");
        try std.testing.expectEqual(case.col, t.cursor_col);
        try std.testing.expectEqual(@as(u16, 0), t.cursor_row);
        try std.testing.expectEqual(@as(u8, 1), t.grid.dirty[0]);
        try std.testing.expectEqual(@as(u8, 0), t.grid.dirty[1]);
    }
}

test "wide edit repairs use erase background and preserve shifted attributes and links" {
    for ([_][]const u8{ "\x1b[P", "\x1b[@" }) |edit| {
        var t = Terminal.init(8, 2);
        t.write("\x1b[1;31;44m\x1b]8;;https://example.com\x07A界語B");
        const lead = t.grid.getCell(0, 3);
        const continuation = t.grid.getCell(0, 4);
        const following = t.grid.getCell(0, 5);
        t.write("\x1b[42m\x1b[1;3H");
        t.write(edit);
        const insert = edit[2] == '@';
        const shifted: u16 = if (insert) 4 else 2;
        try std.testing.expectEqualDeep(lead, t.grid.getCell(0, shifted));
        try std.testing.expectEqualDeep(continuation, t.grid.getCell(0, shifted + 1));
        try std.testing.expectEqualDeep(following, t.grid.getCell(0, shifted + 2));
        try std.testing.expectEqualDeep(Cell{ .bg = 2 }, t.grid.getCell(0, 1));
        if (insert) {
            try std.testing.expectEqualDeep(Cell{ .bg = 2 }, t.grid.getCell(0, 2));
            try std.testing.expectEqualDeep(Cell{ .bg = 2 }, t.grid.getCell(0, 3));
        } else {
            try std.testing.expectEqualDeep(Cell{ .bg = 2 }, t.grid.getCell(0, 7));
        }
    }
}

test "insert blanks shifts wide cells without splitting them" {
    const testing = @import("std").testing;
    var t = Terminal.init(80, 24);
    t.write("ab\xF0\x9F\x93\x81");
    t.write("\x1b[1;3H\x1b[@");
    try testing.expectEqual(@as(u32, 'a'), t.grid.getCell(0, 0).char);
    try testing.expectEqual(@as(u32, 'b'), t.grid.getCell(0, 1).char);
    try testing.expectEqual(@as(u32, ' '), t.grid.getCell(0, 2).char);
    try testing.expectEqual(@as(u32, 0x1F4C1), t.grid.getCell(0, 3).char);
    try testing.expectEqual(cell_mod.WIDTH_WIDE, t.grid.getCell(0, 3).width);
    try testing.expectEqual(cell_mod.WIDTH_CONTINUATION, t.grid.getCell(0, 4).width);
}

test "wide character wraps before final column" {
    const testing = @import("std").testing;
    var t = Terminal.init(5, 2);
    t.write("1234");
    t.write("\xF0\x9F\x93\x81");
    try testing.expectEqual(@as(u32, ' '), t.grid.getCell(0, 4).char);
    try testing.expectEqual(@as(u32, 0x1F4C1), t.grid.getCell(1, 0).char);
    try testing.expectEqual(cell_mod.WIDTH_CONTINUATION, t.grid.getCell(1, 1).width);
    try testing.expectEqual(@as(u16, 1), t.cursor_row);
    try testing.expectEqual(@as(u16, 2), t.cursor_col);
}

test "wide characters that cannot fit with wrapping disabled leave the grid untouched" {
    for ([_][]const u8{ "abcd", "abcde", "abc界" }) |input| {
        var t = Terminal.init(5, 2);
        t.write(input);
        const before: [5]Cell = t.grid.getRow(0)[0..5].*;
        t.grid.clearDirty();
        t.write("\x1b[?7l界");
        try std.testing.expectEqualDeep(before, t.grid.getRow(0)[0..5].*);
        try std.testing.expectEqual(@as(u8, 0), t.grid.dirty[0]);
        try std.testing.expectEqual(@as(u8, 0), t.grid.dirty[1]);
        try std.testing.expectEqual(@as(u16, 0), t.cursor_row);
        try std.testing.expectEqual(@as(u16, 4), t.cursor_col);
    }
}

test "disabling wrapping suspends a pending wrap" {
    var t = Terminal.init(5, 2);
    t.write("abcde\x1b[?7l界X");
    try expectRowCells(&t, 0, "abcdX");
    try std.testing.expectEqual(@as(u16, 0), t.cursor_row);
    t.write("\x1b[?7hY");
    try expectRowCells(&t, 1, "Y    ");
    try std.testing.expectEqual(@as(u16, 1), t.cursor_row);
    try std.testing.expectEqual(@as(u16, 1), t.cursor_col);
}

test "single-column grids consume wide characters as spaces" {
    for ([_]bool{ true, false }) |wrap| {
        var t = Terminal.init(1, 2);
        if (!wrap) t.write("\x1b[?7l");
        t.write("a\r界");
        try expectRowCells(&t, 0, " ");
        try std.testing.expectEqual(wrap, t.wrap_pending);
        t.write("B");
        try expectRowCells(&t, if (wrap) 1 else 0, "B");
        try std.testing.expectEqual(@as(u16, if (wrap) 1 else 0), t.cursor_row);
        try std.testing.expectEqual(@as(u16, 0), t.cursor_col);
    }
}

test "linefeed and carriage return" {
    var t = Terminal.init(80, 24);
    t.write("AB\r\nCD");
    try @import("std").testing.expectEqual(@as(u32, 'A'), t.grid.getCell(0, 0).char);
    try @import("std").testing.expectEqual(@as(u32, 'C'), t.grid.getCell(1, 0).char);
    try @import("std").testing.expectEqual(@as(u16, 1), t.cursor_row);
    try @import("std").testing.expectEqual(@as(u16, 2), t.cursor_col);
}

test "cursor movement CSI" {
    var t = Terminal.init(80, 24);
    t.write("\x1b[5;10H");
    try @import("std").testing.expectEqual(@as(u16, 4), t.cursor_row);
    try @import("std").testing.expectEqual(@as(u16, 9), t.cursor_col);
}

test "REP repeats the preceding graphic character" {
    var t = Terminal.init(20, 2);
    t.write("a\x1b[3bq");
    try std.testing.expectEqual(@as(u32, 'a'), t.grid.getCell(0, 0).char);
    try std.testing.expectEqual(@as(u32, 'a'), t.grid.getCell(0, 1).char);
    try std.testing.expectEqual(@as(u32, 'a'), t.grid.getCell(0, 3).char);
    try std.testing.expectEqual(@as(u32, 'q'), t.grid.getCell(0, 4).char);
    try std.testing.expectEqual(@as(u16, 5), t.cursor_col);
}

test "REP defaults to one repeat and repeats wide characters by their width" {
    var t = Terminal.init(20, 2);
    t.write("x\x1b[bq");
    try std.testing.expectEqual(@as(u32, 'x'), t.grid.getCell(0, 1).char);
    try std.testing.expectEqual(@as(u32, 'q'), t.grid.getCell(0, 2).char);

    var w = Terminal.init(20, 2);
    w.write("\u{65E5}\x1b[2b");
    try std.testing.expectEqual(@as(u32, 0x65E5), w.grid.getCell(0, 4).char);
    try std.testing.expectEqual(@as(u8, cell_mod.WIDTH_CONTINUATION), w.grid.getCell(0, 5).width);
    try std.testing.expectEqual(@as(u16, 6), w.cursor_col);
}

test "insert mode shifts the rest of the row and reset stops it" {
    var t = Terminal.init(20, 2);
    t.write("abcd\x1b[2G\x1b[4hX");
    try std.testing.expectEqual(@as(u32, 'a'), t.grid.getCell(0, 0).char);
    try std.testing.expectEqual(@as(u32, 'X'), t.grid.getCell(0, 1).char);
    try std.testing.expectEqual(@as(u32, 'd'), t.grid.getCell(0, 4).char);

    t.write("\x1b[4l\x1b[3GZ");
    try std.testing.expectEqual(@as(u32, 'Z'), t.grid.getCell(0, 2).char);
    try std.testing.expectEqual(@as(u32, 'c'), t.grid.getCell(0, 3).char);
}

test "insert mode shifts a wide character by two columns" {
    var t = Terminal.init(6, 1);
    t.write("abcdef\r\x1b[4h\u{65E5}");
    try std.testing.expectEqual(@as(u32, 0x65E5), t.grid.getCell(0, 0).char);
    try std.testing.expectEqual(@as(u8, cell_mod.WIDTH_CONTINUATION), t.grid.getCell(0, 1).width);
    try std.testing.expectEqual(@as(u32, 'a'), t.grid.getCell(0, 2).char);
    try std.testing.expectEqual(@as(u32, 'd'), t.grid.getCell(0, 5).char);
}

test "origin mode offsets and clamps row addressing" {
    var t = Terminal.init(20, 6);
    t.write("\x1b[2;4r\x1b[?6h");
    try std.testing.expectEqual(@as(u16, 1), t.cursor_row);
    try std.testing.expectEqual(@as(u16, 0), t.cursor_col);

    t.write("\x1b[2;4H");
    try std.testing.expectEqual(@as(u16, 2), t.cursor_row);
    try std.testing.expectEqual(@as(u16, 3), t.cursor_col);

    t.write("\x1b[9;1f");
    try std.testing.expectEqual(@as(u16, 3), t.cursor_row);

    t.write("\x1b[2dV");
    try std.testing.expectEqual(@as(u16, 2), t.cursor_row);
    try std.testing.expectEqual(@as(u32, 'V'), t.grid.getCell(2, 0).char);

    t.write("\x1b[?6l");
    try std.testing.expectEqual(@as(u16, 0), t.cursor_row);
    try std.testing.expectEqual(@as(u16, 0), t.cursor_col);

    t.write("\x1b[5;1H");
    try std.testing.expectEqual(@as(u16, 4), t.cursor_row);
}

test "insert mode opens the column a grapheme takes when VS16 widens it" {
    var t = Terminal.init(10, 2);
    t.write("abc\x1b[2G\x1b[4h\u{2764}\u{FE0F}");
    try std.testing.expectEqual(@as(u32, 'a'), t.grid.getCell(0, 0).char);
    try std.testing.expectEqualStrings("\u{2764}\u{FE0F}", testClusterText(&t, 0, 1));
    try std.testing.expectEqual(@as(u8, cell_mod.WIDTH_WIDE), t.grid.getCell(0, 1).width);
    try std.testing.expectEqual(@as(u8, cell_mod.WIDTH_CONTINUATION), t.grid.getCell(0, 2).width);
    try std.testing.expectEqual(@as(u32, 'b'), t.grid.getCell(0, 3).char);
    try std.testing.expectEqual(@as(u32, 'c'), t.grid.getCell(0, 4).char);
}

test "insert mode closes the column a grapheme frees when VS15 narrows it" {
    var t = Terminal.init(10, 2);
    t.write("ABCD\x1b[1G\x1b[4h\u{26A1}\u{FE0E}");
    try std.testing.expectEqualStrings("\u{26A1}\u{FE0E}", testClusterText(&t, 0, 0));
    try std.testing.expectEqual(@as(u8, cell_mod.WIDTH_NARROW), t.grid.getCell(0, 0).width);
    try std.testing.expectEqual(@as(u32, 'A'), t.grid.getCell(0, 1).char);
    try std.testing.expectEqual(@as(u32, 'D'), t.grid.getCell(0, 4).char);
    try std.testing.expectEqual(@as(u16, 1), t.cursor_col);
}

test "REP prints nothing before any graphic and after another command" {
    var t = Terminal.init(20, 2);
    t.write("\x1b[3b");
    try std.testing.expectEqual(@as(u32, ' '), t.grid.getCell(0, 0).char);
    try std.testing.expectEqual(@as(u16, 0), t.cursor_col);

    t.write("a\x1b[3b\x1b[C\x1b[2b");
    try std.testing.expectEqual(@as(u32, 'a'), t.grid.getCell(0, 3).char);
    try std.testing.expectEqual(@as(u32, ' '), t.grid.getCell(0, 4).char);
    try std.testing.expectEqual(@as(u16, 5), t.cursor_col);

    t.write("\r\x1b[2Kb\x07\x1b[2b");
    try std.testing.expectEqual(@as(u32, ' '), t.grid.getCell(0, 1).char);
    try std.testing.expectEqual(@as(u16, 1), t.cursor_col);
}

test "consecutive REP keeps repeating the same graphic" {
    var t = Terminal.init(20, 2);
    t.write("a\x1b[3b\x1b[2b");
    try std.testing.expectEqual(@as(u32, 'a'), t.grid.getCell(0, 5).char);
    try std.testing.expectEqual(@as(u16, 6), t.cursor_col);
}

test "REP repeats the whole grapheme printed last" {
    var t = Terminal.init(20, 2);
    t.write("e\u{301}\x1b[2b");
    try std.testing.expectEqualStrings("e\u{301}", testClusterText(&t, 0, 0));
    try std.testing.expectEqualStrings("e\u{301}", testClusterText(&t, 0, 1));
    try std.testing.expectEqualStrings("e\u{301}", testClusterText(&t, 0, 2));
    try std.testing.expectEqual(@as(u16, 3), t.cursor_col);
}

test "REP repeats the graphic printed through a shifting character set" {
    var single = Terminal.init(8, 2);
    single.write("\x1b*0\x1bNq\x1b[2b");
    try expectRowCells(&single, 0, "───     ");

    var british = Terminal.init(8, 2);
    british.write("\x1b+A\x1bO#\x1b[2b");
    try expectRowCells(&british, 0, "£££     ");

    // A locking shift maps REP's replay the same way it mapped the input.
    var locking = Terminal.init(8, 2);
    locking.write("\x1b(0q\x1b[2b");
    try expectRowCells(&locking, 0, "───     ");
}

/// One REP case: the grid, the bytes printed before REP, and the repeats REP
/// asks for.
const RepeatCase = struct {
    cols: u16,
    rows: u16,
    setup: []const u8 = "",
    graphic: []const u8,
    count: u32 = 3,
    /// Written instead of `CSI count b` when the bytes matter: no parameter, an
    /// explicit zero, or a value past the parser's limit.
    request: ?[]const u8 = null,
    /// Allocate the alternate screen the setup switches to.
    alt: bool = false,
    /// Give the terminal history, so the rows the run scrolls out are compared.
    history: bool = false,
};

/// Prints `count` copies of the graphic `t` printed last one printMapped call at
/// a time, the way REP works without batching. This terminal is the oracle: it
/// reads nothing from the terminal under test.
fn replayRepeatCopyWise(t: *Terminal, count: u32) void {
    const graphic = t.last_print orelse return;
    var copy: u32 = 0;
    while (copy < count) : (copy += 1) {
        t.segmenter = .{};
        var offset: usize = 0;
        while (offset < graphic.len) {
            const seq_len = std.unicode.utf8ByteSequenceLength(graphic.bytes[offset]) catch break;
            if (offset + seq_len > graphic.len) break;
            const cp = std.unicode.utf8Decode(graphic.bytes[offset .. offset + seq_len]) catch break;
            offset += seq_len;
            t.printMapped(cp);
        }
    }
}

/// Compares everything a host can read back from two terminals.
fn expectRepeatStateMatches(bulk: *Terminal, reference: *Terminal) !void {
    const testing = std.testing;
    try testing.expectEqual(reference.cursor_row, bulk.cursor_row);
    try testing.expectEqual(reference.cursor_col, bulk.cursor_col);
    try testing.expectEqual(reference.wrap_pending, bulk.wrap_pending);
    try testing.expectEqual(reference.cluster_row, bulk.cluster_row);
    try testing.expectEqual(reference.cluster_col, bulk.cluster_col);
    try testing.expectEqualDeep(reference.segmenter, bulk.segmenter);
    const want_graphic = reference.last_print orelse PrintedGraphic{ .len = 0 };
    const got_graphic = bulk.last_print orelse PrintedGraphic{ .len = 0 };
    try testing.expectEqualStrings(want_graphic.bytes[0..want_graphic.len], got_graphic.bytes[0..got_graphic.len]);
    var r: u16 = 0;
    while (r < reference.rows) : (r += 1) {
        try testing.expectEqual(reference.grid.wrapped[r], bulk.grid.wrapped[r]);
        var c: u16 = 0;
        while (c < reference.cols) : (c += 1) {
            const want = reference.grid.getCell(r, c);
            const got = bulk.grid.getCell(r, c);
            try testing.expect(sameRepeatCell(want, got));
            try testing.expectEqual(want.width, got.width);
        }
    }
}

/// Compares the screen, and the history when the terminals keep one, at one
/// point of a case.
fn expectRepeatStep(
    bulk: *Terminal,
    reference: *Terminal,
    bulk_history: *const Scrollback,
    reference_history: *const Scrollback,
    history: bool,
) !void {
    const testing = std.testing;
    try expectRepeatStateMatches(bulk, reference);
    if (!history) return;
    try testing.expectEqual(reference_history.count, bulk_history.count);
    try testing.expectEqual(reference_history.discarded, bulk_history.discarded);
    var offset: u32 = 0;
    while (offset < reference_history.count) : (offset += 1) {
        const want = reference_history.getLine(offset).?;
        const got = bulk_history.getLine(offset).?;
        try testing.expectEqual(want.len, got.len);
        try testing.expectEqual(want.wrapped, got.wrapped);
        for (want.cells[0..want.len], got.cells[0..got.len]) |want_cell, got_cell| {
            try testing.expect(sameRepeatCell(want_cell, got_cell));
        }
    }
}

/// Prints `case` through REP on one terminal and one copy at a time on another,
/// then compares them, the code point printed after the run, and the cell
/// printed after that.
fn expectRepeatMatches(index: usize, case: RepeatCase) !void {
    const testing = std.testing;
    try testing.expect(case.count > 0);

    var bulk = Terminal.init(case.cols, case.rows);
    var bulk_alt = Grid.init(case.cols, case.rows);
    // A short ring wraps on every case, which keeps the accounting it compares
    // exact without allocating a history of default length per terminal.
    var bulk_history: Scrollback = .{ .limit = 24 };
    if (case.alt) bulk.alt_grid = &bulk_alt;
    if (case.history) bulk.scrollback = &bulk_history;
    bulk.write(case.setup);
    bulk.write(case.graphic);
    try testing.expectEqual(case.alt, bulk.using_alt_screen);

    var reference = Terminal.init(case.cols, case.rows);
    var reference_alt = Grid.init(case.cols, case.rows);
    var reference_history: Scrollback = .{ .limit = 24 };
    if (case.alt) reference.alt_grid = &reference_alt;
    if (case.history) reference.scrollback = &reference_history;
    reference.write(case.setup);
    reference.write(case.graphic);
    var bulk_pre_ids: [grid_mod.MAX_ROWS]u32 = undefined;
    var ref_pre_ids: [grid_mod.MAX_ROWS]u32 = undefined;
    @memcpy(bulk_pre_ids[0..case.rows], bulk.grid.row_ids[0..case.rows]);
    @memcpy(ref_pre_ids[0..case.rows], reference.grid.row_ids[0..case.rows]);

    replayRepeatCopyWise(&reference, case.count);

    if (case.request) |request| {
        bulk.write(request);
    } else {
        var request: [24]u8 = undefined;
        bulk.write(std.fmt.bufPrint(&request, "\x1b[{d}b", .{case.count}) catch unreachable);
    }

    for (0..case.rows) |r| {
        const bulk_src = std.mem.indexOfScalar(u32, bulk_pre_ids[0..case.rows], bulk.grid.row_ids[r]);
        const ref_src = std.mem.indexOfScalar(u32, ref_pre_ids[0..case.rows], reference.grid.row_ids[r]);
        try testing.expectEqual(ref_src, bulk_src);
    }

    var step: u8 = 0;
    while (step < 3) : (step += 1) {
        expectRepeatStep(&bulk, &reference, &bulk_history, &reference_history, case.history) catch |err| {
            std.debug.print("case {d}: {d}x{d} setup \"{s}\" graphic \"{s}\" count {d}, step {d}\n", .{
                index, case.cols, case.rows, case.setup, case.graphic, case.count, step,
            });
            return err;
        };
        switch (step) {
            0 => {
                bulk.write("\u{302}");
                reference.write("\u{302}");
            },
            1 => {
                bulk.write("b");
                reference.write("b");
            },
            else => {},
        }
    }
}

test "REP matches one print per copy across counts, widths, margins, and modes" {
    const cases = [_]RepeatCase{
        // Regions and margins: a cursor below the scroll region scrolls the
        // region without ever filling its own row.
        .{ .cols = 4, .rows = 4, .setup = "\x1b[1;2r\x1b[4;1H", .graphic = "x", .count = 20 },
        .{ .cols = 4, .rows = 4, .setup = "\x1b[1;2r\x1b[4;1H", .graphic = "x", .count = 65535, .history = true },
        .{ .cols = 4, .rows = 4, .setup = "\x1b[1;2r\x1b[4;1H", .graphic = "x", .count = 5 },
        .{ .cols = 12, .rows = 4, .setup = "\x1b[2;4r\x1b[2;7H", .graphic = "x", .count = 77 },
        .{ .cols = 12, .rows = 4, .setup = "\x1b[2;4r\x1b[1;1H", .graphic = "x", .count = 53 },
        .{ .cols = 20, .rows = 3, .setup = "\x1b[2;3r\x1b[3;1H", .graphic = "a", .count = 200 },

        // A widened edge glyph keeps a narrow copy on the last column.
        .{ .cols = 5, .rows = 3, .graphic = "\u{2764}\u{FE0F}", .count = 17 },
        .{ .cols = 5, .rows = 2, .graphic = "\u{2764}\u{FE0F}", .count = 14 },
        .{ .cols = 5, .rows = 2, .graphic = "\u{2764}\u{FE0F}\u{FE0E}", .count = 2 },
        .{ .cols = 9, .rows = 3, .graphic = "\u{2764}\u{FE0F}", .count = 40 },
        .{ .cols = 10, .rows = 3, .graphic = "\u{26A1}\u{FE0E}", .count = 40 },
        .{ .cols = 10, .rows = 3, .graphic = "\u{26A1}\u{FE0E}", .count = 65535 },

        // Without autowrap a copy that cannot fit is rejected, and the run
        // repeats what the last accepted copy printed.
        .{ .cols = 3, .rows = 2, .setup = "\x1b[?7l", .graphic = "\u{65E5}", .request = "\x1b[b", .count = 1 },
        .{ .cols = 3, .rows = 2, .setup = "\x1b[?7l", .graphic = "\u{65E5}", .count = 9 },
        .{ .cols = 10, .rows = 3, .setup = "\x1b[?7l", .graphic = "\u{65E5}", .count = 60 },
        .{ .cols = 20, .rows = 3, .setup = "\x1b[?7l", .graphic = "a", .count = 60 },

        // Insert mode shifts the rest of the row with every copy.
        .{ .cols = 4, .rows = 2, .setup = "\x1b[4h", .graphic = "xxxx", .count = 4 },
        .{ .cols = 20, .rows = 3, .setup = "\x1b[4h\x1b[1;5H", .graphic = "a", .count = 60 },
        .{ .cols = 12, .rows = 3, .setup = "\x1b[4h", .graphic = "e\u{301}", .count = 40 },

        // Plain graphics through every count REP can carry.
        .{ .cols = 20, .rows = 3, .graphic = "a", .count = 1 },
        .{ .cols = 20, .rows = 3, .graphic = "a", .count = 19 },
        .{ .cols = 20, .rows = 3, .graphic = "a", .count = 20 },
        .{ .cols = 20, .rows = 3, .graphic = "a", .count = 21 },
        .{ .cols = 20, .rows = 3, .graphic = "a", .count = 60 },
        .{ .cols = 20, .rows = 3, .graphic = "a", .count = 200 },
        .{ .cols = 20, .rows = 3, .graphic = "a", .count = 65535 },
        .{ .cols = 20, .rows = 3, .graphic = "a", .request = "\x1b[65536b", .count = 65535 },
        .{ .cols = 20, .rows = 3, .graphic = "a", .request = "\x1b[b", .count = 1 },
        .{ .cols = 20, .rows = 3, .graphic = "a", .request = "\x1b[0b", .count = 1 },
        .{ .cols = 20, .rows = 3, .setup = "\x1b[2;6H", .graphic = "a", .count = 41 },
        .{ .cols = 20, .rows = 3, .setup = "\x1b[3;18H", .graphic = "a", .count = 45 },
        .{ .cols = 20, .rows = 3, .setup = "\x1b[1;20H", .graphic = "a", .count = 61 },
        .{ .cols = 20, .rows = 3, .graphic = "a", .count = 65535, .history = true },
        .{ .cols = 1, .rows = 3, .graphic = "a", .count = 60 },
        .{ .cols = 1, .rows = 1, .graphic = "a", .count = 65535 },
        .{ .cols = 1, .rows = 2, .setup = "\x1b[?7l", .graphic = "a", .count = 9 },

        // A graphic that is not a single narrow code point.
        .{ .cols = 4, .rows = 2, .graphic = "\u{301}", .count = 5 },
        .{ .cols = 12, .rows = 3, .graphic = "e\u{301}", .count = 40 },
        .{ .cols = 12, .rows = 3, .setup = "\x1b[1;4H", .graphic = "e\u{301}", .count = 41 },
        .{ .cols = 13, .rows = 3, .graphic = "e\u{301}", .count = 65535 },
        .{ .cols = 9, .rows = 3, .graphic = "\u{65E5}", .count = 40 },
        .{ .cols = 10, .rows = 3, .setup = "\x1b[1;4H", .graphic = "\u{65E5}", .count = 41 },
        .{ .cols = 9, .rows = 3, .graphic = "\u{1F1EF}\u{1F1F5}", .count = 40 },
        .{ .cols = 10, .rows = 3, .graphic = "\u{1F469}\u{200D}\u{1F4BB}", .count = 40 },

        // Bytes that must not leave a graphic behind, and a link that must.
        .{ .cols = 20, .rows = 3, .graphic = "a\xff\xfe", .count = 7 },
        .{ .cols = 20, .rows = 3, .graphic = "a\x07", .count = 7 },
        .{ .cols = 20, .rows = 3, .graphic = "\x1b]8;;https://example.com\x1b\\a", .count = 60 },

        // Wide pairs the run cuts through at either end, and writing over wide padding.
        .{ .cols = 8, .rows = 2, .setup = "\x1b[1;5H\u{65E5}\x1b[1;1H", .graphic = "a", .count = 4 },
        .{ .cols = 8, .rows = 2, .setup = "\x1b[1;7H\u{65E5}\x1b[1;1H", .graphic = "a", .count = 9 },
        .{ .cols = 8, .rows = 2, .setup = "\x1b[1;8H\u{2764}\u{FE0F}\x1b[1;6H", .graphic = "a", .count = 5 },
        .{ .cols = 5, .rows = 3, .setup = "\u{65E5}\u{65E5}\u{65E5}\x1b[1;3H", .graphic = "x", .count = 2 },
        // Skipped scroll laps must advance live row identities identically.
        .{ .cols = 4, .rows = 2, .setup = "xxxxxxx", .graphic = "x", .count = 12 },

        // Origin mode moves the row address, not the copies.
        .{ .cols = 12, .rows = 5, .setup = "\x1b[2;4r\x1b[?6h\x1b[3;5H", .graphic = "a", .count = 40 },

        // The alternate screen, which keeps no history.
        .{ .cols = 12, .rows = 4, .setup = "\x1b[?1049h\x1b[2;4r\x1b[2;7H", .graphic = "x", .count = 77, .alt = true },
        .{ .cols = 12, .rows = 4, .setup = "\x1b[?1049h", .graphic = "a", .count = 200, .alt = true },
        .{ .cols = 40, .rows = 5, .setup = "\x1b[?1049h", .graphic = "a", .count = 65535, .alt = true },
    };
    for (cases, 0..) |case, index| try expectRepeatMatches(index, case);
}

test "REP matches one print per copy on random screens, modes, and counts" {
    const tokens = [_][]const u8{
        "a",         "Z",         " ",                          "\u{65E5}",         "\u{2764}\u{FE0F}", "\u{1F1EF}\u{1F1F5}",
        "e\u{301}",  "\u{301}",   "\u{1F469}\u{200D}\u{1F4BB}", "\u{26A1}\u{FE0E}", "\n",               "\r",
        "\x08",      "\t",        "\x1b[C",                     "\x1b[D",           "\x1b[A",           "\x1b[B",
        "\x1b[1;1H", "\x1b[2;2H", "\x1b[3;7H",                  "\x1b[1;3r",        "\x1b[2;4r",        "\x1b[r",
        "\x1b[?6h",  "\x1b[?6l",  "\x1b[4h",                    "\x1b[4l",          "\x1b[?7h",         "\x1b[?7l",
        "\x1b[2J",   "\x1b[1K",   "\x1bM",
    };
    const graphics = [_][]const u8{
        "a",       " ",                  "Z",                          "\u{65E5}",         "\u{2764}\u{FE0F}", "\u{2764}\u{FE0F}\u{FE0E}", "e\u{301}",
        "\u{301}", "\u{1F1EF}\u{1F1F5}", "\u{1F469}\u{200D}\u{1F4BB}", "\u{26A1}\u{FE0E}",
    };
    var prng = std.Random.DefaultPrng.init(0x524550);
    const random = prng.random();
    var index: usize = 0;
    while (index < 200) : (index += 1) {
        const alt = index % 25 == 24;
        var setup: [128]u8 = undefined;
        var len: usize = 0;
        if (alt) {
            @memcpy(setup[0..8], "\x1b[?1049h");
            len = 8;
        }
        var step = random.intRangeAtMost(u8, 0, 10);
        while (step > 0) : (step -= 1) {
            const token = tokens[random.uintLessThan(usize, tokens.len)];
            if (len + token.len > setup.len) break;
            @memcpy(setup[len..][0..token.len], token);
            len += token.len;
        }
        try expectRepeatMatches(index, .{
            .cols = random.intRangeAtMost(u16, 1, 24),
            .rows = random.intRangeAtMost(u16, 1, 6),
            .setup = setup[0..len],
            .graphic = graphics[random.uintLessThan(usize, graphics.len)],
            .count = if (index % 40 == 39) 4096 else random.intRangeAtMost(u32, 1, 400),
            .history = index % 3 == 0,
            .alt = alt,
        });
    }
}

test "origin mode keeps relative moves inside the margins and reports rows from the top" {
    const testing = @import("std").testing;
    var t = Terminal.init(20, 6);
    t.write("\x1b[2;4r\x1b[?6h\x1b[9BZ");
    try testing.expectEqual(@as(u16, 3), t.cursor_row);
    try testing.expectEqual(@as(u32, 'Z'), t.grid.getCell(3, 0).char);

    t.write("\x1b[9A");
    try testing.expectEqual(@as(u16, 1), t.cursor_row);
    try testing.expectEqual(@as(u16, 1), t.cursor_col);

    t.write("\x1b[6n");
    try testing.expectEqualStrings("\x1b[1;2R", t.responsePtr()[0..t.responseLen()]);
    t.popResponse();

    t.write("\x1b[9B\x1b[6n");
    try testing.expectEqual(@as(u16, 3), t.cursor_row);
    try testing.expectEqualStrings("\x1b[3;2R", t.responsePtr()[0..t.responseLen()]);
    t.popResponse();
}

test "DECRC restores origin mode and clamps a saved row to the margins" {
    const testing = @import("std").testing;

    var t = Terminal.init(20, 6);
    // The cursor sits on the bottom margin when DECOM saves it.
    t.write("\x1b[2;4r\x1b[?6h\x1b[3;1H\x1b7");
    t.write("\x1b[?6l");
    try testing.expectEqual(@as(u16, 0), t.cursor_row);
    t.write("\x1b8\x1b[6n");
    try testing.expectEqual(@as(u16, 3), t.cursor_row);
    try testing.expectEqualStrings("\x1b[3;1R", t.responsePtr()[0..t.responseLen()]);
    t.popResponse();

    // A row saved below a region narrowed after the save clamps to the bottom
    // margin instead of landing outside it.
    var u = Terminal.init(20, 6);
    u.write("\x1b[?6h\x1b[6;1H\x1b7");
    u.write("\x1b[2;4r\x1b8");
    try testing.expectEqual(@as(u16, 3), u.cursor_row);
}

test "DECRC restores the pending wrap saved with the cursor" {
    var t = Terminal.init(10, 2);
    t.write("0123456789\x1b7");
    try std.testing.expect(t.wrap_pending);
    t.write("\x1b[H\x1b8A");
    // The restored pending wrap sends the next graphic to the following row.
    try std.testing.expectEqual(@as(u32, '9'), t.grid.getCell(0, 9).char);
    try std.testing.expectEqual(@as(u32, 'A'), t.grid.getCell(1, 0).char);
}

test "insert and delete lines move the cursor to column zero" {
    var t = Terminal.init(20, 3);
    t.write("x\x1b[Ly");
    try std.testing.expectEqual(@as(u32, 'y'), t.grid.getCell(0, 0).char);
    try std.testing.expectEqual(@as(u32, 'x'), t.grid.getCell(1, 0).char);

    var d = Terminal.init(20, 3);
    d.write("x\x1b[Mz");
    try std.testing.expectEqual(@as(u32, 'z'), d.grid.getCell(0, 0).char);
    try std.testing.expectEqual(@as(u32, ' '), d.grid.getCell(1, 0).char);
}

test "queues consecutive CPR responses in order" {
    const testing = @import("std").testing;
    var t = Terminal.init(80, 24);
    t.write("\x1b[1G\x1b[6n\x1b[2G\x1b[6n");

    try testing.expectEqualStrings("\x1b[1;1R", t.responsePtr()[0..t.responseLen()]);
    t.popResponse();
    try testing.expectEqualStrings("\x1b[1;2R", t.responsePtr()[0..t.responseLen()]);
    t.popResponse();
    try testing.expectEqual(@as(u8, 0), t.responseLen());
}

test "reports operating status in order and ignores malformed status requests" {
    const testing = @import("std").testing;
    var t = Terminal.init(80, 24);
    t.write("\x1b[5n\x1b[2G\x1b[6n\x1b[5n");

    for ([_][]const u8{ "\x1b[0n", "\x1b[1;2R", "\x1b[0n" }) |expected| {
        try testing.expectEqualStrings(expected, t.responsePtr()[0..t.responseLen()]);
        t.popResponse();
    }

    t.write("\x1b[?5n\x1b[!5n\x1b[5;6n\x1b[5$n\x1b[6;1n\x1b[0n");
    try testing.expectEqual(@as(u8, 0), t.responseLen());
}

test "answers primary device attributes without claiming other variants" {
    const testing = @import("std").testing;
    var t = Terminal.init(80, 24);

    t.write("\x1b[c\x1b[6n\x1b[0c\x1b[2c\x1b[0;0c");
    for ([_][]const u8{
        "\x1b[?1;2c",
        "\x1b[1;1R",
        "\x1b[?1;2c",
        "\x1b[?1;2c",
        "\x1b[?1;2c",
    }) |expected| {
        try testing.expectEqualStrings(expected, t.responsePtr()[0..t.responseLen()]);
        t.popResponse();
    }

    t.write("\x1b[?c\x1b[>c\x1b[!c\x1b[=c\x1b[ c");
    try testing.expectEqual(@as(u8, 0), t.responseLen());
}

test "reports DEC private modes and ignores malformed queries" {
    const testing = @import("std").testing;
    var t = Terminal.init(80, 24);
    var ag = Grid.init(80, 24);
    t.alt_grid = &ag;

    t.write("\x1b[?7$p\x1b[?25$p\x1b[?2026$p\x1b[?7777$p");
    for ([_][]const u8{
        "\x1b[?7;1$y",
        "\x1b[?25;1$y",
        "\x1b[?2026;2$y",
        "\x1b[?7777;0$y",
    }) |expected| {
        try testing.expectEqualStrings(expected, t.responsePtr()[0..t.responseLen()]);
        t.popResponse();
    }

    t.write("\x1b[?2026h\x1b[?2026$");
    t.write("p\x1b[?2004h\x1b[?2004$p");
    try testing.expectEqualStrings("\x1b[?2026;1$y", t.responsePtr()[0..t.responseLen()]);
    t.popResponse();
    try testing.expectEqualStrings("\x1b[?2004;1$y", t.responsePtr()[0..t.responseLen()]);
    t.popResponse();
    try testing.expect(t.synchronized_output);
    try testing.expectEqual(@as(u32, 1), t.synchronized_output_generation);

    t.write("\x1b[?2026l\x1b[?2026$p\x1b[?2004l\x1b[?2004$p");
    try testing.expectEqualStrings("\x1b[?2026;2$y", t.responsePtr()[0..t.responseLen()]);
    t.popResponse();
    try testing.expectEqualStrings("\x1b[?2004;2$y", t.responsePtr()[0..t.responseLen()]);
    t.popResponse();

    t.write("\x1b[?2026p\x1b[2026$p\x1b[?25;2026$p");
    try testing.expectEqual(@as(u8, 0), t.responseLen());
}

test "reports independently enabled mouse and alternate-screen modes" {
    const testing = @import("std").testing;
    var t = Terminal.init(80, 24);
    var ag = Grid.init(80, 24);
    t.alt_grid = &ag;

    t.write("\x1b[?1000h\x1b[?1002h\x1b[?1005h\x1b[?1006h");
    t.write("\x1b[?1000$p\x1b[?1002$p\x1b[?1005$p\x1b[?1006$p");
    for ([_][]const u8{
        "\x1b[?1000;1$y",
        "\x1b[?1002;1$y",
        "\x1b[?1005;1$y",
        "\x1b[?1006;1$y",
    }) |expected| {
        try testing.expectEqualStrings(expected, t.responsePtr()[0..t.responseLen()]);
        t.popResponse();
    }

    t.write("\x1b[?1002l\x1b[?1006l\x1b[?1000$p\x1b[?1002$p\x1b[?1005$p\x1b[?1006$p");
    for ([_][]const u8{
        "\x1b[?1000;1$y",
        "\x1b[?1002;2$y",
        "\x1b[?1005;1$y",
        "\x1b[?1006;2$y",
    }) |expected| {
        try testing.expectEqualStrings(expected, t.responsePtr()[0..t.responseLen()]);
        t.popResponse();
    }

    t.write("\x1b[?1016h\x1b[?1016l\x1b[?1005$p\x1b[?1016$p");
    try testing.expectEqualStrings("\x1b[?1005;1$y", t.responsePtr()[0..t.responseLen()]);
    t.popResponse();
    try testing.expectEqualStrings("\x1b[?1016;2$y", t.responsePtr()[0..t.responseLen()]);
    t.popResponse();

    t.write("\x1b[?1049h\x1b[?1048h\x1b[?47$p\x1b[?1048$p\x1b[?1049$p");
    for ([_][]const u8{
        "\x1b[?47;2$y",
        "\x1b[?1048;1$y",
        "\x1b[?1049;1$y",
    }) |expected| {
        try testing.expectEqualStrings(expected, t.responsePtr()[0..t.responseLen()]);
        t.popResponse();
    }

    t.write("\x1b[?1049l\x1b[!p\x1b[?1000$p\x1b[?1005$p\x1b[?1049$p");
    for ([_][]const u8{
        "\x1b[?1000;2$y",
        "\x1b[?1005;2$y",
        "\x1b[?1049;2$y",
    }) |expected| {
        try testing.expectEqualStrings(expected, t.responsePtr()[0..t.responseLen()]);
        t.popResponse();
    }
}

test "response FIFO wraps and drops newest when full" {
    const testing = @import("std").testing;
    var t = Terminal.init(80, 24);
    var index: u16 = 0;
    while (index < RESPONSE_QUEUE_MAX) : (index += 1) t.write("\x1b[6n");
    try testing.expectEqual(RESPONSE_QUEUE_MAX, t.response_count);
    t.write("\x1b[2G\x1b[6n");
    try testing.expectEqual(RESPONSE_QUEUE_MAX, t.response_count);

    index = 0;
    while (index < RESPONSE_QUEUE_MAX) : (index += 1) t.popResponse();
    try testing.expectEqual(@as(u8, 0), t.responseLen());
    t.write("\x1b[3G\x1b[6n");
    try testing.expectEqualStrings("\x1b[1;3R", t.responsePtr()[0..t.responseLen()]);
}

test "reset clears queued responses" {
    const testing = @import("std").testing;
    var t = Terminal.init(80, 24);
    t.write("\x1b[6n\x1b[6n");
    try testing.expectEqual(@as(u16, 2), t.response_count);
    t.reset(80, 24);
    try testing.expectEqual(@as(u8, 0), t.responseLen());
}

test "kitty keyboard state transitions and query" {
    const testing = @import("std").testing;
    var t = Terminal.init(80, 24);
    t.write("\x1b[?u");
    try testing.expectEqualStrings("\x1b[?0u", t.responsePtr()[0..t.responseLen()]);
    t.popResponse();
    t.write("\x1b[>5u\x1b[=2;2u\x1b[=1;3u\x1b[?u");
    try testing.expectEqual(@as(u5, 6), t.kittyKeyboardFlags());
    try testing.expectEqualStrings("\x1b[?6u", t.responsePtr()[0..t.responseLen()]);
    t.popResponse();
    t.write("\x1b[<u\x1b[?u");
    try testing.expectEqual(@as(u5, 0), t.kittyKeyboardFlags());
    try testing.expectEqualStrings("\x1b[?0u", t.responsePtr()[0..t.responseLen()]);
}

test "kitty keyboard stack wraps and oversized pop clears" {
    const testing = @import("std").testing;
    var t = Terminal.init(80, 24);
    var count: u8 = 0;
    while (count < 9) : (count += 1) t.write("\x1b[>1u");
    try testing.expectEqual(@as(u5, 1), t.kittyKeyboardFlags());
    t.write("\x1b[<10u");
    try testing.expectEqual(@as(u5, 0), t.kittyKeyboardFlags());
}

test "kitty keyboard push and pop default extra parameters" {
    const testing = @import("std").testing;
    var t = Terminal.init(80, 24);
    t.write("\x1b[>5u\x1b[>7;2u");
    try testing.expectEqual(@as(u5, 0), t.kittyKeyboardFlags());
    t.write("\x1b[<u");
    try testing.expectEqual(@as(u5, 5), t.kittyKeyboardFlags());
    t.write("\x1b[<1;2u");
    try testing.expectEqual(@as(u5, 0), t.kittyKeyboardFlags());
}

test "kitty keyboard state is per screen and follows reset semantics" {
    const testing = @import("std").testing;
    var t = Terminal.init(80, 24);
    var ag = Grid.init(80, 24);
    t.alt_grid = &ag;
    t.write("\x1b[>6u\x1b[?1049h");
    try testing.expectEqual(@as(u5, 0), t.kittyKeyboardFlags());
    t.write("\x1b[>9u\x1b[!p");
    try testing.expectEqual(@as(u5, 9), t.kittyKeyboardFlags());
    t.write("\x1b[?1049l");
    try testing.expectEqual(@as(u5, 6), t.kittyKeyboardFlags());
    t.write("\x1bc");
    try testing.expectEqual(@as(u5, 0), t.kittyKeyboardFlags());
    try testing.expect(!t.using_alt_screen);
}

test "plain CSI u remains cursor restore" {
    const testing = @import("std").testing;
    var t = Terminal.init(80, 24);
    t.write("\x1b[4;5H\x1b[s\x1b[8;9H\x1b[u");
    try testing.expectEqual(@as(u16, 3), t.cursor_row);
    try testing.expectEqual(@as(u16, 4), t.cursor_col);
}

test "SGR colors" {
    var t = Terminal.init(80, 24);
    t.write("\x1b[31mR\x1b[0mN");
    const r_cell = t.grid.getCell(0, 0);
    const n_cell = t.grid.getCell(0, 1);
    try @import("std").testing.expectEqual(@as(u16, 1), r_cell.fg);
    try @import("std").testing.expectEqual(cell_mod.DEFAULT_COLOR, n_cell.fg);
}

test "erase in display" {
    var t = Terminal.init(80, 24);
    t.write("ABCDE\x1b[1;3H\x1b[J");
    try @import("std").testing.expectEqual(@as(u32, 'A'), t.grid.getCell(0, 0).char);
    try @import("std").testing.expectEqual(@as(u32, 'B'), t.grid.getCell(0, 1).char);
    try @import("std").testing.expectEqual(@as(u32, ' '), t.grid.getCell(0, 2).char);
}

test "scroll on linefeed at bottom" {
    var t = Terminal.init(80, 3);
    t.write("L1\r\nL2\r\nL3\r\nL4");
    try @import("std").testing.expectEqual(@as(u32, 'L'), t.grid.getCell(0, 0).char);
    try @import("std").testing.expectEqual(@as(u32, '2'), t.grid.getCell(0, 1).char);
}

test "wrap pending" {
    var t = Terminal.init(5, 3);
    t.write("12345");
    try @import("std").testing.expectEqual(true, t.wrap_pending);
    try @import("std").testing.expectEqual(@as(u16, 0), t.cursor_row);
    t.write("6");
    try @import("std").testing.expectEqual(@as(u16, 1), t.cursor_row);
    try @import("std").testing.expectEqual(@as(u16, 1), t.cursor_col);
}

test "alternate screen buffer" {
    const testing = @import("std").testing;
    var t = Terminal.init(80, 24);
    var ag = Grid.init(80, 24);
    t.alt_grid = &ag;
    t.write("main screen");
    try testing.expectEqual(@as(u32, 'm'), t.grid.getCell(0, 0).char);
    t.write("\x1b[?1049h");
    try testing.expect(t.using_alt_screen);
    try testing.expectEqual(@as(u32, ' '), t.grid.getCell(0, 0).char);
    t.write("alt screen");
    t.write("\x1b[?1049l");
    try testing.expect(!t.using_alt_screen);
    try testing.expectEqual(@as(u32, 'm'), t.grid.getCell(0, 0).char);
}

test "tracks mouse and focus modes across reset" {
    const testing = @import("std").testing;
    var t = Terminal.init(80, 24);
    t.write("\x1b[?1000h\x1b[?1004h\x1b[?1006h");
    try testing.expectEqual(@as(u16, 1000), t.mouse_tracking);
    try testing.expectEqual(MouseEncoding.sgr, t.mouse_encoding);
    try testing.expect(t.focus_events);
    t.write("\x1b[?1002h\x1b[?1000l");
    try testing.expectEqual(@as(u16, 1002), t.mouse_tracking);
    t.write("\x1b[?1003h\x1b[?1002l");
    try testing.expectEqual(@as(u16, 1003), t.mouse_tracking);
    t.write("\x1b[?1003l");
    try testing.expectEqual(@as(u16, 0), t.mouse_tracking);
    t.write("\x1b[?1003h");
    t.write("\x1b[!p");
    try testing.expectEqual(@as(u16, 0), t.mouse_tracking);
    try testing.expectEqual(MouseEncoding.x10, t.mouse_encoding);
    try testing.expect(!t.focus_events);
}

test "tracks mouse wire encoding modes" {
    const testing = @import("std").testing;
    var t = Terminal.init(80, 24);
    try testing.expectEqual(MouseEncoding.x10, t.mouse_encoding);

    t.write("\x1b[?1005h");
    try testing.expectEqual(MouseEncoding.utf8, t.mouse_encoding);
    t.write("\x1b[?1015h");
    try testing.expectEqual(MouseEncoding.urxvt, t.mouse_encoding);
    t.write("\x1b[?1006h");
    try testing.expectEqual(MouseEncoding.sgr, t.mouse_encoding);
    t.write("\x1b[?1016h");
    try testing.expectEqual(MouseEncoding.sgr_pixels, t.mouse_encoding);

    t.write("\x1b[?1016l");
    try testing.expectEqual(MouseEncoding.x10, t.mouse_encoding);
    t.write("\x1b[?1005h\x1b[!p");
    try testing.expectEqual(MouseEncoding.x10, t.mouse_encoding);
}

test "tracks synchronized output across fragmented writes and reset" {
    const testing = @import("std").testing;
    var t = Terminal.init(80, 24);
    t.write("\x1b[?20");
    t.write("26h");
    try testing.expect(t.synchronized_output);
    t.write("\x1b[?2026l");
    try testing.expect(!t.synchronized_output);
    t.write("\x1b[?2026h\x1b[!p");
    try testing.expect(!t.synchronized_output);
    t.write("\x1b[?2026h");
    t.reset(80, 24);
    try testing.expect(!t.synchronized_output);
}

test "erase inherits current background color" {
    const testing = @import("std").testing;
    var t = Terminal.init(80, 24);
    // Set bg to red (index 1) and write some text
    t.write("\x1b[41m");
    try testing.expectEqual(@as(u16, 1), t.current_bg);
    // Erase the line — erased cells should inherit the red bg
    t.write("\x1b[2K");
    const cell = t.grid.getCell(0, 0);
    try testing.expectEqual(@as(u16, 1), cell.bg);
    try testing.expectEqual(@as(u32, ' '), cell.char);
    // Erase in display (mode 2) — all cells should have red bg
    t.write("\x1b[2J");
    const cell2 = t.grid.getCell(5, 10);
    try testing.expectEqual(@as(u16, 1), cell2.bg);
    // After SGR reset, erase should use default bg
    t.write("\x1b[0m\x1b[2K");
    const cell3 = t.grid.getCell(0, 0);
    try testing.expectEqual(cell_mod.DEFAULT_COLOR, cell3.bg);
}

test "scroll fills new lines with current background" {
    const testing = @import("std").testing;
    var t = Terminal.init(80, 3);
    t.write("\x1b[42m"); // green bg
    t.write("L1\r\nL2\r\nL3\r\nL4");
    // After scrolling, the bottom row's empty cells should have green bg
    const blank_cell = t.grid.getCell(2, 79);
    try testing.expectEqual(@as(u16, 2), blank_cell.bg);
}

test "scrollback stays ordered across a vertical shrink (#43)" {
    const testing = std.testing;
    const sb = try testing.allocator.create(Scrollback);
    defer testing.allocator.destroy(sb);
    sb.* = .{};
    var t = Terminal.init(80, 24);
    t.scrollback = sb;

    var buf: [32]u8 = undefined;
    var i: u32 = 1;
    while (i <= 200) : (i += 1) {
        t.write(try std.fmt.bufPrint(&buf, "line {d}\r\n", .{i}));
    }
    t.resize(80, 6);

    // Oldest to newest, every stored line must be the next one written.
    var prev: u32 = 0;
    var off: u32 = sb.count;
    while (off > 0) {
        off -= 1;
        const line = sb.getLine(off).?;
        var text: [32]u8 = undefined;
        var n: usize = 0;
        var c: u16 = 0;
        while (c < line.len and n < text.len) : (c += 1) {
            const ch = line.cells[c].char;
            if (ch >= 32 and ch < 127) {
                text[n] = @intCast(ch);
                n += 1;
            }
        }
        while (n > 0 and text[n - 1] == ' ') n -= 1;
        if (n == 0) continue;
        try testing.expect(std.mem.startsWith(u8, text[0..n], "line "));
        const num = try std.fmt.parseInt(u32, text[5..n], 10);
        if (prev != 0) try testing.expectEqual(prev + 1, num);
        prev = num;
    }
    try testing.expect(prev > 0);
}

test "scrollback reads stay correct after a pop on a wrapped ring" {
    const testing = @import("std").testing;
    const sb = try testing.allocator.create(Scrollback);
    defer testing.allocator.destroy(sb);
    sb.* = .{};

    // Fill past capacity so the ring wraps, then take one back out. `count`
    // now drops below the maximum while `write_pos` sits mid-ring, so any read
    // that treats "count < max" as "never wrapped" lands on the wrong line.
    var row: [grid_mod.MAX_COLS]Cell = undefined;
    var i: u32 = 0;
    while (i < scrollback_mod.DEFAULT_SCROLLBACK_LINES + 10) : (i += 1) {
        row[0] = Cell{ .char = 'a' + @as(u32, @intCast(i % 26)) };
        sb.push(&row, 1, 0);
    }
    const newest = sb.getLine(0).?.cells[0].char;
    const second = sb.getLine(1).?.cells[0].char;

    _ = sb.pop();
    try testing.expectEqual(second, sb.getLine(0).?.cells[0].char);
    try testing.expect(sb.getLine(0).?.cells[0].char != newest);
}

test "vertical shrink then grow restores the viewport" {
    const testing = @import("std").testing;
    const sb = try testing.allocator.create(Scrollback);
    defer testing.allocator.destroy(sb);
    sb.* = .{};
    var t = Terminal.init(20, 6);
    t.scrollback = sb;
    t.write("r0\r\nr1\r\nr2\r\nr3\r\nr4\r\nr5");

    var before: [6][2]u32 = undefined;
    for (0..6) |r| {
        before[r][0] = t.grid.getCell(@intCast(r), 0).char;
        before[r][1] = t.grid.getCell(@intCast(r), 1).char;
    }
    const scrollback_before = sb.count;

    t.resize(20, 3);
    // The window keeps the newest rows, so the bottom of the screen is unchanged.
    try testing.expectEqual(@as(u32, 'r'), t.grid.getCell(2, 0).char);
    try testing.expectEqual(@as(u32, '5'), t.grid.getCell(2, 1).char);
    try testing.expectEqual(scrollback_before + 3, sb.count);

    t.resize(20, 6);
    for (0..6) |r| {
        try testing.expectEqual(before[r][0], t.grid.getCell(@intCast(r), 0).char);
        try testing.expectEqual(before[r][1], t.grid.getCell(@intCast(r), 1).char);
    }
    try testing.expectEqual(scrollback_before, sb.count);
}

test "shrink at a top-of-screen prompt adds no scrollback" {
    const testing = @import("std").testing;
    const sb = try testing.allocator.create(Scrollback);
    defer testing.allocator.destroy(sb);
    sb.* = .{};
    var t = Terminal.init(80, 24);
    t.scrollback = sb;
    t.write("$ ");
    try testing.expectEqual(@as(u16, 0), t.cursor_row);
    t.resize(80, 8);
    try testing.expectEqual(@as(u32, 0), sb.count);
    try testing.expectEqual(@as(u16, 0), t.cursor_row);
    try testing.expectEqual(@as(u32, '$'), t.grid.getCell(0, 0).char);
}

test "shrink keeps the cursor row on screen when content sits below it" {
    const testing = @import("std").testing;
    const sb = try testing.allocator.create(Scrollback);
    defer testing.allocator.destroy(sb);
    sb.* = .{};
    var t = Terminal.init(20, 8);
    t.scrollback = sb;
    t.write("r0\r\nr1\r\nr2\r\nr3\r\nr4\r\nr5\r\nr6\r\nr7");
    t.write("\x1b[3;1H");
    try testing.expectEqual(@as(u16, 2), t.cursor_row);
    t.resize(20, 3);
    try testing.expectEqual(@as(u32, '2'), t.grid.getCell(t.cursor_row, 1).char);
}

test "alternate screen resize does not touch scrollback" {
    const testing = @import("std").testing;
    const sb = try testing.allocator.create(Scrollback);
    defer testing.allocator.destroy(sb);
    sb.* = .{};
    var t = Terminal.init(20, 6);
    t.scrollback = sb;
    t.write("\x1b[?1049h");
    t.write("a0\r\na1\r\na2\r\na3\r\na4\r\na5");
    const before = sb.count;
    t.resize(20, 3);
    t.resize(20, 6);
    try testing.expectEqual(before, sb.count);
}

test "scrollback" {
    const testing = @import("std").testing;
    const sb = try testing.allocator.create(Scrollback);
    defer testing.allocator.destroy(sb);
    sb.* = .{};
    var t = Terminal.init(80, 3);
    t.scrollback = sb;
    t.write("L1\r\nL2\r\nL3\r\nL4\r\nL5");
    try testing.expectEqual(@as(u32, 2), sb.count);
    const line0 = sb.getLine(0).?;
    try testing.expectEqual(@as(u32, 'L'), line0.cells[0].char);
    try testing.expectEqual(@as(u32, '2'), line0.cells[1].char);
}

test "grids grow beyond 256 columns and rows without losing cells" {
    const testing = std.testing;
    var t = Terminal.init(80, 24);
    defer t.grid.deinit();
    t.write("A");

    t.resize(320, 300);
    try testing.expectEqual(@as(u16, 320), t.cols);
    try testing.expectEqual(@as(u16, 300), t.rows);
    try testing.expectEqual(@as(u32, 'A'), t.grid.getCell(0, 0).char);
    t.write("\x1b[300;320HZ");
    try testing.expectEqual(@as(u32, 'Z'), t.grid.getCell(299, 319).char);

    t.resize(520, 320);
    try testing.expectEqual(@as(u32, 'Z'), t.grid.getCell(299, 319).char);
    t.grid.clearDirty();
    t.grid.setCell(319, 519, Cell{ .char = 'X' });
    try testing.expectEqual(@as(u8, 1), t.grid.dirty[319]);
    try testing.expectEqual(@as(u32, 'X'), t.grid.getCell(319, 519).char);
}

test "scrollback preserves columns beyond 256" {
    const testing = std.testing;
    const sb = try testing.allocator.create(Scrollback);
    defer testing.allocator.destroy(sb);
    sb.* = .{};
    defer sb.reset();
    var t = Terminal.init(320, 2);
    defer t.grid.deinit();
    t.scrollback = sb;

    t.write("\x1b[1;300HQ\x1b[2;1H\n");
    try testing.expectEqual(@as(u32, 1), sb.count);
    try testing.expectEqual(@as(u16, 320), sb.getLine(0).?.len);
    try testing.expectEqual(@as(u32, 'Q'), sb.getLine(0).?.cells[299].char);

    t.resize(320, 3);
    try testing.expectEqual(@as(u32, 'Q'), t.grid.getCell(0, 299).char);
}

test "alternate screen and hidden primary resize together" {
    const testing = std.testing;
    var t = Terminal.init(320, 3);
    defer t.grid.deinit();
    var alternate = Grid.init(1, 1);
    defer alternate.deinit();
    t.alt_grid = &alternate;

    t.write("\x1b[1;300HP\x1b[?1049h");
    try testing.expect(t.using_alt_screen);
    t.resize(400, 4);
    t.write("\x1b[4;399HA\x1b[?1049l");
    try testing.expect(!t.using_alt_screen);
    try testing.expectEqual(@as(u16, 400), t.grid.cols);
    try testing.expectEqual(@as(u16, 4), t.grid.rows);
    try testing.expectEqual(@as(u32, 'P'), t.grid.getCell(0, 299).char);
    try testing.expectEqual(@as(u32, ' '), t.grid.getCell(3, 398).char);
}

test "alternate screen exit clamps a saved cursor after shrinking" {
    const testing = std.testing;
    var t = Terminal.init(320, 4);
    defer t.grid.deinit();
    var alternate = Grid.init(1, 1);
    defer alternate.deinit();
    t.alt_grid = &alternate;

    t.write("\x1b[4;320H\x1b[?1049h");
    t.resize(80, 2);
    t.write("\x1b[?1049l");
    try testing.expectEqual(@as(u16, 1), t.cursor_row);
    try testing.expectEqual(@as(u16, 79), t.cursor_col);
    t.write("X");
    try testing.expectEqual(@as(u32, 'X'), t.grid.getCell(1, 79).char);
}

fn testRowText(t: *Terminal, row: u16, buf: []u8) []const u8 {
    var n: usize = 0;
    var c: u16 = 0;
    while (c < t.cols) : (c += 1) {
        const cell = t.grid.getCell(row, c);
        if (cell.width == cell_mod.WIDTH_CONTINUATION) continue;
        n += std.unicode.utf8Encode(@intCast(cell.char), buf[n..]) catch unreachable;
    }
    return std.mem.trimEnd(u8, buf[0..n], " ");
}

fn testScrollbackText(sb: *const Scrollback, offset: u32, buf: []u8) []const u8 {
    const line = sb.getLine(offset).?;
    var n: usize = 0;
    for (line.cells[0..line.len]) |cell| {
        if (cell.width == cell_mod.WIDTH_CONTINUATION) continue;
        n += std.unicode.utf8Encode(@intCast(cell.char), buf[n..]) catch unreachable;
    }
    return std.mem.trimEnd(u8, buf[0..n], " ");
}

test "narrowing reflows a soft-wrapped line instead of discarding it" {
    const testing = std.testing;
    const sb = try testing.allocator.create(Scrollback);
    defer testing.allocator.destroy(sb);
    sb.* = .{};
    defer sb.reset();
    var t = Terminal.init(80, 24);
    t.scrollback = sb;
    var long: [80]u8 = undefined;
    for (&long, 0..) |*b, idx| b.* = 'a' + @as(u8, @intCast(idx % 26));
    t.write(&long);
    t.write("\r\nsecond\r\n");

    t.resize(40, 24);
    var buf: [512]u8 = undefined;
    try testing.expectEqualStrings(long[0..40], testRowText(&t, 0, &buf));
    try testing.expectEqualStrings(long[40..80], testRowText(&t, 1, &buf));
    try testing.expectEqualStrings("second", testRowText(&t, 2, &buf));
    try testing.expectEqual(@as(u16, 3), t.cursor_row);
    try testing.expectEqual(@as(u16, 0), t.cursor_col);

    t.resize(80, 24);
    try testing.expectEqualStrings(&long, testRowText(&t, 0, &buf));
    try testing.expectEqualStrings("second", testRowText(&t, 1, &buf));
    try testing.expectEqual(@as(u16, 2), t.cursor_row);
}

test "reflow keeps hard line breaks and the cursor inside its line" {
    const testing = std.testing;
    const sb = try testing.allocator.create(Scrollback);
    defer testing.allocator.destroy(sb);
    sb.* = .{};
    defer sb.reset();
    var t = Terminal.init(10, 5);
    t.scrollback = sb;
    t.write("0123456789\r\n$ abcdefgh");
    try testing.expectEqual(@as(u16, 1), t.cursor_row);
    try testing.expectEqual(@as(u16, 9), t.cursor_col);

    t.resize(4, 5);
    var buf: [64]u8 = undefined;
    // Six rows of output in a five-row grid: the oldest moves into history.
    try testing.expectEqual(@as(u32, 1), sb.count);
    try testing.expectEqualStrings("0123", testScrollbackText(sb, 0, &buf));
    try testing.expectEqualStrings("4567", testRowText(&t, 0, &buf));
    try testing.expectEqualStrings("89", testRowText(&t, 1, &buf));
    try testing.expectEqualStrings("$ ab", testRowText(&t, 2, &buf));
    try testing.expectEqualStrings("cdef", testRowText(&t, 3, &buf));
    try testing.expectEqualStrings("gh", testRowText(&t, 4, &buf));
    try testing.expectEqual(@as(u16, 4), t.cursor_row);
    try testing.expectEqual(@as(u16, 2), t.cursor_col);
}

test "reflow rewraps scrollback and keeps wide cells paired" {
    const testing = std.testing;
    const sb = try testing.allocator.create(Scrollback);
    defer testing.allocator.destroy(sb);
    sb.* = .{};
    defer sb.reset();
    var t = Terminal.init(6, 2);
    t.scrollback = sb;
    t.write("ab\u{4e2d}\u{6587}x\r\nend");
    // Row 0 "ab中文" is full, "x" wrapped; the first row scrolled into history.
    try testing.expectEqual(@as(u32, 1), sb.count);

    t.resize(5, 2);
    var buf: [64]u8 = undefined;
    // "ab中" fits in 4 of 5 columns; "文" would split, so it moves down.
    try testing.expectEqual(@as(u32, 1), sb.count);
    try testing.expectEqualStrings("ab\u{4e2d}", testScrollbackText(sb, 0, &buf));
    try testing.expectEqualStrings("\u{6587}x", testRowText(&t, 0, &buf));
    try testing.expectEqualStrings("end", testRowText(&t, 1, &buf));
    var c: u16 = 0;
    while (c < t.cols) : (c += 1) {
        const cell = t.grid.getCell(1, c);
        if (cell.width == cell_mod.WIDTH_WIDE) try testing.expectEqual(cell_mod.WIDTH_CONTINUATION, t.grid.getCell(1, c + 1).width);
    }
}

test "alternate screen does not reflow" {
    const testing = std.testing;
    const sb = try testing.allocator.create(Scrollback);
    defer testing.allocator.destroy(sb);
    sb.* = .{};
    defer sb.reset();
    var t = Terminal.init(10, 3);
    t.scrollback = sb;
    var alt = Grid.init(10, 3);
    defer alt.deinit();
    t.alt_grid = &alt;
    t.write("\x1b[?1049h0123456789x");
    t.resize(5, 3);
    var buf: [64]u8 = undefined;
    try testing.expectEqualStrings("01234", testRowText(&t, 0, &buf));
    try testing.expectEqualStrings("x", testRowText(&t, 1, &buf));
}

fn testClusterText(t: *const Terminal, row: u16, col: u16) []const u8 {
    const cell = t.grid.getCell(row, col);
    return t.clusters.get(cell.char & ~grapheme_mod.CLUSTER_BIT).?;
}

test "grapheme clusters share one cell group" {
    const testing = std.testing;
    var t = Terminal.init(20, 4);
    t.write("\u{1F468}\u{200D}\u{1F469}\u{200D}\u{1F467}x\r\n\u{1F1EF}\u{1F1F5}y\r\ne\u{301}z");
    try testing.expectEqualStrings("\u{1F468}\u{200D}\u{1F469}\u{200D}\u{1F467}", testClusterText(&t, 0, 0));
    try testing.expectEqual(cell_mod.WIDTH_WIDE, t.grid.getCell(0, 0).width);
    try testing.expectEqual(@as(u32, 'x'), t.grid.getCell(0, 2).char);
    // Two regional indicators widen into one flag.
    try testing.expectEqualStrings("\u{1F1EF}\u{1F1F5}", testClusterText(&t, 1, 0));
    try testing.expectEqual(cell_mod.WIDTH_WIDE, t.grid.getCell(1, 0).width);
    try testing.expectEqual(@as(u32, 'y'), t.grid.getCell(1, 2).char);
    try testing.expectEqualStrings("e\u{301}", testClusterText(&t, 2, 0));
    try testing.expectEqual(@as(u32, 'z'), t.grid.getCell(2, 1).char);
    try testing.expectEqual(@as(u16, 2), t.cursor_col);
}

test "a control sequence ends the cluster" {
    var t = Terminal.init(20, 2);
    t.write("e\x1b[1m\u{301}");
    try std.testing.expectEqual(@as(u32, 'e'), t.grid.getCell(0, 0).char);
    try std.testing.expectEqual(@as(u32, 0x301), t.grid.getCell(0, 1).char);
}

test "VS15 narrows a default-emoji base to one cell" {
    var t = Terminal.init(20, 2);
    t.write("\u{26A1}\u{FE0E}A");
    try std.testing.expectEqual(cell_mod.WIDTH_NARROW, t.grid.getCell(0, 0).width);
    try std.testing.expectEqualStrings("\u{26A1}\u{FE0E}", testClusterText(&t, 0, 0));
    try std.testing.expectEqual(@as(u32, 'A'), t.grid.getCell(0, 1).char);
    try std.testing.expectEqual(@as(u16, 2), t.cursor_col);
}

test "VS15 keeps later absolute positioning aligned" {
    var t = Terminal.init(20, 2);
    t.write("\u{26A1}\u{FE0E}x\x1b[1;5HZ");
    try std.testing.expectEqual(@as(u32, 'x'), t.grid.getCell(0, 1).char);
    try std.testing.expectEqual(@as(u32, 'Z'), t.grid.getCell(0, 4).char);
}

test "VS15 at the end of a row clears the pending wrap" {
    var t = Terminal.init(4, 2);
    t.write("ab\u{26A1}\u{FE0E}c");
    try std.testing.expectEqual(cell_mod.WIDTH_NARROW, t.grid.getCell(0, 2).width);
    try std.testing.expectEqual(@as(u32, 'c'), t.grid.getCell(0, 3).char);
    try std.testing.expectEqual(@as(u16, 0), t.cursor_row);
}

test "VS15 ending one column before the edge keeps the cursor on the last column" {
    var t = Terminal.init(5, 2);
    t.write("ab\u{26A1}\u{FE0E}c");
    try std.testing.expectEqual(cell_mod.WIDTH_NARROW, t.grid.getCell(0, 2).width);
    try std.testing.expectEqual(@as(u32, 'c'), t.grid.getCell(0, 4).char);
    try std.testing.expectEqual(@as(u16, 0), t.cursor_row);
}

test "VS15 leaves a wide CJK base alone" {
    var t = Terminal.init(20, 2);
    t.write("\u{4E2D}\u{FE0E}A");
    try std.testing.expectEqual(cell_mod.WIDTH_WIDE, t.grid.getCell(0, 0).width);
    try std.testing.expectEqual(@as(u32, 'A'), t.grid.getCell(0, 2).char);
}

test "VS15 leaves an emoji without a text variation wide" {
    var t = Terminal.init(20, 4);
    t.write("\u{1F600}\u{FE0E}A\r\n\u{1F468}\u{200D}\u{1F469}\u{200D}\u{1F467}\u{FE0E}A\r\n\u{1F44B}\u{1F3FD}\u{FE0E}A");
    for (0..3) |row| {
        try std.testing.expectEqual(cell_mod.WIDTH_WIDE, t.grid.getCell(@intCast(row), 0).width);
        try std.testing.expectEqual(@as(u32, 'A'), t.grid.getCell(@intCast(row), 2).char);
    }
}

test "a ZWJ-joined pictograph widens a narrow cluster" {
    var t = Terminal.init(20, 3);
    t.write("\u{26A1}\u{FE0E}\u{200D}\u{26A1}A\r\n\u{2764}\u{200D}\u{1F525}A");
    for (0..2) |row| {
        try std.testing.expectEqual(cell_mod.WIDTH_WIDE, t.grid.getCell(@intCast(row), 0).width);
        try std.testing.expectEqual(@as(u32, 'A'), t.grid.getCell(@intCast(row), 2).char);
    }
}

test "a ZWJ-joined pictograph past the cursor starts a new cluster" {
    var t = Terminal.init(5, 3);
    t.write("ab\u{26A1}\u{FE0E}\u{200D}\u{26A1}A");
    try std.testing.expectEqual(cell_mod.WIDTH_NARROW, t.grid.getCell(0, 2).width);
    try std.testing.expectEqualStrings("\u{26A1}\u{FE0E}", testClusterText(&t, 0, 2));
    try std.testing.expectEqual(cell_mod.WIDTH_WIDE, t.grid.getCell(1, 0).width);
    try std.testing.expectEqual(@as(u32, 'A'), t.grid.getCell(1, 2).char);
    try std.testing.expectEqual(@as(u16, 1), t.cursor_row);
    try std.testing.expectEqual(@as(u16, 3), t.cursor_col);
}

test "a ZWJ-joined pictograph at the edge wraps after VS15 narrowing" {
    var t = Terminal.init(4, 3);
    t.write("a\u{26A1}\u{FE0E}\u{200D}\u{26A1}A");
    try std.testing.expectEqual(cell_mod.WIDTH_NARROW, t.grid.getCell(0, 1).width);
    try std.testing.expectEqual(cell_mod.WIDTH_WIDE, t.grid.getCell(1, 0).width);
    try std.testing.expectEqual(@as(u32, 'A'), t.grid.getCell(1, 2).char);
    try std.testing.expectEqual(@as(u16, 1), t.cursor_row);
}

test "a combining mark after VS15 on the last column is dropped" {
    var t = Terminal.init(5, 2);
    t.write("ab\u{26A1}\u{FE0E}\u{0301}A");
    try std.testing.expectEqual(cell_mod.WIDTH_NARROW, t.grid.getCell(0, 2).width);
    try std.testing.expectEqualStrings("\u{26A1}\u{FE0E}", testClusterText(&t, 0, 2));
    try std.testing.expectEqual(@as(u32, 'A'), t.grid.getCell(0, 4).char);
    try std.testing.expectEqual(@as(u16, 0), t.cursor_row);
}

test "a second combining mark after VS15 on the last column is dropped" {
    var t = Terminal.init(5, 2);
    t.write("ab\u{26A1}\u{FE0E}\u{0301}\u{0301}A");
    try std.testing.expectEqual(cell_mod.WIDTH_NARROW, t.grid.getCell(0, 2).width);
    try std.testing.expectEqualStrings("\u{26A1}\u{FE0E}", testClusterText(&t, 0, 2));
    try std.testing.expectEqual(@as(u32, 'A'), t.grid.getCell(0, 4).char);
    try std.testing.expectEqual(@as(u16, 0), t.cursor_row);
}

test "a distinct second combining mark after VS15 on the last column is dropped" {
    var t = Terminal.init(5, 2);
    t.write("ab\u{26A1}\u{FE0E}\u{0301}\u{0302}A");
    try std.testing.expectEqual(cell_mod.WIDTH_NARROW, t.grid.getCell(0, 2).width);
    try std.testing.expectEqualStrings("\u{26A1}\u{FE0E}", testClusterText(&t, 0, 2));
    try std.testing.expectEqual(@as(u32, 'A'), t.grid.getCell(0, 4).char);
    try std.testing.expectEqual(@as(u32, ' '), t.grid.getCell(1, 0).char);
    try std.testing.expectEqual(@as(u16, 0), t.cursor_row);
}

test "a variation selector after VS15 on the last column is dropped" {
    var t = Terminal.init(6, 2);
    t.write("abc\u{26A1}\u{FE0E}\u{FE0F}");
    try std.testing.expectEqual(@as(u32, ' '), t.grid.getCell(0, 5).char);
    try std.testing.expectEqual(@as(u16, 5), t.cursor_col);
    t.write("A");
    try std.testing.expectEqual(@as(u32, 'A'), t.grid.getCell(0, 5).char);
}

test "a combining mark attaches while the cluster is before the cursor" {
    var t = Terminal.init(4, 2);
    t.write("ab\u{26A1}\u{FE0E}\u{0301}A");
    try std.testing.expectEqualStrings("\u{26A1}\u{FE0E}\u{0301}", testClusterText(&t, 0, 2));
    try std.testing.expectEqual(@as(u32, 'A'), t.grid.getCell(0, 3).char);
}

test "VS15 after a keycap sequence narrows it" {
    var t = Terminal.init(20, 2);
    t.write("1\u{FE0F}\u{20E3}\u{FE0E}A");
    try std.testing.expectEqual(cell_mod.WIDTH_NARROW, t.grid.getCell(0, 0).width);
    try std.testing.expectEqual(@as(u32, 'A'), t.grid.getCell(0, 1).char);
}

test "VS16 still widens and plain emoji stay wide" {
    var t = Terminal.init(20, 3);
    t.write("\u{2764}\u{FE0F}A\r\n\u{26A1}A");
    try std.testing.expectEqual(cell_mod.WIDTH_WIDE, t.grid.getCell(0, 0).width);
    try std.testing.expectEqual(@as(u32, 'A'), t.grid.getCell(0, 2).char);
    try std.testing.expectEqual(cell_mod.WIDTH_WIDE, t.grid.getCell(1, 0).width);
    try std.testing.expectEqual(@as(u32, 'A'), t.grid.getCell(1, 2).char);
}

test "VS16 at the last column keeps the cell narrow" {
    var t = Terminal.init(4, 2);
    t.write("abc\u{2764}\u{FE0F}");
    try std.testing.expectEqual(cell_mod.WIDTH_NARROW, t.grid.getCell(0, 3).width);
    try std.testing.expectEqualStrings("\u{2764}\u{FE0F}", testClusterText(&t, 0, 3));
}

test "an ASCII run skips segmentation but still extends a prepend cluster" {
    var t = Terminal.init(10, 2);
    t.write("\u{0600}AB");
    try std.testing.expectEqualStrings("\u{0600}A", testClusterText(&t, 0, 0));
    try std.testing.expectEqual(@as(u32, 'B'), t.grid.getCell(0, 1).char);
    try std.testing.expectEqual(@as(u16, 2), t.cursor_col);
}

test "a combining mark after an ASCII run extends the last cell" {
    var t = Terminal.init(10, 2);
    t.write("abc\u{301}d");
    try std.testing.expectEqualStrings("c\u{301}", testClusterText(&t, 0, 2));
    try std.testing.expectEqual(@as(u32, 'd'), t.grid.getCell(0, 3).char);
    try std.testing.expectEqual(@as(u16, 4), t.cursor_col);
}

test "REP repeats the last graphic of an ASCII run across writes" {
    var t = Terminal.init(10, 2);
    t.write("abc");
    t.write("\x1b[2b");
    try std.testing.expectEqual(@as(u32, 'c'), t.grid.getCell(0, 3).char);
    try std.testing.expectEqual(@as(u32, 'c'), t.grid.getCell(0, 4).char);
    try std.testing.expectEqual(@as(u16, 5), t.cursor_col);
}

test "an ASCII run stops at a wide cell and before the last column" {
    var t = Terminal.init(6, 2);
    t.write("ab\u{65E5}cd");
    try std.testing.expectEqual(@as(u32, 'a'), t.grid.getCell(0, 0).char);
    try std.testing.expectEqual(@as(u32, 0x65E5), t.grid.getCell(0, 2).char);
    try std.testing.expectEqual(cell_mod.WIDTH_CONTINUATION, t.grid.getCell(0, 3).width);
    try std.testing.expectEqual(@as(u32, 'c'), t.grid.getCell(0, 4).char);
    try std.testing.expectEqual(@as(u32, 'd'), t.grid.getCell(0, 5).char);
    try std.testing.expectEqual(@as(u16, 5), t.cursor_col);
}

test "a long ASCII write matches byte-at-a-time parsing on narrow grids" {
    const testing = std.testing;
    const alloc = testing.allocator;
    const data = try alloc.alloc(u8, 8192);
    defer alloc.free(data);
    for (data, 0..) |*b, idx| b.* = @intCast(0x20 + idx % 0x5F);

    const cases = [_]struct { cols: u16, rows: u16, setup: []const u8 }{
        // A one-column grid cannot take a run, and the row scan must not grow
        // with the rest of the write.
        .{ .cols = 1, .rows = 2, .setup = "\x1b[?7l" },
        .{ .cols = 2, .rows = 2, .setup = "" },
        .{ .cols = 4, .rows = 3, .setup = "" },
        .{ .cols = 80, .rows = 3, .setup = "" },
        .{ .cols = 80, .rows = 3, .setup = "\x1b[?7l" },
        .{ .cols = 80, .rows = 3, .setup = "\x1b[4h" },
    };
    for (cases) |c| {
        var fast = Terminal.init(c.cols, c.rows);
        var slow = Terminal.init(c.cols, c.rows);
        fast.write(c.setup);
        slow.write(c.setup);
        fast.grid.clearDirty();
        slow.grid.clearDirty();
        fast.write(data);
        testFeedBytewise(&slow, data);
        try testing.expectEqual(slow.cursor_row, fast.cursor_row);
        try testing.expectEqual(slow.cursor_col, fast.cursor_col);
        try testing.expectEqual(slow.wrap_pending, fast.wrap_pending);
        var r: u16 = 0;
        while (r < c.rows) : (r += 1) {
            try testing.expectEqual(slow.grid.dirty[r], fast.grid.dirty[r]);
            var col: u16 = 0;
            while (col < c.cols) : (col += 1) {
                try testing.expectEqualDeep(slow.grid.getCell(r, col), fast.grid.getCell(r, col));
            }
        }
    }
}

test "REP repeats an ASCII run graphic after a byte-wise combining mark" {
    const testing = std.testing;
    var t = Terminal.init(20, 2);
    t.write("abc");
    t.write("\xCC");
    t.write("\x81");
    t.write("\x1b[2b");
    try testing.expectEqualStrings("c\u{301}", testClusterText(&t, 0, 2));
    try testing.expectEqualStrings("c\u{301}", testClusterText(&t, 0, 3));
    try testing.expectEqualStrings("c\u{301}", testClusterText(&t, 0, 4));
    try testing.expectEqual(cell_mod.WIDTH_NARROW, t.grid.getCell(0, 4).width);
    try testing.expectEqual(@as(u16, 5), t.cursor_col);
    var slow = Terminal.init(20, 2);
    testFeedBytewise(&slow, "abc\xCC\x81\x1b[2b");
    try testing.expectEqual(slow.cursor_col, t.cursor_col);
    var col: u16 = 0;
    while (col < 6) : (col += 1) try testing.expectEqualDeep(slow.grid.getCell(0, col), t.grid.getCell(0, col));
}

test "long runs of combining marks keep a bounded cluster" {
    var t = Terminal.init(20, 2);
    t.write("a");
    var i: usize = 0;
    while (i < 200) : (i += 1) t.write("\u{301}");
    t.write("b");
    const stored = try std.unicode.utf8CountCodepoints(testClusterText(&t, 0, 0));
    try std.testing.expectEqual(grapheme_mod.MAX_CLUSTER_CODEPOINTS, stored);
    try std.testing.expectEqual(@as(u32, 'b'), t.grid.getCell(0, 1).char);
}

test "a resize between a base and its mark starts a new cluster" {
    var t = Terminal.init(10, 4);
    t.write("A\r\nB\r\nC\r\nDe");
    t.resize(10, 2);
    t.write("\u{301}");
    // The base may have moved; the mark must not vanish or attach elsewhere.
    try std.testing.expectEqual(@as(u32, 0x301), t.grid.getCell(t.cursor_row, t.cursor_col - 1).char);
}

fn testFeedBytewise(t: *Terminal, data: []const u8) void {
    for (data) |b| t.processByte(b);
}

test "printable runs match byte-at-a-time parsing" {
    const inputs = [_][]const u8{
        "plain ascii that runs past the last column of a narrow grid",
        "\x1b[31;44mstyled\x1b[0m \x1b]8;;https://x.test\x07link\x1b]8;;\x07 done",
        "\x1b[38;2;12;34;56;48;2;78;90;123m▀▀\x1b[38;5;255;48;5;16m▄█\x1b[0mend",
        "\x1b[1;4:0;38:2:12:34:56m▀\x1b[38;2;65536;2;3m▄\x1b[mreset",
        "\u{754C}\u{1F600}\u{E9} wide at the edge \u{8A9E}\u{8A9E}\u{8A9E}\u{8A9E}",
        "\x1b(0lqqk\x1b(B mapped then ascii",
        "bad \xC3 utf8 \xE2\x82 cut \xFF\xFE end",
        "\x1b[1;9H\u{754C}\u{754C}over\x1b[1;10Hx",
        "\u{754C}\u{754C}\x1b[1;2Hxy\x1b[2;1H\u{754C}\x1b[2;1Hz",
        "a\u{754C}\x1b[1;1H\u{8A9E}",
        "e\u{301}z \u{1F1EF}\u{1F1F5} \u{1F468}\u{200D}\u{1F469} \u{2764}\u{FE0F}",
        "abc",
    };
    for (inputs) |input| {
        var fast = Terminal.init(9, 4);
        var slow = Terminal.init(9, 4);
        // Start clean so dirty marks come only from the input.
        fast.grid.clearDirty();
        slow.grid.clearDirty();
        fast.write(input);
        testFeedBytewise(&slow, input);
        try std.testing.expectEqual(slow.cursor_row, fast.cursor_row);
        try std.testing.expectEqual(slow.cursor_col, fast.cursor_col);
        try std.testing.expectEqual(slow.wrap_pending, fast.wrap_pending);
        var r: u16 = 0;
        while (r < 4) : (r += 1) {
            try std.testing.expectEqual(slow.grid.dirty[r], fast.grid.dirty[r]);
            var c: u16 = 0;
            while (c < 9) : (c += 1) try std.testing.expectEqualDeep(slow.grid.getCell(r, c), fast.grid.getCell(r, c));
        }
    }
}

test "a UTF-8 sequence split across writes still decodes" {
    var t = Terminal.init(10, 2);
    t.write("a\xE7\x95");
    t.write("\x8Cb");
    try std.testing.expectEqual(@as(u32, 0x754C), t.grid.getCell(0, 1).char);
    try std.testing.expectEqual(@as(u32, 'b'), t.grid.getCell(0, 3).char);
}

fn testExpectRowsLogical(t: *Terminal, first: u8) !void {
    // Rows hold consecutive letters from `first`, read both through the
    // accessors and through the physical layout the host sees.
    t.grid.normalize();
    var r: u16 = 0;
    while (r < t.rows) : (r += 1) {
        const want: u32 = first + r;
        try std.testing.expectEqual(want, t.grid.getCell(r, 0).char);
        try std.testing.expectEqual(want, t.grid.cells[@as(usize, r) * t.grid.stride].char);
    }
}

test "full-screen scrolls keep logical rows and normalize for the host" {
    var t = Terminal.init(4, 3);
    var c: u8 = 'a';
    while (c <= 'z') : (c += 1) {
        t.write(&.{c});
        if (c != 'z') t.write("\r\n");
    }
    try testExpectRowsLogical(&t, 'x');
    for (t.grid.dirty[0..t.rows]) |d| try std.testing.expectEqual(@as(u8, 1), d);
}

test "full-screen scrolls carry row identities and content dirtiness through normalization" {
    for ([_]u16{ 3, grid_mod.MAX_ROWS }) |rows| {
        var t = Terminal.init(4, rows);
        defer t.grid.deinit();
        var iteration: u16 = 0;
        while (iteration < 32) : (iteration += 1) {
            t.grid.clearDirty();
            t.grid.setCell(rows - 1, 0, Cell{ .char = 'A' + iteration });
            var ids: [grid_mod.MAX_ROWS]u32 = undefined;
            var chars: [grid_mod.MAX_ROWS]u32 = undefined;
            @memcpy(ids[0..rows], t.grid.row_ids[0..rows]);
            for (0..rows) |row| chars[row] = t.grid.getCell(@intCast(row), 0).char;
            const count = iteration % 3 + 1;
            t.grid.scrollUp(0, rows, count, Cell{});
            t.grid.normalize();
            for (0..rows) |row| {
                if (row + count < rows) {
                    try std.testing.expectEqual(ids[row + count], t.grid.row_ids[row]);
                    try std.testing.expectEqual(chars[row + count], t.grid.getCell(@intCast(row), 0).char);
                    try std.testing.expectEqual(@as(u8, if (row + count == rows - 1) 1 else 0), t.grid.dirty[row]);
                } else {
                    for (ids[0..rows]) |id| try std.testing.expect(id != t.grid.row_ids[row]);
                    try std.testing.expectEqual(@as(u32, ' '), t.grid.getCell(@intCast(row), 0).char);
                    try std.testing.expectEqual(@as(u8, 1), t.grid.dirty[row]);
                }
            }
        }
    }
}

test "scroll regions reverse index and line edits carry row identities and dirty flags" {
    const scenarios = [_]struct { sequence: []const u8, sources: [5]?usize }{
        .{ .sequence = "\x1b[2;4r\x1b[S", .sources = .{ 0, 2, 3, null, 4 } },
        .{ .sequence = "\x1b[2;4r\x1b[T", .sources = .{ 0, null, 1, 2, 4 } },
        .{ .sequence = "\x1b[2;4r\x1b[2;1H\x1b[L", .sources = .{ 0, null, 1, 2, 4 } },
        .{ .sequence = "\x1b[2;4r\x1b[2;1H\x1b[M", .sources = .{ 0, 2, 3, null, 4 } },
        .{ .sequence = "\x1b[2;4r\x1b[2;1H\x1bM", .sources = .{ 0, null, 1, 2, 4 } },
        .{ .sequence = "\x1b[2;4r\x1b[99S", .sources = .{ 0, null, null, null, 4 } },
        .{ .sequence = "\x1b[2;4r\x1b[99T", .sources = .{ 0, null, null, null, 4 } },
    };
    for (scenarios) |scenario| {
        var t = Terminal.init(4, 5);
        defer t.grid.deinit();
        t.write("A\r\nB\r\nC\r\nD\r\nE");
        const ids = t.grid.row_ids[0..5].*;
        t.grid.clearDirty();
        t.write("\x1b[3;1HX");
        t.write(scenario.sequence);
        for (scenario.sources, 0..) |source, row| {
            if (source) |original| {
                try std.testing.expectEqual(ids[original], t.grid.row_ids[row]);
                try std.testing.expectEqual(@as(u32, if (original == 2) 'X' else 'A' + @as(u32, @intCast(original))), t.grid.getCell(@intCast(row), 0).char);
                try std.testing.expectEqual(@as(u8, if (original == 2) 1 else 0), t.grid.dirty[row]);
            } else {
                for (ids) |id| try std.testing.expect(id != t.grid.row_ids[row]);
                try std.testing.expectEqual(@as(u32, ' '), t.grid.getCell(@intCast(row), 0).char);
                try std.testing.expectEqual(@as(u8, 1), t.grid.dirty[row]);
            }
        }
    }
}

test "row identities survive screen switches but not clearing and reset" {
    var t = Terminal.init(4, 3);
    defer t.grid.deinit();
    var alt = Grid.init(4, 3);
    defer alt.deinit();
    t.alt_grid = &alt;
    t.write("A\r\nB\r\nC");
    const primary_ids = t.grid.row_ids[0..3].*;
    t.grid.clearDirty();
    t.write("\x1b[?1049h");
    const alt_ids = t.grid.row_ids[0..3].*;
    for (alt_ids) |id| {
        for (primary_ids) |primary_id| try std.testing.expect(id != primary_id);
    }
    t.write("\x1b[?1049l");
    try std.testing.expectEqualSlices(u32, &primary_ids, t.grid.row_ids[0..3]);
    try std.testing.expectEqualSlices(u8, &.{ 1, 1, 1 }, t.grid.dirty[0..3]);
    t.write("\x1b[2;1H\x1b[K");
    try std.testing.expect(t.grid.row_ids[1] != primary_ids[1]);
    try std.testing.expectEqual(primary_ids[0], t.grid.row_ids[0]);
    t.write("\x1b[2J");
    const cleared_ids = t.grid.row_ids[0..3].*;
    for (cleared_ids) |id| {
        for (primary_ids) |primary_id| try std.testing.expect(id != primary_id);
        for (alt_ids) |alt_id| try std.testing.expect(id != alt_id);
    }
    t.write("\x1bc");
    for (t.grid.row_ids[0..3]) |id| {
        for (cleared_ids) |cleared_id| try std.testing.expect(id != cleared_id);
    }
}

test "resize preserves retained row identities and creates new identities for restored history" {
    const sb = try std.testing.allocator.create(Scrollback);
    defer std.testing.allocator.destroy(sb);
    sb.* = .{};
    defer sb.reset();
    var t = Terminal.init(4, 3);
    defer t.grid.deinit();
    var alt = Grid.init(4, 3);
    defer alt.deinit();
    t.scrollback = sb;
    t.alt_grid = &alt;
    t.write("A\r\nB\r\nC");
    const ids = t.grid.row_ids[0..3].*;
    t.resize(4, 2);
    try std.testing.expectEqual(ids[1], t.grid.row_ids[0]);
    try std.testing.expectEqual(ids[2], t.grid.row_ids[1]);
    t.resize(4, 3);
    try std.testing.expect(t.grid.row_ids[0] != ids[0]);
    try std.testing.expectEqual(@as(u32, 'A'), t.grid.getCell(0, 0).char);
    try std.testing.expectEqualSlices(u32, ids[1..], t.grid.row_ids[1..3]);
    const restored_ids = t.grid.row_ids[0..3].*;
    t.write("\x1b[?1049h");
    t.resize(40, 5);
    t.write("\x1b[?1049l");
    try std.testing.expectEqualSlices(u32, &restored_ids, t.grid.row_ids[0..3]);
    for (t.grid.row_ids[3..5]) |id| {
        try std.testing.expect(id != 0);
        for (restored_ids) |restored_id| try std.testing.expect(id != restored_id);
    }
    for (t.grid.dirty[0..5]) |dirty| try std.testing.expectEqual(@as(u8, 1), dirty);
}

test "a scroll region interleaved with full-screen scrolls" {
    var t = Terminal.init(4, 4);
    t.write("a\r\nb\r\nc\r\nd\r\ne\r\nf");
    // Rows c d e f; scroll only rows 2-3, then scroll the whole screen again.
    t.write("\x1b[2;3r\x1b[3;1H\nX\x1b[r\x1b[4;1H\ng");
    t.grid.normalize();
    try std.testing.expectEqual(@as(u32, 'X'), t.grid.getCell(1, 0).char);
    try std.testing.expectEqual(@as(u32, 'f'), t.grid.getCell(2, 0).char);
    try std.testing.expectEqual(@as(u32, 'g'), t.grid.getCell(3, 0).char);
    try std.testing.expectEqual(@as(u32, 'X'), t.grid.cells[1 * @as(usize, t.grid.stride)].char);
}

test "resize right after a scroll burst keeps content" {
    var t = Terminal.init(5, 3);
    t.write("a\r\nb\r\nc\r\nd\r\ne");
    t.resize(5, 6);
    t.grid.normalize();
    try std.testing.expectEqual(@as(u32, 'e'), t.grid.getCell(t.cursor_row, 0).char);
    try std.testing.expectEqual(@as(u32, 'e'), t.grid.cells[@as(usize, t.cursor_row) * t.grid.stride].char);
    t.resize(5, 2);
    t.grid.normalize();
    try std.testing.expectEqual(@as(u32, 'e'), t.grid.cells[@as(usize, t.cursor_row) * t.grid.stride].char);
}

test "alternate screen scrolls do not disturb the primary layout" {
    var t = Terminal.init(4, 3);
    var alt = Grid.init(4, 3);
    defer alt.deinit();
    t.alt_grid = &alt;
    t.write("a\r\nb\r\nc\r\nd");
    t.write("\x1b[?1049h1\r\n2\r\n3\r\n4\r\n5");
    t.write("\x1b[?1049l");
    try testExpectRowsLogical(&t, 'b');
}

test "resizing while the primary screen is hidden after scrolls" {
    var t = Terminal.init(4, 3);
    var alt = Grid.init(4, 3);
    defer alt.deinit();
    t.alt_grid = &alt;
    t.write("a\r\nb\r\nc\r\nd\r\ne\r\nf\r\ng\r\nh\x1b[?1049h");
    t.resize(4, 4);
    t.write("\x1b[?1049l");
    t.grid.normalize();
    try std.testing.expectEqual(@as(u32, 'h'), t.grid.getCell(t.cursor_row, 0).char);
}

test "entering the alternate screen after it scrolled and the terminal grew" {
    var t = Terminal.init(4, 3);
    var alt = Grid.init(4, 3);
    defer alt.deinit();
    t.alt_grid = &alt;
    t.write("\x1b[?1049h1\r\n2\r\n3\r\n4\r\n5\r\n6\r\n7\r\n8\x1b[?1049l");
    t.resize(4, 4);
    t.write("\x1b[?1049hX");
    t.grid.normalize();
    try std.testing.expectEqual(@as(u32, 'X'), t.grid.cells[0].char);
}

test "reflow keeps output below a cursor that sits above it" {
    const testing = std.testing;
    const sb = try testing.allocator.create(Scrollback);
    defer testing.allocator.destroy(sb);
    sb.* = .{};
    defer sb.reset();
    var t = Terminal.init(6, 3);
    t.scrollback = sb;
    t.write("abcdef\r\nghijkl\r\nmnopqr\x1b[H");

    t.resize(3, 3);
    var buf: [64]u8 = undefined;
    try testing.expectEqual(@as(u32, 3), sb.count);
    try testing.expectEqualStrings("jkl", testRowText(&t, 0, &buf));
    try testing.expectEqualStrings("pqr", testRowText(&t, 2, &buf));
    try testing.expectEqual(@as(u16, 0), t.cursor_row);

    t.resize(6, 3);
    try testing.expectEqual(@as(u32, 0), sb.count);
    try testing.expectEqualStrings("abcdef", testRowText(&t, 0, &buf));
    try testing.expectEqualStrings("ghijkl", testRowText(&t, 1, &buf));
    try testing.expectEqualStrings("mnopqr", testRowText(&t, 2, &buf));
    try testing.expect(t.cursor_row < t.rows);
}

test "reinitializing starts a fresh cluster at the home position" {
    var t = Terminal.init(10, 2);
    t.write("ABC");
    t.clusters.reset();
    t.reset(10, 2);
    t.write("\u{301}");
    try std.testing.expectEqual(@as(u32, 0x301), t.grid.getCell(0, 0).char);
    try std.testing.expectEqual(@as(u32, ' '), t.grid.getCell(0, 2).char);
    try std.testing.expectEqual(@as(u16, 1), t.cursor_col);
}

test "a cursor saved before a shrink is clamped when restored" {
    var t = Terminal.init(10, 10);
    var alt = Grid.init(10, 10);
    defer alt.deinit();
    t.alt_grid = &alt;
    t.write("\x1b[10;10H\x1b7");
    t.resize(10, 4);
    t.write("\x1b[?47h\x1b8x");
    try std.testing.expect(t.cursor_row < t.rows);
    try std.testing.expect(t.cursor_col < t.cols);
    try std.testing.expectEqual(@as(u32, 'x'), t.grid.getCell(3, 9).char);
}

test "reflow keeps spaces inside a wrapped line" {
    const testing = std.testing;
    const sb = try testing.allocator.create(Scrollback);
    defer testing.allocator.destroy(sb);
    sb.* = .{};
    defer sb.reset();
    var t = Terminal.init(10, 2);
    t.scrollback = sb;
    t.write("abc   defgh");
    t.resize(5, 2);
    t.resize(10, 2);
    var buf: [64]u8 = undefined;
    try testing.expectEqualStrings("abc   defg", testRowText(&t, 0, &buf));
    try testing.expectEqualStrings("h", testRowText(&t, 1, &buf));
}

test "reflow keeps a printed space before a wide glyph" {
    const testing = std.testing;
    const sb = try testing.allocator.create(Scrollback);
    defer testing.allocator.destroy(sb);
    sb.* = .{};
    defer sb.reset();
    var t = Terminal.init(5, 3);
    t.scrollback = sb;
    t.write("abcd \u{4e2d}X");
    t.resize(10, 3);
    var buf: [64]u8 = undefined;
    try testing.expectEqualStrings("abcd \u{4e2d}X", testRowText(&t, 0, &buf));
}

test "reflow drops only the padding a wide glyph left" {
    const testing = std.testing;
    const sb = try testing.allocator.create(Scrollback);
    defer testing.allocator.destroy(sb);
    sb.* = .{};
    defer sb.reset();
    var t = Terminal.init(5, 3);
    t.scrollback = sb;
    t.write("abcd\u{4e2d}X");
    t.resize(10, 3);
    var buf: [64]u8 = undefined;
    try testing.expectEqualStrings("abcd\u{4e2d}X", testRowText(&t, 0, &buf));
}

test "modifyOtherKeys level 2 state, query and reset" {
    const testing = std.testing;
    var t = Terminal.init(10, 2);
    t.write("\x1b[?4m");
    try testing.expectEqualStrings("\x1b[>4;0m", t.responsePtr()[0..t.responseLen()]);
    t.popResponse();
    t.write("\x1b[>4;2m");
    try testing.expect(t.modify_other_keys_2);
    t.write("\x1b[?4m");
    try testing.expectEqualStrings("\x1b[>4;2m", t.responsePtr()[0..t.responseLen()]);
    t.popResponse();
    // Level 1, a reset, another resource or disabling all leave level 2.
    for ([_][]const u8{ "\x1b[>4;1m", "\x1b[>4m", "\x1b[>1m", "\x1b[>4n" }) |seq| {
        t.write("\x1b[>4;2m");
        t.write(seq);
        try testing.expect(!t.modify_other_keys_2);
    }
    // Unknown resources and too many parameters are ignored.
    t.write("\x1b[>4;2m\x1b[>3m\x1b[>4;2;1m");
    try testing.expect(t.modify_other_keys_2);
    // RIS clears it.
    t.write("\x1bc");
    try testing.expect(!t.modify_other_keys_2);
}

test "mode 2031 reports dark and light theme changes" {
    var t = Terminal.init(10, 2);
    const expectResponse = struct {
        fn f(term: *Terminal, expected: []const u8) !void {
            try std.testing.expectEqualStrings(expected, term.responsePtr()[0..term.responseLen()]);
            term.popResponse();
        }
    }.f;
    // CSI ? 996 n answers with the current scheme whether or not 2031 is on.
    t.write("\x1b[?996n");
    try expectResponse(&t, "\x1b[?997;1n");
    t.setThemeColors(0x111111, 0xfafafa, true);
    t.write("\x1b[?996n");
    try expectResponse(&t, "\x1b[?997;2n");

    // Without the mode, a theme change sends nothing.
    t.setThemeColors(0xd4d4d4, 0x1e1e1e, true);
    try std.testing.expectEqual(@as(u8, 0), t.responseLen());

    t.write("\x1b[?2031h\x1b[?2031$p");
    try expectResponse(&t, "\x1b[?2031;1$y");
    t.setThemeColors(0x111111, 0xfafafa, true);
    try expectResponse(&t, "\x1b[?997;2n");
    // A new background on the same side is not a scheme change.
    t.setThemeColors(0x222222, 0xeeeeee, true);
    try std.testing.expectEqual(@as(u8, 0), t.responseLen());
    t.setThemeColors(0xd4d4d4, 0x101010, true);
    try expectResponse(&t, "\x1b[?997;1n");

    // A quiet update changes the scheme that queries report without a change report.
    t.setThemeColors(0x111111, 0xfafafa, false);
    try std.testing.expectEqual(@as(u8, 0), t.responseLen());
    t.write("\x1b[?996n");
    try expectResponse(&t, "\x1b[?997;2n");
    try std.testing.expectEqual(@as(u8, 0), t.responseLen());
    t.setThemeColors(0xd4d4d4, 0x101010, true);
    try expectResponse(&t, "\x1b[?997;1n");

    t.write("\x1b[?2031l");
    t.setThemeColors(0x111111, 0xfafafa, true);
    try std.testing.expectEqual(@as(u8, 0), t.responseLen());

    // Full reset turns the mode off.
    t.write("\x1b[?2031h\x1bc");
    t.setThemeColors(0xd4d4d4, 0x1e1e1e, true);
    try std.testing.expectEqual(@as(u8, 0), t.responseLen());
}

test "OSC 10 and 11 report the theme colors with the query's terminator" {
    var t = Terminal.init(10, 2);
    t.theme_fg = 0x112233;
    t.theme_bg = 0xfafafa;
    t.write("\x1b]10;?\x07");
    try std.testing.expectEqualStrings("\x1b]10;rgb:1111/2222/3333\x07", t.responsePtr()[0..t.responseLen()]);
    t.popResponse();
    t.write("\x1b]11;?\x1b\\");
    try std.testing.expectEqualStrings("\x1b]11;rgb:fafa/fafa/fafa\x1b\\", t.responsePtr()[0..t.responseLen()]);
    t.popResponse();
    // One OSC can query both, and setting a color is not answered.
    t.write("\x1b]10;?;?\x07\x1b]10;#ffffff\x07");
    try std.testing.expectEqualStrings("\x1b]10;rgb:1111/2222/3333\x07", t.responsePtr()[0..t.responseLen()]);
    t.popResponse();
    try std.testing.expectEqualStrings("\x1b]11;rgb:fafa/fafa/fafa\x07", t.responsePtr()[0..t.responseLen()]);
    t.popResponse();
    // Setting a color is not answered.
    try std.testing.expectEqual(@as(u8, 0), t.responseLen());
}

test "OSC 11 pins the background, answers queries with it, and OSC 111 restores the theme" {
    var t = Terminal.init(10, 2);
    t.theme_fg = 0x112233;
    t.theme_bg = 0x1e1e1e;
    try std.testing.expectEqual(@as(?u32, null), t.colorOverride(11));
    t.write("\x1b]11;rgb:2626/2626/2626\x07");
    try std.testing.expectEqual(@as(?u32, 0x262626), t.colorOverride(11));
    try std.testing.expectEqual(@as(u8, 0), t.responseLen());
    // A query reports the pinned color, not the theme.
    t.write("\x1b]11;?\x07");
    try std.testing.expectEqualStrings("\x1b]11;rgb:2626/2626/2626\x07", t.responsePtr()[0..t.responseLen()]);
    t.popResponse();
    // OSC 111 drops the override, so the theme answers again.
    t.write("\x1b]111\x07\x1b]11;?\x07");
    try std.testing.expectEqual(@as(?u32, null), t.colorOverride(11));
    try std.testing.expectEqualStrings("\x1b]11;rgb:1e1e/1e1e/1e1e\x07", t.responsePtr()[0..t.responseLen()]);
    t.popResponse();
}

test "OSC 10 and 12 pin colors and OSC 110 and 112 drop them" {
    var t = Terminal.init(10, 2);
    t.write("\x1b]10;#0a0b0c\x07\x1b]12;rgb:f/0/0\x07");
    try std.testing.expectEqual(@as(?u32, 0x0a0b0c), t.colorOverride(10));
    try std.testing.expectEqual(@as(?u32, 0xff0000), t.colorOverride(12));
    t.write("\x1b]110\x07\x1b]112\x07");
    try std.testing.expectEqual(@as(?u32, null), t.colorOverride(10));
    try std.testing.expectEqual(@as(?u32, null), t.colorOverride(12));
}

test "OSC 110, 111 and 112 resets take an empty parameter and answer a query" {
    var t = Terminal.init(10, 2);
    t.theme_fg = 0x112233;
    t.theme_bg = 0x1e1e1e;
    t.write("\x1b]10;#0a0b0c\x07\x1b]11;rgb:2626/2626/2626\x07\x1b]12;rgb:f/0/0\x07");
    try std.testing.expectEqual(@as(?u32, 0x0a0b0c), t.colorOverride(10));
    try std.testing.expectEqual(@as(?u32, 0x262626), t.colorOverride(11));
    try std.testing.expectEqual(@as(?u32, 0xff0000), t.colorOverride(12));

    // `ESC ] 111 ; BEL` carries an empty parameter and still resets, as do
    // the other two and their bare forms.
    t.write("\x1b]111;\x07");
    try std.testing.expectEqual(@as(?u32, null), t.colorOverride(11));
    t.write("\x1b]110;\x07\x1b]112;\x07");
    try std.testing.expectEqual(@as(?u32, null), t.colorOverride(10));
    try std.testing.expectEqual(@as(?u32, null), t.colorOverride(12));
    try std.testing.expectEqual(@as(u8, 0), t.responseLen());

    // The reset form answers a `?` with the color showing at that point, like
    // the OSC 11 query, and leaves the override for a later parameter to drop.
    t.write("\x1b]11;rgb:2626/2626/2626\x07\x1b]111;?\x07");
    try std.testing.expectEqualStrings("\x1b]11;rgb:2626/2626/2626\x07", t.responsePtr()[0..t.responseLen()]);
    t.popResponse();
    try std.testing.expectEqual(@as(?u32, 0x262626), t.colorOverride(11));
    try std.testing.expectEqual(@as(u8, 0), t.responseLen());
}

test "unreadable OSC colors keep the override and RIS drops it" {
    var t = Terminal.init(10, 2);
    t.write("\x1b]11;rgb:zz/x/1\x07\x1b]11;not-a-color\x07\x1b]11;#12345\x07");
    try std.testing.expectEqual(@as(?u32, null), t.colorOverride(11));
    t.write("\x1b]11;#262626\x07");
    try std.testing.expectEqual(@as(?u32, 0x262626), t.colorOverride(11));
    t.write("\x1bc");
    try std.testing.expectEqual(@as(?u32, null), t.colorOverride(11));
}

test "reflow keeps a character written over wide-glyph padding" {
    const testing = std.testing;
    const sb = try testing.allocator.create(Scrollback);
    defer testing.allocator.destroy(sb);
    sb.* = .{};
    defer sb.reset();
    var t = Terminal.init(5, 3);
    t.scrollback = sb;
    t.write("abcd\u{4e2d}X");
    t.write("\x1b[1;5HZ");
    t.resize(10, 3);
    var buf: [64]u8 = undefined;
    try testing.expectEqualStrings("abcdZ\u{4e2d}X", testRowText(&t, 0, &buf));
}

test "inserting characters over wide-glyph padding ends the wrap without loss" {
    const testing = std.testing;
    const sb = try testing.allocator.create(Scrollback);
    defer testing.allocator.destroy(sb);
    sb.* = .{};
    defer sb.reset();
    var t = Terminal.init(5, 3);
    t.scrollback = sb;
    t.write("abcd\u{4e2d}X");
    // Inserting a blank pushes the padding off the end and ends the wrap.
    t.write("\x1b[1;1H\x1b[@");
    t.resize(10, 3);
    var buf: [64]u8 = undefined;
    try testing.expectEqualStrings(" abcd", testRowText(&t, 0, &buf));
    try testing.expectEqualStrings("\u{4e2d}X", testRowText(&t, 1, &buf));
}
