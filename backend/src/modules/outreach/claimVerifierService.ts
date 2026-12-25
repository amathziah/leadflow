import { prisma } from '../../db/prisma.js';
import logger from '../../shared/logger.js';
import { createLlmClient, MODELS } from '../research/llmClient.js';
import { draftClaims } from './claimGate.js';
import type { AssembledDraft, DraftFact } from './draftClaims.js';
import {
  buildVerifierPrompt,
  combineVerdicts,
  summarizeChecks,
  uncheckedVerdicts,
  buildEditPrompt,
  combineEditVerdicts,
  EDIT_VERIFIER_VERSION,
  VERIFIER_VERSION,
  type EditCheck,
  type ClaimCheck,
  type ClaimToCheck,
  type VerifierFact,
} from './claimVerifier.js';
import { throwIfDependencyDown } from '../../shared/dependencyErrors.js';
import { generate, type ModelCallSpec } from '../runtime/modelGateway.js';

export interface DraftVerification {
  checks: ClaimCheck[];
  summary: ReturnType<typeof summarizeChecks>;
  /** Set when the model call failed; rule verdicts still apply. */
  error?: string;
}

/**
 * What the verifier reads for each fact. For a verified signal that is the
 * stored page excerpt the quote came from (the source itself), not the
 * headline the signal model wrote about it.
 */
export const resolveVerifierFacts = async (facts: DraftFact[]): Promise<VerifierFact[]> => {
  const chunkIds = facts.map((f) => f.chunkId).filter((id): id is string => Boolean(id));
  const chunks = chunkIds.length
    ? await prisma.evidenceChunk.findMany({ where: { id: { in: chunkIds } }, select: { id: true, text: true, document: { select: { url: true } } } })
    : [];
  const byId = new Map(chunks.map((c) => [c.id, c]));
  return facts.map((f) => {
    const chunk = f.chunkId ? byId.get(f.chunkId) : undefined;
    if (f.kind === 'evidence' && chunk) {
      return { id: f.id, kind: f.kind, text: `${chunk.document.url}${f.date ? ` (published ${f.date})` : ''}\n${chunk.text}` };
    }
    if (f.kind === 'evidence' && f.quote) {
      // The page was re-fetched and re-chunked since; the checked quote is what remains.
      return { id: f.id, kind: f.kind, text: `${f.sourceUrl ?? ''}${f.date ? ` (published ${f.date})` : ''}\nQuoted from the page: "${f.quote}"` };
    }
    return { id: f.id, kind: f.kind, text: f.text };
  });
};

/** Ask the model for verdicts and apply the code rules. Never throws. */
export const verifyClaims = async (claims: ClaimToCheck[], facts: VerifierFact[], today: Date = new Date()): Promise<DraftVerification> => {
  // Claims rules can decide need no model call.
  const needModel = claims.filter((c) => uncheckedVerdicts([c], facts, '')[0].decidedBy === 'none');
  if (needModel.length === 0) {
    const checks = combineVerdicts(claims, facts, []);
    return { checks, summary: summarizeChecks(checks) };
  }
  try {
    const callSpec: ModelCallSpec = {
      purpose: 'verifier',
      promptVersion: VERIFIER_VERSION,
      // Not the writer's model: a model is a poor judge of its own mistakes.
      model: MODELS.deep,
      generationConfig: { temperature: 0, responseMimeType: 'application/json' },
    };
    const response = await generate(callSpec, buildVerifierPrompt(needModel, facts, today));
    const text = response.text().trim();
    const parsed = JSON.parse(text.match(/\[[\s\S]*\]/)?.[0] ?? text);
    const checks = combineVerdicts(claims, facts, parsed);
    return { checks, summary: summarizeChecks(checks) };
  } catch (err: any) {
    throwIfDependencyDown(err, 'Claim verifier model');
    const error = String(err?.message || err).slice(0, 300);
    logger.warn(`Claim verifier unavailable (${error}); claims left unchecked.`);
    const checks = uncheckedVerdicts(claims, facts, `verifier unavailable: ${error}`);
    return { checks, summary: summarizeChecks(checks), error };
  }
};

/** Verify every claim of a generated draft, its subject line included, against its cited facts. */
export const verifyDraft = async (draft: AssembledDraft, facts: DraftFact[]): Promise<DraftVerification> =>
  verifyClaims(draftClaims(draft), await resolveVerifierFacts(facts));

/**
 * Check sentences a person wrote or changed. Unlike generated sentences they
 * cite nothing, so the checker first decides whether each states anything
 * about the recipient, and if so judges it against every confirmed fact.
 * Throws when the checker cannot answer: an unchecked edit is not approved.
 */
export const verifyEdits = async (sentences: string[], facts: VerifierFact[], today: Date = new Date()): Promise<EditCheck[]> => {
  if (sentences.length === 0) return [];
  const usable = facts.filter((f) => f.kind !== 'inference' && f.kind !== 'unverified_signal');
  const response = await generate(
    { purpose: 'verifier.edit', promptVersion: EDIT_VERIFIER_VERSION, model: MODELS.deep, generationConfig: { temperature: 0, responseMimeType: 'application/json' } },
    buildEditPrompt(sentences, usable, today),
  );
  const text = response.text().trim();
  return combineEditVerdicts(sentences, usable, JSON.parse(text.match(/\[[\s\S]*\]/)?.[0] ?? text));
};
