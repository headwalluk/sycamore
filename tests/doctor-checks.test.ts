import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { DEV_PRINCIPAL } from "../src/constants.js";
import {
  exposureResults,
  pendingMigrations,
  shippedMigrations,
} from "../src/doctor/checks/database.js";
import { avatarResults, principalResults, soulResults } from "../src/doctor/checks/identity.js";
import { readTomlState } from "../src/doctor/context.js";
import type { DoctorContext } from "../src/doctor/types.js";
import { resolveDirectories } from "../src/directories.js";
import { describeUnfinishedSoul, findSoulPlaceholders } from "../src/lib/soul-placeholders.js";
import {
  aliasResults,
  configuredProviders,
  resolveAliasTarget,
  satisfiesMinimum,
} from "../src/doctor/checks/runtime.js";

function lines(results: { status: string; message: string }[]): string[] {
  return results.map((result) => `${result.status}: ${result.message}`);
}

describe("runtime checks", () => {
  it("compares a Node version against a >= range", () => {
    expect(satisfiesMinimum("24.14.1", ">=22.12.0")).toBe(true);
    expect(satisfiesMinimum("22.12.0", ">=22.12.0")).toBe(true);
    expect(satisfiesMinimum("22.11.9", ">=22.12.0")).toBe(false);
    expect(satisfiesMinimum("20.0.0", "")).toBe(true);
  });

  it("follows aliases to a provider/model, and gives up on a loop", () => {
    const aliases = {
      default: "chat",
      chat: { model: "anthropic/claude-haiku-5-5" },
      a: "b",
      b: "a",
    };
    expect(resolveAliasTarget(aliases, "default")).toBe("anthropic/claude-haiku-5-5");
    expect(resolveAliasTarget(aliases, "a")).toBeNull();
    expect(resolveAliasTarget(aliases, "missing")).toBeNull();
  });

  it("counts a built-in provider with a key and a local one with a base_url", () => {
    const providers = configuredProviders({
      anthropic: { api_key: "sk-ant" },
      openrouter: { api_key: "  " },
      local: { base_url: "http://box:11434" },
      halfdone: {},
    });
    expect([...providers].sort()).toEqual(["anthropic", "local"]);
  });

  it("names an alias whose provider isn't configured", () => {
    const results = aliasResults({
      aliases: { fast: "openrouter/google/gemini-3.8-flash", chat: "anthropic/claude-haiku-5-5" },
      providers: { anthropic: { api_key: "sk-ant" } },
    });
    expect(lines(results)).toEqual([
      "error: alias fast uses openrouter/google/gemini-3.8-flash, but provider openrouter isn't configured",
    ]);
  });

  it("checks the built-in aliases need Anthropic when there are no [aliases]", () => {
    expect(lines(aliasResults({ providers: {} }))[0]).toMatch(
      /^error: no \[aliases\].*need Anthropic/,
    );
    expect(lines(aliasResults({ providers: { anthropic: { api_key: "k" } } }))[0]).toMatch(/^ok:/);
  });
});

describe("database and identity checks", () => {
  let dir: string;
  let dbPath: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "sycamore-doctor-db-"));
    dbPath = join(dir, "sycamore.sqlite");
    const db = new Database(dbPath);
    db.exec(`
      CREATE TABLE knex_migrations (id INTEGER PRIMARY KEY, name TEXT);
      INSERT INTO knex_migrations (name) VALUES ('20260101000000_first.js'), ('20260102000000_second.ts');
      CREATE TABLE principals (id TEXT PRIMARY KEY, display_name TEXT);
      CREATE TABLE contacts (id TEXT PRIMARY KEY, slug TEXT, principal_id TEXT);
    `);
    db.close();
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it("finds migrations not yet applied, ignoring .ts versus .js", () => {
    const shipped = ["20260101000000_first", "20260102000000_second", "20260103000000_third"];
    expect(pendingMigrations(dbPath, shipped)).toEqual(["20260103000000_third"]);
  });

  it("lists this build's own migrations", () => {
    const shipped = shippedMigrations();
    expect(shipped).toContain("20261014120000_create_memory_changes");
    const migrations = join(dir, "migrations");
    mkdirSync(migrations);
    writeFileSync(join(migrations, "20260101000000_first.ts"), "");
    writeFileSync(join(migrations, "notes.md"), "");
    writeFileSync(join(migrations, "20260101000000_first.js.map"), "");
    expect(shippedMigrations(migrations)).toEqual(["20260101000000_first"]);
  });

  it("only reports a readable database when every directory above it is open", () => {
    const modes: Record<string, number> = {
      "/": 0o755,
      "/home": 0o755,
      "/home/zee": 0o755,
      "/home/zee/.sycamore": 0o755,
      "/home/zee/.sycamore/data": 0o775,
      "/home/zee/.sycamore/data/sycamore.sqlite": 0o644,
    };
    const modeOf = (path: string): number => modes[path] ?? 0;
    const db = "/home/zee/.sycamore/data/sycamore.sqlite";
    const data = "/home/zee/.sycamore/data";
    expect(lines(exposureResults(db, data, modeOf))[0]).toMatch(
      /^error: .*anyone on this host can read/,
    );

    modes["/home/zee/.sycamore"] = 0o700;
    expect(exposureResults(db, data, modeOf)).toEqual([]);

    modes["/home/zee/.sycamore"] = 0o755;
    modes[db] = 0o600;
    expect(exposureResults(db, data, modeOf)).toEqual([]);
  });

  it("reports a missing principal, a principal without a contact, and a good one", () => {
    expect(lines(principalResults(dbPath))[0]).toMatch(/^error: there's no principal/);

    const db = new Database(dbPath);
    db.prepare("INSERT INTO principals VALUES (?, ?)").run(
      DEV_PRINCIPAL.ID,
      DEV_PRINCIPAL.DISPLAY_NAME,
    );
    db.prepare("INSERT INTO principals VALUES (?, ?)").run("p-1", "Paul Faulkner");
    db.close();
    // The real principal wins over the dev seed, as resolveOperatorPrincipal does.
    expect(lines(principalResults(dbPath))[0]).toMatch(
      /^warn: the operator principal \(Paul Faulkner\) has no contact/,
    );

    const again = new Database(dbPath);
    again.prepare("INSERT INTO contacts VALUES (?, ?, ?)").run("c-1", "paul-faulkner", "p-1");
    again.close();
    expect(lines(principalResults(dbPath))).toEqual([
      "ok: operator Paul Faulkner, contact paul-faulkner",
    ]);
  });
});

describe("SOUL.md placeholder check", () => {
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "sycamore-doctor-soul-"));
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it("finds every placeholder in the shipped template, with its section", () => {
    const template = readFileSync(join(process.cwd(), "templates", "SOUL.md"), "utf-8");
    const sections = findSoulPlaceholders(template).map((found) => found.section);
    expect(sections).toEqual([
      "Who you work with",
      "What you're for",
      "Environment",
      "Environment",
      "Standing instructions",
    ]);
  });

  it("warns once per placeholder line, naming the line and section", () => {
    const soulPath = join(dir, "SOUL.md");
    writeFileSync(
      soulPath,
      "# Identity\n\nYou are Zee.\n\n# Environment\n\n> **Edit this section** to describe this node.\n",
    );
    expect(lines(soulResults(soulPath))).toEqual([
      `warn: SOUL.md line 7: the "Environment" section still has the template's placeholder, and the agent reads its example as fact`,
    ]);
  });

  it("passes a SOUL.md the operator has filled in", () => {
    const soulPath = join(dir, "SOUL.md");
    writeFileSync(soulPath, "# Identity\n\nYou are Zee. Edit files carefully.\n");
    expect(lines(soulResults(soulPath))).toEqual(["ok: SOUL.md has no template placeholders"]);
  });

  it("gives one warning, not one per placeholder, when SOUL.md is the stock template", () => {
    const soulPath = join(dir, "SOUL.md");
    const template = readFileSync(join(process.cwd(), "templates", "SOUL.md"), "utf-8");
    writeFileSync(soulPath, `${template}\n\n`);
    expect(lines(soulResults(soulPath))).toEqual([
      "warn: SOUL.md is still the stock template: the agent thinks it's called Sycamore and believes the example environment",
    ]);
  });

  it("warns when there's no SOUL.md at all", () => {
    expect(lines(soulResults(join(dir, "SOUL.md")))[0]).toMatch(/^warn: there's no .*SOUL\.md/);
  });

  it("sums up an unfinished soul in one line for the startup log", () => {
    const template = readFileSync(join(process.cwd(), "templates", "SOUL.md"), "utf-8");
    expect(describeUnfinishedSoul(template, template)).toBe("it's still the stock template");

    const named = template.replace("Your name is **Sycamore**", "Your name is **Zee**");
    expect(describeUnfinishedSoul(named, template)).toMatch(
      /^it still has template placeholders on lines \d+, \d+, \d+, \d+, \d+$/,
    );
    expect(describeUnfinishedSoul("# Identity\n\nYou are Zee.\n", template)).toBeNull();
  });
});

describe("avatar check", () => {
  let home: string;

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), "sycamore-doctor-avatar-"));
    mkdirSync(join(home, ".sycamore"));
  });

  afterEach(() => {
    rmSync(home, { recursive: true, force: true });
  });

  /** A doctor context for a TOML holding `tomlText`, with everything under `home`. */
  function contextFor(tomlText: string): DoctorContext {
    const tomlPath = join(home, ".sycamore", "sycamore.toml");
    writeFileSync(tomlPath, tomlText, { mode: 0o600 });
    return {
      options: { all: false, live: false },
      version: "0.0.0-test",
      home,
      toml: readTomlState(tomlPath),
      dirs: resolveDirectories({}, home),
      dirsFromConfig: true,
    };
  }

  /** Just enough of a PNG for the avatar loader: signature and IHDR dimensions. */
  function makePng(width: number, height: number): Buffer {
    const header = Buffer.alloc(33);
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(header, 0);
    header.writeUInt32BE(13, 8);
    header.write("IHDR", 12, "ascii");
    header.writeUInt32BE(width, 16);
    header.writeUInt32BE(height, 20);
    return header;
  }

  it("is an error when the configured avatar file doesn't exist, because the daemon won't start", async () => {
    const results = await avatarResults(contextFor('[profile]\navatar = "avatar.webp"\n'));
    const expectedPath = join(home, ".sycamore", "avatar.webp");
    expect(results).toHaveLength(1);
    expect(results[0]?.status).toBe("error");
    expect(results[0]?.message).toContain(expectedPath);
    expect(results[0]?.message).toMatch(/cannot read the file .*so the daemon won't start$/);
    expect(results[0]?.fix).toContain(expectedPath);
  });

  it("is an error when the avatar isn't square", async () => {
    writeFileSync(join(home, ".sycamore", "avatar.png"), makePng(256, 128));
    const results = await avatarResults(contextFor('[profile]\navatar = "avatar.png"\n'));
    expect(lines(results)[0]).toMatch(
      /^error: .*must be square, got 256×128, so the daemon won't start$/,
    );
  });

  it("passes a valid avatar, resolving a relative path against the Sycamore directory", async () => {
    const avatarPath = join(home, ".sycamore", "avatar.png");
    writeFileSync(avatarPath, makePng(256, 256));
    const results = await avatarResults(contextFor('[profile]\navatar = "avatar.png"\n'));
    expect(lines(results)).toEqual([`ok: avatar ${avatarPath} (image/png, 256×256)`]);
  });

  it("resolves a ~/ avatar path against the agent's home", async () => {
    const avatarPath = join(home, "avatar.png");
    writeFileSync(avatarPath, makePng(128, 128));
    const results = await avatarResults(contextFor('[profile]\navatar = "~/avatar.png"\n'));
    expect(lines(results)).toEqual([`ok: avatar ${avatarPath} (image/png, 128×128)`]);
  });

  it("only notes it when no avatar is configured", async () => {
    expect(lines(await avatarResults(contextFor("")))).toEqual(["info: no [profile].avatar set"]);
  });

  it("skips the check when the config doesn't parse", async () => {
    const results = await avatarResults(contextFor("[profile]\navatar = 42\n"));
    expect(lines(results)).toEqual(["skipped: avatar skipped: the config didn't load"]);
  });
});
