/* agent-watermark: model=grok-4.7; effort=default; duration=15m; seat=cursor; date=2026-09-30 */
import type {
  ProviderInstanceConfig,
  ServerProviderSkill,
  SkillInventory,
  SkillInventoryInstallation,
} from "@t3tools/contracts";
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
import * as Arr from "effect/Array";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as ChildProcessSpawner from "effect/unstable/process/ChildProcessSpawner";
import { parse as parseYamlDocument } from "yaml";

import { discoverClaudeSkills } from "../provider/Drivers/ClaudeSkills.ts";
import { resolveCodexHomeLayout } from "../provider/Drivers/CodexHomeLayout.ts";
import { discoverCursorSkills } from "../provider/Drivers/CursorSkills.ts";
import { discoverGrokSkills } from "../provider/Drivers/GrokSkills.ts";
import { discoverOpenCodeSkills } from "../provider/Drivers/OpenCodeSkills.ts";
import {
  discoverAntigravitySkills,
  resolveAntigravityUserHome,
} from "../provider/Drivers/AntigravitySkills.ts";
import { deriveProviderInstanceConfigMap } from "../provider/Layers/ProviderInstanceRegistryHydration.ts";
import { mergeProviderInstanceEnvironment } from "../provider/ProviderInstanceEnvironment.ts";
import { ServerSettingsService } from "../serverSettings.ts";
import { listSkillRootEntries, type SkillProjectRef, type SkillRootEntry } from "./SkillRoots.ts";

const decodeCodexSettings = Schema.decodeUnknownOption(CodexSettings);
const decodeClaudeSettings = Schema.decodeUnknownOption(ClaudeSettings);
const decodeCursorSettings = Schema.decodeUnknownOption(CursorSettings);
const decodeGrokSettings = Schema.decodeUnknownOption(GrokSettings);
const decodeAntigravitySettings = Schema.decodeUnknownOption(AntigravitySettings);
const decodeOpenCodeSettings = Schema.decodeUnknownOption(OpenCodeSettings);

function harnessDisplayName(instance: ProviderInstanceConfig, fallback: string): string {
  return instance.displayName?.trim() || fallback;
}

export const readSkillInstallations = Effect.fn("SkillInventory.readSkillInstallations")(
  function* (input: {
    readonly instanceId: string;
    readonly instance: ProviderInstanceConfig;
    readonly fallbackDisplayName: string;
    readonly skills: ReadonlyArray<ServerProviderSkill>;
  }): Effect.fn.Return<
    ReadonlyArray<SkillInventoryInstallation>,
    never,
    FileSystem.FileSystem | Path.Path
  > {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const installations = yield* Effect.forEach(input.skills, (skill) =>
      fileSystem.readFileString(skill.path).pipe(
        Effect.map((content) => ({
          providerInstanceId: ProviderInstanceId.make(input.instanceId),
          harness: input.instance.driver,
          harnessDisplayName: harnessDisplayName(input.instance, input.fallbackDisplayName),
          name: skill.name,
          ...(skill.description ? { description: skill.description } : {}),
          directoryPath: path.dirname(skill.path),
          skillFilePath: skill.path,
          content,
        })),
        Effect.option,
      ),
    );
    return Arr.getSomes(installations);
  },
);

const discoverInstanceSkills = Effect.fn("SkillInventory.discoverInstanceSkills")(function* (
  instanceId: string,
  instance: ProviderInstanceConfig,
): Effect.fn.Return<
  ReadonlyArray<SkillInventoryInstallation>,
  never,
  ChildProcessSpawner.ChildProcessSpawner | FileSystem.FileSystem | Path.Path
> {
  const config = instance.config ?? {};
  const processEnv = mergeProviderInstanceEnvironment(instance.environment);

  if (instance.driver === "codex") {
    const decoded = decodeCodexSettings(config);
    if (decoded._tag === "None") return [];
    if (!(instance.enabled ?? decoded.value.enabled)) return [];
    const configuredHomePath = decoded.value.homePath || processEnv.CODEX_HOME?.trim() || "";
    const layout = yield* resolveCodexHomeLayout({
      ...decoded.value,
      homePath: configuredHomePath,
    });
    const skills = yield* discoverClaudeSkills(
      { homePath: layout.sharedHomePath },
      undefined,
      processEnv,
    );
    return yield* readSkillInstallations({
      instanceId,
      instance,
      fallbackDisplayName: "Codex",
      skills,
    });
  }

  if (instance.driver === "claudeAgent") {
    const decoded = decodeClaudeSettings(config);
    if (decoded._tag === "None") return [];
    if (!(instance.enabled ?? decoded.value.enabled)) return [];
    const skills = yield* discoverClaudeSkills(decoded.value, undefined, processEnv);
    return yield* readSkillInstallations({
      instanceId,
      instance,
      fallbackDisplayName: "Claude",
      skills,
    });
  }

  if (instance.driver === "cursor") {
    const decoded = decodeCursorSettings(config);
    if (decoded._tag === "None" || !(instance.enabled ?? decoded.value.enabled)) return [];
    const skills = yield* discoverCursorSkills(undefined, processEnv);
    return yield* readSkillInstallations({
      instanceId,
      instance,
      fallbackDisplayName: "Cursor",
      skills,
    });
  }

  if (instance.driver === "grok") {
    const decoded = decodeGrokSettings(config);
    if (decoded._tag === "None" || !(instance.enabled ?? decoded.value.enabled)) return [];
    const skills = yield* discoverGrokSkills(decoded.value, processEnv).pipe(
      Effect.orElseSucceed(() => []),
    );
    return yield* readSkillInstallations({
      instanceId,
      instance,
      fallbackDisplayName: "Grok",
      // A process without an explicit cwd still inherits the server cwd.
      // Keep this machine-level inventory free of incidental project skills.
      skills: skills.filter((skill) => skill.scope !== "project"),
    });
  }

  if (instance.driver === "antigravity") {
    const decoded = decodeAntigravitySettings(config);
    if (decoded._tag === "None" || !(instance.enabled ?? decoded.value.enabled)) return [];
    const platform = yield* HostProcessPlatform;
    const skills = yield* discoverAntigravitySkills({
      userHome: resolveAntigravityUserHome(platform, processEnv),
    }).pipe(Effect.orElseSucceed(() => []));
    return yield* readSkillInstallations({
      instanceId,
      instance,
      fallbackDisplayName: "Antigravity",
      skills,
    });
  }

  if (instance.driver === "opencode") {
    const decoded = decodeOpenCodeSettings(config);
    if (decoded._tag === "None" || !(instance.enabled ?? decoded.value.enabled)) return [];
    const skills = yield* discoverOpenCodeSkills(processEnv);
    return yield* readSkillInstallations({
      instanceId,
      instance,
      fallbackDisplayName: "OpenCode",
      skills,
    });
  }

  return [];
});

const FRONTMATTER_PATTERN = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/;

function frontmatterDescription(contents: string): string | undefined {
  const match = FRONTMATTER_PATTERN.exec(contents);
  if (match?.[1] === undefined) return undefined;
  let parsed: unknown;
  try {
    parsed = parseYamlDocument(match[1]);
  } catch {
    return undefined;
  }
  if (typeof parsed !== "object" || parsed === null || !("description" in parsed)) return undefined;
  const description = parsed.description;
  return typeof description === "string" && description.trim().length > 0
    ? description.trim()
    : undefined;
}

/**
 * Skills in one project's primary skills folder for one harness. Only the
 * primary folder is listed so a shared folder such as `.claude/skills` is not
 * repeated under every harness that also reads it.
 */
const discoverProjectSkills = Effect.fn("SkillInventory.discoverProjectSkills")(function* (
  entry: SkillRootEntry,
): Effect.fn.Return<
  ReadonlyArray<SkillInventoryInstallation>,
  never,
  FileSystem.FileSystem | Path.Path
> {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const root = entry.location.directory;
  const folders = yield* fileSystem
    .readDirectory(root)
    .pipe(Effect.orElseSucceed((): ReadonlyArray<string> => []));
  const installations = yield* Effect.forEach([...folders].sort(), (folder) => {
    const skillFilePath = path.join(root, folder, "SKILL.md");
    return fileSystem.readFileString(skillFilePath).pipe(
      Effect.map((content): SkillInventoryInstallation | undefined => {
        const name = folder.trim();
        if (name.length === 0) return undefined;
        const description = frontmatterDescription(content);
        return {
          providerInstanceId: entry.location.providerInstanceId,
          harness: entry.location.harness,
          harnessDisplayName: entry.location.harnessDisplayName,
          name,
          ...(description ? { description } : {}),
          directoryPath: path.join(root, folder),
          skillFilePath,
          content,
          scope: "project",
          ...(entry.location.projectId ? { projectId: entry.location.projectId } : {}),
          ...(entry.location.projectTitle ? { projectTitle: entry.location.projectTitle } : {}),
          editable: true,
        };
      }),
      Effect.orElseSucceed(() => undefined),
    );
  });
  return installations.filter((skill) => skill !== undefined);
});

/**
 * Every enabled harness's global skills, plus each listed project's skills
 * and the folders new skills can be written to.
 */
export const discoverGlobalSkillInventory = Effect.fn(
  "SkillInventory.discoverGlobalSkillInventory",
)(function* (
  projects: ReadonlyArray<SkillProjectRef> = [],
): Effect.fn.Return<
  SkillInventory,
  never,
  | ChildProcessSpawner.ChildProcessSpawner
  | FileSystem.FileSystem
  | Path.Path
  | ServerSettingsService
> {
  const path = yield* Path.Path;
  const settingsService = yield* ServerSettingsService;
  const settings = yield* settingsService.getSettings.pipe(Effect.orDie);
  const providerInstances = deriveProviderInstanceConfigMap(settings);
  const [installations, entries] = yield* Effect.all(
    [
      Effect.forEach(
        Object.entries(providerInstances),
        ([instanceId, instance]) => discoverInstanceSkills(instanceId, instance),
        { concurrency: "unbounded" },
      ),
      listSkillRootEntries(projects),
    ],
    { concurrency: "unbounded" },
  );

  const globalRootsByInstance = new Map<string, ReadonlySet<string>>();
  for (const entry of entries) {
    if (entry.location.scope === "global") {
      globalRootsByInstance.set(entry.location.providerInstanceId, new Set(entry.roots));
    }
  }
  const globalInstallations = installations
    .flat()
    .map(
      (skill): SkillInventoryInstallation => ({
        ...skill,
        scope: "global",
        editable:
          globalRootsByInstance
            .get(skill.providerInstanceId)
            ?.has(path.dirname(path.resolve(skill.directoryPath))) ?? false,
      }),
    )
    .sort(
      (left, right) =>
        left.harnessDisplayName.localeCompare(right.harnessDisplayName) ||
        left.name.localeCompare(right.name),
    );
  const projectInstallations = (yield* Effect.forEach(
    entries.filter((entry) => entry.location.scope === "project"),
    discoverProjectSkills,
    { concurrency: 8 },
  )).flat();

  return {
    scannedAt: DateTime.formatIso(yield* DateTime.now),
    installations: [...globalInstallations, ...projectInstallations],
    locations: entries.map((entry) => entry.location),
  };
});
