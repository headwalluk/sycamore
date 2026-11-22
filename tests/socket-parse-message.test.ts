import { describe, it, expect } from "vitest";
import { parseClientMessage } from "../src/socket/parse-message.js";

describe("parseClientMessage", () => {
  it("accepts a well-formed chat message", () => {
    const parsed = parseClientMessage('{"type":"chat","message":"hi","progress":true}');
    expect(parsed).toEqual({
      ok: true,
      message: { type: "chat", message: "hi", progress: true },
    });
  });

  it("refuses text that isn't JSON", () => {
    expect(parseClientMessage("{nope")).toEqual({ ok: false, error: "Invalid JSON" });
  });

  it.each(["null", "42", '"ping"', "true", "[]", '[{"type":"ping"}]'])(
    "refuses the non-object JSON value %s",
    (raw) => {
      expect(parseClientMessage(raw)).toEqual({
        ok: false,
        error: "A message must be a JSON object",
      });
    },
  );

  it("refuses an object without a string type", () => {
    expect(parseClientMessage("{}").ok).toBe(false);
    expect(parseClientMessage('{"type":1}').ok).toBe(false);
  });

  it("refuses an unknown type, including inherited property names", () => {
    expect(parseClientMessage('{"type":"bogus"}')).toEqual({
      ok: false,
      error: "Unknown message type",
    });
    expect(parseClientMessage('{"type":"toString"}').ok).toBe(false);
  });

  it("refuses a chat whose message is missing or not a string", () => {
    expect(parseClientMessage('{"type":"chat"}')).toEqual({
      ok: false,
      error: "chat: message is required",
    });
    expect(parseClientMessage('{"type":"chat","message":42}')).toEqual({
      ok: false,
      error: "chat: message must be a string",
    });
  });

  it("refuses a conversation_id that isn't a string on any message type", () => {
    for (const type of ["park", "info", "history", "finalize", "upload", "attachment_fetch"]) {
      const parsed = parseClientMessage(JSON.stringify({ type, conversation_id: 7 }));
      expect(parsed).toEqual({ ok: false, error: `${type}: conversation_id must be a string` });
    }
  });

  it("refuses non-finite or non-numeric paging numbers", () => {
    expect(parseClientMessage('{"type":"history","limit":"5"}').ok).toBe(false);
    expect(parseClientMessage('{"type":"conversations","limit":true}').ok).toBe(false);
  });

  it("leaves finalize's own field checks to its handler", () => {
    expect(parseClientMessage('{"type":"finalize","memory":"sideways"}').ok).toBe(true);
  });
});
