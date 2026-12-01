const assert = require('node:assert/strict');
const { join, resolve } = require('node:path');
const { test } = require('node:test');
const { loadWithVscode, uri } = require('./resources/helpers/vscode');

test('offers the active directory and its parents, allows browsing, and stops on cancellation', async () => {
  const root = resolve('invented workspace');
  const active = join(root, 'features', 'charts');
  const feature = uri(join(active, 'observatory.feature'));
  let choice = 1;
  let browsed = uri(join(root, 'other features'));
  const { pickLaunchDirectory } = loadWithVscode('../launch-directory', {
    Uri: { file: uri },
    window: {
      /** Verify the available folders and select a synthetic choice. */
      async showQuickPick(items) {
        assert.deepEqual(items.map(({ label }) => label), [
          join('features', 'charts'), 'features', 'Workspace Root', 'Browse for a Directory…'
        ]);
        return items[choice];
      },
      /** Verify browsing begins at the active feature's directory. */
      async showOpenDialog(options) {
        assert.equal(options.defaultUri.fsPath, active);
        assert.equal(options.canSelectFolders, true);
        assert.equal(options.canSelectFiles, false);
        return browsed ? [browsed] : undefined;
      }
    }
  });
  assert.equal(await pickLaunchDirectory(feature, uri(root)), join(root, 'features'));
  choice = 3;
  assert.equal(await pickLaunchDirectory(feature, uri(root)), browsed.fsPath);
  browsed = undefined;
  await assert.rejects(() => pickLaunchDirectory(feature, uri(root)), /selection was cancelled/);
  choice = undefined;
  await assert.rejects(() => pickLaunchDirectory(feature, uri(root)), /selection was cancelled/);
});
