/**
 * Doctor's check groups, in report order.
 */

import { attachmentsGroup } from "./checks/attachments.js";
import { backupGroup } from "./checks/backup.js";
import { configGroup } from "./checks/config.js";
import { contextTocGroup } from "./checks/context-toc.js";
import { databaseGroup } from "./checks/database.js";
import { helpersGroup } from "./checks/helpers.js";
import { identityGroup } from "./checks/identity.js";
import { leftoversGroup } from "./checks/leftovers.js";
import { runtimeGroup } from "./checks/runtime.js";
import { serviceGroup } from "./checks/service.js";
import { settingsGroup } from "./checks/settings.js";
import { tempfilesGroup } from "./checks/tempfiles.js";
import { upkeepGroup } from "./checks/upkeep.js";
import type { CheckGroup } from "./types.js";

export const DOCTOR_CHECK_GROUPS: readonly CheckGroup[] = [
  configGroup,
  settingsGroup,
  runtimeGroup,
  serviceGroup,
  databaseGroup,
  identityGroup,
  upkeepGroup,
  backupGroup,
  contextTocGroup,
  helpersGroup,
  tempfilesGroup,
  attachmentsGroup,
  leftoversGroup,
];
