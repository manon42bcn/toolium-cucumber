const { test } = require('node:test');
const assert = require('node:assert/strict');
const { resolve } = require('node:path');
const { Script } = require('node:vm');
const { readScenarioResults, scenarioResultsHtml } = require('../out/scenario-results');

test('shows an activity indicator only while the results session is running', () => {
  assert.match(scenarioResultsHtml([], 'running'), /class="run-spinner" aria-hidden="true"/);
  for (const state of ['finished', 'cancelled', 'interrupted']) {
    assert.doesNotMatch(scenarioResultsHtml([], state), /class="run-spinner"/);
  }
});

test('groups outline rows by location and renders steps in declaration order as plain text', () => {
  const location = { file: resolve('invented', 'cart.feature'), line: 3 };
  const standardRow = { ...location, line: 8 };
  const premiumRow = { ...location, line: 9 };
  const report = [
    { event: 'runStarted', version: 1 },
    { event: 'feature', name: 'Cart' },
    { event: 'scenarioStarted', scenarioId: 1, name: 'Standard', location: standardRow,
      example: { name: 'Apply discount', location, rowLine: 8 } },
    { event: 'scenarioFinished', scenarioId: 1, status: 'passed' },
    { event: 'scenarioStarted', scenarioId: 2, name: 'Premium', location: premiumRow,
      example: { name: 'Apply discount', location, rowLine: 9 } },
    { event: 'step', scenarioId: 2, stepId: 1, keyword: 'Given', name: 'a cart' },
    { event: 'step', scenarioId: 2, stepId: 2, keyword: 'Then', name: 'the total is 80', location },
    { event: 'stepFinished', scenarioId: 2, stepId: 2, status: 'failed', error: 'Expected <80> & got 90' },
    { event: 'stepFinished', scenarioId: 2, stepId: 1, status: 'passed', duration: 0.25 },
    { event: 'scenarioFinished', scenarioId: 2, status: 'failed' },
    { event: 'scenarioStarted', scenarioId: 3, name: 'Open cart', location },
    { event: 'scenarioFinished', scenarioId: 3, status: 'hook_error', error: 'Setup failed\nTraceback' },
    { event: 'runFinished' }
  ].map((event) => JSON.stringify(event)).join('\n');
  const actions = { nonce: 'synthetic', locations: [], terminal: true };
  const html = scenarioResultsHtml(readScenarioResults(report).scenarios, 'finished', actions);
  assert.equal(html.match(/<h2><button[^>]+>Apply discount<\/button><\/h2>/g)?.length, 1);
  assert.match(html, /data-location="1">Standard<\/button>/);
  assert.match(html, /data-location="2">Premium<\/button>/);
  assert.match(html, /data-location="4">Open cart<\/button>/);
  assert.match(html, /1 passed.*2 failed/);
  assert.match(html, /Examples line 8/);
  assert.match(html, /Examples line 9/);
  assert.match(html, /0\.25 s/);
  assert.match(html, /Expected &lt;80&gt; &amp; got 90/);
  assert.ok(html.indexOf('Given a cart') < html.indexOf('Then the total is 80'));
  assert.match(html, /<details class="error" data-detail="scenario-3-error"><summary>Setup failed<\/summary>/);
  assert.match(html, /id="only-failures" aria-pressed="false">Only Failures/);
  assert.match(html, /id="next-failure">Next Failure/);
  assert.match(html, /data-anchor="scenario-2-step-2" data-failure/);
  assert.match(html, /data-anchor="scenario-3" data-failure/);
  assert.doesNotMatch(html, /data-anchor="scenario-1" data-failure/);
  assert.doesNotThrow(() => new Script(/<script nonce="synthetic">([\s\S]+?)<\/script>/.exec(html)[1]));
  assert.match(html, /Go to Step/);
  assert.match(html, /Go to Scenario/);
  assert.match(html, /Show Terminal/);
  assert.deepEqual(actions.locations, [location, standardRow, premiumRow, location, location, location]);
});

test('shows a running step and ignores a partial record until Behave flushes it', () => {
  const source = [
    '{"event":"runStarted","version":1}',
    '{"event":"scenarioStarted","scenarioId":1,"name":"Watch the sky"}',
    '{"event":"step","scenarioId":1,"stepId":1,"keyword":"When","name":"I wait"}',
    '{"event":"stepStarted","scenarioId":1,"stepId":1}',
    '{"event":"stepFinished"'
  ].join('\n');
  const report = readScenarioResults(source, true);
  assert.equal(report.complete, false);
  assert.match(scenarioResultsHtml(report.scenarios, 'running'), /class="status running"/);
  const cancelled = scenarioResultsHtml(report.scenarios, 'cancelled');
  assert.match(cancelled, /Cancelled/);
  assert.doesNotMatch(cancelled, /class="status running"/);
});

test('rejects incomplete or unsupported reports', () => {
  assert.throws(() => readScenarioResults('{"event":"runStarted","version":1}'), /incomplete/);
  assert.throws(() => readScenarioResults('{"event":"runStarted","version":2}\n{"event":"runFinished"}'),
    /unsupported format/);
});
