import * as vscode from 'vscode';
import { isAlias, isMap, isScalar, parseDocument } from 'yaml';
import { resourceConfiguration } from './paths';
import { findResourceFiles, poeOptions } from './resources';
import { poeEntries, referenceAt, resolveToolium, tooliumOptionValue } from './resolver';
import { jsonChild, jsonTree, yamlChild } from './tree';

const languageTag = /^[a-z]{2,3}(?:[-_][a-z0-9]{2,8})*$/i;
const previewLimit = 8;
const defaultLanguagePreviewLength = 150;

/** Read the current editor contents and skip missing or unreadable resource files. */
async function* resourceTexts(files: readonly vscode.Uri[], token: vscode.CancellationToken) {
  for (const uri of files) {
    if (token.isCancellationRequested) return;
    try {
      const document = await vscode.workspace.openTextDocument(uri);
      if (token.isCancellationRequested) return;
      yield { uri, text: document.getText() };
    } catch {
      // Resource folders can contain optional or unreadable files.
    }
  }
}

/** Read the effective CFG declaration in each directory with a matching option. */
async function tooliumValues(source: vscode.Uri, reference: string, token: vscode.CancellationToken) {
  const files = await findResourceFiles(source, 'TOOLIUM', token);
  const declarations = new Map<string, { uri: vscode.Uri; value: string }>();
  for await (const { uri, text } of resourceTexts(files, token)) {
    const option = resolveToolium(text, reference).at(-1);
    if (!option) continue;
    const directory = vscode.Uri.joinPath(uri, '..').toString();
    // The local declaration takes precedence even when its value is dynamic or empty.
    if (uri.path.endsWith('/local-toolium.cfg') || !declarations.has(directory)) {
      declarations.set(directory, { uri, value: tooliumOptionValue(text, option.offset) });
    }
  }
  return [...declarations.values()];
}

/** Infer a language only when the effective CFG declarations agree across directories. */
async function configuredLanguage(source: vscode.Uri, token: vscode.CancellationToken): Promise<string | undefined> {
  const declarations = await tooliumValues(source, 'TestExecution_language', token);
  const distinct = new Set(declarations.map(({ value }) => value.toLowerCase()));
  const language = distinct.size === 1 ? distinct.values().next().value : undefined;
  return language && languageTag.test(language) ? language : undefined;
}

/** Label a scalar with its source and cap the number of characters shown in a hover. */
function previewLine(uri: vscode.Uri, value: string, truncate = true): string {
  return `${vscode.workspace.asRelativePath(uri)} · ${truncate && value.length > 300 ? value.slice(0, 300) + '…' : value}`;
}

/** Limit how many results fit in a hover. */
function limitPreviews(values: string[]): string[] {
  return values.length > previewLimit ? [...values.slice(0, previewLimit), '…'] : values;
}

/** Resolve the entire YAML path before reading a translation or listing language variants. */
function languageValues(
  text: string, path: string[], language: string | undefined, exact: boolean, maxLength: number
): string[] {
  const document = parseDocument(text);
  if (document.errors.length) return [];
  let node: unknown = document.contents;
  for (const key of path) node = yamlChild(node, key)?.value;
  function translation(value: unknown): string | undefined {
    const scalar = isAlias(value) ? value.resolve(document) : value;
    return isScalar(scalar) && scalar.value != null ? String(scalar.value) : undefined;
  }

  function excerpt(value: string): string {
    if (!value) return '""';
    if (value.length <= maxLength) return value;
    const characters = Array.from(value);
    return characters.length > maxLength ? characters.slice(0, maxLength - 1).join('') + '…' : value;
  }

  if (language !== undefined) {
    const selected = yamlChild(node, language);
    if (selected || exact) {
      const value = translation(selected?.value);
      return value === undefined ? [] : [`${language}: ${excerpt(value)}`];
    }
  }
  const scalar = translation(node);
  if (scalar !== undefined) return [excerpt(scalar)];
  if (!isMap(node) || !node.items.every(({ key }) => isScalar(key) && languageTag.test(String(key.value)))) return [];
  const languagesByValue = new Map<string, string[]>();
  for (const { key, value } of node.items) {
    const translated = translation(value);
    if (!isScalar(key) || translated === undefined) continue;
    const languages = languagesByValue.get(translated);
    if (languages) languages.push(String(key.value));
    else languagesByValue.set(translated, [String(key.value)]);
  }
  return [...languagesByValue].map(([value, languages]) => `${languages.join(', ')}: ${excerpt(value)}`);
}

/** Resolve an exact JSON path and display its scalar without expanding an entire configuration object. */
function configurationValues(text: string, path: string[]): string[] {
  let node = jsonTree(text);
  for (const key of path) node = jsonChild(node, key)?.value;
  return node && node.type !== 'object' && node.type !== 'array'
    ? [text.slice(node.offset, node.offset + node.length)] : [];
}

/** Preview literal values with their source files, using the same discovery settings as navigation. */
export async function resourcePreview(
  source: vscode.Uri, ref: NonNullable<ReturnType<typeof referenceAt>>, token: vscode.CancellationToken
): Promise<string[]> {
  const { kind, value, path } = ref;
  if (kind !== 'LANG' && kind !== 'CONF' && kind !== 'TOOLIUM' && kind !== 'POE') return [];
  if (kind === 'TOOLIUM') {
    const declarations = await tooliumValues(source, value, token);
    return limitPreviews(declarations.map(({ uri, value }) => previewLine(uri, value || '""')));
  }
  const explicit = kind === 'LANG' && value.includes('::');
  const language = kind === 'LANG' ? (explicit ? path.at(-1) : await configuredLanguage(source, token)) : undefined;
  const key = explicit ? path.slice(0, -1) : path;
  const settings = vscode.workspace.getConfiguration(resourceConfiguration, source);
  const config = kind === 'POE' ? poeOptions(settings) : undefined;
  const configuredLength = settings.get('languagePreviewMaxLength', defaultLanguagePreviewLength);
  const maxLength = Number.isSafeInteger(configuredLength) && configuredLength > 0
    ? configuredLength : defaultLanguagePreviewLength;
  const files = await findResourceFiles(source, kind, token);
  const previews = new Set<string>();
  let bestPriority = Infinity;
  for await (const { uri, text } of resourceTexts(files, token)) {
    const values: string[] = [];
    if (kind === 'POE') {
      for (const { match, definition } of poeEntries(text, value, config)) {
        const priority = match.priority ?? 0;
        if (definition === undefined || priority > bestPriority) continue;
        if (priority < bestPriority) {
          bestPriority = priority;
          previews.clear();
          values.length = 0;
        }
        values.push(definition || '""');
      }
    } else {
      values.push(...(kind === 'LANG'
        ? languageValues(text, key, language, explicit, maxLength) : configurationValues(text, key)));
    }
    for (const preview of values) {
      if (previews.size > previewLimit) break;
      previews.add(previewLine(uri, preview, kind !== 'LANG'));
    }
    // A later POEditor file may contain a better-priority prefix.
    if (kind !== 'POE' && previews.size > previewLimit) break;
  }
  return limitPreviews([...previews]);
}
