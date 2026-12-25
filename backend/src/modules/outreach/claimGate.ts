import { claimsToCheck, summarizeChecks, type ClaimCheck, type ClaimToCheck } from './claimVerifier.js';
import type { DraftVerification } from './claimVerifierService.js';
import { MAX_WORDS, removeSentences, wordCount, type AssembledDraft, type DraftFact } from './draftClaims.js';

/**
 * The claim gate: decides, in code, what happens to a draft after its claims
 * are checked. All supported: it goes to review. Otherwise the writer gets one
 * rewrite, told what was wrong. Claims that still fail are removed. A draft
 * with nothing specific left, or with claims nobody could check, is held: a
 * person sees it, but it cannot be approved as it stands.
 */

/** The subject line is checked like a sentence, under this index. */
export const SUBJECT_INDEX = -1;

export const draftClaims = (draft: AssembledDraft): ClaimToCheck[] => {
  const claims = claimsToCheck(draft.sentences);
  const cited = [...new Set(claims.flatMap((c) => c.factIds))];
  // The subject may only say what the email's own cited facts say.
  return [...claims, { index: SUBJECT_INDEX, text: draft.subject, factIds: cited }];
};

export interface GateResult {
  draft: AssembledDraft;
  verification: DraftVerification;
  rewrites: 0 | 1;
  /** Sentences taken out because they failed the check twice. */
  removed: string[];
  /** Why the draft cannot be approved as it stands, or null. */
  hold: string | null;
}

const failed = (c: ClaimCheck) => c.verdict === 'UNSUPPORTED' || c.verdict === 'CONTRADICTED';

export const problemsOf = (draft: AssembledDraft, v: DraftVerification): string[] => {
  const words = wordCount(draft.body);
  return [
    ...v.checks.filter(failed).map((c) => `${c.index === SUBJECT_INDEX ? 'Subject line' : 'Sentence'} "${c.text}": ${c.verdict.toLowerCase()}. ${c.reason}`),
    ...(words > MAX_WORDS ? [`The email is ${words} words; the limit is ${MAX_WORDS}.`] : []),
  ];
};

export const runClaimGate = async (args: {
  facts: DraftFact[];
  /** A subject that claims nothing, used when the written one fails. */
  neutralSubject: string;
  write: (rewrite?: { subject: string; body: string; problems: string[] }) => Promise<AssembledDraft>;
  verify: (draft: AssembledDraft) => Promise<DraftVerification>;
}): Promise<GateResult> => {
  let draft = await args.write();
  let verification = await args.verify(draft);
  let rewrites: 0 | 1 = 0;

  const problems = problemsOf(draft, verification);
  if (problems.length > 0) {
    rewrites = 1;
    try {
      const second = await args.write({ subject: draft.subject, body: draft.body, problems });
      const checked = await args.verify(second);
      // Keep the rewrite unless it is worse than what it replaced.
      if (checked.checks.filter(failed).length <= verification.checks.filter(failed).length) {
        draft = second;
        verification = checked;
      }
    } catch (err: any) {
      // An unusable rewrite, or no budget left for one, leaves the first draft
      // to be cut down below. Outages still stop the run.
      if (err?.name === 'DependencyUnavailableError') throw err;
    }
  }

  const bad = verification.checks.filter(failed);
  const removed: string[] = [];
  if (bad.length > 0) {
    const drop = new Set(bad.map((c) => c.index).filter((i) => i !== SUBJECT_INDEX));
    removed.push(...bad.map((c) => c.text));
    if (bad.some((c) => c.index === SUBJECT_INDEX)) draft = { ...draft, subject: args.neutralSubject };
    if (drop.size > 0) {
      const claimsLeft = draft.sentences.some((s, i) => s.kind === 'claim' && !drop.has(i));
      if (!claimsLeft) {
        return { draft, verification, rewrites, removed: [], hold: 'Every statement about this company failed the fact check, twice. Add a fact with its source, or rewrite the draft.' };
      }
      draft = removeSentences(draft, drop, args.facts);
    }
    // The remaining checks still hold: their sentences did not change, only moved.
    const position = new Map<number, number>();
    let next = 0;
    const total = draft.sentences.length + drop.size;
    for (let i = 0; i < total; i++) if (!drop.has(i)) position.set(i, next++);
    const checks = verification.checks.filter((c) => !failed(c)).map((c) => ({ ...c, index: position.get(c.index) ?? c.index }));
    verification = { ...verification, checks, summary: summarizeChecks(checks) };
  }

  const unchecked = verification.checks.filter((c) => c.verdict === 'UNCHECKED').length;
  const hold = unchecked > 0 ? `${unchecked} statement${unchecked === 1 ? ' was' : 's were'} not checked${verification.error ? ` (${verification.error})` : ''}. Approving will check again.` : null;
  return { draft, verification, rewrites, removed, hold };
};
