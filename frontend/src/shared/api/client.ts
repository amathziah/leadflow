import type {
  AttentionCounts,
  AwaitingReply,
  ConfigStatus,
  CriteriaPreview,
  DoNotContactEntry,
  DoNotContactReason,
  EmailAccount,
  EmailAccountInput,
  IcpCriterion,
  IcpProfileData,
  IcpResponse,
  Lead360Data,
  LeadFactItem,
  LeadItem,
  ManagerDashboardData,
  OutreachMessageItem,
  RejectionReason,
  RefusedSentence,
  ReplyIntent,
  ReviewReport,
  ScoreWeights,
  SellerProfileData,
  StopCheckItem,
  TuningReport,
  UnclearSend,
} from './types';

const API_BASE = import.meta.env.VITE_API_BASE_URL || 'http://localhost:4000/api';

/** A refused request; `details` lists what was wrong when the server says. */
export class ApiError extends Error {
  details?: unknown;
  constructor(message: string, details?: unknown) {
    super(message);
    this.details = details;
  }
}

/** The sentences the fact check refused, when that is why a request failed. */
export const refusedSentences = (error: unknown): RefusedSentence[] =>
  error instanceof ApiError && Array.isArray(error.details) ? (error.details as RefusedSentence[]) : [];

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
    throw new ApiError(json?.message || json?.error?.message || json?.error || `Request failed (HTTP ${res.status})`, json?.details);
  }
  return json as T;
}

/** GET, returning the envelope's `data`. */
const get = async <T>(path: string): Promise<T> => (await request<{ data: T }>(path)).data;
/** POST with a JSON body, returning the envelope's `data`. */
const post = async <T = unknown>(path: string, body: unknown = {}): Promise<T> =>
  (await request<{ data: T }>(path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) })).data;

export interface QueuedRun { jobId: string; status: string; reused: boolean; reason?: string }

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
    return get<OutreachMessageItem[]>('/outreach/pending');
  },

  async approveOutreach(id: string, notes?: string, editedSubject?: string, editedBody?: string) {
    return request(`/outreach/${id}/approve`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ reviewerNotes: notes, editedSubject, editedBody }),
    });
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

  /** Sends an approved draft. Throws when the mail server did not accept it. */
  async dispatchOutreach(id: string, options: { accountId?: string; to?: string } = {}) {
    return request(`/outreach/${id}/dispatch`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(options),
    });
  },

  // Email accounts: the mailboxes outreach can be sent from
  async fetchEmailAccounts(): Promise<EmailAccount[]> {
    const json = await request<{ data: EmailAccount[] }>('/email-accounts');
    return json.data;
  },

  async connectEmailAccount(input: EmailAccountInput): Promise<EmailAccount> {
    const json = await request<{ data: EmailAccount }>('/email-accounts', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(input),
    });
    return json.data;
  },

  setEmailDailyLimit: (id: string, dailyLimit: number) => post(`/email-accounts/${id}/limit`, { dailyLimit }),
  /** Reads every connected inbox now, instead of at the next five-minute check. */
  readInboxes: () => post<EmailAccount[]>('/inbox/read'),

  async setDefaultEmailAccount(id: string) {
    return request(`/email-accounts/${id}/default`, { method: 'POST' });
  },

  async testEmailAccount(id: string, to: string) {
    return request(`/email-accounts/${id}/test`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ to }),
    });
  },

  async removeEmailAccount(id: string) {
    return request(`/email-accounts/${id}`, { method: 'DELETE' });
  },

  // Response Simulation & Feedback
  async submitResponse(leadId: string, rawContent: string, messageId?: string) {
    return request(`/leads/${leadId}/response`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ rawContent, messageId }),
    });
  },

  // Lead exits: what a person can do when a lead stops short of a draft
  /** Corrects or confirms one field; the rules decide again, and a lead that fits goes on. */
  fixField: (leadId: string, field: string, value: string) =>
    post<{ qualification: { outcome: string }; run: QueuedRun | null }>(`/leads/${leadId}/fit-fix`, { field, value }),
  parkLead: (leadId: string) => post<{ recheckAt: string }>(`/leads/${leadId}/park`),
  unparkLead: (leadId: string) => post<QueuedRun>(`/leads/${leadId}/unpark`),
  addFact: (leadId: string, text: string, sourceUrl: string) => post<LeadFactItem>(`/leads/${leadId}/facts`, { text, sourceUrl }),
  removeFact: (leadId: string, factId: string) => request(`/leads/${leadId}/facts/${factId}`, { method: 'DELETE' }),
  /** Writes a draft from the facts already gathered. */
  writeDraft: (leadId: string) => post<QueuedRun>(`/leads/${leadId}/draft`),
  recordMeeting: (leadId: string) => post(`/leads/${leadId}/meeting`),

  // Everything waiting for a person
  fetchAttention: () => get<AttentionCounts>('/attention'),
  fetchStopChecks: () => get<StopCheckItem[]>('/stop-checks'),
  answerStopCheck: (id: string, right: boolean) => post(`/stop-checks/${id}`, { right }),
  fetchUnclearSends: () => get<UnclearSend[]>('/outreach/unclear'),
  resolveUnclearSend: (id: string, wasSent: boolean) => post(`/outreach/${id}/resolve`, { wasSent }),
  fetchAwaitingReplies: () => get<AwaitingReply[]>('/replies/awaiting'),
  decideReply: (id: string, intent: ReplyIntent) => post(`/replies/${id}/decide`, { intent }),

  // Do-not-contact list
  fetchDoNotContact: () => get<DoNotContactEntry[]>('/do-not-contact'),
  addDoNotContact: (values: string, reason: DoNotContactReason, note?: string) =>
    post<{ added: number; rejected: Array<{ value: string; error: string }> }>('/do-not-contact', { values, reason, note }),
  removeDoNotContact: (id: string) => request(`/do-not-contact/${id}`, { method: 'DELETE' }),

  // Quality and tuning
  fetchTuning: (days = 90) => get<TuningReport>(`/tuning?days=${days}`),
  applyTuning: (change: { weights?: ScoreWeights; cutoff?: number }) => post('/tuning/apply', change),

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
  /** True when the backend answers its health check. */
  async checkHealth(): Promise<boolean> {
    try {
      await request('/health');
      return true;
    } catch {
      return false;
    }
  },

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
