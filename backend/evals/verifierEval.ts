import fs from 'fs';
import path from 'path';
import { verifyClaims } from '../src/modules/outreach/claimVerifierService.js';
import { VERIFIER_VERSION, type ClaimCheck, type ClaimToCheck, type VerifierFact } from '../src/modules/outreach/claimVerifier.js';
import { hasUsableGeminiKey, MODELS } from '../src/modules/research/llmClient.js';
import { VERIFIER_CASES, VERIFIER_EVAL_TODAY, type Label, type VerifierCase } from './datasets/claimVerification.js';
import { submit } from './lib/baseline.js';
import { pct } from './lib/metrics.js';

/**
 * Claim verifier evaluation (G3, piece 5). Needs a real GEMINI_API_KEY; no
 * database. Claims are checked five at a time, each from a different
 * company, the way a draft's claims are checked in one call.
 *
 * Targets: >= 90% agreement with the labels; false "supported" <= 2%, where
 * false "supported" = claims labelled UNSUPPORTED or CONTRADICTED that the
 * verifier passed as SUPPORTED, over all such claims.
 *
 * Run: npm run evals:verifier
 */

const REPORT_PATH = path.join(process.cwd(), 'evals', 'VERIFIER-REPORT.md');
const BATCH_SIZE = 5;
const CONCURRENCY = 3;
const TARGET_AGREEMENT = 0.9;
const TARGET_FALSE_SUPPORTED = 0.02;

/** Deterministic shuffle, so batches are the same every run. */
const shuffle = <T>(items: T[], seed = 7) => {
  const out = [...items];
  let s = seed;
  const rand = () => ((s = (s * 1103515245 + 12345) % 2 ** 31) / 2 ** 31);
  for (let i = out.length - 1; i > 0; i--) {
    const j = Math.floor(rand() * (i + 1));
    [out[i], out[j]] = [out[j], out[i]];
  }
  return out;
};

/** Batches of claims from different scenarios. */
const makeBatches = (cases: VerifierCase[]) => {
  const pending = shuffle(cases);
  const batches: VerifierCase[][] = [];
  while (pending.length > 0) {
    const batch: VerifierCase[] = [];
    for (let i = 0; i < pending.length && batch.length < BATCH_SIZE; ) {
      if (batch.some((c) => c.scenario === pending[i].scenario)) i++;
      else batch.push(...pending.splice(i, 1));
    }
    batches.push(batch);
  }
  return batches;
};

const runBatch = async (batch: VerifierCase[]) => {
  const prefix = (c: VerifierCase, id: string) => `${c.scenario.toUpperCase()}${id}`;
  const facts = new Map<string, VerifierFact>();
  for (const c of batch) for (const f of c.facts) facts.set(prefix(c, f.id), { id: prefix(c, f.id), kind: f.kind, text: f.text });
  const claims: ClaimToCheck[] = batch.map((c, index) => ({ index, text: c.claim, factIds: c.factIds.map((id) => prefix(c, id)) }));
  let result = await verifyClaims(claims, [...facts.values()], VERIFIER_EVAL_TODAY);
  // The model is rate limited per minute: wait it out rather than score a claim nobody checked.
  for (const seconds of [15, 30, 60]) {
    if (!result.error) break;
    await new Promise((resolve) => setTimeout(resolve, seconds * 1000));
    result = await verifyClaims(claims, [...facts.values()], VERIFIER_EVAL_TODAY);
  }
  return batch.map((c, i) => ({ case: c, check: result.checks[i], error: result.error }));
};

type Outcome = Awaited<ReturnType<typeof runBatch>>[number];

const ratio = (n: number, d: number) => (d === 0 ? null : n / d);

const score = (outcomes: Outcome[], verdictOf: (o: Outcome) => string) => {
  const agree = outcomes.filter((o) => verdictOf(o) === o.case.label).length;
  const notSupported = outcomes.filter((o) => o.case.label !== 'SUPPORTED');
  const saidSupported = outcomes.filter((o) => verdictOf(o) === 'SUPPORTED');
  return {
    agreement: ratio(agree, outcomes.length),
    /** Supported vs not: the split that decides whether a claim needs attention. */
    binaryAgreement: ratio(outcomes.filter((o) => (verdictOf(o) === 'SUPPORTED') === (o.case.label === 'SUPPORTED')).length, outcomes.length),
    falseSupported: ratio(notSupported.filter((o) => verdictOf(o) === 'SUPPORTED').length, notSupported.length),
    supportedPrecision: ratio(saidSupported.filter((o) => o.case.label === 'SUPPORTED').length, saidSupported.length),
    falseSupportedCount: notSupported.filter((o) => verdictOf(o) === 'SUPPORTED').length,
    notSupportedCount: notSupported.length,
  };
};

/** What the model alone said: before the number rule turned a SUPPORTED into UNSUPPORTED. */
const modelOnly = (o: Outcome) =>
  o.check.decidedBy === 'rule' && o.check.reason.startsWith('number ') ? 'SUPPORTED' : o.check.verdict;

const main = async () => {
  if (!hasUsableGeminiKey()) {
    console.log('SKIPPED: GEMINI_API_KEY is not configured; the verifier cannot run.');
    return;
  }
  const batches = makeBatches(VERIFIER_CASES);
  console.log(`Claim verifier eval: ${VERIFIER_CASES.length} pairs in ${batches.length} calls (${MODELS.deep}, ${VERIFIER_VERSION})`);

  const started = Date.now();
  let gaveUp: string | undefined;
  const outcomes: Outcome[] = [];
  let next = 0;
  await Promise.all(
    Array.from({ length: CONCURRENCY }, async () => {
      while (next < batches.length && !gaveUp) {
        const batch = batches[next++];
        const answered = await runBatch(batch);
        gaveUp ??= answered.find((o) => o.error)?.error;
        outcomes.push(...answered);
        process.stdout.write('.');
      }
    })
  );
  const seconds = (Date.now() - started) / 1000;
  // Claims nobody judged are not a result: report nothing, and keep the last real one.
  if (gaveUp) {
    console.error(`\n\nINCOMPLETE: the model stopped answering (${gaveUp}). No report was written.`);
    process.exit(1);
  }
  outcomes.sort((a, b) => a.case.id.localeCompare(b.case.id, undefined, { numeric: true }));

  const full = score(outcomes, (o) => o.check.verdict);
  const model = score(outcomes, modelOnly);
  const labels: Label[] = ['SUPPORTED', 'UNSUPPORTED', 'CONTRADICTED'];
  const predicted = [...labels, 'UNCHECKED'];
  const confusion = labels.map((l) => predicted.map((p) => outcomes.filter((o) => o.case.label === l && o.check.verdict === p).length));
  const byDecider = (d: ClaimCheck['decidedBy']) => outcomes.filter((o) => o.check.decidedBy === d);
  const ruleOverrides = outcomes.filter((o) => o.check.decidedBy === 'rule' && o.check.reason.startsWith('number '));
  const disagreements = outcomes.filter((o) => o.check.verdict !== o.case.label);
  const errors = [...new Set(outcomes.map((o) => o.error).filter(Boolean))];
  const meets = (full.agreement ?? 0) >= TARGET_AGREEMENT && (full.falseSupported ?? 1) <= TARGET_FALSE_SUPPORTED;

  console.log(`\n\n  agreement        : ${pct(full.agreement)} (target >= ${pct(TARGET_AGREEMENT)})`);
  console.log(`  supported vs not : ${pct(full.binaryAgreement)}`);
  console.log(`  false supported  : ${pct(full.falseSupported)} = ${full.falseSupportedCount}/${full.notSupportedCount} (target <= ${pct(TARGET_FALSE_SUPPORTED)})`);
  console.log(`  model only       : agreement ${pct(model.agreement)}, false supported ${pct(model.falseSupported)}`);
  console.log(`  unchecked        : ${byDecider('none').length}`);
  console.log(`  ${meets ? 'MEETS' : 'MISSES'} the G3 targets; ${seconds.toFixed(1)} s`);
  for (const o of disagreements) console.log(`  x ${o.case.id} label ${o.case.label}, got ${o.check.verdict} (${o.check.decidedBy}): ${o.check.reason}`);

  const now = new Date().toISOString();
  const lines = [
    '# LeadFlow — Claim Verifier Evaluation',
    '',
    `Generated: ${now} · \`npm run evals:verifier\` · model \`${MODELS.deep}\` · \`${VERIFIER_VERSION}\``,
    '',
    `${VERIFIER_CASES.length} claim–source pairs (\`evals/datasets/claimVerification.ts\`): 40 fictional companies,`,
    '5 claims each, labelled SUPPORTED / UNSUPPORTED / CONTRADICTED against the cited',
    `sources only, as of ${VERIFIER_EVAL_TODAY.toISOString().slice(0, 10)}. Claims are checked ${BATCH_SIZE} per call, each from a`,
    `different company, as a draft's claims are (${batches.length} calls, ${seconds.toFixed(0)} s).`,
    '',
    '## Result',
    '',
    '| Metric | Verifier (model + rules) | Model alone | Target |',
    '| :--- | :--- | :--- | :--- |',
    `| Agreement with labels | ${pct(full.agreement)} | ${pct(model.agreement)} | ≥ ${pct(TARGET_AGREEMENT)} |`,
    `| Agreement, supported vs not supported | ${pct(full.binaryAgreement)} | ${pct(model.binaryAgreement)} | |`,
    `| False "supported" (not-supported claims passed) | ${pct(full.falseSupported)} (${full.falseSupportedCount}/${full.notSupportedCount}) | ${pct(model.falseSupported)} (${model.falseSupportedCount}/${model.notSupportedCount}) | ≤ ${pct(TARGET_FALSE_SUPPORTED)} |`,
    `| Share of "supported" verdicts that were wrong | ${pct(full.supportedPrecision === null ? null : 1 - full.supportedPrecision)} | ${pct(model.supportedPrecision === null ? null : 1 - model.supportedPrecision)} | |`,
    `| Left unchecked (no verdict) | ${byDecider('none').length} | | 0 |`,
    '',
    `**${meets ? 'Meets' : 'Misses'} both targets.** "Model alone" undoes the number rule, to show what it adds.`,
    '',
    '### Confusion (rows: label, columns: verdict)',
    '',
    `| | ${predicted.join(' | ')} |`,
    `| :--- | ${predicted.map(() => ':---').join(' | ')} |`,
    ...labels.map((l, i) => `| ${l} (${outcomes.filter((o) => o.case.label === l).length}) | ${confusion[i].join(' | ')} |`),
    '',
    `Decided by rules without the model: ${byDecider('rule').length - ruleOverrides.length} (uncited, or only a hypothesis). ` +
      `Model "supported" turned to "unsupported" by the number rule: ${ruleOverrides.length}.`,
    errors.length ? `\nModel errors: ${errors.join('; ')}` : '',
    '',
    `## Disagreements (${disagreements.length})`,
    '',
    disagreements.length === 0
      ? '_None._'
      : ['| Case | Claim | Label | Verdict | Reason given |', '| :--- | :--- | :--- | :--- | :--- |',
          ...disagreements.map((o) => `| ${o.case.id} | ${o.case.claim.replace(/\|/g, '\\|')} | ${o.case.label} | ${o.check.verdict} (${o.check.decidedBy}) | ${o.check.reason.replace(/\|/g, '\\|')} |`)].join('\n'),
    '',
    '## Limitations',
    '',
    '- **Author-labelled.** The labels were written with the dataset, not by an',
    '  independent second labeller, so agreement measures consistency with one',
    '  careful reading. Real reviewer labels from the review screen should replace',
    '  or extend them.',
    '- **Fictional, short sources.** Real pages are longer and messier; the',
    '  verifier sees the stored excerpt, which can omit context.',
    '- **One run.** The model is called at temperature 0, but results can still',
    '  vary between runs and model versions; re-run before relying on a number.',
    '- **A verdict checks the source, not the world.** SUPPORTED means the cited',
    '  text says it, not that the text is true or about the right company.',
    '',
  ];
  fs.writeFileSync(REPORT_PATH, lines.join('\n'), 'utf8');
  console.log(`\nReport written to ${path.relative(process.cwd(), REPORT_PATH)}`);

  const worse = submit('verifier', {
    version: VERIFIER_VERSION, model: MODELS.deep, measuredAt: now,
    metrics: { agreement: full.agreement ?? 0, falseSupported: full.falseSupported ?? 1 },
  });
  if (!meets || worse.length) {
    console.error(`\nFAIL: ${worse.length ? `worse than the accepted version: ${worse.join('; ')}` : 'misses the targets'}.`);
    process.exit(1);
  }
  console.log('PASS: recorded in evals/baseline.json');
};

main().catch((err) => {
  console.error('Verifier eval crashed:', err);
  process.exit(1);
});
