import { describe, it, expect } from "vitest";
import { renderStartupSummary, type StartupSummaryInput } from "../src/lib/startup-summary.js";
import type { SycamoreConfig } from "../src/config/index.js";
import type { SycamoreDirectories } from "../src/directories.js";

function makeConfig(overrides: Partial<SycamoreConfig> = {}): SycamoreConfig {
  return {
    env: "development",
    http: { enabled: true, host: "127.0.0.1", port: 3000 },
    db: {
      client: "better-sqlite3",
      connection: { filename: "/home/testuser/.sycamore/data/sycamore.sqlite" },
    },
    log: { level: "info" },
    tools: { enabled: [] },
    memory: { strategy: "standard-2026-04" },
    providers: {
      anthropicApiKey: undefined,
      openrouterApiKey: undefined,
    },
    secrets: { passphrase: undefined, inConfig: [] },
    mcp: { servers: [], healthCheckIntervalSeconds: 3600, requestTimeoutSeconds: 30 },
    activity: {
      hook: undefined,
      hookTimeoutMs: 5000,
      mqtt: {
        brokerUrl: undefined,
        username: undefined,
        password: undefined,
        topicPrefix: "sycamore",
        qos: 0,
      },
    },
    monologue: {
      enabled: false,
      noteMaxTokens: 80,
      notesPerConversationPerDay: 5,
      maxPendingNotes: 50,
    },
    daydream: {
      enabled: false,
      maxPerDay: 8,
      periods: [
        {
          window: { startMinute: 540, endMinute: 1260 },
          windowText: "09:00-21:00",
          idleMinutes: 20,
          minGapMinutes: 60,
        },
      ],
    },
    vault: { retentionDays: 90, minKeep: 10 },
    housekeeping: {
      enabled: false,
      modelAlias: "fast",
      temperature: 0.2,
      maxTokens: 8192,
      minDreamSections: 3,
      ephemeralConversationRetentionDays: 14,
      monologueRetentionDays: 30,
      terminalProgramRetentionDays: 30,
      shellOutputRetentionHours: 24,
      selfNotesRetentionDays: 14,
    },
    messageTime: { sincePreviousMinutes: 60 },
    contextToc: {
      dirs: [],
      docsDir: "/home/testuser/.local/share/sycamore/docs",
      maxTokensPerToc: 2000,
    },
    profile: {
      displayName: undefined,
      tagline: undefined,
      accentColor: undefined,
      avatarPath: undefined,
    },
    backup: undefined,
    hub: undefined,
    components: { cacheKeep: 3 },
    uploads: {
      enabled: false,
      maxBytes: 10485760,
      extensions: ["xlsx"],
      scan: "clamdscan",
      reminderHours: 24,
      reminderMaxMessages: 5,
    },
    attachments: {
      enabled: false,
      maxBytes: 10485760,
      retentionDays: 7,
      maxPerConversation: 50,
      extensions: ["png"],
    },
    forms: { enabled: true, expiryMinutes: 60 },
    startupSummary: true,
    hostLocale: undefined,
    ...overrides,
  };
}

function makeDirs(overrides: Partial<SycamoreDirectories> = {}): SycamoreDirectories {
  return {
    home: "/home/testuser",
    sycamore: "/home/testuser/.sycamore",
    handlers: "/home/testuser/.sycamore/handlers",
    memory: "/home/testuser/.sycamore/memory",
    data: "/tmp/sycamore-test/var",
    helpers: "/home/testuser/helpers",
    addressBook: "/home/testuser/.sycamore/address-book",
    docs: "/home/testuser/.local/share/sycamore/docs",
    projects: "/home/testuser/Projects",
    documents: "/home/testuser/Documents",
    downloads: "/home/testuser/Downloads",
    pictures: "/home/testuser/Pictures",
    music: "/home/testuser/Music",
    videos: "/home/testuser/Videos",
    ...overrides,
  };
}

function makeInput(overrides: Partial<StartupSummaryInput> = {}): StartupSummaryInput {
  return {
    config: makeConfig(),
    tools: [],
    directories: makeDirs(),
    memory: { strategyName: "standard-2026-04", strategyDescription: "Test strategy" },
    providers: [],
    aliases: [],
    secrets: { state: "not-configured" },
    helpers: { loaded: 0, skipped: 0, root: "/home/testuser/helpers", scanDurationMs: 12 },
    tomlPath: "/home/testuser/.sycamore/sycamore.toml",
    socketPath: "/var/sycamore/testuser.sock",
    ...overrides,
  };
}

describe("renderStartupSummary", () => {
  it("includes the version in the header", () => {
    const output = renderStartupSummary(makeInput());
    expect(output).toMatch(/Sycamore v\d+\.\d+\.\d+/);
  });

  it("shows the environment", () => {
    const output = renderStartupSummary(makeInput({ config: makeConfig({ env: "production" }) }));
    expect(output).toContain("production");
  });

  it("shows the log level", () => {
    const output = renderStartupSummary(
      makeInput({ config: makeConfig({ log: { level: "debug" } }) }),
    );
    expect(output).toContain("debug");
  });

  it("shows the SQLite database path", () => {
    const output = renderStartupSummary(makeInput());
    expect(output).toContain("sqlite (/home/testuser/.sycamore/data/sycamore.sqlite)");
  });

  it("shows just the client name for pg (no connection string leak)", () => {
    const output = renderStartupSummary(
      makeInput({
        config: makeConfig({
          db: { client: "pg", connection: "postgres://user:pg-fixture-password@host/db" },
        }),
      }),
    );
    expect(output).toContain("pg");
    expect(output).not.toContain("pg-fixture-password");
    expect(output).not.toContain("postgres://");
  });

  it("shows the HTTP URL", () => {
    const output = renderStartupSummary(makeInput());
    expect(output).toContain("http://127.0.0.1:3000");
  });

  it("shows HTTP as off when the listener is disabled", () => {
    const output = renderStartupSummary(
      makeInput({
        config: makeConfig({ http: { enabled: false, host: "127.0.0.1", port: 3000 } }),
      }),
    );
    const httpLine = output.split("\n").find((line) => line.startsWith("HTTP"));
    expect(httpLine).toBe("HTTP           off");
    expect(output).not.toContain("http://127.0.0.1:3000");
  });

  it("shows the chat socket path next to the HTTP URL", () => {
    const output = renderStartupSummary(makeInput());
    const lines = output.split("\n");
    const httpIndex = lines.findIndex((line) => line.startsWith("HTTP"));
    expect(lines[httpIndex + 1]).toBe("Chat socket    /var/sycamore/testuser.sock");
  });

  it("shows a tools section with enabled/disabled status", () => {
    const output = renderStartupSummary(
      makeInput({
        tools: [
          { name: "shell_exec", enabled: true },
          { name: "file_read", enabled: false },
        ],
      }),
    );
    expect(output).toContain("Tools (1 of 2 enabled)");
    expect(output).toContain("shell_exec");
    expect(output).toMatch(/shell_exec\s+enabled/);
    expect(output).toMatch(/file_read\s+disabled/);
  });

  it("omits the tools section when no tools are registered", () => {
    const output = renderStartupSummary(makeInput({ tools: [] }));
    expect(output).not.toMatch(/^Tools/m);
  });

  it("shows 0 of N enabled when all tools are disabled", () => {
    const output = renderStartupSummary(
      makeInput({
        tools: [
          { name: "shell_exec", enabled: false },
          { name: "file_read", enabled: false },
        ],
      }),
    );
    expect(output).toContain("Tools (0 of 2 enabled)");
  });

  it("contains no ANSI escape codes or control characters", () => {
    const output = renderStartupSummary(
      makeInput({
        tools: [
          { name: "shell_exec", enabled: true },
          { name: "web_fetch", enabled: false },
        ],
      }),
    );
    // eslint-disable-next-line no-control-regex
    expect(output).not.toMatch(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/);
  });

  it("uses only newlines for line breaks (no \\r)", () => {
    const output = renderStartupSummary(makeInput());
    expect(output).not.toContain("\r");
  });

  // ── Directories section ─────────────────────────────────────────

  it("shows a Directories section with key paths", () => {
    const output = renderStartupSummary(makeInput());
    expect(output).toContain("Directories");
    expect(output).toContain("/home/testuser/.sycamore");
    expect(output).toContain("/home/testuser/helpers");
    expect(output).toContain("/home/testuser/.sycamore/address-book");
  });

  it("shows the data directory", () => {
    const output = renderStartupSummary(makeInput());
    expect(output).toContain("/tmp/sycamore-test/var");
  });

  it("shows overridden directory paths", () => {
    const output = renderStartupSummary(
      makeInput({ directories: makeDirs({ helpers: "/opt/custom/scripts" }) }),
    );
    expect(output).toContain("/opt/custom/scripts");
  });

  // ── Memory section ──────────────────────────────────────────────

  it("shows the active memory strategy name", () => {
    const output = renderStartupSummary(makeInput());
    expect(output).toContain("standard-2026-04");
  });

  it("shows a custom memory strategy name", () => {
    const output = renderStartupSummary(
      makeInput({
        memory: {
          strategyName: "experimental-2026-04",
          strategyDescription: "Experimental strategy",
        },
      }),
    );
    expect(output).toContain("experimental-2026-04");
  });

  // ── Providers section ───────────────────────────────────────────

  it("shows provider status", () => {
    const output = renderStartupSummary(
      makeInput({
        providers: [
          { name: "anthropic", status: "configured" },
          { name: "openrouter", status: "not configured" },
        ],
      }),
    );
    expect(output).toContain("Providers");
    expect(output).toMatch(/anthropic\s+configured/);
    expect(output).toMatch(/openrouter\s+not configured/);
  });

  it("omits providers section when empty", () => {
    const output = renderStartupSummary(makeInput({ providers: [] }));
    expect(output).not.toContain("Providers");
  });

  // ── Aliases section ─────────────────────────────────────────────

  it("shows model aliases", () => {
    const output = renderStartupSummary(
      makeInput({
        aliases: [
          { name: "default", target: "chat" },
          { name: "chat", target: "anthropic/claude-sonnet-4-6" },
        ],
      }),
    );
    expect(output).toContain("Model aliases");
    expect(output).toContain("default");
    expect(output).toContain("anthropic/claude-sonnet-4-6");
  });

  it("omits aliases section when empty", () => {
    const output = renderStartupSummary(makeInput({ aliases: [] }));
    expect(output).not.toContain("Model aliases");
  });

  // ── Secrets section (always shown) ──────────────────────────────

  it("always shows the secrets section with 'not configured' for fresh installs", () => {
    const output = renderStartupSummary(makeInput({ secrets: { state: "not-configured" } }));
    expect(output).toContain("Secrets");
    expect(output).toContain("not configured");
    expect(output).toContain("[secrets] passphrase");
  });

  it("shows 'incomplete' when [secrets] is configured but passphrase is missing", () => {
    const output = renderStartupSummary(makeInput({ secrets: { state: "incomplete" } }));
    expect(output).toContain("Secrets");
    expect(output).toContain("incomplete");
  });

  it("shows 'ready' with the backend file path when the store is usable", () => {
    const output = renderStartupSummary(
      makeInput({
        secrets: { state: "ready", path: "/home/testuser/.sycamore/data/secrets.enc" },
      }),
    );
    expect(output).toContain("Secrets");
    expect(output).toContain("ready");
    expect(output).toContain("/home/testuser/.sycamore/data/secrets.enc");
  });

  // ── Helpers section (always shown) ──────────────────────────────

  it("shows 'no helpers loaded' state when both loaded and skipped are zero", () => {
    const output = renderStartupSummary(
      makeInput({
        helpers: { loaded: 0, skipped: 0, root: "/home/testuser/helpers", scanDurationMs: 12 },
      }),
    );
    expect(output).toContain("Helpers");
    expect(output).toContain("no helpers loaded");
    expect(output).toContain("/home/testuser/helpers");
  });

  it("shows just the loaded count when helpers loaded and zero skipped", () => {
    const output = renderStartupSummary(
      makeInput({
        helpers: { loaded: 5, skipped: 0, root: "/home/testuser/helpers", scanDurationMs: 12 },
      }),
    );
    expect(output).toContain("Helpers");
    expect(output).toContain("loaded               5");
    expect(output).not.toContain("skipped");
    expect(output).toContain("/home/testuser/helpers");
  });

  it("shows both loaded and skipped counts when skipped is nonzero", () => {
    const output = renderStartupSummary(
      makeInput({
        helpers: { loaded: 12, skipped: 3, root: "/home/testuser/helpers", scanDurationMs: 12 },
      }),
    );
    expect(output).toContain("Helpers");
    expect(output).toContain("loaded               12");
    expect(output).toContain("skipped              3");
    expect(output).toContain('[log] level = "debug"');
  });

  it("shows the daydream timer as off when it's disabled, without periods", () => {
    const output = renderStartupSummary(makeInput());
    expect(output).toContain("Daydream");
    expect(output).toMatch(/Daydream\n {2}state {16}off\n/);
    expect(output).not.toContain("periods");
  });

  it("lists each daydream period's window when the timer is on", () => {
    const base = makeConfig();
    const period = (windowText: string, startMinute: number, endMinute: number) => ({
      window: { startMinute, endMinute },
      windowText,
      idleMinutes: 10,
      minGapMinutes: 30,
    });
    const config = makeConfig({
      daydream: {
        ...base.daydream,
        enabled: true,
        periods: [
          period("06:00-08:30", 360, 510),
          period("08:30-17:30", 510, 1050),
          period("17:30-21:30", 1050, 1290),
        ],
      },
    });
    const output = renderStartupSummary(makeInput({ config }));
    expect(output).toContain("  state                on");
    expect(output).toContain("  periods              06:00-08:30, 08:30-17:30, 17:30-21:30");
  });

  it("renders sub-second scan duration in milliseconds", () => {
    const output = renderStartupSummary(
      makeInput({ helpers: { loaded: 5, skipped: 0, root: "/x", scanDurationMs: 47 } }),
    );
    expect(output).toContain("scanned in 47 ms");
  });

  it("renders multi-second scan duration in seconds with two decimals", () => {
    const output = renderStartupSummary(
      makeInput({ helpers: { loaded: 200, skipped: 0, root: "/x", scanDurationMs: 1234.5 } }),
    );
    expect(output).toContain("scanned in 1.23 s");
  });
});
