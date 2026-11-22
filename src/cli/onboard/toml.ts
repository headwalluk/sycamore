/**
 * TOML section builders for `sycamore onboard`.
 *
 * The wizard does NOT rewrite or re-serialise the operator's
 * `sycamore.toml` — `smol-toml` only parses, and in-place editing of a
 * comment-rich file is explicitly out of scope for v1. Instead it APPENDS well-formed
 * sections to the end of the file `init` created from the template. The
 * template ships every relevant section (`[providers.*]`, `[tools]`,
 * `[aliases]`, `[tools.web_search.*]`) commented out, so appended active
 * sections never collide with an existing table.
 *
 * Everything here is pure string-building except `appendSections`, which
 * is a thin `appendFileSync`. That keeps the escaping and formatting
 * unit-testable without touching disk.
 */

import { appendFileSync } from "node:fs";

/** A scalar that can appear on the right of a TOML `key = value`. */
export type TomlScalar = string | number | boolean;

const CONTROL_CHAR_CEILING = 0x20;

/**
 * Quote and escape a value as a TOML basic string. Escapes backslash,
 * double-quote, and control characters per the TOML spec — so an API
 * key containing any of those survives a round-trip intact. Built with a
 * character loop (no regex) to keep the escaping unambiguous.
 */
export function tomlBasicString(value: string): string {
  let out = '"';
  for (const ch of value) {
    switch (ch) {
      case "\\":
        out += "\\\\";
        break;
      case '"':
        out += '\\"';
        break;
      case "\b":
        out += "\\b";
        break;
      case "\t":
        out += "\\t";
        break;
      case "\n":
        out += "\\n";
        break;
      case "\f":
        out += "\\f";
        break;
      case "\r":
        out += "\\r";
        break;
      default: {
        const code = ch.charCodeAt(0);
        if (code < CONTROL_CHAR_CEILING) {
          out += "\\u" + code.toString(16).padStart(4, "0");
        } else {
          out += ch;
        }
      }
    }
  }
  return out + '"';
}

/** Serialise a scalar to its TOML representation. */
export function tomlScalar(value: TomlScalar): string {
  if (typeof value === "string") return tomlBasicString(value);
  if (typeof value === "boolean") return value ? "true" : "false";
  return String(value);
}

/**
 * Build a `[header]` table with `key = value` lines. Each entry value is
 * either a scalar or a string array (rendered as a multi-line TOML array
 * for readability — used for `[tools] enabled = [ … ]`).
 */
export function tomlSection(
  header: string,
  entries: Array<[string, TomlScalar | string[]]>,
): string {
  const lines: string[] = [`[${header}]`];
  for (const [key, value] of entries) {
    if (Array.isArray(value)) {
      lines.push(`${key} = [`);
      for (const item of value) {
        lines.push(`  ${tomlBasicString(item)},`);
      }
      lines.push("]");
    } else {
      lines.push(`${key} = ${tomlScalar(value)}`);
    }
  }
  return lines.join("\n");
}

/**
 * Append one or more pre-built sections to a TOML file, under a marker
 * comment so a later reader can see where the wizard's additions begin.
 * Sections are separated by blank lines. A leading blank line keeps the
 * appended block off whatever the template ended with.
 */
export function appendSections(tomlPath: string, sections: string[]): void {
  const block = ["", "# ── Added by `sycamore onboard` ──", "", sections.join("\n\n"), ""].join(
    "\n",
  );
  appendFileSync(tomlPath, block);
}
