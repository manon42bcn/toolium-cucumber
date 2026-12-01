const assert = require('node:assert/strict');
const { test } = require('node:test');
const { loadWithVscode } = require('./resources/helpers/vscode');

test('loads the bundled extension entry point with VS Code supplied by the host', () => {
  const extension = loadWithVscode('../extension.bundle.js', {});
  assert.equal(typeof extension.activate, 'function');
});
