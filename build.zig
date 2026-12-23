const std = @import("std");

pub fn build(b: *std.Build) void {
    const optimize = b.standardOptimizeOption(.{});
    // The shipped wasm uses simd128, so builds match it by default; hosts that
    // cannot compile v128 pass -Dsimd=false.
    const simd = b.option(bool, "simd", "Enable the wasm32 simd128 feature") orelse true;

    var target_query: std.Target.Query = .{
        .cpu_arch = .wasm32,
        .os_tag = .freestanding,
    };
    if (simd) target_query.cpu_features_add = std.Target.wasm.featureSet(&.{.simd128});

    const wasm = b.addExecutable(.{
        .name = "wterm",
        .root_module = b.createModule(.{
            .root_source_file = b.path("src/wasm_api.zig"),
            .target = b.resolveTargetQuery(target_query),
            .optimize = optimize,
            .strip = optimize != .Debug,
        }),
    });

    wasm.entry = .disabled;
    wasm.rdynamic = true;

    b.installArtifact(wasm);

    // Also install into web/ so the demo page can load it directly
    const copy_to_web = b.addInstallArtifact(wasm, .{
        .dest_dir = .{ .override = .{ .custom = "../web" } },
    });
    b.getInstallStep().dependOn(&copy_to_web.step);

    const tests = b.addTest(.{
        .root_module = b.createModule(.{
            .root_source_file = b.path("src/terminal.zig"),
            .target = b.standardTargetOptions(.{}),
        }),
    });

    const run_tests = b.addRunArtifact(tests);
    const test_step = b.step("test", "Run unit tests");
    test_step.dependOn(&run_tests.step);
}
