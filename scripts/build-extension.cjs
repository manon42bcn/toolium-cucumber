const { build } = require('esbuild');
const { readdir, readFile, writeFile } = require('node:fs/promises');
const path = require('node:path');

/** Find installed package roots for the third-party inputs that contribute to the bundle. */
function bundledPackages(metafile) {
  const packages = new Set();
  for (const output of Object.values(metafile.outputs)) {
    if (!output.entryPoint) continue;
    for (const [file, input] of Object.entries(output.inputs)) {
      if (!input.bytesInOutput) continue;
      const match = /(?:^|\/)node_modules\/(?:@[^/]+\/)?[^/]+(?=\/)/g;
      const root = [...file.replaceAll('\\', '/').matchAll(match)].at(-1);
      if (root) packages.add(file.slice(0, root.index + root[0].length));
    }
  }
  return [...packages].sort();
}

/** Ship the license and notice files for each dependency included by esbuild. */
async function writeNotices(metafile, outputDirectory) {
  const notices = [];
  for (const directory of bundledPackages(metafile)) {
    const manifest = JSON.parse(await readFile(path.join(directory, 'package.json'), 'utf8'));
    const files = (await readdir(directory)).filter((file) => /^(?:licen[cs]e|copying|(?:copyright)?notice)(?:\.|$)/i.test(file)).sort();
    if (!files.length) {
      throw new Error(`Missing license or notice for bundled dependency ${manifest.name}.`);
    }
    notices.push(`## ${manifest.name} ${manifest.version}`);
    for (const file of files) notices.push((await readFile(path.join(directory, file), 'utf8')).trim());
  }
  await writeFile(path.join(outputDirectory, 'THIRD-PARTY-NOTICES.txt'), [
    'Third-party notices for Toolium Cucumber', ...notices, ''
  ].join('\n\n'));
}

/** Build the desktop extension entry point and retain source maps for local debugging. */
async function main() {
  const outfile = 'out/extension.bundle.js';
  const { metafile } = await build({
    entryPoints: ['src/extension.ts'],
    outfile,
    bundle: true,
    platform: 'node',
    // Prefer jsonc-parser's ESM entry, whose imports can be resolved statically.
    mainFields: ['module', 'main'],
    format: 'cjs',
    target: 'node20',
    external: ['vscode'],
    minify: true,
    keepNames: true,
    sourcemap: true,
    metafile: true
  });
  await writeNotices(metafile, path.dirname(outfile));
}

/** Stop packaging when the bundle or notices could not be generated. */
function reportBuildFailure(error) {
  console.error(error);
  process.exitCode = 1;
}

main().catch(reportBuildFailure);
