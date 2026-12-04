import * as vscode from 'vscode';
import { configuredBases, resourceConfiguration } from './resources/paths';
import { resolveToolium, tooliumOptionValue } from './resources/resolver';

const command = 'toolium-cucumber.selectTestExecutionProfile';

interface Profile {
  label?: string;
  tags?: string[];
  environment: string;
  language: string;
}

/** Change only the selected options, preserving the rest of the CFG and its line endings. */
export function updateExecutionProfile(source: string, { environment, language }: Profile): string {
  const newline = source.includes('\r\n') ? '\r\n' : '\n';
  const lines = source.split(/\r?\n/);
  const headers = lines.flatMap((line, index) => /^\s*\[TestExecution\]/.test(line) ? [index] : []);
  if (headers.length > 1) throw new Error('The local CFG has multiple [TestExecution] sections.');
  if (!headers.length) {
    const separator = !source || source.endsWith(newline + newline) ? ''
      : source.endsWith(newline) ? newline : newline + newline;
    return source + separator + ['[TestExecution]', `environment = ${environment}`, `language = ${language}`, ''].join(newline);
  }

  const header = headers[0];
  const firstOption = lines.slice(header + 1).find(line => /^\s*[^#;\s]/.test(line));
  const indent = firstOption && !firstOption.trimStart().startsWith('[')
    ? /^\s*/.exec(firstOption)![0] : '';
  const missing: string[] = [];
  for (const [option, value] of Object.entries({ environment, language })) {
    const matches = resolveToolium(source, `TestExecution_${option}`);
    if (matches.length > 1) throw new Error(`The local CFG has multiple ${option} entries in [TestExecution].`);
    if (!matches.length) {
      missing.push(`${indent}${option} = ${value}`);
      continue;
    }
    const index = source.slice(0, matches[0].offset).split('\n').length - 1;
    const line = lines[index];
    const next = lines.slice(index + 1).find(candidate => /^\s*[^#;\s]/.test(candidate));
    if (next && /^\s*/.exec(next)![0].length > /^\s*/.exec(line)![0].length) {
      throw new Error(`The local CFG has a multiline ${option} entry in [TestExecution].`);
    }
    const prefix = /^.*?[:=][ \t]*/.exec(line)![0];
    lines[index] = prefix + value;
  }
  lines.splice(header + 1, 0, ...missing);
  return lines.join(newline);
}

async function fileType(uri: vscode.Uri): Promise<vscode.FileType | undefined> {
  try {
    return (await vscode.workspace.fs.stat(uri)).type;
  } catch (error) {
    if (error instanceof vscode.FileSystemError && error.code === 'FileNotFound') return;
    throw error;
  }
}

async function selectConfigFile(folder: vscode.Uri, scope: vscode.Uri, profileFile: string) {
  if (profileFile) {
    const [uri] = configuredBases(folder, [profileFile]);
    if (!uri || profileFile.endsWith('/')) {
      throw new Error('Set tooliumCucumber.execution.profileFile to a file path relative to the workspace folder.');
    }
    return { label: vscode.workspace.asRelativePath(uri), uri };
  }
  const paths = vscode.workspace.getConfiguration(resourceConfiguration, scope)
    .get<string[]>('tooliumPaths', ['acceptance/settings']);
  const bases = configuredBases(folder, [...new Set(paths)]);
  const candidates = (await Promise.all(bases.map(async base => {
    const uri = vscode.Uri.joinPath(base, 'local-toolium.cfg');
    const local = await fileType(uri);
    if (local === vscode.FileType.File || (local === undefined
      && ((await fileType(vscode.Uri.joinPath(base, 'toolium.cfg')) ?? 0) & vscode.FileType.File))) {
      return { label: vscode.workspace.asRelativePath(uri), uri };
    }
    return undefined;
  }))).filter(candidate => candidate !== undefined);
  if (!candidates.length) {
    throw new Error('Set tooliumCucumber.execution.profileFile or configure a folder in tooliumCucumber.resources.tooliumPaths.');
  }
  return candidates.length === 1 ? candidates[0]
    : vscode.window.showQuickPick(candidates, { placeHolder: 'Select the local configuration file' });
}

/** Select a workspace preset and write it to the chosen configuration file. */
async function selectProfile(): Promise<void> {
  if (!vscode.workspace.isTrusted) return;
  const active = vscode.window.activeTextEditor?.document.uri;
  const activeFolder = active && vscode.workspace.getWorkspaceFolder(active);
  const folders = vscode.workspace.workspaceFolders ?? [];
  const folder = activeFolder
    ?? (folders.length === 1 ? folders[0] : await vscode.window.showWorkspaceFolderPick());
  if (!folder) return;
  const scope = activeFolder && active ? active : folder.uri;
  const settings = vscode.workspace.getConfiguration('tooliumCucumber.execution', scope);
  const profiles = settings.get<Profile[]>('profiles', [])
    .filter(profile => typeof profile?.environment === 'string' && typeof profile.language === 'string'
      && [profile.environment, profile.language].every(value => value.trim() && !/[\r\n\0]/.test(value)));
  if (!profiles.length) {
    void vscode.window.showInformationMessage('Add presets to tooliumCucumber.execution.profiles in VS Code settings.');
    return;
  }
  const destination = await selectConfigFile(folder.uri, scope, settings.get('profileFile', '').trim());
  if (!destination) return;
  const { uri, label } = destination;
  const type = await fileType(uri);
  if (type !== undefined && type !== vscode.FileType.File) throw new Error(`Expected a regular file at ${label}.`);
  const document = type === undefined ? undefined : await vscode.workspace.openTextDocument(uri);
  if (document?.isDirty) throw new Error(`Save ${label} before changing the test profile.`);
  const source = document?.getText() ?? '';
  const current = ['environment', 'language'].map(option => {
    const match = resolveToolium(source, `TestExecution_${option}`).at(-1);
    return match && tooliumOptionValue(source, match.offset);
  }).filter(Boolean).join(' · ');
  const choices = profiles.map(profile => {
    const tags = Array.isArray(profile.tags)
      ? profile.tags.filter(tag => typeof tag === 'string' && tag.trim()).map(tag => tag.trim())
      : [];
    return {
      label: typeof profile.label === 'string' && profile.label.trim() ? profile.label : profile.environment,
      description: `${profile.environment} · ${profile.language}`,
      detail: tags.length ? tags.join(', ') : undefined,
      profile
    };
  });
  const chosen = await vscode.window.showQuickPick(choices, {
    title: current ? `Current: ${current}` : label,
    placeHolder: 'Select the Toolium test environment and language',
    matchOnDescription: true,
    matchOnDetail: true
  });
  if (!chosen) return;
  if (document && (document.isDirty || document.getText() !== source)) {
    throw new Error(`${label} changed while the selector was open. Reopen the selector to apply a profile.`);
  }
  const updated = updateExecutionProfile(source, chosen.profile);
  if (updated !== source) {
    const edit = new vscode.WorkspaceEdit();
    if (document) {
      edit.replace(uri, new vscode.Range(document.positionAt(0), document.positionAt(source.length)), updated);
    } else {
      edit.createFile(uri, { contents: Buffer.from(updated), overwrite: false, ignoreIfExists: false });
    }
    if (!await vscode.workspace.applyEdit(edit) || (document && !await document.save())) {
      throw new Error(`Could not save ${label}.`);
    }
  }
  void vscode.window.showInformationMessage(`Test profile: ${chosen.description} (${label}).`);
}

export function registerTestExecutionProfiles(context: vscode.ExtensionContext): void {
  context.subscriptions.push(
    vscode.window.registerTreeDataProvider('tooliumCucumber.executionProfiles', {
      getTreeItem: (item: vscode.TreeItem) => item,
      getChildren: () => []
    })
  );
  context.subscriptions.push(vscode.commands.registerCommand(command, async () => {
    try {
      await selectProfile();
    } catch (error) {
      void vscode.window.showErrorMessage(error instanceof Error ? error.message : String(error));
    }
  }));
}
