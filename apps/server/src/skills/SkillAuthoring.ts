/**
 * Create, rewrite and delete `SKILL.md` skills inside the folders
 * `SkillRoots` allows. Every write is confined to `<root>/<name>/`, where the
 * root is a discovered skills folder and the skill folder is a real directory
 * directly inside it, never a symlink pointing elsewhere.
 *
 * @module skills/SkillAuthoring
 */
import {
  SKILL_NAME_PATTERN,
  SkillAuthoringError,
  type SkillCreateInput,
  type SkillDeleteInput,
  type SkillUpdateInput,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import { isMap, parseDocument, stringify } from "yaml";

import { writeFileStringAtomically } from "../atomicWrite.ts";
import { ProjectionSnapshotQuery } from "../orchestration/Services/ProjectionSnapshotQuery.ts";
import { ProviderRegistry } from "../provider/Services/ProviderRegistry.ts";
import { ServerSettingsService } from "../serverSettings.ts";
import { listSkillRootEntries, readSkillProjects, type SkillRootEntry } from "./SkillRoots.ts";

const SKILL_FILE_NAME = "SKILL.md";
const FRONTMATTER_PATTERN = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/;

type Operation = SkillAuthoringError["operation"];

/** What a write touched, so callers can refresh the composers that read it. */
export interface SkillWriteOutcome {
  readonly skillFilePath: string;
  /** Set when the skill lives inside a project; `undefined` for global skills. */
  readonly workspaceRoot: string | undefined;
}

function fail(operation: Operation, detail: string, cause?: unknown) {
  return new SkillAuthoringError({ operation, detail, ...(cause === undefined ? {} : { cause }) });
}

function composeSkillFile(frontmatter: string, body: string): string {
  const trimmedBody = body.replace(/\s+$/, "");
  const head = frontmatter.endsWith("\n") ? frontmatter : `${frontmatter}\n`;
  return `---\n${head}---\n${trimmedBody.length > 0 ? `\n${trimmedBody}\n` : ""}`;
}

/** A fresh `SKILL.md` with `name` and `description` frontmatter. */
export function renderNewSkillFile(input: {
  readonly name: string;
  readonly description: string;
  readonly body: string;
}): string {
  return composeSkillFile(
    stringify({ name: input.name, description: input.description.trim() }, { lineWidth: 0 }),
    input.body,
  );
}

/**
 * Rewrite description and body while keeping every other frontmatter key
 * (`disable-model-invocation`, `allowed-tools`, …) the harness may rely on.
 * `undefined` means the existing frontmatter is not a YAML map and would be
 * lost by an automatic rewrite.
 */
export function renderUpdatedSkillFile(input: {
  readonly existing: string;
  readonly directoryName: string;
  readonly description: string;
  readonly body: string;
}): string | undefined {
  const match = FRONTMATTER_PATTERN.exec(input.existing);
  if (!match) {
    return renderNewSkillFile({
      name: input.directoryName,
      description: input.description,
      body: input.body,
    });
  }
  const document = parseDocument(match[1] ?? "");
  if (document.errors.length > 0) return undefined;
  if (document.contents === null) {
    return renderNewSkillFile({
      name: input.directoryName,
      description: input.description,
      body: input.body,
    });
  }
  if (!isMap(document.contents)) return undefined;
  if (!document.has("name")) document.set("name", input.directoryName);
  document.set("description", input.description.trim());
  return composeSkillFile(document.toString({ lineWidth: 0 }), input.body);
}

/**
 * Resolve an inventory `SKILL.md` path to the allowed folder that owns it.
 * Refuses anything that is not `<allowed root>/<folder>/SKILL.md` on disk,
 * including a skill folder or `SKILL.md` that is a symlink.
 */
const resolveOwnedSkill = Effect.fn("SkillAuthoring.resolveOwnedSkill")(function* (
  operation: Operation,
  entries: ReadonlyArray<SkillRootEntry>,
  skillFilePath: string,
): Effect.fn.Return<
  { readonly directory: string; readonly filePath: string; readonly entry: SkillRootEntry },
  SkillAuthoringError,
  FileSystem.FileSystem | Path.Path
> {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const filePath = path.resolve(skillFilePath);
  if (path.basename(filePath) !== SKILL_FILE_NAME) {
    return yield* fail(operation, "Only SKILL.md files can be changed.");
  }
  const directory = path.dirname(filePath);
  const root = path.dirname(directory);
  const folderName = path.basename(directory);
  const entry = entries.find((candidate) => candidate.roots.includes(root));
  if (!entry || folderName.length === 0 || folderName === "." || folderName === "..") {
    return yield* fail(
      operation,
      "This skill is not inside a skills folder T3 Code manages, so it stays read-only.",
    );
  }

  const realRoot = yield* fileSystem
    .realPath(root)
    .pipe(Effect.mapError((cause) => fail(operation, "The skills folder no longer exists.", cause)));
  const realDirectory = yield* fileSystem
    .realPath(directory)
    .pipe(Effect.mapError((cause) => fail(operation, "This skill no longer exists.", cause)));
  if (realDirectory !== path.join(realRoot, folderName)) {
    return yield* fail(
      operation,
      "This skill folder is a link to somewhere else. Change it where it really lives.",
    );
  }
  if (operation !== "delete") {
    const realFile = yield* fileSystem
      .realPath(filePath)
      .pipe(Effect.mapError((cause) => fail(operation, "This skill has no SKILL.md.", cause)));
    if (realFile !== path.join(realDirectory, SKILL_FILE_NAME)) {
      return yield* fail(
        operation,
        "This SKILL.md is a link to somewhere else. Change it where it really lives.",
      );
    }
  }
  return { directory, filePath, entry };
});

export const createSkill = Effect.fn("SkillAuthoring.createSkill")(function* (
  entries: ReadonlyArray<SkillRootEntry>,
  input: SkillCreateInput,
): Effect.fn.Return<SkillWriteOutcome, SkillAuthoringError, FileSystem.FileSystem | Path.Path> {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  // The contract validates the name too; checking here keeps the path rule
  // next to the code that joins it into a path.
  if (!SKILL_NAME_PATTERN.test(input.name)) {
    return yield* fail("create", "Use lowercase letters, digits and single hyphens for the name.");
  }
  const entry = entries.find(
    (candidate) =>
      candidate.location.providerInstanceId === input.providerInstanceId &&
      (input.projectId === undefined
        ? candidate.location.scope === "global"
        : candidate.location.scope === "project" &&
          candidate.location.projectId === input.projectId),
  );
  if (!entry) {
    return yield* fail(
      "create",
      input.projectId === undefined
        ? "That harness is not enabled on this computer."
        : "That project or harness is not available on this computer.",
    );
  }

  const root = entry.location.directory;
  yield* fileSystem
    .makeDirectory(root, { recursive: true })
    .pipe(Effect.mapError((cause) => fail("create", `Could not create ${root}.`, cause)));
  const realRoot = yield* fileSystem
    .realPath(root)
    .pipe(Effect.mapError((cause) => fail("create", `Could not open ${root}.`, cause)));

  const directory = path.join(root, input.name);
  const taken = yield* fileSystem.exists(directory).pipe(Effect.orElseSucceed(() => true));
  if (taken) {
    return yield* fail("create", `A skill named "${input.name}" already exists in ${root}.`);
  }
  // Non-recursive, so a folder that appeared since the check (or a dangling
  // link) fails here instead of being written through.
  yield* fileSystem
    .makeDirectory(directory)
    .pipe(
      Effect.mapError((cause) =>
        fail("create", `A skill named "${input.name}" already exists in ${root}.`, cause),
      ),
    );
  const realDirectory = yield* fileSystem
    .realPath(directory)
    .pipe(Effect.mapError((cause) => fail("create", `Could not open ${directory}.`, cause)));
  if (realDirectory !== path.join(realRoot, input.name)) {
    return yield* fail("create", "The new skill folder resolved outside its skills folder.");
  }

  const filePath = path.join(directory, SKILL_FILE_NAME);
  yield* writeFileStringAtomically({
    filePath,
    contents: renderNewSkillFile(input),
  }).pipe(Effect.mapError((cause) => fail("create", `Could not write ${filePath}.`, cause)));
  return { skillFilePath: filePath, workspaceRoot: entry.workspaceRoot };
});

export const updateSkill = Effect.fn("SkillAuthoring.updateSkill")(function* (
  entries: ReadonlyArray<SkillRootEntry>,
  input: SkillUpdateInput,
): Effect.fn.Return<SkillWriteOutcome, SkillAuthoringError, FileSystem.FileSystem | Path.Path> {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const owned = yield* resolveOwnedSkill("update", entries, input.skillFilePath);
  const existing = yield* fileSystem
    .readFileString(owned.filePath)
    .pipe(Effect.mapError((cause) => fail("update", "Could not read this SKILL.md.", cause)));
  const contents = renderUpdatedSkillFile({
    existing,
    directoryName: path.basename(owned.directory),
    description: input.description,
    body: input.body,
  });
  if (contents === undefined) {
    return yield* fail(
      "update",
      "This SKILL.md has frontmatter T3 Code cannot read. Fix it in an editor first.",
    );
  }
  yield* writeFileStringAtomically({ filePath: owned.filePath, contents }).pipe(
    Effect.mapError((cause) => fail("update", `Could not write ${owned.filePath}.`, cause)),
  );
  return { skillFilePath: owned.filePath, workspaceRoot: owned.entry.workspaceRoot };
});

export const deleteSkill = Effect.fn("SkillAuthoring.deleteSkill")(function* (
  entries: ReadonlyArray<SkillRootEntry>,
  input: SkillDeleteInput,
): Effect.fn.Return<SkillWriteOutcome, SkillAuthoringError, FileSystem.FileSystem | Path.Path> {
  const fileSystem = yield* FileSystem.FileSystem;
  const owned = yield* resolveOwnedSkill("delete", entries, input.skillFilePath);
  yield* fileSystem
    .remove(owned.directory, { recursive: true })
    .pipe(Effect.mapError((cause) => fail("delete", `Could not remove ${owned.directory}.`, cause)));
  return { skillFilePath: owned.filePath, workspaceRoot: owned.entry.workspaceRoot };
});

/**
 * Bind skill authoring to the running server: resolve allowed folders fresh
 * for every write, then re-scan the composer skill lists that could have
 * changed so a new project skill shows up in the slash menu.
 */
export const makeSkillAuthoring = Effect.gen(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const settings = yield* ServerSettingsService;
  const projections = yield* ProjectionSnapshotQuery;
  const providerRegistry = yield* ProviderRegistry;

  const provide = <A, E>(
    effect: Effect.Effect<
      A,
      E,
      FileSystem.FileSystem | Path.Path | ServerSettingsService | ProjectionSnapshotQuery
    >,
  ) =>
    effect.pipe(
      Effect.provideService(FileSystem.FileSystem, fileSystem),
      Effect.provideService(Path.Path, path),
      Effect.provideService(ServerSettingsService, settings),
      Effect.provideService(ProjectionSnapshotQuery, projections),
    );

  /** Workspace snapshots cache skills per cwd; force the affected ones to re-scan. */
  const refreshComposers = (outcome: SkillWriteOutcome) =>
    Effect.gen(function* () {
      const providers = yield* providerRegistry.getProviders;
      const targets = providers.flatMap((provider) =>
        (provider.workspaceSnapshots ?? [])
          .filter(
            (snapshot) =>
              outcome.workspaceRoot === undefined ||
              snapshot.cwd === outcome.workspaceRoot ||
              snapshot.cwd.startsWith(`${outcome.workspaceRoot}${path.sep}`),
          )
          .map((snapshot) => ({ instanceId: provider.instanceId, cwd: snapshot.cwd })),
      );
      yield* Effect.forEach(
        targets,
        (target) => providerRegistry.refreshWorkspaceSnapshot({ ...target, force: true }),
        { concurrency: 4, discard: true },
      );
    }).pipe(Effect.ignoreCause({ log: true }), Effect.forkDetach, Effect.asVoid);

  const run = <I>(
    write: (
      entries: ReadonlyArray<SkillRootEntry>,
      input: I,
    ) => Effect.Effect<SkillWriteOutcome, SkillAuthoringError, FileSystem.FileSystem | Path.Path>,
  ) =>
    Effect.fn("SkillAuthoring.run")(function* (input: I) {
      const outcome = yield* provide(
        Effect.gen(function* () {
          const entries = yield* listSkillRootEntries(yield* readSkillProjects());
          return yield* write(entries, input);
        }),
      );
      yield* refreshComposers(outcome);
      return { skillFilePath: outcome.skillFilePath };
    });

  return {
    create: run(createSkill),
    update: run(updateSkill),
    delete: run(deleteSkill),
  };
});
