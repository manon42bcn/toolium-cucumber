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
  let terminalHidden = 0;
  let showScenarioResults = false;
  let hideTerminalOnStart = true;
  let output = '{"event":"runStarted","version":1}\n{"event":"runFinished"}\n';
  const panel = { webview: { onDidReceiveMessage: (handler) => { handleAction = handler; } },
    onDidDispose() {}, reveal() {}, dispose() {} };
  const file = resolve('invented', 'sky.feature');
  const range = { start: { line: 3 } };
  const document = { lineCount: 4, lineAt: (line) => { assert.equal(line, 3); return { range }; } };
  const terminal = { processId: Promise.resolve(42), show: () => { terminalShown = true; },
    hide: () => { terminalHidden++; } };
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
    workspace: { getConfiguration: () => ({ get: (name) => ({ showScenarioResults, hideTerminalOnStart })[name] }),
      openTextDocument: async (target) => { assert.equal(target.fsPath, file); return document; }, fs: {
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
    args: ['sky.feature:4', '-f', 'toolium_cucumber_results:ResultsFormatter', '-o', 'results.jsonl']
  } };
  try {
    assert.equal(trackerFactory.createDebugAdapterTracker(session), undefined);
    await terminate(session);
    assert.equal(panel.webview.html, undefined);
    showScenarioResults = true;
    const tracker = trackerFactory.createDebugAdapterTracker(session);
    tracker.onWillStartSession();
    assert.match(panel.webview.html, /Waiting for scenario results/);
    const viewId = /const viewId = "([^"]+)"/.exec(panel.webview.html)[1];
    tracker.onDidSendMessage({ type: 'request', command: 'runInTerminal', seq: 3 });
    tracker.onWillReceiveMessage({ type: 'response', command: 'runInTerminal', request_seq: 2,
      success: true, body: { shellProcessId: 42 } });
    await delay(0);
    assert.equal(terminalHidden, 0);
    tracker.onWillReceiveMessage({ type: 'response', command: 'runInTerminal', request_seq: 3,
      success: true, body: { shellProcessId: 42 } });
    await delay(0);
    assert.equal(terminalHidden, 1);
    output = [
      { event: 'runStarted', version: 1 },
      { event: 'scenarioStarted', scenarioId: 3, name: 'Unselected scenario', location: { file, line: 2 } },
      { event: 'scenarioFinished', scenarioId: 3, status: 'skipped' },
      { event: 'scenarioStarted', scenarioId: 1, name: 'Watch the sky', location: { file, line: 8 },
        example: { name: 'Watch the sky outline', location: { file, line: 4 }, rowLine: 8 } },
      { event: 'step', scenarioId: 1, stepId: 1, keyword: 'When', name: 'I wait' },
      { event: 'stepStarted', scenarioId: 1, stepId: 1 },
      { event: 'step', scenarioId: 1, stepId: 2, keyword: 'Then', name: 'I see a star', location: { file, line: 4 } },
      { event: 'stepFinished', scenarioId: 1, stepId: 2, status: 'failed', error: 'Unexpected cloud' },
      { event: 'scenarioStarted', scenarioId: 2, name: 'Watch the sunrise', location: { file, line: 9 },
        example: { name: 'Watch the sky outline', location: { file, line: 4 }, rowLine: 9 } }
    ].map((event) => JSON.stringify(event)).join('\n') + '\n';
    await waitForHtml(panel, /class="status running"/);
    assert.ok(panel.webview.html.includes(`const viewId = "${viewId}"`));
    tracker.onWillReceiveMessage({ type: 'request', command: 'disconnect' });
    await terminate(session);
    assert.match(panel.webview.html, /Cancelled/);
    assert.match(panel.webview.html, /When I wait/);
    assert.match(panel.webview.html, /Watch the sunrise/);
    assert.doesNotMatch(panel.webview.html, /Unselected scenario/);
    assert.doesNotMatch(panel.webview.html, /class="status running"/);
    const nonce = /<script nonce="([^"]+)"/.exec(panel.webview.html)[1];
    await handleAction({ action: 'location', index: 0, nonce: 'stale' });
    assert.equal(opened, undefined);
    await handleAction({ action: 'location', index: 0, nonce });
    assert.equal(opened.target, document);
    assert.equal(opened.options.selection, range);
    await handleAction({ action: 'terminal', nonce });
    assert.equal(terminalShown, true);

    hideTerminalOnStart = false;
    const featureSession = { ...session, configuration: { ...session.configuration,
      noDebug: true, env: { PROFILE: 'smoke' }, args: ['sky.feature', ...session.configuration.args.slice(1)] } };
    const visibleTracker = trackerFactory.createDebugAdapterTracker(featureSession);
    visibleTracker.onWillStartSession();
    visibleTracker.onDidSendMessage({ type: 'request', command: 'runInTerminal', seq: 4 });
    visibleTracker.onWillReceiveMessage({ type: 'response', command: 'runInTerminal', request_seq: 4,
      success: true, body: { shellProcessId: 42 } });
    await delay(0);
    assert.equal(terminalHidden, 1);
    output += '{"event":"runFinished"}\n';
    await waitForHtml(panel, /Unselected scenario/);
    await terminate(featureSession);
    const retryMessage = () => ({ action: 'retry', index: 2,
      nonce: /<script nonce="([^"]+)"/.exec(panel.webview.html)[1] });
    const retryClick = retryMessage();
    let attempts = 0;
    let retrySession;
    vscode.debug.startDebugging = async (folder, configuration, options) => {
      attempts++;
      assert.deepEqual(configuration.args, [...session.configuration.args.slice(1), file + ':9']);
      assert.equal(options.noDebug, true);
      assert.equal(configuration.env.PROFILE, 'smoke');
      retrySession = { id: 'retry', configuration };
      trackerFactory.createDebugAdapterTracker(retrySession).onWillStartSession();
      return true;
    };
    await handleAction(retryClick);
    await handleAction(retryClick);
    await handleAction(retryMessage());
    assert.equal(attempts, 1);
    assert.match(panel.webview.html, /data-retry="2"[^>]* disabled/);
    await delay(0);
    output = [
      { event: 'runStarted', version: 1 },
      { event: 'scenarioStarted', scenarioId: 1, name: 'Updated sunrise', location: { file, line: 9 },
        example: { name: 'Watch the sky outline', location: { file, line: 4 }, rowLine: 9 } },
      { event: 'scenarioFinished', scenarioId: 1, status: 'passed' },
      { event: 'runFinished' }
    ].map(event => JSON.stringify(event)).join('\n') + '\n';
    await waitForHtml(panel, /Updated sunrise/);
    await terminate(retrySession);
    assert.match(panel.webview.html, /1 passed/);
    assert.match(panel.webview.html, /Unexpected cloud/);
    assert.match(panel.webview.html, /Unselected scenario/);
    assert.doesNotMatch(panel.webview.html, /Watch the sunrise/);
    assert.match(panel.webview.html, /data-detail="scenario-2"/);
    const errors = [];
    vscode.window.showErrorMessage = message => errors.push(message);
    vscode.debug.startDebugging = async () => false;
    await handleAction(retryMessage());
    assert.equal(errors.length, 1);
    assert.match(panel.webview.html, /Updated sunrise/);
    assert.doesNotMatch(panel.webview.html, /data-retry="2"[^>]* disabled/);
  } finally {
    for (const subscription of context.subscriptions) {
      subscription.dispose?.();
    }
  }
});
