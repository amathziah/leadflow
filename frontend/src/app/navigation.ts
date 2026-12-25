import { Ban, BarChart3, Building2, Gauge, Mail, MessageSquareQuote, ShieldAlert, Target } from 'lucide-react';
import type { LucideIcon } from 'lucide-react';
import { ROUTES } from './routes';

export interface NavItem {
  to: string;
  label: string;
  icon: LucideIcon;
  description: string;
  badge?: string;
  badgeClass?: string;
}

export interface NavSection {
  label: string;
  items: NavItem[];
}

/** The sidebar, in order. */
export const NAV_SECTIONS: NavSection[] = [
  {
    label: 'Workspace',
    items: [
      { to: ROUTES.leads, label: 'Lead Intelligence', icon: Building2, description: 'Pipeline & 360° view' },
      {
        to: ROUTES.review,
        label: 'Human Review',
        icon: ShieldAlert,
        badge: 'Gate',
        badgeClass: 'nav-badge-amber',
        description: 'Approve outreach drafts',
      },
      { to: ROUTES.replies, label: 'Reply Triage', icon: MessageSquareQuote, description: 'Inbound response analysis' },
    ],
  },
  {
    label: 'Configuration',
    items: [
      { to: ROUTES.icp, label: 'ICP Studio', icon: Target, description: 'Qualification rules' },
      { to: ROUTES.email, label: 'Email Accounts', icon: Mail, description: 'Mailboxes to send from' },
      { to: ROUTES.doNotContact, label: 'Do Not Contact', icon: Ban, description: 'Who is never emailed' },
      { to: ROUTES.analytics, label: 'Analytics', icon: BarChart3, description: 'Manager dashboard' },
      { to: ROUTES.quality, label: 'Quality', icon: Gauge, description: 'Accuracy and tuning' },
    ],
  },
];
