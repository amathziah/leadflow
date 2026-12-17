const API_BASE = import.meta.env.VITE_API_BASE_URL || 'http://localhost:4000/api';

/**
 * Thin fetch wrapper returning the server's `{ success, data }` envelope.
 *
 * Failures throw instead of resolving to an empty result, so the UI can tell
 * "the backend is down / rejected this" apart from "there is genuinely no
 * data". Silently swallowing errors into `{ data: [] }` makes a broken system
 * look like an empty one.
 */
async function request<T = any>(path: string, init?: RequestInit): Promise<T> {
  let res: Response;
  try {
    res = await fetch(`${API_BASE}${path}`, init);
  } catch {
    throw new Error(`Cannot reach the LeadFlow API at ${API_BASE}. Is the backend running?`);
  }

  const json = await res.json().catch(() => null);
  if (!res.ok) {
    throw new Error(json?.message || json?.error?.message || json?.error || `Request failed (HTTP ${res.status})`);
  }
  return json as T;
}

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

export const api = {
  // Discovery & Ingest
  async importCsv(csvContent: string, autoProcess = true) {
    return request('/import/csv', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ csvContent, autoProcess }),
    });
  },

  // ICP
  // Through `request` so a rejected save throws instead of reporting success.
  async fetchIcp(): Promise<IcpResponse> {
    const json = await request<{ data: IcpResponse }>('/icp');
    return json.data;
  },

  /** Drafts criteria from a plain-English description; nothing is saved. */
  async draftCriteria(description: string): Promise<{ criteria: IcpCriterion[]; notes: string[] }> {
    const json = await request<{ data: { criteria: IcpCriterion[]; notes: string[] } }>('/icp/criteria/draft', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ description }),
    });
    return json.data;
  },

  /** How criteria would sort existing leads; changes nothing. */
  async previewCriteria(criteria: IcpCriterion[]): Promise<CriteriaPreview> {
    const json = await request<{ data: CriteriaPreview }>('/icp/criteria/preview', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ criteria }),
    });
    return json.data;
  },

  /** A person's fit decision on a lead, or CLEAR to let the criteria decide again. */
  async setFitDecision(id: string, decision: 'QUALIFIED' | 'DISQUALIFIED' | 'CLEAR', note?: string) {
    return request(`/leads/${id}/fit-decision`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ decision, note }),
    });
  },

  async updateIcp(id: string, data: Partial<IcpProfileData>) {
    return request(`/icp/${id}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(data),
    });
  },

  // Seller profile: what we sell. `null` when not configured yet.
  async fetchSellerProfile(): Promise<SellerProfileData | null> {
    const json = await request<{ data: SellerProfileData | null }>('/seller-profile');
    return json.data;
  },

  async updateSellerProfile(data: SellerProfileData): Promise<SellerProfileData> {
    const json = await request<{ data: SellerProfileData }>('/seller-profile', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(data),
    });
    return json.data;
  },

  // Leads & Pipeline
  async fetchLeads(params?: { status?: string; search?: string; minScore?: number }): Promise<LeadItem[]> {
    const query = new URLSearchParams();
    if (params?.status) query.append('status', params.status);
    if (params?.search) query.append('search', params.search);
    if (params?.minScore) query.append('minScore', String(params.minScore));

    const json = await request<{ data?: LeadItem[] }>(`/leads?${query.toString()}`);
    return json.data || [];
  },

  async fetchLead360(id: string): Promise<Lead360Data> {
    const json = await request<{ data: Lead360Data }>(`/leads/${id}/360`);
    return json.data;
  },

  async qualifyLead(id: string) {
    const res = await fetch(`${API_BASE}/leads/${id}/qualify`, { method: 'POST' });
    return res.json();
  },

  async enrichLead(id: string) {
    const res = await fetch(`${API_BASE}/leads/${id}/enrich`, { method: 'POST' });
    return res.json();
  },

  async scoreLead(id: string) {
    const res = await fetch(`${API_BASE}/leads/${id}/score`, { method: 'POST' });
    return res.json();
  },

  async researchLead(id: string) {
    const res = await fetch(`${API_BASE}/leads/${id}/research`, { method: 'POST' });
    return res.json();
  },

  async generateOutreach(id: string) {
    const res = await fetch(`${API_BASE}/leads/${id}/outreach`, { method: 'POST' });
    return res.json();
  },

  /**
   * Queue the pipeline for a lead. A click in the UI is a deliberate request,
   * so it re-runs by default; the server still refuses to start a second run
   * while one is queued or running, and says so with `reused: true`.
   */
  async runPipeline(id: string, options: { rerun?: boolean } = { rerun: true }) {
    return request(`/leads/${id}/pipeline`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ rerun: options.rerun ?? true }),
    });
  },

  // Human Review & Outreach
  async fetchPendingOutreach(): Promise<OutreachMessageItem[]> {
    const res = await fetch(`${API_BASE}/outreach/pending`);
    const json = await res.json();
    return json.data || [];
  },

  async approveOutreach(id: string, notes?: string, editedSubject?: string, editedBody?: string) {
    const res = await fetch(`${API_BASE}/outreach/${id}/approve`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ reviewerNotes: notes, editedSubject, editedBody }),
    });
    return res.json();
  },

  async rejectOutreach(id: string, reasonCode: RejectionReason, note?: string) {
    return request(`/outreach/${id}/reject`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ reasonCode, note }),
    });
  },

  /** Starts the review clock the first time a reviewer opens a draft. */
  async startReview(id: string) {
    return request(`/outreach/${id}/review-start`, { method: 'POST' });
  },

  /** Edit rate, review time and rejection reasons per prompt and model version. */
  async fetchReviewReport(days = 30): Promise<ReviewReport> {
    const json = await request<{ data: ReviewReport }>(`/analytics/review?days=${days}`);
    return json.data;
  },

  async dispatchOutreach(id: string) {
    const res = await fetch(`${API_BASE}/outreach/${id}/dispatch`, { method: 'POST' });
    return res.json();
  },

  // Response Simulation & Feedback
  async submitResponse(leadId: string, rawContent: string, messageId?: string) {
    return request(`/leads/${leadId}/response`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ rawContent, messageId }),
    });
  },

  // Lead Memory Timeline
  async fetchLeadTimeline(id: string) {
    const json = await request<{ data: any }>(`/leads/${id}/timeline`);
    return json.data;
  },

  // Analytics & Observability
  async fetchManagerDashboard(): Promise<ManagerDashboardData> {
    const res = await fetch(`${API_BASE}/analytics/manager`);
    const json = await res.json();
    return json.data;
  },

  async fetchQueueMetrics() {
    const res = await fetch(`${API_BASE}/analytics/queue`);
    const json = await res.json();
    return json.data;
  },

  // Configuration — what is actually wired up right now.
  async fetchConfigStatus(): Promise<ConfigStatus> {
    const json = await request<{ data: ConfigStatus }>('/config/status');
    return json.data;
  },

  async verifySmtp(): Promise<{ ok: boolean; error?: string }> {
    try {
      return await request<{ ok: boolean; error?: string }>('/config/smtp/verify', {
        method: 'POST',
      });
    } catch (err: any) {
      return { ok: false, error: err.message };
    }
  },
};
