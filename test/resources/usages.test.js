const {test} = require('node:test');
const assert = require('node:assert/strict');
const { uri, createVscode, loadWithVscode } = require('./helpers/vscode');
const source = 'login:\n  errors:\n    invalid: value\n';
const doc = {
  uri: uri('/repo/acceptance/resources/language/en.yml'),
  getText: () => source,
  offsetAt: () => source.indexOf('invalid')
};
const token = { isCancellationRequested: false };

/** Capture reference-provider registration and source discovery in an invented workspace. */
function usageFixture(settings = {}) {
  let references, definitions;
  const opened = [];
  const target = uri('/repo/acceptance/common/steps.py');
  const vscode = createVscode({
    languages: {
      registerDefinitionProvider: (_, provider) => { definitions = provider; return {}; },
      registerReferenceProvider: (_, provider) => { references = provider; return {}; }
    },
    workspace: {
      getWorkspaceFolder: () => ({ uri: uri('/repo') }),
      getConfiguration: () => ({ get: (key, fallback) => settings[key] ?? fallback }),
      findFiles: async pattern => {
        assert.equal(pattern.pattern, '**/*.{py,feature}');
        return [target, target, uri('/other/steps.py')];
      },
      openTextDocument: async resource => {
        opened.push(resource.path);
        return {
          getText: () => '[LANG:login.errors.invalid] [LANG:login.errors.invalid_extra]',
          positionAt: offset => offset
        };
      }
    }
  });
  const api = loadWithVscode('usages', vscode);
  api.registerUsageProviders({ subscriptions: [] });
  return { ...api, definitions, references, opened };
}
const { yamlKeyAt, usageOffsets } = usageFixture();
test('YAML key detection follows nested and quoted keys and ignores values, aliases and invalid paths',()=>{
 assert.deepEqual(yamlKeyAt(source,source.indexOf('invalid')),['login','errors','invalid']);
 assert.equal(yamlKeyAt(source,source.indexOf('value')),undefined);
 assert.deepEqual(yamlKeyAt('"hello": value',2),['hello']);
 assert.equal(yamlKeyAt('"a.b": value',2),undefined);
 assert.equal(yamlKeyAt('a: [broken',0),undefined);
 assert.equal(yamlKeyAt('a: &x {b: value}\nc: *x',24),undefined);
});
test('exact uses preserve ranges and support explicit language without partial or dynamic matches',()=>{
 const text='[LANG:a.b] [LANG:a.b_extra] [LANG:a.<x>] [LANG:a::en]';
 assert.deepEqual(usageOffsets(text,['a','b']),[{start:0,end:10}]);
 assert.equal(usageOffsets(text,['a','en']).length,1);
});
test('usage providers deduplicate candidates and exclude files outside configured folders', async () => {
  const { references, opened } = usageFixture();
  assert.equal((await references.provideReferences(doc, {}, {}, token)).length, 1);
  assert.deepEqual(opened, ['/repo/acceptance/common/steps.py']);
});

test('branch searches include exact and descendant closed placeholders with full ranges', () => {
  const matches = ['[LANG:screen.alerts]', '[LANG:screen.alerts.missing]',
    '[LANG:screen.alerts.missing::en]', '[LANG:screen.alerts.other.deep]'];
  const text = matches.join(' ') + ' [LANG:screen.alerts_extra.missing] [LANG:screen.alert]'
    + ' [CONF:screen.alerts.missing] [LANG:Screen.alerts.missing]';
  const offsets = usageOffsets(text, ['screen', 'alerts']);
  assert.deepEqual(offsets.map(({ start, end }) => text.slice(start, end)), matches);
  assert.equal(usageOffsets(text, ['screen']).length, 6);
});

test('branch searches keep references on one line and treat keys literally', () => {
  const text = '[LANG:screen.alerts.missing\n[LANG:screen.alerts.other] '
    + '[LANG:screen.alerts.[CONTEXT:key]] [LANG:screen.alerts.unfinished';
  assert.deepEqual(usageOffsets(text, ['screen', 'alerts'])
    .map(({ start, end }) => text.slice(start, end)),
  ['[LANG:screen.alerts.missing', '[LANG:screen.alerts.other]', '[LANG:screen.alerts.unfinished']);
  const split = '[LANG:screen.alerts.missing\n]';
  assert.deepEqual(usageOffsets(split, ['screen', 'alerts']), [{ start: 0, end: split.indexOf('\n') }]);
  assert.equal(usageOffsets('[LANG:a+b.child] [LANG:aaab.child]', ['a+b']).length, 1);
  assert.deepEqual(usageOffsets('[LANG:a.b]', []), []);
});

test('branch searches include zero, one, or two brackets in the result ranges', () => {
  const text = 'Given "LANG:screen.alerts"\nAnd [LANG:screen.alerts.other] or LANG:screen.alerts.missing::en] or [LANG:screen.alerts.open.';
  assert.deepEqual(usageOffsets(text, ['screen', 'alerts'])
    .map(({ start, end }) => text.slice(start, end)),
  ['LANG:screen.alerts', '[LANG:screen.alerts.other]', 'LANG:screen.alerts.missing::en]', '[LANG:screen.alerts.open']);
});

test('native definition navigation and Find All References return the same usages for a YAML branch', async () => {
  const { definitions, references } = usageFixture();
  const parent = { ...doc, offsetAt: () => source.indexOf('errors') };
  const results = await references.provideReferences(parent, {}, {}, token);
  assert.equal(results.length, 2);
  assert.deepEqual(await definitions.provideDefinition(parent, {}, token), results);
  assert.deepEqual(await definitions.provideDefinition({ ...doc, offsetAt: () => source.indexOf('value') }, {}, token), []);
});

test('cancelled usage requests do not open documents', async () => {
  const { references, opened } = usageFixture();
  assert.deepEqual(await references.provideReferences(doc, {}, {}, { isCancellationRequested: true }), []);
  assert.deepEqual(opened, []);
});

test('YAML files outside resource folders do not trigger usage search', async () => {
  const { references, opened } = usageFixture();
  assert.deepEqual(await references.provideReferences({ ...doc, uri: uri('/repo/unrelated.yml') }, {}, {}, token), []);
  assert.deepEqual(opened, []);
});

test('an empty referencePaths list disables usage search', async () => {
  const { references, opened } = usageFixture({ referencePaths: [] });
  assert.deepEqual(await references.provideReferences(doc, {}, {}, token), []);
  assert.deepEqual(opened, []);
});
