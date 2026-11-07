import * as Schema from "effect/Schema";

import { ProjectId, TrimmedNonEmptyString } from "./baseSchemas.ts";
import { ProviderDriverKind, ProviderInstanceId } from "./providerInstance.ts";

/** `global` skills live in a harness's home; `project` skills live inside a project's workspace. */
export const SkillScope = Schema.Literals(["global", "project"]);
export type SkillScope = typeof SkillScope.Type;

/**
 * Filesystem inventory intentionally omits per-skill enablement. Codex only
 * exposes that state through its live RPC, while Claude has no equivalent,
 * so persisting it here would make the cross-harness response misleading.
 *
 * `scope`, `projectId`, `projectTitle` and `editable` are optional so clients
 * keep decoding inventories from servers that predate skill authoring; an
 * absent `editable` means read-only.
 */
export const SkillInventoryInstallation = Schema.Struct({
  providerInstanceId: ProviderInstanceId,
  harness: ProviderDriverKind,
  harnessDisplayName: TrimmedNonEmptyString,
  name: TrimmedNonEmptyString,
  description: Schema.optional(TrimmedNonEmptyString),
  directoryPath: TrimmedNonEmptyString,
  skillFilePath: TrimmedNonEmptyString,
  content: Schema.String,
  scope: Schema.optional(SkillScope),
  projectId: Schema.optional(ProjectId),
  projectTitle: Schema.optional(TrimmedNonEmptyString),
  /** The server can rewrite or delete this skill through `skills.update` / `skills.delete`. */
  editable: Schema.optional(Schema.Boolean),
});
export type SkillInventoryInstallation = typeof SkillInventoryInstallation.Type;

/** A skills folder `skills.create` can write into: `<directory>/<name>/SKILL.md`. */
export const SkillLocation = Schema.Struct({
  providerInstanceId: ProviderInstanceId,
  harness: ProviderDriverKind,
  harnessDisplayName: TrimmedNonEmptyString,
  scope: SkillScope,
  projectId: Schema.optional(ProjectId),
  projectTitle: Schema.optional(TrimmedNonEmptyString),
  directory: TrimmedNonEmptyString,
});
export type SkillLocation = typeof SkillLocation.Type;

export const SkillInventory = Schema.Struct({
  scannedAt: TrimmedNonEmptyString,
  installations: Schema.Array(SkillInventoryInstallation),
  locations: Schema.optional(Schema.Array(SkillLocation)),
});
export type SkillInventory = typeof SkillInventory.Type;

export const SKILL_NAME_MAX_LENGTH = 64;
export const SKILL_DESCRIPTION_MAX_LENGTH = 1024;
export const SKILL_BODY_MAX_LENGTH = 200_000;
export const SKILL_NAME_PATTERN = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

/** Lowercase letters, digits and single hyphens; doubles as the skill's folder name. */
export const SkillName = Schema.String.check(
  Schema.isNonEmpty(),
  Schema.isMaxLength(SKILL_NAME_MAX_LENGTH),
  Schema.isPattern(SKILL_NAME_PATTERN),
);

const SkillDescription = TrimmedNonEmptyString.check(
  Schema.isMaxLength(SKILL_DESCRIPTION_MAX_LENGTH),
);
const SkillBody = Schema.String.check(Schema.isMaxLength(SKILL_BODY_MAX_LENGTH));

/**
 * Create a skill in one instance's global skills folder, or, with
 * `projectId`, in that harness's skills folder inside the project. The server
 * resolves the folder itself; clients never send a target path.
 */
export const SkillCreateInput = Schema.Struct({
  providerInstanceId: ProviderInstanceId,
  projectId: Schema.optional(ProjectId),
  name: SkillName,
  description: SkillDescription,
  body: SkillBody,
});
export type SkillCreateInput = typeof SkillCreateInput.Type;

/** Rewrite an inventory skill's description and body. Other frontmatter keys are kept. */
export const SkillUpdateInput = Schema.Struct({
  skillFilePath: TrimmedNonEmptyString,
  description: SkillDescription,
  body: SkillBody,
});
export type SkillUpdateInput = typeof SkillUpdateInput.Type;

/** Remove an inventory skill's folder. */
export const SkillDeleteInput = Schema.Struct({
  skillFilePath: TrimmedNonEmptyString,
});
export type SkillDeleteInput = typeof SkillDeleteInput.Type;

export const SkillWriteResult = Schema.Struct({
  skillFilePath: TrimmedNonEmptyString,
});
export type SkillWriteResult = typeof SkillWriteResult.Type;

export class SkillAuthoringError extends Schema.TaggedError<SkillAuthoringError>()(
  "SkillAuthoringError",
  {
    operation: Schema.Literals(["create", "update", "delete"]),
    detail: Schema.String,
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return this.detail;
  }
}
