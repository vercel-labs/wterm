import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

// Exercise the build driver's failure and ownership boundaries without a
// network or compiler. CI separately rebuilds the real pinned dependency.
function fixture(t) {
  const root = mkdtempSync("/tmp/wterm-ghostty-script-test-");
  t.after(() => rmSync(root, { recursive: true, force: true }));
  for (const dir of ["scripts", "zig", "wasm", "patches", "shared-cache"])
    mkdirSync(join(root, dir));
  for (const name of ["build-wasm.sh", "zig-toolchain.sh"])
    copyFileSync(new URL(name, import.meta.url), join(root, "scripts", name));
  writeFileSync(
    join(root, "scripts/apply-wasm-patch.py"),
    [
      "import os, sys",
      "if os.environ.get('WTERM_TEST_WASM_PATCH_FAIL') == '1':",
      "    sys.stderr.write('fingerprint mismatch\\n')",
      "    sys.exit(1)",
      "out = sys.argv[sys.argv.index('--output') + 1]",
      "suffix = os.environ.get('WTERM_TEST_WASM_PATCH_SUFFIX', '')",
      "if suffix:",
      "    with open(out, 'ab') as f:",
      "        f.write(suffix.encode('utf-8'))",
      "",
    ].join("\n"),
  );
  writeFileSync(
    join(root, "zig/build.zig.zon"),
    '.{ .dependencies = .{ .ghostty = .{ .url = "https://example.invalid/ghostty.tar.gz", .hash = "ghostty-fixture-hash" }, }, }',
  );
  writeFileSync(
    join(root, "shared-cache/sentinel"),
    "leave shared caches alone",
  );
  writeFileSync(join(root, "wasm/ghostty-vt.wasm"), "committed artifact");
  writeFileSync(
    join(root, "scripts/patch-ghostty-wasm.sh"),
    '#!/bin/bash\nset -eu\nif [[ "${WTERM_TEST_UNSTABLE_PATCH:-}" == 1 ]]; then echo patch >> "$1/patched"; else echo patch > "$1/patched"; fi\n',
  );
  const fakeZig = join(root, "fake zig.mjs");
  writeFileSync(
    fakeZig,
    `#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
const args = process.argv.slice(2);
const option = name => args[args.indexOf(name) + 1];
fs.appendFileSync(process.env.WTERM_TEST_LOG, JSON.stringify(args) + '\\n');
if (args[0] === 'version') {
  console.log(process.env.WTERM_TEST_VERSION || '0.15.2');
} else if (args[0] === 'fetch') {
  const cache = option('--global-cache-dir');
  fs.mkdirSync(path.join(cache, 'p/ghostty-fixture-hash'), { recursive: true });
  console.log(process.env.WTERM_TEST_HASH || 'ghostty-fixture-hash');
} else if (args[0] === 'build') {
  if (process.env.WTERM_TEST_BUILD_FAIL) process.exit(2);
  const output = path.join(option('--prefix'), 'bin');
  fs.mkdirSync(output, { recursive: true });
  fs.writeFileSync(path.join(output, 'ghostty-vt.wasm'), process.env.WTERM_TEST_ARTIFACT || 'committed artifact');
} else { throw new Error('Unexpected compiler invocation'); }
`,
    { mode: 0o755 },
  );
  const log = join(root, "commands.jsonl");
  const run = (args = [], env = {}) =>
    spawnSync("bash", [join(root, "scripts/build-wasm.sh"), ...args], {
      cwd: root,
      env: {
        ...process.env,
        WTERM_GHOSTTY_ZIG: fakeZig,
        WTERM_TEST_LOG: log,
        ZIG_GLOBAL_CACHE_DIR: join(root, "shared-cache"),
        ZIG_LOCAL_CACHE_DIR: join(root, "shared-cache"),
        ...env,
      },
      encoding: "utf8",
    });
  const commands = () =>
    existsSync(log)
      ? readFileSync(log, "utf8").trim().split("\n").map(JSON.parse)
      : [];
  const artifact = () =>
    readFileSync(join(root, "wasm/ghostty-vt.wasm"), "utf8");
  const checkCleanup = () => {
    const fetch = commands().find((args) => args[0] === "fetch");
    if (fetch) {
      const cache = fetch[fetch.indexOf("--global-cache-dir") + 1];
      assert.match(cache, /^\/tmp\/wterm-ghostty-build\./);
      assert.equal(
        existsSync(cache),
        false,
        "owned cache must be removed on success and failure",
      );
    }
    assert.equal(
      readFileSync(join(root, "shared-cache/sentinel"), "utf8"),
      "leave shared caches alone",
    );
    assert.equal(existsSync(join(root, "zig/.zig-cache")), false);
    assert.equal(existsSync(join(root, "zig/zig-out")), false);
  };
  return { root, run, commands, artifact, checkCleanup };
}

test("check mode builds in isolation, leaves the artifact alone, and removes its cache", (t) => {
  const f = fixture(t);
  const result = f.run(["--check"]);
  assert.equal(result.status, 0, result.stderr + result.stdout);
  assert.equal(f.artifact(), "committed artifact");
  assert.match(result.stdout, /matches the committed artifact byte for byte/);
  f.checkCleanup();
});

test("artifact drift fails without overwriting the committed binary", (t) => {
  const f = fixture(t);
  const result = f.run(["--check"], { WTERM_TEST_ARTIFACT: "different build" });
  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stderr, /does not match/);
  assert.equal(f.artifact(), "committed artifact");
  f.checkCleanup();
});

test("rebuild mode replaces the binary only after a successful build", (t) => {
  const f = fixture(t);
  const result = f.run([], { WTERM_TEST_ARTIFACT: "new build" });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(f.artifact(), "new build");
  f.checkCleanup();
});

test("a compiler failure preserves the binary and cleans temporary files", (t) => {
  const f = fixture(t);
  const result = f.run([], { WTERM_TEST_BUILD_FAIL: "1" });
  assert.equal(result.status, 2, result.stderr);
  assert.equal(f.artifact(), "committed artifact");
  f.checkCleanup();
});

test("a wrong compiler version fails before fetching dependencies", (t) => {
  const f = fixture(t);
  const result = f.run(["--check"], { WTERM_TEST_VERSION: "0.15.1" });
  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stderr, /Expected Zig 0.15.2, got 0.15.1/);
  assert.deepEqual(f.commands(), [["version"]]);
  assert.equal(f.artifact(), "committed artifact");
});

test("a dependency hash mismatch fails before patching or compiling", (t) => {
  const f = fixture(t);
  const result = f.run(["--check"], { WTERM_TEST_HASH: "wrong-source" });
  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stderr, /dependency hash mismatch/);
  assert.equal(
    f.commands().some((args) => args[0] === "build"),
    false,
  );
  assert.equal(f.artifact(), "committed artifact");
  f.checkCleanup();
});

test("patches that change on their second application fail before compiling", (t) => {
  const f = fixture(t);
  const result = f.run(["--check"], { WTERM_TEST_UNSTABLE_PATCH: "1" });
  assert.equal(result.status, 1, result.stderr);
  assert.equal(
    f.commands().some((args) => args[0] === "build"),
    false,
  );
  assert.equal(f.artifact(), "committed artifact");
  f.checkCleanup();
});

test("unknown options fail before invoking a compiler", (t) => {
  const f = fixture(t);
  const result = f.run(["--unknown"]);
  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stderr, /Usage:/);
  assert.deepEqual(f.commands(), []);
});

test("separate invocations cannot reuse patched dependency or compiler caches", (t) => {
  const f = fixture(t);
  for (let i = 0; i < 2; i++) {
    const result = f.run(["--check"]);
    assert.equal(result.status, 0, result.stderr);
  }
  const caches = f
    .commands()
    .filter((args) => args[0] === "fetch")
    .map((args) => args[args.indexOf("--global-cache-dir") + 1]);
  assert.equal(new Set(caches).size, 2);
  for (const cache of caches) assert.equal(existsSync(cache), false);
  f.checkCleanup();
});

test("wasm patch failure preserves the committed binary and cleans temporary files", (t) => {
  const f = fixture(t);
  const result = f.run([], {
    WTERM_TEST_ARTIFACT: "new build",
    WTERM_TEST_WASM_PATCH_FAIL: "1",
  });
  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stderr, /fingerprint mismatch/);
  assert.equal(f.artifact(), "committed artifact");
  f.checkCleanup();
});

test("rebuild mode applies the wasm patch step before writing the artifact", (t) => {
  const f = fixture(t);
  const result = f.run([], {
    WTERM_TEST_ARTIFACT: "raw-build",
    WTERM_TEST_WASM_PATCH_SUFFIX: "+patched",
  });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(f.artifact(), "raw-build+patched");
  f.checkCleanup();
});

test("apply-wasm-patch.py matches uniquely, relocates padded5 fallback calls, and fails closed on mismatch or re-application", (t) => {
  const dir = mkdtempSync("/tmp/wterm-ghostty-patch-unit-");
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const uleb = (n) => {
    const out = [];
    let v = n >>> 0;
    do {
      let b = v & 0x7f;
      v >>>= 7;
      if (v) b |= 0x80;
      out.push(b);
    } while (v);
    return out;
  };
  const sec = (id, payload) => [id, ...uleb(payload.length), ...payload];
  const makeModule = (bodies) => {
    // Type 0: (i32, i32) -> (i32); 1 imported func env.log (i32, i32) -> (i32)
    const typeSec = sec(1, [0x01, 0x60, 0x02, 0x7f, 0x7f, 0x01, 0x7f]);
    const impName = [...Buffer.from("env")];
    const fieldName = [...Buffer.from("log")];
    const impSec = sec(2, [
      0x01,
      impName.length,
      ...impName,
      fieldName.length,
      ...fieldName,
      0x00,
      0x00,
    ]);
    const funcSec = sec(3, [...uleb(bodies.length), ...bodies.map(() => 0x00)]);
    const expName = [...Buffer.from("target")];
    // Defined func 0 has func index 1 (after 1 imported func)
    const expSec = sec(7, [0x01, expName.length, ...expName, 0x00, 0x01]);
    const memSec = sec(5, [0x01, 0x00, 0x01]);
    const codePayload = [...uleb(bodies.length)];
    for (const b of bodies) codePayload.push(...uleb(b.length), ...b);
    const codeSec = sec(10, codePayload);
    return Uint8Array.from([
      0x00,
      0x61,
      0x73,
      0x6d,
      0x01,
      0x00,
      0x00,
      0x00,
      ...typeSec,
      ...impSec,
      ...funcSec,
      ...memSec,
      ...expSec,
      ...codeSec,
    ]);
  };

  // Original target body: loads offset 24, returns local0 + local1 + 100
  const origTargetBody = [
    0x00,
    0x20,
    0x00,
    0x28,
    0x02,
    0x18,
    0x1a, // i32.load offset=24; drop
    0x20,
    0x00,
    0x20,
    0x01,
    0x6a,
    0x41,
    0xe4,
    0x00,
    0x6a, // a + b + 100
    0x0b,
  ];
  const helperBody = [0x00, 0x20, 0x00, 0x0b];

  const patchesDir = join(dir, "patches");
  mkdirSync(patchesDir);
  writeFileSync(
    join(patchesDir, "terminal-print.fingerprint.json"),
    JSON.stringify({
      schema: "zerolang-wasm-fingerprint-v1",
      params: ["i32", "i32"],
      results: ["i32"],
      minInsns: 5,
      maxInsns: 32,
      requiredMemOffsets: [{ mnemonic: "i32.load", offset: 24 }],
    }),
  );
  // Replacement fast-path: if local1 == 0 return 7, else call fallback (placeholder 909 padded5)
  writeFileSync(
    join(patchesDir, "terminal-print.hex"),
    [
      "00",
      "20 01 45 04 40 41 07 0f 0b",
      "20 00 20 01 10 8d 87 80 80 00 0b",
    ].join("\n"),
  );

  const scriptPath = new URL("apply-wasm-patch.py", import.meta.url).pathname;
  const modPath = join(dir, "mod.wasm");
  const outPath = join(dir, "patched.wasm");
  writeFileSync(modPath, makeModule([origTargetBody, helperBody]));

  // 1. Unique match succeeds and relocates fallback call 909 -> func index 3 (1 import + 2 defs)
  const okRes = spawnSync(
    "python3",
    [
      scriptPath,
      "--wasm",
      modPath,
      "--patches-dir",
      patchesDir,
      "--output",
      outPath,
    ],
    { encoding: "utf8" },
  );
  assert.equal(okRes.status, 0, okRes.stderr + okRes.stdout);
  assert.match(okRes.stdout, /func\[1\].*fallback=func\[3\]/);

  // Validate and instantiate the patched module in V8
  const patchedBytes = readFileSync(outPath);
  const inst = new WebAssembly.Instance(new WebAssembly.Module(patchedBytes), {
    env: { log: () => 0 },
  });
  assert.equal(inst.exports.target(0, 0), 7, "fast path must return 7");
  assert.equal(
    inst.exports.target(4, 5),
    109,
    "fallback path must invoke original body",
  );

  // 2. Re-applying to an already-patched binary fails closed
  const secondRes = spawnSync(
    "python3",
    [
      scriptPath,
      "--wasm",
      outPath,
      "--patches-dir",
      patchesDir,
      "--output",
      join(dir, "second.wasm"),
    ],
    { encoding: "utf8" },
  );
  assert.equal(secondRes.status, 1);
  assert.match(secondRes.stderr, /already contains the patched body/);

  // 3. Module with no matching function fails closed
  const missPath = join(dir, "miss.wasm");
  writeFileSync(missPath, makeModule([helperBody]));
  const missRes = spawnSync(
    "python3",
    [
      scriptPath,
      "--wasm",
      missPath,
      "--patches-dir",
      patchesDir,
      "--output",
      join(dir, "miss-out.wasm"),
    ],
    { encoding: "utf8" },
  );
  assert.equal(missRes.status, 1);
  assert.match(missRes.stderr, /matched 0 functions/);

  // 4. Ambiguous module with two matching bodies fails closed
  const dupPath = join(dir, "dup.wasm");
  writeFileSync(dupPath, makeModule([origTargetBody, origTargetBody]));
  const dupRes = spawnSync(
    "python3",
    [
      scriptPath,
      "--wasm",
      dupPath,
      "--patches-dir",
      patchesDir,
      "--output",
      join(dir, "dup-out.wasm"),
    ],
    { encoding: "utf8" },
  );
  assert.equal(dupRes.status, 1);
  assert.match(dupRes.stderr, /matched multiple functions/);
});
