import { describe, expect, it } from "vitest";
import { MIN_REDACTED_SECRET_LENGTH, SecretRedactor } from "../src/lib/secret-redactor.js";

describe("SecretRedactor", () => {
  it("replaces every copy of a held value with a placeholder naming it", () => {
    const redactor = new SecretRedactor();
    redactor.add("providers.anthropic.api_key", "sk-ant-fake-0123456789");

    const result = redactor.redact(
      'api_key = "sk-ant-fake-0123456789"\nagain sk-ant-fake-0123456789',
    );

    expect(result.text).toBe(
      'api_key = "[redacted secret: providers.anthropic.api_key]"\n' +
        "again [redacted secret: providers.anthropic.api_key]",
    );
    expect(result.labels).toEqual(["providers.anthropic.api_key"]);
  });

  it("leaves text without a held value unchanged and reports nothing", () => {
    const redactor = new SecretRedactor();
    redactor.add("vulnz_password", "correct-horse-battery");

    expect(redactor.redact("nothing to see")).toEqual({ text: "nothing to see", labels: [] });
  });

  it("ignores values too short to redact safely", () => {
    const redactor = new SecretRedactor();
    const short = "x".repeat(MIN_REDACTED_SECRET_LENGTH - 1);

    expect(redactor.add("pin", short)).toBe(false);
    expect(redactor.size).toBe(0);
    expect(redactor.redact(`the pin is ${short}`).labels).toEqual([]);
  });

  it("finds a value written escaped inside a JSON string", () => {
    const redactor = new SecretRedactor();
    redactor.add("quoted_password", 'pa"ss\\word-1234');
    const serialised = JSON.stringify({ stdout: 'pa"ss\\word-1234' });

    const result = redactor.redact(serialised);

    expect(result.text).toBe('{"stdout":"[redacted secret: quoted_password]"}');
  });

  it("replaces a longer secret whole when it contains a shorter one", () => {
    const redactor = new SecretRedactor();
    redactor.add("short_one", "abcdefgh");
    redactor.add("long_one", "abcdefgh-ijklmnop");

    const result = redactor.redact("abcdefgh-ijklmnop and abcdefgh");

    expect(result.text).toBe("[redacted secret: long_one] and [redacted secret: short_one]");
  });

  it("replaces a label's values when added again, and forgets a removed one", () => {
    const redactor = new SecretRedactor();
    redactor.add("rotated_key", "old-value-123456");
    redactor.add("rotated_key", "new-value-123456");

    expect(redactor.redact("old-value-123456").labels).toEqual([]);
    expect(redactor.redact("new-value-123456").labels).toEqual(["rotated_key"]);

    redactor.remove("rotated_key");
    expect(redactor.redact("new-value-123456").labels).toEqual([]);
  });
});
