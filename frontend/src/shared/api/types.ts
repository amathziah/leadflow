/** Data shapes returned by the LeadFlow API. */

// ============================================================================
// LEADFLOW AI TYPES
// ============================================================================

export interface LeadScoreItem {
  factor: string;
  points: number;
  max: number;
  reason: string;
}

export interface CompanySignalItem {
  id: string;
  type: string;
  headline: string;
  detail: string | null;
  source: string;
  sourceUrl?: string | null;
  confidence: number;
  detectedAt: string;
  /** EVIDENCED: quoted verbatim from a stored page; UNVERIFIED: model memory. */
  verification?: 'EVIDENCED' | 'UNVERIFIED';
  evidenceQuote?: string | null;
  evidenceDate?: string | null;
}

export interface ResearchDossierItem {
  summary: string;
  painPoints: Array<string | { area?: string; description?: string; evidence?: string }>;
  strategicSignals: Array<{ signal?: string; relevance?: string; confidence?: number }>;
  qualificationReasons: string[];
  confidenceScore: number;
  generatedAt?: string;
  generatedBy?: 'llm' | 'fallback';
  fallbackReason?: string;
  model?: string;
  agentVersion?: string;
  toolOutputs?: any;
}

export interface AgentStageTraceItem {
  id: string;
  timestamp: string;
  description: string;
  metadata: {
    runId?: string;
    stage?: string;
    status?: 'RUNNING' | 'COMPLETED' | 'FAILED';
    durationMs?: number;
    error?: string;
    [key: string]: any;
  };
}

export interface AgentPipelineRunItem {
  id: string;
  status: string;
  attempts: number;
  maxAttempts: number;
  lastError: string | null;
  /** Times the job was put back because the model API or network was down. */
  deferrals?: number;
  /** When a waiting job may run (its retry time, after a failure or deferral). */
  scheduledAt?: string;
  startedAt?: string | null;
  createdAt: string;
  updatedAt: string;
  processedAt: string | null;
}

/** Why a reviewer rejected a draft (backend enum RejectionReason). */
export const REJECTION_REASON_LABELS = {
  FACTUALLY_WRONG: 'Factually wrong',
  UNSUPPORTED_CLAIM: 'Claim not supported by evidence',
  WRONG_PERSON_OR_COMPANY: 'Wrong person or company',
  TOO_GENERIC: 'Too generic',
  TONE_OR_STYLE: 'Tone or style',
  TOO_LONG: 'Too long',
  BAD_TIMING: 'Bad timing',
  OTHER: 'Other',
} as const;
export type RejectionReason = keyof typeof REJECTION_REASON_LABELS;

export interface ReviewGroupReport {
  promptVersion: string;
  model: string;
  generatedBy: string;
  decided: number;
  approved: number;
  rejected: number;
  approvalRate: number | null;
  approvedUneditedRate: number | null;
  editRate: number | null;
  medianEditRatio: number | null;
  medianReviewMs: number | null;
  p90ReviewMs: number | null;
  timedReviews: number;
  rejectionReasons: Partial<Record<RejectionReason, number>>;
}

export interface ReviewReport {
  windowDays: number;
  since: string;
  totalDecided: number;
  groups: ReviewGroupReport[];
}

export interface ConfigStatus {
  database: boolean;
  gemini: {
    configured: boolean;
    /** Result of the real model call made when the backend started. */
    startupCheck?: 'pending' | 'ok' | 'failed' | 'not_configured';
    /** Share of recent AI stage results that fell back to templates (0..1). */
    fallbackRate?: number | null;
    alert?: { active: boolean; reasons: string[]; threshold: number; minSample: number };
  };
  smtp: { configured: boolean; host: string | null; port: number; from: string | null };
}

export interface DraftFact {
  id: string;
  kind: 'evidence' | 'unverified_signal' | 'record' | 'inference';
  text: string;
  sourceUrl?: string | null;
  quote?: string | null;
  date?: string | null;
}

export interface DraftSentence {
  text: string;
  kind: 'greeting' | 'claim' | 'offer' | 'cta' | 'closing';
  factIds: string[];
  start: number;
  end: number;
  uncited: boolean;
}

export type ClaimVerdict = 'SUPPORTED' | 'UNSUPPORTED' | 'CONTRADICTED' | 'UNCHECKED';

/** The claim verifier's verdict on one claim sentence. `index` is its position in `claims`. */
export interface ClaimCheck {
  index: number;
  text: string;
  factIds: string[];
  verdict: ClaimVerdict;
  decidedBy: 'model' | 'rule' | 'none';
  reason: string;
  basis: 'verified' | 'record' | 'unverified' | null;
}

export interface OutreachMessageItem {
  id: string;
  channel: 'EMAIL' | 'LINKEDIN';
  subject: string | null;
  body: string;
  state: 'DRAFT' | 'REVIEW' | 'APPROVED' | 'SENT' | 'REJECTED' | 'FAILED' | 'SUPERSEDED';
  usedSignals: any;
  /** Facts the writer was given (F1..), with kind and source. */
  facts?: DraftFact[] | null;
  /** The generated email as sentences with cited fact ids. */
  claims?: DraftSentence[] | null;
  citationCoverage?: number | null;
  /** Verifier verdicts for each claim of the generated draft. */
  claimChecks?: ClaimCheck[] | null;
  unsupportedClaims?: number | null;
  createdAt?: string;
  approvedAt?: string | null;
  sentAt?: string | null;
  generation?: {
    generatedBy?: 'llm' | 'fallback';
    fallbackReason?: string;
    model?: string;
    usedSignals?: any[];
  } | null;
  lead?: {
    id: string;
    fullName: string;
    email: string | null;
    role: string | null;
    companyName: string;
    company?: {
      signals: CompanySignalItem[];
    };
  };
}

export interface LeadItem {
  id: string;
  fullName: string | null;
  companyName: string;
  email: string | null;
  role: string | null;
  website: string | null;
  industry: string | null;
  leadScore: number | null;
  status: string;
  conversationStage: string;
  company?: {
    id: string;
    domain: string;
    employeeCount: number | null;
    country: string | null;
    fundingStage: string | null;
    technologies: string[];
    signals: CompanySignalItem[];
  };
  scores?: Array<{
    totalScore: number;
    explanation: LeadScoreItem[];
  }>;
  outreachMessages?: OutreachMessageItem[];
  createdAt: string;
}

export interface EvidenceDocumentItem {
  id: string;
  url: string;
  title: string | null;
  sourceType: 'COMPANY_WEBSITE' | 'NEWS' | 'PRESS_RELEASE' | 'JOB_POSTING' | 'OTHER';
  /** schema.org type of the page's main JSON-LD item, when it has one. */
  structuredType: string | null;
  /** Set for third-party news: the outlet's host. Null for the company's own pages. */
  publisher: string | null;
  publishedAt: string | null;
  fetchedAt: string;
  /** Set when the page is gone (404/410): kept for existing citations, out of search. */
  retiredAt: string | null;
  retiredReason: string | null;
  chunks: number;
}

export interface Lead360Data {
  lead: {
    id: string;
    fullName: string;
    email: string | null;
    role: string | null;
    companyName: string;
    website: string | null;
    industry: string | null;
    country: string | null;
    employeeCount: number | null;
    technologies: string[];
    fundingStage: string | null;
    status: string;
    conversationStage: string;
  };
  score: {
    totalScore: number | null;
    formulaVersion: string | null;
    scoredAt?: string;
    explanation: LeadScoreItem[];
  };
  signals: CompanySignalItem[];
  research: ResearchDossierItem | null;
  outreach: OutreachMessageItem[];
  history: any[];
  /** The company's stored web pages and crawl state. */
  evidence?: {
    documents: EvidenceDocumentItem[];
    crawl: {
      targetsByStatus: Partial<Record<'PENDING' | 'STORED' | 'UNCHANGED' | 'SKIPPED' | 'FAILED' | 'GONE', number>>;
      rendered: number;
      lastCrawledAt: string | null;
      nextCrawlAt: string | null;
    };
  };
  agentTrace: {
    events: AgentStageTraceItem[];
    runs: AgentPipelineRunItem[];
    qualification: { timestamp: string; metadata: any } | null;
    enrichment: Array<{
      field: string;
      value: any;
      source: string;
      confidence: number;
      createdAt: string;
    }>;
  };
}

export interface ManagerDashboardData {
  overview: {
    totalCompanies: number;
    totalLeads: number;
    qualifiedLeads: number;
    // `null` means there is no denominator yet, i.e. genuinely unmeasurable.
    // The UI renders these as an em dash rather than a plausible-looking number.
    averageLeadScore: number | null;
    qualificationRatePercent: number | null;
    responseRatePercent: number | null;
    conversionRatePercent: number | null;
  };
  funnel: Array<{ stage: string; count: number; dropoff: number | null }>;
  outreachPipeline: {
    draftsPendingReview: number;
    inReviewQueue: number;
    approvedReadyToSend: number;
    dispatchedSent: number;
  };
  responseClassifications: {
    interested: number;
    followUp: number;
    notInterested: number;
    unsubscribe: number;
  };
  teamPerformance: Array<{
    userId: string;
    name: string;
    role: string;
    assignedLeadsCount: number;
    reviewedMessagesCount: number;
    averageScore: number;
  }>;
  observability: {
    activeQueueSize: number;
    waiting: number;
    active: number;
    completed: number;
    dlq: number;
    failures: number;
    retries: number;
    leadsProcessed: number;
    averageLatencyMs: number | null;
    /** Mean time a job waited before its first attempt started. */
    averageQueueWaitMs?: number | null;
    /** Window, in hours, for throughput, latency and retries. */
    windowHours?: number;
  };
}

export interface IcpProfileData {
  id: string;
  name: string;
  description: string | null;
  targetIndustries: string[];
  minEmployees: number;
  maxEmployees: number;
  targetCountries: string[];
  targetRoles: string[];
  requiredTechnologies: string[];
  isActive: boolean;
  /** Custom qualification criteria; empty or missing means the four built-in checks. */
  criteria?: IcpCriterion[] | null;
}

export type CriterionKind = 'must' | 'nice' | 'exclude';
export type CriterionOperator = 'any_of' | 'all_of' | 'between' | 'at_least' | 'at_most' | 'is_known';

/** One qualification rule (backend `src/modules/leads/icpCriteria.ts`). */
export interface IcpCriterion {
  id: string;
  label?: string;
  field: string;
  operator: CriterionOperator;
  values?: string[];
  min?: number | null;
  max?: number | null;
  kind: CriterionKind;
  weight?: number;
  ifUnknown?: 'review' | 'fail' | 'pass';
}

export type FitOutcome = 'QUALIFIED' | 'FIT_REVIEW' | 'DISQUALIFIED';

export interface IcpResponse {
  active: IcpProfileData;
  all: IcpProfileData[];
  /** The customer's own rules; empty until they set up their ICP. */
  rules: IcpCriterion[];
  /** False until the ICP has at least one rule; the pipeline does not run before then. */
  configured: boolean;
  /** Extra CSV columns, usable as `custom:<name>`. */
  customFields: string[];
}

export interface CriteriaPreview {
  total: number;
  counts: Record<FitOutcome, number>;
  changed: number;
  examples: Record<FitOutcome, Array<{ leadId: string; companyName: string; contact: string; reason: string | null }>>;
  perCriterion: Record<string, { failed: number; unknown: number; matched: number }>;
}

export interface SellerProfileData {
  companyName: string;
  offer: string;
  valueProps: string[];
  proofPoints: string[];
  senderName?: string;
}

// ============================================================================
// API CLIENT
// ============================================================================
