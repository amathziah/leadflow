import { ArrowDownRight, ArrowUpRight, Minus } from 'lucide-react';
import type { TriageResult } from '@/features/replies/types';
import { DECIDED_BY, INTENTS } from '@/features/replies/intents';
import { statusMeta } from '@/features/leads/leadStatus';

/** The classification of the reply just logged, and what it changed on the lead. */
export default function TriageOutcome({ result }: { result: TriageResult }) {
  const intent = INTENTS[result.classification];
  const delta = result.previousScore === null ? null : result.reScoredTotal - result.previousScore;
  const status = statusMeta(result.newLeadStatus);

  return (
    <section className={`rp-outcome tone-${intent.tone}`} aria-labelledby="rp-outcome-title" role="status">
      <div className="rp-outcome-main">
        <span className="rp-outcome-kicker">{result.needsReview ? 'Best guess, please check above' : `Read ${DECIDED_BY[result.decidedBy]}`} · {Math.round(result.confidence * 100)}% confidence</span>
        <h3 id="rp-outcome-title">{intent.title}</h3>
        <p>{result.reasoning || 'No reasoning was returned.'}</p>
      </div>
      <dl className="rp-outcome-facts">
        <div>
          <dt>Lead is now</dt>
          <dd><span className={`lf-status tone-${status.tone}`}><i aria-hidden="true" />{status.label}</span><small>{intent.effect}</small></dd>
        </div>
        <div>
          <dt>Score</dt>
          <dd>
            <strong>{result.reScoredTotal}<small> / 100</small></strong>
            <small className="rp-delta">
              {delta === null ? 'No earlier score' : <>{delta > 0 ? <ArrowUpRight size={12} /> : delta < 0 ? <ArrowDownRight size={12} /> : <Minus size={12} />}{delta > 0 ? `+${delta}` : delta} from {result.previousScore}</>}
            </small>
          </dd>
        </div>
      </dl>
    </section>
  );
}
