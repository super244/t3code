/**
 * Model rate lookup and cost arithmetic.
 *
 * Rates come from LiteLLM's `model_prices_and_context_window.json`, the same
 * table `ccusage` prices against, which mirrors the providers' list prices.
 * Where it is known to disagree with a provider's own price list,
 * `LIST_PRICE_CORRECTIONS` wins. Everything here is pure: fetching and caching
 * the table lives in `UsageService`.
 *
 * @module usagePricing
 */
import type {
  UsageCostSource,
  UsageModelPriceOverride,
  UsageTokenTotals,
} from "@t3tools/contracts";

/**
 * Per-token USD rates for one tier of a model.
 *
 * `cacheCreation1hCostPerToken` prices Anthropic's one-hour cache writes, which
 * bill at 2x input against 1.25x for the default five-minute writes. Claude
 * Code uses both; on real transcripts about 40% of cache-write tokens are 1h.
 */
export interface TokenRates {
  readonly inputCostPerToken: number;
  readonly outputCostPerToken: number;
  readonly cacheReadCostPerToken: number;
  readonly cacheCreationCostPerToken: number;
  readonly cacheCreation1hCostPerToken: number;
}

/**
 * The subset of a LiteLLM entry we price against. All values are USD per token.
 *
 * Two LiteLLM variants are applied because transcripts record what decides
 * them: `*_above_<N>k_tokens` (long-context pricing, chosen by the request's
 * own prompt size) and the `fast` multiplier (Claude Code writes
 * `usage.speed`). `*_flex`, `*_priority` and `*_batches` are not priced: no
 * transcript says which of those served a request.
 */
export interface ModelRate extends TokenRates {
  /** Rates for a request whose prompt exceeds `aboveTokens`, or `null`. */
  readonly longContext: { readonly aboveTokens: number; readonly rates: TokenRates } | null;
  /** Price multiple for `speed: "fast"` requests, or `null` when not offered. */
  readonly fastMultiplier: number | null;
}

export type RateTable = ReadonlyMap<string, ModelRate>;

/** The parts of a record beyond its token totals that change its price. */
export interface PricingDetail {
  /** One-hour cache writes, a subset of `cacheCreationTokens`. */
  readonly cacheCreation1hTokens?: number | undefined;
  readonly speed?: "fast" | undefined;
}

/**
 * Corrections to LiteLLM where it disagrees with the provider's own published
 * price list. Source: Anthropic's model pricing reference (Claude API model
 * table, cached 2026-10-06): Claude Sonnet 5.5 cache reads are $0.20/MTok,
 * where LiteLLM lists $0.10. Remove an entry once LiteLLM agrees.
 */
const LIST_PRICE_CORRECTIONS: Readonly<Record<string, Partial<TokenRates>>> = {
  "claude-sonnet-5-5": { cacheReadCostPerToken: 0.2 / 1_000_000 },
};

/** Standard fallback rates for Gemini Flash models when unlisted. */
const STANDARD_GEMINI_FLASH_RATE: ModelRate = {
  inputCostPerToken: 0.3 / 1_000_000,
  outputCostPerToken: 2.5 / 1_000_000,
  cacheReadCostPerToken: 0.075 / 1_000_000,
  cacheCreationCostPerToken: 0.3 / 1_000_000,
  cacheCreation1hCostPerToken: 0.3 / 1_000_000,
  longContext: null,
  fastMultiplier: null,
};

/**
 * Custom IDs keep their case, provider prefix, and variant suffix. A custom
 * row is charged exactly as written: its cache-write price covers both cache
 * durations, and no tier or speed surcharge is added on top.
 */
export function createOverrideRateTable(
  overrides: Readonly<Record<string, UsageModelPriceOverride>>,
): RateTable {
  return new Map(
    Object.entries(overrides).map(([model, prices]) => {
      const cacheWrite =
        (prices.cacheWriteCostPerMillionTokens ?? prices.inputCostPerMillionTokens) / 1_000_000;
      return [
        model.trim(),
        {
          inputCostPerToken: prices.inputCostPerMillionTokens / 1_000_000,
          outputCostPerToken: prices.outputCostPerMillionTokens / 1_000_000,
          cacheReadCostPerToken:
            (prices.cacheReadCostPerMillionTokens ?? prices.inputCostPerMillionTokens) / 1_000_000,
          cacheCreationCostPerToken: cacheWrite,
          cacheCreation1hCostPerToken: cacheWrite,
          longContext: null,
          fastMultiplier: null,
        },
      ];
    }),
  );
}

type LiteLlmEntry = Readonly<Record<string, unknown>>;

function finiteNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

/**
 * Reads one tier's rates; `suffix` selects the tier (`""` or e.g.
 * `_above_100k_tokens`). Anthropic bills cache reads at a discount and cache
 * writes at a premium. When a model omits them, cached input is priced as
 * plain input rather than as free; an omitted one-hour write rate follows
 * Anthropic's published 2x-input multiple when a five-minute rate exists.
 */
function readTokenRates(entry: LiteLlmEntry, suffix: string): TokenRates | null {
  const input = finiteNumber(entry[`input_cost_per_token${suffix}`]);
  const output = finiteNumber(entry[`output_cost_per_token${suffix}`]);
  if (input === null || output === null) return null;
  const cacheCreation = finiteNumber(entry[`cache_creation_input_token_cost${suffix}`]);
  return {
    inputCostPerToken: input,
    outputCostPerToken: output,
    cacheReadCostPerToken: finiteNumber(entry[`cache_read_input_token_cost${suffix}`]) ?? input,
    cacheCreationCostPerToken: cacheCreation ?? input,
    cacheCreation1hCostPerToken:
      finiteNumber(entry[`cache_creation_input_token_cost_above_1hr${suffix}`]) ??
      (cacheCreation === null ? input : input * 2),
  };
}

const LONG_CONTEXT_FIELD = /^input_cost_per_token(_above_(\d+)k_tokens)$/;

/** The lowest long-context threshold the entry prices, with its rates. */
function readLongContext(entry: LiteLlmEntry): ModelRate["longContext"] {
  let best: ModelRate["longContext"] = null;
  for (const field of Object.keys(entry)) {
    const match = LONG_CONTEXT_FIELD.exec(field);
    if (match === null) continue;
    const aboveTokens = Number(match[2]) * 1000;
    if (best !== null && best.aboveTokens <= aboveTokens) continue;
    const rates = readTokenRates(entry, match[1]!);
    if (rates !== null) best = { aboveTokens, rates };
  }
  return best;
}

function readFastMultiplier(entry: LiteLlmEntry): number | null {
  const specific = entry["provider_specific_entry"];
  if (typeof specific !== "object" || specific === null) return null;
  const fast = finiteNumber((specific as Record<string, unknown>)["fast"]);
  return fast !== null && fast > 0 ? fast : null;
}

/**
 * Projects the LiteLLM document into a rate table.
 *
 * Entries without both an input and an output rate are dropped: a half-priced
 * model would silently under-report cost, which is worse than reporting the
 * model as unpriced.
 *
 * Entries keep their full normalized key; a bare name is aliased only when no
 * canonical entry exists and every qualified entry has the same rate.
 */
export function parseRateTable(document: unknown): RateTable {
  const table = new Map<string, ModelRate>();
  if (typeof document !== "object" || document === null) return table;

  for (const [name, raw] of Object.entries(document as Record<string, unknown>)) {
    if (typeof raw !== "object" || raw === null) continue;
    const entry = raw as LiteLlmEntry;
    const standard = readTokenRates(entry, "");
    if (standard === null) continue;

    const key = normalizeRateKey(name);
    if (key.length === 0) continue;
    table.set(key, {
      ...standard,
      ...LIST_PRICE_CORRECTIONS[key],
      longContext: readLongContext(entry),
      fastMultiplier: readFastMultiplier(entry),
    });
  }

  // `null` marks a bare name claimed at conflicting rates: no alias for it.
  const aliasCandidates = new Map<string, ModelRate | null>();
  for (const [key, rate] of table) {
    const alias = bareModelName(key);
    if (alias.length === 0 || alias === key || table.has(alias)) continue;
    const held = aliasCandidates.get(alias);
    if (held === undefined) {
      aliasCandidates.set(alias, rate);
    } else if (held !== null && !sameRate(held, rate)) {
      aliasCandidates.set(alias, null);
    }
  }
  for (const [alias, rate] of aliasCandidates) {
    if (rate !== null) table.set(alias, rate);
  }

  return table;
}

function sameTokenRates(a: TokenRates, b: TokenRates): boolean {
  return (
    a.inputCostPerToken === b.inputCostPerToken &&
    a.outputCostPerToken === b.outputCostPerToken &&
    a.cacheReadCostPerToken === b.cacheReadCostPerToken &&
    a.cacheCreationCostPerToken === b.cacheCreationCostPerToken &&
    a.cacheCreation1hCostPerToken === b.cacheCreation1hCostPerToken
  );
}

function sameRate(a: ModelRate, b: ModelRate): boolean {
  return (
    sameTokenRates(a, b) &&
    a.fastMultiplier === b.fastMultiplier &&
    (a.longContext === null || b.longContext === null
      ? a.longContext === b.longContext
      : a.longContext.aboveTokens === b.longContext.aboveTokens &&
        sameTokenRates(a.longContext.rates, b.longContext.rates))
  );
}

function normalizeRateKey(model: string): string {
  return model.trim().toLowerCase();
}

function bareModelName(key: string): string {
  const slash = key.lastIndexOf("/");
  return slash === -1 ? key : key.slice(slash + 1);
}

/**
 * Drops bracketed variant suffixes such as `claude-fable-5-1[1m]`, and reasoning/tier
 * suffixes such as `-high`, `-medium`, `-low`, `-thinking`, `-extended-thinking`.
 */
function stripVariantSuffix(key: string): string {
  const bracket = key.indexOf("[");
  let base = bracket === -1 ? key : key.slice(0, bracket);
  base = base.replace(/-(?:high|medium|low|thinking|extended-thinking|latest|preview|exp)$/, "");
  return base;
}

/**
 * Models we never price, regardless of the table.
 *
 * `<synthetic>` marks locally generated messages that were never billed. Bare
 * family names ("opus", "sonnet") are genuinely ambiguous across generations,
 * so we report them as unpriced instead of guessing a generation.
 */
const UNPRICEABLE_MODELS = new Set([
  "<synthetic>",
  "synthetic",
  "opus",
  "sonnet",
  "haiku",
  "fable",
]);

export function lookupRate(table: RateTable, model: string): ModelRate | null {
  const key = stripVariantSuffix(normalizeRateKey(model));
  const bareName = bareModelName(key);
  if (bareName.length === 0 || UNPRICEABLE_MODELS.has(bareName)) return null;

  const direct = table.get(key);
  if (direct !== undefined) return direct;

  // Antigravity fallback for default models to standard Gemini Flash rates
  if (key === "antigravity" || bareName === "antigravity") {
    const fallback =
      table.get("gemini-3.8-flash") ??
      table.get("gemini-2.5-flash") ??
      table.get("gemini-1.5-flash");
    if (fallback !== undefined) return fallback;
    return STANDARD_GEMINI_FLASH_RATE;
  }

  // Antigravity records can emit "gemini-3.8-flash", "gemini-3.8-pro", etc. without provider prefix,
  // which LiteLLM sometimes indexes under vertex_ai/gemini-*.
  if (key.startsWith("gemini-") && !key.includes("/")) {
    const vertexMatch = table.get(`vertex_ai/${key}`);
    if (vertexMatch !== undefined) return vertexMatch;
  }

  return null;
}

export interface PricedUsage {
  readonly costUsd: number;
  readonly costSource: UsageCostSource;
}

/** The prompt size that selects a long-context tier: every input token. */
function promptTokens(totals: UsageTokenTotals): number {
  return totals.uncachedInputTokens + totals.cachedInputTokens + totals.cacheCreationTokens;
}

/**
 * The rates one request is billed at. Long-context pricing applies to the
 * whole request once its prompt exceeds the threshold, so it is decided per
 * record, never per bucket.
 */
function effectiveRates(rate: ModelRate, totals: UsageTokenTotals, detail?: PricingDetail) {
  const tier =
    rate.longContext !== null && promptTokens(totals) > rate.longContext.aboveTokens
      ? rate.longContext.rates
      : rate;
  const multiple = detail?.speed === "fast" ? (rate.fastMultiplier ?? 1) : 1;
  return { tier, multiple };
}

/**
 * Prices one record's tokens.
 *
 * `reasoningTokens` is intentionally not charged separately: it is already
 * counted inside `outputTokens`.
 */
export function priceUsage(
  table: RateTable,
  model: string,
  totals: UsageTokenTotals,
  reportedCostUsd: number | null,
  overrides?: RateTable,
  detail?: PricingDetail,
): PricedUsage {
  const override = overrides?.get(model.trim());
  if (override === undefined && reportedCostUsd !== null && Number.isFinite(reportedCostUsd)) {
    return { costUsd: reportedCostUsd, costSource: "providerReported" };
  }

  const rate = override ?? lookupRate(table, model);
  if (rate === null) return { costUsd: 0, costSource: "unpriced" };

  const { tier, multiple } = effectiveRates(rate, totals, detail);
  const oneHourWrites = Math.min(totals.cacheCreationTokens, detail?.cacheCreation1hTokens ?? 0);
  const costUsd =
    multiple *
    (totals.uncachedInputTokens * tier.inputCostPerToken +
      totals.cachedInputTokens * tier.cacheReadCostPerToken +
      (totals.cacheCreationTokens - oneHourWrites) * tier.cacheCreationCostPerToken +
      oneHourWrites * tier.cacheCreation1hCostPerToken +
      totals.outputTokens * tier.outputCostPerToken);

  return { costUsd, costSource: "modelPriced" };
}

/**
 * What the cached input would have cost at full input rates, minus what it
 * actually cost. Drives the "cache savings" figure.
 */
export function cacheSavingsUsd(
  table: RateTable,
  model: string,
  totals: UsageTokenTotals,
  overrides?: RateTable,
  detail?: PricingDetail,
): number {
  const rate = overrides?.get(model.trim()) ?? lookupRate(table, model);
  if (rate === null) return 0;
  const { tier, multiple } = effectiveRates(rate, totals, detail);
  return multiple * totals.cachedInputTokens * (tier.inputCostPerToken - tier.cacheReadCostPerToken);
}
