/**
 * `sycamore database restore` for Postgres and MySQL, run against stub
 * `psql` and `mysql` binaries placed first on PATH. Each stub records its
 * arguments, its password variable and the SQL it was given, so the tests
 * can check that no password reaches argv (where `ps` shows it to every
 * user on the host) and that the SQL arrives unchanged.
 */

import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  mysqlInvocation,
  postgresInvocation,
  restoreMysql,
  restorePostgres,
} from "../src/cli/commands/database.js";

const SQL = "CREATE TABLE robin (id integer);\nINSERT INTO robin VALUES (1);\n";
// Built at runtime so no fixture looks like a real credential.
const PASSWORD = ["wren", "p@ss:w/rd", "$HOME"].join("-");
const ENCODED_PASSWORD = encodeURIComponent(PASSWORD);

let stubDir: string;
let originalPath: string | undefined;

/** A stub client that records argv, one env var and stdin, then exits with `exitCode`. */
function writeStub(binary: string, passwordVariable: string, exitCode = 0): void {
  const script = [
    "#!/bin/sh",
    `printf '%s\\n' "$@" > "${stubDir}/${binary}.args"`,
    `printf '%s' "\${${passwordVariable}-UNSET}" > "${stubDir}/${binary}.password"`,
    `cat > "${stubDir}/${binary}.stdin"`,
    exitCode === 0 ? "" : `echo "${binary}: connection refused" >&2`,
    `exit ${exitCode}`,
    "",
  ].join("\n");
  const path = join(stubDir, binary);
  writeFileSync(path, script);
  chmodSync(path, 0o755);
}

function recorded(binary: string, part: "args" | "password" | "stdin"): string {
  return readFileSync(join(stubDir, `${binary}.${part}`), "utf-8");
}

beforeEach(() => {
  stubDir = mkdtempSync(join(tmpdir(), "sycamore-restore-"));
  originalPath = process.env.PATH;
  process.env.PATH = `${stubDir}:${originalPath ?? ""}`;
});

afterEach(() => {
  process.env.PATH = originalPath;
  rmSync(stubDir, { recursive: true, force: true });
});

describe("database restore on Postgres", () => {
  const connStr = `postgres://sam:${ENCODED_PASSWORD}@db.larkspur.test:5433/sycamore`;

  it("pipes the SQL to psql with the password in PGPASSWORD, not in its arguments", () => {
    writeStub("psql", "PGPASSWORD");

    const result = restorePostgres(connStr, Buffer.from(SQL));

    expect(result).toEqual({ ok: true });
    expect(recorded("psql", "stdin")).toBe(SQL);
    expect(recorded("psql", "password")).toBe(PASSWORD);
    const args = recorded("psql", "args");
    expect(args).toBe("postgres://sam@db.larkspur.test:5433/sycamore\n");
    expect(args).not.toContain(ENCODED_PASSWORD);
    expect(args).not.toContain(PASSWORD);
  });

  it("reports psql's own error when the restore fails", () => {
    writeStub("psql", "PGPASSWORD", 2);

    const result = restorePostgres(connStr, Buffer.from(SQL));

    expect(result).toEqual({ ok: false, reason: "psql: connection refused" });
  });

  it("sets no PGPASSWORD when the URL has no password", () => {
    const invocation = postgresInvocation("postgres://sam@db.larkspur.test/sycamore");

    expect(invocation.args).toEqual(["postgres://sam@db.larkspur.test/sycamore"]);
    expect(invocation.env.PGPASSWORD).toBe(process.env.PGPASSWORD);
  });

  it("keeps pg_dump's own flags ahead of the connection URL", () => {
    const invocation = postgresInvocation(connStr, ["--no-owner", "--no-acl"]);

    expect(invocation.args).toEqual([
      "--no-owner",
      "--no-acl",
      "postgres://sam@db.larkspur.test:5433/sycamore",
    ]);
    expect(invocation.env.PGPASSWORD).toBe(PASSWORD);
  });
});

describe("database restore on MySQL", () => {
  const connStr = `mysql://sam:${ENCODED_PASSWORD}@db.larkspur.test/sycamore`;

  it("pipes the SQL to mysql with the password in MYSQL_PWD, not as -p<password>", () => {
    writeStub("mysql", "MYSQL_PWD");

    const result = restoreMysql(connStr, Buffer.from(SQL));

    expect(result).toEqual({ ok: true });
    expect(recorded("mysql", "stdin")).toBe(SQL);
    expect(recorded("mysql", "password")).toBe(PASSWORD);
    const args = recorded("mysql", "args");
    expect(args).toBe("-hdb.larkspur.test\n-P3306\n-usam\nsycamore\n");
    expect(args).not.toContain("-p");
  });

  it("reports mysql's own error when the restore fails", () => {
    writeStub("mysql", "MYSQL_PWD", 1);

    const result = restoreMysql(connStr, Buffer.from(SQL));

    expect(result).toEqual({ ok: false, reason: "mysql: connection refused" });
  });

  it("decodes a percent-encoded user name and database", () => {
    const invocation = mysqlInvocation("mysql://sam%2Bcarter@db.larkspur.test:3307/my%2Ddb");

    expect(invocation.args).toEqual(["-hdb.larkspur.test", "-P3307", "-usam+carter", "my-db"]);
    expect(invocation.env.MYSQL_PWD).toBe(process.env.MYSQL_PWD);
  });
});
