import { useEffect, useRef } from 'react';
import { Loader2, Zap } from 'lucide-react';
import type { LeadItem } from '@/shared/api';
import { statusMeta } from '@/features/leads/leadStatus';

type Props = {
  lead: LeadItem;
  selected: boolean;
  processing: boolean;
  onSelect: () => void;
};

/** One row of the lead list: who, how they score, and where they are in the pipeline. */
export default function LeadListItem({ lead, selected, processing, onSelect }: Props) {
  const status = statusMeta(lead.status);
  const ref = useRef<HTMLButtonElement>(null);
  // Keep the selected lead in view, e.g. when it was opened from a link.
  useEffect(() => { if (selected) ref.current?.scrollIntoView({ block: 'nearest' }); }, [selected]);
  // The list loads only the latest few signals; the count covers all of them.
  const signalCount = (lead.company as { _count?: { signals?: number } } | undefined)?._count?.signals ?? lead.company?.signals?.length ?? 0;
  // A disqualified lead's stored score is from an earlier run, so it is not shown.
  const score = lead.status === 'DISQUALIFIED' || lead.status === 'FIT_REVIEW' ? null : lead.leadScore;

  return (
    <li>
      <button
        ref={ref}
        type="button"
        className={`lf-row${selected ? ' is-selected' : ''}`}
        onClick={onSelect}
        aria-current={selected ? 'true' : undefined}
      >
        <span className="lf-avatar" aria-hidden="true">{lead.companyName?.slice(0, 2).toUpperCase() || '—'}</span>
        <span className="lf-row-main">
          <span className="lf-row-line">
            <strong title={lead.companyName}>{lead.companyName}</strong>
            {score != null
              ? <span className="lf-row-score" title="Lead score">{score}</span>
              : <span className="lf-row-score is-empty">–</span>}
          </span>
          <span className="lf-row-sub">
            {lead.fullName || 'No contact yet'}{lead.role ? ` · ${lead.role}` : ''}
          </span>
          <span className="lf-row-line">
            <span className={`lf-status tone-${status.tone}`}>
              {processing ? <Loader2 size={11} className="animate-spin" /> : <i aria-hidden="true" />}
              {processing ? 'Running pipeline' : status.label}
            </span>
            {signalCount > 0 && <span className="lf-row-signals" title={`${signalCount} buying signal${signalCount === 1 ? '' : 's'}`}><Zap size={11} />{signalCount}</span>}
          </span>
        </span>
      </button>
    </li>
  );
}
