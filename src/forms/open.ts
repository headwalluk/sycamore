/**
 * Opening a form, the same way for the agent's `form_open` and a person's `/setup`: an inline
 * definition, or one of a helper's forms with its params filled. Refuses a second form while one
 * is waiting in the conversation, and a secret field when there's no secret store.
 */

import { join } from "node:path";
import type { Knex } from "knex";
import { ConversationGate } from "../chat/conversation-gate.js";
import { tryResolveHelper } from "../helpers/scan.js";
import {
  parseFormDefinition,
  secretFieldNames,
  substituteParams,
  type FormDefinition,
} from "./definition.js";
import { loadHelperForm } from "./helper-forms.js";
import { blockingForm, createForm, type FormOpenedBy, type StoredForm } from "./store.js";

/** A helper slug as a folder name: no path separators, nothing hidden. */
const HELPER_SLUG_PATTERN = /^[a-z0-9][a-z0-9._-]{0,63}$/;

export interface OpenFormDeps {
  db: Knex;
  expiryMinutes: number;
  /** `[directories] helpers`; undefined means no helper forms. */
  helpersRoot: string | undefined;
  /** False when there's no secret store, so secret fields can't be saved. */
  hasSecretStore: boolean;
}

export type FormSpec =
  | { kind: "inline"; definition: unknown }
  | { kind: "helper"; helper: string; form?: string; params: Record<string, string> };

export interface OpenFormRequest {
  conversationId: string;
  contactId: string | null;
  openedBy: FormOpenedBy;
  spec: FormSpec;
}

export type OpenFormResult = { ok: true; form: StoredForm } | { ok: false; problem: string };

async function helperDefinition(
  deps: OpenFormDeps,
  spec: Extract<FormSpec, { kind: "helper" }>,
): Promise<{ ok: true; definition: FormDefinition } | { ok: false; problem: string }> {
  let result: { ok: true; definition: FormDefinition } | { ok: false; problem: string };
  const isSafeSlug = HELPER_SLUG_PATTERN.test(spec.helper) && !spec.helper.includes("..");
  if (deps.helpersRoot === undefined) {
    result = { ok: false, problem: "This agent has no helpers directory, so no helper forms." };
  } else if (!isSafeSlug) {
    result = { ok: false, problem: `"${spec.helper}" isn't a helper name.` };
  } else {
    const outcome = await tryResolveHelper(spec.helper, join(deps.helpersRoot, spec.helper));
    if (outcome.kind !== "ok") {
      result = { ok: false, problem: `There's no ${spec.helper} helper.` };
    } else {
      const { helper } = outcome;
      const loaded = await loadHelperForm(helper.dirPath, helper.slug, helper.secrets, spec.form);
      if (!loaded.ok) {
        result = loaded;
      } else {
        const filled = substituteParams(loaded.definition, spec.params, {
          source: "helper",
          helperSecrets: helper.secrets ?? [],
        });
        result = filled.ok
          ? filled
          : { ok: false, problem: `That form can't be opened: ${filled.problems.join("; ")}.` };
      }
    }
  }
  return result;
}

/**
 * Forms open one at a time per conversation, so two requests at once can't both find nothing
 * waiting. Its own gate, not the one for turns: `form_open` runs inside a turn.
 */
const openingGate = new ConversationGate();

/** Check the form, then store it as pending, unless one is already waiting in the conversation. */
export async function openForm(
  deps: OpenFormDeps,
  request: OpenFormRequest,
): Promise<OpenFormResult> {
  return openingGate.run(request.conversationId, () => checkAndCreate(deps, request));
}

async function checkAndCreate(
  deps: OpenFormDeps,
  request: OpenFormRequest,
): Promise<OpenFormResult> {
  const waiting = await blockingForm(deps.db, request.conversationId);
  const { spec } = request;
  const resolved =
    spec.kind === "inline"
      ? parseFormDefinition(spec.definition, { source: "agent" })
      : await helperDefinition(deps, spec);
  let result: OpenFormResult;
  if (waiting !== undefined) {
    result = {
      ok: false,
      problem: `A form is already waiting in this conversation ("${waiting.definition.title}", id ${waiting.id}). Wait for its answer first.`,
    };
  } else if (!resolved.ok) {
    result = {
      ok: false,
      problem:
        "problems" in resolved
          ? `The form isn't valid: ${resolved.problems.join("; ")}.`
          : resolved.problem,
    };
  } else if (!deps.hasSecretStore && secretFieldNames(resolved.definition).length > 0) {
    result = {
      ok: false,
      problem:
        "This form has secret fields, but this agent has no secret store ([secrets] passphrase isn't set).",
    };
  } else {
    const form = await createForm(deps.db, {
      conversationId: request.conversationId,
      contactId: request.contactId,
      source: spec.kind === "inline" ? "agent" : "helper",
      openedBy: request.openedBy,
      ...(spec.kind === "helper" && { helperSlug: spec.helper }),
      ...(spec.kind === "helper" && spec.form !== undefined && { formName: spec.form }),
      definition: resolved.definition,
      expiryMinutes: deps.expiryMinutes,
    });
    result = { ok: true, form };
  }
  return result;
}
