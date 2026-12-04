import { describe, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { basename, join } from "node:path";
import { fileURLToPath } from "node:url";

const packageRoot = fileURLToPath(new URL("../..", import.meta.url));

/** Modules loaded by the published worker entry point. */
const workerModules = [
  "core-worker",
  "worker-protocol",
  "wasm-bridge",
  "wasm-loading",
  "wasm-inline",
];

/** The build embeds the generated wasm module, so make sure it exists. */
function ensureGeneratedSources(): void {
  const generated = join(packageRoot, "src", "wasm-inline.ts");
  if (!existsSync(generated))
    execFileSync(
      process.execPath,
      [join(packageRoot, "scripts", "inline-wasm.js")],
      {
        cwd: packageRoot,
      },
    );
}

/**
 * Compiles the package the way `pnpm build` does, into a throwaway directory
 * beside `dist` so the emitted maps keep the published `../src` references.
 */
function compileToTemporaryDirectory(): string {
  ensureGeneratedSources();
  const outDir = mkdtempSync(join(packageRoot, ".source-maps-"));
  execFileSync(
    join(packageRoot, "node_modules", ".bin", "tsc"),
    ["--project", join(packageRoot, "tsconfig.json"), "--outDir", outDir],
    { cwd: packageRoot, stdio: "pipe" },
  );
  return outDir;
}

describe("published source maps", () => {
  it("embeds the TypeScript sources for every worker module", () => {
    const outDir = compileToTemporaryDirectory();
    try {
      for (const module of workerModules) {
        const map = JSON.parse(
          readFileSync(join(outDir, `${module}.js.map`), "utf8"),
        ) as { sources: string[]; sourcesContent?: (string | null)[] };

        expect(map.sources, module).toEqual([`../src/${module}.ts`]);
        expect(map.sourcesContent, module).toBeDefined();
        expect(map.sourcesContent, module).toHaveLength(map.sources.length);
        for (const [index, source] of map.sources.entries()) {
          const original = readFileSync(
            join(packageRoot, "src", basename(source)),
            "utf8",
          );
          expect(map.sourcesContent?.[index], `${module}: ${source}`).toBe(
            original,
          );
        }
      }
    } finally {
      rmSync(outDir, { recursive: true, force: true });
    }
  }, 120_000);
});
