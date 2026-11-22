/**
 * Tests for `buildInterAgentBlock` — the system block that's injected
 * on Flow A dispatches when the peer is flagged as another agent.
 *
 * The block's job is to tell the receiving LLM "you're talking to
 * another agent; silence is fine when the conversation has wound
 * down." Cheap, prompt-side layer of the multi-layer defence against
 * agent-to-agent politeness spirals.
 */

import { describe, expect, it } from "vitest";
import { buildInterAgentBlock } from "../src/contacts/inter-agent-block.js";
import type { ContactRow } from "../src/contacts/queries.js";

function makeContact(metadata: Record<string, unknown>): ContactRow {
  return {
    id: "test-id",
    display_name: "Test Contact",
    slug: "test",
    principal_id: null,
    bio_path: null,
    notes: null,
    created_at: "2026-04-27T00:00:00.000Z",
    updated_at: "2026-04-27T00:00:00.000Z",
    metadata: JSON.stringify(metadata),
  };
}

describe("buildInterAgentBlock", () => {
  it("returns the block when is_agent is true", () => {
    const block = buildInterAgentBlock(makeContact({ is_agent: true }));
    expect(block).not.toBeNull();
    expect(block).toContain("Inter-agent conversation");
    expect(block).toContain("Silence is the correct outcome");
  });

  it("returns null when is_agent is missing", () => {
    expect(buildInterAgentBlock(makeContact({}))).toBeNull();
  });

  it("returns null when is_agent is explicitly false", () => {
    expect(buildInterAgentBlock(makeContact({ is_agent: false }))).toBeNull();
  });

  it("returns null when peer contact is null/undefined", () => {
    expect(buildInterAgentBlock(null)).toBeNull();
    expect(buildInterAgentBlock(undefined)).toBeNull();
  });

  it("ignores non-boolean is_agent values (mirrors parseContactMetadata)", () => {
    expect(buildInterAgentBlock(makeContact({ is_agent: "yes" }))).toBeNull();
    expect(buildInterAgentBlock(makeContact({ is_agent: 1 }))).toBeNull();
  });
});
