/* agent-watermark: model=opus-5.5; effort=high; duration=5m; seat=claude-code; date=2026-10-22 */
/* agent-watermark: model=gpt-6.1-sol; effort=high; duration=23m; seat=codex; date=2026-10-26 */
import { ProjectId, ThreadId, type MemoryEntry } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  buildMemoryBrief,
  MEMORY_BRIEF_MAX_CHARS,
  MEMORY_MAX_ENTRIES_PER_SCOPE,
  memoryForProject,
  saveMemoryEntry,
  searchMemory,
  selectMemory,
} from "./memory.ts";

const tally = ProjectId.make("project-tally");
const other = ProjectId.make("project-other");
let counter = 0;
const nextId = () => `m${++counter}`;

const save = (
  entries: ReadonlyArray<MemoryEntry>,
  text: string,
  overrides: Partial<Parameters<typeof saveMemoryEntry>[1]> = {},
  now = "2026-10-22T10:00:00.000Z",
) => {
  const outcome = saveMemoryEntry(
    entries,
    {
      scope: "project",
      projectId: tally,
      text,
      source: "agent",
      threadId: ThreadId.make("thread-1"),
      author: "claudeAgent · claude-haiku-5-5",
      ...overrides,
    },
    now,
    nextId,
  );
  if (outcome.kind !== "saved") throw new Error(outcome.kind);
  return outcome;
};

describe("saveMemoryEntry", () => {
  it("does not silently evict a fact when moving memory into a full scope", () => {
    const project = save([], "project fact");
    const full = Array.from({ length: MEMORY_MAX_ENTRIES_PER_SCOPE }, (_, index) => ({
      ...project.entry,
      id: `global-${index}`,
      scope: "global" as const,
      projectId: null,
      text: `global fact ${index}`,
    }));
    const moved = saveMemoryEntry(
      [...full, project.entry],
      {
        id: project.entry.id,
        scope: "global",
        projectId: null,
        text: project.entry.text,
        source: "user",
        threadId: null,
        author: null,
      },
      project.entry.updatedAt,
      nextId,
    );
    expect(moved).toMatchObject({
      kind: "invalid",
      reason: expect.stringContaining("200 memories"),
    });
    expect(full).toHaveLength(MEMORY_MAX_ENTRIES_PER_SCOPE);
  });
  it("rejects stale edits even when changes share a timestamp, and upgrades legacy entries", () => {
    const first = save([], "original");
    const { revision: _revision, ...legacy } = first.entry;
    const edited = save([legacy], "latest", { id: legacy.id, expectedRevision: 0 });
    expect(edited.entry.revision).toBe(1);
    const stale = saveMemoryEntry(
      edited.entries,
      {
        id: legacy.id,
        expectedRevision: 0,
        scope: "project",
        projectId: tally,
        text: "stale",
        source: "user",
        threadId: null,
        author: null,
      },
      legacy.updatedAt,
      nextId,
    );
    expect(stale).toMatchObject({
      kind: "invalid",
      reason: expect.stringContaining("changed since"),
    });
    expect(edited.entries[0]?.text).toBe("latest");
  });
  it("adds, then refreshes a repeated fact instead of duplicating it", () => {
    const first = save([], "Run tests with npm test.");
    const again = save(
      first.entries,
      "  run TESTS with npm   test. ",
      {},
      "2026-10-22T11:00:00.000Z",
    );
    expect(again.entries).toHaveLength(1);
    expect(again.entry.id).toBe(first.entry.id);
    expect(again.entry.updatedAt).toBe("2026-10-22T11:00:00.000Z");
    // The same text in another scope is a separate memory.
    expect(
      save(again.entries, "Run tests with npm test.", { scope: "global" }).entries,
    ).toHaveLength(2);
  });

  it("edits by id, and refuses an unknown id or project memory without a project", () => {
    const first = save([], "Use pnpm.");
    const edited = saveMemoryEntry(
      first.entries,
      {
        id: first.entry.id,
        scope: "global",
        projectId: tally,
        text: "Use bun.",
        source: "user",
        threadId: null,
        author: null,
      },
      "2026-10-22T12:00:00.000Z",
      nextId,
    );
    expect(edited).toMatchObject({
      kind: "saved",
      entry: { text: "Use bun.", scope: "global", projectId: null },
    });
    expect(
      saveMemoryEntry(
        [],
        {
          id: "nope",
          scope: "global",
          projectId: null,
          text: "x",
          source: "user",
          threadId: null,
          author: null,
        },
        "t",
        nextId,
      ).kind,
    ).toBe("missing");
    expect(
      saveMemoryEntry(
        [],
        {
          scope: "project",
          projectId: null,
          text: "x",
          source: "user",
          threadId: null,
          author: null,
        },
        "t",
        nextId,
      ).kind,
    ).toBe("invalid");
  });

  it("drops the oldest entry of a full scope and leaves other scopes alone", () => {
    let entries: MemoryEntry[] = save([], "global fact", { scope: "global" }).entries;
    for (let index = 0; index < MEMORY_MAX_ENTRIES_PER_SCOPE; index += 1) {
      entries = save(
        entries,
        `fact ${index}`,
        {},
        `2026-10-22T10:${String(index % 60).padStart(2, "0")}:${String(Math.floor(index / 60)).padStart(2, "0")}.000Z`,
      ).entries;
    }
    const projectEntries = entries.filter((entry) => entry.scope === "project");
    expect(projectEntries).toHaveLength(MEMORY_MAX_ENTRIES_PER_SCOPE);
    expect(entries.some((entry) => entry.scope === "global")).toBe(true);
  });
});

describe("selectMemory", () => {
  it("combines exact scope, project and author filters without changing the input", () => {
    const a = save([], "Use pnpm", {}, "2026-10-22T10:00:00Z");
    const b = save(
      a.entries,
      "Keep replies short",
      { scope: "global", source: "user", author: null },
      "2026-10-22T11:00:00Z",
    );
    const c = save(b.entries, "Use bun", { projectId: other }, "2026-10-22T12:00:00Z");
    expect(
      selectMemory(c.entries, { query: "haiku pnpm", projectId: tally, source: "agent" }).map(
        (entry) => entry.id,
      ),
    ).toEqual([a.entry.id]);
    expect(selectMemory(c.entries, { scope: "global" }).map((entry) => entry.id)).toEqual([
      b.entry.id,
    ]);
    expect(selectMemory(c.entries, { projectId: tally, scope: "global" })).toEqual([]);
    expect(selectMemory(c.entries, { sort: "oldest" }).map((entry) => entry.id)).toEqual([
      a.entry.id,
      b.entry.id,
      c.entry.id,
    ]);
    expect(c.entries[0]?.id).toBe(c.entry.id);
    expect(selectMemory(c.entries, { query: "ＰＮＰＭ" })[0]?.id).toBe(a.entry.id);
  });
});

describe("memoryForProject and searchMemory", () => {
  it("shows a project its own memory first, then global, never another project's", () => {
    let entries = save([], "tally uses node:test").entries;
    entries = save(entries, "other project fact", { projectId: other }).entries;
    entries = save(entries, "Luca prefers short replies", { scope: "global" }).entries;
    expect(memoryForProject(entries, tally).map((entry) => entry.text)).toEqual([
      "tally uses node:test",
      "Luca prefers short replies",
    ]);
    expect(searchMemory(memoryForProject(entries, tally), "SHORT luca").map((e) => e.text)).toEqual(
      ["Luca prefers short replies"],
    );
  });
});

describe("buildMemoryBrief", () => {
  it("is null with nothing to remember", () => {
    expect(buildMemoryBrief([], "tally")).toBeNull();
  });

  it("names the project, lists ids, and stays under its cap", () => {
    let entries: MemoryEntry[] = [];
    for (let index = 0; index < 60; index += 1) {
      entries = save(entries, `fact number ${index} ${"x".repeat(150)}`).entries;
    }
    const brief = buildMemoryBrief(memoryForProject(entries, tally), "tally")!;
    expect(brief.startsWith("<t3_memory>")).toBe(true);
    expect(brief).toContain('for the project "tally"');
    expect(brief.length).toBeLessThanOrEqual(MEMORY_BRIEF_MAX_CHARS + 120);
    expect(brief).toMatch(/older entries not shown; use `recall`/);
  });
});
