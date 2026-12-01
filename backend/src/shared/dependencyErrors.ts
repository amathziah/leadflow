import { AsyncLocalStorage } from 'node:async_hooks';

/**
 * Outages versus bad answers.
 *
 * Each AI stage falls back (a template draft, a deterministic dossier, no
 * signals) when its model call fails. That is right for a bad answer, and
 * fine for a one-off action a person is watching. In the queued pipeline it
 * is wrong when the failure is an outage (no network, the model API down or
 * rate-limited): the run would end with template output marked ready for
 * review, as if the lead had been researched. That happened when a laptop
 * slept mid-run and woke briefly without a network.
 *
 * So inside `whileDependenciesRequired`, a catch block calls
 * `throwIfDependencyDown(err)` first: an outage aborts the run with
 * DependencyUnavailableError, which the queue retries later without using an
 * attempt; anything else falls back as before. Outside it, nothing changes.
 */

export class DependencyUnavailableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'DependencyUnavailableError';
  }
}

/** Connection-level failures, and HTTP statuses that mean "try again later". */
const TRANSIENT_MESSAGE = /fetch failed|network error|socket hang up|timed? ?out|aborted|ENOTFOUND|EAI_AGAIN|ECONNRESET|ECONNREFUSED|ETIMEDOUT|EHOSTUNREACH|ENETUNREACH|\[(429|500|502|503|504)\b|Too Many Requests|Service Unavailable|overloaded|RESOURCE_EXHAUSTED|UNAVAILABLE/i;
const TRANSIENT_CODE = /^(ENOTFOUND|EAI_AGAIN|ECONNRESET|ECONNREFUSED|ETIMEDOUT|EHOSTUNREACH|ENETUNREACH|UND_ERR_\w+)$/;

/** True when an error looks like an outage rather than a bad request or answer. */
export const isTransientDependencyError = (err: unknown): boolean => {
  for (let e: any = err, depth = 0; e && depth < 4; e = e.cause, depth++) {
    if (e instanceof DependencyUnavailableError) return true;
    // A parse error quotes the model's text, which could say anything.
    if (e instanceof SyntaxError) return false;
    if (typeof e.code === 'string' && TRANSIENT_CODE.test(e.code)) return true;
    if (typeof e.status === 'number' && [429, 500, 502, 503, 504].includes(e.status)) return true;
    const message = typeof e === 'string' ? e : e.message;
    if (typeof message === 'string' && TRANSIENT_MESSAGE.test(message)) return true;
  }
  return false;
};

const required = new AsyncLocalStorage<true>();

/** Run `fn` so that outages abort it instead of falling back. */
export const whileDependenciesRequired = <T>(fn: () => Promise<T>): Promise<T> => required.run(true, fn);

/** In a fallback catch block: rethrow outages when the caller requires real output. */
export const throwIfDependencyDown = (err: unknown, what: string) => {
  // A spent budget must stop the run everywhere, never turn into a template.
  if ((err as any)?.name === 'BudgetExceededError') throw err;
  if (required.getStore() && isTransientDependencyError(err)) {
    const message = String((err as any)?.message || err).split('\n')[0].slice(0, 300);
    throw new DependencyUnavailableError(`${what} unavailable: ${message}`);
  }
};
