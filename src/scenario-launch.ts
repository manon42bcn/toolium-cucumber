import * as vscode from 'vscode';

const scenarioVariable = '${command:toolium-cucumber.scenarioTarget}';

/** Find debugpy launches that explicitly designate one argument for the scenario location. */
export function scenarioLaunchConfigurations(folder: vscode.WorkspaceFolder): vscode.DebugConfiguration[] {
  const configuration = vscode.workspace.getConfiguration('launch', folder.uri);
  const launches = configuration.get<vscode.DebugConfiguration[]>('configurations', []);
  return launches.filter(({ type, request, module, args }) =>
    type === 'debugpy' && request === 'launch' && module === 'behave' && Array.isArray(args)
    && args.filter((arg) => arg === scenarioVariable).length === 1);
}

/** Select a compatible launch when the project defines several execution environments. */
export async function chooseScenarioLaunch(folder: vscode.WorkspaceFolder): Promise<vscode.DebugConfiguration | undefined> {
  const launches = scenarioLaunchConfigurations(folder);
  if (!launches.length) {
    throw new Error(`Add ${scenarioVariable} to the args of a Behave launch configuration in launch.json.`);
  }
  if (launches.length === 1) return launches[0];
  return (await vscode.window.showQuickPick(launches.map((launch) => ({ label: launch.name, launch })), {
    placeHolder: 'Select the Behave launch configuration'
  }))?.launch;
}

/** Launch the same project configuration as F5 using an explicit scenario location. */
export async function startScenarioLaunch(folder: vscode.WorkspaceFolder, launch: vscode.DebugConfiguration,
  target: string, noDebug: boolean): Promise<void> {
  const args = launch.args.map((arg: unknown) => arg === scenarioVariable ? target : arg);
  await vscode.debug.startDebugging(folder, { ...launch, args }, { noDebug });
}
