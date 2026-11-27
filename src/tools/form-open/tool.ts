/**
 * `form_open`: the agent opens an input form in a live chat. Either an inline definition (the
 * form profile in src/forms/definition.ts) or one of a helper's forms with its params. The form
 * appears after the agent's reply; the person's answer arrives as their next message, with
 * secret fields already saved in the secret store. See docs/forms.md.
 */

import { findContactByPrincipal } from "../../contacts/queries.js";
import { openForm, type FormSpec, type OpenFormDeps } from "../../forms/open.js";
import { FORM_OPENED_BY } from "../../forms/store.js";
import { log } from "../../lib/log.js";
import type { Tool, ToolContext, ToolResult } from "../types.js";

export const FORM_OPEN_TOOL = "form_open";

export interface FormOpenInput {
  definition?: unknown;
  helper?: string;
  form?: string;
  params?: Record<string, unknown>;
}

export interface FormOpenOutput {
  form_id: string;
  expires_at: string;
  status: "opened";
}

export type FormOpenToolDeps = Omit<OpenFormDeps, "db">;

function refuse(code: string, message: string): ToolResult<FormOpenOutput> {
  return { success: false, content: undefined as never, error: { code, message } };
}

/** The spec from the tool's input, or why the input can't be one. */
function specFrom(input: FormOpenInput): FormSpec | string {
  const hasDefinition = input.definition !== undefined;
  const hasHelper = typeof input.helper === "string" && input.helper.length > 0;
  const params = input.params ?? {};
  const isStringParams =
    typeof params === "object" &&
    params !== null &&
    Object.values(params).every((value) => typeof value === "string");
  let spec: FormSpec | string;
  if (hasDefinition === hasHelper) {
    spec = "Give either a definition (your own form) or a helper (a helper's form), not both.";
  } else if (!isStringParams) {
    spec = "Every param must be a string.";
  } else if (hasHelper) {
    spec = {
      kind: "helper",
      helper: input.helper ?? "",
      ...(typeof input.form === "string" && { form: input.form }),
      params: params as Record<string, string>,
    };
  } else {
    spec = { kind: "inline", definition: input.definition };
  }
  return spec;
}

export function createFormOpenTool(deps: FormOpenToolDeps): Tool<FormOpenInput, FormOpenOutput> {
  return {
    name: FORM_OPEN_TOOL,
    description:
      "Open a form in the person's chat client to ask for details: a helper's setup form " +
      "(give `helper`, and `form` and `params` if its entry in your helper list shows them), " +
      "or your own form (give `definition`). Secret fields go straight into the secret store: " +
      "you only learn the secret's name. The form appears after your reply, so end your turn " +
      "once it's open; the answer arrives as the person's next message. One form at a time per " +
      "conversation. Only in a live chat with a client that shows forms. See the tool's safety block.",
    input_schema: {
      type: "object",
      properties: {
        helper: {
          type: "string",
          description: "A helper's slug, to open one of its forms. Not with `definition`.",
        },
        form: {
          type: "string",
          description: "Which of the helper's forms; omit when it has only one.",
        },
        params: {
          type: "object",
          additionalProperties: { type: "string" },
          description:
            'Values for the helper form\'s params, e.g. { "site": "activehands" }: lower case, digits, underscores.',
        },
        definition: {
          type: "object",
          description:
            'Your own form: { title, purpose, submit_label?, schema: { type: "object", properties, required? }, ui? }. ' +
            "Field types: string (format uri, email, phone, date or secret; minLength, maxLength; enum or oneOf " +
            "[{const, title}]), integer, number (minimum, maximum, multipleOf), boolean. Every field needs a title. " +
            "A secret field's name is the secret's name (<service>_<role>). Layout (optional): VerticalLayout, " +
            'HorizontalLayout, Group {label}, Control {scope: "#/properties/<name>", options: {multi: true} for ' +
            'a text area}, and a top-level Categorization of Category {label} with options.variant "tabs" or ' +
            '"stepper". No other keywords.',
        },
      },
    },
    category: "outbound",
    capability_tags: ["sends_message", "trust_data_propose"],
    required_scopes: ["chat"],
    available_in: ["conversation"],
    timeout_seconds: 15,
    cost_hint: "cheap",
    dev_only: false,
    mcp_exposable: false,

    toCanonicalSchema() {
      return { name: this.name, description: this.description, input_schema: this.input_schema };
    },

    async handler(input: FormOpenInput, context: ToolContext): Promise<ToolResult<FormOpenOutput>> {
      const conversationId = context.conversation?.id;
      const spec = specFrom(input ?? {});
      let result: ToolResult<FormOpenOutput>;
      if (
        context.canShowForms !== true ||
        conversationId === undefined ||
        context.db === undefined
      ) {
        log.info("form_open: refused where nobody can see a form", { flow: context.flow });
        result = refuse(
          "no_form_client",
          "Forms only work in a live chat with a client that shows them, and this isn't one. " +
            "Ask in chat instead, and never for a secret: for that, the person runs `sycamore secret set`.",
        );
      } else if (typeof spec === "string") {
        result = refuse("invalid_input", spec);
      } else {
        const contact =
          context.principalId === undefined
            ? undefined
            : await findContactByPrincipal(context.db, context.principalId);
        const opened = await openForm(
          { db: context.db, ...deps },
          { conversationId, contactId: contact?.id ?? null, openedBy: FORM_OPENED_BY.agent, spec },
        );
        if (opened.ok) {
          log.info("form_open: opened", {
            formId: opened.form.id,
            conversationId,
            source: opened.form.source,
            helper: opened.form.helperSlug,
          });
          result = {
            success: true,
            content: {
              form_id: opened.form.id,
              expires_at: opened.form.expiresAt,
              status: "opened",
            },
          };
        } else {
          result = refuse("form_refused", opened.problem);
        }
      }
      return result;
    },
  };
}
