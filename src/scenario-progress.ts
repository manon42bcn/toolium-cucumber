import * as vscode from 'vscode';

/** Show activity for Behave launches, including runs without the results formatter. */
export function registerScenarioProgress(context: vscode.ExtensionContext): void {
  const active = new Map<string, string>();
  const status = vscode.window.createStatusBarItem('tooliumCucumber.scenarioProgress', vscode.StatusBarAlignment.Left);
  status.name = 'Toolium Cucumber Execution';

  function refresh(): void {
    if (!active.size) {
      status.hide();
      return;
    }
    const message = active.size === 1 ? 'Running Behave…' : `Running ${active.size} Behave sessions…`;
    status.text = `$(sync~spin) ${message}`;
    status.accessibilityInformation = { label: message };
    status.tooltip = [...active.values()].join('\n');
    status.show();
  }

  context.subscriptions.push(
    status,
    vscode.debug.onDidStartDebugSession((session) => {
      const { request, module } = session.configuration;
      if (session.type !== 'debugpy' || request !== 'launch' || module !== 'behave') return;
      active.set(session.id, session.name);
      refresh();
    }),
    vscode.debug.onDidTerminateDebugSession((session) => {
      if (active.delete(session.id)) refresh();
    })
  );
}
