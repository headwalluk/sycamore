/**
 * What a form looks like to the person and to the agent. The person's `form` message carries
 * lines the daemon writes (who asked, where each answer goes), never text from the agent. The
 * agent's view is the transcript line and the hidden `formNote` on the result turn: plain answers
 * and the names of secrets stored, never a secret's value.
 */

import type { FormAskedBy, FormMessage } from "../socket/types.js";
import { secretFieldNames } from "./definition.js";
import type { FormResult, StoredForm } from "./store.js";

export interface PresentContext {
  agentName: string;
  conversationTitle: string | null;
  /** Secret names already in the store, so a field that would replace one says so. */
  existingSecrets: ReadonlySet<string>;
}

/** The daemon's line under a plain field: the agent reads the answer. */
export function plainDestination(agentName: string): string {
  return `${agentName} will see this answer.`;
}

/** The daemon's line under a secret field, saying where its value goes. */
export function secretDestination(name: string, agentName: string, isReplacing: boolean): string {
  const action = isReplacing
    ? `Replaces the existing secret ${name}`
    : `Saved as the secret ${name}`;
  return `${action}. ${agentName} can't read it.`;
}

/** The `form` message for a stored form, with a destination line for every field. */
export function formMessage(form: StoredForm, context: PresentContext): FormMessage {
  const secretNames = new Set(secretFieldNames(form.definition));
  const destinations: Record<string, string> = {};
  for (const name of Object.keys(form.definition.schema.properties)) {
    destinations[name] = secretNames.has(name)
      ? secretDestination(name, context.agentName, context.existingSecrets.has(name))
      : plainDestination(context.agentName);
  }
  const askedBy: FormAskedBy = {
    agent_name: context.agentName,
    conversation_title: context.conversationTitle,
    ...(form.helperSlug !== null && { helper: form.helperSlug }),
  };
  return {
    type: "form",
    form_id: form.id,
    conversation_id: form.conversationId,
    expires_at: form.expiresAt,
    definition: form.definition,
    asked_by: askedBy,
    destinations,
  };
}

/** The transcript line for a result turn: what the person "said". */
export function resultTranscriptLine(form: StoredForm, isSubmitted: boolean): string {
  return `${isSubmitted ? "Submitted" : "Cancelled"} the form "${form.definition.title}".`;
}

function displayValue(value: string | number | boolean): string {
  return typeof value === "boolean" ? (value ? "yes" : "no") : String(value);
}

/** The hidden note on a result turn: the answers and the secrets stored. */
export function resultNote(form: StoredForm, result: FormResult | null): string {
  const title = form.definition.title;
  const lines: string[] = [];
  if (result === null) {
    lines.push(`[Form "${title}" (id ${form.id}) was cancelled. Nothing was stored.]`);
  } else {
    lines.push(`[Form "${title}" (id ${form.id}) was submitted.`);
    const answers = Object.entries(result.values);
    if (answers.length > 0) {
      lines.push("Answers:");
      for (const [name, value] of answers) {
        const fieldTitle = form.definition.schema.properties[name]?.title ?? name;
        lines.push(`- ${fieldTitle} (${name}): ${displayValue(value)}`);
      }
    }
    const secrets = Object.entries(result.secretsStored);
    if (secrets.length > 0) {
      lines.push(
        "Stored in the secret store (you never see the values; pass them to a command with shell_exec's secrets map):",
      );
      for (const [name, env] of secrets) {
        lines.push(env === null ? `- ${name}` : `- ${name} (for ${env})`);
      }
    }
    lines[lines.length - 1] = `${lines[lines.length - 1]}]`;
  }
  return lines.join("\n");
}

/** The note on a later turn for forms that expired unanswered. */
export function expiredNote(forms: readonly StoredForm[]): string {
  return forms
    .map(
      (form) =>
        `[Form "${form.definition.title}" (id ${form.id}) expired unanswered; nothing was stored. Open it again only if the person still wants to.]`,
    )
    .join("\n");
}
