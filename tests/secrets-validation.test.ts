import { describe, it, expect } from "vitest";
import {
  SECRET_NAME_PATTERN,
  SECRET_NAME_MAX_LENGTH,
  validateSecretName,
} from "../src/secrets/validation.js";

describe("validateSecretName", () => {
  it("accepts the canonical <service>_<role> pattern", () => {
    expect(() => validateSecretName("vulnz_password")).not.toThrow();
    expect(() => validateSecretName("whatsapp_access_token")).not.toThrow();
    expect(() => validateSecretName("brave_search_key")).not.toThrow();
  });

  it("accepts single-segment names", () => {
    expect(() => validateSecretName("token")).not.toThrow();
    expect(() => validateSecretName("a")).not.toThrow();
    expect(() => validateSecretName("abc123")).not.toThrow();
  });

  it("accepts names starting with a digit", () => {
    expect(() => validateSecretName("2fa_backup")).not.toThrow();
  });

  it("rejects empty names", () => {
    expect(() => validateSecretName("")).toThrow(/empty/);
  });

  it("rejects uppercase characters", () => {
    expect(() => validateSecretName("VulnzPassword")).toThrow(/Invalid secret name/);
    expect(() => validateSecretName("vulnz_Password")).toThrow(/Invalid secret name/);
  });

  it("accepts kebab-case names (URL-slug style)", () => {
    expect(() => validateSecretName("vulnz-password")).not.toThrow();
    expect(() => validateSecretName("sycamore-ai-website")).not.toThrow();
    expect(() => validateSecretName("wordpress-app-password")).not.toThrow();
  });

  it("accepts mixed underscore + dash in the same name", () => {
    expect(() => validateSecretName("team_one-api-key")).not.toThrow();
  });

  it("rejects a leading dash (not part of the convention)", () => {
    expect(() => validateSecretName("-vulnz")).toThrow(/Invalid secret name/);
  });

  it("rejects leading underscores (not part of the convention)", () => {
    expect(() => validateSecretName("_vulnz")).toThrow(/Invalid secret name/);
  });

  it("rejects path-escape attempts", () => {
    expect(() => validateSecretName("../../etc/passwd")).toThrow(/Invalid secret name/);
    expect(() => validateSecretName("a/b")).toThrow(/Invalid secret name/);
    expect(() => validateSecretName("..")).toThrow(/Invalid secret name/);
  });

  it("rejects dots + other special characters", () => {
    expect(() => validateSecretName("vulnz.password")).toThrow(/Invalid secret name/);
    expect(() => validateSecretName("vulnz password")).toThrow(/Invalid secret name/);
    expect(() => validateSecretName("vulnz\npassword")).toThrow(/Invalid secret name/);
  });

  it("rejects names longer than the max length", () => {
    const tooLong = "a".repeat(SECRET_NAME_MAX_LENGTH + 1);
    expect(() => validateSecretName(tooLong)).toThrow(/too long/);
  });

  it("accepts names at exactly the max length", () => {
    const exactly = "a".repeat(SECRET_NAME_MAX_LENGTH);
    expect(() => validateSecretName(exactly)).not.toThrow();
  });

  it("SECRET_NAME_PATTERN is the documented regex", () => {
    expect(SECRET_NAME_PATTERN.test("vulnz_password")).toBe(true);
    expect(SECRET_NAME_PATTERN.test("VULNZ")).toBe(false);
  });
});
