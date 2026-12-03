const { test } = require('node:test');
const assert = require('node:assert/strict');
const { uri, createVscode, loadWithVscode } = require('./helpers/vscode');
const token = { isCancellationRequested: false };

/** Capture resource hover, command, and navigation calls for an invented editor. */
function fixture(text = '[LANG:screen.title]', targets = 1, sourceUri = uri('/repo/example.feature'), resources) {
  let hover, command, selectionChanged, activeEditorChanged;
  const settings = {};
  const definitions = [], opened = [], messages = [], contexts = [];
  let searches = 0;
  const document = { uri: sourceUri, version: 1, lineCount: 1,
    languageId: 'gherkin', lineAt: () => ({ text }) };
  const vscode = createVscode({
    Position: class { constructor(line, character) { Object.assign(this, { line, character }); } },
    MarkdownString: class {
      /** Store the initial Markdown supplied by a provider. */
      constructor(value = '') { this.value = value; }
      /** Store resource content separately from the trusted command link. */
      appendText(value) { this.value += value; }
    },
    Hover: class { constructor(contents, range) { Object.assign(this, { contents, range }); } },
    ProgressLocation: { Notification: 15 },
    commands: {
      registerCommand: (id, handler) => { assert.equal(id, 'toolium-cucumber.openResource'); command = handler; return {}; },
      executeCommand: async (...args) => { contexts.push(args); }
    },
    languages: {
      match: (selector, doc) => Number(selector.some(({ language, scheme }) =>
        language === doc.languageId && scheme === doc.uri.scheme)),
      registerDefinitionProvider: (selector, provider) => { definitions.push({ selector, provider }); return {}; },
      registerHoverProvider: (_, provider) => { hover = provider; return {}; }
    },
    workspace: {
      getWorkspaceFolder: () => ({ uri: uri('/repo') }),
      getConfiguration: section => ({
        get: (key, fallback) => settings[key] ?? (section === 'editor' && key === 'links' ? false : fallback)
      }),
      asRelativePath: target => target.path,
      findFiles: async (pattern) => {
        searches++;
        if (resources) return Object.keys(resources).filter((path) => path.startsWith(pattern.base.path + '/')).map(uri);
        return Array.from({ length: targets }, (_, i) => uri(`/repo/${i}.yml`));
      },
      openTextDocument: async (target) => {
        if (resources && !(target.path in resources)) throw new Error('Missing fixture');
        return { getText: () => resources?.[target.path] ?? 'screen:\n  title: Value',
          positionAt: character => ({ line: 1, character }), getWordRangeAtPosition: () => undefined };
      }
    },
    window: {
      activeTextEditor: { document, selection: { active: { line: 0, character: 3 } } },
      onDidChangeTextEditorSelection: (handler) => { selectionChanged = handler; return {}; },
      onDidChangeActiveTextEditor: (handler) => { activeEditorChanged = handler; return {}; },
      withProgress: async (_, work) => work({}, { isCancellationRequested: false }),
      showQuickPick: async items => items[1],
      showTextDocument: async (target, options) => opened.push({ target, options }),
      showInformationMessage: message => messages.push(message),
      showErrorMessage: message => { throw Error(message); }
    }
  });
  loadWithVscode('navigation', vscode).registerResourceNavigation({ subscriptions: [] });
  return { hover, command, definitions, contexts, selectionChanged, activeEditorChanged,
    window: vscode.window, settings, opened, messages, document, searches: () => searches };
}

test('resource hover leaves navigation to the document link when editor links are enabled', async () => {
  const f = fixture();
  f.settings.links = true;
  const { contents } = await f.hover.provideHover(f.document, { line: 0, character: 3 }, token);
  assert.match(contents.value, /Value/);
  assert.doesNotMatch(contents.value, /Open resource|command:/i);
  const file = fixture('[FILE:sky.txt]');
  file.settings.links = true;
  assert.equal(await file.hover.provideHover(file.document, { line: 0, character: 3 }, token), undefined);
});

test('dynamic and file hovers skip resource discovery and trust only the direct command', async () => {
  for (const text of ['[LANG:screen.<name>]', '[FILE:a.txt]', '[FILE_UTF8:a.txt]', '[BASE64:a.txt]']) {
    const f = fixture(text);
    const result = await f.hover.provideHover(f.document, { line: 0, character: 3 }, token);
    assert.match(result.contents.value, /command:toolium-cucumber.openResource/);
    assert.deepEqual(result.contents.isTrusted, { enabledCommands: ['toolium-cucumber.openResource'] });
    assert.equal(f.searches(), 0);
  }
  const f = fixture('[LANG:screen.title');
  assert.equal(await f.hover.provideHover(f.document, { line: 0, character: 3 }, token), undefined);
});

test('previews explicit language ahead of CFG overrides and shows literal values for all supported resources', async () => {
  const resources = {
    '/repo/acceptance/resources/language/sky.yaml': 'screen:\n  title:\n    en: English sky\n    es: Cielo\n    pt: Céu',
    '/repo/acceptance/settings/toolium.cfg': '[TestExecution]\nlanguage = es\n[Observatory]\nmode = base',
    '/repo/acceptance/settings/local-toolium.cfg': '[TestExecution]\nlanguage = pt\n[Observatory]\nmode = local',
    '/repo/acceptance/settings/global-properties.json': '{"screen":{"title":"Base title"}}',
    '/repo/acceptance/settings/sandbox-properties.json': '{"screen":{"title":"Sandbox title"}}',
    '/repo/acceptance/resources/poeditor/sky.json': '[{"reference":"sky:title","definition":"Night sky"}]'
  };
  for (const [placeholder, expected, excluded] of [
    ['[LANG:screen.title::en]', /en: English sky/, /Cielo|Céu/],
    ['[LANG:screen.title]', /pt: Céu/, /Cielo|English sky/],
    ['[CONF:screen.title]', /Base title[\s\S]*Sandbox title/, /Night sky/],
    ['[TOOLIUM:Observatory_mode]', /local-toolium.cfg · local/, /· base/],
    ['[POE:sky:title]', /sky.json · Night sky/, /Sandbox title/]
  ]) {
    const f = fixture(placeholder, 1, undefined, resources);
    const { contents: [preview, link] } = await f.hover.provideHover(f.document, { line: 0, character: 3 }, token);
    assert.match(preview.value, expected);
    assert.doesNotMatch(preview.value, excluded);
    assert.equal(preview.isTrusted, undefined);
    assert.deepEqual(link.isTrusted, { enabledCommands: ['toolium-cucumber.openResource'] });
  }
});

test('previews LANG aliases and falls back from a missing configured language', async () => {
  const translation = 'a'.repeat(160);
  const resources = {
    '/repo/acceptance/resources/language/sky.yaml': [
      'screen:',
      '  value-desc:',
      `    es-cr: &description ${translation}`,
      '    pt-br: *description',
      '    en: Clear sky',
      '  single:',
      '    es-cr: Cielo'
    ].join('\n'),
    '/repo/acceptance/settings/toolium.cfg': '[TestExecution]\nlanguage = es-es'
  };
  async function hoverText(placeholder, maxLength) {
    const f = fixture(placeholder, 1, undefined, resources);
    if (maxLength !== undefined) f.settings.languagePreviewMaxLength = maxLength;
    const { contents } = await f.hover.provideHover(f.document, { line: 0, character: 3 }, token);
    return Array.isArray(contents) ? contents[0].value : '';
  }
  const fallback = await hoverText('[LANG:screen.value-desc]');
  assert.ok(fallback.includes(`es-cr, pt-br: ${'a'.repeat(149)}…`));
  assert.match(fallback, /en: Clear sky/);
  assert.match(await hoverText('[LANG:screen.single]'), /es-cr: Cielo/);
  assert.equal(await hoverText('[LANG:screen.value-desc::es-es]'), '');
  const explicit = await hoverText('[LANG:screen.value-desc::pt-br]', 12);
  assert.match(explicit, /pt-br: a{11}…/);
  assert.doesNotMatch(explicit, /es-cr|en: Clear sky/);
});

test('resource definition navigation is registered only for reverse lookup in resource files', () => {
  const { definitions } = fixture();
  assert.equal(definitions.length, 1);
  assert.deepEqual(definitions[0].selector, [
    { language: 'yaml' }, { pattern: '**/*.{yaml,yml,json}' },
    { pattern: '**/toolium.cfg' }, { pattern: '**/local-toolium.cfg' }
  ]);
});

test('the editor menu is available only at a Toolium resource reference', () => {
  const { contexts, window, selectionChanged, activeEditorChanged, searches } = fixture('[LANG:screen.title] plain');
  assert.deepEqual(contexts.at(-1), ['setContext', 'tooliumCucumber.hasResourceAtCursor', true]);
  const editor = window.activeTextEditor;
  editor.selection.active.character = 21;
  selectionChanged({ textEditor: editor });
  assert.equal(contexts.at(-1)[2], false);
  editor.selection.active.character = 3;
  selectionChanged({ textEditor: editor });
  assert.equal(contexts.at(-1)[2], true);
  window.activeTextEditor = undefined;
  activeEditorChanged(undefined);
  assert.equal(contexts.at(-1)[2], false);
  assert.equal(searches(), 0);
  const menu = require('../../package.json').contributes.menus['editor/context'];
  assert.equal(menu.find(({ command }) => command === 'toolium-cucumber.openResource').when,
    'tooliumCucumber.hasResourceAtCursor');
});

test('the editor menu can pass the active document URI to the resource command', async () => {
  const f = fixture();
  await f.command(uri('/repo/other.feature'));
  assert.equal(f.searches(), 0);
  await f.command(f.document.uri);
  assert.equal(f.opened[0].target.path, '/repo/0.yml');
});

test('direct command opens a single result and selects among multiple results', async () => {
  const single = fixture('LANG:screen.title');
  await single.command();
  assert.equal(single.opened[0].target.path, '/repo/0.yml');
  const multiple = fixture(undefined, 2);
  await multiple.command();
  assert.equal(multiple.opened[0].target.path, '/repo/1.yml');
});

test('hover command validates source version and placeholder before resolving', async () => {
  const f = fixture();
  const result = await f.hover.provideHover(f.document, { line: 0, character: 3 }, token);
  const link = Array.isArray(result.contents) ? result.contents.at(-1) : result.contents;
  const searches = f.searches();
  const encoded = link.value.match(/\?([^)]*)\)/)[1];
  const [request] = JSON.parse(decodeURIComponent(encoded));
  f.document.version++;
  await f.command(request);
  assert.equal(f.searches(), searches);
  f.document.version--;
  await f.command({ ...request, text: '[LANG:other]' });
  assert.equal(f.searches(), searches);
  await f.command(request);
  assert.equal(f.opened.length, 1);
});

test('hover command preserves the source URI and placeholder through both query decodes', async () => {
  const placeholder = '[LANG:screen.title%20]';
  for (const [path, serialized] of [
    ['/c:/My Project/example#100%.feature', 'file:///c%3A/My%20Project/example%23100%25.feature'],
    ['/repo/My Project/example#100%.feature', 'file:///repo/My%20Project/example%23100%25.feature']
  ]) {
    const f = fixture(placeholder, 1, { ...uri(path), toString: () => serialized });
    const result = await f.hover.provideHover(f.document, { line: 0, character: 3 }, token);
    const encoded = result.contents.value.match(/\?([^)]*)\)/)[1];
    const [request] = JSON.parse(decodeURIComponent(decodeURIComponent(encoded)));
    assert.equal(request.uri, serialized);
    assert.equal(request.text, placeholder);
    await f.command(request);
    assert.equal(f.opened[0].target.path, '/repo/0.yml');
  }
});

test('direct command explains missing references and missing targets', async () => {
  const noReference = fixture('plain text');
  await noReference.command();
  assert.equal(noReference.searches(), 0);
  assert.equal(noReference.messages.length, 1);
  const noTarget = fixture(undefined, 0);
  await noTarget.command();
  assert.equal(noTarget.opened.length, 0);
  assert.equal(noTarget.messages.length, 1);
});
