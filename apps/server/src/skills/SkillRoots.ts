/**
 * The skills folders T3 Code may write into, per provider instance and per
 * project. Each harness lists the folders its own discovery scans, primary
 * first: new skills land in the primary folder, while edits and deletes are
 * allowed in any listed folder. Anything outside these folders stays
 * read-only, which is the path-safety boundary for skill authoring.
 *
 * @module skills/SkillRoots
 */
import * as NodeOS from "node:os";

import type { ProjectId, ProviderInstanceConfig, SkillLocation } from "@t3tools/contracts";
import {
  AntigravitySettings,
  ClaudeSettings,
  CodexSettings,
  CursorSettings,
  GrokSettings,
  OpenCodeSettings,
  ProviderInstanceId,
} from "@t3tools/contracts";
import { HostProcessPlatform } from "@t3tools/shared/hostProcess";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import {
  antigravityUserSkillDirectories,
  resolveAntigravityUserHome,
} from "../provider/Drivers/AntigravitySkills.ts";
import { resolveClaudeConfigDirPath } from "../provider/Drivers/ClaudeSkills.ts";
import { resolveCodexHomeLayout } from "../provider/Drivers/CodexHomeLayout.ts";
import { openCodeGlobalSkillDirectories } from "../provider/Drivers/OpenCodeSkills.ts";
import { ProjectionSnapshotQuery } from "../orchestration/Services/ProjectionSnapshotQuery.ts";
import { deriveProviderInstanceConfigMap } from "../provider/Layers/ProviderInstanceRegistryHydration.ts";
import { mergeProviderInstanceEnvironment } from "../provider/ProviderInstanceEnvironment.ts";
import { ServerSettingsService } from "../serverSettings.ts";

const decodeCodexSettings = Schema.decodeUnknownOption(CodexSettings);
const decodeClaudeSettings = Schema.decodeUnknownOption(ClaudeSettings);
const decodeCursorSettings = Schema.decodeUnknownOption(CursorSettings);
const decodeGrokSettings = Schema.decodeUnknownOption(GrokSettings);
const decodeAntigravitySettings = Schema.decodeUnknownOption(AntigravitySettings);
const decodeOpenCodeSettings = Schema.decodeUnknownOption(OpenCodeSettings);

const DRIVER_DISPLAY_NAMES: Readonly<Record<string, string>> = {
  codex: "Codex",
  claudeAgent: "Claude",
  cursor: "Cursor",
  grok: "Grok",
  antigravity: "Antigravity",
  opencode: "OpenCode",
};

/**
 * Project-level skills folders each harness reads from its workspace cwd,
 * primary first. Mirrors the project roots in the matching `*Skills.ts`
 * discovery module, or the CLI's own documented location where the CLI
 * reports skills itself (Codex `.agents/skills`, Grok `.grok/skills`,
 * OpenCode `.opencode/skills`).
 */
const PROJECT_SKILL_DIRECTORIES: Readonly<Record<string, ReadonlyArray<readonly [string, string]>>> =
  {
    claudeAgent: [[".claude", "skills"]],
    codex: [[".agents", "skills"]],
    cursor: [
      [".cursor", "skills"],
      [".agents", "skills"],
      [".codex", "skills"],
      [".claude", "skills"],
    ],
    grok: [[".grok", "skills"]],
    antigravity: [
      [".gemini", "skills"],
      [".agents", "skills"],
      [".agent", "skills"],
    ],
    opencode: [[".opencode", "skills"]],
  };

export interface SkillProjectRef {
  readonly id: ProjectId;
  readonly title: string;
  readonly workspaceRoot: string;
}

/** One writable location plus every folder edits may touch for it. */
export interface SkillRootEntry {
  /** Where `skills.create` writes; `location.directory` is the primary folder. */
  readonly location: SkillLocation;
  /** Every folder this harness scans for this scope, primary first, resolved. */
  readonly roots: ReadonlyArray<string>;
  /** The project's workspace root, for project entries. */
  readonly workspaceRoot?: string;
}

function userHomeFrom(environment: NodeJS.ProcessEnv): string {
  return environment.HOME?.trim() || environment.USERPROFILE?.trim() || NodeOS.homedir();
}

function isEnabled(instance: ProviderInstanceConfig, decodedEnabled: boolean): boolean {
  return instance.enabled ?? decodedEnabled;
}

/** Global skills folders for one configured instance, or `[]` when it is disabled or unsupported. */
export const resolveInstanceGlobalSkillRoots = Effect.fn(
  "SkillRoots.resolveInstanceGlobalSkillRoots",
)(function* (instance: ProviderInstanceConfig): Effect.fn.Return<ReadonlyArray<string>, never, Path.Path> {
  const path = yield* Path.Path;
  const config = instance.config ?? {};
  const environment = mergeProviderInstanceEnvironment(instance.environment);

  switch (instance.driver) {
    case "codex": {
      const decoded = decodeCodexSettings(config);
      if (decoded._tag === "None" || !isEnabled(instance, decoded.value.enabled)) return [];
      const layout = yield* resolveCodexHomeLayout({
        ...decoded.value,
        homePath: decoded.value.homePath || environment.CODEX_HOME?.trim() || "",
      });
      const home = yield* resolveClaudeConfigDirPath({ homePath: layout.sharedHomePath }, environment);
      return [path.join(home, "skills")];
    }
    case "claudeAgent": {
      const decoded = decodeClaudeSettings(config);
      if (decoded._tag === "None" || !isEnabled(instance, decoded.value.enabled)) return [];
      const configDir = yield* resolveClaudeConfigDirPath(decoded.value, environment);
      return [path.join(configDir, "skills")];
    }
    case "cursor": {
      const decoded = decodeCursorSettings(config);
      if (decoded._tag === "None" || !isEnabled(instance, decoded.value.enabled)) return [];
      const home = userHomeFrom(environment);
      return (PROJECT_SKILL_DIRECTORIES.cursor ?? []).map((segments) =>
        path.join(home, ...segments),
      );
    }
    case "grok": {
      const decoded = decodeGrokSettings(config);
      if (decoded._tag === "None" || !isEnabled(instance, decoded.value.enabled)) return [];
      return [path.join(userHomeFrom(environment), ".grok", "skills")];
    }
    case "antigravity": {
      const decoded = decodeAntigravitySettings(config);
      if (decoded._tag === "None" || !isEnabled(instance, decoded.value.enabled)) return [];
      const platform = yield* HostProcessPlatform;
      return antigravityUserSkillDirectories(
        path,
        path.join(resolveAntigravityUserHome(platform, environment), ".gemini"),
      );
    }
    case "opencode": {
      const decoded = decodeOpenCodeSettings(config);
      if (decoded._tag === "None" || !isEnabled(instance, decoded.value.enabled)) return [];
      return openCodeGlobalSkillDirectories(path, environment);
    }
    default:
      return [];
  }
});

/**
 * Every skills folder T3 Code can author into: one global entry per enabled
 * instance and one project entry per enabled harness per project. Project
 * folders do not depend on the instance, so each harness appears once per
 * project, attributed to its first enabled instance.
 */
export const listSkillRootEntries = Effect.fn("SkillRoots.listSkillRootEntries")(function* (
  projects: ReadonlyArray<SkillProjectRef>,
): Effect.fn.Return<ReadonlyArray<SkillRootEntry>, never, Path.Path | ServerSettingsService> {
  const path = yield* Path.Path;
  const settingsService = yield* ServerSettingsService;
  const settings = yield* settingsService.getSettings.pipe(Effect.orDie);
  const instances = Object.entries(deriveProviderInstanceConfigMap(settings));

  const entries: SkillRootEntry[] = [];
  const projectHarnesses = new Map<
    string,
    { readonly instanceId: string; readonly driver: ProviderInstanceConfig["driver"] }
  >();
  for (const [instanceId, instance] of instances) {
    const roots = (yield* resolveInstanceGlobalSkillRoots(instance)).map((root) =>
      path.resolve(root),
    );
    const primary = roots[0];
    if (primary === undefined) continue;
    const fallbackDisplayName = DRIVER_DISPLAY_NAMES[instance.driver] ?? instance.driver;
    entries.push({
      location: {
        providerInstanceId: ProviderInstanceId.make(instanceId),
        harness: instance.driver,
        harnessDisplayName: instance.displayName?.trim() || fallbackDisplayName,
        scope: "global",
        directory: primary,
      },
      roots,
    });
    if (!projectHarnesses.has(instance.driver)) {
      projectHarnesses.set(instance.driver, { instanceId, driver: instance.driver });
    }
  }

  for (const project of projects) {
    const workspaceRoot = path.resolve(project.workspaceRoot);
    for (const { instanceId, driver } of projectHarnesses.values()) {
      const roots = (PROJECT_SKILL_DIRECTORIES[driver] ?? []).map((segments) =>
        path.join(workspaceRoot, ...segments),
      );
      const primary = roots[0];
      if (primary === undefined) continue;
      entries.push({
        location: {
          providerInstanceId: ProviderInstanceId.make(instanceId),
          harness: driver,
          harnessDisplayName: DRIVER_DISPLAY_NAMES[driver] ?? driver,
          scope: "project",
          projectId: project.id,
          projectTitle: project.title,
          directory: primary,
        },
        roots,
        workspaceRoot,
      });
    }
  }

  return entries;
});

/** Active projects as skill-root inputs; an unreadable projection yields none. */
export const readSkillProjects = Effect.fn("SkillRoots.readSkillProjects")(function* () {
  const projections = yield* ProjectionSnapshotQuery;
  const snapshot = yield* projections.getShellSnapshot().pipe(Effect.option);
  if (Option.isNone(snapshot)) return [] as ReadonlyArray<SkillProjectRef>;
  return snapshot.value.projects.map(
    (project): SkillProjectRef => ({
      id: project.id,
      title: project.title,
      workspaceRoot: project.workspaceRoot,
    }),
  );
});
