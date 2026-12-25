import test from 'node:test';
import assert from 'node:assert/strict';
import { regressions, unmeasured } from '../../evals/lib/baseline.js';

test('a new version must not be worse; any extra false claim is worse', () => {
  assert.deepEqual(regressions({ agreement: 0.95, falseSupported: 0 }, { agreement: 0.94, falseSupported: 0 }), []);
  assert.equal(regressions({ agreement: 0.95 }, { agreement: 0.9 }).length, 1);
  assert.equal(regressions({ falseSupported: 0 }, { falseSupported: 0.005 }).length, 1);
  assert.equal(regressions({ agreement: 0.95 }, {}).length, 1);
});

test('a version or model without an accepted evaluation is reported', () => {
  const baseline = { verifier: { version: 'v1', model: 'a', measuredAt: '', metrics: {} } };
  assert.deepEqual(unmeasured(baseline, { verifier: { version: 'v1', model: 'a' } }), []);
  assert.equal(unmeasured(baseline, { verifier: { version: 'v2', model: 'a' } }).length, 1);
  assert.equal(unmeasured(baseline, { verifier: { version: 'v1', model: 'b' } }).length, 1);
});
