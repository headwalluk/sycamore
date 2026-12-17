import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { Knex } from "knex";
import { parseFormDefinition, type FormDefinition } from "../src/forms/definition.js";
import {
  FORM_STATUS,
  blockingForm,
  cancelForm,
  claimForm,
  completeForm,
  createForm,
  expireDueForms,
  getForm,
  pendingForms,
  reopenInterruptedForms,
  reopenStalledForms,
  takeUntoldExpiredForms,
} from "../src/forms/store.js";
import { createTestDb } from "./helpers/db.js";

const EXPIRY_MINUTES = 60;
const OPENED = new Date("2026-11-26T20:00:00.000Z");
const MS_PER_MINUTE = 60_000;

function minutesAfterOpening(minutes: number): Date {
  return new Date(OPENED.getTime() + minutes * MS_PER_MINUTE);
}

function definition(): FormDefinition {
  const result = parseFormDefinition(
    {
      title: "Garden",
      purpose: "For the planting plan.",
      schema: {
        type: "object",
        properties: { postcode: { type: "string", title: "Postcode" } },
      },
    },
    { source: "agent" },
  );
  if (!result.ok) throw new Error(result.problems.join("; "));
  return result.definition;
}

describe("forms store", () => {
  let db: Knex;

  beforeEach(async () => {
    db = await createTestDb();
  });

  afterEach(async () => {
    await db.destroy();
  });

  async function open(conversationId = "conversation-1"): Promise<string> {
    const form = await createForm(db, {
      conversationId,
      contactId: "contact-1",
      source: "agent",
      openedBy: "agent",
      definition: definition(),
      expiryMinutes: EXPIRY_MINUTES,
      now: OPENED,
    });
    return form.id;
  }

  it("stores a form as pending, with its expiry, and lists it for its conversation", async () => {
    const formId = await open();

    const form = await getForm(db, formId);
    const pending = await pendingForms(db, "conversation-1", minutesAfterOpening(1));

    expect(form?.status).toBe(FORM_STATUS.pending);
    expect(form?.expiresAt).toBe(minutesAfterOpening(EXPIRY_MINUTES).toISOString());
    expect(form?.definition.title).toBe("Garden");
    expect(pending.map((entry) => entry.id)).toEqual([formId]);
    expect(await pendingForms(db, "conversation-2", minutesAfterOpening(1))).toEqual([]);
  });

  it("lets only the first answer win", async () => {
    const formId = await open();
    const result = { values: { postcode: "AB1 2CD" }, secretsStored: {} };

    const first = await claimForm(db, formId, minutesAfterOpening(2));
    const second = await cancelForm(db, formId, minutesAfterOpening(3));
    await completeForm(db, formId, result, minutesAfterOpening(3));

    expect([first, second]).toEqual([true, false]);
    const form = await getForm(db, formId);
    expect(form?.status).toBe(FORM_STATUS.submitted);
    expect(form?.result).toEqual(result);
  });

  it("reopens a form a crash left part way through saving, and blocks another until then", async () => {
    const formId = await open();
    await claimForm(db, formId, minutesAfterOpening(2));

    const blocking = await blockingForm(db, "conversation-1", minutesAfterOpening(3));
    const waitingWhileSaving = await pendingForms(db, "conversation-1", minutesAfterOpening(3));
    const reopened = await reopenInterruptedForms(db);

    expect(blocking?.id).toBe(formId);
    expect(waitingWhileSaving).toEqual([]);
    expect(reopened).toBe(1);
    const waiting = await pendingForms(db, "conversation-1", minutesAfterOpening(3));
    expect(waiting.map((form) => form.id)).toEqual([formId]);
    expect(await reopenInterruptedForms(db)).toBe(0);
  });

  it("reopens a form stuck saving for five minutes, so it can expire, but not a recent save", async () => {
    const formId = await open();
    await claimForm(db, formId, minutesAfterOpening(2));

    expect(await reopenStalledForms(db, minutesAfterOpening(3))).toBe(0);
    expect((await getForm(db, formId))?.status).toBe(FORM_STATUS.saving);

    expect(await reopenStalledForms(db, minutesAfterOpening(7))).toBe(1);
    const form = await getForm(db, formId);
    expect(form?.status).toBe(FORM_STATUS.pending);
    expect(form?.answeredAt).toBeNull();
    const expired = await expireDueForms(db, minutesAfterOpening(EXPIRY_MINUTES + 1));
    expect(expired.map((entry) => entry.id)).toEqual([formId]);
  });

  it("refuses an answer after the expiry, even before the sweep has run", async () => {
    const formId = await open();

    const isAnswered = await claimForm(db, formId, minutesAfterOpening(EXPIRY_MINUTES + 1));

    expect(isAnswered).toBe(false);
    expect(
      await pendingForms(db, "conversation-1", minutesAfterOpening(EXPIRY_MINUTES + 1)),
    ).toEqual([]);
  });

  it("expires overdue forms once, and the agent is told about each once", async () => {
    const overdue = await open();
    const answered = await open();
    await cancelForm(db, answered, minutesAfterOpening(1));
    const later = minutesAfterOpening(EXPIRY_MINUTES + 1);

    const expired = await expireDueForms(db, later);
    const again = await expireDueForms(db, later);
    const told = await takeUntoldExpiredForms(db, "conversation-1", later);
    const toldAgain = await takeUntoldExpiredForms(db, "conversation-1", later);

    expect(expired.map((form) => form.id)).toEqual([overdue]);
    expect(again).toEqual([]);
    expect(told.map((form) => form.id)).toEqual([overdue]);
    expect(toldAgain).toEqual([]);
  });
});
