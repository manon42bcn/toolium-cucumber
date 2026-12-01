const assert = require('node:assert/strict');
const { setTimeout: delay } = require('node:timers/promises');
const vscode = require('vscode');

/** Write an invented source file into the temporary test workspace. */
async function write(workspace, file, text) {
  const uri = vscode.Uri.joinPath(workspace, file);
  await vscode.workspace.fs.createDirectory(vscode.Uri.joinPath(uri, '..'));
  await vscode.workspace.fs.writeFile(uri, Buffer.from(text));
  return uri;
}

/** Return the extension's function suggestions at the requested source position. */
async function suggestions(document, line, column = document.lineAt(line).range.end.character) {
  const position = new vscode.Position(line, column);
  const list = await vscode.commands.executeCommand('vscode.executeCompletionItemProvider', document.uri, position);
  return list.items.filter((item) => item.kind === vscode.CompletionItemKind.Function);
}

/** Verify Python completion detection, suite scope, and snippet insertion through VS Code. */
async function testPythonCompletion(workspace) {
  const extension = vscode.extensions.all.find(({ packageJSON }) => packageJSON.name === 'toolium-cucumber');
  await extension.activate();

  const caller = await write(workspace, 'shared/observer.py', [
    'def observe(context, title):',
    '    """Run invented observation steps."""',
    '    context.execute_steps("""',
    '        When I open the common chart',
    '        And I op',
    '    """)',
    '    example = """',
    '        When I op',
    '    """',
    '    context.execute_steps(f"""',
    '        When I open {title}',
    '    """)',
    '    context.execute_steps("""When I op""")',
    '    context.execute_steps(r"""',
    '        When I op',
    '    """)'
  ].join('\n'));
  await write(workspace, 'one/features/steps/charts.py', [
    'from behave import when, then',
    'from shared.observer import observe',
    '@when(r\'I open "{title}" at C:\\charts\')',
    'def open_chart(context, title):',
    '    """Open an invented chart."""',
    '@when("I open the common chart")',
    'def common_chart(context): pass',
    '@then("I open an outcome chart")',
    'def outcome_chart(context): pass'
  ].join('\n'));
  await write(workspace, 'two/features/steps/charts.py', [
    'from behave import when',
    'from shared.observer import observe',
    '@when("I open the common chart")',
    'def common_chart(context): pass',
    '@when("I open the second chart")',
    'def second_chart(context): pass'
  ].join('\n'));
  await write(workspace, 'other/features/steps/charts.py', [
    'from behave import when',
    '@when("I open an unrelated chart")',
    'def unrelated_chart(context): pass'
  ].join('\n'));

  const document = await vscode.workspace.openTextDocument(caller);
  const editor = await vscode.window.showTextDocument(document);
  const definitions = await vscode.commands.executeCommand('vscode.executeDefinitionProvider', caller, new vscode.Position(3, 18));
  assert.equal(definitions.length, 2);
  assert.ok(definitions.every((definition) => definition.uri.path.endsWith('/features/steps/charts.py')));
  const items = await suggestions(document, 4);
  assert.deepEqual(items.map(({ label }) => label).sort(), [
    String.raw`I open "{title}" at C:\charts`, 'I open the common chart', 'I open the second chart'
  ].sort());

  const item = items.find(({ insertText }) => insertText instanceof vscode.SnippetString && insertText.value.includes('${1:title}'));
  assert.ok(item, 'The title parameter should be an editable snippet field');
  assert.ok(await editor.insertSnippet(item.insertText, item.range.replacing));
  assert.equal(document.lineAt(4).text, String.raw`        And I open \"title\" at C:\\charts`);

  assert.deepEqual(await suggestions(document, 7), []);
  assert.deepEqual(await suggestions(document, 10), []);
  assert.deepEqual(await suggestions(document, 12, document.lineAt(12).text.indexOf('I op') + 4), []);
  const raw = await suggestions(document, 14);
  assert.deepEqual(raw.map(({ label }) => label).sort(), ['I open the common chart', 'I open the second chart']);
}

/** Wait for asynchronous feature validation to publish the expected diagnostics. */
async function waitForDiagnostics(uri, predicate) {
  for (let attempt = 0; attempt < 100; attempt++) {
    const diagnostics = vscode.languages.getDiagnostics(uri);
    if (predicate(diagnostics)) {
      return diagnostics;
    }
    await delay(50);
  }
  assert.fail('Expected feature diagnostics were not published: ' + JSON.stringify(vscode.languages.getDiagnostics(uri)));
}

/** Verify Examples diagnostics and create a step through the editor's Quick Fix API. */
async function testFeatureDiagnostics(workspace) {
  await write(workspace, 'diagnostics/features/steps/figures.py', [
    'from behave import step',
    '@step("I record a circle")',
    'def record_circle(context): pass'
  ].join('\n'));
  const feature = await write(workspace, 'diagnostics/features/figures.feature', [
    'Feature: Draw figures',
    '  Figures are available in different shapes.',
    '  # Given an invalid feature comment',
    '  Scenario Outline: Record a figure',
    '    The shape is selected from the examples.',
    '    # Given an invalid scenario comment',
    '    Given I record a <figure>',
    '    And I use <ink>',
    '    Examples:',
    '      | figure |',
    '      | circle |',
    '      | square |'
  ].join('\n'));
  const document = await vscode.workspace.openTextDocument(feature);
  await vscode.window.showTextDocument(document);
  const before = await waitForDiagnostics(feature, (entries) =>
    entries.some(({ code }) => code === 'undefined-step') && entries.some(({ code }) => code === 'missing-examples-columns'));
  const warning = before.find(({ code }) => code === 'undefined-step');
  assert.equal(before.length, 2);
  assert.match(warning.message, /square/);
  assert.equal(document.getText(warning.range), 'Given I record a <figure>');
  assert.match(before.find(({ code }) => code === 'missing-examples-columns').message, /<ink>/);

  const actions = await vscode.commands.executeCommand('vscode.executeCodeActionProvider', feature, warning.range, 'quickfix');
  const action = actions.find(({ title }) => title === 'Create Python step definition');
  assert.ok(action);
  await vscode.commands.executeCommand(action.command.command, ...action.command.arguments);
  const generated = vscode.window.activeTextEditor.document;
  assert.match(generated.fileName, /step_i_record_a_square\.py$/);
  assert.match(generated.getText(), /@step\("I record a square"\)/);
  await waitForDiagnostics(feature, (entries) =>
    entries.length === 1 && entries[0].code === 'missing-examples-columns');

  const custom = await write(workspace, 'diagnostics/features/steps/custom.py', [
    'from behave import step',
    '@step("I choose {value:CustomType}")',
    'def choose(context, value): pass'
  ].join('\n'));
  const partial = await waitForDiagnostics(custom, (entries) =>
    entries.some(({ code }) => code === 'incomplete-step-index'));
  assert.deepEqual(vscode.languages.getDiagnostics(feature).map(({ code }) => code), ['missing-examples-columns']);
  const coverage = partial.find(({ code }) => code === 'incomplete-step-index');
  assert.match(coverage.message, /Unsupported parse pattern/);
  assert.equal(coverage.range.start.line, 1);
  await write(workspace, 'diagnostics/features/steps/custom.py', '# Use the default matcher.\n');
  await waitForDiagnostics(custom, (entries) => !entries.some(({ code }) => code === 'incomplete-step-index'));
}

/** Keep parser and step diagnostics away from comments and descriptive text. */
async function testFeatureComments(workspace) {
  const uri = await write(workspace, 'diagnostics/comments.feature', [
    'Feature: Describe figures',
    '  Drawings are kept in a notebook.',
    '  @unfinished',
    '  # The scenario for this tag has not been written.'
  ].join('\n'));
  const document = await vscode.workspace.openTextDocument(uri);
  await vscode.window.showTextDocument(document);
  let entries = await waitForDiagnostics(uri, (items) => items.some(({ message }) => message.includes('unexpected end of file')));
  assert.deepEqual(entries.map(({ range }) => range.start.line), [2]);

  const docString = await write(workspace, 'diagnostics/doc-string.feature', [
    'Feature: Describe figures',
    '  Scenario: Write a note',
    '    Given a note',
    '      """',
    '      Narrative text inside the note.',
    '      # The note includes a line starting with a hash.'
  ].join('\n') + '\n');
  await vscode.workspace.openTextDocument(docString);
  entries = await waitForDiagnostics(docString, (items) => items.some(({ message }) => message.includes('unexpected end of file')));
  assert.deepEqual(entries.map(({ range }) => range.start.line), [3]);
}

/** Verify resource preview, completion, navigation, and references with unsaved edits. */
async function testResourceNavigation(workspace) {
  const resource = await write(workspace, 'acceptance/resources/language/observatory.yaml', [
    'observatory:',
    '  heading:',
    '    en: Welcome to the observatory'
  ].join('\n'));
  const source = await write(workspace, 'acceptance/features/observatory.feature', [
    '@jira.ORBIT-12',
    'Feature: Observe the sky',
    '  Scenario: Read the display',
    '    Given the display says "[LANG:observatory.status::en]"'
  ].join('\n'));
  const steps = await write(workspace, 'acceptance/features/steps/observatory.py', [
    'from behave import given',
    '@given(\'the display says "{message}"\')',
    'def read_display(context, message):',
    '    """Read the test display."""'
  ].join('\n'));
  const editing = await write(workspace, 'acceptance/common/display.py', 'message = "[LANG:observatory.st"\n');

  const resourceDocument = await vscode.workspace.openTextDocument(resource);
  const resourceEditor = await vscode.window.showTextDocument(resourceDocument);
  assert.ok(await resourceEditor.edit((edit) => edit.replace(new vscode.Range(1, 2, 1, 9), 'status')));
  assert.ok(resourceDocument.isDirty);

  const caller = await vscode.workspace.openTextDocument(editing);
  await vscode.window.showTextDocument(caller);
  const completionPosition = new vscode.Position(0, caller.lineAt(0).text.indexOf('.st') + 3);
  const completion = await vscode.commands.executeCommand('vscode.executeCompletionItemProvider', editing, completionPosition);
  assert.ok(completion.items.some(({ label, kind }) => label === 'status' && kind === vscode.CompletionItemKind.Property));

  const sourceDocument = await vscode.workspace.openTextDocument(source);
  const position = new vscode.Position(3, sourceDocument.lineAt(3).text.indexOf('LANG'));
  await vscode.window.showTextDocument(sourceDocument, { selection: new vscode.Range(position, position) });
  const hover = await vscode.commands.executeCommand('vscode.executeHoverProvider', source, position);
  assert.ok(hover.flatMap(({ contents }) => contents).some(({ value }) => value.includes('command:toolium-cucumber.openResource')));
  const hoverText = hover.flatMap(({ contents }) => contents).map(({ value }) => value).join('\n');
  assert.match(hoverText, /Welcome.*observatory/);
  const onResource = await vscode.commands.executeCommand('vscode.executeDefinitionProvider', source, position);
  assert.equal(onResource.length, 0);
  const onStep = await vscode.commands.executeCommand('vscode.executeDefinitionProvider', source, new vscode.Position(3, 12));
  assert.equal(onStep[0].uri.toString(), steps.toString());

  const jiraConfig = vscode.workspace.getConfiguration('tooliumCucumber.jira', source);
  const navigation = vscode.workspace.getConfiguration('tooliumCucumber.navigation', source);
  await jiraConfig.update('issueUrlTemplate', 'https://jira.example.test/browse/(id)', vscode.ConfigurationTarget.Workspace);
  const defaultLinks = await vscode.commands.executeCommand('vscode.executeLinkProvider', source);
  assert.deepEqual(defaultLinks.map(({ range }) => sourceDocument.getText(range)).sort(),
    ['ORBIT-12', '[LANG:observatory.status::en]'].sort());
  await navigation.update('runScenarioOnClick', true, vscode.ConfigurationTarget.Workspace);
  const links = await vscode.commands.executeCommand('vscode.executeLinkProvider', source);
  assert.deepEqual(links.map(({ range }) => sourceDocument.getText(range)).sort(),
    ['ORBIT-12', 'Read the display', '[LANG:observatory.status::en]'].sort());
  const resourceLink = links.find(({ range }) => range.contains(position));
  const [request] = JSON.parse(resourceLink.target.query);
  await vscode.commands.executeCommand(resourceLink.target.path, request);
  await navigation.update('runScenarioOnClick', undefined, vscode.ConfigurationTarget.Workspace);
  await jiraConfig.update('issueUrlTemplate', undefined, vscode.ConfigurationTarget.Workspace);
  assert.equal(vscode.window.activeTextEditor.document.uri.toString(), resource.toString());
  assert.equal(vscode.window.activeTextEditor.selection.start.line, 2);

  const usages = await vscode.commands.executeCommand('vscode.executeReferenceProvider', resource, new vscode.Position(1, 3));
  assert.deepEqual(usages.map(({ uri }) => uri.toString()), [source.toString()]);
  assert.equal(sourceDocument.getText(usages[0].range), '[LANG:observatory.status::en]');
}

/** Verify the Jira summary quick fix updates only the feature-level tag. */
async function testJiraSummary(workspace) {
  const uri = await write(workspace, 'jira/figures.feature', [
    '@US.ORBIT-4:ORBIT-8:orbit-4 @smoke',
    'Feature: Draw figures',
    '  @jira.ac.ORBIT-4#AC1 @jira.ac.ORBIT-4#AC2 @jira.ac.ORBIT-7#AC1,AC2',
    '  Scenario: Record a figure',
    '    Given a circle'
  ].join('\n'));
  const document = await vscode.workspace.openTextDocument(uri);
  await vscode.window.showTextDocument(document);
  const entries = await waitForDiagnostics(uri, (items) => items.some(({ code }) => code === 'missing-jira-stories'));
  const diagnostic = entries.find(({ code }) => code === 'missing-jira-stories');
  assert.equal(document.getText(diagnostic.range), '@US.ORBIT-4:ORBIT-8:orbit-4');
  assert.match(diagnostic.message, /duplicate Jira IDs: ORBIT-4/);
  const actions = await vscode.commands.executeCommand('vscode.executeCodeActionProvider', uri, diagnostic.range, 'quickfix');
  const action = actions.find(({ title }) => title === 'Update feature @US tag');
  assert.ok(action?.edit);
  assert.ok(await vscode.workspace.applyEdit(action.edit));
  assert.equal(document.lineAt(0).text, '@US.ORBIT-4:ORBIT-8:ORBIT-7 @smoke');
  await waitForDiagnostics(uri, (items) => !items.some(({ code }) => code === 'missing-jira-stories'));
  await vscode.commands.executeCommand('toolium-cucumber.cleanJiraStorySummary');
  assert.equal(document.lineAt(0).text, '@US.ORBIT-4:ORBIT-7 @smoke');
}

/** Verify that the Jira search opens the exact Examples cell from unsaved text. */
async function testJiraBugSearch(workspace) {
  const config = vscode.workspace.getConfiguration('tooliumCucumber.jira', workspace);
  await config.update('bugPrefixes', ['TOOLIUM'], vscode.ConfigurationTarget.Workspace);
  const uri = await write(workspace, 'jira/bugs.feature', [
    'Feature: Track an observation',
    '  @jira.link.detects.TOOLIUM-42:<bug_id>',
    '  Scenario Outline: Observe a sample',
    '    Given a sample',
    '    Examples:',
    '      | bug_id      |',
    '      | TOOLIUM-999 |'
  ].join('\n'));
  const document = await vscode.workspace.openTextDocument(uri);
  const editor = await vscode.window.showTextDocument(document);
  await vscode.commands.executeCommand('toolium-cucumber.findJiraBugReferences', 'TOOLIUM-42');
  assert.equal(document.getText(editor.selection), 'TOOLIUM-42');
  await config.update('bugPrefixes', ['ORBIT'], vscode.ConfigurationTarget.Workspace);
  await config.update('issuePrefixes', ['TOOLIUM'], vscode.ConfigurationTarget.Workspace);
  assert.ok(await editor.edit((edit) => edit.replace(new vscode.Range(6, 8, 6, 19), 'TOOLIUM-123')));
  assert.ok(document.isDirty);
  await vscode.commands.executeCommand('toolium-cucumber.findJiraBugReferences', 'toolium-123');
  assert.equal(vscode.window.activeTextEditor.document.uri.toString(), uri.toString());
  assert.equal(vscode.window.activeTextEditor.selection.start.line, 6);
  assert.equal(document.getText(vscode.window.activeTextEditor.selection), 'TOOLIUM-123');
}

/** Verify that VS Code offers the Gherkin formatter both explicitly and on save. */
async function testFeatureFormatting(workspace) {
  const uri = await write(workspace, 'formatting/notes.feature', [
    'Feature: Keep a notebook',
    ' Scenario: Record a figure',
    '   Given a drawing',
    ' |name|',
    ' |moon|'
  ].join('\n'));
  const document = await vscode.workspace.openTextDocument(uri);
  const editor = await vscode.window.showTextDocument(document);
  editor.options = { tabSize: 2, insertSpaces: true };
  await vscode.commands.executeCommand('editor.action.formatDocument');
  assert.equal(document.lineAt(1).text, '  Scenario: Record a figure');
  assert.equal(document.lineAt(3).text, '      | name |');

  const config = vscode.workspace.getConfiguration('editor', { uri, languageId: 'gherkin' });
  await config.update('formatOnSave', true, vscode.ConfigurationTarget.Workspace, true);
  const formatting = vscode.workspace.getConfiguration('tooliumCucumber.formatter', uri);
  await formatting.update('paddingSymbol', 'space', vscode.ConfigurationTarget.Workspace);
  await formatting.update('paddings', [{ keyword: 'Given', padding: 5 }], vscode.ConfigurationTarget.Workspace);
  await formatting.update('tablePadding', 10, vscode.ConfigurationTarget.Workspace);
  assert.ok(await editor.edit((edit) => edit.delete(new vscode.Range(1, 0, 1, 1))));
  assert.ok(await document.save());
  const saved = Buffer.from(await vscode.workspace.fs.readFile(uri)).toString('utf8');
  assert.match(saved, /^  Scenario: Record a figure$/m);
  assert.match(saved, /^     Given a drawing$/m);
  assert.match(saved, /^          \| name \|$/m);
  await formatting.update('paddingSymbol', undefined, vscode.ConfigurationTarget.Workspace);
  await formatting.update('paddings', undefined, vscode.ConfigurationTarget.Workspace);
  await formatting.update('tablePadding', undefined, vscode.ConfigurationTarget.Workspace);
}

/** Exercise the contributed snippet and native Enter rules in a Gherkin editor. */
async function testFeatureWriting(workspace) {
  const uri = await write(workspace, 'writing/notes.feature', [
    'Feature: View the sky',
    '  Actions Before the Feature:',
    '    Setup a notebook',
    '  Scenario: Observe a figure',
    '    Given a description',
    '      """',
    '      Scenario: Literal documentation',
    '      """',
    '  '
  ].join('\n'));
  const document = await vscode.workspace.openTextDocument(uri);
  const editor = await vscode.window.showTextDocument(document);
  editor.options = { tabSize: 2, insertSpaces: true };
  editor.selection = new vscode.Selection(8, 2, 8, 2);
  await vscode.commands.executeCommand('editor.action.insertSnippet', { langId: 'gherkin', name: 'Scenario Outline' });
  assert.equal(document.lineAt(8).text, '  Scenario Outline: Outline name');
  assert.equal(document.lineAt(13).text, '    Examples:');
  await vscode.commands.executeCommand('jumpToNextSnippetPlaceholder');
  await vscode.commands.executeCommand('jumpToNextSnippetPlaceholder');
  await vscode.commands.executeCommand('type', { text: 'constellation' });
  assert.match(document.lineAt(9).text, /<constellation>/);
  assert.equal(document.lineAt(14).text, '      | constellation |');
  await vscode.commands.executeCommand('leaveSnippet');

  const docString = document.lineAt(6).range.end;
  editor.selection = new vscode.Selection(docString, docString);
  await vscode.commands.executeCommand('type', { text: '\n' });
  assert.equal(editor.selection.active.character, 6);

  for (const [line, width] of [[3, 4], [1, 4], [0, 2]]) {
    const end = document.lineAt(line).range.end;
    editor.selection = new vscode.Selection(end, end);
    await vscode.commands.executeCommand('type', { text: '\n' });
    assert.equal(editor.selection.active.character, width);
  }

  const localized = await write(workspace, 'writing/localized.feature', '# language: es\nCaracterística: Observation\n  Escenario: Record a figure');
  const localizedDocument = await vscode.workspace.openTextDocument(localized);
  const localizedEditor = await vscode.window.showTextDocument(localizedDocument);
  localizedEditor.options = { tabSize: 4, insertSpaces: false };
  const end = localizedDocument.lineAt(2).range.end;
  localizedEditor.selection = new vscode.Selection(end, end);
  await vscode.commands.executeCommand('type', { text: '\n' });
  assert.equal(localizedDocument.lineAt(3).text, '\t');
}

/** Check the scenario and feature launch variables against a synthetic feature. */
async function testScenarioLaunchSelection(workspace) {
  const uri = await write(workspace, 'launch/sky observatory.feature', [
    'Feature: Observatory',
    '  Background:',
    '    Given an open dome',
    '  Rule: Calibrate the telescope',
    '    Scenario: Record an image (manual)',
    '      Given an exposed plate',
    '    Scenario Outline: Adjust the lens',
    '      Given a lens at <angle>',
    '      Examples:',
    '        | angle |',
    '        | 15    |',
    '    Scenario: Record an image (manual)',
    '      Given a fresh plate'
  ].join('\n'));
  const editor = await vscode.window.showTextDocument(await vscode.workspace.openTextDocument(uri));
  const command = 'toolium-cucumber.scenarioName';
  const targetCommand = 'toolium-cucumber.scenarioTarget';
  for (const [line, title, header] of [
    [4, 'Record an image (manual)', 5], [5, 'Record an image (manual)', 5],
    [6, 'Adjust the lens', 7], [7, 'Adjust the lens', 7], [10, 'Adjust the lens', 7],
    [12, 'Record an image (manual)', 12]
  ]) {
    editor.selection = new vscode.Selection(line, 0, line, 0);
    assert.equal(await vscode.commands.executeCommand(command), title);
    assert.equal(await vscode.commands.executeCommand(targetCommand), `${uri.fsPath}:${header}`);
  }
  for (const line of [0, 2, 3]) {
    editor.selection = new vscode.Selection(line, 0, line, 0);
    await assert.rejects(async () => vscode.commands.executeCommand(command), /Place the cursor/);
    await assert.rejects(async () => vscode.commands.executeCommand(targetCommand), /Place the cursor/);
    assert.equal(await vscode.commands.executeCommand('toolium-cucumber.featurePath'), editor.document.uri.fsPath);
  }
  const lenses = await vscode.commands.executeCommand('vscode.executeCodeLensProvider', uri, 10);
  assert.ok(!lenses.some(({ command }) => command?.command === 'toolium-cucumber.launchScenario'));
  const python = await write(workspace, 'launch/observatory.py', 'name = "Observatory"\n');
  await vscode.window.showTextDocument(await vscode.workspace.openTextDocument(python));
  await assert.rejects(async () => vscode.commands.executeCommand('toolium-cucumber.featurePath'), /Open a feature file/);
  const jira = await write(workspace, 'launch/jira.feature', [
    'Feature: Select a chart',
    '  @jira.ORBIT-12 @smoke',
    '  Scenario: Open a chart',
    '    Given a telescope'
  ].join('\n'));
  const jiraEditor = await vscode.window.showTextDocument(await vscode.workspace.openTextDocument(jira));
  const jiraCommand = 'toolium-cucumber.scenarioJiraTag';
  jiraEditor.selection = new vscode.Selection(1, 10, 1, 10);
  assert.equal(await vscode.commands.executeCommand(jiraCommand), '@jira.ORBIT-12');
  jiraEditor.selection = new vscode.Selection(1, 8, 1, 16);
  assert.equal(await vscode.commands.executeCommand(jiraCommand), '@jira.ORBIT-12');
  jiraEditor.selection = new vscode.Selection(1, 17, 1, 23);
  await assert.rejects(async () => vscode.commands.executeCommand(jiraCommand), /Select a complete Jira issue ID/);
  await vscode.window.showTextDocument(editor.document);
}

/** Verify that a saved Behave report opens beside the current feature. */
async function testScenarioResultsView(workspace) {
  const editorColumn = vscode.window.activeTextEditor.viewColumn;
  const report = await write(workspace, 'launch/results.jsonl',
    '{"event":"runStarted","version":1}\n{"event":"runFinished"}\n');
  await vscode.commands.executeCommand('toolium-cucumber.showScenarioResults', report);
  // The tab group update arrives asynchronously from the workbench.
  for (let attempt = 0; attempt < 40; attempt++) {
    const resultsGroup = vscode.window.tabGroups.all.find((group) =>
      group.tabs.some((tab) => tab.label === 'Scenario Results' && tab.input instanceof vscode.TabInputWebview));
    if (resultsGroup) {
      assert.notEqual(resultsGroup.viewColumn, editorColumn);
      return;
    }
    await delay(50);
  }
  assert.fail('The Scenario Results tab did not open.');
}

/** Report the test outcome to the launcher, including when VS Code starts asynchronously. */
exports.run = async function () {
  const workspace = vscode.workspace.workspaceFolders[0].uri;
  try {
    const formatterPath = await vscode.commands.executeCommand('toolium-cucumber.behaveFormatterPath');
    const formatter = vscode.Uri.joinPath(vscode.Uri.file(formatterPath), 'toolium_cucumber_results.py');
    assert.equal((await vscode.workspace.fs.stat(formatter)).type, vscode.FileType.File);
    await testScenarioLaunchSelection(workspace);
    await testScenarioResultsView(workspace);
    await testPythonCompletion(workspace);
    await testFeatureDiagnostics(workspace);
    await testFeatureComments(workspace);
    await testResourceNavigation(workspace);
    await testJiraSummary(workspace);
    await testJiraBugSearch(workspace);
    await testFeatureFormatting(workspace);
    await testFeatureWriting(workspace);
    await write(workspace, '.passed', 'passed\n');
  } catch (error) {
    await write(workspace, '.failed', error.stack ?? String(error));
    throw error;
  }
};
