import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  DependencyUnavailableError,
  isTransientDependencyError,
  throwIfDependencyDown,
  whileDependenciesRequired,
} from '../../src/shared/dependencyErrors.js';

const gemini = (detail: string) =>
  new Error(`[GoogleGenerativeAI Error]: Error fetching from https://generativelanguage.googleapis.com/v1beta/models/gemini-flash-latest:generateContent: ${detail}`);

test('outages are transient', () => {
  // What the pipeline logged when the laptop woke without a network.
  assert.ok(isTransientDependencyError(gemini('fetch failed')));
  assert.ok(isTransientDependencyError(gemini('[503 Service Unavailable] The model is overloaded.')));
  assert.ok(isTransientDependencyError(gemini('[429 Too Many Requests] Resource has been exhausted')));
  assert.ok(isTransientDependencyError(Object.assign(new Error('getaddrinfo ENOTFOUND x'), { code: 'ENOTFOUND' })));
  assert.ok(isTransientDependencyError(new TypeError('fetch failed', { cause: Object.assign(new Error('connect'), { code: 'ECONNREFUSED' }) })));
  assert.ok(isTransientDependencyError(new DependencyUnavailableError('down')));
});

test('bad requests and bad answers are not', () => {
  assert.ok(!isTransientDependencyError(gemini('[400 Bad Request] API key not valid.')));
  assert.ok(!isTransientDependencyError(gemini('[404 Not Found] models/x is not found')));
  assert.ok(!isTransientDependencyError(new Error('Model response was not a signal array.')));
  // A parse error quotes the model's text; what it says must not decide.
  assert.ok(!isTransientDependencyError(new SyntaxError('Unexpected token \'f\', "fetch failed, service unavailable" is not valid JSON')));
  assert.ok(!isTransientDependencyError(null));
});

test('throwIfDependencyDown rethrows outages only where output is required', async () => {
  // Outside the pipeline: falls through, so the caller falls back as before.
  assert.doesNotThrow(() => throwIfDependencyDown(gemini('fetch failed'), 'Signal model'));

  await whileDependenciesRequired(async () => {
    await Promise.resolve(); // the requirement survives awaits
    assert.throws(() => throwIfDependencyDown(gemini('fetch failed'), 'Signal model'), (err: unknown) =>
      err instanceof DependencyUnavailableError && /^Signal model unavailable: /.test(err.message));
    // A bad answer still falls back, even in the pipeline.
    assert.doesNotThrow(() => throwIfDependencyDown(new Error('Model response was not a signal array.'), 'Signal model'));
  });
});
