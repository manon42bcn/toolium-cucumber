const assert = require('node:assert/strict');
const { test } = require('node:test');
const { loadWithVscode, uri } = require('./resources/helpers/vscode');

test('launches an exact scenario with the selected project configuration in either mode', async () => {
  const marker = '${command:toolium-cucumber.scenarioTarget}';
  const folder = { uri: uri('/invented') };
  const base = {
    name: 'Local Behave', type: 'debugpy', request: 'launch', module: 'behave',
    cwd: '${workspaceFolder}/acceptance', envFile: '${workspaceFolder}/.env',
    args: [marker, '--tags', '@smoke']
  };
  const launches = [base, { ...base, name: 'Other Behave' }, { ...base, args: ['${file}'] }];
  const calls = [];
  const { chooseBehaveLaunch, startBehaveLaunch } = loadWithVscode('../scenario-launch', {
    workspace: {
      /** Return the launch settings for the requested workspace. */
      getConfiguration(section, scope) {
        assert.equal(section, 'launch');
        assert.equal(scope, folder.uri);
        return { get: () => launches };
      }
    },
    window: {
      /** Choose the second compatible launch and check that whole-feature launches are excluded. */
      async showQuickPick(items) {
        assert.deepEqual(items.map(({ label }) => label), ['Local Behave', 'Other Behave']);
        return items[1];
      }
    },
    debug: {
      /** Record the exact configuration passed to VS Code. */
      async startDebugging(...args) {
        calls.push(args);
        return true;
      }
    }
  });
  const launch = await chooseBehaveLaunch(folder, 'scenario');
  const target = '/invented/features/cart.feature:19';
  await startBehaveLaunch(folder, launch, 'scenario', target, true);
  await startBehaveLaunch(folder, launch, 'scenario', target, false);
  const resolved = { ...launch, args: [target, '--tags', '@smoke'] };
  assert.deepEqual(calls, [[folder, resolved, { noDebug: true }], [folder, resolved, { noDebug: false }]]);
  assert.equal(launch.args[0], marker);
});
