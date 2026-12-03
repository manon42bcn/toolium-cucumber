const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const { mkdirSync, mkdtempSync, rmSync, writeFileSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { dirname, join, resolve } = require('node:path');
const { test } = require('node:test');
const { actionStepQuery, featureSteps, parseFeature, snippetStepQueries, stepCompletionContext, stepQueries } = require('../out/feature');
const { StepIndex, stepScaffold } = require('../out/step-index');

const extension = resolve(__dirname, '..');
const python = process.platform === 'win32' ? 'python' : 'python3';

/** Write an invented suite file and return its absolute path. */
function write(workspace, relativePath, source) {
  const path = join(workspace, relativePath);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, source);
  return path;
}

test('resolves conjunctive steps, wildcard steps, and distinct Examples rows', () => {
  const { document, issues } = parseFeature([
    'Feature: View the sky',
    '  Background:',
    '    Given an empty chart',
    '    When the lens is focused',
    '  Rule: Use the active lens',
    '    Scenario Outline: Mark a star',
    '      And I mark <star>',
    '      Then the chart is saved',
    '      * the chart contains one mark',
    '      Examples:',
    '        | star  |',
    '        | Vega  |',
    '        | $Moon |',
    '        | Vega  |'
  ].join('\n'));
  assert.deepEqual(issues, []);
  assert.deepEqual(stepQueries(document.feature, 6), [
    { kind: 'when', text: 'I mark Vega' },
    { kind: 'when', text: 'I mark $Moon' }
  ]);
  assert.deepEqual(stepQueries(document.feature, 8), [{ kind: 'then', text: 'the chart contains one mark' }]);
  assert.deepEqual(stepQueries(document.feature, 9), []);
});

test('checks expanded rows and reports a missing column without treating the placeholder as a literal', () => {
  const { document, issues } = parseFeature([
    'Feature: Record a figure',
    '  Scenario Outline: Record two values',
    '    Given I record <figure>',
    '    And I use <ink>',
    '    And I annotate the drawing',
    '      """',
    '      Note <note>',
    '      """',
    '    And I list the details',
    '      | detail   |',
    '      | <detail> |',
    '    Examples:',
    '      | figure |',
    '      | circle |',
    '      | square |',
    '  Scenario Outline: Still editing',
    '    Given an unfinished drawing'
  ].join('\n'));
  assert.deepEqual(issues, []);
  const [expanded, missing, docString, table, unfinished] = featureSteps(document.feature);
  assert.deepEqual(expanded.queries.map(({ text }) => text), ['I record circle', 'I record square']);
  assert.equal(expanded.checkable, true);
  assert.deepEqual(missing.missingColumns, ['ink']);
  assert.equal(missing.checkable, false);
  assert.deepEqual(docString.missingColumns, ['note']);
  assert.deepEqual(table.missingColumns, ['detail']);
  assert.equal(unfinished.checkable, false);
});

test('finds steps in Toolium action blocks without interpreting prose or doc strings as steps', () => {
  const source = [
    'Feature: View the sky',
    '  Given this line is prose',
    '  Actions Before the Feature:',
    '    Setup an empty chart',
    '      """',
    '      Given this line is a note',
    '      """',
    '  Actions After Each Scenario:',
    '    Then close the dome',
    '  Actions Before Each Scenario:',
    '    Check the dome is open',
    '  Actions After the Feature:',
    '    And store the chart',
    '  Scenario: Record a star',
    '    Given a bright star'
  ].join('\n');
  const { document } = parseFeature(source);
  assert.deepEqual(actionStepQuery(document.feature, source, 1), []);
  assert.deepEqual(actionStepQuery(document.feature, source, 3), [{ kind: 'given', text: 'an empty chart' }]);
  assert.deepEqual(actionStepQuery(document.feature, source, 5), []);
  assert.deepEqual(actionStepQuery(document.feature, source, 8), [{ kind: 'given', text: 'close the dome' }]);
  assert.deepEqual(actionStepQuery(document.feature, source, 10), [{ kind: 'given', text: 'the dome is open' }]);
  assert.deepEqual(actionStepQuery(document.feature, source, 12), [{ kind: 'given', text: 'store the chart' }]);
  assert.deepEqual(actionStepQuery(document.feature, source, 14), []);
});

test('completes incomplete localized steps without treating prose and doc strings as steps', () => {
  const lines = [
    '# language: es',
    'Característica: Observation log',
    '  Dado prose',
    '  Escenario: Track the moon',
    '    Cuando I focus the lens',
    '    Y I op',
    '      """',
    '      Dado doc string content',
    '      """',
    '    Entonces'
  ];
  const source = lines.join('\n');
  assert.deepEqual(stepCompletionContext(source, 5, lines[5].length), {
    kind: 'when', prefix: 'I op', start: 6, separator: ''
  });
  assert.deepEqual(stepCompletionContext(source, 9, lines[9].length), {
    kind: 'then', prefix: '', start: 12, separator: ' '
  });
  assert.equal(stepCompletionContext(source, 2, lines[2].length), undefined);
  assert.equal(stepCompletionContext(source, 7, lines[7].length), undefined);
});

test('resolves direct, shared, and installed steps with an isolated, refreshable index', async () => {
  const workspace = mkdtempSync(join(tmpdir(), 'toolium-step-index-'));
  const index = new StepIndex(extension);
  try {
    const virtualenv = join(workspace, '.venv');
    execFileSync(python, ['-I', '-S', '-m', 'venv', '--without-pip', virtualenv]);
    const interpreter = process.platform === 'win32'
      ? join(virtualenv, 'Scripts', 'python.exe')
      : join(virtualenv, 'bin', 'python');
    const installed = execFileSync(interpreter, ['-I', '-c',
      'import sysconfig; print(sysconfig.get_path("purelib"))'
    ], { encoding: 'utf8' }).trim();
    // Some distributions report a different site directory under -S than their venv install scheme.
    const isolatedRoots = execFileSync(interpreter, ['-I', '-S', '-c', [
      'import json, runpy, site, sys',
      'site.getsitepackages = lambda prefixes=None: [sys.argv[2]]',
      'worker = runpy.run_path(sys.argv[1])',
      'print(json.dumps([str(root) for root in worker["installed_roots"]()]))'
    ].join('\n'), join(extension, 'python', 'step_index.py'), join(virtualenv, 'dist-packages')], { encoding: 'utf8' });
    assert.ok(JSON.parse(isolatedRoots).includes(installed), 'Isolated discovery must include the venv install path');

    const feature = write(workspace, 'qa/features/group/stars.feature', 'Feature: View the sky\n');
    const direct = write(workspace, 'qa/features/steps/definitions.py', [
      'from shared.steps import *',
      'from toolium_telefonica.behave.steps.sky import *',
      'raise RuntimeError("Project modules must be read without importing them.")',
      '@Given("a chart with {count:d} marks")',
      'def chart(context, count):',
      '    """Open a chart with the requested number of marks."""',
      '@step("a chart with {count} marks")',
      'def fallback(context, count): pass',
      '@then("a second chart")',
      '@then("an extra chart")',
      'async def second_chart(context): pass'
    ].join('\n'));
    write(workspace, 'qa/shared/steps/__init__.py', 'from .lenses import *\n');
    const shared = write(workspace, 'qa/shared/steps/lenses.py', [
      'from behave import when as action',
      '@action("I focus the lens")',
      'def focus(context): pass'
    ].join('\n'));
    const packaged = write(installed, 'toolium_telefonica/behave/steps/sky.py', [
      'import toolium_telefonica.behave as framework',
      'from toolium_telefonica.behave.decorators import _toolium_api_step as step',
      '@framework.then("the star appears")',
      'def visible(context): pass',
      '@step("the telescope reports its position")',
      'def position(context): pass',
      '@framework.statistics_step("the telescope records a reading")',
      'def reading(context): pass',
      '@framework.deprecated_step("the old telescope reports its position")',
      'def old_position(context): pass'
    ].join('\n'));
    write(installed, 'toolium_telefonica/behave/decorators.py', '# Synthetic framework wrapper module.\n');
    write(workspace, 'qa/other/steps/unused.py',
      '@given("a chart with {count:d} marks")\ndef unrelated(context, count): pass\n');
    const request = { workspace, feature, importPaths: [] };
    /** Look up one expanded step in the invented suite. */
    const lookup = (kind, text) => index.resolve(interpreter, { ...request, queries: [{ kind, text }] });

    const { suiteFound, matches } = await lookup('given', 'a chart with 2 marks');
    assert.ok(suiteFound);
    assert.deepEqual(matches.map(({ path, line, symbol }) => [path, line, symbol]), [[direct, 4, 'chart']]);
    assert.equal(matches[0].documentation, 'Open a chart with the requested number of marks.');
    const completions = await index.complete(interpreter, { ...request, kind: 'given', prefix: 'A chart' });
    assert.deepEqual(completions.items.map(({ symbol }) => symbol), ['chart', 'fallback']);
    assert.deepEqual(completions.items[0].parts, [
      { text: 'a chart with ' }, { name: 'count', type: 'd' }, { text: ' marks' }
    ]);
    assert.deepEqual((await index.complete(interpreter, {
      ...request, kind: 'when', prefix: 'I focus'
    })).items.map(({ path }) => path), [shared]);
    assert.deepEqual((await index.complete(interpreter, {
      ...request, kind: 'given', prefix: 'I focus'
    })).items, []);
    assert.equal((await lookup('given', 'a chart with two marks')).matches[0].symbol, 'fallback');
    assert.deepEqual((await lookup('given', 'A chart with 2 marks')).matches, []);
    assert.equal((await lookup('then', 'an extra chart')).matches[0].symbol, 'second_chart');
    assert.equal((await lookup('when', 'I focus the lens')).matches[0].path, shared);
    assert.deepEqual((await lookup('given', 'I focus the lens')).matches, []);
    assert.deepEqual((await lookup('then', 'the star appears')).matches.map(({ path }) => path), [packaged]);
    for (const [text, symbol] of [
      ['the telescope reports its position', 'position'],
      ['the telescope records a reading', 'reading'],
      ['the old telescope reports its position', 'old_position']
    ]) {
      assert.deepEqual((await lookup('given', text)).matches.map((match) => [match.path, match.kind, match.symbol]),
        [[packaged, 'step', symbol]]);
    }

    write(workspace, 'qa/shared/steps/lenses.py',
      'from behave import when\n@when("I polish the new lens")\ndef polish(context): pass\n');
    assert.deepEqual((await lookup('when', 'I focus the lens')).matches, []);
    assert.equal((await lookup('when', 'I polish the new lens')).matches[0].symbol, 'polish');

    const added = write(workspace, 'qa/features/steps/new.py', '@step("an open dome")\ndef dome(context): pass\n');
    assert.equal((await lookup('given', 'an open dome')).matches[0].path, added);
    write(workspace, 'qa/features/steps/new.py', [
      '@step("an {state} dome")',
      'def any_dome(context, state): pass',
      '@step("an open dome")',
      'def dome(context): pass',
      '@step("a literal {{brace}}")',
      'def brace(context): pass'
    ].join('\n'));
    assert.deepEqual((await lookup('given', 'an open dome')).matches.map(({ symbol }) => symbol), ['any_dome', 'dome']);
    assert.equal((await lookup('given', 'a literal {brace}')).matches[0].symbol, 'brace');
    rmSync(added);
    assert.deepEqual((await lookup('given', 'an open dome')).matches, []);
  } finally {
    index.dispose();
    rmSync(workspace, { force: true, recursive: true });
  }
});

test('resolves imported decorator wrappers that forward the original step pattern', async () => {
  const workspace = mkdtempSync(join(tmpdir(), 'toolium-step-wrapper-'));
  const index = new StepIndex(extension);
  try {
    const feature = write(workspace, 'features/chart.feature', 'Feature: Chart\n');
    const wrapper = [
      'from behave import when as register',
      'def step(pattern):',
      '    return wrap(register, pattern)',
      'def wrap(factory, pattern):',
      '    def decorate(function):',
      '        return factory(pattern)(with_logging(function))',
      '    return decorate',
      'def with_logging(function):',
      '    def logged(context):',
      '        return function(context)',
      '    return logged',
      'def rewrite(pattern):',
      '    return register("prefix " + pattern)'
    ].join('\n');
    write(workspace, 'shared/decorators.py', wrapper);
    const definition = write(workspace, 'features/steps/chart.py', [
      'from shared.decorators import step as local_step, rewrite',
      '@local_step("I open the chart")',
      'def open_chart(context): pass',
      '@rewrite("I close the chart")',
      'def close_chart(context): pass'
    ].join('\n'));
    const lookup = (kind, text) => index.resolve(python, { workspace, feature, queries: [{ kind, text }] });
    assert.deepEqual((await lookup('when', 'I open the chart')).matches.map(({ path }) => path), [definition]);
    assert.deepEqual((await lookup('then', 'I open the chart')).matches, []);
    assert.deepEqual((await lookup('when', 'I close the chart')).matches, []);
    write(workspace, 'shared/decorators.py', wrapper.replace('wrap(register, pattern)', 'rewrite(pattern)'));
    assert.deepEqual((await lookup('when', 'I open the chart')).matches, []);
  } finally {
    index.dispose();
    rmSync(workspace, { force: true, recursive: true });
  }
});

test('extracts only literal execute_steps calls and identifies suites importing a shared caller', async () => {
  const workspace = mkdtempSync(join(tmpdir(), 'toolium-step-snippet-'));
  const index = new StepIndex(extension);
  try {
    const source = [
      'def open_chart(context):',
      '    description = """Given this is prose"""',
      '    context.execute_steps("""',
      '        When I focus the lens',
      '        And I open the chart',
      '    """)',
      '    context.execute_steps(f"Given a {description}")',
      '    context.execute_steps("Given a " "chart")',
      '    context.execute_steps("Given a chart")'
    ].join('\n');
    const path = write(workspace, 'shared/caller.py', source);
    const first = write(workspace, 'one/features/steps/entry.py', 'from shared.caller import open_chart\n');
    write(workspace, 'two/features/steps/entry.py', 'import shared.caller\n');
    write(workspace, 'other/features/steps/entry.py', '# This suite does not import the caller.\n');
    const suites = ['one', 'two', 'other'].map((name) => join(workspace, name, 'features'));
    /** Inspect a cursor location in the current Python editor buffer. */
    const inspect = (line, column) => index.inspectPython(python, { workspace, path, source, line, column });
    const result = await inspect(4, 10);
    assert.equal(result.suite, null);
    assert.deepEqual(result.completion, { quote: '"', raw: false });
    assert.deepEqual(snippetStepQueries(result.text, result.line), [{ kind: 'when', text: 'I open the chart' }]);
    assert.equal(await inspect(1, 30), null);
    assert.equal(await inspect(6, 35), null);
    assert.equal(await inspect(7, 35), null);
    assert.equal(await inspect(8, 10), null);
    const inline = await inspect(8, 35);
    assert.equal(inline.completion, null);
    assert.deepEqual(snippetStepQueries(inline.text, inline.line), [{ kind: 'given', text: 'a chart' }]);
    assert.deepEqual(await index.findSuites(python, { workspace, path, suites, importPaths: [] }), suites.slice(0, 2));
    assert.equal((await index.inspectPython(python, {
      workspace, path: first, source, line: 4, column: 10
    })).suite, suites[0]);
    const incomplete = "context.execute_steps(r'''\n    Given \n''')";
    const raw = await index.inspectPython(python, { workspace, path, source: incomplete, line: 1, column: 10 });
    assert.deepEqual(raw.completion, { quote: "'", raw: true });
    assert.deepEqual(stepCompletionContext(`Feature: Steps\nScenario: Inline steps\n${raw.text}`, raw.line + 2, 10), {
      kind: 'given', prefix: '', start: 10, separator: ''
    });
    const escaped = 'context.execute_steps("""\n    Given a \\"chart\\"\n""")';
    assert.equal((await index.inspectPython(python, { workspace, path, source: escaped, line: 1, column: 10 })).completion, null);
    const formatted = [
      'context.execute_steps(f"""',
      '    Given a {chart_name}',
      '    And I focus',
      '""")'
    ].join('\n');
    const formattedResult = await index.inspectPython(python, {
      workspace, path, source: formatted, line: 2, column: 15
    });
    assert.deepEqual(formattedResult.completion, { quote: '"', raw: false, formatted: true });
    assert.deepEqual(stepCompletionContext(
      `Feature: Steps\nScenario: Inline steps\n${formattedResult.text}`, formattedResult.line + 2, 15
    ), { kind: 'given', prefix: 'I focus', start: 8, separator: '' });
    assert.equal(await index.inspectPython(python, {
      workspace, path, source: formatted, line: 1, column: 10
    }), null);
    const nested = "context.execute_steps(f\"\"\"{'''\n    Given inside an expression\n'''}\n\"\"\")";
    assert.equal(await index.inspectPython(python, {
      workspace, path, source: nested, line: 1, column: 10
    }), null);
  } finally {
    index.dispose();
    rmSync(workspace, { force: true, recursive: true });
  }
});

test('reports only unmatched example values and suppresses results when discovery is incomplete', async () => {
  const workspace = mkdtempSync(join(tmpdir(), 'toolium-step-diagnostics-'));
  const index = new StepIndex(extension);
  try {
    const feature = write(workspace, 'features/figures.feature', 'Feature: Draw a figure\n');
    write(workspace, 'features/steps/draw.py', [
      'from behave import step',
      '@step("I record a circle")',
      'def record(context): pass'
    ].join('\n'));
    const query = { kind: 'given', text: String.raw`I record a "{square}" in C:\drawings` };
    const request = { workspace, feature, importPaths: [], queries: [
      { kind: 'given', text: 'I record a circle' }, query
    ] };
    const stepsDirectory = join(workspace, 'features', 'steps');
    assert.deepEqual(await index.diagnose(python, request), { status: 'complete', stepsDirectory, missing: [1] });

    const scaffold = stepScaffold(query.text);
    write(workspace, `features/steps/${scaffold.fileStem}.py`, scaffold.source);
    assert.deepEqual(await index.diagnose(python, request), { status: 'complete', stepsDirectory, missing: [] });

    const partial = write(workspace, 'features/steps/custom.py', [
      'from behave import given',
      '@given("I draw {shape:CustomShape}")',
      'def draw(context, shape): pass'
    ].join('\n'));
    const unsupported = await index.diagnose(python, request);
    assert.equal(unsupported.status, 'incomplete');
    assert.equal(unsupported.issueCount, 1);
    assert.deepEqual(unsupported.issues.map(({ code, path, line }) => [code, path, line]),
      [['unsupported-pattern', partial, 1]]);
    assert.equal((await index.resolve(python, request)).matches.length, 2);

    write(workspace, 'features/steps/custom.py', 'def invalid(\n');
    assert.deepEqual((await index.diagnose(python, request)).issues.map(({ code, path, line }) => [code, path, line]),
      [['python-syntax', partial, 0]]);
    rmSync(partial);
    write(workspace, 'features/steps/custom.py', 'from missing_support.steps import *\n');
    assert.match((await index.diagnose(python, request)).issues[0].message, /missing_support\.steps/);
    write(workspace, 'features/steps/custom.py', 'from toolium_telefonica.behave.steps.unavailable_fixture import *\n');
    const unresolved = await index.diagnose(python, request);
    assert.equal(unresolved.issues[0].code, 'unresolved-import');
    assert.match(unresolved.issues[0].message, /unavailable_fixture/);

    write(workspace, 'features/steps/custom.py', [
      'import importlib',
      'def load_page(name):',
      '    from toolium_telefonica.behave.environment import OUTPUT_DIR',
      '    return importlib.import_module(name), OUTPUT_DIR'
    ].join('\n'));
    assert.deepEqual(await index.diagnose(python, request), { status: 'complete', stepsDirectory, missing: [] });

    write(workspace, 'features/steps/custom.py', [
      'import importlib',
      'definitions = importlib.import_module("support.steps")'
    ].join('\n'));
    assert.equal((await index.diagnose(python, request)).issues[0].code, 'dynamic-registration');
  } finally {
    index.dispose();
    rmSync(workspace, { force: true, recursive: true });
  }
});
