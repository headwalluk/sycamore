/**
 * `web_fetch` tool — retrieve a URL and return its content as markdown.
 *
 * The tool layer owns:
 *   - Input validation (URL parse, scheme allowlist, RFC1918 guard).
 *   - Default resolution (size/timeout/user-agent from config, per-call overrides).
 *   - Error normalization (backends return typed errors; we map to ToolResult).
 *   - Audit hook (`provider` recorded in side_effects; cost estimate attached
 *     where the backend supplies one).
 *
 * Robots.txt enforcement is wired here in M22.5. API-keyed backends (M22.10+)
 * plug in behind the `WebFetchBackend` interface with no tool-layer changes.
 */

import { promises as dns } from "node:dns";
import { isIP } from "node:net";
import { PROJECT } from "../../constants.js";
import { log } from "../../lib/log.js";
import { HARD_FALLBACK_LOCALE } from "../../locale/index.js";
import { fetchedNow } from "../result-times.js";
import type { SideEffectRef, Tool, ToolContext, ToolResult } from "../types.js";
import { RobotsCache } from "./robots.js";
import type {
  NormalizedWebFetchRequest,
  WebFetchBackend,
  WebFetchError,
  WebFetchErrorCode,
  WebFetchInput,
  WebFetchOutput,
} from "./types.js";

// ── Config ───────────────────────────────────────────────────────

/** Resolved config the tool reads at every dispatch. */
export interface WebFetchToolConfig {
  /** Tool-layer cap on response body size, in bytes. */
  maxResponseBytes: number;
  /** Redirect cap enforced by the backend. */
  maxRedirects: number;
  /** Default request timeout in seconds. */
  timeoutSeconds: number;
  /** User-Agent header sent to the origin. */
  userAgent: string;
  /** Default robots.txt behaviour. Per-call override respected if present. */
  respectRobotsTxt: boolean;
  /**
   * Master switch for internal-network fetches. When `false`, the per-call
   * `allow_internal: true` flag is ignored and RFC1918/loopback addresses
   * are always blocked.
   */
  allowInternal: boolean;
  /**
   * Fallback locale used to build the `Accept-Language` header when the
   * dispatch doesn't supply one on `ToolContext.locale`. Resolved at
   * startup from `agent.locale` → host OS `LANG` → hard fallback.
   */
  defaultLocale: string;
}

/** Sensible defaults for a fresh install — matched to `.env.example` values. */
export const WEB_FETCH_DEFAULTS: WebFetchToolConfig = {
  maxResponseBytes: 5 * 1024 * 1024,
  maxRedirects: 5,
  timeoutSeconds: 30,
  userAgent: `Sycamore/${PROJECT.VERSION} (+https://sycamore-ai.net/)`,
  respectRobotsTxt: true,
  allowInternal: false,
  defaultLocale: HARD_FALLBACK_LOCALE,
};

// ── URL validation ───────────────────────────────────────────────

const ALLOWED_SCHEMES = ["http:", "https:"];

/** Hostnames that are always considered internal, regardless of DNS. */
const INTERNAL_HOSTNAME_SUFFIXES = [".local", ".internal", ".localhost"];

/**
 * Result of the URL pre-flight check. `internal` means the resolved host
 * points at RFC1918/loopback/link-local space; the tool then decides
 * whether to allow the fetch based on operator + per-call flags.
 */
interface UrlCheckOutcome {
  ok: true;
  parsed: URL;
  internal: boolean;
}
type UrlCheckResult = UrlCheckOutcome | { ok: false; code: WebFetchErrorCode; message: string };

async function validateUrl(raw: string): Promise<UrlCheckResult> {
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    return { ok: false, code: "invalid_url", message: `Malformed URL: ${raw}` };
  }

  if (!ALLOWED_SCHEMES.includes(parsed.protocol)) {
    return {
      ok: false,
      code: "scheme_not_allowed",
      message: `Scheme "${parsed.protocol}" not allowed. Use http:// or https://.`,
    };
  }

  const host = parsed.hostname.toLowerCase();

  // Empty host (e.g. http:///path) — malformed in spirit.
  if (!host) {
    return { ok: false, code: "invalid_url", message: `URL has no host: ${raw}` };
  }

  // Literal IP: check directly against private ranges.
  const ipVersion = isIP(host);
  if (ipVersion !== 0) {
    return { ok: true, parsed, internal: isInternalAddress(host) };
  }

  // Obvious internal hostnames, before we even try DNS.
  if (host === "localhost" || INTERNAL_HOSTNAME_SUFFIXES.some((s) => host.endsWith(s))) {
    return { ok: true, parsed, internal: true };
  }

  // Resolve to catch DNS rebinding / private-A-records.
  let addresses: string[];
  try {
    const records = await dns.lookup(host, { all: true });
    addresses = records.map((r) => r.address);
  } catch (err: unknown) {
    return {
      ok: false,
      code: "network_error",
      message: `DNS lookup failed for ${host}: ${(err as Error).message}`,
    };
  }

  const anyInternal = addresses.some(isInternalAddress);
  return { ok: true, parsed, internal: anyInternal };
}

/**
 * Check a literal IP string against RFC1918 / loopback / link-local /
 * IPv4-mapped-IPv6 / unique-local-IPv6. Not exhaustive (skips multicast,
 * documentation blocks, etc.) but covers the threat model: don't let
 * the agent reach local admin interfaces.
 */
export function isInternalAddress(ip: string): boolean {
  const normalized = ip.toLowerCase();

  // IPv6 loopback + unique local + link-local.
  if (normalized === "::1") return true;
  if (normalized.startsWith("fc") || normalized.startsWith("fd")) return true;
  if (normalized.startsWith("fe80:")) return true;

  // IPv4-mapped IPv6 (::ffff:a.b.c.d).
  const mapped = /^::ffff:([0-9.]+)$/.exec(normalized);
  const v4 = mapped ? mapped[1] : normalized;

  const octets = v4.split(".").map(Number);
  if (octets.length !== 4 || octets.some((n) => Number.isNaN(n))) return false;

  const [a, b] = octets;
  if (a === 10) return true; // 10.0.0.0/8
  if (a === 127) return true; // loopback
  if (a === 169 && b === 254) return true; // link-local
  if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12
  if (a === 192 && b === 168) return true; // 192.168.0.0/16
  if (a === 0) return true; // "this network"
  return false;
}

// ── Error mapping ────────────────────────────────────────────────

function emptyOutput(url: string): WebFetchOutput {
  return {
    url,
    final_url: url,
    status: 0,
    content_type: "",
    content: "",
    ...fetchedNow(),
    truncated: false,
    bytes_fetched: 0,
    provider: "",
  };
}

function failure(url: string, error: WebFetchError): ToolResult<WebFetchOutput> {
  return {
    success: false,
    content: emptyOutput(url),
    error: { code: error.code, message: error.message },
  };
}

// ── Tool factory ─────────────────────────────────────────────────

export interface WebFetchToolDeps {
  /** Robots.txt cache. One per process; tests inject a fresh instance. */
  robotsCache?: RobotsCache;
}

export function createWebFetchTool(
  backend: WebFetchBackend,
  config: WebFetchToolConfig = WEB_FETCH_DEFAULTS,
  deps: WebFetchToolDeps = {},
): Tool<WebFetchInput, WebFetchOutput> {
  const robotsCache = deps.robotsCache ?? new RobotsCache();

  return {
    name: "web_fetch",
    description:
      "Fetch a URL and return its content as markdown. " +
      "Follows redirects, enforces a size cap and timeout, respects robots.txt by default. " +
      "Handles HTML (extracted to main-article markdown), plain text, and markdown. " +
      "Binary responses return a short descriptor. Only http:// and https:// URLs are allowed.",

    input_schema: {
      type: "object",
      properties: {
        url: {
          type: "string",
          description: "The URL to fetch. Must be http:// or https://.",
        },
        max_bytes: {
          type: "number",
          description: `Override the default max response size (${config.maxResponseBytes} bytes).`,
        },
        timeout_seconds: {
          type: "number",
          description: `Override the default request timeout (${config.timeoutSeconds} seconds).`,
        },
        respect_robots_txt: {
          type: "boolean",
          description:
            "Override the configured robots.txt behaviour. Setting false is loudly audited.",
        },
        allow_internal: {
          type: "boolean",
          description:
            "Opt in to fetching RFC1918/loopback/link-local addresses. " +
            "Only honoured when the operator has also set `allow_internal = true` in config.",
        },
      },
      required: ["url"],
    },

    category: "web",
    capability_tags: ["network_egress"],
    required_scopes: ["chat"],
    available_in: ["conversation", "task_iteration", "handler"],
    timeout_seconds: Math.max(config.timeoutSeconds + 5, 15),
    cost_hint: "cheap",
    dev_only: false,
    mcp_exposable: true,

    toCanonicalSchema() {
      return {
        name: this.name,
        description: this.description,
        input_schema: this.input_schema,
      };
    },

    async handler(
      input: WebFetchInput,
      context?: ToolContext,
    ): Promise<ToolResult<WebFetchOutput>> {
      const check = await validateUrl(input.url);
      if (!check.ok) {
        return failure(input.url, { code: check.code, message: check.message });
      }

      // Internal-address gate: needs both operator config AND per-call opt-in.
      if (check.internal) {
        const operatorAllows = config.allowInternal;
        const callerOptsIn = input.allow_internal === true;
        if (!(operatorAllows && callerOptsIn)) {
          return failure(input.url, {
            code: "internal_address_blocked",
            message:
              `Refusing to fetch internal address: ${check.parsed.hostname}. ` +
              (operatorAllows
                ? "Pass allow_internal=true to override."
                : "Set [tools.web_fetch] allow_internal = true in sycamore.toml to enable."),
          });
        }
      }

      const respectRobots = input.respect_robots_txt ?? config.respectRobotsTxt;
      if (respectRobots === false) {
        log.warn("web_fetch: robots.txt respect disabled for this call", {
          url: check.parsed.toString(),
          operator_default: config.respectRobotsTxt,
        });
      } else {
        const decision = await robotsCache.isAllowed(check.parsed.toString(), config.userAgent);
        if (!decision.allowed) {
          return failure(input.url, {
            code: "robots_blocked",
            message: decision.reason ?? "Disallowed by robots.txt",
          });
        }
      }

      const acceptLanguage = context?.locale ?? config.defaultLocale;

      const request: NormalizedWebFetchRequest = {
        url: check.parsed.toString(),
        maxBytes: Math.max(1, input.max_bytes ?? config.maxResponseBytes),
        timeoutMs: Math.max(1, (input.timeout_seconds ?? config.timeoutSeconds) * 1000),
        userAgent: config.userAgent,
        maxRedirects: config.maxRedirects,
        acceptLanguage,
      };

      const outcome = await backend.fetch(request);

      if (!outcome.ok) {
        return failure(input.url, outcome.error);
      }

      const output: WebFetchOutput = {
        url: input.url,
        final_url: outcome.result.final_url,
        status: outcome.result.status,
        content_type: outcome.result.content_type,
        title: outcome.result.title,
        content: outcome.result.content,
        ...fetchedNow(),
        truncated: outcome.result.truncated,
        bytes_fetched: outcome.result.bytes_fetched,
        provider: backend.name,
      };

      const sideEffects: SideEffectRef[] = [
        {
          kind: "web_fetch",
          detail: `${backend.name} ${output.status} ${output.bytes_fetched}B${output.truncated ? " truncated" : ""} ${output.final_url}`,
        },
      ];

      log.debug("web_fetch ok", {
        backend: backend.name,
        url: input.url,
        final_url: output.final_url,
        status: output.status,
        bytes: output.bytes_fetched,
        truncated: output.truncated,
      });

      return {
        success: true,
        content: output,
        side_effects: sideEffects,
      };
    },
  };
}
