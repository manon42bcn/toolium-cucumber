import { dialects } from '@cucumber/gherkin';
import { isTooliumActionHeading, parseFeature, uniqueJiraSummaries } from './feature';

type GherkinDocument = NonNullable<ReturnType<typeof parseFeature>['document']>;
type Feature = NonNullable<GherkinDocument['feature']>;
type FeatureChild = Feature['children'][number];
type Rule = NonNullable<FeatureChild['rule']>;
type Scenario = NonNullable<FeatureChild['scenario']>;
type Step = Scenario['steps'][number];
type Examples = Scenario['examples'][number];
type TableRow = NonNullable<Examples['tableHeader']>;
type Section = Feature | Rule | Scenario | NonNullable<FeatureChild['background']> | Examples;

interface FeatureLineEdit {
  line: number;
  text: string;
  deleteLine?: true;
  insertBlankBefore?: true;
}

export interface FeatureFormattingOptions {
  paddings?: readonly { keyword: string; padding: number }[];
  tablePadding?: number | null;
  consecutiveBlankLinesToOne?: boolean;
  jiraStoryLineLength?: number;
}

/** Remove only standard indentation, preserving the remainder of the source line. */
function withoutIndent(line: string): string {
  return line.replace(/^[ \t]*/, '');
}

/** Split a raw table row at unescaped pipes without decoding any cell contents. */
function rawCells(line: string): string[] | undefined {
  const text = line.trim();
  if (!text.startsWith('|')) {
    return;
  }
  const cells: string[] = [];
  let start = 1;
  for (let index = start; index < text.length; index++) {
    if (text[index] === '\\') {
      index++;
    } else if (text[index] === '|') {
      // Match Gherkin's table trimming rules. Line breaks can be escaped cell content.
      cells.push(text.slice(start, index).replace(/^[ \t\v\f\r\u0085\u00a0]+|[ \t\v\f\r\u0085\u00a0]+$/g, ''));
      start = index + 1;
    }
  }
  return start === text.length ? cells : undefined;
}

/** Compare document content and hierarchy independently of parser IDs and source coordinates. */
function semanticDocument(document: GherkinDocument, collapse: boolean): string {
  return JSON.stringify(document, function normalizeFormatting(key, value) {
    if (key === 'id' || key === 'location') return;
    if (key === 'tags' && document.feature && this === document.feature) {
      // A wrapped or deduplicated @US summary still carries the same Jira IDs.
      return {
        tags: document.feature.tags.filter((tag) => !tag.name.startsWith('@US.')),
        stories: uniqueJiraSummaries(document.feature).summaries.flatMap(({ stories }) => stories)
      };
    }
    if (key !== 'description' || typeof value !== 'string') return value;
    if (this === document.feature) {
      // Toolium recognizes action headings independently of their indentation.
      value = value.split('\n').map((line: string) => isTooliumActionHeading(line) ? withoutIndent(line) : line).join('\n');
    }
    return collapse ? value.replace(/^[ \t]+$/gm, '').replace(/\n{3,}/g, '\n\n') : value;
  });
}

/** Split a summary at Jira ID boundaries and give every continuation its own tag prefix. */
function wrapJiraStories(stories: readonly string[], width: number): string[] {
  const tags: string[] = [];
  for (const story of stories) {
    const current = tags.at(-1);
    if (current && current.length + story.length + 1 <= width) {
      tags[tags.length - 1] = `${current}:${story}`;
    } else {
      tags.push(`@US.${story}`);
    }
  }
  return tags;
}

/** Reindent parsed features with optional absolute padding overrides and blank-line cleanup. */
export function formatFeature(source: string, indent: string, options: FeatureFormattingOptions = {}): FeatureLineEdit[] {
  const { document } = parseFeature(source);
  if (!document?.feature) {
    return [];
  }

  const separated = source.split(/(\r\n|\r|\n)/);
  const lines = separated.filter((_, index) => index % 2 === 0);
  const edits = new Map<number, string>();
  const protectedLines = new Set<number>();
  const removed = new Set<number>();
  const insertBlankBefore = new Set<number>();
  const symbol = indent.startsWith('\t') ? '\t' : ' ';
  const paddings = new Map<string, number>();
  for (const entry of Array.isArray(options.paddings) ? options.paddings : []) {
    if (typeof entry?.keyword === 'string' && entry.keyword.trim() && validPadding(entry.padding)) {
      paddings.set(entry.keyword.trim().toLowerCase(), entry.padding);
    }
  }
  const dialect = dialects[document.feature.language];
  const stepKeywords = ['given', 'when', 'then', 'and', 'but'] as const;

  /** Normalize feature summary tags while keeping unrelated tags and inline text in order. */
  function alignJiraSummaries(feature: Feature): void {
    const { summaries } = uniqueJiraSummaries(feature);
    const byTag = new Map(summaries.map(({ tag, stories }) => [tag, stories]));
    const tagLines = new Map<number, Feature['tags'][number][]>();
    for (const tag of feature.tags) {
      const line = tag.location.line - 1;
      const tags = tagLines.get(line) ?? [];
      tags.push(tag);
      tagLines.set(line, tags);
    }
    const limit = validPadding(options.jiraStoryLineLength) && options.jiraStoryLineLength >= 8
      ? options.jiraStoryLineLength : 120;
    for (const [line, tags] of tagLines) {
      if (!tags.some((tag) => byTag.has(tag))) continue;
      const prefix = edits.get(line)?.match(/^[ \t]*/)?.[0] ?? '';
      const last = tags[tags.length - 1];
      const suffix = lines[line].slice((last.location.column ?? 1) - 1 + last.name.length);
      const parts = tags.flatMap((tag) => byTag.has(tag) ? wrapJiraStories(byTag.get(tag)!, limit - prefix.length) : [tag.name]);
      if (!parts.length && !suffix.trim()) {
        removed.add(line);
        continue;
      }
      const joined = prefix + parts.join(' ') + suffix;
      const wrapped = joined.length > limit && parts.length > 1;
      const newline = separated[line * 2 + 1] ?? '\n';
      if (wrapped || parts.join(' ') !== tags.map((tag) => tag.name).join(' ')) {
        edits.set(line, wrapped ? parts.map((tag) => prefix + tag).join(newline) + suffix : joined);
      }
    }
  }

  /** Ignore malformed or impractically large settings values. */
  function validPadding(value: unknown): value is number {
    return typeof value === 'number' && Number.isInteger(value) && value >= 0 && value <= 1000;
  }

  /** Resolve literal dialect keywords first, then their canonical settings names. */
  function padding(keyword: string, canonical: string, fallback: string): string {
    const count = paddings.get(keyword.trim().toLowerCase()) ?? paddings.get(canonical);
    return count === undefined ? fallback : symbol.repeat(count);
  }

  /** Set the indentation of a structural line without changing its content. */
  function reindent(line: number, prefix: string): void {
    edits.set(line, prefix + withoutIndent(lines[line]));
  }

  /** Align columns within one table, retaining their raw Gherkin escapes. */
  function alignTable(rows: readonly TableRow[], fallback: string): void {
    const prefix = validPadding(options.tablePadding) ? symbol.repeat(options.tablePadding) : fallback;
    const raw = rows.map((row) => rawCells(lines[row.location.line - 1]));
    if (!raw.length || raw.some((cells, index) => cells?.length !== rows[index].cells.length)) {
      return;
    }
    const widths = Array<number>(rows[0].cells.length).fill(0);
    for (const cells of raw) {
      cells?.forEach((cell, index) => {
        widths[index] = Math.max(widths[index], Array.from(cell).length);
      });
    }
    rows.forEach((row, index) => {
      const cells = raw[index] ?? [];
      const text = cells.map((cell, column) => cell + ' '.repeat(widths[column] - Array.from(cell).length));
      edits.set(row.location.line - 1, prefix + '| ' + text.join(' | ') + ' |');
    });
  }

  /** Shift a doc string with its delimiters while preserving the indentation of its decoded content. */
  function alignDocString(docString: NonNullable<Step['docString']>, prefix: string): void {
    const start = docString.location.line - 1;
    let finish = start + 1;
    while (finish < lines.length && !lines[finish].trimStart().startsWith(docString.delimiter)) {
      finish++;
    }
    if (finish === lines.length) {
      return;
    }
    const originalIndent = lines[start].length - withoutIndent(lines[start]).length;
    reindent(start, prefix);
    reindent(finish, prefix);
    for (let line = start + 1; line < finish; line++) {
      protectedLines.add(line);
      if (lines[line].length) {
        const leading = lines[line].length - withoutIndent(lines[line]).length;
        edits.set(line, prefix + lines[line].slice(Math.min(originalIndent, leading)));
      }
    }
  }

  /** Format Toolium action headings while preserving their execution text and internal spacing. */
  function alignActionHeadings(feature: Feature): void {
    const child = feature.children[0];
    const first = child?.background ?? child?.rule ?? child?.scenario;
    let end = first ? (('tags' in first ? first.tags[0] : undefined) ?? first).location.line - 1 : lines.length;
    while (end > feature.location.line && !lines[end - 1].trim()) end--;
    let inActions = false;
    let quote: string | undefined;
    for (let line = feature.location.line; line < end; line++) {
      const text = lines[line].trim();
      if (quote) {
        if (text.endsWith(quote)) quote = undefined;
      } else if (isTooliumActionHeading(text)) {
        inActions = true;
        reindent(line, padding(text.replace(/\s*:\s*$/, ''), 'actions', lines[line].match(/^[ \t]*/)?.[0] ?? ''));
      } else if (inActions) {
        quote = /^(?:"""|''')/.exec(text)?.[0];
      }
      if (inActions) protectedLines.add(line);
    }
  }

  /** Keep one separator before a section and its leading tags or contiguous comments. */
  function separateSection(section: Scenario | Examples): void {
    let start = (section.tags[0] ?? section).location.line - 1;
    while (start > 0 && /^\s*#/.test(lines[start - 1])) start--;
    let separator = start - 1;
    if (!/^[ \t]*$/.test(lines[separator])) {
      insertBlankBefore.add(start);
      return;
    }
    edits.set(separator, '');
    while (--separator >= 0 && /^[ \t]*$/.test(lines[separator])) {
      removed.add(separator);
    }
  }

  /** Visit a Gherkin section and assign depths to its headings, tags, steps, and arguments. */
  function visit(section: Section, fallback: string): void {
    const keyword = 'language' in section ? 'feature' : 'children' in section ? 'rule'
      : 'examples' in section ? (dialect.scenarioOutline.includes(section.keyword) ? 'scenario outline' : 'scenario')
      : 'steps' in section ? 'background' : 'examples';
    const prefix = padding(section.keyword, keyword, fallback);
    reindent(section.location.line - 1, prefix);
    if ('tags' in section) {
      section.tags.forEach((tag) => reindent(tag.location.line - 1, prefix));
    }
    if ('children' in section) {
      let previousScenario = false;
      for (const child of section.children) {
        if (previousScenario && child.scenario) separateSection(child.scenario);
        previousScenario = !!child.scenario;
        const nested = child.scenario ?? child.background ?? ('rule' in child ? child.rule : undefined);
        if (nested) {
          visit(nested, prefix + indent);
        }
      }
    } else if ('steps' in section) {
      for (const step of section.steps) {
        const canonical = step.keyword.trim() === '*' ? undefined
          : stepKeywords.find((keyword) => dialect[keyword].includes(step.keyword));
        const stepPrefix = padding(step.keyword, canonical ?? '', prefix + indent);
        reindent(step.location.line - 1, stepPrefix);
        if (step.dataTable) {
          alignTable(step.dataTable.rows, stepPrefix + indent);
        }
        if (step.docString) {
          alignDocString(step.docString, stepPrefix + indent);
        }
      }
      if ('examples' in section) {
        const [firstExamples] = section.examples;
        if (section.steps.length && firstExamples) separateSection(firstExamples);
        section.examples.forEach((examples) => visit(examples, prefix + indent));
      }
    } else if (section.tableHeader) {
      alignTable([section.tableHeader, ...section.tableBody], prefix + indent);
    }
  }

  visit(document.feature, '');
  alignJiraSummaries(document.feature);
  alignActionHeadings(document.feature);
  // Keep the newline after the last content line and strip all subsequent blank lines.
  for (let line = lines.length - 1; line > 0 && /^[ \t]*$/.test(lines[line]); line--) {
    if (line < lines.length - 1 || lines[line].length) removed.add(line);
  }
  if (options.consecutiveBlankLinesToOne) {
    let previousBlank = false;
    // The final split entry may represent the existing final newline rather than a physical line.
    for (let line = 0; line + 1 < lines.length; line++) {
      // Section separators already chose which empty line to keep.
      if (removed.has(line)) continue;
      const blank = !protectedLines.has(line) && /^[ \t]*$/.test(lines[line]);
      if (blank && previousBlank) removed.add(line);
      previousBlank = blank;
    }
  }
  const changes: FeatureLineEdit[] = [...edits].filter(([line, text]) =>
    lines[line] !== text && !removed.has(line) && !insertBlankBefore.has(line))
    .map(([line, text]) => ({ line, text }));
  for (const line of removed) changes.push({ line, text: '', deleteLine: true });
  for (const line of insertBlankBefore) changes.push({ line, text: edits.get(line) ?? lines[line], insertBlankBefore: true });
  if (!changes.length) {
    return [];
  }
  for (const { line, text, deleteLine, insertBlankBefore } of changes) {
    separated[line * 2] = insertBlankBefore ? separated[line * 2 - 1] + text : text;
    if (deleteLine) separated[line * 2 + 1] = '';
  }
  // Reparse before requesting edits so unfamiliar syntax cannot silently change the feature's meaning.
  const formatted = parseFeature(separated.join('')).document;
  const collapse = options.consecutiveBlankLinesToOne === true;
  if (!formatted || semanticDocument(document, collapse) !== semanticDocument(formatted, collapse)) {
    return [];
  }
  return changes.sort((a, b) => a.line - b.line);
}
