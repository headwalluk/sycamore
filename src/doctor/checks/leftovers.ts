/**
 * Leftovers from subsystems Sycamore no longer has. Removing a subsystem
 * removes its code, not what it left on each agent: removing WhatsApp in
 * 0.63.0 left session files, open conversations and contact identifiers on
 * every agent.
 *
 * Each retired subsystem is an entry in RETIRED_SUBSYSTEMS: files and
 * directories it left, and database rows still pointing at it. Adding the
 * next one is a few lines.
 */

import { existsSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import Database from "better-sqlite3";
import type { SycamoreDirectories } from "../../directories.js";
import { CHECK_STATUS, type CheckGroup, type CheckResult, type DoctorContext } from "../types.js";

const DEFAULT_DB_FILE = "sycamore.sqlite";
const SQLITE_CLIENT = "better-sqlite3";

interface LeftoverQuery {
  /** What the rows are, for the message ("open WhatsApp conversations"). */
  label: string;
  /** Tables the query needs; it's skipped when one is missing. */
  tables: readonly string[];
  /** Counts the rows; must return one row with a column `n`. */
  sql: string;
  fix: string;
}

interface RetiredSubsystem {
  name: string;
  removedIn: string;
  /** Paths it left, relative to the resolved directories. */
  paths: (dirs: SycamoreDirectories) => string[];
  queries: readonly LeftoverQuery[];
}

const RETIRED_SUBSYSTEMS: readonly RetiredSubsystem[] = [
  {
    name: "WhatsApp",
    removedIn: "0.63.0",
    paths: (dirs) => {
      const inData = existsSync(dirs.data)
        ? readdirSync(dirs.data)
            .filter((name) => name.startsWith("whatsapp"))
            .map((name) => join(dirs.data, name))
        : [];
      return [...inData, join(dirs.pictures, "WhatsApp")];
    },
    queries: [
      {
        label: "open WhatsApp conversations",
        tables: ["conversations"],
        sql: "SELECT COUNT(*) AS n FROM conversations WHERE (gateway_kind = 'whatsapp' OR origin = 'whatsapp') AND status != 'finalized'",
        fix: "sycamore conversation close <id> for each (sycamore conversation list shows them)",
      },
      {
        label: "whatsapp contact identifiers",
        tables: ["contact_identifiers"],
        sql: "SELECT COUNT(*) AS n FROM contact_identifiers WHERE kind = 'whatsapp'",
        fix: "sycamore contact remove-id <id> for each (re-add any number you still want with --kind phone)",
      },
    ],
  },
];

function countFiles(path: string): number {
  if (!statSync(path).isDirectory()) return 1;
  return readdirSync(path, { recursive: true }).length;
}

export function leftoverPathResults(dirs: SycamoreDirectories): CheckResult[] {
  const results: CheckResult[] = [];
  for (const subsystem of RETIRED_SUBSYSTEMS) {
    for (const path of subsystem.paths(dirs).filter((candidate) => existsSync(candidate))) {
      results.push({
        status: CHECK_STATUS.warn,
        message: `${path} (${countFiles(path)} files) is left over from ${subsystem.name}, removed in ${subsystem.removedIn}`,
        fix: `rm -rf ${path}`,
      });
    }
  }
  return results;
}

export function leftoverRowResults(dbPath: string): CheckResult[] {
  const db = new Database(dbPath, { readonly: true, fileMustExist: true });
  try {
    const tables = new Set(
      (
        db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as {
          name: string;
        }[]
      ).map((row) => row.name),
    );
    const results: CheckResult[] = [];
    for (const subsystem of RETIRED_SUBSYSTEMS) {
      for (const query of subsystem.queries) {
        if (!query.tables.every((table) => tables.has(table))) continue;
        const { n } = db.prepare(query.sql).get() as { n: number };
        if (n === 0) continue;
        results.push({
          status: CHECK_STATUS.warn,
          message: `${n} ${query.label}, left over from ${subsystem.name}, removed in ${subsystem.removedIn}`,
          fix: query.fix,
        });
      }
    }
    return results;
  } finally {
    db.close();
  }
}

export const leftoversGroup: CheckGroup = {
  name: "Leftovers",
  run: (ctx: DoctorContext) => {
    const results = leftoverPathResults(ctx.dirs);
    const parsed = ctx.toml.parsed;
    const isSqlite = (parsed?.database.client ?? SQLITE_CLIENT) === SQLITE_CLIENT;
    const configured = parsed?.database.file?.trim();
    const dbPath = configured
      ? configured.replace(/^~(?=\/)/, ctx.home)
      : `${ctx.dirs.data}/${DEFAULT_DB_FILE}`;
    if (parsed && isSqlite && existsSync(dbPath)) results.push(...leftoverRowResults(dbPath));
    if (results.length === 0) {
      results.push({
        status: CHECK_STATUS.ok,
        message: "nothing left over from removed subsystems",
      });
    }
    return results;
  },
};
