/**
 * The chat socket's side of input forms: what each connection said it can show (`client_hello`),
 * sending forms to every forms connection of the contact, `/setup` requests, submissions, and the
 * expiry sweep. The submission writes secrets itself, all or none, through the store wrapper that
 * keeps the tool-result redactor in step, and never puts a secret's value in the database or a turn.
 */

import type { Socket } from "node:net";
import type { Knex } from "knex";
import { log } from "../lib/log.js";
import { checkValues, secretFieldNames } from "../forms/definition.js";
import { openForm, type OpenFormDeps } from "../forms/open.js";
import { expiredNote, formMessage, resultNote, resultTranscriptLine } from "../forms/present.js";
import {
  FORM_OPENED_BY,
  FORM_STATUS,
  answerForm,
  expireDueForms,
  getForm,
  pendingForms,
  pendingFormsForContact,
  reopenForm,
  takeUntoldExpiredForms,
  type FormResult,
  type StoredForm,
} from "../forms/store.js";
import type { SecretEntry, SecretsBackend } from "../secrets/backend.js";
import {
  FORM_REPLY_STATUS,
  type ClientHelloAckMessage,
  type ClientHelloMessage,
  type FormMessage,
  type FormRequestMessage,
  type FormStatusMessage,
  type FormSubmitMessage,
  type PendingFormSummary,
  type ServerMessage,
} from "./types.js";

/** The client capability that lets a connection's turns open forms. */
export const CLIENT_CAPABILITY_FORMS = "forms";
/** The client capabilities this daemon understands; others are left out of the ack. */
const KNOWN_CLIENT_CAPABILITIES: ReadonlySet<string> = new Set([CLIENT_CAPABILITY_FORMS]);
const DEFAULT_SWEEP_INTERVAL_MS = 60_000;
/** A `form_request`'s `request_id` is echoed back, so it's kept short. */
const REQUEST_ID_MAX_CHARS = 128;

const SAVE_FAILED_MESSAGE = "couldn't be saved; see the daemon's log";
const NOT_SAVED_MESSAGE = "not saved, because another secret in this form couldn't be";
const ROLLBACK_FAILED_MESSAGE =
  "was saved, but couldn't be put back as it was; check it with sycamore secret list";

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

/** What a connection said in its `client_hello`, and whose it is. */
interface FormsConnection {
  capabilities: ReadonlySet<string>;
  contactId: string | null;
}

export class SocketFormsHandler {
  private readonly deps: FormsHandlerDeps;
  private readonly connections = new Map<Socket, FormsConnection>();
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

  /** Record what a connection can show, and answer with `client_hello_ack`. */
  async hello(socket: Socket, principalId: string, message: ClientHelloMessage): Promise<void> {
    const accepted = message.capabilities.filter((name) => KNOWN_CLIENT_CAPABILITIES.has(name));
    const contactId = await this.deps.contactIdFor(principalId);
    this.connections.set(socket, { capabilities: new Set(accepted), contactId });
    log.debug("chat socket: client capabilities", { asked: message.capabilities, accepted });
    const ack: ClientHelloAckMessage = { type: "client_hello_ack", capabilities: accepted };
    if (accepted.includes(CLIENT_CAPABILITY_FORMS)) {
      ack.pending_forms = contactId === null ? [] : await this.pendingSummaries(contactId);
    }
    this.deps.send(socket, ack);
  }

  /** Forget a connection that closed. */
  forget(socket: Socket): void {
    this.connections.delete(socket);
  }

  /** Whether this connection said it can show forms. */
  canShowForms(socket: Socket): boolean {
    return this.connections.get(socket)?.capabilities.has(CLIENT_CAPABILITY_FORMS) ?? false;
  }

  private async pendingSummaries(contactId: string): Promise<PendingFormSummary[]> {
    const summaries: PendingFormSummary[] = [];
    for (const form of await pendingFormsForContact(this.deps.db, contactId)) {
      summaries.push({
        form_id: form.id,
        conversation_id: form.conversationId,
        conversation_title: await this.deps.conversationTitle(form.conversationId),
        title: form.definition.title,
        expires_at: form.expiresAt,
      });
    }
    return summaries;
  }

  /**
   * The connections that hear about a form: every forms connection of its contact, plus `origin`
   * when it can show forms (a form with no contact reaches only the connection that opened it).
   */
  private audience(form: StoredForm, origin?: Socket): Socket[] {
    const sockets = new Set<Socket>();
    if (origin !== undefined && this.canShowForms(origin)) sockets.add(origin);
    if (form.contactId !== null) {
      for (const [socket, connection] of this.connections) {
        const isContacts = connection.contactId === form.contactId;
        if (isContacts && connection.capabilities.has(CLIENT_CAPABILITY_FORMS)) sockets.add(socket);
      }
    }
    return [...sockets];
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

  /** Send a form to its audience; `requester`'s copy carries its `request_id`. */
  private async show(form: StoredForm, origin: Socket, requestId?: string): Promise<void> {
    const message = await this.present(form);
    for (const socket of this.audience(form, origin)) {
      const isRequester = socket === origin && requestId !== undefined;
      this.deps.send(socket, isRequester ? { ...message, request_id: requestId } : message);
    }
  }

  /** After a turn's response: show any form the turn opened. */
  async deliverOpenedSince(socket: Socket, conversationId: string, since: string): Promise<void> {
    if (this.canShowForms(socket)) {
      for (const form of await pendingForms(this.deps.db, conversationId)) {
        if (form.createdAt >= since) await this.show(form, socket);
      }
    }
  }

  /** The forms waiting in a conversation, for `history_page`; undefined for a client that can't show them. */
  async pendingFor(socket: Socket, conversationId: string): Promise<FormMessage[] | undefined> {
    let messages: FormMessage[] | undefined;
    if (this.canShowForms(socket)) {
      messages = [];
      for (const form of await pendingForms(this.deps.db, conversationId)) {
        messages.push(await this.present(form));
      }
    }
    return messages;
  }

  /**
   * The note for a human turn about forms the agent opened that expired since the last one, if
   * any. A form the person opened with `/setup` expires without the agent hearing of it.
   */
  async expiredNoteFor(conversationId: string): Promise<string | undefined> {
    const expired = await takeUntoldExpiredForms(this.deps.db, conversationId);
    const agentsForms = expired.filter((form) => form.openedBy === FORM_OPENED_BY.agent);
    return agentsForms.length > 0 ? expiredNote(agentsForms) : undefined;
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
    const requestId = message.request_id;
    const isRequestIdTooLong = requestId !== undefined && requestId.length > REQUEST_ID_MAX_CHARS;
    if (isRequestIdTooLong) {
      this.refuse(
        socket,
        `form_request: request_id is longer than ${REQUEST_ID_MAX_CHARS} characters.`,
      );
    } else if (!this.canShowForms(socket)) {
      this.refuse(socket, "This client hasn't said it can show forms (client_hello).", requestId);
    } else if (!isStringParams) {
      this.refuse(socket, "form_request: every param must be a string.", requestId);
    } else {
      const opened = await openForm(this.openDeps, {
        conversationId: message.conversation_id,
        contactId: await this.deps.contactIdFor(principalId),
        openedBy: FORM_OPENED_BY.person,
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
        await this.show(opened.form, socket, requestId);
      } else {
        this.refuse(socket, opened.problem, requestId);
      }
    }
  }

  private status(
    socket: Socket,
    form: { id: string; conversationId: string },
    status: FormStatusMessage["status"],
    isTurn: boolean,
    errors?: Record<string, string>,
  ): void {
    this.deps.send(socket, {
      type: "form_status",
      form_id: form.id,
      conversation_id: form.conversationId,
      status,
      ...(errors !== undefined && { errors }),
      turn: isTurn,
    });
  }

  /** Tell every other forms connection of the contact that a form closed. */
  private announceClosed(
    form: StoredForm,
    status: FormStatusMessage["status"],
    except?: Socket,
  ): void {
    for (const socket of this.audience(form)) {
      if (socket !== except) this.status(socket, form, status, false);
    }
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
        false,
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
        this.status(socket, form, FORM_REPLY_STATUS.invalid, false, checked.errors);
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
      this.status(socket, form, FORM_REPLY_STATUS.alreadyAnswered, false);
    } else if (isSaved) {
      // The agent asked, so it hears either answer. A form the person opened needs a turn only
      // when something came back.
      const isTurn = isSubmitted || form.openedBy === FORM_OPENED_BY.agent;
      const replyStatus = isSubmitted ? FORM_REPLY_STATUS.submitted : FORM_REPLY_STATUS.cancelled;
      this.status(socket, form, replyStatus, isTurn);
      this.announceClosed(form, replyStatus, socket);
      log.info("forms: answered", {
        formId: form.id,
        conversationId: form.conversationId,
        status,
        openedBy: form.openedBy,
        secretsStored: Object.keys(result?.secretsStored ?? {}),
        isTurn,
      });
      if (isTurn) {
        await this.deps.runResultTurn(
          socket,
          principalId,
          form.conversationId,
          resultTranscriptLine(form, isSubmitted),
          resultNote(form, result),
        );
      }
    }
  }

  /**
   * Write every secret field, or none: on a failure, put back the ones already written as they
   * were, reopen the form, and say which field failed.
   */
  private async saveSecrets(
    socket: Socket,
    form: StoredForm,
    result: FormResult,
    allValues: Record<string, string | number | boolean>,
  ): Promise<boolean> {
    const backend = this.deps.forms.secretsBackend;
    const names = Object.keys(result.secretsStored);
    let errors: Record<string, string> = {};
    if (backend === null && names.length > 0) {
      for (const name of names) errors[name] = "this agent has no secret store";
    } else if (backend !== null) {
      const previous = new Map<string, SecretEntry | null>();
      let failedName: string | undefined;
      for (const name of names) {
        const label = form.definition.schema.properties[name]?.title ?? "";
        try {
          previous.set(name, await backend.get(name));
          await backend.set(name, String(allValues[name]), label);
        } catch (error) {
          log.error("forms: saving a secret from a form failed", { formId: form.id, name, error });
          failedName = name;
          break;
        }
      }
      if (failedName !== undefined) {
        errors = await this.rollBack(backend, form, names, failedName, previous);
      }
    }
    const isSaved = Object.keys(errors).length === 0;
    if (!isSaved) {
      await reopenForm(this.deps.db, form.id);
      this.status(socket, form, FORM_REPLY_STATUS.invalid, false, errors);
    }
    return isSaved;
  }

  /** Undo the secrets a failed save wrote, and return the errors to show for each field. */
  private async rollBack(
    backend: SecretsBackend,
    form: StoredForm,
    names: readonly string[],
    failedName: string,
    previous: ReadonlyMap<string, SecretEntry | null>,
  ): Promise<Record<string, string>> {
    const errors: Record<string, string> = {};
    for (const name of names) {
      const isWritten = name !== failedName && previous.has(name);
      errors[name] = name === failedName ? SAVE_FAILED_MESSAGE : NOT_SAVED_MESSAGE;
      if (isWritten) {
        const before = previous.get(name) ?? null;
        try {
          if (before === null) {
            await backend.delete(name);
          } else {
            await backend.set(name, before.value, before.label);
          }
        } catch (error) {
          log.error("forms: putting back a secret after a failed save failed", {
            formId: form.id,
            name,
            error,
          });
          errors[name] = ROLLBACK_FAILED_MESSAGE;
        }
      }
    }
    log.warn("forms: a form's secrets weren't saved; the ones written were put back", {
      formId: form.id,
      failedName,
    });
    return errors;
  }

  /** Expire overdue forms and tell every forms connection of each one's contact. */
  async sweep(): Promise<void> {
    for (const form of await expireDueForms(this.deps.db)) {
      log.info("forms: expired unanswered", {
        formId: form.id,
        conversationId: form.conversationId,
      });
      this.announceClosed(form, FORM_REPLY_STATUS.expired);
    }
  }
}
