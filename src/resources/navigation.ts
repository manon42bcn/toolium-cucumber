import { registerPlaceholderDecorations } from './placeholderDecorations';
import { registerUsageProviders } from './usages';
import { configuredBases, resourceConfiguration } from './paths';
import { findResourceFiles, poeOptions } from './resources';
import { resourcePreview } from './preview';
import { completionProvider } from './completionProvider';
import * as vscode from 'vscode';
import { filePathSegments, referenceAt, resolveJson, resolvePoe, resolveToolium, resolveYaml } from './resolver';

const resourceAtCursorContext = 'tooliumCucumber.hasResourceAtCursor';

export const editorLinkSelector: vscode.DocumentSelector = [
  { language: 'gherkin', scheme: 'file' }, { language: 'python', scheme: 'file' }
];

/** Identify editors that support direct resource navigation. */
function isResourceSource(document: vscode.TextDocument): boolean {
  return ['python', 'gherkin', 'feature'].includes(document.languageId) || document.uri.path.endsWith('.feature');
}

/** Resolve the resource at the cursor against the current workspace documents. */
export async function resolveResourceLinks(
  document: vscode.TextDocument, position: vscode.Position, token: vscode.CancellationToken
): Promise<vscode.LocationLink[] | undefined> {
  const ref = referenceAt(document.lineAt(position.line).text, position.character);
  if (!ref) return;
  const folder = vscode.workspace.getWorkspaceFolder(document.uri);
  if (!folder) return;
  const config = vscode.workspace.getConfiguration(resourceConfiguration, document.uri);
  if (ref.kind === 'FILE' || ref.kind === 'FILE_UTF8' || ref.kind === 'BASE64') {
    const segments = filePathSegments(ref.value);
    if (!segments || token.isCancellationRequested) return [];
    const basePath = config.get<string>(ref.kind === 'BASE64' ? 'base64Path' : 'filePath',
      'acceptance/resources');
    const [base] = configuredBases(folder.uri, [basePath]);
    if (!base) return [];
    const targetUri = vscode.Uri.joinPath(base, ...segments);
    try {
      // Stat the exact target: directories and nonexistent paths have no definition.
      const stat = await vscode.workspace.fs.stat(targetUri);
      if (token.isCancellationRequested || !(stat.type & vscode.FileType.File)) return [];
      const range = new vscode.Range(0, 0, 0, 0);
      return [{
        originSelectionRange: new vscode.Range(position.line, ref.start, position.line, ref.end),
        targetUri, targetRange: range, targetSelectionRange: range
      }];
    } catch {
      return [];
    }
  }
  const isToolium = ref.kind === 'TOOLIUM';
  const isConf = ref.kind === 'CONF';
  const isPoe = ref.kind === 'POE';
  const candidates = await findResourceFiles(document.uri, ref.kind, token);
  const results: { depth: number; priority: number; link: vscode.LocationLink }[] = [];
  for (const uri of candidates) {
    if (token.isCancellationRequested) return;
    try {
      const resource = await vscode.workspace.openTextDocument(uri);
      if (token.isCancellationRequested) return;
      const text = resource.getText();
      const resolvedPath = (isPoe || isToolium) ? undefined : (isConf ? resolveJson : resolveYaml)(text, ref.path);
      const matches = isToolium ? resolveToolium(text, ref.value)
        : isPoe ? resolvePoe(text, ref.value, poeOptions(config)) : resolvedPath ? [resolvedPath] : [];
      for (const resolved of matches) {
        const target = resource.positionAt(resolved.offset);
        const range = resource.getWordRangeAtPosition(target) ?? new vscode.Range(target, target);
        results.push({ depth: resolved.depth, priority: resolved.priority ?? 0, link: {
          originSelectionRange: new vscode.Range(position.line, ref.start, position.line, ref.end),
          targetUri: uri, targetRange: range, targetSelectionRange: range
        } });
      }
    } catch {
      // An unreadable resource must not prevent navigation to other files.
    }
  }
  if (token.isCancellationRequested) return;
  // Prefer the most specific match while preserving equally good duplicates.
  if (isPoe) {
    const firstPrefix = results.reduce((best, result) => Math.min(best, result.priority), Infinity);
    return results.filter(r => r.priority === firstPrefix).map(r => r.link);
  }
  const deepest = results.reduce((best, result) => Math.max(best, result.depth), 0);
  return results.filter(r => r.depth === deepest).map(r => r.link);
}

/** Register resource commands, hovers, completions, and references. */
export function registerResourceNavigation(context: vscode.ExtensionContext): void {
  registerUsageProviders(context);
  const selector: vscode.DocumentSelector = [
    { language: 'python' }, { language: 'gherkin' }, { language: 'feature' },
    { pattern: '**/*.feature' }
  ];
  registerPlaceholderDecorations(context, selector);
  let hasResourceAtCursor: boolean | undefined;

  /** Update context-menu visibility from the active cursor without reading resource files. */
  function refreshResourceContext(): void {
    const editor = vscode.window.activeTextEditor;
    const position = editor?.selection.active;
    const available = !!(editor && position && position.line < editor.document.lineCount
      && isResourceSource(editor.document)
      && vscode.workspace.getWorkspaceFolder(editor.document.uri)
      && referenceAt(editor.document.lineAt(position.line).text, position.character));
    if (available !== hasResourceAtCursor) {
      hasResourceAtCursor = available;
      void vscode.commands.executeCommand('setContext', resourceAtCursorContext, available);
    }
  }

  context.subscriptions.push(
    vscode.window.onDidChangeActiveTextEditor(refreshResourceContext),
    vscode.window.onDidChangeTextEditorSelection(({ textEditor }) => {
      if (textEditor === vscode.window.activeTextEditor) {
        refreshResourceContext();
      }
    }),
    vscode.workspace.onDidChangeTextDocument(({ document, contentChanges }) => {
      if (document === vscode.window.activeTextEditor?.document && contentChanges.length) {
        refreshResourceContext();
      }
    }),
    vscode.workspace.onDidChangeWorkspaceFolders(refreshResourceContext),
    vscode.commands.registerCommand('toolium-cucumber.openResource', openResource),
    vscode.languages.registerHoverProvider(selector, {
      /** Preview the resource and supply a link where editor links are unavailable. */
      async provideHover(document, position, token) {
        const line = document.lineAt(position.line).text;
        const ref = referenceAt(line, position.character);
        if (!ref || !vscode.workspace.getWorkspaceFolder(document.uri)) return;
        const editorLinkAvailable = vscode.languages.match(editorLinkSelector, document) > 0
          && vscode.workspace.getConfiguration('editor', document).get('links', true);
        let link: vscode.MarkdownString | undefined;
        if (!editorLinkAvailable) {
          const request = JSON.stringify([{
            uri: document.uri.toString(), line: position.line, character: ref.start,
            version: document.version, text: line.slice(ref.start, ref.end)
          }]);
          // VS Code can decode the command query again before parsing the JSON.
          const args = encodeURIComponent(request.replace(/%/g, '\\u0025'));
          link = new vscode.MarkdownString(`[Open resource](command:toolium-cucumber.openResource?${args})`);
          link.isTrusted = { enabledCommands: ['toolium-cucumber.openResource'] };
        }
        const range = new vscode.Range(position.line, ref.start, position.line, ref.end);
        if (!ref.value.includes('<')) {
          try {
            const values = await resourcePreview(document.uri, ref, token);
            if (token.isCancellationRequested) return;
            if (values.length) {
              const preview = new vscode.MarkdownString();
              preview.appendText(values.join('\n\n'));
              return new vscode.Hover(link ? [preview, link] : preview, range);
            }
          } catch {
            // Navigation is available even if a preview fails.
          }
        }
        return link && !token.isCancellationRequested ? new vscode.Hover(link, range) : undefined;
      }
    }),
    vscode.languages.registerCompletionItemProvider(selector, completionProvider, ':', '.')
  );
  refreshResourceContext();
}

interface ResourceRequest {
  uri: string;
  line: number;
  character: number;
  version: number;
  text: string;
}

/** Open the selected resource or ask the user to choose among equivalent matches. */
async function openResource(request?: ResourceRequest | vscode.Uri): Promise<void> {
  const editor = vscode.window.activeTextEditor;
  let document: vscode.TextDocument;
  let position: vscode.Position;
  if (request && typeof request === 'object' && 'fsPath' in request) {
    // Editor menus may pass the clicked document URI instead of a hover request.
    if (!editor || editor.document.uri.toString() !== request.toString()) {
      return;
    }
    request = undefined;
  }
  if (request !== undefined) {
    if (!request || typeof request.uri !== 'string' || typeof request.text !== 'string'
      || !Number.isInteger(request.line) || !Number.isInteger(request.character)
      || request.line < 0 || request.character < 0) return;
    // Hover links only operate on the still-active, unchanged source document.
    if (!editor || editor.document.uri.toString() !== request.uri
      || editor.document.version !== request.version || request.line >= editor.document.lineCount) return;
    document = editor.document;
    position = new vscode.Position(request.line, request.character);
    const line = document.lineAt(position.line).text;
    const ref = referenceAt(line, position.character);
    if (!ref || line.slice(ref.start, ref.end) !== request.text) return;
  } else {
    if (!editor) return;
    document = editor.document;
    position = editor.selection.active;
  }
  if (!isResourceSource(document)) return;
  if (!referenceAt(document.lineAt(position.line).text, position.character)) {
    void vscode.window.showInformationMessage('Place the cursor inside a Toolium resource placeholder.');
    return;
  }
  try {
    const links = await vscode.window.withProgress({
      location: vscode.ProgressLocation.Notification, title: 'Finding Toolium resource', cancellable: true
    }, async (_progress, token) => {
      const result = await resolveResourceLinks(document, position, token);
      return token.isCancellationRequested ? undefined : result;
    });
    if (!links) return;
    if (!links.length) {
      void vscode.window.showInformationMessage('No matching Toolium resource found.');
      return;
    }
    const selected = links.length === 1 ? links[0] : (await vscode.window.showQuickPick(
      links.map(link => ({
        label: vscode.workspace.asRelativePath(link.targetUri),
        description: `Line ${(link.targetSelectionRange ?? link.targetRange).start.line + 1}`, link
      })), { placeHolder: 'Select a Toolium resource' }))?.link;
    if (selected) await vscode.window.showTextDocument(selected.targetUri,
      { selection: selected.targetSelectionRange });
  } catch {
    void vscode.window.showErrorMessage('Unable to open the Toolium resource.');
  }
}
