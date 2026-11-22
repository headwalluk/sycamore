import { describe, it, expect } from "vitest";
import { resolveChatSocketPath } from "../src/socket/path.js";

describe("resolveChatSocketPath", () => {
  const base = {
    projectRoot: "/usr/local/src/sycamore",
    agentUser: "coop",
  };

  it("prefers an explicit override above the env-based defaults", () => {
    const result = resolveChatSocketPath({
      ...base,
      explicit: "/run/custom/agent.sock",
      nodeEnv: "production",
    });
    expect(result).toBe("/run/custom/agent.sock");
  });

  it("treats a blank explicit override as unset", () => {
    const result = resolveChatSocketPath({
      ...base,
      explicit: "   ",
      nodeEnv: "production",
    });
    expect(result).toBe("/var/sycamore/coop.sock");
  });

  it("places the production socket under /var/sycamore/<user>.sock", () => {
    const result = resolveChatSocketPath({
      ...base,
      explicit: undefined,
      nodeEnv: "production",
    });
    expect(result).toBe("/var/sycamore/coop.sock");
  });

  it("places the development socket under ${projectRoot}/var/<user>.sock", () => {
    const result = resolveChatSocketPath({
      ...base,
      explicit: undefined,
      nodeEnv: "development",
    });
    expect(result).toBe("/usr/local/src/sycamore/var/coop.sock");
  });

  it("uses the agent username so multiple agents on one host don't collide", () => {
    const fred = resolveChatSocketPath({
      projectRoot: "/usr/local/src/sycamore",
      agentUser: "fred",
      explicit: undefined,
      nodeEnv: "production",
    });
    const coop = resolveChatSocketPath({
      projectRoot: "/usr/local/src/sycamore",
      agentUser: "coop",
      explicit: undefined,
      nodeEnv: "production",
    });
    expect(fred).toBe("/var/sycamore/fred.sock");
    expect(coop).toBe("/var/sycamore/coop.sock");
  });

  it("resolves relative explicit overrides against the process cwd", () => {
    const result = resolveChatSocketPath({
      ...base,
      explicit: "var/alt-chat.sock",
      nodeEnv: "development",
    });
    expect(result).toBe(`${process.cwd()}/var/alt-chat.sock`);
  });
});
