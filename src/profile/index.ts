/**
 * Agent profile (M48).
 *
 * Builds, once at daemon startup, the `agent` object the chat socket
 * sends in every `welcome`, and holds the avatar bytes for `avatar`
 * requests. Everything here reaches every principal, so it is
 * presentation data only: never the system prompt, host names, paths,
 * contact details or model configuration.
 *
 * The profile comes from the operator's `[profile]` TOML section and
 * nowhere else. No tool writes it (security rule 3). Changing it takes a
 * restart; open connections are not told.
 */

import { PROJECT } from "../constants.js";
import {
  CHAT_CAPABILITIES,
  type ChatCapability,
  type WelcomeAgent,
  type WelcomeAgentAttachments,
  type WelcomeAgentForms,
  type WelcomeAgentUploads,
} from "../socket/types.js";
import { loadAvatar, type LoadedAvatar } from "./avatar.js";

export { loadAvatar, parseImageHeader, AVATAR_MIME } from "./avatar.js";
export type { AvatarMime, LoadedAvatar } from "./avatar.js";

export interface AgentProfile {
  /** Sent as `welcome.agent`. */
  agent: WelcomeAgent;
  /** The avatar served by `avatar`, or null when none is configured. */
  avatar: LoadedAvatar | null;
}

/** The operator's `[profile]` settings, as surfaced on `config.profile`. */
export interface ProfileSettings {
  displayName: string | undefined;
  tagline: string | undefined;
  accentColor: string | undefined;
  avatarPath: string | undefined;
}

/** Capabilities every daemon at this version supports. */
const BASE_CAPABILITIES: readonly ChatCapability[] = [
  CHAT_CAPABILITIES.conversations,
  CHAT_CAPABILITIES.history,
  CHAT_CAPABILITIES.park,
  CHAT_CAPABILITIES.finalize,
  CHAT_CAPABILITIES.progress,
  CHAT_CAPABILITIES.locale,
];

/**
 * Assemble the profile from settings and an already-loaded avatar. Pure;
 * exported so tests can build a profile without touching disk.
 */
export function buildAgentProfile(
  name: string,
  settings: Omit<ProfileSettings, "avatarPath">,
  avatar: LoadedAvatar | null,
  uploads?: WelcomeAgentUploads,
  attachments?: WelcomeAgentAttachments,
  forms?: WelcomeAgentForms,
): AgentProfile {
  const capabilities: ChatCapability[] = [...BASE_CAPABILITIES];
  const agent: WelcomeAgent = {
    name,
    sycamore_version: PROJECT.VERSION,
    capabilities,
  };

  // Leave unset fields out entirely rather than sending null or "".
  if (settings.displayName !== undefined) agent.display_name = settings.displayName;
  if (settings.tagline !== undefined) agent.tagline = settings.tagline;
  if (settings.accentColor !== undefined) agent.accent_color = settings.accentColor;
  if (avatar !== null) {
    agent.avatar = {
      sha256: avatar.sha256,
      mime: avatar.mime,
      width: avatar.width,
      height: avatar.height,
      bytes: avatar.bytes.length,
    };
    capabilities.push(CHAT_CAPABILITIES.avatar);
  }
  if (uploads !== undefined) {
    agent.uploads = { max_bytes: uploads.max_bytes, extensions: [...uploads.extensions] };
    capabilities.push(CHAT_CAPABILITIES.upload);
  }
  if (attachments !== undefined) {
    agent.attachments = { max_bytes: attachments.max_bytes };
    capabilities.push(CHAT_CAPABILITIES.attachments);
  }
  if (forms !== undefined) {
    agent.forms = { expiry_minutes: forms.expiry_minutes };
    capabilities.push(CHAT_CAPABILITIES.forms);
  }

  return { agent, avatar };
}

/**
 * Load the agent profile for this daemon run. `name` is the agent's POSIX
 * user. `uploads` is given when `[uploads]` is on (M55), `attachments` when
 * `[attachments]` is (M59), `forms` when `[forms]` is. Throws if the configured avatar is missing or
 * invalid, which should stop startup.
 */
export async function loadAgentProfile(
  name: string,
  settings: ProfileSettings,
  uploads?: WelcomeAgentUploads,
  attachments?: WelcomeAgentAttachments,
  forms?: WelcomeAgentForms,
): Promise<AgentProfile> {
  const avatar = settings.avatarPath === undefined ? null : await loadAvatar(settings.avatarPath);
  return buildAgentProfile(name, settings, avatar, uploads, attachments, forms);
}
