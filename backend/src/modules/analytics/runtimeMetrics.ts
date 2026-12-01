import { prisma } from '../../db/prisma.js';

/**
 * The Phase 0 exit gate, measured: over a window, are model calls costed and
 * traced, and do retried pipeline runs resume instead of restarting from
 * stage 1? Also total spend, by purpose and per completed run.
 */
export const runtimeMetrics = async (days = 7) => {
  const since = new Date(Date.now() - days * 86400000);

  const [calls] = await prisma.$queryRaw<Array<{
    total: bigint; ok: bigint; costed: bigint; traced: bigint; costUsd: number | null;
    inputTokens: bigint | null; outputTokens: bigint | null; searches: bigint | null;
  }>>`
    SELECT count(*) AS total,
           count(*) FILTER (WHERE ok) AS ok,
           count(*) FILTER (WHERE ok AND "costUsd" IS NOT NULL) AS costed,
           count(*) FILTER (WHERE "traceId" IS NOT NULL) AS traced,
           sum("costUsd") AS "costUsd",
           sum("inputTokens") AS "inputTokens",
           sum(coalesce("outputTokens", 0) + coalesce("thoughtsTokens", 0)) AS "outputTokens",
           sum("searchQueries") AS searches
    FROM model_calls WHERE "createdAt" >= ${since}`;

  const byPurpose = await prisma.$queryRaw<Array<{ purpose: string; calls: bigint; costUsd: number | null; avgMs: number }>>`
    SELECT purpose, count(*) AS calls, sum("costUsd") AS "costUsd", avg("durationMs")::float AS "avgMs"
    FROM model_calls WHERE "createdAt" >= ${since} GROUP BY purpose ORDER BY sum("costUsd") DESC NULLS LAST`;

  // Retried runs: a job with more than one attempt that recorded stages.
  // A restart from stage 1 = qualification ran (not resumed) in two attempts.
  const [runs] = await prisma.$queryRaw<Array<{ retriedJobs: bigint; restartsFromStage1: bigint; resumedStages: bigint }>>`
    WITH stage_runs AS (
      SELECT split_part(metadata->>'runId', ':', 1) AS job,
             split_part(metadata->>'runId', ':', 2) AS attempt,
             metadata->>'stage' AS stage,
             (metadata ? 'resumedFromAttempt') AS resumed
      FROM lead_memory_items
      WHERE "eventType" = 'AGENT_STAGE' AND metadata->>'status' = 'COMPLETED' AND "timestamp" >= ${since}
        -- Only runs under the step journal: earlier runs could not resume.
        AND split_part(metadata->>'runId', ':', 1) IN (SELECT DISTINCT "jobId" FROM step_journal)
    )
    SELECT
      (SELECT count(*) FROM (SELECT job FROM stage_runs GROUP BY job HAVING count(DISTINCT attempt) > 1) j) AS "retriedJobs",
      (SELECT count(*) FROM (SELECT job FROM stage_runs WHERE stage = 'ICP qualification' AND NOT resumed GROUP BY job HAVING count(DISTINCT attempt) > 1) r) AS "restartsFromStage1",
      (SELECT count(*) FROM stage_runs WHERE resumed) AS "resumedStages"`;

  const [perRun] = await prisma.$queryRaw<Array<{ runs: bigint; avgCostUsd: number | null; maxCostUsd: number | null }>>`
    SELECT count(*) AS runs, avg(cost) AS "avgCostUsd", max(cost) AS "maxCostUsd"
    FROM (SELECT "jobId", sum("costUsd") AS cost FROM model_calls WHERE "createdAt" >= ${since} AND "jobId" IS NOT NULL GROUP BY "jobId") t`;

  const n = (v: bigint | number | null | undefined) => Number(v ?? 0);
  const share = (part: number, whole: number) => (whole === 0 ? null : Number((part / whole).toFixed(4)));
  const costedShare = share(n(calls.costed), n(calls.ok));
  const tracedShare = share(n(calls.traced), n(calls.total));
  return {
    windowDays: days,
    gate: {
      // Phase 0 exit gate: no restarts from stage 1; every call costed and traced.
      restartsFromStage1: n(runs.restartsFromStage1),
      costedShare,
      tracedShare,
      met: n(runs.restartsFromStage1) === 0 && costedShare === 1 && tracedShare === 1,
    },
    modelCalls: {
      total: n(calls.total), ok: n(calls.ok), costed: n(calls.costed), traced: n(calls.traced),
      costUsd: calls.costUsd === null ? 0 : Number(Number(calls.costUsd).toFixed(6)),
      inputTokens: n(calls.inputTokens), outputTokens: n(calls.outputTokens), groundedSearches: n(calls.searches),
      byPurpose: byPurpose.map((p) => ({ purpose: p.purpose, calls: n(p.calls), costUsd: p.costUsd === null ? null : Number(Number(p.costUsd).toFixed(6)), avgMs: Math.round(p.avgMs) })),
    },
    runs: {
      costedRuns: n(perRun.runs),
      avgCostUsd: perRun.avgCostUsd === null ? null : Number(Number(perRun.avgCostUsd).toFixed(6)),
      maxCostUsd: perRun.maxCostUsd === null ? null : Number(Number(perRun.maxCostUsd).toFixed(6)),
      retriedJobs: n(runs.retriedJobs),
      resumedStages: n(runs.resumedStages),
    },
  };
};
