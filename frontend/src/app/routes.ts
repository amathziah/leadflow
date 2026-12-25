/**
 * Every URL in the app. Build links with these helpers instead of writing
 * paths by hand, so a route can be renamed in one place.
 */
export const ROUTES = {
  leads: '/leads',
  lead: (leadId: string) => `/leads/${encodeURIComponent(leadId)}`,
  review: '/review',
  reviewDraft: (messageId: string) => `/review/${encodeURIComponent(messageId)}`,
  replies: '/replies',
  repliesLead: (leadId: string) => `/replies/${encodeURIComponent(leadId)}`,
  icp: '/icp',
  analytics: '/analytics',
  email: '/email',
  doNotContact: '/do-not-contact',
  quality: '/quality',
} as const;

/**
 * Query parameters Lead Intelligence reads from the URL
 * (`/leads/:id?status=FIT_REVIEW&q=acme&tab=signals`).
 */
export const LEAD_QUERY = { status: 'status', search: 'q', tab: 'tab' } as const;

/** Query parameters ICP Studio reads from the URL (`/icp?tab=offer`). */
export const ICP_QUERY = { tab: 'tab' } as const;

/** Route metadata, read by the layout for the breadcrumb and the tab title. */
export interface RouteHandle {
  title: string;
}
