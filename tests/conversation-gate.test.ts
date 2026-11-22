import { describe, it, expect } from "vitest";
import { ConversationGate, ConversationBusyError } from "../src/chat/conversation-gate.js";

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve: () => void = () => {};
  const promise = new Promise<void>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

describe("ConversationGate", () => {
  it("runs work for one conversation one piece at a time, in order", async () => {
    const gate = new ConversationGate();
    const order: string[] = [];
    const first = deferred();

    const a = gate.run("c1", async () => {
      order.push("a start");
      await first.promise;
      order.push("a end");
    });
    const b = gate.run("c1", async () => {
      order.push("b start");
      order.push("b end");
    });

    await new Promise((r) => setTimeout(r, 10));
    expect(order).toEqual(["a start"]);
    expect(gate.isBusy("c1")).toBe(true);

    first.resolve();
    await Promise.all([a, b]);
    expect(order).toEqual(["a start", "a end", "b start", "b end"]);
    expect(gate.isBusy("c1")).toBe(false);
  });

  it("runs work for different conversations side by side", async () => {
    const gate = new ConversationGate();
    const held = deferred();
    let isOtherDone = false;

    const a = gate.run("c1", () => held.promise);
    await gate.run("c2", async () => {
      isOtherDone = true;
    });

    expect(isOtherDone).toBe(true);
    held.resolve();
    await a;
  });

  it("refuses work beyond the waiting limit without queuing it", async () => {
    const gate = new ConversationGate();
    const held = deferred();

    const running = gate.run("c1", () => held.promise, 1);
    const waiting = gate.run("c1", async () => "second", 1);
    await expect(gate.run("c1", async () => "third", 1)).rejects.toBeInstanceOf(
      ConversationBusyError,
    );

    held.resolve();
    await running;
    expect(await waiting).toBe("second");
    expect(gate.isBusy("c1")).toBe(false);
  });

  it("lets the next piece of work run after one throws", async () => {
    const gate = new ConversationGate();

    const failing = gate.run("c1", async () => {
      throw new Error("boom");
    });
    const next = gate.run("c1", async () => "ran");

    await expect(failing).rejects.toThrow("boom");
    expect(await next).toBe("ran");
    expect(gate.isBusy("c1")).toBe(false);
  });
});
