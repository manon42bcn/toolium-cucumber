const assert = require('node:assert/strict');
const { test } = require('node:test');
const { setTimeout: delay } = require('node:timers/promises');
const { resolve } = require('node:path');
const { loadWithVscode, uri } = require('./resources/helpers/vscode');

/** Wait for the view to process a simulated formatter flush. */
async function waitForHtml(panel, pattern) {
  for (let attempt = 0; attempt < 50; attempt++) {
    if (pattern.test(panel.webview.html)) {
      return;
    }
    await delay(30);
  }
  assert.match(panel.webview.html, pattern);
}

test('follows a running step and retains partial results when the user cancels the launch', async () => {
  let trackerFactory, terminate, handleAction, opened, terminalShown;
  let output = '{"event":"runStarted","version":1}\n{"event":"runFinished"}\n';
  const panel = { webview: { onDidReceiveMessage: (handler) => { handleAction = handler; } },
    onDidDispose() {}, reveal() {}, dispose() {} };
  const file = resolve('invented', 'sky.feature');
  const range = { start: { line: 3 } };
  const document = { lineCount: 4, lineAt: (line) => { assert.equal(line, 3); return { range }; } };
  const terminal = { processId: Promise.resolve(42), show: () => { terminalShown = true; } };
  const vscode = {
    Uri: { file: uri },
    ViewColumn: { Beside: -2 },
    Disposable: class {
      /** Store the cleanup hook supplied by the view. */
      constructor(dispose) { this.dispose = dispose; }
    },
    window: {
      createWebviewPanel: () => panel, terminals: [terminal], visibleTextEditors: [{ document, viewColumn: 1 }],
      showTextDocument: async (target, options) => { opened = { target, options }; }
    },
    commands: { registerCommand: () => ({}) },
    debug: {
      registerDebugAdapterTrackerFactory: (_, factory) => { trackerFactory = factory; return {}; },
      onDidTerminateDebugSession: (handler) => { terminate = handler; return {}; }
    },
    workspace: { openTextDocument: async (target) => { assert.equal(target.fsPath, file); return document; }, fs: {
      stat: async () => ({ mtime: 1, size: Buffer.byteLength(output) }),
      readFile: async () => Buffer.from(output)
    } }
  };
  const context = { subscriptions: [] };
  const { registerScenarioResultsView } = loadWithVscode('../scenario-results-view', vscode);
  registerScenarioResultsView(context);
  const session = { id: 'synthetic', configuration: {
    module: 'behave',
    cwd: resolve('invented'),
    args: ['-f', 'toolium_cucumber_results:ResultsFormatter', '-o', 'results.jsonl']
  } };
  try {
    const tracker = trackerFactory.createDebugAdapterTracker(session);
    tracker.onWillStartSession();
    assert.match(panel.webview.html, /Waiting for scenario results/);
    await delay(0);
    output = [
      { event: 'runStarted', version: 1 },
      { event: 'scenarioStarted', scenarioId: 1, name: 'Watch the sky' },
      { event: 'step', scenarioId: 1, stepId: 1, keyword: 'When', name: 'I wait' },
      { event: 'stepStarted', scenarioId: 1, stepId: 1 },
      { event: 'step', scenarioId: 1, stepId: 2, keyword: 'Then', name: 'I see a star', location: { file, line: 4 } },
      { event: 'stepFinished', scenarioId: 1, stepId: 2, status: 'failed', error: 'Unexpected cloud' }
    ].map((event) => JSON.stringify(event)).join('\n') + '\n';
    await waitForHtml(panel, /class="status running"/);
    tracker.onWillReceiveMessage({ type: 'request', command: 'disconnect' });
    await terminate(session);
    assert.match(panel.webview.html, /Cancelled/);
    assert.match(panel.webview.html, /When I wait/);
    assert.doesNotMatch(panel.webview.html, /class="status running"/);
    const nonce = /<script nonce="([^"]+)"/.exec(panel.webview.html)[1];
    await handleAction({ action: 'location', index: 0, nonce: 'stale' });
    assert.equal(opened, undefined);
    await handleAction({ action: 'location', index: 0, nonce });
    assert.equal(opened.target, document);
    assert.equal(opened.options.selection, range);
    tracker.onDidSendMessage({ type: 'request', command: 'runInTerminal', seq: 3 });
    tracker.onWillReceiveMessage({ type: 'response', command: 'runInTerminal', request_seq: 3,
      success: true, body: { shellProcessId: 42 } });
    await handleAction({ action: 'terminal', nonce });
    assert.equal(terminalShown, true);
  } finally {
    for (const subscription of context.subscriptions) {
      subscription.dispose?.();
    }
  }
});
