/**
 * HTTP GET for `web_fetch` with the destination policy applied to every hop.
 *
 * Node's global `fetch` resolves and connects internally, so a check made
 * before it can't control the address it finally uses, and it follows
 * redirects without asking. This module uses `node:http` / `node:https`
 * directly: each request resolves through `guardedLookup`, which refuses an
 * internal answer and hands the socket the address it checked, and
 * `followRedirects` re-applies the whole policy (scheme, host name, IP
 * literal, DNS) to each redirect target before connecting to it.
 *
 * The response body is decompressed (gzip, deflate, brotli) to match what
 * `fetch` did, and left for the caller to read within its own size cap.
 */

import { get as httpGet, type IncomingHttpHeaders, type IncomingMessage } from "node:http";
import { get as httpsGet } from "node:https";
import { isIP } from "node:net";
import type { Readable } from "node:stream";
import { createBrotliDecompress, createGunzip, createInflate } from "node:zlib";
import {
  type DnsResolver,
  guardedLookup,
  InternalAddressError,
  isInternalAddress,
  isInternalHostname,
  unbracketHost,
} from "./address-policy.js";
import type { WebFetchErrorCode } from "./types.js";
import { rethrowUnlessInvalidUrl } from "../../lib/expected-errors.js";

const ALLOWED_SCHEMES = ["http:", "https:"];
const HTTP_REDIRECT_MIN = 300;
const HTTP_REDIRECT_MAX = 399;
const ACCEPT_ENCODING = "gzip, deflate, br";

/** A refusal from the policy, in `web_fetch`'s error vocabulary. */
export interface DestinationRefusal {
  ok: false;
  code: Extract<
    WebFetchErrorCode,
    "invalid_url" | "scheme_not_allowed" | "internal_address_blocked"
  >;
  message: string;
}

export type DestinationCheck = { ok: true; url: URL } | DestinationRefusal;

/** Message used for every internal-address refusal, so callers can add their own advice. */
function internalRefusal(host: string, detail?: string): DestinationRefusal {
  const suffix = detail === undefined ? "" : ` (${detail})`;
  return {
    ok: false,
    code: "internal_address_blocked",
    message: `Refusing to fetch internal address: ${host}${suffix}.`,
  };
}

/**
 * The checks that need no network: a parseable http(s) URL with a host, and
 * when internal destinations aren't allowed, a host that isn't internal by
 * name or by IP literal. DNS answers are checked at connect time.
 */
export function checkDestination(raw: string, allowInternal: boolean): DestinationCheck {
  let url: URL;
  try {
    url = new URL(raw);
  } catch (error) {
    rethrowUnlessInvalidUrl(error);
    return { ok: false, code: "invalid_url", message: `Malformed URL: ${raw}` };
  }
  if (!ALLOWED_SCHEMES.includes(url.protocol)) {
    return {
      ok: false,
      code: "scheme_not_allowed",
      message: `Scheme "${url.protocol}" not allowed. Use http:// or https://.`,
    };
  }
  const host = unbracketHost(url.hostname.toLowerCase());
  if (host === "") {
    return { ok: false, code: "invalid_url", message: `URL has no host: ${raw}` };
  }
  if (allowInternal) {
    return { ok: true, url };
  }
  const isLiteral = isIP(host) !== 0;
  if (isLiteral && isInternalAddress(host)) {
    return internalRefusal(host);
  }
  if (!isLiteral && isInternalHostname(host)) {
    return internalRefusal(host);
  }
  return { ok: true, url };
}

/** One response, headers read, body not yet consumed (decompressed). */
export interface GuardedResponse {
  status: number;
  headers: IncomingHttpHeaders;
  body: Readable;
}

export interface GuardedGetOptions {
  headers: Record<string, string>;
  signal: AbortSignal;
  allowInternal: boolean;
  /** Test seam: the DNS resolver behind the guarded lookup. */
  resolver?: DnsResolver;
}

function decodedBody(response: IncomingMessage): Readable {
  const encoding = (response.headers["content-encoding"] ?? "").trim().toLowerCase();
  if (encoding === "gzip" || encoding === "x-gzip") return response.pipe(createGunzip());
  if (encoding === "deflate") return response.pipe(createInflate());
  if (encoding === "br") return response.pipe(createBrotliDecompress());
  return response;
}

/**
 * One GET, no redirects followed. The URL must already have passed
 * `checkDestination`; host names resolve through the guarded lookup, so an
 * internal DNS answer rejects with `InternalAddressError`.
 */
export function guardedGet(url: URL, options: GuardedGetOptions): Promise<GuardedResponse> {
  const get = url.protocol === "https:" ? httpsGet : httpGet;
  return new Promise((resolve, reject) => {
    const request = get(
      url,
      {
        headers: { ...options.headers, "Accept-Encoding": ACCEPT_ENCODING },
        signal: options.signal,
        lookup: guardedLookup(options.allowInternal, options.resolver),
        // No pooled sockets: a kept-alive connection skips the lookup, so a
        // socket opened under one call's permission could serve another's.
        agent: false,
      },
      (response) => {
        const body = decodedBody(response);
        // A decompression error surfaces on the body stream, where the reader sees it.
        resolve({ status: response.statusCode ?? 0, headers: response.headers, body });
      },
    );
    request.on("error", reject);
  });
}

export interface FollowOptions extends GuardedGetOptions {
  maxRedirects: number;
  /** Test seam: the single-hop GET (`guardedGet` by default). */
  get?: (url: URL, options: GuardedGetOptions) => Promise<GuardedResponse>;
}

export type FollowOutcome =
  | { ok: true; response: GuardedResponse; finalUrl: string }
  | { ok: false; code: WebFetchErrorCode; message: string; status?: number };

function isRedirect(response: GuardedResponse): boolean {
  const isRedirectStatus =
    response.status >= HTTP_REDIRECT_MIN && response.status <= HTTP_REDIRECT_MAX;
  return isRedirectStatus && typeof response.headers.location === "string";
}

/**
 * GET `startUrl`, following up to `maxRedirects` redirects. Every hop,
 * the first included, passes the full destination policy before any
 * connection is made. Network errors other than a policy refusal reject,
 * for the caller to map.
 */
export async function followRedirects(
  startUrl: string,
  options: FollowOptions,
): Promise<FollowOutcome> {
  let currentUrl = startUrl;
  let redirectsFollowed = 0;

  while (true) {
    const check = checkDestination(currentUrl, options.allowInternal);
    if (!check.ok) {
      return check;
    }

    let response: GuardedResponse;
    try {
      response = await (options.get ?? guardedGet)(check.url, options);
    } catch (err: unknown) {
      if (err instanceof InternalAddressError) {
        return internalRefusal(err.hostname, `resolves to ${err.address}`);
      }
      throw err;
    }

    if (!isRedirect(response)) {
      return { ok: true, response, finalUrl: check.url.toString() };
    }

    // Nothing reads a redirect's body; let it drain so the socket is freed.
    response.body.resume();
    if (redirectsFollowed >= options.maxRedirects) {
      return {
        ok: false,
        code: "http_error",
        message: `Too many redirects (>${options.maxRedirects}) starting at ${startUrl}`,
        status: response.status,
      };
    }
    currentUrl = new URL(response.headers.location as string, check.url).toString();
    redirectsFollowed++;
  }
}

/**
 * Read a body into memory up to `maxBytes`, stopping (and destroying the
 * stream) at the cap. `bytesFetched` counts what arrived, up to the stop.
 */
export async function readBodyWithCap(
  body: Readable,
  maxBytes: number,
): Promise<{ buffer: Uint8Array; bytesFetched: number; truncated: boolean }> {
  const chunks: Buffer[] = [];
  let total = 0;
  let truncated = false;

  for await (const chunk of body) {
    const piece = chunk as Buffer;
    total += piece.byteLength;
    if (total > maxBytes) {
      const keep = piece.byteLength - (total - maxBytes);
      if (keep > 0) chunks.push(piece.subarray(0, keep));
      truncated = true;
      body.destroy();
      break;
    }
    chunks.push(piece);
  }

  const buffer = new Uint8Array(Buffer.concat(chunks));
  return { buffer, bytesFetched: total, truncated };
}
