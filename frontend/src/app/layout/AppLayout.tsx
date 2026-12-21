import { useEffect, useState } from 'react';
import { Outlet, useMatches } from 'react-router';
import type { RouteHandle } from '@/app/routes';
import { useServerHealth } from '@/app/useServerHealth';
import Sidebar from './Sidebar';
import Topbar from './Topbar';

/** The page title of the deepest route that declares one. */
function useRouteTitle() {
  const matches = useMatches();
  const handle = [...matches].reverse().find((m) => (m.handle as RouteHandle | undefined)?.title)?.handle as RouteHandle | undefined;
  return handle?.title ?? 'LeadFlow AI';
}

/** Sidebar + top bar around whichever page the URL selects. */
export default function AppLayout() {
  const [sidebarCollapsed, setSidebarCollapsed] = useState(false);
  const { online, gemini } = useServerHealth();
  const title = useRouteTitle();

  useEffect(() => {
    document.title = `${title} · LeadFlow AI`;
  }, [title]);

  return (
    <div className={`app-root ${sidebarCollapsed ? 'sidebar-collapsed' : ''}`}>
      <Sidebar collapsed={sidebarCollapsed} onToggle={() => setSidebarCollapsed((c) => !c)} online={online} gemini={gemini} />
      <div className="main-area">
        <Topbar title={title} online={online} gemini={gemini} />
        <main className="page-content">
          <Outlet />
        </main>
      </div>
    </div>
  );
}
