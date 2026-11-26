/**
 * The chat socket's side of input forms: what each connection said it can show (`client_hello`),
 * sending forms after the turn that opened them, `/setup` requests, submissions, and the expiry
 * sweep. The submission writes secrets itself, through the store wrapper that keeps the
 * tool-result redactor in step, and never puts a secret's value in the database or a turn.
 */

import type { Socket } from "node:net";
import type { Knex } from "knex";
import { log } from "../lib/log.js";
import { checkValues, secretFieldNames } from "../forms/definition.js";
import { openForm, type OpenFormDeps } from "../forms/open.js";
import { expiredNote, formMessage, resultNote, resultTranscriptLine } from "../forms/present.js";
import {
  FORM_STATUS,
  answerForm,
  expireDueForms,
  getForm,
  pendingForms,
  reopenForm,
  takeUntoldExpiredForms,
  type FormResult,
  type StoredForm,
} from "../forms/store.js";
import type { SecretsBackend } from "../secrets/backend.js";
import {
  FORM_REPLY_STATUS,
  type ClientHelloMessage,
  type FormMessage,
  type FormRequestMessage,
  type FormStatusMessage,
  type FormSubmitMessage,
  type ServerMessage,
} from "./types.js";

/** The client capability that lets a connection's turns open forms. */
export const CLIENT_CAPABILITY_FORMS = "forms";
const DEFAULT_SWEEP_INTERVAL_MS = 60_000;

/** `[forms]` as the socket needs it. */
export interface SocketForms {
  expiryMinutes: number;
  /** The store wrapper (so the redactor learns new secrets), or null with no secret store. */
  secretsBackend: SecretsBackend | null;
  helpersRoot: string | undefined;
  /** Test seam: how often to look for expired forms. */
  sweepIntervalMs?: number;
}

export interface FormsHandlerDeps {
  db: Knex;
  forms: SocketForms;
  agentName: string;
  send: (socket: Socket, message: ServerMessage) => void;
  conversationTitle: (conversationId: string) => Promise<string | null>;
  contactIdFor: (principalId: string) => Promise<string | null>;
  /** Run a turn in the conversation as if the person had said `text`, with the hidden note. */
  runResultTurn: (
    socket: Socket,
    principalId: string,
    conversationId: string,
    text: string,
    formNote: string,
  ) => Promise<void>;
}

export class SocketFormsHandler {
  private readonly deps: FormsHandlerDeps;
  private readonly capabilities = new WeakMap<Socket, Set<string>>();
  /** Which socket each shown form went to, so an expiry can be reported there. */
  private readonly shownOn = new Map<string, Socket>();
  private sweepTimer: NodeJS.Timeout | undefined;

  constructor(deps: FormsHandlerDeps) {
    this.deps = deps;
  }

  private get openDeps(): OpenFormDeps {
    return {
      db: this.deps.db,
      expiryMinutes: this.deps.forms.expiryMinutes,
      helpersRoot: this.deps.forms.helpersRoot,
      hasSecretStore: this.deps.forms.secretsBackend !== null,
    };
  }

  /** Start looking for expired forms. */
  start(): void {
    const interval = this.deps.forms.sweepIntervalMs ?? DEFAULT_SWEEP_INTERVAL_MS;
    this.sweepTimer = setInterval(() => {
      void this.sweep().catch((error: unknown) => {
        log.error("forms: the expiry sweep failed", { error });
      });
    }, interval);
    this.sweepTimer.unref();
  }

  stop(): void {
    if (this.sweepTimer !== undefined) clearInterval(this.sweepTimer);
    this.sweepTimer = undefined;
  }

  /** Record what a connection can show. */
  hello(socket: Socket, message: ClientHelloMessage): void {
    this.capabilities.set(socket, new Set(message.capabilities));
    log.debug("chat socket: client capabilities", { capabilities: message.capabilities });
  }

  /** Whether this connection said it can show forms. */
  canShowForms(socket: Socket): boolean {
    return this.capabilities.get(socket)?.has(CLIENT_CAPABILITY_FORMS) ?? false;
  }

  private async present(form: StoredForm): Promise<FormMessage> {
    const backend = this.deps.forms.secretsBackend;
    const existing = new Set(backend ? (await backend.list()).map((entry) => entry.name) : []);
    return formMessage(form, {
      agentName: this.deps.agentName,
      conversationTitle: await this.deps.conversationTitle(form.conversationId),
      existingSecrets: existing,
    });
  }

  private async show(socket: Socket, form: StoredForm): Promise<void> {
    this.shownOn.set(form.id, socket);
    this.deps.send(socket, await this.present(form));
  }

  /** After a turn's response: show any form the turn opened. */
  async deliverOpenedSince(socket: Socket, conversationId: string, since: string): Promise<void> {
    if (this.canShowForms(socket)) {
      for (const form of await pendingForms(this.deps.db, conversationId)) {
        if (form.createdAt >= since) await this.show(socket, form);
      }
    }
  }

  /** The forms waiting in a conversation, for `history_page`; undefined for a client that can't show them. */
  async pendingFor(socket: Socket, conversationId: string): Promise<FormMessage[] | undefined> {
    let messages: FormMessage[] | undefined;
    if (this.canShowForms(socket)) {
      messages = [];
      for (const form of await pendingForms(this.deps.db, conversationId)) {
        this.shownOn.set(form.id, socket);
        messages.push(await this.present(form));
      }
    }
    return messages;
  }

  /** The note for a human turn about forms that expired since the last one, if any. */
  async expiredNoteFor(conversationId: string): Promise<string | undefined> {
    const expired = await takeUntoldExpiredForms(this.deps.db, conversationId);
    return expired.length > 0 ? expiredNote(expired) : undefined;
  }

  private refuse(socket: Socket, message: string, requestId?: string): void {
    this.deps.send(socket, {
      type: "error",
      message,
      ...(requestId !== undefined && { request_id: requestId }),
    });
  }

  /** `/setup`: open a helper's form for the person, with no model involved. */
  async handleRequest(
    socket: Socket,
    principalId: string,
    message: FormRequestMessage,
  ): Promise<void> {
    const params = message.params ?? {};
    const isStringParams = Object.values(params).every((value) => typeof value === "string");
    if (!this.canShowForms(socket)) {
      this.refuse(socket, "This client hasn't said it can show forms (client_hello).");
    } else if (!isStringParams) {
      this.refuse(socket, "form_request: every param must be a string.");
    } else {
      const opened = await openForm(this.openDeps, {
        conversationId: message.conversation_id,
        contactId: await this.deps.contactIdFor(principalId),
        spec: {
          kind: "helper",
          helper: message.helper,
          ...(message.form !== undefined && { form: message.form }),
          params: params as Record<string, string>,
        },
      });
      if (opened.ok) {
        log.info("forms: opened a helper's form at the person's request", {
          formId: opened.form.id,
          helper: message.helper,
          conversationId: message.conversation_id,
        });
        await this.show(socket, opened.form);
      } else {
        this.refuse(socket, opened.problem);
      }
    }
  }

  private status(
    socket: Socket,
    form: { id: string; conversationId: string },
    status: FormStatusMessage["status"],
    errors?: Record<string, string>,
  ): void {
    this.deps.send(socket, {
      type: "form_status",
      form_id: form.id,
      conversation_id: form.conversationId,
      status,
      ...(errors !== undefined && { errors }),
    });
  }

  /** The person's answer: check it, save secrets, record it, then start the result turn. */
  async handleSubmit(
    socket: Socket,
    principalId: string,
    message: FormSubmitMessage,
  ): Promise<void> {
    const form = await getForm(this.deps.db, message.form_id);
    const isResult = message.result === "ok" || message.result === "cancelled";
    if (form === undefined || form.conversationId !== message.conversation_id) {
      this.refuse(socket, "Form not found", message.form_id);
    } else if (!isResult) {
      this.refuse(socket, `form_submit: result must be "ok" or "cancelled"`, message.form_id);
    } else if (form.status !== FORM_STATUS.pending || form.expiresAt <= new Date().toISOString()) {
      const isExpired = form.status === FORM_STATUS.expired || form.status === FORM_STATUS.pending;
      this.status(
        socket,
        form,
        isExpired ? FORM_REPLY_STATUS.expired : FORM_REPLY_STATUS.alreadyAnswered,
      );
    } else if (message.result === "cancelled") {
      await this.finish(socket, principalId, form, null);
    } else {
      const checked = checkValues(form.definition, message.values ?? {});
      if (checked.ok) {
        const secretNames = new Set(secretFieldNames(form.definition));
        const result: FormResult = { values: {}, secretsStored: {} };
        for (const [name, value] of Object.entries(checked.values)) {
          if (secretNames.has(name)) {
            result.secretsStored[name] =
              form.definition.schema.properties[name]?.["x-sycamore-env"] ?? null;
          } else {
            result.values[name] = value;
          }
        }
        await this.finish(socket, principalId, form, result, checked.values);
      } else {
        this.status(socket, form, FORM_REPLY_STATUS.invalid, checked.errors);
      }
    }
  }

  private async finish(
    socket: Socket,
    principalId: string,
    form: StoredForm,
    result: FormResult | null,
    allValues: Record<string, string | number | boolean> = {},
  ): Promise<void> {
    const isSubmitted = result !== null;
    const status = isSubmitted ? FORM_STATUS.submitted : FORM_STATUS.cancelled;
    const isWinner = await answerForm(this.deps.db, form.id, status, result);
    let isSaved = isWinner;
    if (isWinner && result !== null) {
      isSaved = await this.saveSecrets(socket, form, result, allValues);
    }
    if (!isWinner) {
      this.status(socket, form, FORM_REPLY_STATUS.alreadyAnswered);
    } else if (isSaved) {
      this.shownOn.delete(form.id);
      this.status(
        socket,
        form,
        isSubmitted ? FORM_REPLY_STATUS.submitted : FORM_REPLY_STATUS.cancelled,
      );
      log.info("forms: answered", {
        formId: form.id,
        conversationId: form.conversationId,
        status,
        secretsStored: Object.keys(result?.secretsStored ?? {}),
      });
      await this.deps.runResultTurn(
        socket,
        principalId,
        form.conversationId,
        resultTranscriptLine(form, isSubmitted),
        resultNote(form, result),
      );
    }
  }

  /** Write each secret field; on a failure, reopen the form and say which field. */
  private async saveSecrets(
    socket: Socket,
    form: StoredForm,
    result: FormResult,
    allValues: Record<string, string | number | boolean>,
  ): Promise<boolean> {
    const backend = this.deps.forms.secretsBackend;
    const errors: Record<string, string> = {};
    for (const name of Object.keys(result.secretsStored)) {
      const label = form.definition.schema.properties[name]?.title ?? "";
      const isBlocked = Object.keys(errors).length > 0;
      if (backend === null) {
        errors[name] = "this agent has no secret store";
      } else if (!isBlocked) {
        try {
          await backend.set(name, String(allValues[name]), label);
        } catch (error) {
          log.error("forms: saving a secret from a form failed", { formId: form.id, name, error });
          errors[name] = "couldn't be saved; see the daemon's log";
        }
      }
    }
    const isSaved = Object.keys(errors).length === 0;
    if (!isSaved) {
      await reopenForm(this.deps.db, form.id);
      this.status(socket, form, FORM_REPLY_STATUS.invalid, errors);
    }
    return isSaved;
  }

  /** Expire overdue forms and tell any open connection that was showing one. */
  async sweep(): Promise<void> {
    for (const form of await expireDueForms(this.deps.db)) {
      const socket = this.shownOn.get(form.id);
      this.shownOn.delete(form.id);
      log.info("forms: expired unanswered", {
        formId: form.id,
        conversationId: form.conversationId,
      });
      if (socket !== undefined) this.status(socket, form, FORM_REPLY_STATUS.expired);
    }
  }
}
