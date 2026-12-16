const assert = require('node:assert/strict');
const { test } = require('node:test');
const { retryArguments, mergeRetryResults } = require('../out/scenario-retry');

test('replaces directory and feature targets without dropping profile settings or filters', () => {
  const options = ['-D', 'profile=qa', '-t', '@smoke', '--no-skipped', '--format=pretty', '-o', 'log.txt'];
  const selected = [{ location: { file: '/features/one.feature', line: 12 } }];
  assert.deepEqual(retryArguments(['features', 'other.feature:2', ...options], selected),
    [...options, '/features/one.feature:12']);
  assert.throws(() => retryArguments(options, []));
});

test('batch updates use file and line, ignore unselected records and preserve view IDs', () => {
  const rows = ['a', 'b', 'c'].map((file, id) => ({ id, location: { file, line: 12 } }));
  const incoming = [...rows].reverse().map((row, id) => ({ ...row, id, name: 'new' }));
  const updated = mergeRetryResults(rows, [rows[0], rows[2]], incoming);
  assert.deepEqual(updated, [{ ...rows[0], name: 'new' }, rows[1], { ...rows[2], name: 'new' }]);
});
