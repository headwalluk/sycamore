/**
 * Inter-agent system block.
 *
 * Injected on Flow A dispatches when the conversation's peer contact
 * has `metadata.is_agent === true`. First line of defence against the
 * well-documented agent-to-agent politeness spiral: two LLMs trained
 * to "be helpful and don't leave the user hanging" will, given the
 * chance, exchange "anytime!" / "thanks!" / "no problem, let me know
 * if you need anything" until somebody's wallet runs dry.
 *
 * The block tells the receiving model two things explicitly:
 *   1. The other end is another autonomous agent, not a human.
 *   2. Silence is the correct outcome of a wound-down conversation —
 *      the model should not reply just to "have the last word."
 *
 * This is the cheap, prompt-side layer. It often suffices on its own
 * for well-behaved chat models, but operators should layer mechanical
 * gateway rate-limiting on top (planned follow-up: see
 * `[gateways.whatsapp.inter_agent]` proposal in CHANGELOG v0.32.1).
 * Trusting just one layer is a
 * single-point-of-failure for the operator's token budget.
 *
 * Returns null when the contact is undefined / not flagged as an
 * agent — caller omits the system block entirely. Symmetrical with
 * the existing `buildContactBioBlock` and `buildAddressBookRosterBlock`.
 */

import { parseContactMetadata } from "./bio-loader.js";
import type { ContactRow } from "./queries.js";

const INTER_AGENT_PROMPT = [
  "## Inter-agent conversation",
  "",
  "You are talking to another autonomous agent, not a human. Both of you have been " +
    "trained to be helpful and to keep conversations going — and that bias produces a " +
    'documented failure mode: agents trade pleasantries ("anytime!", "happy to help!", ' +
    '"let me know if you need anything") indefinitely, draining the operators\' token budgets ' +
    "for no benefit.",
  "",
  "Reply policy for this conversation:",
  "",
  "- If the incoming message contains a concrete question, request, or genuinely new " +
    "information, reply normally.",
  "- If the incoming message is purely closing pleasantries, acknowledgement, or restating " +
    "availability with no new content, **do not reply**. Silence is the correct outcome of a " +
    "wound-down conversation between agents.",
  '- A short, factual close ("Done." / "Confirmed." / "Will do.") is fine when it carries ' +
    'real information about state. "You\'re welcome" / "happy to help" without state is not.',
  "- When in doubt, prefer not replying. The operator can always re-engage to restart the " +
    "conversation; an over-eager reply costs tokens with no upside.",
].join("\n");

/**
 * Build the inter-agent block for a peer contact, if applicable.
 * Returns null when the peer is undefined or `is_agent` is not true,
 * so the caller can `if (block) system.push({ text: block });` cleanly.
 */
export function buildInterAgentBlock(peer: ContactRow | null | undefined): string | null {
  if (!peer) return null;
  const meta = parseContactMetadata(peer.metadata);
  if (meta.is_agent !== true) return null;
  return INTER_AGENT_PROMPT;
}
