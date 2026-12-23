/**
 * Package entry for `@crowclaw/cli` (v0.10.0).
 *
 * Re-exports everything from ./index.ts (the `crowclaw` bin) plus the
 * command modules. Keeping the command re-exports out of the bin means a
 * plain CLI run (e.g. `crowclaw --help`) no longer loads them, and with them
 * the @crowclaw/core barrel, at startup.
 */

export * from './index.js';

// ---------------------------------------------------------------------------
// v0.8.0 Hermes parity (#240) — `crowclaw skill install|publish`
// ---------------------------------------------------------------------------

export { skillInstall } from './commands/skill-install.js';
export type { SkillInstallOptions, SkillInstallResult } from './commands/skill-install.js';
export { skillPublish } from './commands/skill-publish.js';
export type { SkillPublishOptions, SkillPublishResult } from './commands/skill-publish.js';

// ---------------------------------------------------------------------------
// v0.9.0 Hermes parity — CLI surfaces for #297 #332 #333.
// ---------------------------------------------------------------------------

export { runOneshot } from './commands/oneshot.js';
export type { OneshotOptions, OneshotResult } from './commands/oneshot.js';

export {
  runUpdateCheck,
  runUpdateBackup,
  formatUpdateCheck,
  formatUpdateBackup,
  compareSemver,
} from './commands/update.js';
export type {
  UpdateCheckOptions,
  UpdateCheckResult,
  UpdateBackupOptions,
  UpdateBackupResult,
} from './commands/update.js';

export {
  skillsInstallFromUrl,
  reloadSkills,
  formatReloadSkillsResult,
  BUNDLED_SKILL_SLUGS,
} from './commands/skills.js';
export type {
  SkillsInstallOptions,
  SkillsInstallResult,
  ReloadSkillsResult,
} from './commands/skills.js';

export {
  runFixPerms,
  formatFixPermsResult,
  checkSecretPerms,
  SECRET_FILE_BASENAMES,
} from './commands/doctor.js';
export type {
  FixPermsOptions,
  FixPermsResult,
  CheckSecretPermsOptions,
  CheckSecretPermsResult,
} from './commands/doctor.js';

export { writeSecretAtomic } from './commands/secret-write.js';
export type { WriteSecretAtomicOptions } from './commands/secret-write.js';
