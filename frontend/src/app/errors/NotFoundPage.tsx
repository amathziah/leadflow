import { Link, useLocation } from 'react-router';
import { Compass } from 'lucide-react';
import { ROUTES } from '@/app/routes';

/** Shown for any URL that matches no route. */
export default function NotFoundPage() {
  const { pathname } = useLocation();
  return (
    <div className="li-state route-state">
      <span className="li-state-icon"><Compass size={19} /></span>
      <strong>Page not found</strong>
      <p>Nothing lives at <code>{pathname}</code>.</p>
      <Link to={ROUTES.leads} className="btn btn-primary">Go to Lead Intelligence</Link>
    </div>
  );
}
