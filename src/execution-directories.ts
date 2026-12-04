import * as vscode from 'vscode';
import { configuredBases } from './resources/paths';

interface DirectoryEntry {
  uri: vscode.Uri;
  directory: boolean;
  label?: string;
}

interface DirectoryView {
  id: string;
  refreshCommand: string;
  setting: string;
  defaultPath: string;
  fileExtension?: string;
}

/** Browse workspace files without loading their contents until they are opened. */
function registerDirectoryView(context: vscode.ExtensionContext, view: DirectoryView): void {
  const changed = new vscode.EventEmitter<void>();
  const watchers: vscode.Disposable[] = [];
  let roots: DirectoryEntry[] = [];
  let timer: ReturnType<typeof setTimeout> | undefined;

  async function getChildren(entry?: DirectoryEntry): Promise<DirectoryEntry[]> {
    if (!entry && roots.length !== 1) return roots;
    const directory = entry ?? roots[0];
    if (!directory.directory) return [];
    try {
      const entries = await vscode.workspace.fs.readDirectory(directory.uri);
      return entries.filter(([name, type]) => type === vscode.FileType.Directory
        || !view.fileExtension || name.toLowerCase().endsWith(view.fileExtension)).map(([name, type]) => ({
        uri: vscode.Uri.joinPath(directory.uri, name),
        directory: type === vscode.FileType.Directory,
        label: name
      })).sort((a, b) => Number(b.directory) - Number(a.directory) || a.label.localeCompare(b.label));
    } catch (error) {
      if (error instanceof vscode.FileSystemError && error.code === 'FileNotFound') return [];
      throw error;
    }
  }

  function getTreeItem(entry: DirectoryEntry): vscode.TreeItem {
    const item = new vscode.TreeItem(entry.uri, entry.directory ? vscode.TreeItemCollapsibleState.Collapsed
      : vscode.TreeItemCollapsibleState.None);
    item.id = entry.uri.toString();
    if (entry.label) item.label = entry.label;
    if (entry.directory) {
      item.iconPath = vscode.ThemeIcon.Folder;
    } else {
      item.command = { command: 'vscode.open', title: 'Open File', arguments: [entry.uri] };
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
        .get<string>(view.setting, view.defaultPath).trim();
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
    vscode.window.registerTreeDataProvider(view.id, { onDidChangeTreeData: changed.event, getChildren, getTreeItem }),
    vscode.commands.registerCommand(view.refreshCommand, refresh),
    vscode.workspace.onDidChangeWorkspaceFolders(rebuild),
    vscode.workspace.onDidGrantWorkspaceTrust(rebuild),
    vscode.workspace.onDidChangeConfiguration(event => {
      if (event.affectsConfiguration(`tooliumCucumber.execution.${view.setting}`)) rebuild();
    }),
    new vscode.Disposable(() => {
      clearTimeout(timer);
      watchers.splice(0).forEach(watcher => watcher.dispose());
    })
  );
  rebuild();
}

export function registerExecutionDirectories(context: vscode.ExtensionContext): void {
  registerDirectoryView(context, {
    id: 'tooliumCucumber.executionFeatures',
    refreshCommand: 'toolium-cucumber.refreshExecutionFeatures',
    setting: 'featuresPath',
    defaultPath: 'acceptance/features',
    fileExtension: '.feature'
  });
  registerDirectoryView(context, {
    id: 'tooliumCucumber.executionOutput',
    refreshCommand: 'toolium-cucumber.refreshExecutionOutput',
    setting: 'outputPath',
    defaultPath: 'acceptance/_output'
  });
}
