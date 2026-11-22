import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  checkEntityRetention,
  countDreamUpdateSections,
  extractBioEntities,
  tidyBio,
  type BioHousekeepingConfig,
} from "../src/memory/bio-housekeeping-executor.js";
import { clearProviders, registerProvider, ModelProvider } from "../src/providers/base.js";
import type { ProviderCapabilities } from "../src/providers/base.js";
import type { CanonicalRequest, CanonicalResponse, StopReason } from "../src/providers/types.js";

// ── Stub provider (no real LLM) ──────────────────────────────────

class StubProvider extends ModelProvider {
  readonly name = "anthropic";
  readonly capabilities: ProviderCapabilities = {
    streaming: false,
    cacheControl: false,
    nativeTools: true,
  };
  lastRequest: CanonicalRequest | null = null;
  constructor(
    private readonly reply: string,
    private readonly stopReason: StopReason = "end_turn",
  ) {
    super();
  }
  async send(req: CanonicalRequest): Promise<CanonicalResponse> {
    this.lastRequest = req;
    return {
      provider: "anthropic",
      model: "claude-haiku-4-5",
      content: [{ type: "text", text: this.reply }],
      stopReason: this.stopReason,
      usage: { inputTokens: 10, outputTokens: 5 },
    };
  }
}

// A compact stand-in for an accreted bio, modelled on Zee's real files.
const ACCRETED_BIO = `# Paul Faulkner

## Bio

Owner of Headwall Hosting.

Date of birth: 14th February 1978 (age 48)

## Dream updates (2026-04-29)

- Email addresses are \`paul@example.org\` and \`paul@example.com\`.

## Dream updates (2026-05-08)

- Email address is \`paul@example.org\`.

## Dream updates (2026-06-04)

- Born 14th February 1978.
`;

describe("countDreamUpdateSections", () => {
  it("counts the accretion sections", () => {
    expect(countDreamUpdateSections(ACCRETED_BIO)).toBe(3);
  });

  it("returns 0 for a fresh bio with no dream updates", () => {
    expect(countDreamUpdateSections("# Elliot Cooke\n\n## Bio\n\nA designer.\n")).toBe(0);
  });

  it("does not miscount the curated headings as dream updates", () => {
    const bio = "# X\n\n## Bio\n\n## Personality\n\n## Notes\n";
    expect(countDreamUpdateSections(bio)).toBe(0);
  });
});

describe("extractBioEntities", () => {
  it("pulls the name, every email, and birth years", () => {
    const entities = extractBioEntities(ACCRETED_BIO);
    expect(entities.name).toBe("Paul Faulkner");
    expect(entities.emails.sort()).toEqual(["paul@example.com", "paul@example.org"].sort());
    expect(entities.birthYears).toEqual(["1978"]);
  });

  it("only treats years on a birth/DOB line as birth years", () => {
    // The year on the non-birth line (2019) must not be captured; only the
    // year on the birth line (1980).
    const bio = "# X\n\n## Bio\n\nJoined the company in 2019.\nBorn in 1980.\n";
    expect(extractBioEntities(bio).birthYears).toEqual(["1980"]);
  });

  it("treats an ISO date straight after the birth keyword as the date of birth", () => {
    const bio = "# X\n\nDate of birth: 1970-03-14 (guessed 1971, later 1976)\n";
    expect(extractBioEntities(bio).birthYears.sort()).toEqual(["1970", "1971", "1976"]);
  });

  it("still ignores an ISO 'mentioned on' date on a birth line", () => {
    const bio = "# X\n\nBorn in 1980, mentioned on 2026-06-07.\n";
    expect(extractBioEntities(bio).birthYears).toEqual(["1980"]);
  });

  it("handles a bio with no email or DOB", () => {
    const entities = extractBioEntities("# Elliot Cooke\n\n## Bio\n\nA designer.\n");
    expect(entities.name).toBe("Elliot Cooke");
    expect(entities.emails).toEqual([]);
    expect(entities.birthYears).toEqual([]);
  });
});

describe("checkEntityRetention", () => {
  it("passes a tidy that keeps the name, all emails, and the DOB", () => {
    const tidied = `# Paul Faulkner

## Bio

Owner of Headwall Hosting. Date of birth: 14 February 1978.

- Emails: paul@example.org, paul@example.com
`;
    expect(checkEntityRetention(ACCRETED_BIO, tidied)).toEqual({ ok: true, missing: [] });
  });

  it("rejects a tidy that dropped an email", () => {
    const tidied = `# Paul Faulkner

## Bio

Owner of Headwall Hosting. Born 14 February 1978. Email: paul@example.org
`;
    const result = checkEntityRetention(ACCRETED_BIO, tidied);
    expect(result.ok).toBe(false);
    expect(result.missing).toContain("email paul@example.com");
  });

  it("passes a tidy that settles stale guessed years on the real ISO date of birth", () => {
    const before = "# Sam\n\n## Bio\n\nDate of birth: 1970-03-14 (earlier guesses: 1971, 1976)\n";
    const after = "# Sam\n\n## Bio\n\nDate of birth: 1970-03-14\n";
    expect(checkEntityRetention(before, after)).toEqual({ ok: true, missing: [] });
  });

  it("rejects a tidy that dropped the date of birth entirely", () => {
    const tidied = `# Paul Faulkner

## Bio

Owner of Headwall Hosting. Emails: paul@example.org, paul@example.com
`;
    const result = checkEntityRetention(ACCRETED_BIO, tidied);
    expect(result.ok).toBe(false);
    expect(result.missing.some((m) => m.includes("date of birth"))).toBe(true);
  });

  it("passes a fuzzy DOB range when at least one of its years survives", () => {
    // A guessed DOB expressed as a range across dream updates. Collapsing it to
    // a single approximation (keeping 1971, dropping 1976) is not information
    // loss — the gate must not reject it. (A real case from a live agent.)
    const before = `# Sam Carter

## Bio

CEO of Larkspur. sam@larkspur.example

- Born approximately 1971; mid-50s.
- Born approximately 1971-1976; "mid-50s".
`;
    const tidied = `# Sam Carter

## Bio

CEO of Larkspur. Email: sam@larkspur.example. Born approximately 1971 (mid-50s).
`;
    expect(checkEntityRetention(before, tidied)).toEqual({ ok: true, missing: [] });
  });

  it("rejects an empty rewrite", () => {
    expect(checkEntityRetention(ACCRETED_BIO, "   ")).toEqual({
      ok: false,
      missing: ["entire bio is empty"],
    });
  });

  it("rejects a rewrite that lost its H1 title", () => {
    const tidied =
      "## Bio\n\nOwner of Headwall Hosting. paul@example.org paul@example.com Born 1978.\n";
    const result = checkEntityRetention(ACCRETED_BIO, tidied);
    expect(result.ok).toBe(false);
    expect(result.missing.some((m) => m.includes("H1"))).toBe(true);
  });
});

// ── End-to-end tidyBio (stub provider) ───────────────────────────

describe("tidyBio", () => {
  const SLUG = "paul-faulkner";
  // Keeps the name, both emails and the DOB, so it passes the entity gate.
  const GOOD_TIDY = `# Paul Faulkner

## Bio

Owner of Headwall Hosting. Born 14th February 1978.

## Contact

- paul@example.org
- paul@example.com
`;
  const CONFIG: BioHousekeepingConfig = {
    modelAlias: "fast",
    temperature: 0.2,
    maxTokens: 8192,
    minDreamSections: 3,
  };
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "bio-tidy-test-"));
    writeFileSync(join(dir, `${SLUG}.md`), ACCRETED_BIO, "utf-8");
    clearProviders();
  });
  afterEach(() => {
    clearProviders();
    rmSync(dir, { recursive: true, force: true });
  });

  function deps(): Parameters<typeof tidyBio>[1] {
    return {
      aliases: { fast: "anthropic/claude-haiku-4-5" },
      strategyName: "standard-2026-04",
      addressBookDir: dir,
    };
  }

  it("asks the model for minimal thinking and writes a clean tidy", async () => {
    const stub = new StubProvider(GOOD_TIDY);
    registerProvider(stub);
    const outcome = await tidyBio(SLUG, deps(), CONFIG);
    expect(outcome.status).toBe("tidied");
    expect(stub.lastRequest?.thinking).toBe("minimal");
  });

  it("discards a rewrite cut off at max_tokens even when it would pass the entity gate", async () => {
    registerProvider(new StubProvider(GOOD_TIDY, "max_tokens"));
    const outcome = await tidyBio(SLUG, deps(), CONFIG);
    expect(outcome.status).toBe("truncated");
    expect(readFileSync(join(dir, `${SLUG}.md`), "utf-8")).toBe(ACCRETED_BIO);
  });
});
