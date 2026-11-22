/**
 * `native-readability` backend for `web_fetch`.
 *
 * Node's built-in `fetch` plus `linkedom` + `@mozilla/readability` for
 * main-content extraction, plus `turndown` for HTML → markdown.
 *
 * No API key, no third-party network dependency beyond the target URL.
 * Handles the ~70% case of well-formed news / blog / docs pages. Fails
 * gracefully on JS-rendered SPAs — the operator can switch to a
 * JS-capable backend (`jina`, later `playwright-local`) when needed.
 */

import { Readability } from "@mozilla/readability";
import { parseHTML } from "linkedom";
import TurndownService from "turndown";
import { log } from "../../../lib/log.js";
import type {
  NormalizedWebFetchRequest,
  WebFetchBackend,
  WebFetchBackendOutcome,
  WebFetchBackendResult,
  WebFetchError,
} from "../types.js";

// ── Constants ────────────────────────────────────────────────────

const BACKEND_NAME = "native-readability";

/**
 * Content types we'll render through Readability + turndown. Anything
 * outside this set either returns verbatim (text/plain, text/markdown)
 * or returns a short descriptor (binary types).
 */
const HTML_CONTENT_TYPES = ["text/html", "application/xhtml+xml"];
const PLAINTEXT_CONTENT_TYPES = ["text/plain", "text/markdown", "text/x-markdown"];

// ── Public backend ───────────────────────────────────────────────

export const nativeReadabilityBackend: WebFetchBackend = {
  name: BACKEND_NAME,

  async fetch(request: NormalizedWebFetchRequest): Promise<WebFetchBackendOutcome> {
    const fetched = await performFetch(request);
    if (!fetched.ok) return fetched;

    const { status, finalUrl, contentType, buffer, truncated, bytesFetched } = fetched.value;

    const baseContentType = contentType.split(";")[0]?.trim().toLowerCase() ?? "";
    const charset = extractCharset(contentType) ?? "utf-8";

    // Non-2xx responses are returned as http_error with whatever body we got.
    if (status < 200 || status >= 300) {
      return {
        ok: false,
        error: {
          code: "http_error",
          message: `HTTP ${status} from ${finalUrl}`,
          status,
          provider: BACKEND_NAME,
        },
      };
    }

    // HTML → Readability + turndown.
    if (HTML_CONTENT_TYPES.includes(baseContentType)) {
      const html = decodeBuffer(buffer, charset);
      const rendered = renderHtmlToMarkdown(html, finalUrl);
      if (!rendered.ok) return rendered;
      return wrap({
        final_url: finalUrl,
        status,
        content_type: contentType,
        title: rendered.value.title,
        content: rendered.value.markdown,
        bytes_fetched: bytesFetched,
        truncated,
      });
    }

    // Plain text / markdown → return verbatim.
    if (PLAINTEXT_CONTENT_TYPES.includes(baseContentType)) {
      const text = decodeBuffer(buffer, charset);
      return wrap({
        final_url: finalUrl,
        status,
        content_type: contentType,
        content: text,
        bytes_fetched: bytesFetched,
        truncated,
      });
    }

    // Everything else: short descriptor instead of bytes.
    const sizeLabel = formatBytes(bytesFetched);
    return wrap({
      final_url: finalUrl,
      status,
      content_type: contentType,
      content: `[Non-renderable content: ${contentType || "unknown"}, ${sizeLabel}]`,
      bytes_fetched: bytesFetched,
      truncated,
    });
  },
};

function wrap(result: WebFetchBackendResult): WebFetchBackendOutcome {
  return { ok: true, result };
}

// ── HTTP fetch with size cap, timeout, manual redirects ─────────

interface FetchedResponse {
  status: number;
  finalUrl: string;
  contentType: string;
  buffer: Uint8Array;
  bytesFetched: number;
  truncated: boolean;
}

type FetchOutcome = { ok: true; value: FetchedResponse } | { ok: false; error: WebFetchError };

async function performFetch(request: NormalizedWebFetchRequest): Promise<FetchOutcome> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), request.timeoutMs);

  try {
    let currentUrl = request.url;
    let redirectsFollowed = 0;

    while (true) {
      const response = await globalThis.fetch(currentUrl, {
        method: "GET",
        signal: controller.signal,
        redirect: "manual",
        headers: {
          "User-Agent": request.userAgent,
          "Accept-Language": request.acceptLanguage,
          Accept: "text/html,application/xhtml+xml,text/plain,text/markdown;q=0.9,*/*;q=0.5",
        },
      });

      // Manual redirect handling so we can enforce the cap.
      if (response.status >= 300 && response.status < 400 && response.headers.get("location")) {
        if (redirectsFollowed >= request.maxRedirects) {
          return {
            ok: false,
            error: {
              code: "http_error",
              message: `Too many redirects (>${request.maxRedirects}) starting at ${request.url}`,
              status: response.status,
              provider: BACKEND_NAME,
            },
          };
        }
        const location = response.headers.get("location")!;
        currentUrl = new URL(location, currentUrl).toString();
        redirectsFollowed++;
        continue;
      }

      const contentType = response.headers.get("content-type") ?? "";
      const { buffer, bytesFetched, truncated } = await readBodyWithCap(response, request.maxBytes);

      return {
        ok: true,
        value: {
          status: response.status,
          finalUrl: currentUrl,
          contentType,
          buffer,
          bytesFetched,
          truncated,
        },
      };
    }
  } catch (err: unknown) {
    return { ok: false, error: mapFetchError(err, request.url) };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Stream the body into memory up to `maxBytes`. Returns the bytes we
 * read plus the true count (so the audit trail reflects what the origin
 * actually sent, up to the point we stopped reading).
 */
async function readBodyWithCap(
  response: Response,
  maxBytes: number,
): Promise<{ buffer: Uint8Array; bytesFetched: number; truncated: boolean }> {
  if (!response.body) {
    return { buffer: new Uint8Array(0), bytesFetched: 0, truncated: false };
  }

  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  let truncated = false;

  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    if (!value) continue;

    total += value.byteLength;
    if (total > maxBytes) {
      const keep = value.byteLength - (total - maxBytes);
      if (keep > 0) chunks.push(value.subarray(0, keep));
      truncated = true;
      try {
        await reader.cancel();
      } catch {
        /* ignore */
      }
      break;
    }
    chunks.push(value);
  }

  const finalSize = truncated ? maxBytes : total;
  const buffer = new Uint8Array(finalSize);
  let offset = 0;
  for (const chunk of chunks) {
    buffer.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return { buffer, bytesFetched: total, truncated };
}

function mapFetchError(err: unknown, url: string): WebFetchError {
  if (err instanceof Error) {
    if (err.name === "AbortError") {
      return {
        code: "timeout",
        message: `Request timed out: ${url}`,
        provider: BACKEND_NAME,
      };
    }
    return {
      code: "network_error",
      message: `${err.name}: ${err.message}`,
      provider: BACKEND_NAME,
    };
  }
  return {
    code: "network_error",
    message: `Unknown fetch error for ${url}`,
    provider: BACKEND_NAME,
  };
}

// ── HTML → markdown ──────────────────────────────────────────────

type RenderOutcome =
  | { ok: true; value: { title: string | undefined; markdown: string } }
  | { ok: false; error: WebFetchError };

function renderHtmlToMarkdown(html: string, baseUrl: string): RenderOutcome {
  try {
    const { document } = parseHTML(html);

    // Readability wants standard DOM APIs; linkedom provides them.
    // lib.dom isn't in tsconfig (we're a Node project), so the cast is
    // the kind of boundary cast CLAUDE.md permits — linkedom's Document
    // is structurally compatible with what Readability expects.
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const article = new Readability(document as any).parse();

    if (!article || !article.content) {
      // Fall back to the full body HTML if Readability couldn't extract
      // an article — better to return something than nothing.
      const bodyHtml = document.body?.innerHTML ?? html;
      const fallbackTitle = document.querySelector("title")?.textContent?.trim() || undefined;
      return {
        ok: true,
        value: {
          title: fallbackTitle,
          markdown: htmlToMarkdown(bodyHtml),
        },
      };
    }

    const markdown = htmlToMarkdown(article.content);
    const title = article.title?.trim() || undefined;

    log.debug("web_fetch rendered article", {
      backend: BACKEND_NAME,
      url: baseUrl,
      title,
      markdown_chars: markdown.length,
    });

    return { ok: true, value: { title, markdown } };
  } catch (err: unknown) {
    return {
      ok: false,
      error: {
        code: "parse_failed",
        message: `Failed to parse HTML: ${(err as Error).message}`,
        provider: BACKEND_NAME,
      },
    };
  }
}

function htmlToMarkdown(html: string): string {
  const turndown = new TurndownService({
    headingStyle: "atx",
    codeBlockStyle: "fenced",
    bulletListMarker: "-",
    linkStyle: "inlined",
  });
  registerBareCodeBlockRule(turndown);
  return turndown.turndown(html).trim();
}

// ── Bare `<pre>` code-block rule ─────────────────────────────────

const MIN_CODE_FENCE_LENGTH = 3;
const CODE_FENCE_CHAR = "`";

/**
 * The slice of DOM node shape the bare-`<pre>` rule reads. The project's
 * tsconfig omits `lib.dom`, so we type against this structural shape rather
 * than the global `Node` / `HTMLElement`.
 */
interface PreLikeNode {
  nodeName: string;
  firstChild: { nodeName: string } | null;
  textContent: string | null;
}

/**
 * Teach turndown to treat a `<pre>` that does NOT wrap a `<code>` element as
 * a fenced code block.
 *
 * turndown's built-in fenced-code rule only fires when a `<pre>`'s first child
 * is a `<code>`. WordPress and most syntax-highlighter plugins emit bare
 * `<pre>` — raw text, or `<span>` soup with per-token classes — with no inner
 * `<code>`. Those fall through to turndown's ordinary text path, which
 * backslash-escapes every markdown-significant character (`$items\[0\]`,
 * `\_hidden\_`, `\*ptr`, `$x\->prop`). The result is code peppered with
 * stray backslashes — the M32.1 symptom.
 *
 * We pull the node's raw `textContent` (already unescaped, with any `<span>`
 * soup flattened to its text) and wrap it in a fence sized to outlast any run
 * of backticks the code itself contains. `<pre><code>` blocks are left to the
 * built-in rule.
 */
function registerBareCodeBlockRule(turndown: TurndownService): void {
  turndown.addRule("bareFencedPre", {
    filter: (node) => {
      const pre = node as unknown as PreLikeNode;
      return pre.nodeName === "PRE" && !wrapsCodeElement(pre);
    },
    replacement: (_content, node) => {
      const pre = node as unknown as PreLikeNode;
      const code = (pre.textContent ?? "").replace(/^\n+|\n+$/g, "");
      const fence = codeFenceFor(code);
      return `\n\n${fence}\n${code}\n${fence}\n\n`;
    },
  });
}

/** True when the built-in fenced-code rule already covers this `<pre>`. */
function wrapsCodeElement(node: PreLikeNode): boolean {
  return node.firstChild !== null && node.firstChild.nodeName === "CODE";
}

/** A backtick fence at least one tick longer than any run inside `code`. */
function codeFenceFor(code: string): string {
  let fenceLength = MIN_CODE_FENCE_LENGTH;
  for (const run of code.match(/`+/g) ?? []) {
    if (run.length >= fenceLength) {
      fenceLength = run.length + 1;
    }
  }
  return CODE_FENCE_CHAR.repeat(fenceLength);
}

// ── Encoding + utility ───────────────────────────────────────────

function extractCharset(contentType: string): string | undefined {
  const match = /charset=([^;]+)/i.exec(contentType);
  return match ? match[1].trim().toLowerCase() : undefined;
}

function decodeBuffer(buffer: Uint8Array, charset: string): string {
  try {
    return new TextDecoder(charset).decode(buffer);
  } catch {
    // Unknown charset — fall back to utf-8, which is correct ~98% of the time.
    return new TextDecoder("utf-8").decode(buffer);
  }
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}
