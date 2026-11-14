/* agent-watermark: model=gpt-6.1-sol; effort=medium; duration=22m; seat=codex; date=2026-11-14 */
/* agent-watermark: model=gpt-6.1-sol; effort=high; duration=60m; seat=codex; date=2026-10-15 */
/* agent-watermark: model=gpt-6.1-sol; effort=high; duration=10m; seat=codex; date=2026-10-01 */
import { UsageDay, USAGE_CONTRACT_VERSION } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";
import { makeUsageReport, usageReportCsv, type UsageReportInput } from "./usageExport.ts";
import { mergeUsage } from "./usageMerge.ts";

function input(): UsageReportInput {
  const merged = mergeUsage([], USAGE_CONTRACT_VERSION);
  const byProvider = new Map([["codex" as const, { totalTokens: 100, costUsd: 2 }]]);
  return {
    merged: {
      ...merged,
      totalTokens: 100,
      costUsd: 2,
      cacheCreationTokens: 10,
      providers: [
        {
          provider: "codex",
          totalTokens: 100,
          costUsd: 2,
          records: 1,
          sessions: 1,
          costShare: 1,
          tokenShare: 1,
        },
      ],
      daily: [{ day: "2026-10-01", totalTokens: 100, costUsd: 2, byProvider }],
      hourly: [
        {
          day: "2026-10-01",
          hourStart: "2026-10-01T12:00:00Z",
          totalTokens: 100,
          costUsd: 2,
          byProvider,
        },
      ],
      models: [
        {
          provider: "codex",
          model: 'model,"custom"\nsecond line',
          totalTokens: 100,
          costUsd: 2,
          records: 1,
          costShare: 1,
        },
      ],
    },
    window: {
      sinceDay: UsageDay.make("2026-10-01"),
      untilDay: UsageDay.make("2026-10-01"),
      timeZone: "America/Vancouver",
    },
    windowLabel: "Oct 1",
    metric: "tokens",
    exportedAt: "2026-10-01T12:00:00Z",
    selectedProvider: "codex",
    selectedEnvironmentIds: ["my-machine"],
    providers: [{ provider: "codex", label: "Codex" }],
  };
}

describe("portable usage reports", () => {
  it("preserves provider timeline values through a JSON round trip and includes focus and coverage", () => {
    const report = makeUsageReport(input());
    const json = JSON.parse(JSON.stringify(report));
    expect(json.periods[0].byProvider).toEqual({ codex: { totalTokens: 100, costUsd: 2 } });
    expect(json.filters).toEqual({ provider: "codex", environmentIds: ["my-machine"] });
    expect(json.summary.cacheCreationTokens).toBe(10);
    expect(json.coverage).toEqual({
      incomplete: false,
      contributingEnvironments: [],
      duplicateSources: [],
      staleEnvironments: [],
    });
  });

  it("exports rolling hourly bucket identities and keeps the original maps intact", () => {
    const data = input();
    const report = makeUsageReport({
      ...data,
      window: {
        ...data.window,
        resolution: "hour",
        sinceTime: "2026-10-01T11:00:00Z",
        untilTime: "2026-10-01T13:00:00Z",
      },
    });
    expect(report.periods[0]).toHaveProperty("hourStart", "2026-10-01T12:00:00Z");
    expect(data.merged.hourly[0]!.byProvider).toBeInstanceOf(Map);
    expect(usageReportCsv(report)).toContain('"2026-10-01T12:00:00Z",100,2,100,2');
  });

  it("escapes quotes, commas and multiline model IDs in CSV and records applied filters", () => {
    const csv = usageReportCsv(makeUsageReport(input()));
    expect(csv).toContain('"model,""custom""\nsecond line"');
    expect(csv).toContain('"Provider filter","codex"');
    expect(csv).toContain('"Environment filter","my-machine"');
    expect(csv).toContain('"2026-10-01",100,2,100,2');
    expect(csv).toContain('"Cache Creation Tokens",10');
  });

  it("exports quiet selected providers as zero and All without inventing usage", () => {
    const data = input();
    const report = makeUsageReport({
      ...data,
      merged: mergeUsage([], USAGE_CONTRACT_VERSION),
      selectedProvider: null,
      selectedEnvironmentIds: null,
    });
    expect(report.providers[0]!.totalTokens).toBe(0);
    expect(report.periods).toEqual([]);
    expect(usageReportCsv(report)).toContain('"Provider filter","All harnesses"');
  });
});

describe("project attribution exports", () => {
  const projectUsage = {
    partial: true,
    projects: [
      {
        key: "/workspace/tools",
        name: "Tools",
        projectPath: "/workspace/tools",
        costUsd: 1.23456789,
        totalTokens: 80,
        sessions: 1,
        providers: ["claude" as const],
        costShare: 0.617283945,
        models: [{ model: "precise-model", costUsd: 1.23456789, totalTokens: 80 }],
      },
      {
        key: "~Not recorded",
        name: "Not recorded",
        projectPath: null,
        costUsd: 0.76543211,
        totalTokens: 20,
        sessions: 1,
        providers: ["codex" as const],
        costShare: 0.382716055,
        models: [{ model: "other-model", costUsd: 0.76543211, totalTokens: 20 }],
      },
    ],
  };

  it("preserves recorded project/model figures, unknown paths and partial attribution in JSON and CSV", () => {
    const data = { ...input(), projectUsage };
    const before = JSON.stringify(projectUsage);
    const report = makeUsageReport(data);
    expect(JSON.parse(JSON.stringify(report)).projectAttribution).toEqual(projectUsage);
    const csv = usageReportCsv(report);
    expect(csv).toContain('"Tools","/workspace/tools","Yes","claude",80,1.23456789,1,0.617283945');
    expect(csv).toContain('"Not recorded","","No","codex",20,0.76543211,1,0.382716055');
    expect(csv).toContain('"Tools","/workspace/tools","precise-model",80,1.23456789');
    expect(csv).toContain(
      '"Project attribution","Partial; some sources do not provide complete project records"',
    );
    expect(JSON.stringify(projectUsage)).toBe(before);
    expect(report.summary).toEqual(makeUsageReport(input()).summary);
  });

  it("distinguishes unavailable attribution from an empty recorded breakdown", () => {
    const missing = makeUsageReport(input());
    expect(missing.projectAttribution).toBeNull();
    expect(usageReportCsv(missing)).toContain('"Project attribution","Not included"');
    const empty = makeUsageReport({ ...input(), projectUsage: { projects: [], partial: false } });
    expect(empty.projectAttribution).toEqual({ projects: [], partial: false });
    expect(usageReportCsv(empty)).toContain(
      '"Project attribution","Recorded source attribution only"',
    );
  });

  it.each([
    ["=1+1", '"\'=1+1"'],
    ["+1", '"\'+1"'],
    ["-1", '"\'-1"'],
    ["＝1", '"\'＝1"'],
    ["＋1", '"\'＋1"'],
    ["－1", '"\'－1"'],
    ["＠SUM(A1)", '"\'＠SUM(A1)"'],
    ["@SUM(A1)", '"\'@SUM(A1)"'],
    [" \t=1", '"\' \t=1"'],
    ["\u0000=1", '"\'\u0000=1"'],
  ])(
    "treats formula-like text %j as spreadsheet text while JSON keeps the original",
    (value, cell) => {
      const data = input();
      const report = makeUsageReport({
        ...data,
        merged: { ...data.merged, models: [{ ...data.merged.models[0]!, model: value }] },
      });
      expect(usageReportCsv(report)).toContain(cell);
      expect(JSON.parse(JSON.stringify(report)).models[0].model).toBe(value);
      expect(usageReportCsv(report)).toContain('"Known Cost USD",2');
    },
  );

  it("quotes project names/paths independently and protects formula-like project labels", () => {
    const project = {
      ...projectUsage.projects[0]!,
      name: '=HYPERLINK("example")',
      projectPath: '/work/a,"b"\nnext',
    };
    const report = makeUsageReport({
      ...input(),
      projectUsage: { partial: false, projects: [project] },
    });
    const csv = usageReportCsv(report);
    expect(csv).toContain(`"'=HYPERLINK(""example"")","/work/a,""b""\nnext"`);
    expect(report.projectAttribution!.projects[0]).toEqual(project);
  });
});
