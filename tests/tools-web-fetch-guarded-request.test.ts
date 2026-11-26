/**
 * The web_fetch destination policy at connection time: the guarded DNS
 * lookup, the per-hop redirect checks, and robots.txt held to the same
 * policy as the page.
 *
 * The fixture server listens on 127.0.0.1, which is itself internal. To
 * show that a connection goes to the address the guarded lookup checked,
 * the tests use a made-up hostname that only an injected resolver knows:
 * if the request reaches the fixture, it connected to the resolver's
 * answer, not to anything the system DNS returned.
 */

import { createServer, type Server } from "node:http";
import type { LookupAddress } from "node:dns";
import type { AddressInfo } from "node:net";
import { Readable } from "node:stream";
import { gzipSync } from "node:zlib";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  type DnsResolver,
  guardedLookup,
  InternalAddressError,
} from "../src/tools/web-fetch/address-policy.js";
import { nativeReadabilityBackend } from "../src/tools/web-fetch/backends/native-readability.js";
import {
  followRedirects,
  type GuardedResponse,
  guardedGet,
  readBodyWithCap,
} from "../src/tools/web-fetch/guarded-request.js";
import { guardedRobotsFetcher } from "../src/tools/web-fetch/robots.js";

const FIXTURE_HOST = "larkspur.example.test";
const ROBOTS_BYTES = 600 * 1024;
const ROBOTS_CAP_BYTES = 512 * 1024;

function resolverFor(table: Record<string, string[]>): DnsResolver {
  return (hostname, unusedOptions, callback) => {
    const addresses = table[hostname];
    if (!addresses) {
      callback(Object.assign(new Error(`no such host ${hostname}`), { code: "ENOTFOUND" }), []);
      return;
    }
    const answers: LookupAddress[] = addresses.map((address) => ({
      address,
      family: address.includes(":") ? 6 : 4,
    }));
    callback(null, answers);
  };
}

function lookupResult(
  allowInternal: boolean,
  resolver: DnsResolver,
  hostname: string,
): Promise<{ address: string; family?: number }> {
  return new Promise((resolve, reject) => {
    guardedLookup(allowInternal, resolver)(hostname, {}, (err, address, family) => {
      if (err) reject(err);
      else resolve({ address: address as string, family });
    });
  });
}

function signal(): AbortSignal {
  return AbortSignal.timeout(5000);
}

describe("guardedLookup", () => {
  const resolver = resolverFor({
    "public.example.test": ["93.184.216.34", "2606:2800:220:1::1"],
    "mixed.example.test": ["93.184.216.34", "10.0.0.5"],
    "rebind.example.test": ["169.254.169.254"],
  });

  it("returns the first answer when every answer is public", async () => {
    const result = await lookupResult(false, resolver, "public.example.test");
    expect(result).toEqual({ address: "93.184.216.34", family: 4 });
  });

  it("refuses a host when any one answer is internal", async () => {
    await expect(lookupResult(false, resolver, "mixed.example.test")).rejects.toBeInstanceOf(
      InternalAddressError,
    );
    await expect(lookupResult(false, resolver, "rebind.example.test")).rejects.toThrow(
      /resolves to internal address 169\.254\.169\.254/,
    );
  });

  it("lets internal answers through when internal fetches are allowed", async () => {
    const result = await lookupResult(true, resolver, "mixed.example.test");
    expect(result.address).toBe("93.184.216.34");
  });

  it("passes DNS failures through unchanged", async () => {
    await expect(lookupResult(false, resolver, "missing.example.test")).rejects.toThrow(
      /no such host/,
    );
  });
});

describe("followRedirects", () => {
  function redirectingGet(location: string): {
    get: (url: URL) => Promise<GuardedResponse>;
    requested: string[];
  } {
    const requested: string[] = [];
    const get = async (url: URL): Promise<GuardedResponse> => {
      requested.push(url.toString());
      const isFirstHop = requested.length === 1;
      if (isFirstHop) {
        return { status: 302, headers: { location }, body: Readable.from([]) };
      }
      return { status: 200, headers: {}, body: Readable.from([Buffer.from("ok")]) };
    };
    return { get, requested };
  }

  const baseOptions = { headers: {}, maxRedirects: 5 };

  it.each([
    ["http://169.254.169.254/latest/meta-data/", "internal_address_blocked"],
    ["http://metadata.internal/", "internal_address_blocked"],
    ["http://[::1]/admin", "internal_address_blocked"],
    ["http://localhost:8080/", "internal_address_blocked"],
    ["file:///etc/passwd", "scheme_not_allowed"],
  ])("refuses a redirect to %s before connecting to it", async (location, code) => {
    const { get, requested } = redirectingGet(location);

    const outcome = await followRedirects("https://news.example.test/story", {
      ...baseOptions,
      signal: signal(),
      allowInternal: false,
      get,
    });

    expect(outcome.ok).toBe(false);
    expect(outcome.ok === false && outcome.code).toBe(code);
    expect(requested).toEqual(["https://news.example.test/story"]);
  });

  it("follows a redirect to an internal address when internal fetches are allowed", async () => {
    const { get, requested } = redirectingGet("http://192.168.1.20/status");

    const outcome = await followRedirects("https://news.example.test/story", {
      ...baseOptions,
      signal: signal(),
      allowInternal: true,
      get,
    });

    expect(outcome.ok).toBe(true);
    expect(outcome.ok && outcome.finalUrl).toBe("http://192.168.1.20/status");
    expect(requested).toHaveLength(2);
  });

  it("resolves a relative redirect against the current URL", async () => {
    const { get, requested } = redirectingGet("/moved");

    const outcome = await followRedirects("https://news.example.test/story", {
      ...baseOptions,
      signal: signal(),
      allowInternal: false,
      get,
    });

    expect(outcome.ok && outcome.finalUrl).toBe("https://news.example.test/moved");
    expect(requested[1]).toBe("https://news.example.test/moved");
  });
});

describe("guarded requests against a local fixture", () => {
  let server: Server;
  let port: number;

  beforeAll(async () => {
    server = createServer((req, res) => {
      if (req.url === "/gzip") {
        res.setHeader("content-encoding", "gzip");
        res.setHeader("content-type", "text/plain");
        res.end(gzipSync(Buffer.from("Robin and Wren, compressed.")));
        return;
      }
      if (req.url === "/robots.txt") {
        res.setHeader("content-type", "text/plain");
        res.end("#".repeat(ROBOTS_BYTES));
        return;
      }
      res.setHeader("content-type", "text/plain");
      res.end(`hello from ${req.headers.host ?? "?"}`);
    });
    await new Promise<void>((ready) => server.listen(0, "127.0.0.1", ready));
    port = (server.address() as AddressInfo).port;
  });

  afterAll(() => {
    server.close();
  });

  const resolver = (): DnsResolver => resolverFor({ [FIXTURE_HOST]: ["127.0.0.1"] });

  it("connects to the address the guarded lookup returned", async () => {
    const response = await guardedGet(new URL(`http://${FIXTURE_HOST}:${port}/`), {
      headers: {},
      signal: signal(),
      allowInternal: true,
      resolver: resolver(),
    });
    const { buffer } = await readBodyWithCap(response.body, 1024);

    expect(response.status).toBe(200);
    expect(Buffer.from(buffer).toString()).toBe(`hello from ${FIXTURE_HOST}:${port}`);
  });

  it("refuses to connect when the host resolves to an internal address", async () => {
    await expect(
      guardedGet(new URL(`http://${FIXTURE_HOST}:${port}/`), {
        headers: {},
        signal: signal(),
        allowInternal: false,
        resolver: resolver(),
      }),
    ).rejects.toBeInstanceOf(InternalAddressError);
  });

  it("never reuses a socket opened under another call's permission", async () => {
    const url = new URL(`http://${FIXTURE_HOST}:${port}/`);
    const allowed = await guardedGet(url, {
      headers: {},
      signal: signal(),
      allowInternal: true,
      resolver: resolver(),
    });
    await readBodyWithCap(allowed.body, 1024);

    await expect(
      guardedGet(url, {
        headers: {},
        signal: signal(),
        allowInternal: false,
        resolver: resolver(),
      }),
    ).rejects.toBeInstanceOf(InternalAddressError);
  });

  it("decompresses a gzip-encoded body", async () => {
    const response = await guardedGet(new URL(`http://127.0.0.1:${port}/gzip`), {
      headers: {},
      signal: signal(),
      allowInternal: true,
    });
    const { buffer } = await readBodyWithCap(response.body, 1024);

    expect(Buffer.from(buffer).toString()).toBe("Robin and Wren, compressed.");
  });

  it("refuses the native backend's fetch of an internal fixture without permission", async () => {
    const outcome = await nativeReadabilityBackend.fetch({
      url: `http://127.0.0.1:${port}/`,
      maxBytes: 1024,
      timeoutMs: 5000,
      userAgent: "Sycamore-test/0.0",
      maxRedirects: 5,
      acceptLanguage: "en-GB",
      allowInternal: false,
    });

    expect(outcome.ok).toBe(false);
    expect(outcome.ok === false && outcome.error.code).toBe("internal_address_blocked");
  });

  it("holds robots.txt to the page's permission and caps its size", async () => {
    const robotsUrl = `http://127.0.0.1:${port}/robots.txt`;

    await expect(
      guardedRobotsFetcher(robotsUrl, { signal: signal(), allowInternal: false }),
    ).rejects.toThrow(/Refusing to fetch internal address/);

    const allowed = await guardedRobotsFetcher(robotsUrl, {
      signal: signal(),
      allowInternal: true,
    });
    expect(allowed.status).toBe(200);
    expect(allowed.text).toHaveLength(ROBOTS_CAP_BYTES);
  });
});
