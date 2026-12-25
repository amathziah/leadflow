import { useState } from 'react';
import { ArrowDownLeft, ArrowUpRight, LineChart, Zap, Cog } from 'lucide-react';
import type { TimelineData, TimelineEvent } from '@/features/replies/types';
import { DECIDED_BY, INTENTS } from '@/features/replies/intents';

const when = (value: string) => {
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? '' : date.toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' });
};
const sentence = (value: string) => value.charAt(0) + value.slice(1).replace(/_/g, ' ').toLowerCase();

const CONVERSATION = new Set(['OUTREACH_SENT', 'RESPONSE_RECEIVED']);
const ACTIVITY = new Set(['SCORE_CHANGE', 'SIGNAL_DETECTED', 'RESEARCH_COMPLETED']);

/**
 * The emails sent to the lead and their replies, oldest first, as a thread.
 * Drafts that were never sent are not part of the conversation; they are
 * counted in a note instead.
 */
export function Conversation({ timeline, contact }: { timeline: TimelineData; contact: string }) {
  const events = timeline.timeline.filter((event) => CONVERSATION.has(event.type)).reverse();
  const isSent = (event: TimelineEvent) => event.type !== 'OUTREACH_SENT' || (event.metadata as { state?: string } | undefined)?.state === 'SENT';
  const messages = events.filter(isSent);
  const unsent = events.length - messages.length;
  const note = unsent > 0 && <p className="rp-thread-note">{unsent} draft{unsent === 1 ? ' was' : 's were'} written for this lead but not sent. Drafts are approved in Human Review.</p>;
  if (!messages.length) {
    return (
      <>
        <p className="rp-thread-empty">No email has been sent to {contact} yet. You can still log a reply they sent another way.</p>
        {note}
      </>
    );
  }
  return (
    <>
      <ol className="rp-thread">
        {messages.map((event, index) => <Message key={`${event.timestamp}-${index}`} event={event} contact={contact} />)}
      </ol>
      {note}
    </>
  );
}

function Message({ event, contact }: { event: TimelineEvent; contact: string }) {
  const meta = (event.metadata ?? {}) as { state?: string; intent?: string; reasoning?: string; decidedBy?: keyof typeof DECIDED_BY; needsReview?: boolean };
  if (event.type === 'RESPONSE_RECEIVED') {
    const intent = meta.intent ? INTENTS[meta.intent as keyof typeof INTENTS] : undefined;
    return (
      <li className="rp-msg is-inbound">
        <header>
          <ArrowDownLeft size={13} aria-hidden="true" />
          <strong>{contact}</strong>
          {intent && <span className={`lf-status tone-${intent.tone}`}><i aria-hidden="true" />{meta.needsReview ? `${intent.title}?` : intent.title}</span>}
          {meta.decidedBy && <span className="lf-chip">{meta.needsReview ? 'needs a person' : DECIDED_BY[meta.decidedBy]}</span>}
          <time dateTime={event.timestamp}>{when(event.timestamp)}</time>
        </header>
        <p>{event.detail}</p>
      </li>
    );
  }
  const sent = meta.state === 'SENT';
  return (
    <li className={`rp-msg is-outbound${sent ? '' : ' is-unsent'}`}>
      <header>
        <ArrowUpRight size={13} aria-hidden="true" />
        <strong>You</strong>
        <span className="lf-chip">{sent ? 'Sent' : `${sentence(meta.state ?? 'Draft')}, not sent`}</span>
        <time dateTime={event.timestamp}>{when(event.timestamp)}</time>
      </header>
      <p>{event.detail}</p>
    </li>
  );
}

const ACTIVITY_ICON = { SCORE_CHANGE: LineChart, SIGNAL_DETECTED: Zap } as const;

/** Score changes and signals; the pipeline's own events behind a toggle. */
export function Activity({ timeline }: { timeline: TimelineData }) {
  const [showPipeline, setShowPipeline] = useState(false);
  const others = timeline.timeline.filter((event) => !CONVERSATION.has(event.type));
  const pipelineCount = others.filter((event) => !ACTIVITY.has(event.type)).length;
  const shown = showPipeline ? others : others.filter((event) => ACTIVITY.has(event.type));

  return (
    <section className="lf-stage rp-activity" aria-labelledby="rp-activity-title">
      <header className="lf-stage-head">
        <div>
          <h3 id="rp-activity-title">Activity</h3>
          <p>{timeline.scoreEvolutionNarrative}</p>
        </div>
        {pipelineCount > 0 && (
          <label className="rp-toggle">
            <input type="checkbox" checked={showPipeline} onChange={(event) => setShowPipeline(event.target.checked)} />
            Show pipeline events ({pipelineCount})
          </label>
        )}
      </header>
      {shown.length ? (
        <ol className="rp-activity-list">
          {shown.map((event, index) => {
            const Icon = ACTIVITY_ICON[event.type as keyof typeof ACTIVITY_ICON] ?? Cog;
            const title = event.type === 'SCORE_CHANGE' ? 'Score changed'
              : event.type === 'SIGNAL_DETECTED' ? event.headline
              : sentence(event.type);
            return (
              <li key={`${event.timestamp}-${index}`} className={ACTIVITY.has(event.type) ? '' : 'is-pipeline'}>
                <span className="rp-activity-icon"><Icon size={13} /></span>
                <div>
                  <strong>{title}</strong>
                  {event.detail && <p>{event.detail}</p>}
                </div>
                <time dateTime={event.timestamp}>{when(event.timestamp)}</time>
              </li>
            );
          })}
        </ol>
      ) : (
        <p className="agent-trace-muted">No score changes or signals yet{pipelineCount ? '; the pipeline events are hidden.' : '.'}</p>
      )}
    </section>
  );
}
