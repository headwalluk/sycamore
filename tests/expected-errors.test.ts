import { describe, expect, it } from "vitest";
import {
  errnoCode,
  hasErrnoCode,
  rethrowUnlessErrno,
  rethrowUnlessInvalidUrl,
  rethrowUnlessRangeError,
  rethrowUnlessSyntaxError,
} from "../src/lib/expected-errors.js";

function systemError(code: string): NodeJS.ErrnoException {
  const error: NodeJS.ErrnoException = new Error(`${code}: something happened`);
  error.code = code;
  return error;
}

describe("errnoCode and hasErrnoCode", () => {
  it("reads the code of a Node system error", () => {
    expect(errnoCode(systemError("ENOENT"))).toBe("ENOENT");
    expect(hasErrnoCode(systemError("EACCES"), "ENOENT", "EACCES")).toBe(true);
  });

  it("finds no code on a plain error, a string or null", () => {
    expect(errnoCode(new Error("plain"))).toBeUndefined();
    expect(errnoCode("ENOENT")).toBeUndefined();
    expect(errnoCode(null)).toBeUndefined();
    expect(hasErrnoCode(new Error("plain"), "ENOENT")).toBe(false);
  });
});

describe("rethrowUnlessErrno", () => {
  it("lets an expected code through", () => {
    expect(() => rethrowUnlessErrno(systemError("ENOENT"), "ENOENT")).not.toThrow();
  });

  it("rethrows any other code, and errors with none", () => {
    const denied = systemError("EACCES");
    const plain = new Error("plain");

    expect(() => rethrowUnlessErrno(denied, "ENOENT")).toThrow(denied);
    expect(() => rethrowUnlessErrno(plain, "ENOENT")).toThrow(plain);
  });
});

describe("rethrowUnlessSyntaxError", () => {
  it("lets JSON.parse's error through and rethrows anything else", () => {
    let parseError: unknown;
    try {
      JSON.parse("{not json");
    } catch (error) {
      parseError = error;
    }
    const other = new TypeError("not a parse error");

    expect(() => rethrowUnlessSyntaxError(parseError)).not.toThrow();
    expect(() => rethrowUnlessSyntaxError(other)).toThrow(other);
  });
});

describe("rethrowUnlessRangeError and rethrowUnlessInvalidUrl", () => {
  it("let an unknown charset and a malformed URL through", () => {
    let charsetError: unknown;
    try {
      new TextDecoder("no-such-charset");
    } catch (error) {
      charsetError = error;
    }
    let urlError: unknown;
    try {
      new URL("not a url");
    } catch (error) {
      urlError = error;
    }

    expect(() => rethrowUnlessRangeError(charsetError)).not.toThrow();
    expect(() => rethrowUnlessInvalidUrl(urlError)).not.toThrow();
  });

  it("rethrow errors of any other kind", () => {
    const other = new Error("something else");

    expect(() => rethrowUnlessRangeError(other)).toThrow(other);
    expect(() => rethrowUnlessInvalidUrl(other)).toThrow(other);
  });
});
