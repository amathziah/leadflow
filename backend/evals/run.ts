import fs from 'fs';
import path from 'path';
import { runQualificationEval } from './qualificationEval.js';
import { runOutreachQualityEval } from './outreachQualityEval.js';
import { QUALIFICATION_CASES, EVAL_ICP, type QualificationCase } from './datasets/qualification.js';
import { EXTENDED_QUALIFICATION_CASES } from './datasets/qualificationExtended.js';
import { num, pct } from './lib/metrics.js';
import { submit } from './lib/baseline.js';
import { OUTREACH_PROMPT_VERSION } from '../src/modules/outreach/reviewMetrics.js';
import { MODELS } from '../src/modules/research/llmClient.js';

/**
 * Evaluation entry point.
 *
 * Tier 1 (qualification) is pure and always runs — no DB, no network, no key.
 * Tier 2 (outreach quality) needs a database and a real API key, and reports
 * itself as skipped when those are absent rather than emitting a stand-in
 * number. The process exits non-zero when Tier 1 regresses, so CI fails loudly.
 */

const REPORT_PATH = path.join(process.cwd(), 'evals', 'REPORT.md');

// Tier 1 is deterministic, so anything below a clean sweep is a regression.
const QUALIFICATION_F1_FLOOR = 1.0;

interface Suite {
  name: string;
  description: string;
  cases: QualificationCase[];
}

/**
 * The baseline suite is frozen: it is the dataset behind the published
 * 20-case result and must keep meaning the same thing. Growth happens in the
 * extended suite, and the combined row is what CI ultimately guards.
 */
const SUITES: Suite[] = [
  {
    name: 'Baseline',
    description: 'Frozen original set; the published 20-case result.',
    cases: QUALIFICATION_CASES,
  },
  {
    name: 'Extended',
    description: 'Real-world label variants and adversarial near-misses.',
    cases: EXTENDED_QUALIFICATION_CASES,
  },
  {
    name: 'Combined',
    description: 'Both sets together.',
    cases: [...QUALIFICATION_CASES, ...EXTENDED_QUALIFICATION_CASES],
  },
];

const adversarialCount = (cases: QualificationCase[]) => cases.filter((c) => c.id.startsWith('adv-')).length;

type SuiteResult = { suite: Suite; result: ReturnType<typeof runQualificationEval> };

const main = async () => {
  console.log('LeadFlow evaluation suite');
  console.log('='.repeat(60));

  // --- Tier 1 -------------------------------------------------------------
  console.log('\n[Tier 1] Deterministic ICP qualification (no DB, no API key)');
  const results: SuiteResult[] = SUITES.map((suite) => ({ suite, result: runQualificationEval(suite.cases) }));

  for (const { suite, result } of results) {
    const q = result.metrics;
    console.log(`\n  ${suite.name} (${q.total} cases, ${adversarialCount(suite.cases)} adversarial)`);
    console.log(`    accuracy   : ${pct(q.accuracy)}`);
    console.log(`    precision  : ${pct(q.precision)}`);
    console.log(`    recall     : ${pct(q.recall)}`);
    console.log(`    F1         : ${num(q.f1)}`);
    console.log(
      `    confusion  : TP=${q.confusion.truePositives} TN=${q.confusion.trueNegatives} ` +
        `FP=${q.confusion.falsePositives} FN=${q.confusion.falseNegatives}`
    );
    console.log(
      `    latency    : p50=${num(result.latencyMs.p50, 4)}ms ` +
        `p90=${num(result.latencyMs.p90, 4)}ms p99=${num(result.latencyMs.p99, 4)}ms`
    );
    for (const f of result.failures) {
      console.log(`    FAIL ${f.id}: expected ${f.expected}, got ${f.actual}`);
      console.log(`         ${f.rationale}`);
      console.log(`         engine said: ${f.reasons.join('; ')}`);
    }
  }

  // --- Tier 2 -------------------------------------------------------------
  console.log('\n[Tier 2] Generated outreach quality (needs DB + GEMINI_API_KEY)');
  const outreach = await runOutreachQualityEval();

  if (outreach.skipped) {
    console.log(`  SKIPPED: ${outreach.skipReason}`);
  } else {
    console.log(`  drafts produced    : ${outreach.sampleSize}`);
    console.log(`  deterministic fallback: ${pct(outreach.fallbackRate)}`);
    if (outreach.fallbackReasons.length > 0) {
      for (const reason of outreach.fallbackReasons) {
        console.log(`    ! ${reason.slice(0, 160)}`);
      }
    }
    console.log(`  --- model output only (n=${outreach.llmSampleSize}) ---`);
    console.log(`  signal grounding   : ${pct(outreach.groundingRate)}`);
    console.log(`  fluff rate         : ${pct(outreach.fluffRate)}`);
    console.log(`  placeholder leak   : ${pct(outreach.placeholderRate)}`);
    console.log(`  hard failures      : ${pct(outreach.generationFailureRate)}`);
    console.log(`  mean word count    : ${num(outreach.meanWordCount, 1)}`);
    console.log(`  claims citing a fact: ${pct(outreach.citationCoverage)}`);
  }

  writeReport(results, outreach);
  console.log(`\nReport written to ${path.relative(process.cwd(), REPORT_PATH)}`);

  const regressed = results.filter(({ result }) => (result.metrics.f1 ?? 0) < QUALIFICATION_F1_FLOOR);
  if (regressed.length > 0) {
    for (const { suite, result } of regressed) {
      console.error(
        `\nFAIL: ${suite.name} qualification F1 ${num(result.metrics.f1)} is below the ${QUALIFICATION_F1_FLOOR} floor.`
      );
    }
    process.exit(1);
  }

  // Tier 2 counts only when the model wrote every draft; a run on templates measures nothing.
  if (!outreach.skipped && outreach.fallbackRate === 0 && outreach.llmSampleSize > 0) {
    const worse = submit('outreach', {
      version: OUTREACH_PROMPT_VERSION, model: MODELS.fast, measuredAt: new Date().toISOString(),
      metrics: {
        groundingRate: outreach.groundingRate ?? 0, citationCoverage: outreach.citationCoverage ?? 0,
        fluffRate: outreach.fluffRate ?? 1, placeholderRate: outreach.placeholderRate ?? 1, generationFailureRate: outreach.generationFailureRate ?? 1,
      },
    });
    if (worse.length) {
      console.error(`\nFAIL: outreach is worse than the accepted version: ${worse.join('; ')}.`);
      process.exit(1);
    }
  }
  console.log('\nPASS');
};

const TIER2_HEADING = '## Tier 2 — Generated outreach quality';
const METHODOLOGY_HEADING = '## Methodology and limitations';
const TIER2_INTRO = 'Requires a database with signal-bearing leads and a real `GEMINI_API_KEY`.';

/**
 * Tier 2 needs a database and a real API key, so most runs (CI included)
 * skip it. A skipped run must not erase the last real measurement: the
 * previous report's Tier 2 section is carried forward, labelled with when it
 * was measured and why this run did not re-measure it.
 */
const previousTier2 = (): { body: string; measuredAt: string } | null => {
  if (!fs.existsSync(REPORT_PATH)) return null;
  const previous = fs.readFileSync(REPORT_PATH, 'utf8');
  const start = previous.indexOf(TIER2_HEADING);
  const end = previous.indexOf(METHODOLOGY_HEADING);
  if (start === -1 || end === -1 || end < start) return null;

  let body = previous.slice(start + TIER2_HEADING.length, end).trim();
  // Drop the section intro and any carry-over notice from an earlier run;
  // both are re-added by the writer, so keeping them would stack copies.
  body = body
    .split('\n')
    .filter((line) => line !== TIER2_INTRO && !line.startsWith('> **Carried forward.**'))
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
  if (!body.includes('| Drafts produced |')) return null;

  const measured = body.match(/^_Measured: (.+)_$/m)?.[1];
  const generated = previous.match(/^Generated: (.+)$/m)?.[1];
  const measuredAt = measured ?? generated ?? 'an earlier run';
  if (!measured) body = `_Measured: ${measuredAt}_\n\n${body}`;
  return { body, measuredAt };
};

const tier2Section = (outreach: Awaited<ReturnType<typeof runOutreachQualityEval>>, now: string): string => {
  if (outreach.skipped) {
    const carried = previousTier2();
    if (!carried) return `**Skipped.** ${outreach.skipReason}`;
    return [
      `> **Carried forward.** Not re-measured in this run: ${(outreach.skipReason ?? 'no reason given').replace(/\.$/, '')}. ` +
        `The figures below are from the last run that had a database and API key (${carried.measuredAt}).`,
      '',
      carried.body,
    ].join('\n');
  }
  return [
    `_Measured: ${now}_`,
    '',
    '| Metric | Value |',
    '| :--- | :--- |',
    `| Drafts produced | ${outreach.sampleSize} |`,
    `| Fell back to deterministic template | ${pct(outreach.fallbackRate)} |`,
    `| Hard failures | ${pct(outreach.generationFailureRate)} |`,
    '',
    `Quality metrics below cover genuine model output only (n=${outreach.llmSampleSize}).`,
    'Scoring the fallback template would measure a hand-written string rather',
    'than the system generating anything.',
    '',
    '| Metric | Value |',
    '| :--- | :--- |',
    `| Signal grounding rate | ${pct(outreach.groundingRate)} |`,
    `| Fluff rate | ${pct(outreach.fluffRate)} |`,
    `| Placeholder leak rate | ${pct(outreach.placeholderRate)} |`,
    `| Mean word count | ${num(outreach.meanWordCount, 1)} |`,
    `| Claims citing a fact (sentence level) | ${pct(outreach.citationCoverage)} |`,
    outreach.fallbackReasons.length > 0
      ? `\n**Fallback causes observed:**\n${outreach.fallbackReasons.map((r) => `- ${r}`).join('\n')}`
      : '',
  ].join('\n');
};

const writeReport = (results: SuiteResult[], outreach: Awaited<ReturnType<typeof runOutreachQualityEval>>) => {
  const now = new Date().toISOString();
  // Read before writing: the carried-forward Tier 2 section comes from the old file.
  const tier2 = tier2Section(outreach, now);
  const cell = (fn: (r: SuiteResult) => string) => results.map(fn).join(' | ');
  const failures = results.flatMap(({ suite, result }) =>
    result.failures.map((f) => ({ suite: suite.name, ...f }))
  );

  const lines = [
    '# LeadFlow — Evaluation Report',
    '',
    `Generated: ${now}`,
    '',
    'Every number below is computed at run time by `npm run evals`. Metrics that',
    'could not be measured are reported as `n/a` or `skipped`, never estimated.',
    '',
    '## Tier 1 — Deterministic ICP qualification',
    '',
    'Pure function, no database, no network, no API key. Runs in CI on every push.',
    '',
    `- ICP under test: ${EVAL_ICP.name}`,
    ...results.map(
      ({ suite }) =>
        `- **${suite.name}:** ${suite.cases.length} hand-labelled cases ` +
        `(${adversarialCount(suite.cases)} adversarial). ${suite.description}`
    ),
    '',
    `| Metric | ${results.map((r) => r.suite.name).join(' | ')} |`,
    `| :--- | ${results.map(() => ':---').join(' | ')} |`,
    `| Cases | ${cell((r) => String(r.result.metrics.total))} |`,
    `| Adversarial cases | ${cell((r) => String(adversarialCount(r.suite.cases)))} |`,
    `| Accuracy | ${cell((r) => pct(r.result.metrics.accuracy))} |`,
    `| Precision | ${cell((r) => pct(r.result.metrics.precision))} |`,
    `| Recall | ${cell((r) => pct(r.result.metrics.recall))} |`,
    `| F1 | ${cell((r) => num(r.result.metrics.f1))} |`,
    `| True / false positives | ${cell((r) => `${r.result.metrics.confusion.truePositives} / ${r.result.metrics.confusion.falsePositives}`)} |`,
    `| True / false negatives | ${cell((r) => `${r.result.metrics.confusion.trueNegatives} / ${r.result.metrics.confusion.falseNegatives}`)} |`,
    `| Latency p50 | ${cell((r) => `${num(r.result.latencyMs.p50, 4)}ms`)} |`,
    `| Latency p90 | ${cell((r) => `${num(r.result.latencyMs.p90, 4)}ms`)} |`,
    `| Latency p99 | ${cell((r) => `${num(r.result.latencyMs.p99, 4)}ms`)} |`,
    '',
    'Latency is one cold, single-threaded pass per case, so p99 is close to the',
    'slowest call and varies by machine and by run.',
    '',
    failures.length === 0
      ? '_No failing cases._'
      : [
          `### ${failures.length} failing case(s)`,
          '',
          ...failures.flatMap((f) => [
            `- **${f.suite} / ${f.id}** — expected \`${f.expected}\`, got \`${f.actual}\``,
            `  - ${f.rationale}`,
            `  - Engine reasoning: ${f.reasons.join('; ')}`,
          ]),
        ].join('\n'),
    '',
    TIER2_HEADING,
    '',
    TIER2_INTRO,
    '',
    tier2,
    '',
    METHODOLOGY_HEADING,
    '',
    '- **Labels are human judgements.** Tier 1 labels say what a careful reviewer',
    '  would decide for the pinned ICP, not what the implementation returns. Each',
    '  suite was labelled before it was run, and is meant to be able to fail.',
    '- **Baseline history.** On its first run the baseline suite surfaced four',
    '  precision defects (substring industry matching, substring role matching,',
    '  and blank country/role auto-passing), taking precision from 0.64 to 1.00.',
    '- **Extended history.** Run against the engine as it stood, the extended',
    '  suite scored 60.9% accuracy, 72.7% precision and 43.2% recall (27 of 69',
    '  cases wrong). The causes: punctuation breaking matches ("Co-Founder",',
    '  "U.S."), missing title and country synonyms ("Vice President of Finance",',
    '  "AU", "Scotland"), a substring blocklist that read "International" as',
    '  "intern", past and advisory titles accepted ("Former CFO", "Advisor to the',
    '  CEO", "Product Owner"), and an over-broad narrower-label rule that accepted',
    '  bare "Infrastructure" and "B2B". All were fixed in the engine, not by',
    '  relabelling.',
    '- **Latency history.** The original engine measured 0.22 ms p99 on the',
    '  baseline suite. The extended-suite fixes added title, country and label',
    '  handling, and first measured about 0.6 ms because they compiled a regex',
    '  per phrase test. Replacing those with plain string matching brought the',
    '  cold baseline p99 to roughly 0.25-0.45 ms on the same machine; nearly all',
    '  of it is the very first call compiling the larger matcher. Warm calls are',
    '  well under 0.05 ms.',
    '- **Small dataset.** Both suites are author-written cases. They guard',
    '  against regressions in rules this codebase owns; they are not a claim about',
    '  real-world lead quality.',
    '- **Grounding is lexical.** Tier 2 checks that generated copy reuses',
    '  distinctive terms from the signals it was given. That detects copy which',
    '  ignores its evidence; it does not verify the claims are true.',
    '- **No model-quality claim.** None of these numbers measure the underlying',
    '  LLM. They measure this system: its rules, its prompts, its plumbing.',
    '',
  ];

  fs.mkdirSync(path.dirname(REPORT_PATH), { recursive: true });
  fs.writeFileSync(REPORT_PATH, lines.join('\n'), 'utf8');
};

main()
  .catch((err) => {
    console.error('Evaluation suite crashed:', err);
    process.exit(1);
  })
  .finally(async () => {
    const { prisma } = await import('../src/db/prisma.js');
    await prisma.$disconnect().catch(() => {});
  });
