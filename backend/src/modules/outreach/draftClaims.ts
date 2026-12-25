/**
 * Sentence-level citations for outreach drafts (G3 groundwork, piece 4).
 *
 * The writer is given a numbered list of facts and must return the email as
 * sentences, each saying what kind of sentence it is and which facts it rests
 * on. Code assembles the body from those sentences, so every sentence's exact
 * position in the email is known, and checks every citation. A claim about
 * the prospect with no citation is kept but flagged: piece 5's verifier and
 * the reviewer decide what to do with it.
 */

export type FactKind =
  /** A signal whose quote was found verbatim on a stored page. */
  | 'evidence'
  /** A signal from model memory; nothing stored to check it against. */
  | 'unverified_signal'
  /** Added by a person, with where it came from. */
  | 'person'
  /** Data from the lead's import or enrichment record. */
  | 'record'
  /** Written by the research model: a hypothesis, not a fact. */
  | 'inference';

export interface DraftFact {
  id: string;
  kind: FactKind;
  text: string;
  sourceUrl?: string | null;
  signalId?: string;
  chunkId?: string | null;
  quote?: string | null;
  date?: string | null;
}

export type SentenceKind = 'greeting' | 'claim' | 'offer' | 'cta' | 'closing';
const SENTENCE_KINDS: SentenceKind[] = ['greeting', 'claim', 'offer', 'cta', 'closing'];

export interface DraftSentence {
  text: string;
  kind: SentenceKind;
  factIds: string[];
  /** Offsets into the assembled body; body.slice(start, end) === text. */
  start: number;
  end: number;
  /** A claim about the prospect or company that cites no fact. */
  uncited: boolean;
}

export interface AssembledDraft {
  subject: string;
  body: string;
  sentences: DraftSentence[];
  /** Citations dropped or other repairs, for the trace. */
  problems: string[];
}

interface FactInputs {
  company: { name: string; industry: string | null; employeeCount: number | null; country: string | null };
  contactRole: string | null;
  signals: Array<{
    id: string;
    type: string;
    headline: string;
    detail: string | null;
    verification: string;
    sourceUrl: string | null;
    evidenceChunkId: string | null;
    evidenceQuote: string | null;
    evidenceDate: Date | null;
  }>;
  dossier?: { summary: string | null; painPoints: unknown; rawToolOutputs?: unknown } | null;
  /** Facts a person added to the lead, each with its source. */
  added?: Array<{ text: string; sourceUrl: string; createdAt: Date }>;
}

/** Facts the research worker confirmed, each with a quote verified on a stored page. */
const researchFactsOf = (dossier: FactInputs['dossier']) => {
  const worker = (dossier?.rawToolOutputs as { research_worker?: { facts?: unknown } } | null | undefined)?.research_worker;
  return Array.isArray(worker?.facts)
    ? (worker!.facts as Array<{ field: string; value: string; quote: string; chunkId: string; url: string; publishedAt: string | null }>)
        .filter((f) => f && typeof f.value === 'string' && typeof f.quote === 'string' && typeof f.chunkId === 'string')
    : [];
};

const FIELD_LABELS: Record<string, string> = {
  what_they_do: 'What the company does',
  headcount: 'Headcount',
  recent_event: 'Recent event',
  contact_role: "The contact's role",
};

/** The numbered facts a draft may cite: signals first, then record data, then inferences. */
export const buildFacts = ({ company, contactRole, signals, dossier, added = [] }: FactInputs): DraftFact[] => {
  const facts: Omit<DraftFact, 'id'>[] = [];
  for (const s of signals) {
    const evidenced = s.verification === 'EVIDENCED';
    facts.push({
      kind: evidenced ? 'evidence' : 'unverified_signal',
      text: evidenced && s.evidenceQuote ? `${s.headline}. Source says: "${s.evidenceQuote}"` : `${s.headline}${s.detail ? `. ${s.detail}` : ''}`,
      sourceUrl: s.sourceUrl,
      signalId: s.id,
      chunkId: s.evidenceChunkId,
      quote: s.evidenceQuote,
      date: s.evidenceDate ? s.evidenceDate.toISOString().slice(0, 10) : null,
    });
  }
  // Research findings are evidence like quoted signals: the verifier reads
  // their stored passage.
  for (const f of researchFactsOf(dossier)) {
    facts.push({
      kind: 'evidence',
      text: `${FIELD_LABELS[f.field] ?? f.field}: ${f.value}. Source says: "${f.quote}"`,
      sourceUrl: f.url, chunkId: f.chunkId, quote: f.quote, date: f.publishedAt,
    });
  }
  for (const f of added) facts.push({ kind: 'person', text: f.text, sourceUrl: f.sourceUrl, date: f.createdAt.toISOString().slice(0, 10) });
  const profile = [
    company.industry && `${company.name} is in ${company.industry}`,
    company.employeeCount && `${company.name} has about ${company.employeeCount} employees`,
    company.country && `${company.name} is based in ${company.country}`,
    contactRole && `The contact's role is ${contactRole}`,
  ].filter(Boolean) as string[];
  for (const text of profile) facts.push({ kind: 'record', text });

  const pains = Array.isArray(dossier?.painPoints) ? (dossier!.painPoints as unknown[]).map(String).filter(Boolean) : [];
  if (pains.length > 0) facts.push({ kind: 'inference', text: `Likely pain points (research hypothesis): ${pains.slice(0, 4).join('; ')}` });

  return facts.map((f, i) => ({ id: `F${i + 1}`, ...f }));
};

/** Facts a draft can stand on: quoted from a stored page, or added by a person with a source. */
export const confirmedFacts = (facts: DraftFact[]) => facts.filter((f) => f.kind === 'evidence' || f.kind === 'person');

const KIND_LABEL: Record<FactKind, string> = {
  evidence: 'VERIFIED: quoted from a web page',
  person: 'VERIFIED: added by our own team',
  unverified_signal: 'UNVERIFIED: model memory, phrase cautiously',
  record: 'RECORD: from the lead record',
  inference: 'HYPOTHESIS: from research, not a fact; never state as fact',
};

/** The longest an email may be. */
export const MAX_WORDS = 120;
export const wordCount = (text: string) => (text.trim() ? text.trim().split(/\s+/).length : 0);

/** Prompt outreach-v5: the email as cited sentences, returned as JSON; our offer only from the seller profile. */
export const buildDraftPrompt = (args: {
  contactName: string;
  contactRole: string;
  companyName: string;
  facts: DraftFact[];
  /** The seller's name, when a seller profile is saved. */
  sellerName?: string | null;
  /** The OUR OFFER section (SellerProfileService.promptBlock): the only text the email may use about what we sell. */
  offerBlock?: string;
  /** On the one rewrite: the first draft and what was wrong with it. */
  rewrite?: { subject: string; body: string; problems: string[] };
}) => `You are an enterprise B2B sales copywriter${args.sellerName ? ` writing on behalf of ${args.sellerName}` : ''}. Write a short, personalised outreach email to ${args.contactName} (${args.contactRole}) at ${args.companyName}.

${args.offerBlock ?? 'OUR OFFER: not configured.\nDo NOT name or describe any product, service, company capability, customer or result of ours.'}

FACTS you may use (cite them by id):
${args.facts.length > 0 ? args.facts.map((f) => `${f.id} [${KIND_LABEL[f.kind]}]${f.date ? ` (${f.date})` : ''}: ${f.text}`).join('\n') : '(none: write a short, honest email without specific claims about the company)'}

RULES:
1. Every sentence that states something about ${args.companyName} or ${args.contactName} is a "claim" and MUST cite the fact ids it relies on. Do not state anything about them that the cited facts do not say. No invented numbers, customers, peers or events.
2. Prefer VERIFIED facts. Phrase UNVERIFIED facts cautiously ("I understand…"). Never present a HYPOTHESIS as fact.
3. Sentences about what we offer are "offer" and may use ONLY the OUR OFFER section; if it is not configured, write no offer sentence. The request for a call is "cta"; "Hi …" is "greeting"; a sign-off is "closing". These cite nothing.
4. No generic fluff ("I hope you are well", "your company is growing"). At most ${MAX_WORDS} words in all. One clear, low-friction call to action.
5. No placeholders such as [Name] or {{company}}.
${args.rewrite ? `
This is a REWRITE. A checker refused parts of the previous draft. Fix every problem: say only what the cited facts say, or leave the statement out.
PREVIOUS DRAFT
Subject: ${args.rewrite.subject}
${args.rewrite.body}
PROBLEMS
${args.rewrite.problems.map((p) => `- ${p}`).join('\n')}
` : ''}
Return ONLY JSON:
{"subject": "subject line",
 "paragraphs": [
   [{"text": "one sentence", "kind": "greeting | claim | offer | cta | closing", "factIds": ["F1"]}]
 ]}`;

/**
 * Turn the model's JSON into a draft. Body = sentences joined with a space,
 * paragraphs with a blank line. Unknown fact ids are dropped and reported.
 * Throws when the structure is unusable, so the caller can fall back.
 */
export const assembleDraft = (parsed: any, facts: DraftFact[]): AssembledDraft => {
  const known = new Set(facts.map((f) => f.id));
  const problems: string[] = [];
  const subject = typeof parsed?.subject === 'string' ? parsed.subject.trim() : '';
  if (!subject) throw new Error('draft has no subject');
  if (!Array.isArray(parsed?.paragraphs) || parsed.paragraphs.length === 0) throw new Error('draft has no paragraphs');

  let body = '';
  const sentences: DraftSentence[] = [];
  for (const paragraph of parsed.paragraphs) {
    const items = (Array.isArray(paragraph) ? paragraph : [paragraph]).filter((s: any) => typeof s?.text === 'string' && s.text.trim());
    if (items.length === 0) continue;
    if (body) body += '\n\n';
    items.forEach((item: any, index: number) => {
      const text = String(item.text).replace(/\s+/g, ' ').trim();
      const kind: SentenceKind = SENTENCE_KINDS.includes(item.kind) ? item.kind : 'claim';
      if (!SENTENCE_KINDS.includes(item.kind)) problems.push(`sentence kind "${item.kind}" unknown; treated as a claim`);
      const cited = Array.isArray(item.factIds) ? [...new Set(item.factIds.map(String))] as string[] : [];
      const factIds = cited.filter((id) => known.has(id));
      for (const id of cited) if (!known.has(id)) problems.push(`citation ${id} does not exist; removed`);
      if (index > 0) body += ' ';
      const start = body.length;
      body += text;
      sentences.push({ text, kind, factIds, start, end: body.length, uncited: kind === 'claim' && factIds.length === 0 });
    });
  }
  if (sentences.length === 0) throw new Error('draft has no sentences');
  return { subject, body, sentences, problems };
};

/** Deterministic draft when the model is unavailable; cites the facts it uses. */
export const fallbackDraft = (args: {
  contactName: string;
  contactRole: string;
  companyName: string;
  facts: DraftFact[];
  /** The saved offer, quoted verbatim; without one the draft describes no product. */
  seller?: { companyName: string; offer: string } | null;
}): AssembledDraft => {
  const signal = args.facts.find((f) => f.kind === 'evidence') ?? args.facts.find((f) => f.kind === 'unverified_signal');
  const role = args.facts.find((f) => f.kind === 'record' && f.text.startsWith("The contact's role"));
  const headline = signal ? signal.text.split('. ')[0] : null;
  const paragraphs = [
    [{ text: `Hi ${args.contactName},`, kind: 'greeting', factIds: [] }],
    headline
      ? [{
          text: signal!.kind === 'evidence'
            ? `I saw that ${headline.charAt(0).toLowerCase()}${headline.slice(1)}.`
            : `I understand that ${headline.charAt(0).toLowerCase()}${headline.slice(1)}.`,
          kind: 'claim',
          factIds: [signal!.id],
        }]
      : [{ text: `I came across ${args.companyName} and wanted to reach out.`, kind: 'greeting', factIds: [] }],
    [
      { text: `As ${args.contactRole}, keeping operations simple as things change is usually a priority.`, kind: 'claim', factIds: role ? [role.id] : [] },
      ...(args.seller ? [{ text: `${args.seller.companyName}: ${args.seller.offer}`, kind: 'offer', factIds: [] }] : []),
      { text: 'Would a quick 15-minute call next week make sense?', kind: 'cta', factIds: [] },
    ],
  ];
  const subject = headline ? `${args.companyName}: ${headline.slice(0, 60)}` : `${args.companyName}: quick question`;
  return assembleDraft({ subject, paragraphs }, args.facts);
};

/**
 * The draft without the sentences at these indexes: paragraphs, order and
 * offsets are rebuilt from what is left.
 */
export const removeSentences = (draft: AssembledDraft, remove: ReadonlySet<number>, facts: DraftFact[]): AssembledDraft => {
  const paragraphs: DraftSentence[][] = [];
  draft.sentences.forEach((s, i) => {
    const previous = draft.sentences[i - 1];
    // A paragraph break is anything but a single space before the sentence.
    if (!previous || draft.body.slice(previous.end, s.start) !== ' ') paragraphs.push([]);
    if (!remove.has(i)) paragraphs[paragraphs.length - 1].push(s);
  });
  return assembleDraft({ subject: draft.subject, paragraphs: paragraphs.filter((p) => p.length > 0) }, facts);
};

/** Share of claim sentences that cite at least one fact; null when there are no claims. */
export const citationCoverage = (sentences: DraftSentence[]) => {
  const claims = sentences.filter((s) => s.kind === 'claim');
  return claims.length === 0 ? null : Number((claims.filter((s) => !s.uncited).length / claims.length).toFixed(4));
};
