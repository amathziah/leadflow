import { MODELS } from '../src/modules/research/llmClient.js';
import { VERIFIER_VERSION } from '../src/modules/outreach/claimVerifier.js';
import { OUTREACH_PROMPT_VERSION } from '../src/modules/outreach/reviewMetrics.js';
import { readBaseline, unmeasured } from './lib/baseline.js';

/**
 * Release gate: no prompt or model change ships before its evaluation passed.
 * Reads recorded results only, so it needs no key and no database.
 *
 * Run: npm run evals:gate
 */
const missing = unmeasured(readBaseline(), {
  verifier: { version: VERIFIER_VERSION, model: MODELS.deep },
  outreach: { version: OUTREACH_PROMPT_VERSION, model: MODELS.fast },
});

if (missing.length) {
  console.error(`FAIL: not yet evaluated.\n${missing.map((m) => `  - ${m}`).join('\n')}\n\nRun: npm run evals:verifier (verifier), npm run evals (outreach). A result that is no worse is recorded in evals/baseline.json.`);
  process.exit(1);
}
console.log('PASS: every prompt and model in use has an accepted evaluation.');
