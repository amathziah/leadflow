import { Page } from 'playwright';
import logger from '../../shared/logger.js';

/**
 * Applies baseline page configuration before any script on the target page runs.
 *
 * This contains no fingerprint spoofing. It only normalises the language
 * list so extracted content is stable across machines and CI runs. Note that
 * the browser context (browserService.createPage) uses an ordinary desktop
 * Chrome User-Agent, and pages that present a bot check are skipped, not solved.
 */
export const configurePage = async (page: Page): Promise<void> => {
  try {
    // Keep rendered content deterministic: a page that localises dates, prices
    // or number formats should render the same way for every run, otherwise
    // extraction diffs are noise rather than signal.
    await page.addInitScript(() => {
      Object.defineProperty(navigator, 'languages', {
        get: () => ['en-US', 'en'],
      });
    });

    logger.debug('Baseline page configuration applied (locale normalisation)');
  } catch (error: any) {
    logger.warn(`Could not apply page configuration: ${error.message}`);
  }
};
