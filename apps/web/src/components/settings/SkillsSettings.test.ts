/* agent-watermark: model=grok-4.7; effort=default; duration=18m; seat=cursor; date=2026-09-30 */
import { describe, expect, it } from "vite-plus/test";
import {
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  type SkillInventory,
} from "@t3tools/contracts";

import {
  displayedSkillCount,
  filterSkillInventory,
  formatSkillCount,
  formatSkillPath,
  groupSkillsByHarness,
  isValidSkillName,
  quietSkillHarnesses,
  setKeyCollapsed,
  skillBodyFromContent,
  skillContentForDisplay,
  suggestSkillName,
} from "@t3tools/client-runtime/state/skills";

const inventory: SkillInventory = {
  scannedAt: "2026-07-27T12:00:00.000Z",
  installations: [
    {
      providerInstanceId: ProviderInstanceId.make("codex"),
      harness: ProviderDriverKind.make("codex"),
      harnessDisplayName: "Codex",
      name: "review",
      description: "Review changes",
      directoryPath: "/home/test/.codex/skills/review",
      skillFilePath: "/home/test/.codex/skills/review/SKILL.md",
      content: "---\nname: review\n---\n\n# Review",
    },
    {
      providerInstanceId: ProviderInstanceId.make("claude"),
      harness: ProviderDriverKind.make("claudeAgent"),
      harnessDisplayName: "Claude",
      name: "deploy",
      directoryPath: "/home/test/.claude/skills/deploy",
      skillFilePath: "/home/test/.claude/skills/deploy/SKILL.md",
      content: "---\nname: deploy\n---\n\n# Deploy",
    },
  ],
};

describe("filterSkillInventory", () => {
  it("matches skill metadata, harnesses, and paths case-insensitively", () => {
    expect(
      filterSkillInventory(inventory, "REVIEW").installations.map((skill) => skill.name),
    ).toEqual(["review"]);
    expect(
      filterSkillInventory(inventory, "Claude").installations.map((skill) => skill.name),
    ).toEqual(["deploy"]);
    expect(
      filterSkillInventory(inventory, ".codex").installations.map((skill) => skill.name),
    ).toEqual(["review"]);
  });

  it("returns all installations for a blank query", () => {
    expect(filterSkillInventory(inventory, "  ")).toBe(inventory);
  });
});

describe("formatSkillPath", () => {
  it("shortens home-relative and deep paths for display", () => {
    expect(formatSkillPath("/home/theo/.claude/skills/review")).toBe("~/.claude/skills/review");
    expect(formatSkillPath("/home/theo/skills/review")).toBe("~/skills/review");
    expect(formatSkillPath("/var/lib/t3/skills/review")).toBe("…/t3/skills/review");
  });
});

describe("skill explorer helpers", () => {
  it("hides a previously loaded skill count after disconnecting", () => {
    expect(displayedSkillCount(inventory, true)).toBe(2);
    expect(displayedSkillCount(inventory, false)).toBeNull();
    expect(displayedSkillCount(null, true)).toBeNull();
  });

  it("labels filtered skill counts without hiding the installed total", () => {
    expect(formatSkillCount(12)).toBe("12 skills");
    expect(formatSkillCount(1)).toBe("1 skill");
    expect(formatSkillCount(12, 2)).toBe("2 of 12 skills");
  });

  it("applies the requested harness collapsed state without toggling blindly", () => {
    const collapsed = setKeyCollapsed(new Set<string>(), "codex", true);
    expect([...collapsed]).toEqual(["codex"]);
    expect([...setKeyCollapsed(collapsed, "codex", true)]).toEqual(["codex"]);
    expect([...setKeyCollapsed(collapsed, "codex", false)]).toEqual([]);
  });

  it("groups installations by harness instance and derives their shared root", () => {
    const groups = groupSkillsByHarness(inventory.installations);
    expect(
      groups.map((group) => ({
        name: group.harnessDisplayName,
        rootPath: group.rootPath,
        skills: group.skills.map((skill) => skill.name),
      })),
    ).toEqual([
      {
        name: "Codex",
        rootPath: "/home/test/.codex/skills",
        skills: ["review"],
      },
      {
        name: "Claude",
        rootPath: "/home/test/.claude/skills",
        skills: ["deploy"],
      },
    ]);
  });

  it("keeps an enabled harness visible when it has no global skills", () => {
    expect(
      quietSkillHarnesses(
        [
          {
            instanceId: "opencode",
            driver: ProviderDriverKind.make("opencode"),
            displayName: "OpenCode",
            enabled: true,
          },
          {
            instanceId: "codex",
            driver: ProviderDriverKind.make("codex"),
            displayName: "Codex",
            enabled: true,
          },
          {
            instanceId: "cursor",
            driver: ProviderDriverKind.make("cursor"),
            displayName: "Cursor",
            enabled: false,
          },
        ],
        inventory.installations,
      ).map((harness) => harness.harnessDisplayName),
    ).toEqual(["OpenCode"]);
  });

  it("normalizes empty skill content for the detail view", () => {
    expect(skillContentForDisplay(" \n ")).toBeNull();
    expect(skillContentForDisplay("\n# Review\n")).toBe("# Review");
  });
});

describe("skill authoring helpers", () => {
  const projectSkill = {
    providerInstanceId: ProviderInstanceId.make("claude"),
    harness: ProviderDriverKind.make("claudeAgent"),
    harnessDisplayName: "Claude",
    name: "lint",
    directoryPath: "/work/demo/.claude/skills/lint",
    skillFilePath: "/work/demo/.claude/skills/lint/SKILL.md",
    content: "---\nname: lint\n---\n",
    scope: "project" as const,
    projectId: ProjectId.make("demo"),
    projectTitle: "Demo",
  };

  it("keeps project skills in their own group", () => {
    const groups = groupSkillsByHarness([...inventory.installations, projectSkill]);
    expect(groups.map((group) => [group.harnessDisplayName, group.projectTitle])).toEqual([
      ["Codex", null],
      ["Claude", null],
      ["Claude", "Demo"],
    ]);
  });

  it("still calls a harness quiet when it only has project skills", () => {
    expect(
      quietSkillHarnesses(
        [
          {
            instanceId: "claude",
            driver: ProviderDriverKind.make("claudeAgent"),
            displayName: "Claude",
            enabled: true,
          },
        ],
        [projectSkill],
      ).map((harness) => harness.key),
    ).toEqual(["claude"]);
  });

  it("splits the editable body from the frontmatter", () => {
    expect(skillBodyFromContent("---\nname: a\ndescription: b\n---\n\n# Steps\n")).toBe(
      "# Steps\n",
    );
    expect(skillBodyFromContent("# No frontmatter")).toBe("# No frontmatter");
  });

  it("validates and suggests folder-safe skill names", () => {
    expect(isValidSkillName("review-pr")).toBe(true);
    expect(isValidSkillName("Review")).toBe(false);
    expect(isValidSkillName("a--b")).toBe(false);
    expect(isValidSkillName("../up")).toBe(false);
    expect(suggestSkillName("  Ship It! (v2) ")).toBe("ship-it-v2");
    expect(isValidSkillName(suggestSkillName("x".repeat(80)))).toBe(true);
  });
});
