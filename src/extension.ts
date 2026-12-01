import * as vscode from 'vscode';
import { access } from 'node:fs/promises';
import { dirname, join, relative, resolve, sep } from 'node:path';
import {
  actionStepQuery, actionSteps, FeatureSection, featureSections, featureSteps, isScenarioSection, jiraStoryCleanup, jiraStorySummary, parseFeature,
  scenarioAtLine, snippetStepQueries, stepCompletionContext, stepQueries, StepQuery
} from './feature';
import { PythonLiteral, StepCoverageIssue, StepDefinition, StepIndex, StepSuggestion, stepScaffold } from './step-index';
import { registerResourceNavigation } from './resources/navigation';
import { placeholderMatches, referenceAt } from './resources/resolver';
import { findJiraBugReferences, jiraBugId, jiraBugPrefixes, jiraIssueUrl, jiraScenarioTag, openJiraIssueUrl } from './jira-bugs';
import { FeatureFormattingOptions, formatFeature } from './feature-format';
import { registerScenarioResultsView } from './scenario-results-view';
import { pickLaunchDirectory } from './launch-directory';
import { registerScenarioTesting } from './scenario-testing';
import { chooseBehaveLaunch, startBehaveLaunch } from './scenario-launch';

const language = 'gherkin';
const diagnosticDelay = 200;
const undefinedStepCode = 'undefined-step';
const jiraStorySummaryCode = 'missing-jira-stories';
const createStepCommand = 'toolium-cucumber.createStepDefinition';
const integratedBrowserCommand = 'workbench.action.browser.open';
const followLinkCommand = 'toolium-cucumber.followEditorLink';

interface EditorLinkRequest {
  uri: string;
  version: number;
  line: number;
  character: number;
  text: string;
  kind: 'resource' | 'jira' | 'scenario';
}

/** Open a URL beside the active editor when the host exposes the integrated browser. */
async function openIntegratedBrowser(url: string): Promise<boolean> {
  if (!(await vscode.commands.getCommands(true)).includes(integratedBrowserCommand)) {
    return false;
  }
  await vscode.commands.executeCommand(integratedBrowserCommand, { url, openToSide: true });
  return true;
}

/** List sections in document order for tag lookups and diagnostics. */
function flattenSections(sections: FeatureSection[]): FeatureSection[] {
  return sections.flatMap((section) => [section, ...flattenSections(section.children)]);
}

/** Select a configured interpreter, a nearby virtual environment, or Python on PATH. */
async function stepInterpreter(configured: string, directory: string, workspace: string): Promise<string> {
  if (configured) {
    return /[/\\]/.test(configured) ? resolve(workspace, configured) : configured;
  }

  const executable = process.platform === 'win32' ? ['Scripts', 'python.exe'] : ['bin', 'python'];
  for (let folder = directory; ; folder = dirname(folder)) {
    const candidate = join(folder, '.venv', ...executable);
    try {
      await access(candidate);
      return candidate;
    } catch {
      if (relative(workspace, folder) === '' || folder === dirname(folder)) {
        break;
      }
    }
  }
  return process.platform === 'win32' ? 'python' : 'python3';
}

/** Resolve settings shared by automatic step assistance and explicit navigation. */
function stepSettings(document: vscode.TextDocument, workspace: string) {
  const config = vscode.workspace.getConfiguration('tooliumCucumber', document.uri);
  return {
    configuredInterpreter: config.get('pythonInterpreter', '').trim(),
    importPaths: config.get<string[]>('stepImportPaths', []).map((path) => resolve(workspace, path))
  };
}

/** Display a definition's source with a workspace-relative path when available. */
function stepOrigin(workspace: string, definition: StepDefinition): string {
  const local = relative(workspace, definition.path);
  const path = local.startsWith('..' + sep) ? definition.path : local;
  return `${path}:${definition.line + 1}`;
}

/** Format the pattern, origin, and Python docstring as untrusted hover or completion text. */
function stepDocumentation(workspace: string, definition: StepDefinition): vscode.MarkdownString {
  const content = new vscode.MarkdownString();
  content.appendText(`@${definition.kind} · ${definition.symbol}`);
  content.appendMarkdown('\n\n');
  content.appendText(definition.pattern);
  content.appendMarkdown('\n\n');
  content.appendText(stepOrigin(workspace, definition));
  if (definition.documentation) {
    content.appendMarkdown('\n\n');
    content.appendText(definition.documentation);
  }
  return content;
}

/** Escape inserted text for the target Python literal and protect braces in f-strings. */
function escapeStepInsertion(text: string, literal?: PythonLiteral): string {
  const escaped = literal && !literal.raw
    ? text.replaceAll('\\', '\\\\').replaceAll(literal.quote, '\\' + literal.quote)
    : text;
  return literal?.formatted ? escaped.replaceAll('{', '{{').replaceAll('}', '}}') : escaped;
}

/** Build a snippet that keeps repeated named parameters synchronized. */
function completionSnippet(suggestion: StepSuggestion, separator: string, literal?: PythonLiteral): vscode.SnippetString {
  const snippet = new vscode.SnippetString().appendText(separator);
  const fields = new Map<string, number>();
  let next = 1;
  for (const part of suggestion.parts) {
    if ('text' in part) {
      snippet.appendText(escapeStepInsertion(part.text, literal));
      continue;
    }
    const previous = part.name === null ? undefined : fields.get(part.name);
    if (previous !== undefined) {
      snippet.appendTabstop(previous);
    } else {
      if (part.name !== null) {
        fields.set(part.name, next);
      }
      snippet.appendPlaceholder(escapeStepInsertion(part.name ?? 'value', literal), next++);
    }
  }
  return snippet;
}

/** Register Gherkin providers, commands, and document lifecycle handlers. */
export function activate(context: vscode.ExtensionContext): void {
  registerResourceNavigation(context);
  registerScenarioResultsView(context);
  const diagnostics = vscode.languages.createDiagnosticCollection(language);
  const stepCoverageDiagnostics = vscode.languages.createDiagnosticCollection('toolium-cucumber-step-index');
  const stepIndex = new StepIndex(context.extensionPath);
  const cache = new WeakMap<vscode.TextDocument, {
    version: number;
    parsed: ReturnType<typeof parseFeature>;
    sections: FeatureSection[];
    allSections: FeatureSection[];
  }>();
  const pending = new Map<vscode.TextDocument, ReturnType<typeof setTimeout>>();
  const validationRuns = new WeakMap<vscode.TextDocument, symbol>();
  const missingSteps = new WeakMap<vscode.TextDocument, Map<number, StepQuery[]>>();
  const coverageByFeature = new Map<vscode.TextDocument, readonly StepCoverageIssue[]>();

  /** Publish coverage issues on their Python sources, once per issue across open features. */
  function updateStepCoverage(document: vscode.TextDocument, issues: readonly StepCoverageIssue[] = []): void {
    const previous = coverageByFeature.get(document) ?? [];
    if (issues.length) {
      coverageByFeature.set(document, issues);
    } else {
      coverageByFeature.delete(document);
    }

    // A shared Python file can affect several open features. Keep its diagnostic until
    // every feature that reported it has refreshed or closed.
    const affected = new Map<string, vscode.Uri>();
    for (const { path } of [...previous, ...issues]) {
      const uri = vscode.Uri.file(path);
      affected.set(uri.toString(), uri);
    }
    const pending = new Map<string, Map<string, vscode.Diagnostic>>();
    for (const coverage of coverageByFeature.values()) {
      for (const issue of coverage) {
        const key = vscode.Uri.file(issue.path).toString();
        if (!affected.has(key)) {
          continue;
        }
        const entries = pending.get(key) ?? new Map<string, vscode.Diagnostic>();
        const issueKey = JSON.stringify([issue.line, issue.code, issue.message]);
        if (!entries.has(issueKey)) {
          const position = new vscode.Position(issue.line, 0);
          const diagnostic = new vscode.Diagnostic(
            new vscode.Range(position, position),
            `Step validation is incomplete. ${issue.message}`,
            vscode.DiagnosticSeverity.Information
          );
          diagnostic.source = 'Toolium Cucumber';
          diagnostic.code = 'incomplete-step-index';
          entries.set(issueKey, diagnostic);
          pending.set(key, entries);
        }
      }
    }
    for (const [key, uri] of affected) {
      const entries = pending.get(key);
      if (entries) {
        stepCoverageDiagnostics.set(uri, [...entries.values()]);
      } else {
        stepCoverageDiagnostics.delete(uri);
      }
    }
  }

  /** Reuse the analysis for the current document version across editor providers. */
  function analyze(document: vscode.TextDocument) {
    const cached = cache.get(document);
    if (cached?.version === document.version) {
      return cached;
    }

    const text = document.getText();
    const parsed = parseFeature(text);
    const feature = parsed.document?.feature;
    const sections = feature ? featureSections(feature, text.split(/\r\n|\r|\n/)) : [];
    const result = { version: document.version, parsed, sections, allSections: flattenSections(sections) };
    cache.set(document, result);
    return result;
  }

  /** Resolve the active file-backed feature or stop the launch before Behave can run. */
  function activeFeatureForLaunch() {
    const editor = vscode.window.activeTextEditor;
    if (!editor || editor.document.languageId !== language || editor.document.uri.scheme !== 'file') {
      throw new Error('Open a feature file to run Behave.');
    }
    const { parsed, sections, allSections } = analyze(editor.document);
    const feature = parsed.document?.feature;
    if (!feature) {
      throw new Error('Use a valid feature file to run Behave.');
    }
    return { editor, feature, sections, allSections };
  }

  /** Supply the full active feature path as the only target selector in launch.json. */
  function featurePath(): string {
    return activeFeatureForLaunch().editor.document.uri.fsPath;
  }

  /** Supply a directory selected for the workspace folder containing the active feature. */
  async function featureDirectory(): Promise<string> {
    const { editor } = activeFeatureForLaunch();
    const { uri } = editor.document;
    const folder = vscode.workspace.getWorkspaceFolder(uri);
    if (folder?.uri.scheme !== 'file') {
      throw new Error('Open the feature in a file-based workspace to select a Behave directory.');
    }
    return pickLaunchDirectory(uri, folder.uri);
  }

  /** Supply the current scenario title to launch.json, or stop launch when there is no target. */
  function scenarioName(): string {
    const { editor, feature, sections } = activeFeatureForLaunch();
    const scenario = scenarioAtLine(sections, feature.language, editor.selection.active.line);
    if (!scenario?.name.trim()) {
      throw new Error('Place the cursor on a named scenario or scenario outline.');
    }
    return scenario.name;
  }

  /** Resolve the owning scenario header against the same saved text Behave will read. */
  function scenarioLocation(document: vscode.TextDocument, line: number): string {
    if (document.isDirty) {
      throw new Error('Save the feature before running a scenario by line.');
    }
    const { parsed, sections } = analyze(document);
    const feature = parsed.document?.feature;
    const scenario = feature && scenarioAtLine(sections, feature.language, line);
    if (!scenario) {
      throw new Error('Place the cursor on a scenario or scenario outline.');
    }
    // Behave uses the header's one-based line to select all rows of an outline.
    return `${document.uri.fsPath}:${scenario.line + 1}`;
  }

  /** Supply a single Behave location argument to the active F5 configuration. */
  function scenarioTarget(): string {
    const { editor } = activeFeatureForLaunch();
    return scenarioLocation(editor.document, editor.selection.active.line);
  }

  /** Reuse the feature analysis to identify the feature and scenario gutter controls. */
  function testingHeaders(document: vscode.TextDocument) {
    const { parsed, allSections } = analyze(document);
    const feature = parsed.document?.feature;
    if (!feature) return;
    return {
      feature: { name: feature.name, line: feature.location.line - 1 },
      scenarios: allSections.filter((section) => isScenarioSection(section, feature.language))
    };
  }

  /** Supply a literal Jira tag filter for the active feature, prompting if no ID is selected. */
  async function scenarioJiraTag(): Promise<string> {
    const { editor, allSections } = activeFeatureForLaunch();
    const { document, selection } = editor;
    const { line, character } = selection.active;
    if (selection.isEmpty) {
      for (const section of allSections) {
        const tag = section.tags.find(({ line: tagLine, column, name }) =>
          tagLine === line && character >= column && character < column + name.length);
        const filter = tag?.name.startsWith('@jira.') ? jiraScenarioTag(tag.name) : undefined;
        if (filter) return filter;
      }
    } else {
      const filter = jiraScenarioTag(document.getText(selection));
      if (filter) return filter;
      throw new Error('Select a complete Jira issue ID or an @jira. execution tag.');
    }

    const value = await vscode.window.showInputBox({
      prompt: 'Enter the Jira issue ID for this feature',
      placeHolder: 'TOOLIUM-123',
      /** Validate the input before VS Code passes it to Behave. */
      validateInput(value) {
        return jiraScenarioTag(value) ? undefined : 'Enter a complete Jira issue ID or an @jira. execution tag.';
      }
    });
    const filter = value === undefined ? undefined : jiraScenarioTag(value);
    if (!filter) {
      throw new Error('Jira scenario selection was cancelled.');
    }
    if (vscode.window.activeTextEditor?.document !== document) {
      throw new Error('The active feature changed. Start the Behave launch again.');
    }
    return filter;
  }

  /** Supply the packaged formatter's import directory to a launch configuration. */
  function behaveFormatterPath(): string {
    return context.asAbsolutePath('python');
  }

  /** Cancel any diagnostic update queued for this document. */
  function cancelValidation(document: vscode.TextDocument) {
    clearTimeout(pending.get(document));
    pending.delete(document);
  }

  /** Refresh diagnostics after edits have paused. */
  function validate(document: vscode.TextDocument) {
    if (document.languageId !== language) {
      return;
    }
    cancelValidation(document);
    const run = Symbol();
    validationRuns.set(document, run);
    missingSteps.delete(document);
    pending.set(document, setTimeout(() => {
      pending.delete(document);
      const { parsed, allSections } = analyze(document);
      const issues = [...parsed.issues, ...allSections.flatMap((section) => section.tagIssues)];
      const syntax = issues.flatMap((issue) => {
        let line = Math.max(0, Math.min(issue.line, document.lineCount - 1));
        // EOF errors refer to an unfinished construct, even when the last lines are comments.
        if (issue.message.startsWith('unexpected end of file')) {
          if (issue.message.includes('#DocStringSeparator')) {
            for (let candidate = line; candidate >= 0; candidate--) {
              if (/^\s*(?:"""|```)/.test(document.lineAt(candidate).text)) {
                line = candidate;
                break;
              }
            }
          }
          while (line > 0 && /^\s*(?:#.*)?$/.test(document.lineAt(line).text)) {
            line--;
          }
        }
        const text = document.lineAt(line).text;
        if (/^\s*#/.test(text) && !/^\s*#\s*language\s*:/.test(text)) {
          return [];
        }
        const start = document.validatePosition(new vscode.Position(
          line,
          line === issue.line ? Math.max(0, issue.column) : document.lineAt(line).firstNonWhitespaceCharacterIndex
        ));
        const end = issue.length === undefined
          ? document.lineAt(start.line).range.end
          : document.validatePosition(start.translate(0, issue.length));
        const range = new vscode.Range(start, end);
        const diagnostic = new vscode.Diagnostic(range, issue.message, vscode.DiagnosticSeverity.Error);
        diagnostic.source = 'Gherkin';
        return [diagnostic];
      });
      const feature = parsed.document?.feature;
      if (feature) {
        const summary = jiraStorySummary(feature);
        if (summary) {
          const first = summary.edits[0];
          const start = new vscode.Position(first.line, first.column);
          const end = first.length ? start.translate(0, first.length) : document.lineAt(first.line).range.end;
          const messages = [];
          if (summary.missing.length) messages.push(`Feature @US tag is missing: ${summary.missing.join(', ')}.`);
          if (summary.duplicates.length) messages.push(`Feature @US tag has duplicate Jira IDs: ${summary.duplicates.join(', ')}.`);
          const diagnostic = new vscode.Diagnostic(
            new vscode.Range(start, end), messages.join(' '),
            vscode.DiagnosticSeverity.Warning
          );
          diagnostic.source = 'Toolium Cucumber';
          diagnostic.code = jiraStorySummaryCode;
          syntax.push(diagnostic);
        }
        const steps = [...actionSteps(feature, document.getText()), ...featureSteps(feature)];
        const outline = steps.filter((step) => step.missingColumns.length).map((step) => {
          const range = document.lineAt(step.line).range.with({ start: new vscode.Position(step.line, step.column) });
          const columns = step.missingColumns.map((name) => `<${name}>`).join(', ');
          const diagnostic = new vscode.Diagnostic(range, `Missing Examples columns: ${columns}.`, vscode.DiagnosticSeverity.Error);
          diagnostic.source = 'Gherkin';
          diagnostic.code = 'missing-examples-columns';
          return diagnostic;
        });
        const base = [...syntax, ...outline];
        diagnostics.set(document.uri, base);
        void validateStepDefinitions(document, steps, base, run);
      } else {
        diagnostics.set(document.uri, syntax);
        updateStepCoverage(document);
      }
    }, diagnosticDelay));
  }

  /** Check all runnable steps with a single worker request, discarding outdated responses. */
  async function validateStepDefinitions(
    document: vscode.TextDocument,
    steps: ReturnType<typeof featureSteps>,
    base: vscode.Diagnostic[],
    run: symbol
  ): Promise<void> {
    const workspace = assistanceWorkspace(document);
    const queries = steps.flatMap((step) => step.checkable ? step.queries.map((query) => ({ step, query })) : []);
    if (!workspace || !queries.length) {
      updateStepCoverage(document);
      return;
    }
    const { configuredInterpreter, importPaths } = stepSettings(document, workspace);
    const feature = document.uri.fsPath;
    try {
      const interpreter = await stepInterpreter(configuredInterpreter, dirname(feature), workspace);
      if (validationRuns.get(document) !== run) {
        return;
      }
      const result = await stepIndex.diagnose(interpreter, {
        workspace, feature, importPaths, queries: queries.map(({ query }) => query)
      });
      if (validationRuns.get(document) !== run) {
        return;
      }
      if (result.status === 'incomplete') {
        updateStepCoverage(document, result.issues);
        return;
      }
      updateStepCoverage(document);
      if (result.status !== 'complete') {
        return;
      }

      const missing = new Map<number, StepQuery[]>();
      for (const index of result.missing) {
        const { step, query } = queries[index];
        const previous = missing.get(step.line) ?? [];
        if (!previous.length) {
          missing.set(step.line, previous);
        }
        previous.push(query);
      }
      missingSteps.set(document, missing);
      const unresolved = steps.flatMap((step) => {
        const cases = missing.get(step.line);
        if (!cases) {
          return [];
        }
        const range = document.lineAt(step.line).range.with({ start: new vscode.Position(step.line, step.column) });
        const message = cases.length === 1
          ? `No Python step definition found for “${cases[0].text}”.`
          : `No Python step definitions found for ${cases.length} distinct example values.`;
        const diagnostic = new vscode.Diagnostic(range, message, vscode.DiagnosticSeverity.Warning);
        diagnostic.source = 'Toolium Cucumber';
        diagnostic.code = undefinedStepCode;
        return [diagnostic];
      });
      diagnostics.set(document.uri, [...base, ...unresolved]);
    } catch {
      // Syntax and outline diagnostics remain available without a working interpreter.
      if (validationRuns.get(document) === run) {
        updateStepCoverage(document);
      }
    }
  }

  /** Convert a section and its children to Outline symbols. */
  function symbol(document: vscode.TextDocument, section: FeatureSection): vscode.DocumentSymbol {
    const header = document.lineAt(section.line).range.with({
      start: new vscode.Position(section.line, section.column)
    });
    const range = new vscode.Range(
      document.lineAt(section.startLine).range.start,
      document.lineAt(section.endLine).range.end
    );
    const result = new vscode.DocumentSymbol(
      section.name || section.keyword,
      section.name ? section.keyword : '',
      section.children.length ? vscode.SymbolKind.Namespace : vscode.SymbolKind.Method,
      range,
      header
    );
    result.children = section.children.map((child) => symbol(document, child));
    return result;
  }

  /** Return foldable section ranges with each heading left visible. */
  function folds(sections: FeatureSection[]): vscode.FoldingRange[] {
    return sections.flatMap((section) => [
      ...(section.endLine > section.line ? [new vscode.FoldingRange(section.line, section.endLine)] : []),
      ...folds(section.children)
    ]);
  }

  /** Prompt for a tag and jump to a matching section in the current feature. */
  async function findByTag() {
    const document = vscode.window.activeTextEditor?.document;
    if (document?.languageId !== language) {
      return;
    }

    const { allSections, version } = analyze(document);
    const tags = [...new Set(allSections.flatMap((section) => section.tags.map((tag) => tag.name)))].sort();
    if (!tags.length) {
      vscode.window.setStatusBarMessage('No Gherkin tags found in this feature.', 3000);
      return;
    }

    const tag = await vscode.window.showQuickPick(tags, { placeHolder: 'Select a Gherkin tag' });
    // The stored coordinates only apply to the version used to populate the picker.
    if (!tag || document.isClosed || document.version !== version) {
      return;
    }

    const sections = allSections
      .filter((section) => section.tags.some((entry) => entry.name === tag))
      .map((section) => ({
        label: section.name || section.keyword,
        description: `${section.keyword} · Line ${section.line + 1}`,
        section
      }));
    const selected = await vscode.window.showQuickPick(sections, { placeHolder: `Sections with ${tag}` });
    if (selected && !document.isClosed && document.version === version) {
      const { line, column } = selected.section;
      const position = new vscode.Position(line, column);
      await vscode.window.showTextDocument(document, { selection: new vscode.Range(position, position) });
    }
  }

  /** Find the trusted file-based workspace used by background step assistance. */
  function assistanceWorkspace(document: vscode.TextDocument): string | undefined {
    const workspace = vscode.workspace.getWorkspaceFolder(document.uri);
    if (vscode.workspace.isTrusted && document.uri.scheme === 'file' && workspace?.uri.scheme === 'file') {
      return workspace.uri.fsPath;
    }
  }

  /** Remove unreferenced Jira keys from the active feature on explicit request. */
  async function cleanJiraStorySummary(): Promise<void> {
    const editor = vscode.window.activeTextEditor;
    if (!editor || editor.document.languageId !== language) {
      return;
    }
    const { document } = editor;
    const feature = analyze(document).parsed.document?.feature;
    if (!feature) {
      await vscode.window.showInformationMessage('Open a valid feature to clean its @US tag.');
      return;
    }
    const corrections = jiraStoryCleanup(feature);
    if (!corrections.length) {
      vscode.window.setStatusBarMessage('No unreferenced or duplicate Jira stories in the feature @US tag.', 3000);
      return;
    }
    await editor.edit((edit) => {
      for (const correction of corrections) {
        const start = new vscode.Position(correction.line, correction.column);
        edit.replace(new vscode.Range(start, start.translate(0, correction.length)), correction.text);
      }
    });
  }

  /** Resolve the issue under the cursor or in the current selection. */
  function jiraUrlAtSelection(editor: vscode.TextEditor, template: string): string | undefined {
    const { document, selection } = editor;
    const range = selection.isEmpty
      ? document.getWordRangeAtPosition(selection.active, /[A-Za-z0-9_]+-[A-Za-z0-9_-]+/)
      : selection;
    return range ? jiraIssueUrl(template, document.getText(range)) : undefined;
  }

  let hasJiraIssueAtCursor: boolean | undefined;

  /** Show the context menu action when the current selection resolves to a Jira URL. */
  function refreshJiraIssueContext(): void {
    const editor = vscode.window.activeTextEditor;
    const available = !!editor && !!jiraUrlAtSelection(editor, vscode.workspace
      .getConfiguration('tooliumCucumber.jira', editor.document.uri)
      .get<string>('issueUrlTemplate', ''));
    if (available !== hasJiraIssueAtCursor) {
      hasJiraIssueAtCursor = available;
      void vscode.commands.executeCommand('setContext', 'tooliumCucumber.hasJiraIssueAtCursor', available);
    }
  }

  /** Open the Jira issue at the cursor or prompt for its full ID. */
  async function openJiraIssue(issue?: string): Promise<void> {
    const editor = vscode.window.activeTextEditor;
    const config = vscode.workspace.getConfiguration('tooliumCucumber.jira', editor?.document.uri);
    const template = config.get<string>('issueUrlTemplate', '');
    if (!jiraIssueUrl(template, 'TOOLIUM-1')) {
      await vscode.window.showInformationMessage('Configure tooliumCucumber.jira.issueUrlTemplate with an HTTP(S) URL containing (id).');
      return;
    }

    let url = typeof issue === 'string' ? jiraIssueUrl(template, issue) : editor ? jiraUrlAtSelection(editor, template) : undefined;
    if (!url && typeof issue !== 'string') {
      const value = await vscode.window.showInputBox({
        prompt: 'Enter the full Jira issue ID',
        validateInput: (candidate) => jiraIssueUrl(template, candidate) ? undefined : 'Enter a complete Jira issue ID.'
      });
      if (value === undefined) {
        return;
      }
      url = jiraIssueUrl(template, value);
    }
    if (!url) {
      return;
    }
    try {
      const opened = await openJiraIssueUrl(
        url, config.get('openInIntegratedBrowser', false), openIntegratedBrowser,
        (address) => vscode.env.openExternal(vscode.Uri.parse(address))
      );
      if (opened) {
        return;
      }
    } catch {
      // Report a failed external launch through the same user-facing message.
    }
    await vscode.window.showErrorMessage('Unable to open the Jira issue in the browser.');
  }

  /** Link recognized resources, Jira IDs, and opt-in scenario headers to their existing actions. */
  function editorLinks(document: vscode.TextDocument, token: vscode.CancellationToken): vscode.DocumentLink[] {
    if (token.isCancellationRequested || !vscode.workspace.getWorkspaceFolder(document.uri)) return [];
    const links: vscode.DocumentLink[] = [];

    /** Bind the exact source range and version so stale links cannot act on an edited file. */
    function add(kind: EditorLinkRequest['kind'], line: number, start: number, end: number, tooltip: string): void {
      const range = new vscode.Range(line, start, line, end);
      const request: EditorLinkRequest = {
        kind, uri: document.uri.toString(), version: document.version,
        line, character: start, text: document.getText(range)
      };
      const args = encodeURIComponent(JSON.stringify([request]).replace(/%/g, '\\u0025'));
      const link = new vscode.DocumentLink(range, vscode.Uri.parse(`command:${followLinkCommand}?${args}`));
      link.tooltip = tooltip;
      links.push(link);
    }

    for (let line = 0; line < document.lineCount; line++) {
      for (const reference of placeholderMatches(document.lineAt(line).text)) {
        add('resource', line, reference.start, reference.end, 'Open Toolium resource');
      }
    }

    if (document.languageId !== language) return links;
    const { parsed, allSections } = analyze(document);
    const feature = parsed.document?.feature;
    if (!feature) return links;
    const template = vscode.workspace.getConfiguration('tooliumCucumber.jira', document.uri).get('issueUrlTemplate', '');
    const canOpenJira = !!jiraIssueUrl(template, 'TOOLIUM-1');
    const canRun = vscode.workspace.isTrusted && document.uri.scheme === 'file'
      && vscode.workspace.getConfiguration('tooliumCucumber.navigation', document.uri).get('runScenarioOnClick', false);
    for (const section of allSections) {
      if (canRun && isScenarioSection(section, feature.language)) {
        const text = document.lineAt(section.line).text;
        const colon = text.indexOf(':', section.column + section.keyword.length);
        if (colon >= 0) {
          const start = colon + 1 + (text.slice(colon + 1).match(/^\s*/)?.[0].length ?? 0);
          const end = text.trimEnd().length;
          let cursor = start;
          // A resource inside a scenario title must keep its own navigation action.
          for (const reference of placeholderMatches(text)) {
            if (reference.end <= start || reference.start >= end) continue;
            if (cursor < reference.start) add('scenario', section.line, cursor, reference.start, 'Run scenario');
            cursor = reference.end;
          }
          if (cursor < end) add('scenario', section.line, cursor, end, 'Run scenario');
        }
      }
      if (canOpenJira) {
        for (const tag of section.tags) {
          if (tag.originLine !== section.line || !/^@(?:jira|US)\./i.test(tag.name)) continue;
          for (const issue of tag.name.matchAll(/(?<![\w-])[A-Z][A-Z0-9_]*-\d+(?![\w-])/gi)) {
            const start = tag.column + issue.index;
            add('jira', tag.line, start, start + issue[0].length, 'Open Jira issue');
          }
        }
      }
    }
    return links;
  }

  /** Dispatch a clicked link only while its original document and range are still current. */
  async function followEditorLink(request?: EditorLinkRequest): Promise<void> {
    const document = vscode.window.activeTextEditor?.document;
    if (!request || !document || request.uri !== document.uri.toString() || request.version !== document.version
      || !Number.isSafeInteger(request.line) || request.line < 0 || request.line >= document.lineCount
      || !Number.isSafeInteger(request.character) || request.character < 0 || typeof request.text !== 'string'
      || !request.text || document.lineAt(request.line).text.slice(request.character, request.character + request.text.length) !== request.text) return;
    if (request.kind === 'resource') {
      await vscode.commands.executeCommand('toolium-cucumber.openResource', request);
    } else if (request.kind === 'jira') {
      await openJiraIssue(request.text);
    } else if (request.kind === 'scenario' && document.languageId === language && document.uri.scheme === 'file'
      && vscode.workspace.isTrusted
      && vscode.workspace.getConfiguration('tooliumCucumber.navigation', document.uri).get('runScenarioOnClick', false)) {
      const folder = vscode.workspace.getWorkspaceFolder(document.uri);
      const { parsed, allSections } = analyze(document);
      const feature = parsed.document?.feature;
      if (!folder || !feature || !allSections.some((section) =>
        section.line === request.line && isScenarioSection(section, feature.language))) return;
      try {
        const target = scenarioLocation(document, request.line);
        const launch = await chooseBehaveLaunch(folder, 'scenario');
        if (launch && !document.isClosed && !document.isDirty && document.version === request.version) {
          await startBehaveLaunch(folder, launch, 'scenario', target, true);
        }
      } catch (error) {
        void vscode.window.showErrorMessage(error instanceof Error ? error.message : 'Unable to launch the scenario.');
      }
    }
  }

  /** Search configured workspace folders for an exact bug ID and open the selected occurrence. */
  async function searchJiraBugReferences(value?: string): Promise<void> {
    const folders = (vscode.workspace.workspaceFolders ?? []).map((folder) => {
      const config = vscode.workspace.getConfiguration('tooliumCucumber.jira', folder.uri);
      const setting = config.inspect<string[]>('issuePrefixes');
      // An explicitly empty list disables the search even when the legacy key is still present.
      const values = setting?.workspaceFolderValue ?? setting?.workspaceValue ?? setting?.globalValue
        ?? config.get<string[]>('bugPrefixes', []);
      return { folder, prefixes: jiraBugPrefixes(values) };
    }).filter(({ prefixes }) => prefixes.size);
    const prefixes = new Set(folders.flatMap((entry) => [...entry.prefixes]));
    if (!prefixes.size) {
      await vscode.window.showInformationMessage('Configure tooliumCucumber.jira.issuePrefixes to find Jira bug references.');
      return;
    }
    const input = typeof value === 'string' ? value : await vscode.window.showInputBox({
      prompt: 'Enter the full Jira bug ID',
      validateInput: (candidate) => jiraBugId(candidate, prefixes) ? undefined : 'Enter an ID with a configured Jira project prefix.'
    });
    if (input === undefined) {
      return;
    }
    const id = jiraBugId(input, prefixes);
    if (!id) {
      await vscode.window.showInformationMessage('Enter an ID with a configured Jira project prefix.');
      return;
    }

    const results = await vscode.window.withProgress({
      location: vscode.ProgressLocation.Notification,
      title: `Finding Jira bug references for ${id}`,
      cancellable: true
    }, async (_progress, token) => {
      const matches: (vscode.QuickPickItem & { uri: vscode.Uri; range: vscode.Range; sourceText: string })[] = [];
      const open = new Map(vscode.workspace.textDocuments.map((document) => [document.uri.toString(), document]));
      for (const { folder, prefixes: allowed } of folders) {
        if (!jiraBugId(id, allowed)) {
          continue;
        }
        const files = await vscode.workspace.findFiles(new vscode.RelativePattern(folder, '**/*.feature'),
          '**/{.git,.venv,venv,node_modules}/**', undefined, token);
        for (const uri of files.sort((a, b) => a.path.localeCompare(b.path))) {
          if (token.isCancellationRequested) {
            return;
          }
          if (vscode.workspace.getWorkspaceFolder(uri)?.uri.toString() !== folder.uri.toString()) {
            continue;
          }
          try {
            // Reading unopened files directly avoids triggering editor diagnostics across the workspace.
            const document = open.get(uri.toString());
            const source = document?.getText() ?? new TextDecoder().decode(await vscode.workspace.fs.readFile(uri));
            if (!source.includes('@jira.link.detects.')) {
              continue;
            }
            const feature = (document ? analyze(document).parsed : parseFeature(source)).document?.feature;
            if (!feature) {
              continue;
            }
            const lines = source.split(/\r\n|\r|\n/);
            for (const match of findJiraBugReferences(feature, id, allowed)) {
              const start = new vscode.Position(match.line, match.column);
              matches.push({
                label: match.label,
                description: `${vscode.workspace.asRelativePath(uri, true)}:${match.line + 1}`,
                detail: match.kind === 'tag' ? 'Jira acceptance link tag' : 'Examples cell',
                uri, range: new vscode.Range(start, start.translate(0, match.length)),
                sourceText: lines[match.line].slice(match.column, match.column + match.length)
              });
            }
          } catch {
            // One missing or unreadable feature should not hide other references.
          }
        }
      }
      return token.isCancellationRequested ? undefined : matches;
    });
    if (!results) {
      return;
    }
    if (!results.length) {
      await vscode.window.showInformationMessage(`No Jira bug references found for ${id}.`);
      return;
    }
    const selected = results.length === 1 ? results[0] : await vscode.window.showQuickPick(results, {
      placeHolder: `Select a reference to ${id}`, matchOnDescription: true
    });
    if (selected) {
      const document = await vscode.workspace.openTextDocument(selected.uri);
      if (document.getText(selected.range) === selected.sourceText) {
        await vscode.window.showTextDocument(document, { selection: selected.range });
      } else {
        await vscode.window.showInformationMessage('The feature changed. Run the Jira bug reference search again.');
      }
    }
  }

  /** Offer a feature tag correction or a scaffold for an undefined step. */
  function provideQuickFixes(
    document: vscode.TextDocument, _range: vscode.Range | vscode.Selection, context: vscode.CodeActionContext
  ): vscode.CodeAction[] {
    return context.diagnostics.flatMap((diagnostic) => {
      if (diagnostic.code === jiraStorySummaryCode) {
        const feature = analyze(document).parsed.document?.feature;
        const summary = feature && jiraStorySummary(feature);
        if (!summary) {
          return [];
        }
        const action = new vscode.CodeAction('Update feature @US tag', vscode.CodeActionKind.QuickFix);
        action.diagnostics = [diagnostic];
        const edit = new vscode.WorkspaceEdit();
        for (const { line, column, length, text } of summary.edits) {
          if (length) {
            const start = new vscode.Position(line, column);
            edit.replace(document.uri, new vscode.Range(start, start.translate(0, length)), text);
          } else {
            const newline = document.eol === vscode.EndOfLine.CRLF ? '\r\n' : '\n';
            const indentation = document.lineAt(line).text.slice(0, column);
            edit.insert(document.uri, new vscode.Position(line, 0), indentation + text + newline);
          }
        }
        action.edit = edit;
        return [action];
      }
      const line = diagnostic.range.start.line;
      if (diagnostic.code !== undefinedStepCode || !missingSteps.get(document)?.has(line)) {
        return [];
      }
      const title = 'Create Python step definition';
      const action = new vscode.CodeAction(title, vscode.CodeActionKind.QuickFix);
      action.diagnostics = [diagnostic];
      action.command = { title, command: createStepCommand, arguments: [document.uri, document.version, line] };
      return [action];
    });
  }

  /** Find a destination name without overwriting an existing step module. */
  async function scaffoldTarget(directory: string, stem: string): Promise<vscode.Uri> {
    for (let suffix = 1; ; suffix++) {
      const name = suffix === 1 ? stem : `${stem}_${suffix}`;
      const target = vscode.Uri.file(join(directory, name + '.py'));
      try {
        await vscode.workspace.fs.stat(target);
      } catch (error) {
        if (error instanceof vscode.FileSystemError && error.code === 'FileNotFound') {
          return target;
        }
        throw error;
      }
    }
  }

  /** Recheck a reported step and create its Python scaffold in the suite's steps directory. */
  async function createStepDefinition(uri: vscode.Uri, version: number, line: number): Promise<void> {
    const document = vscode.workspace.textDocuments.find((entry) => entry.uri.toString() === uri.toString());
    if (!document || document.version !== version) {
      return;
    }
    const workspace = assistanceWorkspace(document);
    const queries = missingSteps.get(document)?.get(line);
    if (!workspace || !queries?.length) {
      return;
    }
    const selection = queries.length === 1 ? { query: queries[0] } : await vscode.window.showQuickPick(
      queries.map((query) => ({ label: query.text, query })),
      { placeHolder: 'Select an unresolved Examples value' }
    );
    if (!selection || document.isClosed || document.version !== version) {
      return;
    }

    const { query } = selection;
    const { configuredInterpreter, importPaths } = stepSettings(document, workspace);
    try {
      const feature = uri.fsPath;
      const interpreter = await stepInterpreter(configuredInterpreter, dirname(feature), workspace);
      const result = await stepIndex.diagnose(interpreter, { workspace, feature, importPaths, queries: [query] });
      if (document.isClosed || document.version !== version) {
        return;
      }
      if (result.status !== 'complete' || !result.missing.length) {
        validate(document);
        await vscode.window.showInformationMessage('This step can no longer be confirmed as undefined.');
        return;
      }

      const { fileStem, source } = stepScaffold(query.text);
      const target = await scaffoldTarget(result.stepsDirectory, fileStem);
      const edit = new vscode.WorkspaceEdit();
      edit.createFile(target, { overwrite: false, ignoreIfExists: false, contents: new TextEncoder().encode(source) });
      if (!await vscode.workspace.applyEdit(edit)) {
        await vscode.window.showErrorMessage('Unable to create the Python step definition.');
        return;
      }
      const start = new vscode.Position(5, 4);
      await vscode.window.showTextDocument(target, { selection: new vscode.Range(start, start) });
      validate(document);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      await vscode.window.showErrorMessage(`Unable to create the Python step definition. ${message}`);
    }
  }

  /** Refresh open feature diagnostics when Python files, trust, or index settings change. */
  function validateOpenFeatures(): void {
    vscode.workspace.textDocuments.forEach(validate);
  }

  /** Discover workspace suites that import a shared Python caller. */
  async function sharedStepSuites(interpreter: string, workspace: string, path: string, importPaths: string[]) {
    const files = await vscode.workspace.findFiles(
      new vscode.RelativePattern(workspace, '**/steps/*.py'), '**/{.git,.venv,venv,node_modules}/**'
    );
    const suites = [...new Set(files.map((file) => dirname(dirname(file.fsPath))))].sort();
    return stepIndex.findSuites(interpreter, { workspace, path, suites, importPaths });
  }

  /** Offer suite-specific step bodies while the user types after a Gherkin keyword. */
  async function provideStepCompletions(
    document: vscode.TextDocument, position: vscode.Position, token: vscode.CancellationToken
  ): Promise<vscode.CompletionList | undefined> {
    const workspace = assistanceWorkspace(document);
    if (!workspace || token.isCancellationRequested) {
      return;
    }
    const version = document.version;
    const source = document.getText();
    const currentLine = document.lineAt(position.line);
    const python = document.languageId === 'python';
    if (python && (!/^\s*(?:Given|When|Then|And|But)(?:\s|$)/.test(currentLine.text)
      || !source.includes('execute_steps'))) {
      return;
    }
    let context = python ? undefined : stepCompletionContext(source, position.line, position.character);
    if (!python && !context) {
      return;
    }
    const { configuredInterpreter, importPaths } = stepSettings(document, workspace);
    try {
      const path = document.uri.fsPath;
      const interpreter = await stepInterpreter(configuredInterpreter, dirname(path), workspace);
      if (token.isCancellationRequested) {
        return;
      }
      let literal: PythonLiteral | undefined;
      let suites: string[] = [];
      if (python) {
        const snippet = await stepIndex.inspectPython(interpreter, {
          workspace, path, source, line: position.line,
          column: Array.from(currentLine.text.slice(0, position.character)).length
        });
        if (!snippet?.completion || token.isCancellationRequested) {
          return;
        }
        literal = snippet.completion;
        context = stepCompletionContext(
          `Feature: Steps\nScenario: Inline steps\n${snippet.text}`, snippet.line + 2, position.character
        );
        if (!context || context.kind === 'step') {
          return;
        }
        suites = snippet.suite ? [snippet.suite] : await sharedStepSuites(interpreter, workspace, path, importPaths);
      }
      if (!context || token.isCancellationRequested || document.version !== version) {
        return;
      }
      const { kind, prefix, start: startColumn, separator } = context;
      const request = { workspace, importPaths, kind, prefix };
      const results = python
        ? await Promise.allSettled(suites.map(async (suite) => {
          const selectedInterpreter = await stepInterpreter(configuredInterpreter, suite, workspace);
          return stepIndex.complete(selectedInterpreter, { ...request, suite });
        }))
        : [{ status: 'fulfilled' as const, value: await stepIndex.complete(interpreter, { ...request, feature: path }) }];
      if (token.isCancellationRequested || document.version !== version) {
        return;
      }

      const items = new Map<string, StepSuggestion>();
      let incomplete = false;
      for (const result of results) {
        if (result.status === 'fulfilled') {
          incomplete ||= result.value.incomplete;
          for (const suggestion of result.value.items) {
            const key = JSON.stringify(suggestion.parts);
            if (!items.has(key)) {
              items.set(key, suggestion);
            }
          }
        }
      }
      const start = new vscode.Position(position.line, startColumn);
      const end = currentLine.range.end;
      const completions: vscode.CompletionItem[] = [];
      for (const suggestion of items.values()) {
        const label = suggestion.parts.map((part) => 'text' in part ? part.text : `{${part.name ?? 'value'}}`).join('');
        // A delimiter character in a raw string cannot be escaped without changing the step text.
        if (literal && (/[\r\n\0]/.test(label) || (literal.raw && label.includes(literal.quote)))) {
          continue;
        }
        if (completions.length === 100) {
          incomplete = true;
          break;
        }
        const item = new vscode.CompletionItem(label, vscode.CompletionItemKind.Function);
        item.range = { inserting: new vscode.Range(start, position), replacing: new vscode.Range(start, end) };
        item.sortText = String(completions.length).padStart(3, '0');
        if (!label.toLowerCase().startsWith(prefix.toLowerCase())) {
          item.filterText = prefix + ' ' + label;
        }
        item.insertText = completionSnippet(suggestion, separator, literal);
        item.detail = stepOrigin(workspace, suggestion);
        item.documentation = stepDocumentation(workspace, suggestion);
        completions.push(item);
      }
      return new vscode.CompletionList(completions, incomplete);
    } catch {
      // Explicit navigation reports configuration errors without interrupting typing.
      return;
    }
  }

  /** Show the resolved Python function, pattern, source, and docstring over a step. */
  async function provideStepHover(
    document: vscode.TextDocument, position: vscode.Position, token: vscode.CancellationToken
  ): Promise<vscode.Hover | undefined> {
    const workspace = assistanceWorkspace(document);
    if (!workspace || token.isCancellationRequested) {
      return;
    }
    const feature = analyze(document).parsed.document?.feature;
    if (!feature) {
      return;
    }
    const version = document.version;
    const queries = stepQueries(feature, position.line);
    if (!queries.length) {
      queries.push(...actionStepQuery(feature, document.getText(), position.line));
    }
    if (!queries.length) {
      return;
    }
    const { configuredInterpreter, importPaths } = stepSettings(document, workspace);
    try {
      const path = document.uri.fsPath;
      const interpreter = await stepInterpreter(configuredInterpreter, dirname(path), workspace);
      if (token.isCancellationRequested) {
        return;
      }
      const { matches } = await stepIndex.resolve(interpreter, { workspace, feature: path, importPaths, queries });
      if (token.isCancellationRequested || document.version !== version || !matches.length) {
        return;
      }
      return new vscode.Hover(
        matches.map((definition) => stepDocumentation(workspace, definition)),
        document.lineAt(position.line).range
      );
    } catch {
      return;
    }
  }

  /** Resolve the step under the cursor and open its Python function. */
  async function goToStepDefinition(): Promise<void> {
    const editor = vscode.window.activeTextEditor;
    if (!editor || ![language, 'python'].includes(editor.document.languageId)) {
      return;
    }
    const { document, selection } = editor;
    const workspace = vscode.workspace.getWorkspaceFolder(document.uri);
    if (document.uri.scheme !== 'file' || workspace?.uri.scheme !== 'file') {
      await vscode.window.showInformationMessage('Open the file in a file-based workspace to find step definitions.');
      return;
    }
    if (!vscode.workspace.isTrusted) {
      await vscode.window.showInformationMessage('Trust this workspace to use its Python interpreter for step navigation.');
      return;
    }

    const version = document.version;
    try {
      const matches = await resolveStepAt(document, selection.active, workspace.uri.fsPath, true);
      if (!matches.length) return;
      const selected = matches.length === 1 ? matches[0] : (await vscode.window.showQuickPick(
        matches.map((match) => ({
          label: match.symbol, description: stepOrigin(workspace.uri.fsPath, match), detail: match.pattern, match
        })), { placeHolder: 'Select a matching Python step definition' }
      ))?.match;
      if (selected && !document.isClosed && document.version === version) {
        const position = new vscode.Position(selected.line, 0);
        await vscode.window.showTextDocument(vscode.Uri.file(selected.path), {
          selection: new vscode.Range(position, position)
        });
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      await vscode.window.showErrorMessage(`Unable to open the Python step definition. ${message}`);
    }
  }

  /** Resolve one step for interactive navigation or for a silent native definition lookup. */
  async function resolveStepAt(document: vscode.TextDocument, position: vscode.Position, workspacePath: string,
    interactive: boolean, token?: vscode.CancellationToken): Promise<StepDefinition[]> {
    const { version } = document;
    const source = document.getText();
    const { line, character } = position;
    const { configuredInterpreter, importPaths } = stepSettings(document, workspacePath);
    const sourcePath = document.uri.fsPath;
    let locations: ({ feature: string } | { suite: string })[] = [{ feature: sourcePath }];
    let queries: StepQuery[];
    if (document.languageId === 'python') {
      if (!interactive && (!source.includes('execute_steps') || !/\b(?:Given|When|Then|And|But)\s/.test(document.lineAt(line).text))) return [];
      const interpreter = await stepInterpreter(configuredInterpreter, dirname(sourcePath), workspacePath);
      const snippet = await stepIndex.inspectPython(interpreter, {
        workspace: workspacePath,
        path: sourcePath,
        source,
        line,
        column: Array.from(document.lineAt(line).text.slice(0, character)).length
      });
      queries = snippet && !snippet.completion?.formatted ? snippetStepQueries(snippet.text, snippet.line) : [];
      if (!queries.length || !snippet) {
        if (interactive) await vscode.window.showInformationMessage('Place the cursor on a step inside a literal execute_steps call.');
        return [];
      }
      if (token?.isCancellationRequested || document.version !== version) return [];

      let suites = snippet.suite ? [snippet.suite] : await sharedStepSuites(interpreter, workspacePath, sourcePath, importPaths);
      if (!suites.length) {
        if (interactive) await vscode.window.showInformationMessage('No suite import was found for this Python module.');
        return [];
      }
      if (interactive && suites.length > 1) {
        const selected = (await vscode.window.showQuickPick(
          suites.map((path) => ({ label: relative(workspacePath, path) || '.', path })),
          { placeHolder: 'Select a suite for this shared execute_steps call' }
        ))?.path;
        if (!selected) return [];
        suites = [selected];
      }
      locations = suites.map((suite) => ({ suite }));
    } else {
      const feature = analyze(document).parsed.document?.feature;
      queries = feature ? stepQueries(feature, line) : [];
      if (!queries.length && feature) {
        queries = actionStepQuery(feature, source, line);
      }
      if (!queries.length) {
        if (interactive) await vscode.window.showInformationMessage('Place the cursor on a step in a valid feature.');
        return [];
      }
    }
    if (token?.isCancellationRequested || document.isClosed || document.version !== version) return [];
    const outcomes = await Promise.all(locations.map(async (location) => {
      const interpreter = await stepInterpreter(configuredInterpreter, 'suite' in location ? location.suite : dirname(sourcePath), workspacePath);
      return stepIndex.resolve(interpreter, { workspace: workspacePath, ...location, importPaths, queries });
    }));
    if (token?.isCancellationRequested || document.isClosed || document.version !== version) return [];
    const matches = new Map<string, StepDefinition>();
    for (const outcome of outcomes) {
      for (const match of outcome.matches) {
        matches.set(JSON.stringify([match.path, match.line]), match);
      }
    }
    if (interactive && !matches.size) {
      await vscode.window.showInformationMessage(outcomes.some(({ suiteFound }) => suiteFound)
        ? 'No matching Python step definition was found.'
        : 'No steps directory was found above this feature.');
    }
    return [...matches.values()];
  }

  /** Provide native definition navigation without competing with resource links or Python code. */
  async function provideStepDefinition(document: vscode.TextDocument, position: vscode.Position,
    token: vscode.CancellationToken): Promise<vscode.Location[] | undefined> {
    const workspace = assistanceWorkspace(document);
    if (!workspace || token.isCancellationRequested) return;
    const line = document.lineAt(position.line);
    if (position.character < line.firstNonWhitespaceCharacterIndex || position.character >= line.text.length
      || referenceAt(line.text, position.character)) return;
    const matches = await resolveStepAt(document, position, workspace, false, token);
    if (!matches.length) return;
    return matches.map((match) => new vscode.Location(vscode.Uri.file(match.path), new vscode.Position(match.line, 0)));
  }

  const pythonFiles = vscode.workspace.createFileSystemWatcher('**/{steps,*.py}');
  context.subscriptions.push(
    diagnostics,
    stepCoverageDiagnostics,
    stepIndex,
    pythonFiles,
    pythonFiles.onDidCreate(validateOpenFeatures),
    pythonFiles.onDidChange(validateOpenFeatures),
    pythonFiles.onDidDelete(validateOpenFeatures),
    vscode.workspace.onDidGrantWorkspaceTrust(validateOpenFeatures),
    vscode.window.onDidChangeActiveTextEditor(refreshJiraIssueContext),
    vscode.window.onDidChangeTextEditorSelection(({ textEditor }) => {
      if (textEditor === vscode.window.activeTextEditor) {
        refreshJiraIssueContext();
      }
    }),
    vscode.workspace.onDidChangeConfiguration((event) => {
      if (event.affectsConfiguration('tooliumCucumber.jira.issueUrlTemplate')) {
        refreshJiraIssueContext();
      }
      if (event.affectsConfiguration('tooliumCucumber')) {
        validateOpenFeatures();
      }
    }),
    new vscode.Disposable(() => pending.forEach((timer) => clearTimeout(timer))),
    vscode.workspace.onDidOpenTextDocument(validate),
    vscode.workspace.onDidChangeTextDocument(({ document, contentChanges }) => {
      if (contentChanges.length && document === vscode.window.activeTextEditor?.document) {
        refreshJiraIssueContext();
      }
      if (contentChanges.length) {
        validate(document);
      }
    }),
    vscode.workspace.onDidCloseTextDocument((document) => {
      cancelValidation(document);
      validationRuns.delete(document);
      missingSteps.delete(document);
      cache.delete(document);
      diagnostics.delete(document.uri);
      updateStepCoverage(document);
    }),
    vscode.languages.registerDocumentSymbolProvider(language, {
      /** Expose the cached section hierarchy to the Outline view. */
      provideDocumentSymbols: (document) => analyze(document).sections.map((section) => symbol(document, section))
    }),
    vscode.languages.registerFoldingRangeProvider(language, {
      /** Expose foldable Gherkin sections to the editor. */
      provideFoldingRanges: (document) => folds(analyze(document).sections)
    }),
    vscode.languages.registerDocumentFormattingEditProvider(language, {
      /** Apply workspace padding settings and preserve minimal edits for each changed line. */
      provideDocumentFormattingEdits(document, options, token) {
        if (token.isCancellationRequested) {
          return [];
        }
        const config = vscode.workspace.getConfiguration('tooliumCucumber.formatter', document.uri);
        const symbol = config.get<'editor' | 'space' | 'tab'>('paddingSymbol', 'editor');
        const useSpaces = symbol === 'space' || (symbol !== 'tab' && options.insertSpaces);
        const indent = useSpaces ? ' '.repeat(options.tabSize) : '\t';
        const formatting: FeatureFormattingOptions = {
          paddings: config.get('paddings'),
          tablePadding: config.get('tablePadding'),
          consecutiveBlankLinesToOne: config.get('consecutiveBlankLinesToOne', false)
        };
        return formatFeature(document.getText(), indent, formatting).map(({ line, text, deleteLine }) => {
          if (deleteLine) return vscode.TextEdit.delete(new vscode.Range(line, 0, line + 1, 0));
          const original = document.lineAt(line).text;
          let start = 0;
          let end = original.length;
          let newEnd = text.length;
          while (start < end && start < newEnd && original[start] === text[start]) {
            start++;
          }
          while (end > start && newEnd > start && original[end - 1] === text[newEnd - 1]) {
            end--;
            newEnd--;
          }
          return vscode.TextEdit.replace(new vscode.Range(line, start, line, end), text.slice(start, newEnd));
        });
      }
    }),
    vscode.languages.registerHoverProvider(language, {
      /** Show each effective tag and its declaration origin over a section heading. */
      provideHover(document, position) {
        const section = analyze(document).allSections.find((entry) => entry.line === position.line);
        if (!section?.tags.length || position.character < section.column) {
          return;
        }

        const contents = new vscode.MarkdownString('**Effective tags**\n\n');
        for (const tag of section.tags) {
          contents.appendMarkdown('- ');
          const origin = tag.originLine === section.line ? 'Declared here' : `Inherited from ${tag.originLabel}`;
          contents.appendText(`${tag.name} · ${origin}`);
          contents.appendMarkdown('\n');
        }
        return new vscode.Hover(contents, document.lineAt(section.line).range);
      }
    }),
    vscode.languages.registerCompletionItemProvider([{ language, scheme: 'file' }, { language: 'python', scheme: 'file' }], {
      provideCompletionItems: provideStepCompletions
    }, ' '),
    vscode.languages.registerDefinitionProvider([{ language, scheme: 'file' }, { language: 'python', scheme: 'file' }], {
      provideDefinition: provideStepDefinition
    }),
    vscode.languages.registerDocumentLinkProvider([{ language, scheme: 'file' }, { language: 'python', scheme: 'file' }], {
      provideDocumentLinks: editorLinks
    }),
    vscode.languages.registerHoverProvider({ language, scheme: 'file' }, { provideHover: provideStepHover }),
    vscode.languages.registerCodeActionsProvider({ language, scheme: 'file' }, {
      provideCodeActions: provideQuickFixes
    }, { providedCodeActionKinds: [vscode.CodeActionKind.QuickFix] }),
    vscode.commands.registerCommand(createStepCommand, createStepDefinition),
    vscode.commands.registerCommand('toolium-cucumber.cleanJiraStorySummary', cleanJiraStorySummary),
    vscode.commands.registerCommand('toolium-cucumber.findJiraBugReferences', searchJiraBugReferences),
    vscode.commands.registerCommand('toolium-cucumber.openJiraIssue', openJiraIssue),
    vscode.commands.registerCommand('toolium-cucumber.findByTag', findByTag),
    vscode.commands.registerCommand('toolium-cucumber.scenarioName', scenarioName),
    vscode.commands.registerCommand('toolium-cucumber.scenarioTarget', scenarioTarget),
    vscode.commands.registerCommand('toolium-cucumber.featurePath', featurePath),
    vscode.commands.registerCommand('toolium-cucumber.featureDirectory', featureDirectory),
    vscode.commands.registerCommand('toolium-cucumber.scenarioJiraTag', scenarioJiraTag),
    vscode.commands.registerCommand('toolium-cucumber.behaveFormatterPath', behaveFormatterPath),
    vscode.commands.registerCommand('toolium-cucumber.goToStepDefinition', goToStepDefinition),
    vscode.commands.registerCommand(followLinkCommand, followEditorLink)
  );
  registerScenarioTesting(context, testingHeaders, scenarioLocation);
  refreshJiraIssueContext();
  validateOpenFeatures();
}
