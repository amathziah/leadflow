import { prisma } from '../src/db/prisma.js';
import { IcpService } from '../src/modules/icp/icpService.js';
import { QualificationService } from '../src/modules/leads/qualificationService.js';
import { claimsToCheck, VERIFIER_VERSION, type ClaimCheck } from '../src/modules/outreach/claimVerifier.js';
import { resolveVerifierFacts, verifyClaims } from '../src/modules/outreach/claimVerifierService.js';
import type { DraftFact, DraftSentence } from '../src/modules/outreach/draftClaims.js';
import { hasUsableGeminiKey } from '../src/modules/research/llmClient.js';
import { pct } from './lib/metrics.js';

/**
 * Replays cases people have already decided, on the workspace's own leads, and
 * compares the current rules and verifier with that decision and with what the
 * system said at the time. Changes nothing.
 *
 * - Fit: checked stops (right or wrong) and hand-made fit decisions.
 * - Claims: drafts approved without an edit, or rejected for a false claim.
 *
 * Run: npm run evals:replay            (rules only, no model call)
 *      npm run evals:replay -- --claims (also the verifier; one model call per draft)
 */
const MAX_DRAFTS = 50;
const share = (n: number, d: number) => `${pct(d ? n / d : null)} (${n}/${d})`;

const replayFit = async (): Promise<boolean> => {
  const icp = await IcpService.getActiveIcp();
  if (!icp) { console.log('Fit: no ICP yet.'); return true; }
  const [checks, leads] = await Promise.all([
    prisma.stopCheck.findMany({ where: { verdict: { not: null } }, orderBy: { decidedAt: 'asc' } }),
    prisma.lead.findMany({ include: { company: true } }),
  ]);
  const byId = new Map(leads.map((l) => [l.id, l]));
  const wanted = new Map<string, boolean>();
  for (const c of checks) wanted.set(c.leadId, c.verdict === 'WRONG');
  for (const l of leads) {
    const decision = (l.metadata as any)?.fitOverride?.decision;
    if (decision) wanted.set(l.id, decision === 'QUALIFIED');
  }
  const estimates = await QualificationService.estimatedFields(leads.flatMap((l) => (l.companyId ? [l.companyId] : [])));

  let agree = 0;
  let asked = 0;
  const wrong: string[] = [];
  for (const [id, fits] of wanted) {
    const lead = byId.get(id);
    if (!lead?.company) continue;
    // The rules alone, without the decision being compared against.
    const { fitOverride: _ignored, ...metadata } = ((lead.metadata as Record<string, any>) ?? {});
    const { outcome } = QualificationService.assess({ ...lead, metadata }, icp, estimates.get(lead.company.id));
    if (outcome === 'FIT_REVIEW') asked++;
    else if ((outcome === 'QUALIFIED') === fits) agree++;
    else wrong.push(`${lead.companyName}: a person said ${fits ? 'a fit' : 'not a fit'}, rules v${icp.rulesVersion} say ${outcome}`);
  }
  const total = agree + asked + wrong.length;
  console.log(`Fit, rules v${icp.rulesVersion}: ${total} decided leads. Agrees ${share(agree, total)}, asks a person ${share(asked, total)}, disagrees ${share(wrong.length, total)}.`);
  wrong.forEach((w) => console.log(`  x ${w}`));
  return true;
};

const replayClaims = async (): Promise<boolean> => {
  if (!hasUsableGeminiKey()) { console.log('Claims: SKIPPED, GEMINI_API_KEY is not configured.'); return true; }
  const drafts = await prisma.outreachMessage.findMany({
    where: {
      decidedAt: { not: null }, generatedBy: 'llm',
      OR: [{ rejectionReason: { in: ['FACTUALLY_WRONG', 'UNSUPPORTED_CLAIM'] } }, { state: { in: ['APPROVED', 'SENT'] }, edited: false }],
    },
    orderBy: { decidedAt: 'desc' },
    take: MAX_DRAFTS,
  });
  const flags = (checks: ClaimCheck[]) => checks.some((c) => c.verdict === 'UNSUPPORTED' || c.verdict === 'CONTRADICTED');
  let before = 0;
  let now = 0;
  let compared = 0;
  const missed: string[] = [];
  for (const draft of drafts) {
    const sentences = (Array.isArray(draft.claims) ? draft.claims : []) as unknown as DraftSentence[];
    const facts = (Array.isArray(draft.facts) ? draft.facts : []) as unknown as DraftFact[];
    const claims = claimsToCheck(sentences);
    if (!claims.length || !draft.claimChecks) continue;
    // Judged as of the day it was written, or every old draft would look stale.
    const result = await verifyClaims(claims, await resolveVerifierFacts(facts), draft.createdAt);
    if (result.error) { console.error(`Claims: INCOMPLETE after ${compared} drafts, the model did not answer: ${result.error}`); return false; }
    const bad = draft.state === 'REJECTED';
    const old = flags(draft.claimChecks as unknown as ClaimCheck[]);
    const current = flags(result.checks);
    compared++;
    if (old === bad) before++;
    if (current === bad) now++;
    if (bad && !current) missed.push(draft.id);
  }
  console.log(`Claims, ${VERIFIER_VERSION}: ${compared} decided drafts. Agrees with the reviewer ${share(now, compared)}; the verdicts stored at the time agreed ${share(before, compared)}.`);
  missed.forEach((id) => console.log(`  x draft ${id} was rejected for a false claim and still passes`));
  return now >= before;
};

const main = async () => {
  const ok = [await replayFit(), process.argv.includes('--claims') ? await replayClaims() : true].every(Boolean);
  if (!ok) { console.error('\nFAIL: worse than the version it replaces, or not completed.'); process.exitCode = 1; }
};

main()
  .catch((err) => { console.error('Replay crashed:', err); process.exitCode = 1; })
  .finally(() => prisma.$disconnect());
