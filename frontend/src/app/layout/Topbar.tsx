import { AlertCircle, ChevronRight } from 'lucide-react';
import type { ConfigStatus } from '@/shared/api';

interface Props {
  title: string;
  online: boolean | null;
  gemini: ConfigStatus['gemini'] | null;
}

export default function Topbar({ title, online, gemini }: Props) {
  return (
    <header className="topbar">
      <div>
        <div className="topbar-breadcrumb">
          <span>LeadFlow AI</span>
          <ChevronRight size={13} />
          <span className="topbar-current">{title}</span>
        </div>
      </div>

      <div className="topbar-actions">
        {/* The startup model call failed or too many AI stages fell back. */}
        {online && gemini?.alert?.active && (
          <div className="alert alert-error topbar-offline" role="alert" title={gemini.alert.reasons.join('\n')}>
            <AlertCircle size={13} />
            AI model alert — drafts are falling back to templates. {gemini.alert.reasons[0]?.slice(0, 140)}
          </div>
        )}
        {online === false && (
          <div className="alert alert-error topbar-offline">
            <AlertCircle size={13} />
            Backend offline — run <code style={{ fontFamily: 'monospace', marginLeft: 4 }}>npm run dev</code>
          </div>
        )}
      </div>
    </header>
  );
}
