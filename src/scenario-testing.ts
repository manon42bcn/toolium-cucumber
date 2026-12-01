import { randomUUID } from 'node:crypto';
import * as vscode from 'vscode';
import { BehaveTargetKind, chooseBehaveLaunch, startBehaveLaunch } from './scenario-launch';

const sessionKey = '__tooliumCucumberTestRun';

interface PendingLaunch {
  session?: vscode.DebugSession;
  exitCode?: number;
  cancelled: boolean;
  finish: () => void;
}

interface FeatureHeader {
  line: number;
  name: string;
}

/** Register native Run and Debug actions for features and scenarios in open editors. */
export function registerScenarioTesting(context: vscode.ExtensionContext,
  headers: (document: vscode.TextDocument) => { feature: FeatureHeader; scenarios: FeatureHeader[] } | undefined,
  targetAt: (document: vscode.TextDocument, line: number) => string): void {
  const controller = vscode.tests.createTestController('tooliumCucumber', 'Toolium Cucumber');
  const pending = new Map<string, PendingLaunch>();

  /** Refresh the tests and gutter ranges for an open feature without scanning the workspace. */
  function refresh(document: vscode.TextDocument): void {
    if (document.languageId !== 'gherkin' || document.uri.scheme !== 'file') return;
    const key = document.uri.toString();
    const outline = vscode.workspace.isTrusted && vscode.workspace.getWorkspaceFolder(document.uri) ? headers(document) : undefined;
    if (!outline?.scenarios.length) {
      controller.items.delete(key);
      return;
    }
    const path = vscode.workspace.asRelativePath(document.uri);
    const file = controller.items.get(key) ?? controller.createTestItem(key, outline.feature.name || path, document.uri);
    file.label = outline.feature.name || path;
    file.description = outline.feature.name ? path : undefined;
    file.range = document.lineAt(outline.feature.line).range;
    const children = outline.scenarios.map(({ line, name }) => {
      const id = String(line);
      const item = file.children.get(id) ?? controller.createTestItem(id, name, document.uri);
      item.label = name;
      item.range = document.lineAt(line).range;
      return item;
    });
    file.children.replace(children);
    if (!controller.items.get(key)) controller.items.add(file);
  }

  /** Execute a feature or scenario and associate the debuggee exit with its native Testing state. */
  async function execute(item: vscode.TestItem, run: vscode.TestRun, noDebug: boolean,
    token: vscode.CancellationToken, selectedLaunches: Map<string, vscode.DebugConfiguration | undefined>): Promise<void> {
    try {
      const folder = item.uri && vscode.workspace.getWorkspaceFolder(item.uri);
      if (!folder || !item.range || !item.uri || !vscode.workspace.isTrusted) {
        throw new Error('Open the feature in a trusted workspace to run it.');
      }

      const document = await vscode.workspace.openTextDocument(item.uri);
      const version = document.version;
      const kind: BehaveTargetKind = item.parent ? 'scenario' : 'feature';
      const target = kind === 'scenario' ? targetAt(document, item.range.start.line) : document.uri.fsPath;
      const folderKey = JSON.stringify([folder.uri.toString(), kind]);
      if (!selectedLaunches.has(folderKey)) {
        selectedLaunches.set(folderKey, await chooseBehaveLaunch(folder, kind));
      }
      const launch = selectedLaunches.get(folderKey);
      if (!launch || token.isCancellationRequested) {
        run.skipped(item);
        return;
      }
      if (document.version !== version || document.isDirty || document.isClosed) {
        throw new Error('Save the current feature before running it again.');
      }

      const key = randomUUID();
      let finish!: () => void;
      const completed = new Promise<void>((resolve) => { finish = resolve; });
      const state: PendingLaunch = { cancelled: false, finish };
      pending.set(key, state);
      const cancellation = token.onCancellationRequested(() => {
        state.cancelled = true;
        if (state.session) void vscode.debug.stopDebugging(state.session);
      });
      try {
        run.started(item);
        const started = await startBehaveLaunch(folder, launch, kind, target, noDebug, { [sessionKey]: key });
        if (started) await completed;
        if (state.cancelled || token.isCancellationRequested) {
          run.skipped(item);
        } else if (state.exitCode === 0) {
          run.passed(item);
        } else if (state.exitCode === 1) {
          run.failed(item, new vscode.TestMessage(`Behave exited with code ${state.exitCode}. See Scenario Results or the terminal.`));
        } else if (state.exitCode !== undefined) {
          run.errored(item, new vscode.TestMessage(`Behave could not complete the run (exit code ${state.exitCode}). See the terminal.`));
        } else {
          run.errored(item, new vscode.TestMessage(started
            ? 'The debug session ended without a Behave exit code.' : 'VS Code could not start the Behave launch.'));
        }
      } finally {
        pending.delete(key);
        cancellation.dispose();
      }
    } catch (error) {
      run.errored(item, new vscode.TestMessage(error instanceof Error ? error.message : 'Unable to launch Behave.'));
    }
  }

  /** Run selected targets sequentially so launches can reuse the project's configured report path. */
  async function runTests(request: vscode.TestRunRequest, token: vscode.CancellationToken, noDebug: boolean): Promise<void> {
    const run = controller.createTestRun(request);
    const selectedLaunches = new Map<string, vscode.DebugConfiguration | undefined>();
    const excluded = new Set(request.exclude);
    // VS Code can exclude a scenario while including its parent feature in the same request.
    const partiallyExcluded = new Set(request.exclude?.map((item) => item.parent));
    const selected = new Set<vscode.TestItem>();

    /** Keep a full feature as one launch unless its selected scenarios are explicitly narrowed. */
    function collect(item: vscode.TestItem): void {
      if (excluded.has(item) || (item.parent && excluded.has(item.parent))) return;
      if (!item.parent && partiallyExcluded.has(item)) {
        item.children.forEach(collect);
      } else {
        selected.add(item);
      }
    }

    try {
      if (request.include) request.include.forEach(collect);
      else controller.items.forEach(collect);
      for (const item of selected) {
        if (item.parent && selected.has(item.parent)) selected.delete(item);
      }
      for (const item of selected) run.enqueued(item);
      for (const item of selected) {
        if (token.isCancellationRequested) run.skipped(item);
        else await execute(item, run, noDebug, token, selectedLaunches);
      }
    } finally {
      run.end();
    }
  }

  /** Identify only debug sessions started by this test controller. */
  function trackedLaunch(session: vscode.DebugSession): PendingLaunch | undefined {
    const key: unknown = session.configuration[sessionKey];
    return typeof key === 'string' ? pending.get(key) : undefined;
  }

  controller.createRunProfile('Run', vscode.TestRunProfileKind.Run, (request, token) => runTests(request, token, true), true);
  controller.createRunProfile('Debug', vscode.TestRunProfileKind.Debug, (request, token) => runTests(request, token, false), true);
  context.subscriptions.push(
    controller,
    vscode.workspace.onDidOpenTextDocument(refresh),
    vscode.workspace.onDidChangeTextDocument(({ document, contentChanges }) => {
      if (contentChanges.length) refresh(document);
    }),
    vscode.workspace.onDidCloseTextDocument((document) => controller.items.delete(document.uri.toString())),
    vscode.workspace.onDidGrantWorkspaceTrust(() => vscode.workspace.textDocuments.forEach(refresh)),
    vscode.workspace.onDidChangeWorkspaceFolders(() => vscode.workspace.textDocuments.forEach(refresh)),
    vscode.debug.onDidStartDebugSession((session) => {
      const state = trackedLaunch(session);
      if (state) {
        state.session = session;
        if (state.cancelled) void vscode.debug.stopDebugging(session);
      }
    }),
    vscode.debug.onDidTerminateDebugSession((session) => trackedLaunch(session)?.finish()),
    vscode.debug.registerDebugAdapterTrackerFactory('debugpy', {
      /** Observe exit codes for the corresponding native test run. */
      createDebugAdapterTracker(session) {
        const state = trackedLaunch(session);
        if (!state) return;
        return {
          /** Treat debugger stop requests as cancellation unless Behave has already exited. */
          onWillReceiveMessage(message) {
            if (state.exitCode === undefined && message.type === 'request' &&
              (message.command === 'terminate' || message.command === 'disconnect')) {
              state.cancelled = true;
            }
          },
          /** Capture the debuggee's exit status rather than the adapter process status. */
          onDidSendMessage(message) {
            if (message.type === 'event' && message.event === 'exited' && Number.isInteger(message.body?.exitCode)) {
              state.exitCode = message.body.exitCode;
            }
          }
        };
      }
    })
  );
  vscode.workspace.textDocuments.forEach(refresh);
}
