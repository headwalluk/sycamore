/**
 * Shared tool-loop dispatcher (M9.0).
 *
 * Flow A (chat), Flow B (task iteration), and Flow C (event handler) all
 * need the same underlying pattern: send a CanonicalRequest to a provider,
 * execute any tool_use blocks the model returns, feed the results back,
 * and loop until the model stops calling tools.
 *
 * This module extracts that logic so each flow consumes it uniformly.
 * The flow discriminator on the deps lets tools (and log output) identify
 * the calling context when that matters.
 */

import { log } from "../lib/log.js";
import { toolResultRedactor } from "../lib/secret-redactor.js";
import type {
  CanonicalRequest,
  CanonicalResponse,
  CanonicalUsage,
  ContentBlock,
  TextBlock,
  ToolResultBlock,
  ToolUseBlock,
} from "../providers/types.js";
import type { ToolRegistry } from "../tools/registry.js";
import { THINKING_MODES } from "../providers/thinking.js";
import type { FlowKind, ToolContext } from "../tools/types.js";

// ── Constants ─────────────────────────────────────────────────────

/**
 * Safety cap to prevent runaway tool loops. Overridable per call.
 *
 * Raised 10 → 20 when Opus 4.8 became the workhorse model: it is
 * genuinely enthusiastic about multi-step tool use and was occasionally
 * hitting the old cap mid-flight on legitimate iterative chat work
 * (e.g. a back-and-forth coding session). 20 gives that headroom while
 * still bounding a true runaway loop.
 */
export const DEFAULT_MAX_TOOL_ROUNDS = 20;

/**
 * Sent, for one extra call only, when the model's reply hit max_tokens.
 * Two cases: it was partway through a tool call (the call is never run),
 * or it ran out before writing one at all, usually while thinking, so the
 * reply is empty or stops mid-sentence. Either way the turn used to just
 * end, and the model didn't know why (Zee's turns on a client site build
 * and a Coop test, 2026-10-31). Not persisted: what's kept is the model's own
 * explanation.
 */
function cutOffNotice(toolNames: string[], maxTokens: number, isUnattended: boolean): string {
  const whatHappened =
    toolNames.length > 0
      ? `partway through a tool call (${toolNames.map((name) => `\`${name}\``).join(", ")}), ` +
        `so the call was cut off and NOT run. Nothing was written or changed by it.`
      : `before you finished it. Any tool call you were about to make was NOT made, ` +
        `and the user may have seen nothing, or only the start of your reply.`;
  return (
    `[Sycamore] Your last reply reached the output limit (max_tokens ${maxTokens}) ` +
    `${whatHappened} Your thinking, your text and any tool call's content all count ` +
    `towards that limit, so trying the same thing again will be cut off again. Don't ` +
    `call any tools in this reply. ` +
    (isUnattended ? UNATTENDED_CUT_OFF_ASK : ATTENDED_CUT_OFF_ASK)
  );
}

/** What a chat turn's cut-off notice asks for: an explanation and a question. */
const ATTENDED_CUT_OFF_ASK =
  `Tell the user plainly, in a sentence or two, that something went wrong and why, ` +
  `then suggest how to do the work in smaller pieces (for example, write a long file ` +
  `in sections: overwrite with the first section, then append the rest; or split it ` +
  `into several files), and ask whether to go ahead.`;

/**
 * A program run has nobody reading it as it happens, so a question would go
 * unanswered. The reply becomes the run's summary instead.
 */
const UNATTENDED_CUT_OFF_ASK =
  `This is a scheduled program run: nobody is reading this reply as it happens, so ` +
  `don't ask a question. State in two or three sentences what was cut off, what that ` +
  `means was not done, and how the program should do the work in smaller pieces next ` +
  `time. The run will be recorded as failed with your reply as its summary.`;

/** Used when the follow-up call fails or comes back with no text. */
function cutOffFallbackText(toolNames: string[], maxTokens: number, isUnattended: boolean): string {
  const whatHappened =
    toolNames.length > 0
      ? `partway through a ${toolNames.map((name) => `\`${name}\``).join(", ")} call, ` +
        `so the call wasn't run and nothing was changed`
      : `before I'd finished, so I stopped short of what I meant to do`;
  return (
    `Something went wrong: my reply hit the output limit (${maxTokens} tokens) ` +
    `${whatHappened}. ` +
    (isUnattended
      ? `The work needs doing in smaller pieces.`
      : `I'll need to do this in smaller pieces. Shall I go ahead that way?`)
  );
}

// ── Types ─────────────────────────────────────────────────────────

/** Minimal provider shape the dispatcher needs. */
export interface DispatchProvider {
  send(req: CanonicalRequest): Promise<CanonicalResponse>;
}

/** Dependencies passed to the dispatcher on every call. */
export interface DispatchDeps {
  /** Tool registry — used to look up and execute tool_use blocks. */
  toolRegistry: ToolRegistry;
  /** Which flow is dispatching (conversation / task_iteration / handler). */
  flow: FlowKind;
  /** Context threaded into every tool handler call. */
  toolContext: ToolContext;
  /** Optional override of the default tool-round cap. */
  maxToolRounds?: number;
  /**
   * Optional progress hook, called as the loop runs so a surface can
   * show what a long turn is doing before the final response arrives.
   * Purely observational: a throwing hook is logged and ignored, never
   * allowed to fail the turn.
   */
  onProgress?: (event: DispatchProgressEvent) => void;
}

/** A tool-execution milestone, before the loop tags it with its round. */
export type ToolProgressEvent =
  | { kind: "tool_start"; toolUseId: string; name: string; input: unknown }
  | {
      kind: "tool_end";
      toolUseId: string;
      name: string;
      isError: boolean;
      elapsedMs: number;
    };

/**
 * Progress through a tool-loop dispatch. `round` is 1-based and matches
 * the provider call that produced the event.
 *
 * - `assistant_text`: text the model wrote alongside its tool calls (its
 *   narration, e.g. "I'll check the logs first"). Only emitted for rounds
 *   that go on to run tools; the final answer arrives as the dispatch
 *   result, not as progress.
 * - `tool_start` / `tool_end`: bracket each tool execution.
 */
export type DispatchProgressEvent =
  { kind: "assistant_text"; round: number; text: string } | (ToolProgressEvent & { round: number });

/** Aggregated result of a tool-loop dispatch. */
export interface DispatchResult {
  /** The final provider response (the one that did not stop with tool_use). */
  response: CanonicalResponse;
  /** All content blocks produced across every round (intermediate tool_use + final text). */
  allContent: ContentBlock[];
  /** All tool_result blocks generated across every round. */
  allToolResults: ContentBlock[];
  /** Usage totals across every round. */
  totalUsage: CanonicalUsage;
  /**
   * True when the dispatch loop terminated because it ran out of
   * permitted rounds (`maxToolRounds`) rather than because the model
   * stopped calling tools naturally. The caller can use this to
   * surface the specific cause when an iteration ends without a
   * control-tool call.
   */
  hitMaxToolRounds?: boolean;
  /**
   * Set when the final reply hit max_tokens: the names of any tool calls
   * it was writing (never run), or an empty list if it was cut off before
   * one, typically while thinking. The model was told and asked to explain
   * and suggest smaller steps, and that explanation ends the turn.
   */
  cutOffToolCalls?: string[];
}

// ── Helpers ───────────────────────────────────────────────────────

/**
 * Partition a response's content into the ids of any tool_use blocks it
 * carries and a copy of the content with those tool_use blocks removed.
 *
 * Used at both points where the dispatcher returns a response that will
 * NOT have its tool_use blocks executed — the natural early exit (a
 * non-"tool_use" stop reason) and the max-rounds cap. In both cases a
 * surviving tool_use block would be persisted as an orphan (a tool_use
 * with no matching tool_result), which strict providers reject on
 * replay. Stripping at the source keeps the invariant "every persisted
 * tool_use has a matching tool_result" without relying on the history
 * loader's healer to clean up afterward.
 */
function partitionUnexecutedToolUse(content: ContentBlock[]): {
  toolUseIds: string[];
  safeContent: ContentBlock[];
} {
  const toolUseIds = content
    .filter((block): block is ToolUseBlock => block.type === "tool_use")
    .map((block) => block.id);
  const safeContent = content.filter((block) => block.type !== "tool_use");
  return { toolUseIds, safeContent };
}

/**
 * Fold one provider call's usage into a turn's running total.
 *
 * Every provider call a turn makes must go through here — the in-loop
 * rounds and the final wrap-up call after the round cap alike. Those two
 * paths previously accumulated separately, and the wrap-up path counted
 * only input/output, silently dropping the last call's cache tokens on
 * exactly the longest turns. One function, so the two can't drift again.
 *
 * Cache fields stay `undefined` rather than becoming `0` when a provider
 * reports nothing, so "this provider doesn't report cache usage" remains
 * distinguishable from "nothing was cached".
 */
function accumulateUsage(total: CanonicalUsage, round: CanonicalUsage): void {
  total.inputTokens += round.inputTokens;
  total.outputTokens += round.outputTokens;
  if (round.cacheReadTokens) {
    total.cacheReadTokens = (total.cacheReadTokens ?? 0) + round.cacheReadTokens;
  }
  if (round.cacheWriteTokens) {
    total.cacheWriteTokens = (total.cacheWriteTokens ?? 0) + round.cacheWriteTokens;
  }
}

/**
 * Deliver a progress event to the caller's hook, if any. Progress is a
 * side channel: a hook that throws (a closed socket, say) must not take
 * the turn down with it, so the failure is logged and the loop carries on.
 */
function emitProgress(deps: DispatchDeps, event: DispatchProgressEvent): void {
  if (!deps.onProgress) return;
  try {
    deps.onProgress(event);
  } catch (err) {
    log.warn("dispatch: progress hook threw, continuing", {
      flow: deps.flow,
      kind: event.kind,
      error: err,
    });
  }
}

/** Join a response's text blocks into the model's narration for the round. */
function narrationText(content: ContentBlock[]): string {
  return content
    .filter((block): block is TextBlock => block.type === "text")
    .map((block) => block.text)
    .join("\n")
    .trim();
}

/** What the follow-up call after a cut-off produced, ready to append to the turn. */
interface CutOffExplanation {
  /** Text blocks to add to the turn: the model's explanation, or the fallback. */
  content: ContentBlock[];
  /** The follow-up response (tool_use stripped), or undefined if the call failed. */
  response?: CanonicalResponse;
  usage?: CanonicalUsage;
}

/**
 * After a reply was cut off at max_tokens, mid-tool-call or before one,
 * give the model one more call to say so in its own words and suggest
 * smaller steps.
 *
 * The request carries the reply's surviving text as the assistant
 * message, then a one-off notice as a user message. Tools stay declared
 * (history may hold earlier tool_use blocks), but anything it calls is
 * stripped, as in the round-cap wrap-up. If the call fails, or comes back
 * with no text, a fixed explanation is used, so the turn always tells the
 * user what happened.
 */
async function explainCutOff(
  request: CanonicalRequest,
  survivingContent: ContentBlock[],
  toolNames: string[],
  provider: DispatchProvider,
  deps: DispatchDeps,
): Promise<CutOffExplanation> {
  const isUnattended = deps.toolContext.program !== undefined;
  const fallback: ContentBlock[] = [
    { type: "text", text: cutOffFallbackText(toolNames, request.maxTokens, isUnattended) },
  ];
  const assistantContent: ContentBlock[] =
    survivingContent.length > 0 ? survivingContent : [{ type: "text", text: "…" }];
  // A couple of sentences need no deliberation, and default thinking could
  // spend this call's budget too.
  const followUp: CanonicalRequest = {
    ...request,
    thinking: THINKING_MODES.minimal,
    messages: [
      ...request.messages,
      { role: "assistant", content: assistantContent },
      {
        role: "user",
        content: cutOffNotice(toolNames, request.maxTokens, isUnattended),
      },
    ],
  };

  log.warn("dispatch: reply cut off at max_tokens mid-tool-call, asking the model to explain", {
    flow: deps.flow,
    maxTokens: request.maxTokens,
    toolNames,
  });

  let response: CanonicalResponse;
  try {
    response = await provider.send(followUp);
  } catch (err) {
    log.warn("dispatch: cut-off follow-up call failed, using the fixed explanation", {
      flow: deps.flow,
      error: err,
    });
    return { content: fallback };
  }

  const { toolUseIds, safeContent } = partitionUnexecutedToolUse(response.content);
  if (toolUseIds.length > 0) {
    log.warn("dispatch: stripping tool_use from the cut-off follow-up", {
      flow: deps.flow,
      toolUseIds,
    });
  }
  const hasText = narrationText(safeContent).length > 0;
  if (!hasText) {
    // The turn then reports the original max_tokens stop, which is what
    // the fixed explanation describes.
    log.warn("dispatch: cut-off follow-up had no text, using the fixed explanation", {
      flow: deps.flow,
      stopReason: response.stopReason,
    });
    return { content: fallback, usage: response.usage };
  }
  return {
    content: safeContent,
    response: { ...response, content: safeContent },
    usage: response.usage,
  };
}

// ── Main dispatcher ───────────────────────────────────────────────

/**
 * Send a request and loop through tool_use rounds until the model stops
 * calling tools. Returns the final response plus aggregated content and
 * usage. Errors from the provider propagate; tool handler errors are
 * caught and reported as is_error tool_result blocks.
 */
export async function dispatchWithToolLoop(
  request: CanonicalRequest,
  provider: DispatchProvider,
  deps: DispatchDeps,
): Promise<DispatchResult> {
  const maxRounds = deps.maxToolRounds ?? DEFAULT_MAX_TOOL_ROUNDS;
  // The tools this request offered are the only ones it may run. The model
  // can name any tool (a hallucination, an old one from history); the
  // registry holds disabled and program-excluded tools too.
  const offeredToolNames: ReadonlySet<string> = new Set(request.tools.map((tool) => tool.name));
  let currentRequest = request;
  const allContent: ContentBlock[] = [];
  const allToolResults: ContentBlock[] = [];
  const totalUsage: CanonicalUsage = { inputTokens: 0, outputTokens: 0 };

  for (let round = 0; round < maxRounds; round++) {
    const response = await provider.send(currentRequest);

    accumulateUsage(totalUsage, response.usage);

    // Model didn't call tools — we're done. A tool_use block can still
    // appear in the content with a non-"tool_use" stop reason — most
    // commonly "max_tokens" (the model was cut off mid-tool-call) or a
    // truncated / interrupted stream. Those blocks were never executed,
    // so persisting them verbatim would leave an orphan tool_use. Strip
    // them before returning, mirroring the max-rounds path below.
    if (response.stopReason !== "tool_use") {
      const { toolUseIds, safeContent } = partitionUnexecutedToolUse(response.content);
      if (toolUseIds.length > 0) {
        log.warn("dispatch: stripping unresolved tool_use from terminal response", {
          flow: deps.flow,
          stopReason: response.stopReason,
          toolUseIds,
        });
      }

      // A reply cut off at max_tokens, with or without a tool call in it,
      // ends with the model's own account of what happened.
      if (response.stopReason === "max_tokens") {
        allContent.push(...safeContent);
        const toolNames = response.content
          .filter((block): block is ToolUseBlock => block.type === "tool_use")
          .map((block) => block.name);
        const explanation = await explainCutOff(
          currentRequest,
          safeContent,
          toolNames,
          provider,
          deps,
        );
        if (explanation.usage) {
          accumulateUsage(totalUsage, explanation.usage);
        }
        allContent.push(...explanation.content);
        return {
          response: explanation.response ?? { ...response, content: safeContent },
          allContent,
          allToolResults,
          totalUsage,
          cutOffToolCalls: toolNames,
        };
      }

      // Common case — no stray tool_use — preserves response identity for
      // callers (and tests) that compare the returned response by reference.
      if (toolUseIds.length === 0) {
        allContent.push(...response.content);
        return { response, allContent, allToolResults, totalUsage };
      }
      allContent.push(...safeContent);
      return {
        response: { ...response, content: safeContent },
        allContent,
        allToolResults,
        totalUsage,
      };
    }

    allContent.push(...response.content);

    const roundNumber = round + 1;
    const narration = narrationText(response.content);
    if (narration.length > 0) {
      emitProgress(deps, { kind: "assistant_text", round: roundNumber, text: narration });
    }

    const toolUseBlocks = response.content.filter(
      (block): block is ToolUseBlock => block.type === "tool_use",
    );

    const toolResults = await executeTools(toolUseBlocks, deps, offeredToolNames, (event) =>
      emitProgress(deps, { ...event, round: roundNumber }),
    );
    allToolResults.push(...toolResults);

    currentRequest = {
      ...currentRequest,
      messages: [
        ...currentRequest.messages,
        { role: "assistant", content: response.content },
        { role: "user", content: toolResults },
      ],
    };

    log.debug("dispatch: tool loop continuing", {
      flow: deps.flow,
      round: round + 1,
      toolsCalled: toolUseBlocks.map((block) => block.name),
    });
  }

  // Hit the cap — give the model one more turn to produce a final answer
  // without calling more tools, then return whatever we got.
  log.warn("dispatch: tool loop hit max rounds", {
    flow: deps.flow,
    maxRounds,
  });
  const finalResponse = await provider.send(currentRequest);

  // The final call intentionally does not execute tools. If the model still
  // emitted tool_use blocks, they would be persisted as orphans in
  // assistant_blocks with no matching tool_result, which strict providers
  // (Anthropic direct) reject on replay. Strip them here so the invariant
  // "every persisted tool_use has a matching tool_result" always holds.
  const { toolUseIds: orphanToolUseIds, safeContent: safeFinalContent } =
    partitionUnexecutedToolUse(finalResponse.content);
  if (orphanToolUseIds.length > 0) {
    log.warn("dispatch: stripping unresolved tool_use from final response", {
      flow: deps.flow,
      toolUseIds: orphanToolUseIds,
    });
  }
  allContent.push(...safeFinalContent);
  accumulateUsage(totalUsage, finalResponse.usage);
  return {
    response: { ...finalResponse, content: safeFinalContent },
    allContent,
    allToolResults,
    totalUsage,
    hitMaxToolRounds: true,
  };
}

// ── Tool execution ────────────────────────────────────────────────

/**
 * Execute a batch of tool_use blocks against the registry and return the
 * corresponding tool_result blocks. A missing tool or a thrown handler
 * becomes an `is_error: true` result — the tool loop never aborts just
 * because a single tool failed.
 */
export async function executeTools(
  toolUseBlocks: ToolUseBlock[],
  deps: DispatchDeps,
  offeredToolNames: ReadonlySet<string>,
  onToolEvent?: (event: ToolProgressEvent) => void,
): Promise<ToolResultBlock[]> {
  const results: ToolResultBlock[] = [];
  await refreshRedactor(deps.flow);

  for (const block of toolUseBlocks) {
    onToolEvent?.({
      kind: "tool_start",
      toolUseId: block.id,
      name: block.name,
      input: block.input,
    });
    const startedAt = Date.now();
    const result = redactToolResult(
      await executeOneTool(block, deps, offeredToolNames),
      block.name,
      deps.flow,
    );
    results.push(result);
    onToolEvent?.({
      kind: "tool_end",
      toolUseId: block.id,
      name: block.name,
      isError: result.is_error === true,
      elapsedMs: Date.now() - startedAt,
    });
  }

  return results;
}

/**
 * Run a single tool_use block and return its tool_result. A tool the
 * request didn't offer, a missing tool or a thrown handler becomes an
 * `is_error: true` result.
 */
async function executeOneTool(
  block: ToolUseBlock,
  deps: DispatchDeps,
  offeredToolNames: ReadonlySet<string>,
): Promise<ToolResultBlock> {
  const wasOffered = offeredToolNames.has(block.name);
  const tool = wasOffered ? deps.toolRegistry.get(block.name) : undefined;

  if (!wasOffered) {
    log.warn("dispatch: refused a tool this request didn't offer", {
      flow: deps.flow,
      name: block.name,
    });
  }
  if (!tool) {
    log.warn("dispatch: tool not found", { flow: deps.flow, name: block.name });
    return {
      type: "tool_result",
      tool_use_id: block.id,
      content: JSON.stringify({ error: `Tool "${block.name}" is not available.` }),
      is_error: true,
    };
  }

  log.info("dispatch: executing tool", { flow: deps.flow, name: block.name });

  try {
    const result = await tool.handler(block.input, deps.toolContext);
    // Rich content (images from `file_read`, MCP tools,
    // or a helper's `_sycamore_content` envelope) replaces the stringified
    // payload outright: by contract the tool has already put any text it
    // wants the model to see into the array. See docs/media.md.
    const contentBlocks = result.contentBlocks ?? [];
    if (contentBlocks.length > 0) {
      return {
        type: "tool_result",
        tool_use_id: block.id,
        content: contentBlocks,
        is_error: !result.success,
      };
    }
    // On failure a handler's `content` is frequently a placeholder
    // (commonly `undefined`, via the `undefined as never` pattern), and
    // the real signal lives in `result.error`. Serialize the error in
    // that case so the model actually sees why the tool failed. Then
    // guard against a still-undefined payload: `JSON.stringify(undefined)`
    // returns `undefined` (not a string), which yields a tool_result
    // block with `content: undefined` and crashes the Anthropic mapper's
    // `block.content.map(...)` on the next tool-loop round.
    const payload = result.success
      ? result.content
      : (result.error ?? {
          code: "TOOL_ERROR",
          message: "Tool reported failure without detail.",
        });
    const serialized =
      JSON.stringify(payload) ??
      JSON.stringify({ code: "TOOL_ERROR", message: "Tool returned no serialisable content." });
    return {
      type: "tool_result",
      tool_use_id: block.id,
      content: serialized,
      is_error: !result.success,
    };
  } catch (err) {
    const msg = toolResultRedactor.redact(err instanceof Error ? err.message : String(err)).text;
    log.error("dispatch: tool handler threw", {
      flow: deps.flow,
      name: block.name,
      error: msg,
    });
    return {
      type: "tool_result",
      tool_use_id: block.id,
      content: JSON.stringify({ error: msg }),
      is_error: true,
    };
  }
}

/**
 * Pick up secrets added to the store since the last batch. A failure leaves the redactor with the
 * secrets it already holds, and is logged.
 */
async function refreshRedactor(flow: FlowKind): Promise<void> {
  try {
    await toolResultRedactor.refresh();
  } catch (error) {
    log.warn("dispatch: couldn't refresh the secrets to redact; using the ones already held", {
      flow,
      error,
    });
  }
}

/**
 * Replace any known secret value in a tool result with a named placeholder, before the result is
 * stored or sent. See "Secrets in tool results" in docs/configuration-reference.md.
 */
function redactToolResult(result: ToolResultBlock, name: string, flow: FlowKind): ToolResultBlock {
  const labels = new Set<string>();
  const redactText = (text: string): string => {
    const redaction = toolResultRedactor.redact(text);
    for (const label of redaction.labels) {
      labels.add(label);
    }
    return redaction.text;
  };
  const content =
    typeof result.content === "string"
      ? redactText(result.content)
      : result.content.map((contentBlock) =>
          contentBlock.type === "text"
            ? { ...contentBlock, text: redactText(contentBlock.text) }
            : contentBlock,
        );
  const isRedacted = labels.size > 0;
  if (isRedacted) {
    log.warn("dispatch: removed secrets from a tool result", {
      flow,
      name,
      secrets: [...labels],
    });
  }
  return isRedacted ? { ...result, content } : result;
}
