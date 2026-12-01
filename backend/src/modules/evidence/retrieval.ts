/**
 * Hybrid retrieval rules (Phase 1, pure).
 *
 * Keyword search finds names, numbers and exact phrases ("Series C",
 * "$40M"); embeddings find paraphrases ("raised money", "new office in
 * London"). Each ranks a company's passages; the two rankings are fused with
 * reciprocal rank fusion, which needs no score calibration between them.
 *
 * Each passage is embedded with a short header saying where it comes from,
 * so a bare passage such as "We are hiring across all teams" still carries
 * the company, the kind of page and its date.
 */

const SOURCE_LABELS: Record<string, string> = {
  COMPANY_WEBSITE: 'company page',
  NEWS: 'news',
  PRESS_RELEASE: 'press release',
  JOB_POSTING: 'careers page',
  OTHER: 'page',
};

export const contextHeader = (doc: {
  companyName: string;
  url: string;
  title: string | null;
  sourceType: string;
  publisher: string | null;
  publishedAt: Date | null;
}): string => {
  let path = doc.url;
  try {
    const u = new URL(doc.url);
    path = `${u.host}${u.pathname === '/' ? '' : u.pathname.replace(/\/$/, '')}`;
  } catch {
    /* keep the raw URL */
  }
  const kind = doc.publisher ? `news (${doc.publisher})` : SOURCE_LABELS[doc.sourceType] ?? 'page';
  return [
    `${doc.companyName} — ${kind}`,
    doc.title ? doc.title.replace(/\s+/g, ' ').slice(0, 160) : null,
    path.slice(0, 160),
    doc.publishedAt ? `published ${doc.publishedAt.toISOString().slice(0, 10)}` : null,
  ].filter(Boolean).join(' · ');
};

/** Cosine similarity of unit-length vectors (a dot product). */
export const similarity = (a: number[], b: number[]): number => {
  let dot = 0;
  for (let i = 0; i < Math.min(a.length, b.length); i++) dot += a[i] * b[i];
  return dot;
};

/** Standard RRF constant: dampens the advantage of the very top ranks. */
export const RRF_K = 60;

/**
 * Fuse rankings (each a list of ids, best first) into one, best first.
 * Score = Σ 1 / (k + rank). Ties go to the more recent passage.
 */
export const fuseRankings = (rankings: string[][], recency: Map<string, number> = new Map(), k = RRF_K): Array<{ id: string; score: number }> => {
  const scores = new Map<string, number>();
  for (const ranking of rankings) {
    ranking.forEach((id, i) => scores.set(id, (scores.get(id) ?? 0) + 1 / (k + i + 1)));
  }
  return [...scores]
    .map(([id, score]) => ({ id, score }))
    .sort((a, b) => b.score - a.score || (recency.get(b.id) ?? 0) - (recency.get(a.id) ?? 0));
};

/** Ids of the `limit` passages most similar to a query vector, best first. */
export const nearest = (query: number[], passages: Array<{ id: string; embedding: number[] }>, limit: number, floor = 0.3): string[] =>
  passages
    .filter((p) => p.embedding.length === query.length)
    .map((p) => ({ id: p.id, score: similarity(query, p.embedding) }))
    .filter((p) => p.score >= floor)
    .sort((a, b) => b.score - a.score)
    .slice(0, limit)
    .map((p) => p.id);
