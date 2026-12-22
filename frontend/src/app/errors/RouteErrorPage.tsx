import { Link, isRouteErrorResponse, useRouteError } from 'react-router';
import { AlertCircle } from 'lucide-react';
import { ROUTES } from '@/app/routes';

/** Shown inside the layout when a page crashes, so the sidebar still works. */
export default function RouteErrorPage() {
  const error = useRouteError();
  const message = isRouteErrorResponse(error)
    ? `${error.status} ${error.statusText}`
    : error instanceof Error
      ? error.message
      : 'Something went wrong while showing this page.';
  return (
    <div className="li-state route-state" role="alert">
      <span className="li-state-icon"><AlertCircle size={19} /></span>
      <strong>This page hit an error</strong>
      <p>{message}</p>
      <Link to={ROUTES.leads} className="btn btn-secondary">Back to Lead Intelligence</Link>
    </div>
  );
}
