import { AstBuilder, dialects, Errors, GherkinClassicTokenMatcher, Parser } from '@cucumber/gherkin';

type Feature = NonNullable<ReturnType<ReturnType<typeof makeParser>['parse']>['feature']>;
type FeatureChild = Feature['children'][number];
type Rule = NonNullable<FeatureChild['rule']>;
type Scenario = NonNullable<FeatureChild['scenario']>;
type Background = NonNullable<FeatureChild['background']>;
type Section = Feature | Rule | Scenario | NonNullable<FeatureChild['background']> | Scenario['examples'][number];

export interface StepQuery {
  kind: 'given' | 'when' | 'then' | 'step';
  text: string;
}

interface StepCompletionContext {
  kind: StepQuery['kind'];
  prefix: string;
  start: number;
  separator: string;
}

const actionHeading = /^Actions (?:Before the Feature|After the Feature|Before Each Scenario|After Each Scenario)\s*:\s*$/i;
const actionStep = /^(?:Setup|Check|Given|When|Then|And|But)\s+(.+)$/;

/** Recognize a Toolium action block heading in feature description text. */
export function isTooliumActionHeading(text: string): boolean {
  return actionHeading.test(text.trim());
}

/** Identify the step body being edited, including an otherwise incomplete keyword line. */
export function stepCompletionContext(source: string, line: number, column: number): StepCompletionContext | undefined {
  const lines = source.split(/\r\n|\r|\n/);
  const current = lines[line];
  const indent = current.length - current.trimStart().length;
  const text = current.slice(indent);
  const firstContent = lines.findIndex((entry) => entry.trim() && !entry.trimStart().startsWith('#'));
  const leadingComments = firstContent < 0 ? lines : lines.slice(0, firstContent);
  const dialectName = /^\s*#\s*language\s*:\s*([\w-]+)\s*$/m.exec(leadingComments.join('\n'))?.[1] ?? 'en';
  const dialect = dialects[dialectName];
  if (!dialect) {
    return;
  }
  const keywords = [...new Set([...dialect.given, ...dialect.when, ...dialect.then, ...dialect.and, ...dialect.but,
    'Setup ', 'Check '])].sort((a, b) => b.length - a.length);
  const keyword = keywords.find((candidate) => text.startsWith(candidate) || text === candidate.trimEnd());
  if (!keyword) {
    return;
  }
  const head = keyword.trimEnd();
  const start = indent + head.length + (/^[ \t]*/.exec(text.slice(head.length))?.[0].length ?? 0);
  if (column < start) {
    return;
  }
  const separator = keyword !== head && start === indent + head.length ? ' ' : '';

  // Parse through the current line so unrelated unfinished blocks below it do not suppress suggestions.
  lines[line] = current.slice(0, start) + separator + 'step completion probe';
  const probe = lines.slice(0, line + 1).join('\n');
  const feature = parseFeature(probe).document?.feature;
  if (!feature) {
    return;
  }
  const query = stepQueries(feature, line)[0] ?? actionStepQuery(feature, probe, line)[0];
  if (query) {
    return { kind: query.kind, prefix: current.slice(start, column), start, separator };
  }
}

export interface FeatureStep {
  line: number;
  column: number;
  queries: StepQuery[];
  checkable: boolean;
  missingColumns: string[];
}

/** Collect steps in Toolium action blocks, excluding their tables and doc strings. */
export function actionSteps(feature: Feature, source: string, selectedLine?: number): FeatureStep[] {
  const firstChild = feature.children[0];
  const firstSection = firstChild?.background ?? firstChild?.rule ?? firstChild?.scenario;
  if (selectedLine !== undefined && firstSection && selectedLine >= firstLine(firstSection)) {
    return [];
  }

  const lines = source.split(/\r\n|\r|\n/);
  const stop = Math.min(firstSection ? firstLine(firstSection) : lines.length, (selectedLine ?? lines.length) + 1);
  const steps: FeatureStep[] = [];
  let inActions = false;
  let quote = '';
  for (let index = feature.location.line; index < stop; index++) {
    const text = lines[index].trim();
    if (quote) {
      if (text.endsWith(quote)) {
        quote = '';
      }
    } else if (isTooliumActionHeading(text)) {
      inActions = true;
    } else if (inActions && text && !text.startsWith('#') && !text.startsWith('|')) {
      if (text.startsWith('"""') || text.startsWith("'''")) {
        quote = text.slice(0, 3);
        continue;
      }
      const match = actionStep.exec(text);
      if (!match) {
        inActions = false;
      } else if (selectedLine === undefined || index === selectedLine) {
        // Toolium submits each action independently as a Given step.
        steps.push({
          line: index, column: lines[index].indexOf(text), queries: [{ kind: 'given', text: match[1] }],
          checkable: true, missingColumns: []
        });
      }
    }
  }
  return steps;
}

/** Resolve the Toolium action at a specific source line. */
export function actionStepQuery(feature: Feature, source: string, line: number): StepQuery[] {
  return actionSteps(feature, source, line)[0]?.queries ?? [];
}

/** Parse an execute_steps literal as an English Gherkin scenario and look up its selected line. */
export function snippetStepQueries(text: string, line: number): StepQuery[] {
  const feature = parseFeature(`Feature: Steps\nScenario: Inline steps\n${text}`).document?.feature;
  const scenario = feature?.children[0]?.scenario;
  if (!feature || feature.children.length !== 1 || !scenario || scenario.description || scenario.examples.length) {
    return [];
  }
  return stepQueries(feature, line + 2).filter((query) => query.kind !== 'step');
}

/** Resolve a primary keyword, a Behave wildcard, or a conjunction's inherited kind. */
function stepKind(step: Scenario['steps'][number], previous: StepQuery['kind'], background: StepQuery['kind']): StepQuery['kind'] {
  switch (step.keywordType) {
    case 'Context': return 'given';
    case 'Action': return 'when';
    case 'Outcome': return 'then';
    case 'Conjunction': return previous === 'step' ? background : previous;
    default: return step.keyword.trim() === '*' && previous === 'step' ? 'given' : previous;
  }
}

/** Collect step positions and expand scenario outlines using their Examples rows. */
export function featureSteps(feature: Feature, selectedLine?: number): FeatureStep[] {
  const outlines = dialects[feature.language].scenarioOutline;
  const result: FeatureStep[] = [];

  /** Visit steps in source order while preserving the effective keyword across conjunctions. */
  function visit(children: Feature['children'] | Rule['children'], inherited: StepQuery['kind']): boolean {
    let background = inherited;
    for (const child of children) {
      const section = child.scenario ?? child.background;
      if (!section) {
        if ('rule' in child && child.rule && visit(child.rule.children, background)) {
          return true;
        }
        continue;
      }

      const outline = 'examples' in section && outlines.includes(section.keyword);
      let kind: StepQuery['kind'] = 'step';
      for (const step of section.steps) {
        kind = stepKind(step, kind, background);
        const line = step.location.line - 1;
        if (selectedLine !== undefined && line !== selectedLine) {
          continue;
        }

        const texts = new Set<string>();
        const missingColumns = new Set<string>();
        let hasRows = false;
        if (outline) {
          const fields = [
            step.text, step.docString?.content ?? '',
            ...(step.dataTable?.rows.flatMap((row) => row.cells.map((cell) => cell.value)) ?? [])
          ];
          const names = fields.flatMap((text) => [...text.matchAll(/<([^<>]+)>/g)].map((match) => match[1]));
          for (const examples of section.examples) {
            const headers = examples.tableHeader?.cells ?? [];
            const available = new Set(headers.map((cell) => cell.value));
            if (examples.tableHeader) {
              names.filter((name) => !available.has(name)).forEach((name) => missingColumns.add(name));
            }
            for (const row of examples.tableBody) {
              hasRows = true;
              const values = new Map(headers.map((cell, index) => [cell.value, row.cells[index]?.value]));
              texts.add(step.text.replace(/<([^<>]+)>/g, (token, name) => values.get(name) ?? token));
            }
          }
        }
        if (!texts.size) {
          texts.add(step.text);
        }
        result.push({
          line, column: (step.location.column ?? 1) - 1,
          queries: [...texts].map((text) => ({ kind, text })),
          checkable: kind !== 'step' && (!outline || hasRows) && !missingColumns.size,
          missingColumns: [...missingColumns]
        });
        if (selectedLine !== undefined) {
          return true;
        }
      }
      if (child.background?.steps.length) {
        background = kind;
      }
    }
    return false;
  }

  visit(feature.children, 'step');
  return result;
}

/** Return the lookup queries for the step at one source line. */
export function stepQueries(feature: Feature, line: number): StepQuery[] {
  return featureSteps(feature, line)[0]?.queries ?? [];
}

interface FeatureTag {
  name: string;
  line: number;
  column: number;
  originLine: number;
}

/** Collect the distinct concrete Jira stories explicitly referenced by the feature. */
function referencedJiraStories(feature: Feature): Set<string> {
  const stories = new Set<string>();

  /** Read concrete acceptance tags declared on this section and its descendants. */
  function collect(section: Section): void {
    if ('tags' in section) {
      for (const tag of section.tags) {
        const match = /^@jira\.ac\.([A-Z][A-Z0-9_]*-\d+)#AC\d+(?:,AC\d+)*$/i.exec(tag.name);
        if (match) {
          stories.add(match[1].toUpperCase());
        }
      }
    }
    if ('children' in section) {
      for (const child of section.children) {
        const nested = child.scenario ?? ('rule' in child ? child.rule : undefined);
        if (nested) {
          collect(nested);
        }
      }
    } else if ('examples' in section) {
      section.examples.forEach(collect);
    }
  }

  collect(feature);
  return stories;
}

/** Prepare a text edit for an existing summary tag or an insertion at the feature header. */
function summaryEdit(anchor: Feature['tags'][number] | Feature, length: number, text: string) {
  return {
    line: anchor.location.line - 1,
    column: (anchor.location.column ?? 1) - 1,
    length,
    text
  };
}

/** Drop repeated Jira IDs across feature-level summary tags, retaining their first spelling and position. */
export function uniqueJiraSummaries(feature: Feature, referenced?: ReadonlySet<string>) {
  const seen = new Set<string>();
  const duplicates = new Set<string>();
  const jiraId = /^[A-Z][A-Z0-9_]*-\d+$/i;
  const summaries = feature.tags.filter((tag) => tag.name.startsWith('@US.')).map((tag) => {
    const stories = tag.name.slice(4).split(':').flatMap((story) => {
      // Only migrate comma-separated lists when every member is a concrete Jira ID.
      const entries = story.split(',');
      return entries.every((entry) => jiraId.test(entry)) ? entries : [story];
    }).filter((story) => {
      const key = story.toUpperCase();
      if (!key || (referenced && !referenced.has(key))) return false;
      if (seen.has(key) && jiraId.test(key)) {
        duplicates.add(key);
        return false;
      }
      seen.add(key);
      return true;
    });
    return { tag, stories };
  });
  return { summaries, seen, duplicates: [...duplicates] };
}

/** Convert changed summaries to edits and remove tags with no remaining story IDs. */
function jiraSummaryEdits(summaries: ReturnType<typeof uniqueJiraSummaries>['summaries']) {
  return summaries.flatMap(({ tag, stories }) => {
    const text = stories.length ? '@US.' + stories.join(':') : '';
    return text === tag.name ? [] : [summaryEdit(tag, tag.name.length, text)];
  });
}

/** Add missing IDs and remove duplicates while preserving existing distinct stories. */
export function jiraStorySummary(feature: Feature) {
  const { summaries, seen, duplicates } = uniqueJiraSummaries(feature);
  const missing = [...referencedJiraStories(feature)].filter((story) => !seen.has(story));
  if (!missing.length && !duplicates.length) return;
  if (!summaries.length) {
    return { missing, duplicates, edits: [summaryEdit(feature.tags[0] ?? feature, 0, '@US.' + missing.join(':'))] };
  }
  summaries[0].stories.push(...missing);
  return { missing, duplicates, edits: jiraSummaryEdits(summaries) };
}

/** Remove unreferenced and duplicate Jira keys without adding any keys. */
export function jiraStoryCleanup(feature: Feature) {
  return jiraSummaryEdits(uniqueJiraSummaries(feature, referencedJiraStories(feature)).summaries);
}

export interface FeatureIssue {
  line: number;
  column: number;
  length?: number;
  message: string;
}

export interface FeatureSection {
  name: string;
  keyword: string;
  line: number;
  column: number;
  startLine: number;
  endLine: number;
  tags: readonly FeatureTag[];
  tagIssues: FeatureIssue[];
  children: FeatureSection[];
}

/** Create a parser with fresh matcher state and document-local node IDs. */
function makeParser() {
  let id = 0;
  return new Parser(new AstBuilder(() => String(id++)), new GherkinClassicTokenMatcher());
}

/** Parse a Gherkin document and return syntax issues at zero-based positions. */
export function parseFeature(source: string): {
  document: ReturnType<ReturnType<typeof makeParser>['parse']> | undefined;
  issues: FeatureIssue[];
} {
  const parser = makeParser();
  try {
    return { document: parser.parse(source), issues: [] };
  } catch (error) {
    if (!(error instanceof Errors.GherkinException)) {
      throw error;
    }

    const errors = error instanceof Errors.CompositeParserException ? error.errors : [error];
    const issues = errors.map((entry) => {
      const location = entry instanceof Errors.GherkinException ? entry.location : undefined;
      return {
        line: (location?.line ?? 1) - 1,
        column: (location?.column ?? 1) - 1,
        message: entry.message.replace(/^\(-?\d+:-?\d+\): /, '')
      };
    });
    return { document: undefined, issues };
  }
}

/** Return the first line of a section, including any leading tags. */
function firstLine(section: Section): number {
  const tag = 'tags' in section ? section.tags[0] : undefined;
  return (tag ?? section).location.line - 1;
}

/** Build the section hierarchy with editor ranges, effective tags, and tag diagnostics. */
export function featureSections(feature: Feature, lines: readonly string[]): FeatureSection[] {
  // Both scenario forms share an AST node type. The dialect distinguishes them even before Examples is added.
  const outlineKeywords = dialects[feature.language].scenarioOutline;

  /** Build sibling sections within their parent range and pass inherited tags to descendants. */
  function build(sections: readonly Section[], end: number, inherited: readonly FeatureTag[]): FeatureSection[] {
    return sections.map((section, index) => {
      const next = sections[index + 1];
      const line = section.location.line - 1;
      // End before the next sibling's tags so folding preserves its full declaration.
      let endLine = next ? firstLine(next) - 1 : end;
      while (endLine > line && !lines[endLine].trim()) {
        endLine--;
      }

      let children: readonly Section[] = [];
      if ('children' in section) {
        children = section.children.flatMap((child) => [
          ...('rule' in child && child.rule ? [child.rule] : []),
          ...(child.background ? [child.background] : []),
          ...(child.scenario ? [child.scenario] : [])
        ]);
      } else if ('examples' in section) {
        children = section.examples;
      }

      const ownTags = 'tags' in section ? section.tags.map((tag) => ({
        name: tag.name,
        line: tag.location.line - 1,
        column: (tag.location.column ?? 1) - 1,
        originLine: line
      })) : [];
      // Inherit only from ancestors so an Examples tag applies to its own block.
      const tags = 'tags' in section ? [...inherited, ...ownTags] : [];
      const tagIssues = 'examples' in section && !outlineKeywords.includes(section.keyword)
        ? ownTags.filter((tag) => /<[^<>\s]+>/.test(tag.name)).map((tag) => ({
          line: tag.line,
          column: tag.column,
          length: tag.name.length,
          message: 'Tags with <placeholders> require a Scenario Outline.'
        }))
        : [];

      return {
        name: section.name,
        keyword: section.keyword,
        line,
        column: (section.location.column ?? 1) - 1,
        startLine: firstLine(section),
        endLine,
        tags,
        tagIssues,
        children: build(children, endLine, tags)
      };
    });
  }

  return build([feature], lines.length - 1, []);
}

/** Find the scenario that owns a zero-based editor line, including its Examples blocks. */
export function scenarioAtLine(
  sections: readonly FeatureSection[], language: string, line: number
): FeatureSection | undefined {
  const section = sections.find(({ startLine, endLine }) => startLine <= line && line <= endLine);
  if (!section) {
    return;
  }
  if (isScenarioSection(section, language)) {
    return section;
  }
  return scenarioAtLine(section.children, language, line);
}

/** Identify regular scenarios and outlines using the feature's Gherkin dialect. */
export function isScenarioSection(section: FeatureSection, language: string): boolean {
  const dialect = dialects[language];
  return !!dialect && (dialect.scenario.includes(section.keyword) || dialect.scenarioOutline.includes(section.keyword));
}
