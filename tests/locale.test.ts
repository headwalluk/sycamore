import { describe, expect, it } from "vitest";
import {
  HARD_FALLBACK_LOCALE,
  parseLangString,
  resolveLocale,
  tryValidateBcp47,
  validateBcp47,
} from "../src/locale/index.js";

describe("validateBcp47", () => {
  it("accepts well-formed tags and returns the canonical form", () => {
    expect(validateBcp47("en-GB")).toBe("en-GB");
    expect(validateBcp47("fr-FR")).toBe("fr-FR");
    expect(validateBcp47("zh-Hant-HK")).toBe("zh-Hant-HK");
  });

  it("canonicalises casing", () => {
    expect(validateBcp47("en-gb")).toBe("en-GB");
    expect(validateBcp47("FR-fr")).toBe("fr-FR");
  });

  it("accepts language-only tags", () => {
    expect(validateBcp47("en")).toBe("en");
    expect(validateBcp47("ar")).toBe("ar");
  });

  it("throws on empty / non-string / garbage input with a clear message", () => {
    expect(() => validateBcp47("")).toThrow(/Invalid locale/);
    expect(() => validateBcp47("   ")).toThrow(/Invalid locale/);
    expect(() => validateBcp47("not a tag")).toThrow(/Invalid locale/);
    expect(() => validateBcp47("x".repeat(100))).toThrow(/Invalid locale/);
  });

  it("uses the supplied context in error messages", () => {
    expect(() => validateBcp47("not a tag", "agent.locale")).toThrow(/Invalid agent.locale/);
  });
});

describe("tryValidateBcp47", () => {
  it("returns the canonical form on valid input", () => {
    expect(tryValidateBcp47("en-gb")).toBe("en-GB");
  });

  it("returns undefined on invalid / missing input rather than throwing", () => {
    expect(tryValidateBcp47(undefined)).toBeUndefined();
    expect(tryValidateBcp47(null)).toBeUndefined();
    expect(tryValidateBcp47("")).toBeUndefined();
    expect(tryValidateBcp47("not a tag")).toBeUndefined();
  });
});

describe("parseLangString", () => {
  it("converts glibc-style strings to BCP-47", () => {
    expect(parseLangString("en_GB.UTF-8")).toBe("en-GB");
    expect(parseLangString("fr_FR")).toBe("fr-FR");
    expect(parseLangString("zh_Hant_HK")).toBe("zh-Hant-HK");
  });

  it("strips modifiers", () => {
    expect(parseLangString("fr_FR@euro")).toBe("fr-FR");
  });

  it("returns undefined for POSIX placeholders", () => {
    expect(parseLangString("C")).toBeUndefined();
    expect(parseLangString("POSIX")).toBeUndefined();
    expect(parseLangString("C.UTF-8")).toBeUndefined();
  });

  it("returns undefined for missing / empty / garbage input", () => {
    expect(parseLangString(undefined)).toBeUndefined();
    expect(parseLangString(null)).toBeUndefined();
    expect(parseLangString("")).toBeUndefined();
    expect(parseLangString("   ")).toBeUndefined();
    expect(parseLangString("not a lang")).toBeUndefined();
  });
});

describe("resolveLocale", () => {
  it("prefers task over conversation over global over host", () => {
    expect(
      resolveLocale({
        taskLocale: "ja-JP",
        conversationLocale: "fr-FR",
        globalLocale: "de-DE",
        hostLocale: "en-GB",
      }),
    ).toBe("ja-JP");

    expect(
      resolveLocale({
        conversationLocale: "fr-FR",
        globalLocale: "de-DE",
        hostLocale: "en-GB",
      }),
    ).toBe("fr-FR");

    expect(
      resolveLocale({
        globalLocale: "de-DE",
        hostLocale: "en-GB",
      }),
    ).toBe("de-DE");

    expect(resolveLocale({ hostLocale: "en-GB" })).toBe("en-GB");
  });

  it("falls back to HARD_FALLBACK_LOCALE when every rung is empty", () => {
    expect(resolveLocale({})).toBe(HARD_FALLBACK_LOCALE);
    expect(
      resolveLocale({
        taskLocale: null,
        conversationLocale: null,
        globalLocale: null,
        hostLocale: null,
      }),
    ).toBe(HARD_FALLBACK_LOCALE);
  });

  it("treats empty strings as absent", () => {
    expect(
      resolveLocale({
        taskLocale: "",
        conversationLocale: "   ",
        globalLocale: "fr-FR",
      }),
    ).toBe("fr-FR");
  });
});
