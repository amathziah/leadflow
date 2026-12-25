import type { ReplyIntent } from '@/shared/api';

export type TriageIntent = ReplyIntent;

export type TriageResult = {
  classification: TriageIntent;
  confidence: number;
  reasoning: string;
  leadId: string;
  newLeadStatus: string;
  reScoredTotal: number;
  previousScore: number | null;
  decidedBy: 'rule' | 'model' | 'person';
  /** Nobody is sure yet: a person must say what it means. */
  needsReview: boolean;
  responseId: string;
};

export type TimelineEvent = {
  type: string;
  headline: string;
  detail: string;
  timestamp: string;
  metadata?: Record<string, unknown>;
};

export type TimelineData = {
  leadId: string;
  currentScore: number | null;
  previousScore: number | null;
  scoreDelta: number;
  scoreEvolutionNarrative: string;
  timeline: TimelineEvent[];
};
