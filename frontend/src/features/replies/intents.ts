import type { StatusTone } from '@/features/leads/leadStatus';
import type { TriageIntent } from '@/features/replies/types';

/** What each classified intent means, and what it does to the lead. */
export const INTENTS: Record<TriageIntent, { title: string; tone: StatusTone; effect: string }> = {
  INTERESTED: { title: 'Interested', tone: 'good', effect: 'Marked as responded: a meeting was requested.' },
  FOLLOW_UP: { title: 'Follow up', tone: 'attention', effect: 'Marked as responded: an objection or question to handle.' },
  NOT_INTERESTED: { title: 'Not interested', tone: 'stop', effect: 'Marked as lost.' },
  UNSUBSCRIBE: { title: 'Unsubscribe', tone: 'stop', effect: 'Marked as lost: they asked not to be contacted.' },
};
