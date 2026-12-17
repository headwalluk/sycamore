/**
 * The `forms` table: opening a form, finding the one waiting in a conversation, recording its
 * answer (first answer wins, by a conditional update), and expiring forms nobody answered.
 * Never stores a secret's value: `result` holds plain values and the names of secrets stored.
 */

import { randomUUID } from "node:crypto";
import type { Knex } from "knex";
import { rethrowUnlessSyntaxError } from "../lib/expected-errors.js";
import type { FormDefinition, FormSource, SubmittedValue } from "./definition.js";

export const FORM_STATUS = {
  pending: "pending",
  /** Claimed by a submission whose secrets are being stored; never left like this for long. */
  saving: "saving",
  submitted: "submitted",
  cancelled: "cancelled",
  expired: "expired",
} as const;
export type FormStatus = (typeof FORM_STATUS)[keyof typeof FORM_STATUS];

/** Who opened a form: the agent's `form_open`, or the person's `/setup`. */
export const FORM_OPENED_BY = {
  agent: "agent",
  person: "person",
} as const;
export type FormOpenedBy = (typeof FORM_OPENED_BY)[keyof typeof FORM_OPENED_BY];

const TABLE = "forms";
const MS_PER_MINUTE = 60_000;
/** A save takes well under a second, so a form still claimed after this was left behind. */
const STALLED_SAVE_MINUTES = 5;

/** What came back, for the agent: never a secret's value. */
export interface FormResult {
  /** Plain fields: name → value. */
  values: Record<string, SubmittedValue>;
  /** Secret fields stored: name → the env var it fills, when the form says. */
  secretsStored: Record<string, string | null>;
}

export interface StoredForm {
  id: string;
  conversationId: string;
  contactId: string | null;
  source: FormSource;
  openedBy: FormOpenedBy;
  helperSlug: string | null;
  formName: string | null;
  definition: FormDefinition;
  status: FormStatus;
  createdAt: string;
  expiresAt: string;
  answeredAt: string | null;
  result: FormResult | null;
}

interface FormRow {
  id: string;
  conversation_id: string;
  contact_id: string | null;
  source: string;
  opened_by: string;
  helper_slug: string | null;
  form_name: string | null;
  definition: string;
  status: string;
  created_at: string;
  expires_at: string;
  answered_at: string | null;
  result: string | null;
  agent_told_at: string | null;
}

function parseJson<T>(text: string | null, fallback: T): T {
  let value = fallback;
  if (text !== null) {
    try {
      value = JSON.parse(text) as T;
    } catch (error) {
      rethrowUnlessSyntaxError(error);
      throw new Error(`a forms row holds invalid JSON: ${(error as Error).message}`, {
        cause: error,
      });
    }
  }
  return value;
}

function fromRow(row: FormRow): StoredForm {
  return {
    id: row.id,
    conversationId: row.conversation_id,
    contactId: row.contact_id,
    source: row.source as FormSource,
    openedBy: row.opened_by as FormOpenedBy,
    helperSlug: row.helper_slug,
    formName: row.form_name,
    definition: parseJson<FormDefinition>(row.definition, {} as FormDefinition),
    status: row.status as FormStatus,
    createdAt: row.created_at,
    expiresAt: row.expires_at,
    answeredAt: row.answered_at,
    result: parseJson<FormResult | null>(row.result, null),
  };
}

export interface CreateFormInput {
  conversationId: string;
  contactId: string | null;
  source: FormSource;
  openedBy: FormOpenedBy;
  helperSlug?: string;
  formName?: string;
  definition: FormDefinition;
  expiryMinutes: number;
  now?: Date;
}

/** Store a newly opened form and return it. */
export async function createForm(db: Knex, input: CreateFormInput): Promise<StoredForm> {
  const now = input.now ?? new Date();
  const row: FormRow = {
    id: randomUUID(),
    conversation_id: input.conversationId,
    contact_id: input.contactId,
    source: input.source,
    opened_by: input.openedBy,
    helper_slug: input.helperSlug ?? null,
    form_name: input.formName ?? null,
    definition: JSON.stringify(input.definition),
    status: FORM_STATUS.pending,
    created_at: now.toISOString(),
    expires_at: new Date(now.getTime() + input.expiryMinutes * MS_PER_MINUTE).toISOString(),
    answered_at: null,
    result: null,
    agent_told_at: null,
  };
  await db(TABLE).insert(row);
  return fromRow(row);
}

/** A form by id, or undefined. */
export async function getForm(db: Knex, formId: string): Promise<StoredForm | undefined> {
  const row = (await db(TABLE).where("id", formId).first()) as FormRow | undefined;
  return row ? fromRow(row) : undefined;
}

/** The forms still waiting for an answer in a conversation, oldest first. */
export async function pendingForms(
  db: Knex,
  conversationId: string,
  now: Date = new Date(),
): Promise<StoredForm[]> {
  const rows = (await db(TABLE)
    .where({ conversation_id: conversationId, status: FORM_STATUS.pending })
    .where("expires_at", ">", now.toISOString())
    .orderBy("created_at", "asc")) as FormRow[];
  return rows.map(fromRow);
}

/** The forms still waiting for an answer anywhere in a contact's conversations, oldest first. */
export async function pendingFormsForContact(
  db: Knex,
  contactId: string,
  now: Date = new Date(),
): Promise<StoredForm[]> {
  const rows = (await db(TABLE)
    .where({ contact_id: contactId, status: FORM_STATUS.pending })
    .where("expires_at", ">", now.toISOString())
    .orderBy("created_at", "asc")) as FormRow[];
  return rows.map(fromRow);
}

/**
 * The form that stops another being opened in a conversation, if any: one waiting for its answer,
 * or one whose answer is being saved (it goes back to waiting if the save fails).
 */
export async function blockingForm(
  db: Knex,
  conversationId: string,
  now: Date = new Date(),
): Promise<StoredForm | undefined> {
  const row = (await db(TABLE)
    .where({ conversation_id: conversationId })
    .where((either) =>
      either
        .where("status", FORM_STATUS.saving)
        .orWhere((waiting) =>
          waiting.where("status", FORM_STATUS.pending).where("expires_at", ">", now.toISOString()),
        ),
    )
    .orderBy("created_at", "asc")
    .first()) as FormRow | undefined;
  return row ? fromRow(row) : undefined;
}

/** Move a form on from pending, only if it's still open: of two answers racing, one wins. */
async function claimPending(
  db: Knex,
  formId: string,
  changes: Partial<FormRow>,
  now: Date,
): Promise<boolean> {
  const updated = await db(TABLE)
    .where({ id: formId, status: FORM_STATUS.pending })
    .where("expires_at", ">", now.toISOString())
    .update(changes);
  return updated === 1;
}

/** Record that a form was cancelled. Returns false if another answer got there first. */
export async function cancelForm(
  db: Knex,
  formId: string,
  now: Date = new Date(),
): Promise<boolean> {
  const changes = { status: FORM_STATUS.cancelled, answered_at: now.toISOString() };
  return claimPending(db, formId, changes, now);
}

/**
 * Claim a form for a submission, before its secrets are stored. Returns false if another answer
 * got there first. Follow with `completeForm`, or `reopenForm` if the save fails; a form left
 * claimed is reopened at startup or by the sweep. Until it's completed, `answered_at` holds the
 * time of the claim.
 */
export async function claimForm(
  db: Knex,
  formId: string,
  now: Date = new Date(),
): Promise<boolean> {
  const changes = { status: FORM_STATUS.saving, answered_at: now.toISOString() };
  return claimPending(db, formId, changes, now);
}

/** Record a claimed form's answer, once its secrets are stored. */
export async function completeForm(
  db: Knex,
  formId: string,
  result: FormResult,
  now: Date = new Date(),
): Promise<void> {
  const updated = await db(TABLE)
    .where({ id: formId, status: FORM_STATUS.saving })
    .update({
      status: FORM_STATUS.submitted,
      answered_at: now.toISOString(),
      result: JSON.stringify(result),
    });
  if (updated !== 1) throw new Error(`forms: form ${formId} wasn't claimed when completed`);
}

/** Mark every pending form past its expiry as expired, and return them. */
export async function expireDueForms(db: Knex, now: Date = new Date()): Promise<StoredForm[]> {
  const due = (await db(TABLE)
    .where("status", FORM_STATUS.pending)
    .where("expires_at", "<=", now.toISOString())) as FormRow[];
  const expired: StoredForm[] = [];
  for (const row of due) {
    const updated = await db(TABLE)
      .where({ id: row.id, status: FORM_STATUS.pending })
      .update({ status: FORM_STATUS.expired, answered_at: now.toISOString() });
    if (updated === 1) expired.push(fromRow({ ...row, status: FORM_STATUS.expired }));
  }
  return expired;
}

/**
 * The expired forms in a conversation the agent hasn't been told about, marked as told: each is
 * mentioned on exactly one turn.
 */
export async function takeUntoldExpiredForms(
  db: Knex,
  conversationId: string,
  now: Date = new Date(),
): Promise<StoredForm[]> {
  const rows = (await db(TABLE)
    .where({ conversation_id: conversationId, status: FORM_STATUS.expired })
    .whereNull("agent_told_at")
    .orderBy("created_at", "asc")) as FormRow[];
  const told: StoredForm[] = [];
  for (const row of rows) {
    const updated = await db(TABLE)
      .where({ id: row.id })
      .whereNull("agent_told_at")
      .update({ agent_told_at: now.toISOString() });
    if (updated === 1) told.push(fromRow(row));
  }
  return told;
}

/** Put a claimed form back to pending, when its answer couldn't be saved, to be tried again. */
export async function reopenForm(db: Knex, formId: string): Promise<void> {
  await db(TABLE)
    .where({ id: formId, status: FORM_STATUS.saving })
    .update({ status: FORM_STATUS.pending, answered_at: null });
}

/**
 * Put back to pending every form claimed too long ago for its save still to be running: recording
 * the answer failed, and so did reopening it. Returns how many there were.
 */
export async function reopenStalledForms(db: Knex, now: Date = new Date()): Promise<number> {
  const claimedBefore = new Date(now.getTime() - STALLED_SAVE_MINUTES * MS_PER_MINUTE);
  return db(TABLE)
    .where("status", FORM_STATUS.saving)
    .where("answered_at", "<=", claimedBefore.toISOString())
    .update({ status: FORM_STATUS.pending, answered_at: null });
}

/**
 * Put back to pending every form a crash left claimed, so the person is asked again; their answer
 * wasn't kept. Run at startup, before anything can submit a form. Returns how many there were.
 */
export async function reopenInterruptedForms(db: Knex): Promise<number> {
  const hasTable = await db.schema.hasTable(TABLE);
  if (!hasTable) return 0;
  return db(TABLE)
    .where("status", FORM_STATUS.saving)
    .update({ status: FORM_STATUS.pending, answered_at: null });
}
