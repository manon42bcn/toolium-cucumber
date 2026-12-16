import { randomBytes } from 'node:crypto';
import { realpath } from 'node:fs/promises';
import { isAbsolute, resolve } from 'node:path';
import * as vscode from 'vscode';
import { readScenarioResults, RunState, scenarioResultsHtml, Scenario, ViewActions } from './scenario-results';
import { mergeRetryResults, retryArguments } from './scenario-retry';

interface Retry {
  previous: Scenario[];
  selected: Scenario[];
}

const formatter = 'toolium_cucumber_results:ResultsFormatter';
const openResultsCommand = 'toolium-cucumber.showScenarioResults';
const pollInterval = 250;

interface LiveLaunch {
  uri: vscode.Uri;
  configuration: vscode.DebugConfiguration;
  folder?: vscode.WorkspaceFolder;
  retry?: Retry;
  target?: { file: string; line: number };
  previous: string | undefined;
  revision?: string;
  report?: ReturnType<typeof readScenarioResults>;
  timer?: ReturnType<typeof setTimeout>;
  polling?: Promise<void>;
  stopped: boolean;
  exited: boolean;
  cancelled: boolean;
  terminalRequest?: number;
  terminalProcessId?: number;
  terminalRevealed?: boolean;
}

/** Identify a single line-qualified target in the resolved Behave arguments. */
function launchScenarioTarget(session: vscode.DebugSession): LiveLaunch['target'] {
  const { args, cwd } = session.configuration;
  const featurePaths = (args as unknown[]).filter((arg): arg is string =>
    typeof arg === 'string' && !arg.startsWith('-') && /\.feature(?::\d+)*$/i.test(arg));
  if (featurePaths.length !== 1) return;
  const match = /^(.+\.feature):(\d+)$/i.exec(featurePaths[0]);
  if (!match) return;
  const line = Number(match[2]);
  if (!Number.isSafeInteger(line) || line < 1) return;
  const directory = cwd ?? session.workspaceFolder?.uri.fsPath;
  if (isAbsolute(match[1])) return { file: resolve(match[1]), line };
  if (typeof directory === 'string' && isAbsolute(directory)) return { file: resolve(directory, match[1]), line };
}

function sameFile(file: string, target: string): boolean {
  const normalized = resolve(file);
  return process.platform === 'win32' ? normalized.toLowerCase() === target.toLowerCase() : normalized === target;
}

/** Find the file paired with our formatter in an already resolved Behave launch. */
function launchResultsFile(session: vscode.DebugSession): vscode.Uri | undefined {
  const { module, args, cwd } = session.configuration;
  if (module !== 'behave' || !Array.isArray(args)) {
    return;
  }
  const formats: string[] = [];
  const outputs: string[] = [];
  for (let index = 0; index < args.length; index++) {
    const argument = args[index];
    if (argument === '--') {
      break;
    }
    const match = typeof argument === 'string' ? /^(--format|--outfile|-f|-o)(?:=(.*))?$/.exec(argument) : null;
    if (match) {
      const value = match[2] ?? args[++index];
      (match[1] === '-f' || match[1] === '--format' ? formats : outputs).push(value);
    }
  }
  const output = outputs[formats.indexOf(formatter)];
  if (typeof output !== 'string' || !output || output === '-' || output.includes('${')) {
    return;
  }
  const directory = cwd ?? session.workspaceFolder?.uri.fsPath;
  if (isAbsolute(output)) {
    return vscode.Uri.file(output);
  }
  return typeof directory === 'string' && isAbsolute(directory) ? vscode.Uri.file(resolve(directory, output)) : undefined;
}

/** Describe the current file revision so an aborted launch cannot reopen the previous report. */
async function fileRevision(uri: vscode.Uri): Promise<string | undefined> {
  try {
    const { mtime, size } = await vscode.workspace.fs.stat(uri);
    return `${mtime}:${size}`;
  } catch {
    return;
  }
}

/** Add the results command and follow reports from configured F5 launches. */
export function registerScenarioResultsView(context: vscode.ExtensionContext): void {
  let panel: vscode.WebviewPanel | undefined;
  let displayedLaunch: LiveLaunch | undefined;
  let actions: ViewActions | undefined;
  let viewId = '';
  let visible: Scenario[] = [];
  let currentState: RunState = 'finished';
  const pending = new Map<string, Retry>();
  const launches = new Map<string, LiveLaunch>();

  /** Render results beside the editor, keeping display state only within the same report. */
  function showReport(report: LiveLaunch['report'], state: RunState, reset = false): void {
    const nonce = randomBytes(18).toString('hex');
    if (reset || !panel) viewId = nonce;
    currentState = state;
    actions = { nonce, viewId, terminal: !!displayedLaunch, locations: [], retries: displayedLaunch ? [] : undefined };
    const target = displayedLaunch?.target;
    const scenarios = report?.scenarios ?? [];
    const retry = displayedLaunch?.retry;
    visible = retry ? mergeRetryResults(retry.previous, retry.selected, scenarios) : target ? scenarios.filter(({ location, example }) => [location, example?.location].some(
      (candidate) => candidate?.line === target.line && typeof candidate.file === 'string'
        && sameFile(candidate.file, target.file)
    )) : scenarios;
    const html = scenarioResultsHtml(visible, state, actions);
    if (!panel) {
      panel = vscode.window.createWebviewPanel('tooliumCucumber.scenarioResults', 'Scenario Results',
        { viewColumn: vscode.ViewColumn.Beside, preserveFocus: true }, { enableScripts: true, localResourceRoots: [] });
      panel.webview.onDidReceiveMessage(handleAction);
      panel.onDidDispose(() => {
        panel = undefined;
        displayedLaunch = undefined;
        actions = undefined;
      });
    }
    panel.webview.html = html;
  }

  /** Locate the exact integrated terminal reported by VS Code for the launch. */
  async function launchTerminal(processId?: number): Promise<vscode.Terminal | undefined> {
    if (processId === undefined) return;
    for (const terminal of vscode.window.terminals) {
      if (await terminal.processId === processId) return terminal;
    }
  }

  /** Reveal the launch terminal, falling back to the active integrated terminal. */
  async function showLaunchTerminal(launch: LiveLaunch): Promise<void> {
    launch.terminalRevealed = true;
    const terminal = await launchTerminal(launch.terminalProcessId) ?? vscode.window.activeTerminal;
    if (terminal) {
      terminal.show();
    } else {
      void vscode.window.showInformationMessage('No integrated terminal is available.');
    }
  }

  /** Hide only the matched startup terminal while the launch still owns the results tab. */
  async function hideStartupTerminal(launch: LiveLaunch): Promise<void> {
    const terminal = await launchTerminal(launch.terminalProcessId);
    if (displayedLaunch === launch && !launch.stopped && !launch.terminalRevealed) {
      terminal?.hide();
    }
  }

  /** A batch shares one launch and one snapshot, regardless of how targets were selected. */
  async function retryScenarios(original: LiveLaunch, selected: Scenario[]): Promise<void> {
    const token = randomBytes(18).toString('hex');
    const state = currentState;
    const retry = { previous: visible, selected };
    pending.set(token, retry);
    showReport(original.report, 'running');
    try {
      const configuration = { ...original.configuration };
      configuration.args = retryArguments(configuration.args, selected);
      configuration.tooliumRetry = token;
      const started = await vscode.debug.startDebugging(original.folder, configuration,
        { noDebug: configuration.noDebug === true });
      if (!started || pending.has(token)) throw new Error('The Behave launch did not start with live results.');
    } catch (error) {
      if (displayedLaunch === original) showReport(original.report, state);
      void vscode.window.showErrorMessage(`Unable to retry scenario. ${error instanceof Error ? error.message : ''}`);
    } finally {
      pending.delete(token);
    }
  }

  /** Resolve button IDs against the current render's validated report locations. */
  async function handleAction(message: unknown): Promise<void> {
    if (!actions || !message || typeof message !== 'object' ||
      !('nonce' in message) || message.nonce !== actions.nonce || !('action' in message)) {
      return;
    }
    if (message.action === 'terminal' && displayedLaunch) {
      await showLaunchTerminal(displayedLaunch);
      return;
    }
    if (!('index' in message) ||
      typeof message.index !== 'number' || !Number.isSafeInteger(message.index)) {
      return;
    }
    if (message.action === 'retry' && displayedLaunch && currentState !== 'running') {
      const scenario = actions.retries?.[message.index];
      if (scenario) await retryScenarios(displayedLaunch, [scenario]);
      return;
    }
    if (message.action !== 'location') return;
    const location = actions.locations[message.index];
    if (!location) {
      return;
    }
    try {
      const uri = vscode.Uri.file(location.file);
      const document = await vscode.workspace.openTextDocument(uri);
      if (location.line > document.lineCount) {
        throw new Error('The reported line is no longer in the feature.');
      }
      const editor = vscode.window.visibleTextEditors.find((candidate) => candidate.document === document);
      const line = document.lineAt(location.line - 1).range;
      await vscode.window.showTextDocument(document, {
        viewColumn: editor?.viewColumn ?? vscode.ViewColumn.One, selection: line, preview: true
      });
    } catch (error) {
      void vscode.window.showErrorMessage(`Unable to open the failure location. ${error instanceof Error ? error.message : ''}`);
    }
  }

  /** Load the latest committed records when the results file changes. */
  async function refresh(launch: LiveLaunch): Promise<boolean> {
    const revision = await fileRevision(launch.uri);
    if (!revision || revision === launch.previous || revision === launch.revision) {
      return false;
    }
    try {
      const bytes = await vscode.workspace.fs.readFile(launch.uri);
      launch.report = readScenarioResults(new TextDecoder().decode(bytes), true);
      launch.revision = revision;
      return true;
    } catch {
      // Behave can truncate or start writing the file between stat and read. Retry on the next poll.
      return false;
    }
  }

  /** Schedule the next read only after the current read has finished. */
  function poll(launch: LiveLaunch): void {
    launch.timer = setTimeout(() => {
      launch.polling = refresh(launch).then((changed) => {
        if (launch.stopped) {
          return;
        }
        if (changed && displayedLaunch === launch) {
          showReport(launch.report, 'running');
        }
        poll(launch);
      });
    }, pollInterval);
  }

  /** Stop polling while allowing an already active read to settle. */
  function stop(launch: LiveLaunch): void {
    launch.stopped = true;
    clearTimeout(launch.timer);
  }

  /** Open a saved report selected by the user or supplied by a command caller. */
  async function openSavedReport(uri?: vscode.Uri): Promise<void> {
    const file = uri ?? (await vscode.window.showOpenDialog({
      canSelectMany: false,
      canSelectFiles: true,
      filters: { 'Behave Results': ['jsonl'] },
      openLabel: 'Open Scenario Results'
    }))?.[0];
    if (file) {
      try {
        const bytes = await vscode.workspace.fs.readFile(file);
        const report = readScenarioResults(new TextDecoder().decode(bytes));
        displayedLaunch = undefined;
        showReport(report, 'finished', true);
        panel?.reveal(undefined, true);
      } catch (error) {
        void vscode.window.showErrorMessage(`Unable to open Scenario Results. ${error instanceof Error ? error.message : ''}`);
      }
    }
  }

  context.subscriptions.push(
    vscode.commands.registerCommand(openResultsCommand, openSavedReport),
    vscode.debug.registerDebugAdapterTrackerFactory('debugpy', {
      /** Follow the launch only when live results are enabled for its workspace folder. */
      createDebugAdapterTracker(session) {
        const config = vscode.workspace.getConfiguration('tooliumCucumber.execution', session.workspaceFolder?.uri);
        if (!config.get<boolean>('showScenarioResults', true)) {
          return;
        }
        const uri = launchResultsFile(session);
        if (!uri) {
          return;
        }
        const hideTerminal = config.get<boolean>('hideTerminalOnStart', true);
        const target = launchScenarioTarget(session);
        const configuration = { ...session.configuration };
        const retry = pending.get(configuration.tooliumRetry);
        pending.delete(configuration.tooliumRetry);
        delete configuration.tooliumRetry;
        // VS Code and Testing API tracking IDs belong to the previous session.
        for (const key of Object.keys(configuration)) {
          if (key.startsWith('__')) delete configuration[key];
        }
        const launch: LiveLaunch = { uri, target, configuration, folder: session.workspaceFolder, retry,
          previous: undefined, stopped: false, exited: false, cancelled: false };
        launches.set(session.id, launch);
        return {
          /** Start the live view before the adapter launches the Python process. */
          onWillStartSession() {
            displayedLaunch = launch;
            showReport(undefined, 'running', !retry);
            panel?.reveal(undefined, true);
            const canonicalTarget = target ? realpath(target.file).catch(() => target.file) : undefined;
            launch.polling = Promise.all([fileRevision(uri), canonicalTarget]).then(([revision, canonical]) => {
              launch.previous = revision;
              if (target && canonical) target.file = canonical;
              if (!launch.stopped) {
                poll(launch);
              }
            });
          },
          /** Match terminal responses and detect stop requests before the debuggee exits. */
          onWillReceiveMessage(message) {
            if (message.type === 'request' && message.command === 'launch') {
              configuration.noDebug = message.arguments?.noDebug ?? configuration.noDebug;
            }
            if (message.type === 'response' && message.command === 'runInTerminal' &&
              launch.terminalRequest !== undefined && message.request_seq === launch.terminalRequest && message.success) {
              // VS Code's terminal process ID refers to the shell when the adapter reports both IDs.
              const processId = message.body?.shellProcessId ?? message.body?.processId;
              const firstTerminal = launch.terminalProcessId === undefined;
              if (Number.isSafeInteger(processId) && processId > 0) {
                launch.terminalProcessId = processId;
                if (hideTerminal && firstTerminal) {
                  // VS Code reveals the terminal before sending the runInTerminal response.
                  void hideStartupTerminal(launch);
                }
              }
            }
            if (message.type === 'request' && !launch.exited &&
              (message.command === 'terminate' || message.command === 'disconnect')) {
              launch.cancelled = true;
            }
          },
          /** Track integrated-terminal requests and debuggee exit events from the adapter. */
          onDidSendMessage(message) {
            if (message.type === 'request' && message.command === 'runInTerminal' &&
              message.arguments?.kind !== 'external') {
              launch.terminalRequest = message.seq;
            }
            if (message.type === 'event' && (message.event === 'exited' || message.event === 'terminated')) {
              launch.exited = true;
            }
          }
        };
      }
    }),
    vscode.debug.onDidTerminateDebugSession(async (session) => {
      const launch = launches.get(session.id);
      launches.delete(session.id);
      if (!launch) {
        return;
      }
      stop(launch);
      await launch.polling;
      await refresh(launch);
      if (displayedLaunch === launch) {
        const state = launch.cancelled ? 'cancelled' : launch.report?.complete ? 'finished' : 'interrupted';
        showReport(launch.report, state);
        if (launch.retry && !launch.cancelled && visible.every((row, i) => row === launch.retry?.previous[i])) {
          void vscode.window.showWarningMessage('No matching retry results were recorded. Previous results are still displayed.');
        }
      }
    }),
    new vscode.Disposable(() => {
      for (const launch of launches.values()) {
        stop(launch);
      }
      launches.clear();
      panel?.dispose();
    })
  );
}
