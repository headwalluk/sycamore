import { createServer, type Server } from "node:http";
import { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { nativeReadabilityBackend } from "../src/tools/web-fetch/backends/native-readability.js";
import type { NormalizedWebFetchRequest } from "../src/tools/web-fetch/types.js";

interface FixtureRoute {
  status?: number;
  headers?: Record<string, string>;
  body?: string | Buffer;
  /** Custom handler for redirect chains / timeouts / etc. */
  handler?: (url: URL, res: import("node:http").ServerResponse) => void;
}

function startFixtureServer(routes: Record<string, FixtureRoute>): Promise<{
  server: Server;
  base: string;
}> {
  return new Promise((resolveReady) => {
    const server = createServer((req, res) => {
      const url = new URL(req.url ?? "/", `http://localhost`);
      const route = routes[url.pathname];
      if (!route) {
        res.statusCode = 404;
        res.end("not found");
        return;
      }
      if (route.handler) {
        route.handler(url, res);
        return;
      }
      res.statusCode = route.status ?? 200;
      for (const [k, v] of Object.entries(route.headers ?? {})) {
        res.setHeader(k, v);
      }
      res.end(route.body ?? "");
    });
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address() as AddressInfo;
      resolveReady({ server, base: `http://127.0.0.1:${port}` });
    });
  });
}

const HTML_ARTICLE = `<!DOCTYPE html>
<html lang="en">
  <head><title>The Quick Brown Fox</title></head>
  <body>
    <nav>skip this nav</nav>
    <article>
      <h1>The Quick Brown Fox</h1>
      <p>The quick brown fox jumps over the lazy dog. The quick brown fox jumps over the lazy dog.</p>
      <p>This is the second paragraph, which continues the theme. It needs enough text for Readability to recognise the article as content rather than boilerplate, so here is some more padding prose.</p>
      <h2>A heading</h2>
      <p>Another paragraph under the heading. More words, more signal, less noise. The quick brown fox is industrious.</p>
    </article>
    <footer>skip this footer</footer>
  </body>
</html>`;

/**
 * An article whose body carries a PHP snippet in a bare `<pre>` (no inner
 * `<code>`) — the WordPress / syntax-highlighter shape that drove M32.1. The
 * snippet deliberately packs markdown-significant characters (`[`, `_`, `*`,
 * `->`) so that any backslash-escaping regression is visible. Surrounding
 * prose gives Readability enough signal to keep the article (and the `<pre>`).
 */
const HTML_WITH_BARE_PRE = `<!DOCTYPE html>
<html lang="en">
  <head><title>Autocomplete Virtual Orders</title></head>
  <body>
    <article>
      <h1>Autocomplete Virtual Orders for WooCommerce</h1>
      <p>This plugin auto-completes orders that contain only virtual, downloadable products. The quick brown fox jumps over the lazy dog, and so does the order status filter below.</p>
      <p>The core of it is a single filter hooked into WooCommerce. Drop this in your theme's functions.php to mark qualifying orders complete on payment:</p>
      <pre>add_filter( 'woocommerce_payment_complete_order_status', function( $status, $order_id, $order ) {
    $items_processed = $order->get_items();
    if ( empty( $items_processed[0] ) ) {
        return $status; // note_the_underscores and *pointers* survive verbatim
    }
    return 'completed';
}, 10, 3 );</pre>
      <p>That is the entire integration. More prose here so Readability is confident this is article content rather than navigation boilerplate or a sidebar widget.</p>
    </article>
  </body>
</html>`;

/** Same snippet, but wrapped in `<pre><code>` — turndown's built-in path. */
const HTML_WITH_PRE_CODE = HTML_WITH_BARE_PRE.replace("<pre>", "<pre><code>").replace(
  "</pre>",
  "</code></pre>",
);

/**
 * Syntax-highlighter output: a bare `<pre>` whose tokens are wrapped in
 * per-token `<span class="...">`. textContent must flatten to clean code.
 */
const HTML_WITH_SPAN_SOUP_PRE = `<!DOCTYPE html>
<html lang="en">
  <head><title>Highlighted Snippet</title></head>
  <body>
    <article>
      <h1>Highlighted Snippet</h1>
      <p>The quick brown fox jumps over the lazy dog. Here is a highlighted snippet rendered by a syntax-highlighting plugin, with every token wrapped in its own span element for colouring.</p>
      <pre><span class="k">if</span> ( <span class="v">$order</span>-&gt;<span class="m">has_downloadable_item</span>() ) { <span class="c">// _flag_ *it*</span> }</pre>
      <p>More prose so Readability keeps the block as part of the main article content and does not discard it as chrome.</p>
    </article>
  </body>
</html>`;

function makeRequest(
  url: string,
  overrides: Partial<NormalizedWebFetchRequest> = {},
): NormalizedWebFetchRequest {
  return {
    url,
    maxBytes: 5 * 1024 * 1024,
    timeoutMs: 5000,
    userAgent: "Sycamore-test/0.0",
    maxRedirects: 5,
    acceptLanguage: "en-GB",
    // The fixture server listens on 127.0.0.1.
    allowInternal: true,
    ...overrides,
  };
}

describe("nativeReadabilityBackend", () => {
  let server: Server;
  let base: string;
  let lastAcceptLanguage: string | undefined;

  beforeAll(async () => {
    const started = await startFixtureServer({
      "/echo-accept-language": {
        handler: (unusedUrl, res) => {
          const req = (res as unknown as { req: { headers: Record<string, string> } }).req;
          lastAcceptLanguage = req.headers["accept-language"];
          res.statusCode = 200;
          res.setHeader("content-type", "text/plain");
          res.end(lastAcceptLanguage ?? "");
        },
      },
      "/article": {
        headers: { "content-type": "text/html; charset=utf-8" },
        body: HTML_ARTICLE,
      },
      "/bare-pre": {
        headers: { "content-type": "text/html; charset=utf-8" },
        body: HTML_WITH_BARE_PRE,
      },
      "/pre-code": {
        headers: { "content-type": "text/html; charset=utf-8" },
        body: HTML_WITH_PRE_CODE,
      },
      "/span-soup-pre": {
        headers: { "content-type": "text/html; charset=utf-8" },
        body: HTML_WITH_SPAN_SOUP_PRE,
      },
      "/plain": {
        headers: { "content-type": "text/plain; charset=utf-8" },
        body: "hello plain text",
      },
      "/binary": {
        headers: { "content-type": "image/png" },
        body: Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
      },
      "/not-found": {
        status: 404,
        headers: { "content-type": "text/html" },
        body: "<h1>nope</h1>",
      },
      "/redirect-final": {
        headers: { "content-type": "text/html; charset=utf-8" },
        body: HTML_ARTICLE,
      },
      "/redirect-once": {
        handler: (unusedUrl, res) => {
          res.statusCode = 302;
          res.setHeader("location", "/redirect-final");
          res.end();
        },
      },
      "/redirect-loop": {
        handler: (unusedUrl, res) => {
          res.statusCode = 302;
          res.setHeader("location", "/redirect-loop");
          res.end();
        },
      },
      "/big": {
        handler: (unusedUrl, res) => {
          res.statusCode = 200;
          res.setHeader("content-type", "text/html; charset=utf-8");
          res.write("<html><body><article><h1>big</h1><p>");
          res.write("x".repeat(20_000));
          res.write("</p></article></body></html>");
          res.end();
        },
      },
      "/slow": {
        handler: (unusedUrl, res) => {
          setTimeout(() => {
            res.statusCode = 200;
            res.setHeader("content-type", "text/html");
            res.end("<html><body>too late</body></html>");
          }, 1_000);
        },
      },
    });
    server = started.server;
    base = started.base;
  });

  afterAll(() => {
    server.close();
  });

  it("fetches HTML and returns markdown with title", async () => {
    const outcome = await nativeReadabilityBackend.fetch(makeRequest(`${base}/article`));
    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    expect(outcome.result.status).toBe(200);
    expect(outcome.result.title).toBe("The Quick Brown Fox");
    expect(outcome.result.content).toMatch(/quick brown fox/i);
    expect(outcome.result.content).toMatch(/## A heading/);
    expect(outcome.result.truncated).toBe(false);
    expect(outcome.result.bytes_fetched).toBeGreaterThan(0);
  });

  it("renders a bare <pre> code block as a fence without backslash-escaping the code", async () => {
    const outcome = await nativeReadabilityBackend.fetch(makeRequest(`${base}/bare-pre`));
    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    const { content } = outcome.result;

    // It is fenced…
    expect(content).toMatch(/```/);
    // …and the markdown-significant characters survive verbatim — no backslashes.
    expect(content).toContain("$items_processed[0]");
    expect(content).toContain("note_the_underscores and *pointers* survive verbatim");
    expect(content).toContain("$order->get_items()");
    expect(content).not.toMatch(/\\[[\]_*`>-]/);
  });

  it("leaves <pre><code> blocks fenced and unescaped (regression guard)", async () => {
    const outcome = await nativeReadabilityBackend.fetch(makeRequest(`${base}/pre-code`));
    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    const { content } = outcome.result;
    expect(content).toMatch(/```/);
    expect(content).toContain("$items_processed[0]");
    expect(content).not.toMatch(/\\[[\]_*`>-]/);
  });

  it("flattens syntax-highlighter <span> soup in a bare <pre> to clean fenced code", async () => {
    const outcome = await nativeReadabilityBackend.fetch(makeRequest(`${base}/span-soup-pre`));
    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    const { content } = outcome.result;
    expect(content).toMatch(/```/);
    expect(content).toContain("if ( $order->has_downloadable_item() ) { // _flag_ *it* }");
    expect(content).not.toMatch(/\\[[\]_*`>-]/);
  });

  it("sends the configured Accept-Language header to the origin", async () => {
    const outcome = await nativeReadabilityBackend.fetch(
      makeRequest(`${base}/echo-accept-language`, { acceptLanguage: "fr-FR" }),
    );
    expect(outcome.ok).toBe(true);
    expect(lastAcceptLanguage).toBe("fr-FR");
  });

  it("returns plain text verbatim", async () => {
    const outcome = await nativeReadabilityBackend.fetch(makeRequest(`${base}/plain`));
    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    expect(outcome.result.content).toBe("hello plain text");
  });

  it("returns a short descriptor for binary content", async () => {
    const outcome = await nativeReadabilityBackend.fetch(makeRequest(`${base}/binary`));
    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    expect(outcome.result.content).toMatch(/\[Non-renderable content: image\/png/);
  });

  it("surfaces non-2xx as http_error", async () => {
    const outcome = await nativeReadabilityBackend.fetch(makeRequest(`${base}/not-found`));
    expect(outcome.ok).toBe(false);
    if (outcome.ok) return;
    expect(outcome.error.code).toBe("http_error");
    expect(outcome.error.status).toBe(404);
  });

  it("follows redirects up to the cap and records the final URL", async () => {
    const outcome = await nativeReadabilityBackend.fetch(makeRequest(`${base}/redirect-once`));
    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    expect(outcome.result.final_url).toBe(`${base}/redirect-final`);
    expect(outcome.result.title).toBe("The Quick Brown Fox");
  });

  it("rejects redirect loops that exceed the cap", async () => {
    const outcome = await nativeReadabilityBackend.fetch(
      makeRequest(`${base}/redirect-loop`, { maxRedirects: 3 }),
    );
    expect(outcome.ok).toBe(false);
    if (outcome.ok) return;
    expect(outcome.error.code).toBe("http_error");
    expect(outcome.error.message).toMatch(/Too many redirects/);
  });

  it("truncates oversized bodies and flags truncated=true", async () => {
    const outcome = await nativeReadabilityBackend.fetch(
      makeRequest(`${base}/big`, { maxBytes: 1024 }),
    );
    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    expect(outcome.result.truncated).toBe(true);
    expect(outcome.result.bytes_fetched).toBeGreaterThan(1024);
  });

  it("returns timeout error when the server exceeds timeoutMs", async () => {
    const outcome = await nativeReadabilityBackend.fetch(
      makeRequest(`${base}/slow`, { timeoutMs: 100 }),
    );
    expect(outcome.ok).toBe(false);
    if (outcome.ok) return;
    expect(outcome.error.code).toBe("timeout");
  });

  it("returns network_error for unreachable hosts", async () => {
    const outcome = await nativeReadabilityBackend.fetch(
      makeRequest("http://127.0.0.1:1/unreachable"),
    );
    expect(outcome.ok).toBe(false);
    if (outcome.ok) return;
    expect(outcome.error.code).toBe("network_error");
  });
});
