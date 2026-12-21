import { NavLink } from 'react-router';
import { AlertCircle, CheckCircle2, TrendingUp } from 'lucide-react';
import type { ConfigStatus } from '@/shared/api';
import { NAV_SECTIONS } from '@/app/navigation';

interface Props {
  collapsed: boolean;
  onToggle: () => void;
  online: boolean | null;
  gemini: ConfigStatus['gemini'] | null;
}

export default function Sidebar({ collapsed, onToggle, online, gemini }: Props) {
  return (
    <aside className="sidebar">
      <button
        className="sidebar-logo sidebar-logo-toggle"
        type="button"
        onClick={onToggle}
        aria-label={collapsed ? 'Expand sidebar' : 'Collapse sidebar'}
        aria-expanded={!collapsed}
        aria-controls="primary-navigation"
        title={collapsed ? 'Expand sidebar' : 'Collapse sidebar'}
      >
        <div className="sidebar-logo-icon">
          <TrendingUp size={16} strokeWidth={2.5} />
        </div>
        <div className="sidebar-logo-text">
          <span className="sidebar-logo-name">
            LeadFlow<span style={{ color: 'var(--brand)' }}>AI</span>
          </span>
          <span className="sidebar-logo-tag">Intelligence Engine</span>
        </div>
      </button>

      <nav className="sidebar-nav" id="primary-navigation" aria-label="Primary navigation">
        {NAV_SECTIONS.map((section) => (
          <div key={section.label}>
            <p className="nav-section-label">{section.label}</p>
            {section.items.map(({ to, label, icon: Icon, badge, badgeClass }) => (
              // NavLink marks the current section (including /leads/:id) with
              // `active` and aria-current="page".
              <NavLink key={to} to={to} className={({ isActive }) => `nav-item ${isActive ? 'active' : ''}`} aria-label={label} title={label}>
                <Icon className="nav-icon" />
                <span className="nav-label">{label}</span>
                {badge && <span className={`nav-badge ${badgeClass || ''}`}>{badge}</span>}
              </NavLink>
            ))}
          </div>
        ))}
      </nav>

      <div className="sidebar-footer">
        <div className="engine-card" title={online ? 'Backend API is responding' : 'Backend API status'}>
          <span
            className={`engine-dot ${online === null ? '' : online ? 'online' : 'offline'}`}
            style={online === null ? { background: 'var(--text-secondary)' } : undefined}
          />
          <div className="engine-info">
            <span className="engine-status">{online === null ? 'Checking...' : online ? 'API Online' : 'API Offline'}</span>
            <span className="engine-sub">{engineDetail(online, gemini)}</span>
          </div>
          {online !== null && (online
            ? <CheckCircle2 size={13} style={{ color: 'var(--success)', flexShrink: 0 }} />
            : <AlertCircle size={13} style={{ color: 'var(--danger)', flexShrink: 0 }} />)}
        </div>
      </div>
    </aside>
  );
}

function engineDetail(online: boolean | null, gemini: ConfigStatus['gemini'] | null) {
  if (!online) return 'Start backend on :4000';
  if (gemini?.alert?.active) return 'AI model alert';
  if (!gemini?.configured) return 'AI off: templates only';
  if (gemini.fallbackRate != null) return `AI working · ${Math.round(gemini.fallbackRate * 100)}% fallbacks`;
  return 'AI configured';
}
