/**
 * Identity checks: an operator principal with its contact, the chat
 * socket's directory and group, SOUL.md sections still holding the
 * template's placeholders, and the `[profile].avatar` image.
 */

import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, statSync } from "node:fs";
import { userInfo } from "node:os";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import Database from "better-sqlite3";
import { CHAT_SOCKET, DEV_PRINCIPAL } from "../../constants.js";
import { findSoulPlaceholders, isStockSoul } from "../../lib/soul-placeholders.js";
import { loadAvatar, resolveAvatarPath } from "../../profile/avatar.js";
import { resolveChatSocketPath } from "../../socket/path.js";
import { CHECK_STATUS, type CheckGroup, type CheckResult, type DoctorContext } from "../types.js";

const SETGID_BIT = 0o2000;
const DEFAULT_DB_FILE = "sycamore.sqlite";
const SQLITE_CLIENT = "better-sqlite3";
const SOUL_FILE_NAME = "SOUL.md";
/** The bundled template, three levels up from src/doctor/checks/ or dist/doctor/checks/. */
const SOUL_TEMPLATE_PATH = resolve(
  dirname(fileURLToPath(import.meta.url)),
  "../../../templates",
  SOUL_FILE_NAME,
);

function databasePath(ctx: DoctorContext): string | null {
  const parsed = ctx.toml.parsed;
  if (!parsed || (parsed.database.client ?? SQLITE_CLIENT) !== SQLITE_CLIENT) return null;
  const configured = parsed.database.file?.trim();
  return configured
    ? configured.replace(/^~(?=\/)/, ctx.home)
    : `${ctx.dirs.data}/${DEFAULT_DB_FILE}`;
}

export function principalResults(dbPath: string): CheckResult[] {
  const db = new Database(dbPath, { readonly: true, fileMustExist: true });
  try {
    // The operator is the first principal, preferring a real one over the dev seed
    // (resolveOperatorPrincipal).
    const operator = db
      .prepare(
        "SELECT id, display_name FROM principals ORDER BY CASE WHEN id = ? THEN 1 ELSE 0 END, rowid LIMIT 1",
      )
      .get(DEV_PRINCIPAL.ID) as { id: string; display_name: string } | undefined;
    if (!operator) {
      return [
        {
          status: CHECK_STATUS.error,
          message: "there's no principal, so the daemon won't start",
          fix: 'sycamore principal create --name "Your Name"',
        },
      ];
    }
    const contact = db
      .prepare("SELECT slug FROM contacts WHERE principal_id = ? LIMIT 1")
      .get(operator.id) as { slug: string } | undefined;
    if (!contact) {
      return [
        {
          status: CHECK_STATUS.warn,
          message: `the operator principal (${operator.display_name}) has no contact, so the agent can't tell who it's talking to`,
          fix: `sycamore contact create, then sycamore contact link-principal <slug> ${operator.id}`,
        },
      ];
    }
    return [
      {
        status: CHECK_STATUS.ok,
        message: `operator ${operator.display_name}, contact ${contact.slug}`,
      },
    ];
  } finally {
    db.close();
  }
}

function groupsOfThisUser(): string[] {
  return execFileSync("id", ["-Gn"], { encoding: "utf-8" }).trim().split(/\s+/);
}

function groupIdOf(name: string): number | null {
  try {
    const entry = execFileSync("getent", ["group", name], { encoding: "utf-8" }).trim();
    return Number(entry.split(":")[2]);
    // eslint-disable-next-line house/no-swallowed-catch -- getent exits non-zero for a missing group; doctor reports the absence
  } catch {
    // getent exits non-zero when the group doesn't exist; that's an answer, not a failure.
    return null;
  }
}

export function socketResults(ctx: DoctorContext): CheckResult[] {
  const explicit = ctx.toml.parsed?.chat.socket_path;
  const socketPath = resolveChatSocketPath({
    explicit,
    nodeEnv: "production",
    projectRoot: process.cwd(),
    agentUser: userInfo().username,
  });
  const directory = dirname(socketPath);
  const results: CheckResult[] = [];
  const isSharedDirectory = directory === CHAT_SOCKET.DIR_PROD;

  if (!existsSync(directory)) {
    return [
      {
        status: CHECK_STATUS.error,
        message: `${directory} doesn't exist, so the daemon can't create its chat socket`,
        fix: isSharedDirectory
          ? `as root: install -d -m 3775 -o root -g ${CHAT_SOCKET.GROUP_NAME} ${CHAT_SOCKET.DIR_PROD}`
          : `mkdir -p ${directory}`,
      },
    ];
  }

  if (isSharedDirectory) {
    const stat = statSync(directory);
    const groupId = groupIdOf(CHAT_SOCKET.GROUP_NAME);
    const hasRightGroup = groupId !== null && stat.gid === groupId;
    const hasSetgid = (stat.mode & SETGID_BIT) !== 0;
    if (!hasRightGroup || !hasSetgid) {
      results.push({
        status: CHECK_STATUS.warn,
        message: `${directory} should be group ${CHAT_SOCKET.GROUP_NAME} with the setgid bit, or other users can't reach the socket`,
        fix: `as root: chown root:${CHAT_SOCKET.GROUP_NAME} ${directory} && chmod 3775 ${directory}`,
      });
    }
    const hasStickyBit = (stat.mode & CHAT_SOCKET.STICKY_BIT) !== 0;
    if (!hasStickyBit) {
      results.push({
        status: CHECK_STATUS.error,
        message: `${directory} is missing the sticky bit, so any agent could remove another's socket; the daemon won't start`,
        fix: `as root: chmod 3775 ${directory}`,
      });
    }
    if (!groupsOfThisUser().includes(CHAT_SOCKET.GROUP_NAME)) {
      results.push({
        status: CHECK_STATUS.warn,
        message: `this user isn't in the ${CHAT_SOCKET.GROUP_NAME} group`,
        fix: `as root: usermod -aG ${CHAT_SOCKET.GROUP_NAME} ${userInfo().username}`,
      });
    }
  }

  const isListening = existsSync(socketPath);
  results.push(
    isListening
      ? { status: CHECK_STATUS.ok, message: `the daemon's chat socket is at ${socketPath}` }
      : {
          status: CHECK_STATUS.info,
          message: `no chat socket at ${socketPath}: the daemon isn't running, or uses another path`,
        },
  );
  return results;
}

export function soulResults(
  soulPath: string,
  templatePath: string = SOUL_TEMPLATE_PATH,
): CheckResult[] {
  if (!existsSync(soulPath)) {
    return [
      {
        status: CHECK_STATUS.warn,
        message: `there's no ${soulPath}, so the agent has no identity beyond the model's own`,
        fix: "sycamore init, which adds missing template files and never overwrites one",
      },
    ];
  }

  const soulText = readFileSync(soulPath, "utf-8");
  const hasTemplate = existsSync(templatePath);
  if (hasTemplate && isStockSoul(soulText, readFileSync(templatePath, "utf-8"))) {
    return [
      {
        status: CHECK_STATUS.warn,
        message: `${SOUL_FILE_NAME} is still the stock template: the agent thinks it's called Sycamore and believes the example environment`,
        fix: `edit ${soulPath}: give the agent its name and fill in or delete the marked sections`,
      },
    ];
  }

  const placeholders = findSoulPlaceholders(soulText);
  if (placeholders.length === 0) {
    return [{ status: CHECK_STATUS.ok, message: `${SOUL_FILE_NAME} has no template placeholders` }];
  }

  return placeholders.map((placeholder) => {
    const where = placeholder.section ? `the "${placeholder.section}" section` : "the top";
    return {
      status: CHECK_STATUS.warn,
      message: `${SOUL_FILE_NAME} line ${placeholder.line}: ${where} still has the template's placeholder, and the agent reads its example as fact`,
      fix: `edit ${soulPath}: fill the section in or delete it, along with the placeholder note`,
    };
  });
}

/**
 * The daemon loads `[profile].avatar` at startup and refuses to start if
 * the file is missing or not an acceptable image. The "would the daemon
 * start?" check only imports the config module, which resolves the path
 * but never opens the file, so check it here with the daemon's own loader.
 */
export async function avatarResults(ctx: DoctorContext): Promise<CheckResult[]> {
  const parsed = ctx.toml.parsed;
  if (!parsed) {
    return [{ status: CHECK_STATUS.skipped, message: "avatar skipped: the config didn't load" }];
  }

  const avatarPath = resolveAvatarPath(parsed.profile.avatar, ctx.dirs.sycamore, ctx.home);
  if (avatarPath === undefined) {
    return [{ status: CHECK_STATUS.info, message: "no [profile].avatar set" }];
  }

  try {
    const avatar = await loadAvatar(avatarPath);
    return [
      {
        status: CHECK_STATUS.ok,
        message: `avatar ${avatarPath} (${avatar.mime}, ${avatar.width}×${avatar.height})`,
      },
    ];
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    return [
      {
        status: CHECK_STATUS.error,
        message: `${reason}, so the daemon won't start`,
        fix: `put a square PNG, JPEG or WebP image at ${avatarPath}, or remove avatar from [profile] in ${ctx.toml.path}`,
      },
    ];
  }
}

export const identityGroup: CheckGroup = {
  name: "Identity",
  run: async (ctx) => {
    const dbPath = databasePath(ctx);
    const principals =
      dbPath && existsSync(dbPath)
        ? principalResults(dbPath)
        : [
            {
              status: CHECK_STATUS.skipped,
              message: "principal skipped: no SQLite database to read",
            },
          ];
    const soulPath = `${ctx.dirs.sycamore}/${SOUL_FILE_NAME}`;
    const avatar = await avatarResults(ctx);
    return [...principals, ...socketResults(ctx), ...soulResults(soulPath), ...avatar];
  },
};
