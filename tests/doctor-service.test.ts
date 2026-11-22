import { describe, expect, it } from "vitest";
import {
  parseServiceShow,
  serviceResults,
  type ServiceFacts,
} from "../src/doctor/checks/service.js";

function lines(results: { status: string; message: string }[]): string[] {
  return results.map((result) => `${result.status}: ${result.message}`);
}

const HOME = "/home/fern";
const SYSTEM_PATH = "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/home/fern/.local/bin";

/** A fake filesystem: only these paths exist. */
function existsIn(paths: string[]): (path: string) => boolean {
  const known = new Set(paths);
  return (path: string): boolean => known.has(path);
}

function service(unit: string, overrides: Partial<ServiceFacts> = {}): ServiceFacts {
  return {
    unit,
    loadState: "loaded",
    execStartPath: "/usr/local/bin/sycamore-daemon",
    pathValue: SYSTEM_PATH,
    ...overrides,
  };
}

const HEALTHY_FILES = [
  "/usr/local/bin/sycamore-daemon",
  "/usr/local/bin/sycamore",
  "/usr/local/bin/node",
  "/home/fern/.local/bin",
];

describe("parseServiceShow", () => {
  it("reads the load state, the ExecStart program and the PATH", () => {
    const output = [
      "LoadState=loaded",
      "ExecStart={ path=/usr/local/bin/sycamore-daemon ; argv[]=/usr/local/bin/sycamore-daemon ; ignore_errors=no ; start_time=[n/a] ; stop_time=[n/a] ; pid=0 ; code=(null) ; status=0/0 }",
      `Environment=NODE_ENV=production PATH=${SYSTEM_PATH}`,
      "",
    ].join("\n");

    expect(parseServiceShow("sycamore.service", output)).toEqual({
      unit: "sycamore.service",
      loadState: "loaded",
      execStartPath: "/usr/local/bin/sycamore-daemon",
      pathValue: SYSTEM_PATH,
    });
  });

  it("leaves ExecStart and PATH unset for a unit that isn't installed", () => {
    const facts = parseServiceShow(
      "sycamore.service",
      "LoadState=not-found\nExecStart=\nEnvironment=\n",
    );

    expect(facts).toEqual({ unit: "sycamore.service", loadState: "not-found" });
  });
});

describe("serviceResults", () => {
  it("passes services whose command exists and whose PATH finds node", () => {
    const results = serviceResults({
      home: HOME,
      services: [service("sycamore.service")],
      exists: existsIn(HEALTHY_FILES),
    });

    expect(lines(results)).toEqual([
      "ok: services run /usr/local/bin/sycamore-daemon, and their PATH finds node",
    ]);
  });

  it("is an error when ExecStart points at a command that isn't there", () => {
    const results = serviceResults({
      home: HOME,
      services: [
        service("sycamore.service", { execStartPath: "/home/fern/.local/bin/sycamore-daemon" }),
      ],
      exists: existsIn(HEALTHY_FILES),
    });

    expect(lines(results)).toEqual([
      "error: sycamore.service runs /home/fern/.local/bin/sycamore-daemon, which doesn't exist",
    ]);
    expect(results[0]?.fix).toContain("sycamore init --rewrite-units");
  });

  it("is an error when the PATH can't find node", () => {
    const results = serviceResults({
      home: HOME,
      services: [service("sycamore.service")],
      exists: existsIn(HEALTHY_FILES.filter((path) => !path.endsWith("/node"))),
    });

    expect(lines(results)[0]).toBe(
      "error: sycamore.service's PATH can't find node, so /usr/local/bin/sycamore-daemon can't start",
    );
  });

  it("warns when ~/.local/bin exists but the PATH leaves it out", () => {
    const results = serviceResults({
      home: HOME,
      services: [service("sycamore-dream.service", { pathValue: "/usr/local/bin:/usr/bin" })],
      exists: existsIn(HEALTHY_FILES),
    });

    expect(lines(results)).toEqual([
      "warn: sycamore-dream.service's PATH leaves out ~/.local/bin, so the agent can't run commands installed there",
    ]);
  });

  it("doesn't ask for ~/.local/bin when there isn't one", () => {
    const results = serviceResults({
      home: HOME,
      services: [service("sycamore.service", { pathValue: "/usr/local/bin:/usr/bin" })],
      exists: existsIn(HEALTHY_FILES.filter((path) => !path.endsWith(".local/bin"))),
    });

    expect(results[0]?.status).toBe("ok");
  });

  it("skips services that aren't installed, and skips without systemd", () => {
    const notInstalled = serviceResults({
      home: HOME,
      services: [service("sycamore.service", { loadState: "not-found" })],
      exists: existsIn(HEALTHY_FILES),
    });
    const noSystemd = serviceResults({ home: HOME, services: [null] });

    expect(lines(notInstalled)[0]).toMatch(
      /^skipped: services skipped: sycamore.service isn't installed/,
    );
    expect(lines(noSystemd)[0]).toMatch(
      /^skipped: services skipped: there's no systemd user instance/,
    );
  });
});
