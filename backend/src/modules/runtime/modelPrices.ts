/**
 * Model prices, per million tokens (USD), with the dates they apply and the
 * source they came from. A model with no entry is recorded as "uncosted"
 * (costUsd null), never guessed. Override or extend with MODEL_PRICES_JSON,
 * an array of entries in the same shape, e.g. once Google's official page is
 * checked.
 *
 * Thinking tokens bill as output. Grounded Google searches are priced at the
 * list rate per 1,000 searches; the plan's monthly free allowance is not
 * netted off, so recorded grounding cost is an upper bound.
 */
export interface PriceEntry {
  /** Model name as the API reports it (`modelVersion`), or a prefix ending in `*`. */
  model: string;
  /** Applies from this date (inclusive, UTC) until the next entry for the model. */
  from: string;
  input: number;
  output: number;
  cachedInput?: number;
  /** Per 1,000 grounded searches. */
  searchPer1000?: number;
  source: string;
}

const AGGREGATORS = 'third-party price aggregators (apidog.com, justinmckelvey.com), checked 2026-12-02';

export const DEFAULT_PRICES: PriceEntry[] = [
  // Introductory rate to 31 Dec 2026, then standard rate.
  { model: 'gemini-3.8-flash', from: '2026-01-01', input: 0.75, output: 3.75, cachedInput: 0.075, searchPer1000: 14, source: AGGREGATORS },
  // Embeddings bill on input tokens only.
  { model: 'gemini-embedding-2', from: '2026-01-01', input: 0.2, output: 0, source: 'third-party price aggregators (tokencost.app, openrouter.ai), checked 2026-12-02' },
  { model: 'gemini-3.8-flash', from: '2027-01-01', input: 1.5, output: 7.5, cachedInput: 0.15, searchPer1000: 14, source: AGGREGATORS },
];

const configured = (): PriceEntry[] => {
  const raw = process.env.MODEL_PRICES_JSON;
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
};

const matches = (entry: PriceEntry, model: string) =>
  entry.model.endsWith('*') ? model.startsWith(entry.model.slice(0, -1)) : entry.model === model;

/** The price entry for a model at a moment, or null. Configured entries win over the defaults. */
export const priceFor = (model: string | null | undefined, at: Date = new Date(), table?: PriceEntry[]): PriceEntry | null => {
  if (!model) return null;
  const day = at.toISOString().slice(0, 10);
  const pick = (list: PriceEntry[]) => {
    const candidates = list.filter((e) => matches(e, model) && e.from <= day);
    return candidates.length ? candidates.reduce((best, e) => (e.from > best.from ? e : best)) : null;
  };
  return table ? pick(table) : pick(configured()) ?? pick(DEFAULT_PRICES);
};

export interface Usage {
  inputTokens: number;
  outputTokens: number;
  thoughtsTokens: number;
  cachedTokens: number;
  searchQueries: number;
}

/** Cost in USD, or null when the model has no price. */
export const costOf = (usage: Usage, price: PriceEntry | null): number | null => {
  if (!price) return null;
  const uncached = Math.max(0, usage.inputTokens - usage.cachedTokens);
  const cost =
    (uncached * price.input + usage.cachedTokens * (price.cachedInput ?? price.input) + (usage.outputTokens + usage.thoughtsTokens) * price.output) / 1e6 +
    (usage.searchQueries * (price.searchPer1000 ?? 0)) / 1000;
  return Math.round(cost * 1e8) / 1e8;
};

export const priceVersionOf = (price: PriceEntry | null) => (price ? `${price.model}@${price.from}` : null);
