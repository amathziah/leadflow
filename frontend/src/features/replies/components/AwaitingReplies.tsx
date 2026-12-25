import { useState } from 'react';
import { HelpCircle } from 'lucide-react';
import type { AwaitingReply, ReplyIntent } from '@/shared/api';
import { INTENTS } from '@/features/replies/intents';

type Props = {
  replies: AwaitingReply[];
  onOpen: (leadId: string) => void;
  onDecide: (reply: AwaitingReply, intent: ReplyIntent) => Promise<void>;
};

/** Replies neither the rules nor the model could place, one at a time: a person says what each means. */
export default function AwaitingReplies({ replies, onOpen, onDecide }: Props) {
  const [saving, setSaving] = useState(false);
  const reply = replies[0];
  if (!reply) return null;

  const decide = async (intent: ReplyIntent) => {
    setSaving(true);
    try { await onDecide(reply, intent); } finally { setSaving(false); }
  };

  return (
    <section className="lf-callout tone-attention" role="status">
      <HelpCircle size={16} />
      <div>
        <strong>What does this reply mean?{replies.length > 1 ? ` (1 of ${replies.length})` : ''}</strong>
        <p>
          <button type="button" className="li-text-action" onClick={() => onOpen(reply.lead.id)}>{reply.lead.fullName ? `${reply.lead.fullName}, ` : ''}{reply.lead.companyName}</button>
          {' · '}{new Date(reply.receivedAt).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' })}
        </p>
        <blockquote className="rp-awaiting-text">{reply.rawContent}</blockquote>
        <p className="lf-callout-note">Best guess: {INTENTS[reply.classification].title.toLowerCase()}. {reply.reasoning}</p>
        <div className="rp-awaiting-actions">
          {(Object.keys(INTENTS) as ReplyIntent[]).map((intent) => (
            <button key={intent} type="button" className="btn btn-secondary" disabled={saving} title={INTENTS[intent].effect} onClick={() => decide(intent)}>{INTENTS[intent].title}</button>
          ))}
        </div>
      </div>
    </section>
  );
}
