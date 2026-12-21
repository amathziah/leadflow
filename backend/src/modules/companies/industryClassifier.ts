/**
 * Industry classifier: predicts a company's industry from text describing what
 * it does. A TF-IDF + logistic-regression model trained in Python by
 * ml/industry-classifier/train.py and exported as JSON; this file reproduces
 * scikit-learn's inference exactly (tests/unit/industryClassifier.test.ts
 * checks it against Python's own predictions).
 *
 * No model call and no network: it runs in well under a millisecond per text.
 * Below the model's confidence threshold the answer is `null` (unknown), so
 * an ICP rule's "if unknown" setting decides instead of a guess.
 */
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export interface IndustryModel {
  kind: 'tfidf-logreg';
  threshold: number;
  classes: string[];
  stopWords: string[];
  ngramRange: [number, number];
  sublinearTf: boolean;
  vocabulary: string[];
  idf: number[];
  coef: number[][];
  intercept: number[];
  trainedOn?: string;
  heldOutAccuracy?: number;
}

export interface IndustryPrediction {
  /** The most likely industry, or null when confidence is below the threshold. */
  industry: string | null;
  /** Probability of the most likely industry. */
  confidence: number;
  /** The most likely industry even when below the threshold. */
  best: string;
  probabilities: Record<string, number>;
}

/** backend/models, from src/modules/companies or dist/modules/companies. */
const DEFAULT_MODEL_PATH = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../../../models/industry-classifier.json',
);

/**
 * Same tokens as scikit-learn's default `token_pattern` `(?u)\b\w\w+\b`:
 * runs of two or more word characters, after lower-casing.
 */
const WORD_RUN = /[\p{L}\p{M}\p{N}_]+/gu;
export const tokenize = (text: string): string[] =>
  (text.toLowerCase().match(WORD_RUN) ?? []).filter((t) => [...t].length >= 2);

export class IndustryClassifier {
  private readonly index: Map<string, number>;
  private readonly stopWords: Set<string>;

  constructor(private readonly model: IndustryModel) {
    if (model.kind !== 'tfidf-logreg') throw new Error(`Unsupported industry model kind: ${model.kind}`);
    this.index = new Map(model.vocabulary.map((term, i) => [term, i]));
    this.stopWords = new Set(model.stopWords);
  }

  get classes(): string[] {
    return this.model.classes;
  }

  get threshold(): number {
    return this.model.threshold;
  }

  /** The TF-IDF vector as feature index -> weight, L2-normalised. */
  private features(text: string): Map<number, number> {
    const tokens = tokenize(text).filter((t) => !this.stopWords.has(t));
    const [minN, maxN] = this.model.ngramRange;
    const counts = new Map<number, number>();
    for (let n = minN; n <= maxN; n++) {
      for (let i = 0; i + n <= tokens.length; i++) {
        const idx = this.index.get(tokens.slice(i, i + n).join(' '));
        if (idx !== undefined) counts.set(idx, (counts.get(idx) ?? 0) + 1);
      }
    }
    let norm = 0;
    for (const [idx, tf] of counts) {
      const weight = (this.model.sublinearTf ? 1 + Math.log(tf) : tf) * this.model.idf[idx];
      counts.set(idx, weight);
      norm += weight * weight;
    }
    norm = Math.sqrt(norm);
    if (norm > 0) for (const [idx, w] of counts) counts.set(idx, w / norm);
    return counts;
  }

  predict(text: string, threshold = this.model.threshold): IndustryPrediction {
    const x = this.features(text);
    const logits = this.model.coef.map((row, k) => {
      let z = this.model.intercept[k];
      for (const [idx, w] of x) z += row[idx] * w;
      return z;
    });
    const max = Math.max(...logits);
    const exps = logits.map((z) => Math.exp(z - max));
    const sum = exps.reduce((a, b) => a + b, 0);
    const probs = exps.map((e) => e / sum);

    let bestIdx = 0;
    for (let k = 1; k < probs.length; k++) if (probs[k] > probs[bestIdx]) bestIdx = k;
    const best = this.model.classes[bestIdx];
    const confidence = probs[bestIdx];
    return {
      industry: x.size > 0 && confidence >= threshold ? best : null,
      confidence,
      best,
      probabilities: Object.fromEntries(this.model.classes.map((c, k) => [c, probs[k]])),
    };
  }
}

const loaded = new Map<string, IndustryClassifier | null>();

/**
 * The classifier from backend/models (or INDUSTRY_MODEL_PATH), loaded once per
 * path. Null when no model file exists: the model is generated, not committed,
 * so callers must work without it.
 */
export const loadIndustryClassifier = (
  modelPath = process.env.INDUSTRY_MODEL_PATH || DEFAULT_MODEL_PATH,
): IndustryClassifier | null => {
  if (!loaded.has(modelPath)) {
    loaded.set(
      modelPath,
      existsSync(modelPath)
        ? new IndustryClassifier(JSON.parse(readFileSync(modelPath, 'utf8')) as IndustryModel)
        : null,
    );
  }
  return loaded.get(modelPath) ?? null;
};
