const assert = require('node:assert/strict');
const { test } = require('node:test');
const { loadWithVscode, uri } = require('./resources/helpers/vscode');

/** Model the TestItem collection operations used during feature discovery. */
function collection(parent) {
  const items = new Map();
  return {
    get: (id) => items.get(id),
    delete: (id) => items.delete(id),
    forEach: (callback) => items.forEach(callback),
    add(item) { item.parent = parent; items.set(item.id, item); },
    replace(children) { items.clear(); children.forEach(this.add); }
  };
}

test('shows progress for Behave launches until the last session stops', () => {
  let start, terminate;
  const status = { visible: false, show() { this.visible = true; }, hide() { this.visible = false; } };
  const { registerScenarioProgress } = loadWithVscode('../scenario-progress', {
    StatusBarAlignment: { Left: 1 },
    window: { createStatusBarItem: () => status },
    debug: {
      onDidStartDebugSession(fn) { start = fn; },
      onDidTerminateDebugSession(fn) { terminate = fn; }
    }
  });
  registerScenarioProgress({ subscriptions: [] });
  const first = { id: 'one', name: 'Local', type: 'debugpy', configuration: { request: 'launch', module: 'behave' } };
  const second = { ...first, id: 'two' };
  start({ ...first, id: 'other', configuration: { request: 'launch', module: 'pytest' } });
  assert.equal(status.visible, false);
  start(first);
  assert.equal(status.visible, true);
  assert.match(status.text, /sync~spin/);
  start(second);
  assert.match(status.text, /2 Behave sessions/);
  terminate(first);
  assert.equal(status.visible, true);
  terminate(second);
  assert.equal(status.visible, false);
});

test('registers feature and scenario gutter controls and launches a whole feature once', async () => {
  const folder = { uri: uri('/invented') };
  const file = uri('/invented/features/sky.feature');
  const document = { uri: file, languageId: 'gherkin', version: 1,
    lineAt: (line) => ({ range: { start: { line } } }) };
  const profiles = new Map();
  const outcomes = [];
  const targets = [];
  let factory, onStart, onTerminate;
  const controller = {
    items: collection(),
    createTestItem(id, label, resource) {
      const item = { id, label, uri: resource };
      item.children = collection(item);
      return item;
    },
    createRunProfile: (label, _, run) => profiles.set(label, run),
    createTestRun: () => ({
      enqueued() {}, started() {}, passed: () => outcomes.push('passed'),
      failed: () => outcomes.push('failed'), end: () => outcomes.push('ended')
    })
  };
  const token = { isCancellationRequested: false, onCancellationRequested: () => ({ dispose() {} }) };
  const { registerScenarioTesting } = loadWithVscode('../scenario-testing', {
    tests: { createTestController: () => controller },
    TestMessage: class { constructor(message) { this.message = message; } },
    TestRunProfileKind: { Run: 1, Debug: 2 },
    workspace: {
      isTrusted: true, textDocuments: [document], asRelativePath: (resource) => resource.path,
      getWorkspaceFolder: () => folder, openTextDocument: async () => document,
      onDidOpenTextDocument() {}, onDidChangeTextDocument() {}, onDidCloseTextDocument() {},
      onDidGrantWorkspaceTrust() {}, onDidChangeWorkspaceFolders() {},
      getConfiguration: () => ({ get: () => [
        { name: 'Local', type: 'debugpy', request: 'launch', module: 'behave',
          args: ['${command:toolium-cucumber.scenarioTarget}'] },
        { name: 'Active Feature', type: 'debugpy', request: 'launch', module: 'behave',
          args: ['${command:toolium-cucumber.featurePath}'] },
        { name: 'By Jira ID', type: 'debugpy', request: 'launch', module: 'behave',
          args: ['${command:toolium-cucumber.featurePath}', '-t', '${command:toolium-cucumber.scenarioJiraTag}'] }
      ] })
    },
    debug: {
      registerDebugAdapterTrackerFactory: (_, value) => { factory = value; },
      onDidStartDebugSession: (callback) => { onStart = callback; },
      onDidTerminateDebugSession: (callback) => { onTerminate = callback; },
      /** Simulate a debuggee exiting and the matching debugger session terminating. */
      async startDebugging(workspace, configuration, { noDebug }) {
        assert.equal(workspace, folder);
        targets.push([configuration.name, configuration.args]);
        const session = { configuration };
        const tracker = factory.createDebugAdapterTracker(session);
        onStart(session);
        tracker.onDidSendMessage({ type: 'event', event: 'exited', body: { exitCode: noDebug ? 0 : 1 } });
        onTerminate(session);
        return true;
      }
    }
  });
  registerScenarioTesting({ subscriptions: [] }, () => ({
    feature: { line: 1, name: 'Night sky' },
    scenarios: [{ line: 4, name: 'Observe a star' }, { line: 7, name: 'Observe a planet' }]
  }),
    (source, line) => `${source.uri.fsPath}:${line + 1}`);
  const feature = controller.items.get(file.toString());
  assert.equal(feature.label, 'Night sky');
  assert.equal(feature.range.start.line, 1);
  const item = feature.children.get('4');
  assert.equal(item.label, 'Observe a star');
  assert.equal(item.range.start.line, 4);
  await profiles.get('Run')({ include: [item] }, token);
  await profiles.get('Debug')({ include: [item] }, token);
  await profiles.get('Run')({ include: [feature, item] }, token);
  await profiles.get('Debug')({ include: [feature], exclude: [item] }, token);
  assert.deepEqual(targets, [
    ['Local', [file.fsPath + ':5']], ['Local', [file.fsPath + ':5']],
    ['Active Feature', [file.fsPath]], ['Local', [file.fsPath + ':8']]
  ]);
  assert.deepEqual(outcomes, ['passed', 'ended', 'failed', 'ended', 'passed', 'ended', 'failed', 'ended']);
});
