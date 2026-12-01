const assert = require('node:assert/strict');
const { test } = require('node:test');
const { formatFeature } = require('../out/feature-format');

/** Apply formatter line edits while retaining the source line endings. */
function apply(source, indent, options) {
  const parts = source.split(/(\r\n|\r|\n)/);
  for (const { line, text, deleteLine, insertBlankBefore } of formatFeature(source, indent, options)) {
    parts[line * 2] = insertBlankBefore ? parts[line * 2 - 1] + text : text;
    if (deleteLine) parts[line * 2 + 1] = '';
  }
  return parts.join('');
}

test('keeps one blank separator between scenarios and removes trailing blank lines', () => {
  const source = [
    'Feature: Archive observations',
    '  Rule: Keep a record',
    '    Scenario Outline: Save a note',
    '      Given a <shape>',
    '      Examples:',
    '        | shape  |',
    '        | circle |',
    '    # Applies to the next scenario.',
    '   @record',
    '   Scenario: Read a note',
    '      Given a journal',
    '',
    '   ',
    '    Scenario: Close the journal',
    '      Given a closed journal',
    '',
    '\t  '
  ].join('\r\n');
  const expected = [
    'Feature: Archive observations',
    '  Rule: Keep a record',
    '    Scenario Outline: Save a note',
    '      Given a <shape>',
    '',
    '      Examples:',
    '        | shape  |',
    '        | circle |',
    '',
    '    # Applies to the next scenario.',
    '    @record',
    '    Scenario: Read a note',
    '      Given a journal',
    '',
    '    Scenario: Close the journal',
    '      Given a closed journal',
    ''
  ].join('\r\n');
  assert.equal(apply(source, '  '), expected);
  assert.deepEqual(formatFeature(expected, '  '), []);
  const noFinalNewline = expected.trimEnd();
  assert.deepEqual(formatFeature(noFinalNewline, '  '), []);
});

test('applies absolute keyword and table paddings and collapses only unprotected blank lines', () => {
  const source = [
    'Feature: Archive observations',
    '      Actions Before the Feature:',
    '        Setup a notebook',
    '',
    '',
    ' @record',
    '  Scenario Outline: Save a note',
    ' Given a <shape>',
    ' When I record it',
    ' Then the summary is',
    '  """',
    '  First paragraph',
    '',
    '',
    '  Second paragraph',
    '  """',
    ' And the table contains',
    '  |name|',
    '  |moon|',
    '',
    '',
    ' Examples:',
    ' |shape|',
    ' |circle|',
    ''
  ].join('\r\n');
  const options = {
    paddings: Object.entries({ Actions: 2, 'Scenario Outline': 2, Given: 4, When: 5, Then: 5, And: 6, Examples: 4 })
      .map(([keyword, padding]) => ({ keyword, padding })),
    tablePadding: 10,
    consecutiveBlankLinesToOne: true
  };
  const expected = [
    'Feature: Archive observations',
    '  Actions Before the Feature:',
    '        Setup a notebook',
    '',
    '  @record',
    '  Scenario Outline: Save a note',
    '    Given a <shape>',
    '     When I record it',
    '     Then the summary is',
    '       """',
    '       First paragraph',
    '',
    '',
    '       Second paragraph',
    '       """',
    '      And the table contains',
    '          | name |',
    '          | moon |',
    '',
    '    Examples:',
    '          | shape  |',
    '          | circle |',
    ''
  ].join('\r\n');
  assert.equal(apply(source, '  ', options), expected);
  assert.deepEqual(formatFeature(expected, '  ', options), []);
});

test('wraps colon-separated feature story IDs without duplicates or changes to acceptance tags', () => {
  const source = [
    '@smoke @US.ORBIT-12,ORBIT-13:ORBIT-14:orbit-12 @slow',
    '@US.ORBIT-13:ORBIT-15',
    '@US.ORBIT-15',
    'Feature: Archive observations',
    '  @jira.ac.ORBIT-12#AC1,AC2',
    '  Scenario: Save a note',
    '    Given a journal',
    ''
  ].join('\r\n');
  const expected = [
    '@smoke',
    '@US.ORBIT-12:ORBIT-13',
    '@US.ORBIT-14',
    '@slow',
    '@US.ORBIT-15',
    'Feature: Archive observations',
    '  @jira.ac.ORBIT-12#AC1,AC2',
    '  Scenario: Save a note',
    '    Given a journal',
    ''
  ].join('\r\n');
  const options = { jiraStoryLineLength: 24 };
  assert.equal(apply(source, '  ', options), expected);
  assert.deepEqual(formatFeature(expected, '  ', options), []);
});

test('recognizes localized keywords while accepting dialect-specific padding overrides', () => {
  const source = '# language: es\nCaracterística: Navigation\nEscenario: Find a route\nDado a map\nCuando I read it';
  const options = { paddings: [{ keyword: 'Scenario', padding: 2 }, { keyword: 'Given', padding: 4 },
    { keyword: 'Dado', padding: 3 }, { keyword: 'When', padding: 5 }] };
  assert.equal(apply(source, '\t', options), [
    '# language: es', 'Característica: Navigation', '\t\tEscenario: Find a route',
    '\t\t\tDado a map', '\t\t\t\t\tCuando I read it'
  ].join('\n'));
});

test('formats localized structural lines and aligns both table types while retaining raw escapes', () => {
  const lines = [
    '# language: es',
    '  @observatory',
    '  Característica: Observation log',
    ' Regla: Use a notebook',
    ' @record',
    ' Esquema del escenario: Register a sample',
    '   Dado the sample name <name>',
    String.raw` | value | note |`,
    String.raw` | a\|b | line\nnext |`,
    ' # Keep this comment exactly where it is.',
    ' Ejemplos: Names',
    ' |name|color|',
    ' | moon | blue |',
    ' | comet | |',
    ''
  ];
  const source = lines.join('\r\n');
  const expected = [
    '# language: es',
    '@observatory',
    'Característica: Observation log',
    '  Regla: Use a notebook',
    '    @record',
    '    Esquema del escenario: Register a sample',
    '      Dado the sample name <name>',
    String.raw`        | value | note       |`,
    String.raw`        | a\|b  | line\nnext |`,
    '',
    ' # Keep this comment exactly where it is.',
    '      Ejemplos: Names',
    '        | name  | color |',
    '        | moon  | blue  |',
    '        | comet |       |',
    ''
  ].join('\r\n');
  assert.equal(apply(source, '  '), expected);
  assert.deepEqual(formatFeature(expected, '  '), []);
});

test('preserves Toolium action text and shifts a scenario doc string without changing its content', () => {
  const source = [
    'Feature: Examine the sky',
    '  Actions Before the Feature:',
    '       Setup an empty notebook',
    '         | original | layout |',
    ' Scenario: Write an entry',
    '   Given a notebook',
    '   Then the following note is saved',
    '   """text/plain',
    '   First line',
    '     Indented line',
    '',
    '   """',
    ''
  ].join('\n');
  const actual = apply(source, '\t');
  assert.equal(actual, [
    'Feature: Examine the sky',
    '  Actions Before the Feature:',
    '       Setup an empty notebook',
    '         | original | layout |',
    '\tScenario: Write an entry',
    '\t\tGiven a notebook',
    '\t\tThen the following note is saved',
    '\t\t\t"""text/plain',
    '\t\t\tFirst line',
    '\t\t\t  Indented line',
    '',
    '\t\t\t"""',
    ''
  ].join('\n'));
  assert.deepEqual(formatFeature(actual, '\t'), []);
});

test('leaves invalid or empty features untouched', () => {
  assert.deepEqual(formatFeature('', '  '), []);
  assert.deepEqual(formatFeature('Feature: Notes\n Scenario: Record a note\n Given a note\n """\n text', '  '), []);
});
