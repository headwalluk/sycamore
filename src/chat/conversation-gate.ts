/**
 * One turn at a time per conversation.
 *
 * The chat socket and the scheduler's trigger runner both write turns.
 * Without a shared gate, two clients (or a client and a queued event)
 * could run turns in the same conversation at once: each would build
 * its context without the other's turn, their tools could interleave,
 * and both would race for the next sequence number.
 *
 * The gate is in-process. One daemon per agent is the supported shape,
 * and startup refuses a second one (`src/socket/claim.ts`), so nothing
 * needs a cross-process lease. One gate is built in `app.ts` and shared
 * by every surface that runs turns.
 */

import { log } from "../lib/log.js";

/** Thrown when a conversation already has as many turns waiting as the caller allows. */
export class ConversationBusyError extends Error {
  constructor(readonly conversationId: string) {
    super("This conversation is busy with other messages. Try again in a moment.");
    this.name = "ConversationBusyError";
  }
}

interface ConversationQueue {
  /** Settles when the last queued piece of work has finished. */
  tail: Promise<void>;
  /** Pieces of work queued or running, including the one running now. */
  pending: number;
}

export class ConversationGate {
  private readonly queues = new Map<string, ConversationQueue>();

  /** Whether a turn is running (or waiting) in this conversation. */
  isBusy(conversationId: string): boolean {
    return this.queues.has(conversationId);
  }

  /**
   * Run `work` once every earlier piece of work for this conversation has
   * finished. `maxWaiting` caps how many may wait behind the running one;
   * past that the call throws `ConversationBusyError` without queuing.
   * Work for different conversations runs side by side.
   */
  async run<T>(
    conversationId: string,
    work: () => Promise<T>,
    maxWaiting: number = Number.POSITIVE_INFINITY,
  ): Promise<T> {
    const queue = this.queues.get(conversationId);
    const waiting = queue === undefined ? 0 : queue.pending;
    if (waiting > maxWaiting) {
      throw new ConversationBusyError(conversationId);
    }

    const previous = queue?.tail ?? Promise.resolve();
    let release: () => void = () => {};
    const done = new Promise<void>((resolve) => {
      release = resolve;
    });
    const tail = previous.then(() => done);
    const entry: ConversationQueue = { tail, pending: waiting + 1 };
    this.queues.set(conversationId, entry);
    if (waiting > 0) {
      log.debug("conversation gate: waiting for an earlier turn", { conversationId, waiting });
    }

    try {
      await previous;
      return await work();
    } finally {
      release();
      const current = this.queues.get(conversationId);
      if (current !== undefined) {
        current.pending -= 1;
        if (current.pending === 0) this.queues.delete(conversationId);
      }
    }
  }
}
