import { describe, expect, it } from "vitest";
import { SecretRedactor } from "../src/lib/secret-redactor.js";
import { InMemorySecretsBackend } from "../src/secrets/in-memory-backend.js";
import { RedactingSecretsBackend } from "../src/secrets/redacting-backend.js";

describe("RedactingSecretsBackend", () => {
  it("syncs every stored secret into the redactor", async () => {
    const inner = new InMemorySecretsBackend();
    await inner.set("vulnz_password", "vulnz-fake-123456", "");
    await inner.set("short_pin", "1234", "");
    const redactor = new SecretRedactor();

    const count = await new RedactingSecretsBackend(inner, redactor).sync();

    expect(count).toBe(1);
    expect(redactor.redact("vulnz-fake-123456").text).toBe("[redacted secret: vulnz_password]");
  });

  it("adds a secret when it's read or stored, and drops it when deleted", async () => {
    const inner = new InMemorySecretsBackend();
    await inner.set("read_later", "read-fake-123456", "");
    const redactor = new SecretRedactor();
    const backend = new RedactingSecretsBackend(inner, redactor);

    await backend.get("read_later");
    await backend.set("stored_now", "stored-fake-123456", "");
    expect(redactor.redact("read-fake-123456 stored-fake-123456").labels).toEqual([
      "stored_now",
      "read_later",
    ]);

    await backend.delete("stored_now");
    expect(redactor.redact("stored-fake-123456").labels).toEqual([]);
  });

  it("picks up a secret set and drops one deleted outside it, on the next sync", async () => {
    const inner = new InMemorySecretsBackend();
    await inner.set("deleted_later", "deleted-fake-123456", "");
    const redactor = new SecretRedactor();
    const backend = new RedactingSecretsBackend(inner, redactor);
    await backend.sync();

    // As `sycamore secret set` and `secret delete` would, from another process.
    await inner.set("set_by_the_cli", "cli-fake-123456", "");
    await inner.delete("deleted_later");
    expect(redactor.redact("cli-fake-123456").labels).toEqual([]);

    await backend.sync();
    expect(redactor.redact("cli-fake-123456").labels).toEqual(["set_by_the_cli"]);
    expect(redactor.redact("deleted-fake-123456").labels).toEqual([]);
  });
});
