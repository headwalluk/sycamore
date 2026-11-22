import { describe, expect, it } from "vitest";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";

/**
 * Doctor must survive the config it diagnoses (M57). `src/config/index.ts`
 * validates sycamore.toml when it's imported and throws, and the logger
 * imports it, so if either is reachable from doctor's entry point, doctor
 * dies on exactly the configs it exists to diagnose. Type-only imports are
 * erased at runtime and don't count.
 */

const SRC = resolve("src");
const ENTRY = join(SRC, "cli/doctor-entry.ts");
const FORBIDDEN = [join(SRC, "config/index.ts"), join(SRC, "lib/log.ts")];

const RUNTIME_IMPORT = /^\s*(?:import|export)\s(?!type\s)[^;]*?from\s+["'](\.[^"']+)["']/gms;

function runtimeImports(file: string): string[] {
  const text = readFileSync(file, "utf-8");
  const targets: string[] = [];
  for (const match of text.matchAll(RUNTIME_IMPORT)) {
    const spec = match[1] ?? "";
    const target = resolve(dirname(file), spec).replace(/\.js$/, ".ts");
    if (existsSync(target)) targets.push(target);
  }
  return targets;
}

/** The import chain from `entry` to a forbidden module, or null if there isn't one. */
function forbiddenRoute(entry: string): string[] | null {
  const stack: { file: string; route: string[] }[] = [{ file: entry, route: [entry] }];
  const seen = new Set<string>();
  while (stack.length > 0) {
    const next = stack.pop();
    if (!next) break;
    if (FORBIDDEN.includes(next.file)) return next.route;
    if (seen.has(next.file)) continue;
    seen.add(next.file);
    for (const target of runtimeImports(next.file)) {
      stack.push({ file: target, route: [...next.route, target] });
    }
  }
  return null;
}

describe("doctor's imports", () => {
  it("never reach the config module or the logger", () => {
    const route = forbiddenRoute(ENTRY);
    expect(route?.map((file) => relative(SRC, file)) ?? null).toBeNull();
  });

  it("hold for the other config-free entries, init and provider", () => {
    // Both run before the config is known to load (see bin/sycamore).
    for (const entry of ["cli/init-entry.ts", "cli/provider-entry.ts"]) {
      const route = forbiddenRoute(join(SRC, entry));
      expect(route?.map((file) => relative(SRC, file)) ?? null, entry).toBeNull();
    }
  });

  it("would catch a module that does", () => {
    // The scanner itself: the full CLI entry does reach the config module.
    expect(forbiddenRoute(join(SRC, "cli/index.ts"))).not.toBeNull();
  });
});
