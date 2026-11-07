import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import {
  ClaudeSettings,
  CodexSettings,
  ProjectId,
  ProviderInstanceId,
  type SkillAuthoringError,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import * as ServerSettings from "../serverSettings.ts";
import {
  createSkill,
  deleteSkill,
  renderNewSkillFile,
  renderUpdatedSkillFile,
  updateSkill,
} from "./SkillAuthoring.ts";
import { discoverGlobalSkillInventory } from "./SkillInventory.ts";
import { listSkillRootEntries } from "./SkillRoots.ts";

const decodeCodexSettings = Schema.decodeSync(CodexSettings);
const decodeClaudeSettings = Schema.decodeSync(ClaudeSettings);

const CLAUDE = ProviderInstanceId.make("claudeAgent");
const PROJECT = ProjectId.make("project-1");

/**
 * A sandbox with Claude and Codex homes and one project, all inside a temp
 * directory. Every write in these tests stays below `tempDirectory`.
 */
const makeSandbox = Effect.gen(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const tempDirectory = yield* fileSystem.makeTempDirectoryScoped({
    prefix: "t3-skill-authoring-",
  });
  const claudeHome = path.join(tempDirectory, "claude");
  const codexHome = path.join(tempDirectory, "codex");
  const workspaceRoot = path.join(tempDirectory, "project");
  yield* fileSystem.makeDirectory(workspaceRoot, { recursive: true });
  const settings = ServerSettings.layerTest({
    providers: {
      codex: decodeCodexSettings({ homePath: codexHome }),
      claudeAgent: decodeClaudeSettings({ homePath: claudeHome }),
    },
  });
  const projects = [{ id: PROJECT, title: "Demo", workspaceRoot }];
  const entries = yield* listSkillRootEntries(projects).pipe(Effect.provide(settings));
  return { tempDirectory, claudeHome, codexHome, workspaceRoot, settings, projects, entries };
});

const writeFile = Effect.fn("SkillAuthoringTest.writeFile")(function* (
  filePath: string,
  contents: string,
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  yield* fileSystem.makeDirectory(path.dirname(filePath), { recursive: true });
  yield* fileSystem.writeFileString(filePath, contents);
});

const failureDetail = <A, R>(effect: Effect.Effect<A, SkillAuthoringError, R>) =>
  effect.pipe(
    Effect.flip,
    Effect.map((error) => error.detail),
  );

it.layer(NodeServices.layer)("SkillAuthoring", (it) => {
  it.effect("creates a global skill with frontmatter and lists it as editable", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const sandbox = yield* makeSandbox;

      const outcome = yield* createSkill(sandbox.entries, {
        providerInstanceId: CLAUDE,
        name: "ship-it",
        description: "Ship: with care",
        body: "# Ship\n\nRun the checks.",
      });

      const skillFilePath = path.join(sandbox.claudeHome, "skills", "ship-it", "SKILL.md");
      assert.equal(outcome.skillFilePath, skillFilePath);
      assert.equal(outcome.workspaceRoot, undefined);
      assert.equal(
        yield* fileSystem.readFileString(skillFilePath),
        "---\nname: ship-it\ndescription: \"Ship: with care\"\n---\n\n# Ship\n\nRun the checks.\n",
      );

      const inventory = yield* discoverGlobalSkillInventory(sandbox.projects).pipe(
        Effect.provide(sandbox.settings),
      );
      const skill = inventory.installations.find((candidate) => candidate.name === "ship-it");
      assert.equal(skill?.scope, "global");
      assert.equal(skill?.editable, true);
      assert.equal(skill?.description, "Ship: with care");
    }),
  );

  it.effect("creates a project skill where the composer reads it", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const sandbox = yield* makeSandbox;

      const outcome = yield* createSkill(sandbox.entries, {
        providerInstanceId: CLAUDE,
        projectId: PROJECT,
        name: "review",
        description: "Review the diff.",
        body: "",
      });

      const skillFilePath = path.join(
        sandbox.workspaceRoot,
        ".claude",
        "skills",
        "review",
        "SKILL.md",
      );
      assert.equal(outcome.skillFilePath, skillFilePath);
      assert.equal(outcome.workspaceRoot, sandbox.workspaceRoot);
      assert.isTrue(yield* fileSystem.exists(skillFilePath));

      const inventory = yield* discoverGlobalSkillInventory(sandbox.projects).pipe(
        Effect.provide(sandbox.settings),
      );
      const projectSkills = inventory.installations.filter((skill) => skill.scope === "project");
      assert.deepEqual(
        projectSkills.map((skill) => ({
          name: skill.name,
          harness: String(skill.harness),
          projectId: skill.projectId,
          projectTitle: skill.projectTitle,
          editable: skill.editable,
          description: skill.description,
        })),
        [
          {
            name: "review",
            harness: "claudeAgent",
            projectId: PROJECT,
            projectTitle: "Demo",
            editable: true,
            description: "Review the diff.",
          },
        ],
      );
      assert.isTrue(
        (inventory.locations ?? []).some(
          (location) =>
            location.scope === "project" &&
            location.harness === "codex" &&
            location.directory === path.join(sandbox.workspaceRoot, ".agents", "skills"),
        ),
      );
    }),
  );

  it.effect("refuses to overwrite an existing skill or to accept an unsafe name", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const sandbox = yield* makeSandbox;
      const existing = path.join(sandbox.claudeHome, "skills", "deploy", "SKILL.md");
      yield* writeFile(existing, "---\nname: deploy\ndescription: Original.\n---\n");

      const duplicate = yield* failureDetail(
        createSkill(sandbox.entries, {
          providerInstanceId: CLAUDE,
          name: "deploy",
          description: "Replacement.",
          body: "",
        }),
      );
      assert.include(duplicate, "already exists");
      assert.equal(
        yield* fileSystem.readFileString(existing),
        "---\nname: deploy\ndescription: Original.\n---\n",
      );

      for (const name of ["../escape", "Deploy", "two--hyphens", "-lead", "a/b"]) {
        const detail = yield* failureDetail(
          createSkill(sandbox.entries, {
            providerInstanceId: CLAUDE,
            name,
            description: "Nope.",
            body: "",
          }),
        );
        assert.include(detail, "lowercase letters");
      }
      assert.isFalse(yield* fileSystem.exists(path.join(sandbox.claudeHome, "escape")));

      const unknown = yield* failureDetail(
        createSkill(sandbox.entries, {
          providerInstanceId: ProviderInstanceId.make("missing"),
          name: "ok",
          description: "Nope.",
          body: "",
        }),
      );
      assert.include(unknown, "not enabled");
    }),
  );

  it.effect("updates description and body but keeps other frontmatter", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const sandbox = yield* makeSandbox;
      const skillFilePath = path.join(sandbox.codexHome, "skills", "audit", "SKILL.md");
      yield* writeFile(
        skillFilePath,
        "---\nname: audit\ndescription: Old.\ndisable-model-invocation: true\n---\n\nOld body.\n",
      );

      yield* updateSkill(sandbox.entries, {
        skillFilePath,
        description: "New description.",
        body: "New body.",
      });

      assert.equal(
        yield* fileSystem.readFileString(skillFilePath),
        "---\nname: audit\ndescription: New description.\ndisable-model-invocation: true\n---\n\nNew body.\n",
      );
    }),
  );

  it.effect("refuses paths outside managed skills folders", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const sandbox = yield* makeSandbox;
      const outside = path.join(sandbox.tempDirectory, "elsewhere", "notes", "SKILL.md");
      yield* writeFile(outside, "---\nname: notes\ndescription: Outside.\n---\n");
      const notSkillFile = path.join(sandbox.claudeHome, "skills", "deploy", "README.md");
      yield* writeFile(notSkillFile, "readme");
      const nested = path.join(sandbox.claudeHome, "skills", "group", "inner", "SKILL.md");
      yield* writeFile(nested, "---\nname: inner\ndescription: Nested.\n---\n");
      const traversal = `${path.join(sandbox.claudeHome, "skills", "..", "..", "elsewhere", "notes")}/SKILL.md`;

      for (const skillFilePath of [outside, notSkillFile, nested, traversal]) {
        yield* failureDetail(
          updateSkill(sandbox.entries, { skillFilePath, description: "Hijack.", body: "" }),
        );
        yield* failureDetail(deleteSkill(sandbox.entries, { skillFilePath }));
      }
      assert.equal(
        yield* fileSystem.readFileString(outside),
        "---\nname: notes\ndescription: Outside.\n---\n",
      );
      assert.isTrue(yield* fileSystem.exists(notSkillFile));
      assert.isTrue(yield* fileSystem.exists(nested));
    }),
  );

  it.effect("refuses skill folders that link outside their skills folder", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const sandbox = yield* makeSandbox;
      const target = path.join(sandbox.tempDirectory, "elsewhere", "linked");
      yield* writeFile(
        path.join(target, "SKILL.md"),
        "---\nname: linked\ndescription: Real.\n---\n",
      );
      const root = path.join(sandbox.claudeHome, "skills");
      yield* fileSystem.makeDirectory(root, { recursive: true });
      yield* fileSystem.symlink(target, path.join(root, "linked"));
      const skillFilePath = path.join(root, "linked", "SKILL.md");

      const updateDetail = yield* failureDetail(
        updateSkill(sandbox.entries, { skillFilePath, description: "Hijack.", body: "" }),
      );
      assert.include(updateDetail, "link");
      const deleteDetail = yield* failureDetail(deleteSkill(sandbox.entries, { skillFilePath }));
      assert.include(deleteDetail, "link");
      assert.equal(
        yield* fileSystem.readFileString(path.join(target, "SKILL.md")),
        "---\nname: linked\ndescription: Real.\n---\n",
      );

      const fileTarget = path.join(sandbox.tempDirectory, "elsewhere", "file.md");
      yield* writeFile(fileTarget, "outside");
      yield* fileSystem.makeDirectory(path.join(root, "file-link"));
      yield* fileSystem.symlink(fileTarget, path.join(root, "file-link", "SKILL.md"));
      const fileDetail = yield* failureDetail(
        updateSkill(sandbox.entries, {
          skillFilePath: path.join(root, "file-link", "SKILL.md"),
          description: "Hijack.",
          body: "",
        }),
      );
      assert.include(fileDetail, "link");
      assert.equal(yield* fileSystem.readFileString(fileTarget), "outside");
    }),
  );

  it.effect("deletes only the chosen skill folder", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const sandbox = yield* makeSandbox;
      const root = path.join(sandbox.workspaceRoot, ".claude", "skills");
      yield* writeFile(path.join(root, "gone", "SKILL.md"), "---\nname: gone\n---\n");
      yield* writeFile(path.join(root, "gone", "scripts", "run.sh"), "echo hi");
      yield* writeFile(path.join(root, "kept", "SKILL.md"), "---\nname: kept\n---\n");

      const outcome = yield* deleteSkill(sandbox.entries, {
        skillFilePath: path.join(root, "gone", "SKILL.md"),
      });

      assert.equal(outcome.workspaceRoot, sandbox.workspaceRoot);
      assert.isFalse(yield* fileSystem.exists(path.join(root, "gone")));
      assert.isTrue(yield* fileSystem.exists(path.join(root, "kept", "SKILL.md")));
      assert.isTrue(yield* fileSystem.exists(root));
    }),
  );
});

it("renders frontmatter for new and edited skills", () => {
  assert.equal(
    renderNewSkillFile({ name: "plain", description: "  Trimmed.  ", body: "" }),
    "---\nname: plain\ndescription: Trimmed.\n---\n",
  );
  assert.equal(
    renderUpdatedSkillFile({
      existing: "No frontmatter here.",
      directoryName: "bare",
      description: "Added.",
      body: "Body.",
    }),
    "---\nname: bare\ndescription: Added.\n---\n\nBody.\n",
  );
  assert.equal(
    renderUpdatedSkillFile({
      existing: "---\nname: [unclosed\n---\n",
      directoryName: "broken",
      description: "Nope.",
      body: "",
    }),
    undefined,
  );
  assert.equal(
    renderUpdatedSkillFile({
      existing: "---\n- a list\n---\n",
      directoryName: "list",
      description: "Nope.",
      body: "",
    }),
    undefined,
  );
});
