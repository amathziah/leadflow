import { createBrowserRouter, Navigate } from 'react-router';
import AppLayout from '@/app/layout/AppLayout';
import { ROUTES } from '@/app/routes';
import type { RouteHandle } from '@/app/routes';
import LeadPipelinePage from '@/features/leads/LeadPipelinePage';
import OutreachReviewPage from '@/features/review/OutreachReviewPage';
import ReplyTriagePage from '@/features/replies/ReplyTriagePage';
import IcpSettingsPage from '@/features/icp/IcpSettingsPage';
import SalesAnalyticsPage from '@/features/analytics/SalesAnalyticsPage';
import EmailAccountsPage from '@/features/email/EmailAccountsPage';
import DoNotContactPage from '@/features/contacts/DoNotContactPage';
import QualityPage from '@/features/quality/QualityPage';
import NotFoundPage from '@/app/errors/NotFoundPage';
import RouteErrorPage from '@/app/errors/RouteErrorPage';

const handle = (title: string): RouteHandle => ({ title });

/**
 * URL map:
 *   /                      → /leads
 *   /leads                 Lead Intelligence (filters in ?status=&q=)
 *   /leads/:leadId         …with that lead's dossier open
 *   /review                Human review queue
 *   /review/:messageId     …with that draft open
 *   /replies               Reply triage
 *   /replies/:leadId       …for that lead
 *   /icp                   ICP Studio
 *   /analytics             Analytics
 *   /email                 Email accounts
 *   /do-not-contact        Do-not-contact list
 *   /quality               Quality figures, stop checks and tuning
 *   anything else          Not found
 */
export const router = createBrowserRouter([
  {
    element: <AppLayout />,
    children: [
      {
        // Pathless: a page that throws shows the error inside the layout.
        errorElement: <RouteErrorPage />,
        children: [
          { index: true, element: <Navigate to={ROUTES.leads} replace /> },
          { path: 'leads/:leadId?', element: <LeadPipelinePage />, handle: handle('Lead intelligence') },
          { path: 'review/:messageId?', element: <OutreachReviewPage />, handle: handle('Outreach review') },
          { path: 'replies/:leadId?', element: <ReplyTriagePage />, handle: handle('Reply triage') },
          { path: 'icp', element: <IcpSettingsPage />, handle: handle('ICP Studio') },
          { path: 'analytics', element: <SalesAnalyticsPage />, handle: handle('Analytics') },
          { path: 'email', element: <EmailAccountsPage />, handle: handle('Email accounts') },
          { path: 'do-not-contact', element: <DoNotContactPage />, handle: handle('Do not contact') },
          { path: 'quality', element: <QualityPage />, handle: handle('Quality') },
          { path: '*', element: <NotFoundPage />, handle: handle('Not found') },
        ],
      },
    ],
  },
]);
