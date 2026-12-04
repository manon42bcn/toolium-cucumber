import * as vscode from 'vscode';
import { posix } from 'node:path';
import { Minimatch } from 'minimatch';
import { configuredBases, resourceRelativePath } from './resources/paths';

interface FileFilter {
  name: string;
  baseFolder: string;
  filter: string;
}

interface DirectoryFilter {
  id: string;
  base: vscode.Uri;
  matcher: Minimatch;
}

interface DirectoryEntry {
  uri: vscode.Uri;
  directory: boolean;
  label?: string;
  filter?: DirectoryFilter;
}

interface DirectoryView {
  id: string;
  title: string;
  refreshCommand: string;
  searchCommand: string;
  setting: string;
  defaultPath?: string;
  fileExtension?: string;
}

/** Browse workspace files without loading their contents until they are opened. */
function registerDirectoryView(context: vscode.ExtensionContext, view: DirectoryView): void {
  const changed = new vscode.EventEmitter<void>();
  const watchers: vscode.Disposable[] = [];
  let roots: DirectoryEntry[] = [];
  let timer: ReturnType<typeof setTimeout> | undefined;

  function includesFile(uri: vscode.Uri, filter?: DirectoryFilter): boolean {
    if (filter) {
      const path = resourceRelativePath(uri, filter.base);
      return !!path && filter.matcher.match(path);
    }
    return !view.fileExtension || uri.path.toLowerCase().endsWith(view.fileExtension);
  }

  async function getChildren(entry?: DirectoryEntry): Promise<DirectoryEntry[]> {
    if (!entry && (roots.length !== 1 || roots[0].filter)) return roots;
    const directory = entry ?? roots[0];
    if (!directory.directory) return [];
    try {
      const entries = await vscode.workspace.fs.readDirectory(directory.uri);
      return entries.map(([name, type]) => ({
        uri: vscode.Uri.joinPath(directory.uri, name),
        directory: type === vscode.FileType.Directory,
        label: name,
        filter: directory.filter
      })).filter(child => child.directory || includesFile(child.uri, child.filter))
        .sort((a, b) => Number(b.directory) - Number(a.directory) || a.label.localeCompare(b.label));
    } catch (error) {
      if (error instanceof vscode.FileSystemError && error.code === 'FileNotFound') return [];
      throw error;
    }
  }

  /** Search the configured folders independently of the tree's expansion state. */
  async function searchFiles(): Promise<void> {
    if (!roots.length) {
      void vscode.window.showInformationMessage(`Configure tooliumCucumber.execution.${view.setting} to search ${view.title}.`);
      return;
    }
    try {
      let selected = roots;
      if (roots.length > 1 && roots[0].filter) {
        const choice = await vscode.window.showQuickPick(roots.map(entry => ({
          label: entry.label!,
          description: vscode.workspace.asRelativePath(entry.uri),
          entry
        })), { title: 'Select a File Filter' });
        if (!choice) return;
        selected = [choice.entry];
      }
      const results = Promise.all(selected.map(async ({ uri, filter }) => {
        const files = await vscode.workspace.findFiles(new vscode.RelativePattern(uri, '**/*'), null);
        return files.filter(file => includesFile(file, filter));
      })).then(files => {
        const items = new Map<string, { label: string; description: string; uri: vscode.Uri }>();
        for (const uri of files.flat()) {
          const label = posix.basename(uri.path);
          items.set(uri.toString(), { label, description: vscode.workspace.asRelativePath(uri), uri });
        }
        return [...items.values()].sort((a, b) => a.label.localeCompare(b.label) || a.description.localeCompare(b.description));
      });
      const picked = await vscode.window.showQuickPick(results, {
        title: `Search ${view.title}`,
        placeHolder: 'Type a file name or path',
        matchOnDescription: true
      });
      if (picked) await vscode.commands.executeCommand('vscode.open', picked.uri);
    } catch (error) {
      void vscode.window.showErrorMessage(`Unable to search ${view.title}. ${error instanceof Error ? error.message : ''}`);
    }
  }

  function getTreeItem(entry: DirectoryEntry): vscode.TreeItem {
    const item = new vscode.TreeItem(entry.uri, entry.directory ? vscode.TreeItemCollapsibleState.Collapsed
      : vscode.TreeItemCollapsibleState.None);
    item.id = entry.filter ? JSON.stringify([entry.filter.id, entry.uri.toString()]) : entry.uri.toString();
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

  function workspaceRoots(): DirectoryEntry[] {
    if (!vscode.workspace.isTrusted) return [];
    const folders = vscode.workspace.workspaceFolders ?? [];
    return folders.flatMap(folder => {
      const settings = vscode.workspace.getConfiguration('tooliumCucumber.execution', folder.uri);
      if (view.defaultPath !== undefined) {
        const path = settings.get<string>(view.setting, view.defaultPath).trim();
        const [uri] = path ? configuredBases(folder.uri, [path]) : [];
        return uri ? [{ uri, directory: true, label: folder.name }] : [];
      }
      return settings.get<FileFilter[]>(view.setting, []).flatMap((profile, index) => {
        if (typeof profile?.name !== 'string' || typeof profile.baseFolder !== 'string'
          || typeof profile.filter !== 'string' || !profile.name.trim() || !profile.filter.trim()) return [];
        const [uri] = configuredBases(folder.uri, [profile.baseFolder.trim()]);
        if (!uri) return [];
        return [{
          uri, directory: true,
          label: folders.length > 1 ? `${profile.name} (${folder.name})` : profile.name,
          filter: {
            id: JSON.stringify([folder.uri.toString(), index]),
            base: uri,
            matcher: new Minimatch(profile.filter.trim(), { matchBase: true, dot: true, nonegate: true, nocomment: true })
          }
        }];
      });
    });
  }

  function rebuild(): void {
    watchers.splice(0).forEach(watcher => watcher.dispose());
    roots = workspaceRoots();
    const directories = new Map(roots.map(({ uri }) => [uri.toString(), uri]));
    for (const uri of directories.values()) {
      const watcher = vscode.workspace.createFileSystemWatcher(new vscode.RelativePattern(uri, '**/*'), false, true);
      const update = () => {
        clearTimeout(timer);
        timer = setTimeout(refresh, 150);
      };
      watchers.push(watcher, watcher.onDidCreate(update), watcher.onDidDelete(update));
    }
    refresh();
  }

  context.subscriptions.push(
    changed,
    vscode.window.registerTreeDataProvider(view.id, { onDidChangeTreeData: changed.event, getChildren, getTreeItem }),
    vscode.commands.registerCommand(view.refreshCommand, refresh),
    vscode.commands.registerCommand(view.searchCommand, searchFiles),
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
    title: 'Features',
    refreshCommand: 'toolium-cucumber.refreshExecutionFeatures',
    searchCommand: 'toolium-cucumber.searchExecutionFeatures',
    setting: 'featuresPath',
    defaultPath: 'acceptance/features',
    fileExtension: '.feature'
  });
  registerDirectoryView(context, {
    id: 'tooliumCucumber.executionOutput',
    title: 'Output',
    refreshCommand: 'toolium-cucumber.refreshExecutionOutput',
    searchCommand: 'toolium-cucumber.searchExecutionOutput',
    setting: 'outputPath',
    defaultPath: 'acceptance/_output'
  });
  registerDirectoryView(context, {
    id: 'tooliumCucumber.executionFileFilters',
    title: 'File Filters',
    refreshCommand: 'toolium-cucumber.refreshExecutionFileFilters',
    searchCommand: 'toolium-cucumber.searchExecutionFileFilters',
    setting: 'fileFilters'
  });
}
