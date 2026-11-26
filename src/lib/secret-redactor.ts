/**
 * Replaces known secret values in text with a named placeholder, so a secret a tool happened to
 * print (`cat sycamore.toml`, `env`, a verbose helper) never reaches the database, the provider or
 * memory. Matches exact values only: an encoded or split value gets through. See "Secrets in tool
 * results" in docs/configuration-reference.md.
 *
 * No imports, on purpose: the daemon fills the shared instance at startup, and tests build their own.
 */

/** Shorter values are ignored: they'd match ordinary text (a 4-digit PIN, "admin"). */
export const MIN_REDACTED_SECRET_LENGTH = 8;

export interface RedactionResult {
  text: string;
  /** Labels of the secrets found, each once. */
  labels: string[];
}

interface KnownSecret {
  label: string;
  /** The spellings to look for: each value as is, and escaped inside a JSON string. */
  forms: string[];
}

/** Holds the secret values to look for, by label (`providers.anthropic.api_key`, `vulnz_password`). */
export class SecretRedactor {
  private readonly secrets = new Map<string, KnownSecret>();
  private refresher: (() => Promise<void>) | undefined;

  /**
   * Add a secret, or replace the values held under its label. Values too short to redact safely
   * are left out; returns false when none was long enough.
   */
  add(label: string, ...values: string[]): boolean {
    const forms = new Set<string>();
    for (const value of values) {
      if (value.length >= MIN_REDACTED_SECRET_LENGTH) {
        forms.add(value);
        forms.add(JSON.stringify(value).slice(1, -1));
      }
    }
    const hasForms = forms.size > 0;
    if (hasForms) {
      this.secrets.set(label, { label, forms: [...forms] });
    } else {
      this.secrets.delete(label);
    }
    return hasForms;
  }

  /** Set what `refresh` runs: the daemon syncs the secret store. */
  setRefresher(refresher: () => Promise<void>): void {
    this.refresher = refresher;
  }

  /** Bring the held secrets up to date, when a refresher is set. */
  async refresh(): Promise<void> {
    await this.refresher?.();
  }

  /** Forget a secret, for one that's been deleted. */
  remove(label: string): void {
    this.secrets.delete(label);
  }

  /** How many secrets are held. */
  get size(): number {
    return this.secrets.size;
  }

  /** Replace every held value in `text` with `[redacted secret: <label>]`. */
  redact(text: string): RedactionResult {
    const labels: string[] = [];
    let redacted = text;
    // Longest first, so a secret that contains another is replaced whole.
    const byLength = [...this.secrets.values()].sort(
      (left, right) => longestForm(right) - longestForm(left),
    );
    for (const secret of byLength) {
      let isFound = false;
      for (const form of secret.forms) {
        if (redacted.includes(form)) {
          redacted = redacted.split(form).join(`[redacted secret: ${secret.label}]`);
          isFound = true;
        }
      }
      if (isFound) {
        labels.push(secret.label);
      }
    }
    return { text: redacted, labels };
  }
}

/** The length of a secret's longest form. */
function longestForm(secret: KnownSecret): number {
  return Math.max(...secret.forms.map((form) => form.length));
}

/** The daemon's redactor, applied to every tool result. Filled at startup and as secrets are used. */
export const toolResultRedactor = new SecretRedactor();
