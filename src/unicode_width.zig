const std = @import("std");
const table = @import("unicode_width_table.zig");

/// Every codepoint below this is narrow, so callers can skip the table search.
pub const first_wide: u21 = table.wide_ranges[0][0];

/// Return the terminal display width for a single Unicode codepoint.
///
/// This intentionally handles single-codepoint width only. Grapheme clusters
/// that combine multiple codepoints still require a fuller Unicode renderer,
/// so combining marks and joiners each report width 1 rather than 0.
pub fn displayWidth(codepoint: u21) u8 {
    if (isWide(codepoint)) return 2;
    return 1;
}

/// True when East_Asian_Width is W or F. The ranges come from the Unicode
/// Character Database via scripts/gen-unicode-width.mjs. Block-sized
/// approximations classify assigned narrow characters as wide.
pub fn isWide(codepoint: u21) bool {
    var low: usize = 0;
    var high: usize = table.wide_ranges.len;
    while (low < high) {
        const mid = low + (high - low) / 2;
        const range = table.wide_ranges[mid];
        if (codepoint < range[0]) {
            high = mid;
        } else if (codepoint > range[1]) {
            low = mid + 1;
        } else {
            return true;
        }
    }
    return false;
}

test "Unicode width classifies narrow and wide codepoints" {
    try std.testing.expectEqual(@as(u8, 1), displayWidth('A'));
    try std.testing.expectEqual(@as(u8, 2), displayWidth(0x4E2D));
    try std.testing.expectEqual(@as(u8, 2), displayWidth(0xFF21));
    try std.testing.expectEqual(@as(u8, 2), displayWidth(0x1F4C1));
}

test "Unicode width follows East_Asian_Width rather than whole blocks" {
    // Unassigned inside Hiragana. Not in any W/F range and not in a block
    // that defaults to W, so it is narrow.
    try std.testing.expectEqual(@as(u8, 1), displayWidth(0x3040));
    // Assigned neighbours in the same block stay wide.
    try std.testing.expectEqual(@as(u8, 2), displayWidth(0x3041));
    try std.testing.expectEqual(@as(u8, 2), displayWidth(0x303E));

    // Symbol blocks a block-sized range swept up. Unicode calls these narrow.
    try std.testing.expectEqual(@as(u8, 1), displayWidth(0x1F100)); // enclosed alphanumeric
    try std.testing.expectEqual(@as(u8, 1), displayWidth(0x1F030)); // domino tile
    try std.testing.expectEqual(@as(u8, 1), displayWidth(0x1F700)); // alchemical symbol
    try std.testing.expectEqual(@as(u8, 1), displayWidth(0x1F810)); // arrow

    // Unassigned inside a block documented as defaulting to W stays wide.
    try std.testing.expectEqual(@as(u8, 2), displayWidth(0x4DBF));

    // Emoji that are genuinely wide.
    try std.testing.expectEqual(@as(u8, 2), displayWidth(0x1F600));
    try std.testing.expectEqual(@as(u8, 2), displayWidth(0x1F926));

    // Boundaries of the first range.
    try std.testing.expectEqual(@as(u8, 1), displayWidth(0x10FF));
    try std.testing.expectEqual(@as(u8, 2), displayWidth(0x1100));
    try std.testing.expectEqual(@as(u8, 2), displayWidth(0x115F));
    try std.testing.expectEqual(@as(u8, 1), displayWidth(0x1160));
}

test "wide ranges are sorted, disjoint and agree with a linear scan" {
    try std.testing.expect(table.wide_ranges.len > 0);
    try std.testing.expect(table.wide_ranges[table.wide_ranges.len - 1][1] <= 0x10FFFF);
    var i: usize = 0;
    while (i < table.wide_ranges.len) : (i += 1) {
        try std.testing.expect(table.wide_ranges[i][0] <= table.wide_ranges[i][1]);
        if (i > 0) try std.testing.expect(table.wide_ranges[i][0] > table.wide_ranges[i - 1][1]);
    }
    var index: usize = 0;
    var cp: u21 = 0;
    while (cp <= 0x10FFFF) : (cp += 1) {
        while (index < table.wide_ranges.len and cp > table.wide_ranges[index][1]) index += 1;
        const expected = index < table.wide_ranges.len and cp >= table.wide_ranges[index][0];
        if (isWide(cp) != expected) return error.TestUnexpectedResult;
        const want: u8 = if (expected) 2 else 1;
        if (displayWidth(cp) != want) return error.TestUnexpectedResult;
    }
}

test "printable ASCII and box drawing are single-width" {
    for (0x20..0x7F) |cp| try std.testing.expectEqual(@as(u8, 1), displayWidth(@intCast(cp)));
    for (0x2500..0x25A0) |cp| {
        try std.testing.expect(!isWide(@intCast(cp)));
        try std.testing.expectEqual(@as(u8, 1), displayWidth(@intCast(cp)));
    }
}
