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
 * Record an answer, only if the form is still pending: of two answers racing, one wins. Returns
 * true for the winner.
 */
export async function answerForm(
  db: Knex,
  formId: string,
  status: typeof FORM_STATUS.submitted | typeof FORM_STATUS.cancelled,
  result: FormResult | null,
  now: Date = new Date(),
): Promise<boolean> {
  const updated = await db(TABLE)
    .where({ id: formId, status: FORM_STATUS.pending })
    .where("expires_at", ">", now.toISOString())
    .update({
      status,
      answered_at: now.toISOString(),
      result: result === null ? null : JSON.stringify(result),
    });
  return updated === 1;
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

/**
 * Put a submitted form back to pending, when saving its secrets failed after the answer was
 * recorded, so the person can try again.
 */
export async function reopenForm(db: Knex, formId: string): Promise<void> {
  await db(TABLE)
    .where({ id: formId, status: FORM_STATUS.submitted })
    .update({ status: FORM_STATUS.pending, answered_at: null, result: null });
}
