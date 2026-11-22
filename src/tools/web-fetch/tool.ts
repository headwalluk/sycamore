/**
 * `web_fetch` tool — retrieve a URL and return its content as markdown.
 *
 * The tool layer owns:
 *   - Input validation (URL parse, scheme allowlist) and the internal-address
 *     permission. The address policy itself is enforced at connect time on
 *     every hop (`guarded-request.ts`, `address-policy.ts`); the tool's own
 *     check only catches what needs no DNS, so the refusal reads clearly.
 *   - Default resolution (size/timeout/user-agent from config). Per-call
 *     overrides may lower the operator's size and timeout, never raise them.
 *   - Error normalization (backends return typed errors; we map to ToolResult).
 *   - Audit hook (`provider` recorded in side_effects; cost estimate attached
 *     where the backend supplies one).
 *
 * Robots.txt enforcement is wired here in M22.5. API-keyed backends (M22.10+)
 * plug in behind the `WebFetchBackend` interface with no tool-layer changes.
 */

import { PROJECT } from "../../constants.js";
import { log } from "../../lib/log.js";
import { HARD_FALLBACK_LOCALE } from "../../locale/index.js";
import { fetchedNow } from "../result-times.js";
import type { SideEffectRef, Tool, ToolContext, ToolResult } from "../types.js";
import { checkDestination } from "./guarded-request.js";
import { RobotsCache } from "./robots.js";
import type {
  NormalizedWebFetchRequest,
  WebFetchBackend,
  WebFetchError,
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

export { isInternalAddress } from "./address-policy.js";

// ── Per-call limits ──────────────────────────────────────────────

/**
 * A model-supplied limit, held to the operator's: a positive finite value
 * at or below `ceiling` is used as given, a larger one is cut to `ceiling`,
 * and anything else (missing, zero, negative, NaN) means the ceiling.
 */
function limitFromCall(requested: number | undefined, ceiling: number, name: string): number {
  if (requested === undefined) return ceiling;
  const isUsable = Number.isFinite(requested) && requested > 0;
  if (!isUsable) {
    log.warn("web_fetch: ignoring an unusable per-call limit", { name, requested, ceiling });
    return ceiling;
  }
  if (requested > ceiling) {
    log.info("web_fetch: per-call limit above the operator's, using the operator's", {
      name,
      requested,
      ceiling,
    });
    return ceiling;
  }
  return requested;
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

const MS_PER_SECOND = 1000;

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
          description: `Lower the max response size. At most ${config.maxResponseBytes} bytes (the operator's limit), which is also the default.`,
        },
        timeout_seconds: {
          type: "number",
          description: `Lower the request timeout. At most ${config.timeoutSeconds} seconds (the operator's limit), which is also the default.`,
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
      // Internal destinations need both operator config AND per-call opt-in.
      const operatorAllows = config.allowInternal;
      const callerOptsIn = input.allow_internal === true;
      const allowInternal = operatorAllows && callerOptsIn;
      const internalAdvice = operatorAllows
        ? "Pass allow_internal=true to override."
        : "Set [tools.web_fetch] allow_internal = true in sycamore.toml to enable.";

      const check = checkDestination(input.url, allowInternal);
      if (!check.ok) {
        const message =
          check.code === "internal_address_blocked"
            ? `${check.message} ${internalAdvice}`
            : check.message;
        return failure(input.url, { code: check.code, message });
      }

      const respectRobots = input.respect_robots_txt ?? config.respectRobotsTxt;
      if (respectRobots === false) {
        log.warn("web_fetch: robots.txt respect disabled for this call", {
          url: check.url.toString(),
          operator_default: config.respectRobotsTxt,
        });
      } else {
        const decision = await robotsCache.isAllowed(
          check.url.toString(),
          config.userAgent,
          allowInternal,
        );
        if (!decision.allowed) {
          return failure(input.url, {
            code: "robots_blocked",
            message: decision.reason ?? "Disallowed by robots.txt",
          });
        }
      }

      const acceptLanguage = context?.locale ?? config.defaultLocale;

      const maxBytes = limitFromCall(input.max_bytes, config.maxResponseBytes, "max_bytes");
      const timeoutSeconds = limitFromCall(
        input.timeout_seconds,
        config.timeoutSeconds,
        "timeout_seconds",
      );

      const request: NormalizedWebFetchRequest = {
        url: check.url.toString(),
        maxBytes: Math.max(1, Math.floor(maxBytes)),
        timeoutMs: Math.max(1, Math.round(timeoutSeconds * MS_PER_SECOND)),
        userAgent: config.userAgent,
        maxRedirects: config.maxRedirects,
        acceptLanguage,
        allowInternal,
      };

      const outcome = await backend.fetch(request);

      if (!outcome.ok) {
        const isInternalRefusal = outcome.error.code === "internal_address_blocked";
        const error = isInternalRefusal
          ? { ...outcome.error, message: `${outcome.error.message} ${internalAdvice}` }
          : outcome.error;
        return failure(input.url, error);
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
