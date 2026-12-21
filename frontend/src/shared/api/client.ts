import type {
  ConfigStatus,
  CriteriaPreview,
  IcpCriterion,
  IcpProfileData,
  IcpResponse,
  Lead360Data,
  LeadItem,
  ManagerDashboardData,
  OutreachMessageItem,
  RejectionReason,
  ReviewReport,
  SellerProfileData,
} from './types';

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
