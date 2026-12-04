import * as vscode from 'vscode';
import { configuredBases } from './resources/paths';

const viewId = 'tooliumCucumber.executionOutput';
const refreshCommand = 'toolium-cucumber.refreshExecutionOutput';
const outputSetting = 'tooliumCucumber.execution.outputPath';

interface OutputEntry {
  uri: vscode.Uri;
  directory: boolean;
  label?: string;
}

/** Browse execution artifacts without loading file contents until a file is opened. */
export function registerExecutionOutput(context: vscode.ExtensionContext): void {
  const changed = new vscode.EventEmitter<void>();
  const watchers: vscode.Disposable[] = [];
  let roots: OutputEntry[] = [];
  let timer: ReturnType<typeof setTimeout> | undefined;

  async function getChildren(entry?: OutputEntry): Promise<OutputEntry[]> {
    if (!entry && roots.length !== 1) return roots;
    const directory = entry ?? roots[0];
    if (!directory.directory) return [];
    try {
      const entries = await vscode.workspace.fs.readDirectory(directory.uri);
      return entries.map(([name, type]) => ({
        uri: vscode.Uri.joinPath(directory.uri, name),
        directory: type === vscode.FileType.Directory,
        label: name
      })).sort((a, b) => Number(b.directory) - Number(a.directory) || a.label.localeCompare(b.label));
    } catch (error) {
      if (error instanceof vscode.FileSystemError && error.code === 'FileNotFound') return [];
      throw error;
    }
  }

  function getTreeItem(entry: OutputEntry): vscode.TreeItem {
    const item = new vscode.TreeItem(entry.uri, entry.directory ? vscode.TreeItemCollapsibleState.Collapsed
      : vscode.TreeItemCollapsibleState.None);
    item.id = entry.uri.toString();
    if (entry.label) item.label = entry.label;
    if (entry.directory) {
      item.iconPath = vscode.ThemeIcon.Folder;
    } else {
      item.command = { command: 'vscode.open', title: 'Open Output File', arguments: [entry.uri] };
    }
    return item;
  }

  function refresh(): void {
    clearTimeout(timer);
    changed.fire();
  }

  function rebuild(): void {
    watchers.splice(0).forEach(watcher => watcher.dispose());
    roots = vscode.workspace.isTrusted ? (vscode.workspace.workspaceFolders ?? []).flatMap(folder => {
      const path = vscode.workspace.getConfiguration('tooliumCucumber.execution', folder.uri)
        .get<string>('outputPath', 'acceptance/_output').trim();
      const [uri] = path ? configuredBases(folder.uri, [path]) : [];
      if (!uri) return [];
      const watcher = vscode.workspace.createFileSystemWatcher(new vscode.RelativePattern(uri, '**/*'), false, true);
      const update = () => {
        clearTimeout(timer);
        timer = setTimeout(refresh, 150);
      };
      watchers.push(watcher, watcher.onDidCreate(update), watcher.onDidDelete(update));
      return [{ uri, directory: true, label: folder.name }];
    }) : [];
    refresh();
  }

  context.subscriptions.push(
    changed,
    vscode.window.registerTreeDataProvider(viewId, { onDidChangeTreeData: changed.event, getChildren, getTreeItem }),
    vscode.commands.registerCommand(refreshCommand, refresh),
    vscode.workspace.onDidChangeWorkspaceFolders(rebuild),
    vscode.workspace.onDidGrantWorkspaceTrust(rebuild),
    vscode.workspace.onDidChangeConfiguration(event => {
      if (event.affectsConfiguration(outputSetting)) rebuild();
    }),
    new vscode.Disposable(() => {
      clearTimeout(timer);
      watchers.splice(0).forEach(watcher => watcher.dispose());
    })
  );
  rebuild();
}
