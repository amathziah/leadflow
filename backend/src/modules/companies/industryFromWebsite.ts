/**
 * Industry from a company's own homepage, by the trained industry classifier
 * (industryClassifier.ts): no model call, and grounded in what the company
 * says about itself rather than a model's memory of it.
 */
import { prisma } from '../../db/prisma.js';
import logger from '../../shared/logger.js';
import { fetchPage } from '../evidence/fetcher.js';
import { extractPage, type ExtractedPage } from '../evidence/htmlText.js';
import { EvidenceService } from '../evidence/evidenceService.js';
import { loadIndustryClassifier } from './industryClassifier.js';

/** How much of the page body the model reads, after the title and description. */
const PAGE_START_CHARS = 1_500;

/**
 * The classifier was trained on YC's industry names. "B2B" there means
 * software and services sold to businesses, but ICP rules are written as
 * "SaaS" or "B2B SaaS", which a bare "B2B" does not match. The stored label
 * says what the class means, so those rules match it; the other names already
 * read as industries.
 */
export const ICP_LABELS: Record<string, string> = {
  B2B: 'B2B SaaS',
};

/** The text the classifier reads: what the page says it is, then how it starts. */
export const industryText = (page: Pick<ExtractedPage, 'title' | 'description' | 'text'>): string =>
  [page.title, page.description, page.text.slice(0, PAGE_START_CHARS)].filter(Boolean).join('. ');

export interface WebsiteIndustry {
  /** The industry as stored on the company, or null when the model is unsure. */
  industry: string | null;
  /** The model's own class name for its best guess. */
  predicted: string;
  confidence: number;
  url: string;
}

/**
 * Classify a company's industry from its homepage. Uses the stored homepage
 * when the crawl already has it; otherwise fetches it and stores it as
 * evidence, so the crawl later finds it unchanged and does not fetch it twice.
 * Returns null when there is no model file or the page cannot be read: the
 * caller then falls back to what it had.
 */
export const industryFromWebsite = async (company: {
  id: string;
  domain: string;
  website: string | null;
}): Promise<WebsiteIndustry | null> => {
  const classifier = loadIndustryClassifier();
  if (!classifier) return null;
  const homeUrl = company.website || `https://${company.domain}`;

  try {
    let page: { url: string; title: string | null; description: string | null; text: string };
    const stored = await prisma.evidenceDocument.findFirst({
      where: { companyId: company.id, retiredAt: null, url: { in: [homeUrl, `${homeUrl}/`, `https://${company.domain}/`, `https://www.${company.domain}/`] } },
      orderBy: { fetchedAt: 'desc' },
    });
    if (stored) {
      // The stored text has no meta description; the title and body suffice.
      page = { url: stored.url, title: stored.title, description: null, text: stored.text };
    } else {
      const fetched = await fetchPage(homeUrl);
      if (fetched.status >= 400 || !fetched.html) return null;
      const extracted = extractPage(fetched.html, fetched.finalUrl);
      if (!extracted.text.trim()) return null;
      await EvidenceService.storeDocument(company.id, fetched.finalUrl, fetched.status, extracted);
      page = { url: fetched.finalUrl, ...extracted };
    }

    const prediction = classifier.predict(industryText(page));
    return {
      industry: prediction.industry ? ICP_LABELS[prediction.industry] ?? prediction.industry : null,
      predicted: prediction.best,
      confidence: prediction.confidence,
      url: page.url,
    };
  } catch (error) {
    logger.warn(`Industry classifier could not read ${homeUrl}: ${(error as Error).message}`);
    return null;
  }
};
