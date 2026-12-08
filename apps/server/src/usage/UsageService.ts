/* agent-watermark: model=unexposed; effort=unexposed; duration=8m; seat=codex; date=2026-11-21 */
/* agent-watermark: model=claude-opus-5-5; effort=low; duration=30m; seat=claude-code; date=2026-10-28 */
/* agent-watermark: model=gpt-6.1-sol; effort=high; duration=20m; seat=codex; date=2026-10-17 */
/* agent-watermark: model=gpt-6.1-sol; effort=high; duration=7m; seat=codex; date=2026-10-15 */
/* agent-watermark: model=gpt-6.1-sol; effort=high; duration=15m; seat=codex; date=2026-10-14 */
/* agent-watermark: model=haiku-5.5; effort=high; duration=20m; seat=claude-code; date=2026-10-12 */
/* agent-watermark: model=grok-4.7; effort=default; duration=40m; seat=cursor; date=2026-09-30 */
/* agent-watermark: model=gemini-3.8-flash; effort=high; duration=15m; seat=antigravity; date=2026-09-30 */
/**
 * UsageService - scans provider transcripts and returns priced usage buckets.
 *
 * The scan reads the provider CLIs' own session files (Claude Code, Codex,
 * Grok Build, OpenCode, and Antigravity) rather than T3 Code's orchestration
 * projections, so usage covers
 * turns driven outside T3 Code too. This is the approach `ccusage` takes.
 *
 * Transcripts are append-only, so parsed records are memoised per file by
 * `(size, mtime)`. A cold 30-day scan of ~1.4 GB lands around 2-3 seconds; warm
 * scans only reparse files that changed, and a file that merely grew resumes
 * from its cached parse position so only the appended bytes are read.
 *
 * @module UsageService
 */
import * as NodeOS from "node:os";

import {
  USAGE_CONTRACT_VERSION,
  usageSourceFingerprintKey,
  ClaudeSettings,
  CodexSettings,
  type ServerSettings as ServerSettingsValue,
  type UsageProviderKind,
  type UsageSource,
  type UsagePricing,
  type UsageSummary,
  type UsageSummaryInput,
  UsageReadError,
} from "@t3tools/contracts";
import { HostProcessEnvironment } from "@t3tools/shared/hostProcess";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import { HttpClient, HttpClientResponse } from "effect/unstable/http";

import { ServerConfig } from "../config.ts";
import { expandHomePath } from "../pathExpansion.ts";
import * as ServerSettings from "../serverSettings.ts";
import { resolveClaudeHomePath } from "../provider/Drivers/ClaudeHome.ts";
import { resolveCodexHomeLayout } from "../provider/Drivers/CodexHomeLayout.ts";
import { UsageAggregator } from "./usageAggregation.ts";
import {
  claudeProjectSlug,
  resolveTranscriptProjects,
  UsageProjectAggregator,
} from "./usageProjects.ts";
import { createOverrideRateTable, parseRateTable, type RateTable } from "./usagePricing.ts";
import {
  listTranscriptFiles,
  readDirectoryVolumeId,
  readTranscriptRecords,
} from "./usageTranscriptReader.ts";
import {
  decodeScanCache,
  dedupeWithinFile,
  encodeScanCache,
  pruneScanCache,
  type CachedFile,
  type ScanCache,
  type WithinFileSeen,
} from "./usageScanCache.ts";
import { decodeUsageHistory, mergeUsageHistoryRecords, usageHistoryRoot } from "./usageHistory.ts";
import { isMoreComplete, type UsageRecord } from "./usageTranscripts.ts";

const decodeClaudeUsageSettings = Schema.decodeUnknownEffect(ClaudeSettings);
const decodeCodexUsageSettings = Schema.decodeUnknownEffect(CodexSettings);

const LITELLM_RATES_URL =
  "https://raw.githubusercontent.com/BerriAI/litellm/main/model_prices_and_context_window.json";

/** Rates move rarely; a day-old table keeps the page working offline. */
const RATES_TTL_MS = 24 * 60 * 60 * 1000;

/** An explicit refresh ignores the TTL, but not a table fetched this recently. */
const RATES_REFRESH_FLOOR_MS = 60 * 1000;

/**
 * Files are filtered by mtime before opening. The slack covers a session whose
 * last write lands just before local midnight on the window's first day.
 */
const MTIME_SLACK_MS = 36 * 60 * 60 * 1000;
const MAX_HOURLY_WINDOW_MS = 24 * 60 * 60 * 1000;

/** Longest window the UI offers, plus slack. Older entries are pruned. */
/** Covers the complete lifetime of every currently supported provider CLI. */
const CACHE_RETENTION_DAYS = 20 * 365;

/** On-disk shape of the rate snapshot. */
const RatesCacheFile = Schema.Struct({
  fetchedAtMs: Schema.Number,
  document: Schema.Unknown,
});
const decodeRatesCache = Schema.decodeUnknownEffect(
  Schema.fromJsonString(RatesCacheFile as unknown as Schema.Codec<typeof RatesCacheFile.Type>),
);
const encodeRatesCache = Schema.encodeEffect(
  Schema.fromJsonString(RatesCacheFile as unknown as Schema.Codec<typeof RatesCacheFile.Type>),
);

/** The scan cache is narrowed by hand in `usageScanCache`, so JSON is enough here. */
const ScanCacheJson = Schema.fromJsonString(Schema.Unknown as unknown as Schema.Codec<unknown>);
const decodeScanCacheFile = Schema.decodeUnknownEffect(ScanCacheJson);
const encodeScanCacheFile = Schema.encodeEffect(ScanCacheJson);

export class UsageService extends Context.Service<
  UsageService,
  {
    readonly readSummary: (input: UsageSummaryInput) => Effect.Effect<UsageSummary, UsageReadError>;
    /** Refetches the rate table ahead of its TTL. See `ensureRates`. */
    readonly refreshRates: Effect.Effect<UsagePricing>;
  }
>()("t3/usage/UsageService") {}

/** Home for stores that follow the user, not a provider setting. Tests pin `HOME`. */
function resolveUsageUserHome(environment: NodeJS.ProcessEnv): string {
  const explicit = environment["HOME"]?.trim() || environment["USERPROFILE"]?.trim() || "";
  return explicit.length > 0 ? expandHomePath(explicit) : NodeOS.homedir();
}

const EMPTY_PRICING: UsagePricing = {
  status: "unavailable",
  source: LITELLM_RATES_URL,
  fetchedAt: null,
  knownModels: 0,
};

/** Empty summary, for suites that only need the RPC surface to resolve. */
export const layerTest = Layer.succeed(
  UsageService,
  UsageService.of({
    readSummary: (input) =>
      Effect.succeed({
        contractVersion: USAGE_CONTRACT_VERSION,
        readAt: "1970-01-01T00:00:00.000Z",
        timeZone: input.timeZone,
        sinceDay: input.sinceDay,
        untilDay: input.untilDay,
        buckets: [],
        sources: [],
        pricing: EMPTY_PRICING,
        scanDurationMs: 0,
      }),
    refreshRates: Effect.succeed(EMPTY_PRICING),
  }),
);

export const make = Effect.gen(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const config = yield* ServerConfig;
  const settingsService = yield* ServerSettings.ServerSettingsService;
  const httpClient = yield* HttpClient.HttpClient;
  const hostEnvironment = yield* HostProcessEnvironment;

  const fileCache: ScanCache = new Map();
  let cacheDirty = false;
  const history: ScanCache = new Map();
  // A cache hit reuses the immutable parse entry. Remember which durable history
  // entry it produced without keeping pruned cache entries alive.
  const mergedHistory = new WeakMap<CachedFile, CachedFile>();
  // Older ledgers collapsed Claude rows; replace that evidence when raw files return.
  const collapsedClaudeFiles = new Set<string>();
  let historyDirty = false;
  let historyGeneration = 0;

  const ratesCachePath = path.join(config.stateDir, "usage-model-rates.json");
  const scanCachePath = path.join(config.stateDir, "usage-scan-cache.json");
  const historyPath = path.join(config.stateDir, "usage-history.json");
  let rates: RateTable = new Map();
  let ratesFetchedAtMs: number | null = null;
  let ratesStatus: UsagePricing["status"] = "unavailable";
  // One fetch at a time. A burst of refreshes from several clients waits on
  // the first fetch and then sees a table young enough to skip its own.
  const ratesLock = yield* Semaphore.make(1);
  const scanLock = yield* Semaphore.make(1);

  const pricing = (): UsagePricing => ({
    status: ratesStatus,
    source: LITELLM_RATES_URL,
    fetchedAt:
      ratesFetchedAtMs === null ? null : DateTime.formatIso(DateTime.makeUnsafe(ratesFetchedAtMs)),
    knownModels: rates.size,
  });

  /**
   * Loads the LiteLLM rate table, preferring a fresh copy and falling back to
   * the on-disk snapshot. With neither, every model reports as unpriced rather
   * than the page failing. `force` refetches inside the TTL so a model that
   * LiteLLM added since the last fetch gets priced now.
   */
  const loadRates = Effect.fn("UsageService.loadRates")(function* (force: boolean) {
    const now = yield* Clock.currentTimeMillis;
    const maxAgeMs = force ? RATES_REFRESH_FLOOR_MS : RATES_TTL_MS;
    if (ratesFetchedAtMs !== null && now - ratesFetchedAtMs < maxAgeMs) return;

    if (ratesFetchedAtMs === null) {
      const fromDisk = yield* fileSystem.readFileString(ratesCachePath).pipe(
        Effect.flatMap((raw) => decodeRatesCache(raw)),
        Effect.catchCause(() => Effect.succeed(null)),
      );
      if (fromDisk !== null) {
        const parsed = parseRateTable(fromDisk.document);
        if (parsed.size > 0) {
          rates = parsed;
          ratesFetchedAtMs = fromDisk.fetchedAtMs;
          ratesStatus = "cached";
          if (now - fromDisk.fetchedAtMs < maxAgeMs) return;
        }
      }
    }

    const fetched = yield* httpClient.get(LITELLM_RATES_URL).pipe(
      Effect.flatMap(HttpClientResponse.filterStatusOk),
      Effect.flatMap((response) => response.json),
      Effect.timeout(10_000),
      Effect.catchCause(() => Effect.succeed(null)),
    );
    if (fetched === null) {
      // The refresh failed; whatever we are serving is now past its TTL and
      // must not keep claiming to be fresh.
      if (rates.size > 0) ratesStatus = "cached";
      return;
    }

    const parsed = parseRateTable(fetched);
    if (parsed.size === 0) return;

    rates = parsed;
    ratesFetchedAtMs = now;
    ratesStatus = "fresh";

    yield* encodeRatesCache({ fetchedAtMs: now, document: fetched }).pipe(
      Effect.flatMap((serialized) => fileSystem.writeFileString(ratesCachePath, serialized)),
      Effect.catchCause(() => Effect.void),
    );
  });

  const ensureRates = (force: boolean) => ratesLock.withPermit(loadRates(force));

  const refreshRates = ensureRates(true).pipe(
    Effect.map(pricing),
    Effect.withSpan("UsageService.refreshRates"),
  );

  /**
   * Claude's config dir is the home itself when overridden, but a default
   * install nests transcripts under `~/.claude/projects`. Probe both.
   */
  const resolveClaudeTranscriptDir = (homePath: string) =>
    Effect.gen(function* () {
      const nested = path.join(homePath, ".claude", "projects");
      const nestedExists = yield* fileSystem
        .exists(nested)
        .pipe(Effect.catchCause(() => Effect.succeed(false)));
      return nestedExists ? nested : path.join(homePath, "projects");
    });

  // A settings failure must not silently discard custom rates or transcript homes.
  const readSettings = settingsService.getSettings.pipe(
    Effect.catchCause(
      (cause) =>
        new UsageReadError({
          reason: "scanFailed",
          detail: "Server settings could not be read.",
          cause: Cause.squash(cause),
        }),
    ),
  );

  /** Resolves the transcript directory for each provider. */
  const resolveTranscriptDirs = Effect.fn("UsageService.resolveTranscriptDirs")(function* (
    settings: ServerSettingsValue,
  ) {
    const claudeHome = yield* resolveClaudeHomePath(settings.providers.claudeAgent);
    const claudeDir = yield* resolveClaudeTranscriptDir(claudeHome);
    const codexLayout = yield* resolveCodexHomeLayout(settings.providers.codex);
    // Grok Settings only expose the binary path; home is `$GROK_HOME` or `~/.grok`.
    // Empty/whitespace GROK_HOME must fall back: coalescing alone would scan cwd.
    const grokHomeEnv = hostEnvironment["GROK_HOME"]?.trim() ?? "";
    const grokHome =
      grokHomeEnv.length > 0
        ? path.resolve(expandHomePath(grokHomeEnv))
        : path.join(NodeOS.homedir(), ".grok");
    const userHome = path.resolve(resolveUsageUserHome(hostEnvironment));
    const dataHomeEnv = hostEnvironment["XDG_DATA_HOME"]?.trim() ?? "";
    const dataHome =
      dataHomeEnv.length > 0
        ? path.resolve(expandHomePath(dataHomeEnv))
        : path.join(userHome, ".local", "share");
    const geminiHome = path.join(userHome, ".gemini");

    // Instances can choose separate log homes even when the legacy default
    // settings are unchanged. Disabled instances still own historical usage.
    const extraClaudeDirs: string[] = [];
    const extraCodexDirs: string[] = [];
    const extraGrokDirs: string[] = [];
    const envValue = (
      entries: readonly { name: string; value: string }[] | undefined,
      name: string,
    ) => {
      const entry = entries?.find((value) => value.name === name);
      return entry ? entry.value.trim() : hostEnvironment[name]?.trim();
    };
    if (hostEnvironment["CLAUDE_CONFIG_DIR"]?.trim()) {
      extraClaudeDirs.push(
        path.join(
          path.resolve(expandHomePath(hostEnvironment["CLAUDE_CONFIG_DIR"]!.trim())),
          "projects",
        ),
      );
    }
    if (hostEnvironment["CODEX_HOME"]?.trim()) {
      const home = path.resolve(expandHomePath(hostEnvironment["CODEX_HOME"]!.trim()));
      extraCodexDirs.push(path.join(home, "sessions"), path.join(home, "archived_sessions"));
    }
    for (const instance of Object.values(settings.providerInstances)) {
      if (instance.driver === "claudeAgent") {
        const cfg = yield* decodeClaudeUsageSettings(instance.config ?? {}).pipe(
          Effect.mapError(
            (cause) =>
              new UsageReadError({
                reason: "scanFailed",
                detail: "A Claude usage instance has invalid settings.",
                cause,
              }),
          ),
        );
        const configured = cfg.homePath.trim();
        const inherited = envValue(instance.environment, "CLAUDE_CONFIG_DIR");
        if (configured)
          extraClaudeDirs.push(
            yield* resolveClaudeTranscriptDir(path.resolve(expandHomePath(configured))),
          );
        else if (inherited)
          extraClaudeDirs.push(path.join(path.resolve(expandHomePath(inherited)), "projects"));
      } else if (instance.driver === "codex") {
        const cfg = yield* decodeCodexUsageSettings(instance.config ?? {}).pipe(
          Effect.mapError(
            (cause) =>
              new UsageReadError({
                reason: "scanFailed",
                detail: "A Codex usage instance has invalid settings.",
                cause,
              }),
          ),
        );
        const layout = yield* resolveCodexHomeLayout(cfg);
        const home = cfg.homePath.trim()
          ? layout.sharedHomePath
          : path.resolve(
              expandHomePath(envValue(instance.environment, "CODEX_HOME") || layout.sharedHomePath),
            );
        extraCodexDirs.push(path.join(home, "sessions"), path.join(home, "archived_sessions"));
      } else if (instance.driver === "grok") {
        const home = envValue(instance.environment, "GROK_HOME");
        if (home) extraGrokDirs.push(path.join(path.resolve(expandHomePath(home)), "sessions"));
      }
    }
    const candidates: {
      provider: UsageProviderKind;
      dir: string;
      fileName?: string;
      extension?: string;
      shallowFile?: string;
    }[] = [
      ...extraClaudeDirs.map((dir) => ({ provider: "claude" as const, dir })),
      ...extraCodexDirs.map((dir) => ({ provider: "codex" as const, dir })),
      ...extraGrokDirs.map((dir) => ({
        provider: "grok" as const,
        dir,
        fileName: "updates.jsonl",
      })),
      { provider: "claude" as const, dir: claudeDir },
      { provider: "codex" as const, dir: path.join(codexLayout.sharedHomePath, "sessions") },
      {
        provider: "codex" as const,
        dir: path.join(codexLayout.sharedHomePath, "archived_sessions"),
      },
      {
        provider: "grok" as const,
        dir: path.join(grokHome, "sessions"),
        fileName: "updates.jsonl",
      },
      {
        provider: "opencode" as const,
        dir: path.join(dataHome, "opencode"),
        shallowFile: "opencode.db",
      },
      {
        provider: "opencode" as const,
        dir: path.join(userHome, "Library", "Application Support", "opencode"),
        shallowFile: "opencode.db",
      },
      {
        provider: "opencode" as const,
        dir: path.join(userHome, ".config", "opencode"),
        shallowFile: "opencode.db",
      },
      {
        provider: "antigravity" as const,
        dir: path.join(geminiHome, "antigravity", "conversations"),
        extension: ".db",
      },
      {
        provider: "antigravity" as const,
        dir: path.join(geminiHome, "antigravity-cli", "conversations"),
        extension: ".db",
      },
      {
        provider: "antigravity" as const,
        dir: path.join(userHome, ".antigravity", "conversations"),
        extension: ".db",
      },
      {
        provider: "antigravity" as const,
        dir: path.join(config.stateDir, "providers", "antigravity"),
        extension: ".db",
      },
    ];

    const seenDirs = new Set<string>();
    return candidates.filter((candidate) => {
      if (seenDirs.has(candidate.dir)) return false;
      seenDirs.add(candidate.dir);
      return true;
    });
  });

  /**
   * Loads the persisted scan cache exactly once per process.
   *
   * `Effect.cached` makes concurrent first readers await the same load rather
   * than each seeing a "loaded" flag set before the read finished and cold
   * scanning against an empty cache.
   */
  const ensureScanCacheLoaded = yield* Effect.cached(
    Effect.gen(function* () {
      const document = yield* fileSystem.readFileString(scanCachePath).pipe(
        Effect.flatMap((raw) => decodeScanCacheFile(raw)),
        Effect.catchCause(() => Effect.succeed(null)),
      );
      // Prefer the original row evidence to the intervening collapsed ledger.
      // Collapsed-only missing files remain recoverable until their raw transcript returns.
      const loadHistory = (retained: unknown) => {
        const root = retained as Record<string, unknown> | null;
        const originalRows =
          root?.version === 5 ||
          root?.version === 9 ||
          root?.version === 10 ||
          root?.historyVersion === 2;
        const collapsed = new Set(
          Array.isArray(root?.collapsedClaudeFiles) ? root.collapsedClaudeFiles : [],
        );
        for (const [filePath, entry] of decodeUsageHistory(retained)) {
          const isCollapsed =
            entry.provider === "claude" && (!originalRows || collapsed.has(filePath));
          const prior = history.get(filePath);
          if (isCollapsed && prior && !collapsedClaudeFiles.has(filePath)) continue;
          history.set(filePath, entry);
          if (isCollapsed) collapsedClaudeFiles.add(filePath);
          else collapsedClaudeFiles.delete(filePath);
        }
      };
      for (const candidate of [
        path.join(config.stateDir, "usage-scan-cache-v5.json"),
        historyPath,
      ]) {
        const retained = yield* fileSystem.readFileString(candidate).pipe(
          Effect.flatMap((raw) => decodeScanCacheFile(raw)),
          Effect.catchCause(() => Effect.succeed(null)),
        );
        loadHistory(retained);
      }
      loadHistory(document);
      if (document !== null) {
        for (const [filePath, entry] of decodeScanCache(document)) fileCache.set(filePath, entry);
      }
      historyDirty = history.size > 0;
    }),
  );

  const persistScanCacheUnlocked = Effect.fn("UsageService.persistScanCacheUnlocked")(function* () {
    if (historyDirty) {
      const generation = historyGeneration;
      yield* encodeScanCacheFile({
        ...encodeScanCache(history),
        historyVersion: 2,
        collapsedClaudeFiles: [...collapsedClaudeFiles],
      }).pipe(
        Effect.flatMap((serialized) =>
          fileSystem.writeFileString(`${historyPath}.tmp`, serialized),
        ),
        Effect.andThen(fileSystem.rename(`${historyPath}.tmp`, historyPath)),
        Effect.map(() => {
          if (historyGeneration === generation) historyDirty = false;
        }),
        // A failed ledger write must be visible: otherwise deleting transcripts
        // would silently erase usage again after the next process restart.
        Effect.catchCause((cause) =>
          Effect.logWarning("Could not persist usage history", { cause }),
        ),
      );
    }
    if (!cacheDirty) return;
    // Cleared only after the write lands, so a failed persist is retried on
    // the next scan instead of leaving disk permanently stale.
    yield* encodeScanCacheFile(encodeScanCache(fileCache)).pipe(
      Effect.flatMap((serialized) => fileSystem.writeFileString(scanCachePath, serialized)),
      Effect.map(() => {
        cacheDirty = false;
      }),
      // A cache we cannot write is a slower next start, not a failed read.
      Effect.catchCause(() => Effect.void),
    );
  });

  const persistScanCache = Effect.fn("UsageService.persistScanCache")(function* () {
    yield* scanLock.withPermit(persistScanCacheUnlocked());
  });

  /**
   * Parses one transcript, reusing the cached result when it is unchanged.
   *
   * A file that only grew re-parses from the cached position, so an actively
   * written multi-hundred-megabyte rollout costs its appended bytes per scan
   * rather than a full re-read. The reader verifies the position's guard bytes
   * and silently restarts from byte 0 when they no longer match.
   */
  const readFileRecords = (
    filePath: string,
    size: number,
    mtimeMs: number,
    provider: UsageProviderKind,
  ): Effect.Effect<CachedFile | null> =>
    Effect.gen(function* () {
      const cached = fileCache.get(filePath);
      // Provider is part of the identity: if both providers were ever pointed
      // at one directory, a hit parsed by the other parser must not be reused.
      if (
        cached &&
        cached.size === size &&
        cached.mtimeMs === mtimeMs &&
        cached.provider === provider
      ) {
        return cached;
      }

      // Only a strictly grown file may resume. Same size with a new mtime, or
      // a shrunken file, means rewritten content; re-parse it whole.
      const resumeFrom =
        cached !== undefined && cached.provider === provider && size > cached.size
          ? cached.position
          : undefined;

      const parsed = yield* Effect.promise(() =>
        readTranscriptRecords(filePath, provider, resumeFrom),
      );
      // A read failure is not an empty transcript: caching it under this
      // (size, mtime) would silently drop the file's usage until it changes.
      if (parsed === null) return null;

      // Stored already de-duplicated within the file, which is 99% of all
      // duplicates. The aggregator still runs the cross-file dedupe pass. One
      // seen set spans the cached base, the new lines, and the tail so a
      // resumed parse dedupes exactly like a full one.
      const base = parsed.resumed && cached !== undefined ? cached.records : [];
      const seen: WithinFileSeen = new Map();
      const records = dedupeWithinFile([...base, ...parsed.records], seen);
      const tailRecords = dedupeWithinFile(parsed.tailRecords, seen);

      const malformedRecords =
        (parsed.resumed ? (cached?.malformedRecords ?? 0) : 0) + (parsed.malformedRecords ?? 0);
      const entry = {
        size,
        mtimeMs,
        provider,
        records,
        tailRecords,
        malformedRecords,
        position: parsed.position,
      };
      fileCache.set(filePath, entry);
      cacheDirty = true;
      return entry;
    });

  interface ScannedFile {
    readonly path: string;
    readonly records: readonly UsageRecord[];
    readonly cacheEntry?: CachedFile;
  }

  /** One provider directory's walk and parse, before rates are involved. */
  interface ScannedDir {
    readonly provider: UsageProviderKind;
    readonly dir: string;
    readonly volumeId: string;
    readonly readFailures: number;
    readonly malformedRecords: number;
    readonly retainedFiles?: number;
    /** Parsed records per file, or `null` when the directory does not exist. */
    readonly files: readonly ScannedFile[] | null;
  }

  const collectDirs = Effect.fn("UsageService.collectDirs")(function* (
    windowStartMs: number,
    settings: ServerSettingsValue,
  ) {
    // The home resolvers ask for `Path` themselves; satisfy them from the
    // instance we already hold so the scan stays context-free.
    const dirs = yield* resolveTranscriptDirs(settings).pipe(
      Effect.provideService(Path.Path, path),
    );
    for (const [filePath, entry] of history) {
      const dir = usageHistoryRoot(filePath);
      if (
        !dirs.some((candidate) => candidate.provider === entry.provider && candidate.dir === dir)
      ) {
        dirs.push({ provider: entry.provider, dir });
      }
    }
    const scanned: ScannedDir[] = [];
    const seenPhysicalDirs = new Set<string>();
    for (const { provider, dir, fileName, extension, shallowFile } of dirs) {
      let readFailures = 0;
      let malformedRecords = 0;
      const volumeId = yield* Effect.promise(() => readDirectoryVolumeId(dir));
      const physicalId = `${provider}:${volumeId}`;
      if (volumeId && seenPhysicalDirs.has(physicalId)) continue;
      if (volumeId) seenPhysicalDirs.add(physicalId);
      const exists = yield* fileSystem.exists(dir).pipe(
        Effect.catchCause(() =>
          Effect.sync(() => {
            readFailures += 1;
            return false;
          }),
        ),
      );
      if (!exists) {
        scanned.push({ provider, dir, volumeId, readFailures, malformedRecords, files: null });
        continue;
      }
      const listOptions: {
        fileName?: string;
        extension?: string;
        shallowFile?: string;
        onError: () => void;
      } = {
        onError: () => {
          readFailures += 1;
        },
      };
      if (fileName !== undefined) listOptions.fileName = fileName;
      if (extension !== undefined) listOptions.extension = extension;
      if (shallowFile !== undefined) listOptions.shallowFile = shallowFile;
      const files = yield* Effect.promise(() =>
        listTranscriptFiles(dir, windowStartMs, listOptions),
      );
      const parsedFiles: ScannedFile[] = [];
      for (const file of files) {
        const cacheEntry = yield* readFileRecords(file.path, file.size, file.mtimeMs, provider);
        if (cacheEntry === null) {
          readFailures += 1;
          parsedFiles.push({ path: file.path, records: [] });
          continue;
        }
        malformedRecords += cacheEntry.malformedRecords ?? 0;
        parsedFiles.push({
          path: file.path,
          records:
            cacheEntry.tailRecords.length === 0
              ? cacheEntry.records
              : [...cacheEntry.records, ...cacheEntry.tailRecords],
          cacheEntry,
        });
      }
      scanned.push({ provider, dir, volumeId, readFailures, malformedRecords, files: parsedFiles });
    }
    const live = new Set(scanned.flatMap((source) => source.files?.map((file) => file.path) ?? []));
    const withHistory = scanned.map((source) => ({
      ...source,
      files:
        source.files?.map((file) => {
          const parsed = fileCache.get(file.path);
          if (!parsed) return file;
          const old = history.get(file.path);
          const latestParse = file.cacheEntry === parsed;
          if (latestParse && old && mergedHistory.get(parsed) === old) {
            return { path: file.path, records: old.records };
          }
          const currentKeys = new Set(file.records.map((record) => record.dedupeKey));
          const prior =
            old && !collapsedClaudeFiles.has(file.path) ? [...old.records, ...old.tailRecords] : [];
          // Legacy Antigravity caches counted step copies. Raw generation links
          // replace those step identities; don't retain both accounting formats.
          const retained =
            source.provider === "antigravity"
              ? prior.filter(
                  (record) =>
                    record.dedupeKey?.includes(":generation:") || currentKeys.has(record.dedupeKey),
                )
              : prior;
          const records = mergeUsageHistoryRecords(retained, file.records);
          collapsedClaudeFiles.delete(file.path);
          const next = { ...parsed, records, tailRecords: [] };
          history.set(file.path, next);
          if (latestParse) mergedHistory.set(parsed, next);
          historyGeneration += 1;
          historyDirty = true;
          return { path: file.path, records };
        }) ?? null,
    }));
    return withHistory.map((source) => {
      const retained = [...history].filter(
        ([filePath, entry]) =>
          entry.provider === source.provider &&
          !live.has(filePath) &&
          filePath.startsWith(`${source.dir}${path.sep}`),
      );
      if (retained.length === 0) return source;
      return {
        ...source,
        retainedFiles: retained.length,
        files: [
          ...(source.files ?? []),
          ...retained.map(([filePath, entry]) => ({
            path: filePath,
            records: [...entry.records, ...entry.tailRecords],
          })),
        ],
      };
    });
  });

  const scanSummary = Effect.fn("UsageService.scanSummary")(function* (
    input: UsageSummaryInput,
    settings: ServerSettingsValue,
  ) {
    if (input.sinceDay > input.untilDay) {
      return yield* new UsageReadError({
        reason: "invalidWindow",
        detail: `sinceDay '${input.sinceDay}' is after untilDay '${input.untilDay}'`,
      });
    }

    let hourlyWindow: { readonly sinceTimeMs: number; readonly untilTimeMs: number } | null = null;
    if (input.resolution === "hour") {
      const sinceTime =
        input.sinceTime === undefined ? Option.none() : DateTime.make(input.sinceTime);
      const untilTime =
        input.untilTime === undefined ? Option.none() : DateTime.make(input.untilTime);
      if (Option.isNone(sinceTime) || Option.isNone(untilTime)) {
        return yield* new UsageReadError({
          reason: "invalidWindow",
          detail: "Hourly usage requires valid sinceTime and untilTime instants",
        });
      }
      const sinceTimeMs = DateTime.toEpochMillis(sinceTime.value);
      const untilTimeMs = DateTime.toEpochMillis(untilTime.value);
      const durationMs = untilTimeMs - sinceTimeMs;
      if (durationMs <= 0 || durationMs > MAX_HOURLY_WINDOW_MS) {
        return yield* new UsageReadError({
          reason: "invalidWindow",
          detail: "Hourly usage window must be greater than zero and at most 24 hours",
        });
      }
      hourlyWindow = { sinceTimeMs, untilTimeMs };
    }

    const startedAtMs = yield* Clock.currentTimeMillis;
    yield* ensureScanCacheLoaded;

    const hostId = NodeOS.hostname();
    const windowStart = DateTime.make(`${input.sinceDay}T00:00:00Z`);
    if (Option.isNone(windowStart)) {
      return yield* new UsageReadError({
        reason: "invalidWindow",
        detail: `sinceDay '${input.sinceDay}' is not a valid date`,
      });
    }
    const windowStartMs =
      (hourlyWindow?.sinceTimeMs ?? DateTime.toEpochMillis(windowStart.value)) - MTIME_SLACK_MS;

    // Pricing only matters once records are aggregated, so the rate table
    // loads while the directories are walked instead of ahead of them. A window
    // with no transcript to price does not wait for it at all: an empty or
    // offline home answers at once, not after the rate fetch's timeout.
    const ratesLoading = yield* Effect.forkChild(ensureRates(false));
    const scannedDirs = yield* collectDirs(windowStartMs, settings);
    if (scannedDirs.some(({ files }) => files !== null && files.length > 0)) {
      yield* Fiber.join(ratesLoading);
    } else {
      yield* Fiber.interrupt(ratesLoading);
    }

    const aggregator = new UsageAggregator({
      timeZone: input.timeZone,
      sinceDay: input.sinceDay,
      untilDay: input.untilDay,
      resolution: input.resolution ?? "day",
      ...hourlyWindow,
      rates,
      priceOverrides: createOverrideRateTable(settings.usagePriceOverrides),
    });

    const projects = new UsageProjectAggregator(
      rates,
      createOverrideRateTable(settings.usagePriceOverrides),
    );
    // Claude Code folders resolve to their project directory once per scan.
    const projectOf = yield* resolveTranscriptProjects(
      scannedDirs.flatMap(({ provider, dir, files }) =>
        provider !== "claude" || files === null
          ? []
          : files.flatMap((file) => {
              const slug = claudeProjectSlug(dir, file.path);
              return slug === null ? [] : [slug];
            }),
      ),
      (path) =>
        fileSystem.readDirectory(path).pipe(Effect.orElseSucceed(() => [] as readonly string[])),
    );

    // A resumed or forked Claude session copies earlier rows into another
    // transcript, sometimes only the streamed partial. Count each key once,
    // from whichever file holds its most complete record.
    const completest = new Map<string, UsageRecord>();
    for (const { files } of scannedDirs) {
      for (const record of files?.flatMap((file) => file.records) ?? []) {
        if (record.dedupeKey === null) continue;
        const kept = completest.get(record.dedupeKey);
        if (!kept || isMoreComplete(record, kept)) completest.set(record.dedupeKey, record);
      }
    }

    const sources: UsageSource[] = [];
    const livePaths = new Set<string>();
    const walkedRoots: string[] = [];

    for (const {
      provider,
      dir,
      volumeId,
      files,
      readFailures,
      malformedRecords,
      retainedFiles,
    } of scannedDirs) {
      if (files === null) {
        sources.push({
          fingerprint: { hostId, provider, resolvedHomePath: dir, volumeId },
          status: readFailures > 0 ? "failed" : "missing",
          scannedFiles: 0,
          skippedFiles: 0,
          malformedRecords: 0,
          distinctSessions: 0,
          message:
            readFailures > 0
              ? "The transcript directory could not be checked."
              : "No transcript directory on this environment.",
        });
        continue;
      }

      const sourceId = usageSourceFingerprintKey({
        hostId,
        provider,
        resolvedHomePath: dir,
        volumeId,
      });
      walkedRoots.push(dir);
      let scannedFiles = 0;
      let skippedFiles = 0;
      // Distinct per directory. Buckets carry per-cell session counts, but a
      // session spans days and models, so clients total this figure instead.
      const sessionIds = new Set<string>();

      for (const file of files) {
        livePaths.add(file.path);
        if (file.records.length === 0) {
          skippedFiles += 1;
          continue;
        }
        scannedFiles += 1;
        const project = projectOf(provider, dir, file.path);
        for (const record of file.records) {
          if (record.dedupeKey !== null && completest.get(record.dedupeKey) !== record) continue;
          // Only sessions that contributed in-window count: the mtime slack
          // admits boundary files whose records fall outside the range.
          if (!aggregator.add(record, sourceId)) continue;
          projects.add(project, record, sourceId);
          if (record.sessionId.length > 0) sessionIds.add(record.sessionId);
        }
      }

      sources.push({
        fingerprint: { hostId, provider, resolvedHomePath: dir, volumeId },
        status: readFailures > 0 || malformedRecords > 0 ? "partial" : "ok",
        scannedFiles,
        skippedFiles,
        malformedRecords,
        distinctSessions: sessionIds.size,
        message:
          readFailures > 0
            ? `${readFailures} transcript paths could not be read; totals are incomplete.`
            : malformedRecords > 0
              ? `${malformedRecords} malformed usage records were excluded; totals are incomplete.`
              : retainedFiles
                ? `${retainedFiles} retained transcript files included from recorded usage history.`
                : null,
      });
    }

    const pruned = pruneScanCache(fileCache, {
      livePaths,
      walkedRoots,
      windowStartMs,
      retentionCutoffMs: startedAtMs - CACHE_RETENTION_DAYS * 24 * 60 * 60 * 1000,
    });
    if (pruned > 0) cacheDirty = true;
    yield* persistScanCache();
    if (historyDirty) {
      for (let index = 0; index < sources.length; index += 1) {
        const source = sources[index]!;
        sources[index] = {
          ...source,
          status: source.status === "ok" ? "partial" : source.status,
          message: [
            source.message,
            "Usage history could not be saved; lifetime totals are not durable.",
          ]
            .filter(Boolean)
            .join(" "),
        };
      }
    }

    const aggregated = aggregator.finish();
    const readAt = yield* DateTime.now;
    const finishedAtMs = yield* Clock.currentTimeMillis;

    return {
      contractVersion: USAGE_CONTRACT_VERSION,
      readAt: DateTime.formatIso(readAt),
      timeZone: input.timeZone,
      sinceDay: input.sinceDay,
      untilDay: input.untilDay,
      buckets: aggregated.buckets,
      sources,
      pricing: pricing(),
      scanDurationMs: Math.max(0, finishedAtMs - startedAtMs),
      projects: projects.finish(),
    } satisfies UsageSummary;
  });

  /**
   * In-flight scans by window and custom prices, so concurrent identical requests (the usage
   * page open on two clients at once) share one scan instead of racing over
   * the same corpus twice.
   */
  const inflightScans = new Map<string, Deferred.Deferred<UsageSummary, UsageReadError>>();

  const scanKey = (
    input: UsageSummaryInput,
    priceOverrides: ServerSettingsValue["usagePriceOverrides"],
  ): string =>
    JSON.stringify([
      input.timeZone,
      input.sinceDay,
      input.untilDay,
      input.resolution ?? "day",
      input.sinceTime ?? null,
      input.untilTime ?? null,
      priceOverrides,
    ]);

  const readSummary = Effect.fn("UsageService.readSummary")(function* (input: UsageSummaryInput) {
    const settings = yield* readSettings;
    const key = scanKey(input, settings.usagePriceOverrides);
    const deferred = yield* Effect.uninterruptible(
      Effect.gen(function* () {
        const existing = inflightScans.get(key);
        if (existing !== undefined) return existing;

        // Enrollment and detached-fiber creation must be atomic. Otherwise a
        // canceled first caller can leave a Deferred with no scan to finish it.
        const created = Deferred.makeUnsafe<UsageSummary, UsageReadError>();
        inflightScans.set(key, created);
        // Detached so one departing client cannot tear the scan out from under
        // the fibers awaiting it; a finished scan warms the cache either way.
        yield* scanSummary(input, settings).pipe(
          Effect.onExit((exit) =>
            Effect.sync(() => inflightScans.delete(key)).pipe(
              Effect.andThen(Deferred.done(created, exit)),
            ),
          ),
          Effect.forkDetach,
        );
        return created;
      }),
    );
    // Waiting stays interruptible. The detached scan continues for other
    // callers and still warms the cache if this caller leaves.
    return yield* Deferred.await(deferred);
  });

  return { readSummary, refreshRates } as const;
});

export const layer = Layer.effect(UsageService, make);
