import * as vscode from 'vscode';

export type BehaveTargetKind = 'scenario' | 'feature';

const variables = {
  scenario: '${command:toolium-cucumber.scenarioTarget}',
  feature: '${command:toolium-cucumber.featurePath}'
};

/** Select a compatible launch when the project defines several execution environments. */
export async function chooseBehaveLaunch(folder: vscode.WorkspaceFolder, kind: BehaveTargetKind): Promise<vscode.DebugConfiguration | undefined> {
  const configuration = vscode.workspace.getConfiguration('launch', folder.uri);
  const variable = variables[kind];
  const launches = configuration.get<vscode.DebugConfiguration[]>('configurations', []).filter(({ type, request, module, args }) =>
    type === 'debugpy' && request === 'launch' && module === 'behave' && Array.isArray(args)
    && args.filter((arg) => arg === variable).length === 1
    // The feature path is also used by the Jira selector, which targets a subset.
    && (kind === 'scenario' || !args.includes('${command:toolium-cucumber.scenarioJiraTag}')));
  if (!launches.length) {
    throw new Error(`Add ${variable} to the args of a Behave launch configuration in launch.json.`);
  }
  if (launches.length === 1) return launches[0];
  return (await vscode.window.showQuickPick(launches.map((launch) => ({ label: launch.name, launch })), {
    placeHolder: 'Select the Behave launch configuration'
  }))?.launch;
}

/** Launch the same project configuration as F5 using an explicit feature or scenario location. */
export async function startBehaveLaunch(folder: vscode.WorkspaceFolder, launch: vscode.DebugConfiguration,
  kind: BehaveTargetKind, target: string, noDebug: boolean, tracking?: Record<string, string>): Promise<boolean> {
  const args = launch.args.map((arg: unknown) => arg === variables[kind] ? target : arg);
  return vscode.debug.startDebugging(folder, { ...launch, args, ...tracking }, { noDebug });
}
