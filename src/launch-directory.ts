import { dirname, relative } from 'node:path';
import * as vscode from 'vscode';

/** Present the active feature's directory and its parents, with a filesystem picker for other targets. */
export async function pickLaunchDirectory(feature: vscode.Uri, workspace: vscode.Uri): Promise<string> {
  const current = dirname(feature.fsPath);
  const root = workspace.fsPath;
  const choices: (vscode.QuickPickItem & { directory?: string })[] = [];

  // Walk only as far as the workspace folder that owns the active feature.
  for (let directory = current; ; directory = dirname(directory)) {
    const path = relative(root, directory);
    choices.push({
      label: path || 'Workspace Root',
      description: directory === current ? 'Active feature directory' : undefined,
      directory
    });
    if (!path || dirname(directory) === directory) break;
  }
  choices.push({ label: 'Browse for a Directory…' });

  const selected = await vscode.window.showQuickPick(choices, {
    placeHolder: 'Select the directory to run with Behave'
  });
  if (selected?.directory) return selected.directory;
  if (selected) {
    const [directory] = await vscode.window.showOpenDialog({
      defaultUri: vscode.Uri.file(current),
      canSelectFiles: false,
      canSelectFolders: true,
      canSelectMany: false,
      openLabel: 'Select Behave Directory'
    }) ?? [];
    if (directory?.scheme === 'file') return directory.fsPath;
  }
  throw new Error('Behave directory selection was cancelled.');
}
