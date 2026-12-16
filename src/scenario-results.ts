import { isAbsolute } from 'node:path';

interface SourceLocation {
  file: string;
  line: number;
}

interface Result {
  status: string;
  duration?: number;
  error?: string;
}

interface Step {
  name: string;
  location?: SourceLocation;
  running?: boolean;
  result?: Result;
}

export interface Scenario {
  id: number;
  name: string;
  location?: SourceLocation;
  feature?: string;
  example?: { name: string; location: SourceLocation; rowLine: number };
  result?: Result;
  steps: Map<number, Step>;
}

export type RunState = 'running' | 'finished' | 'cancelled' | 'interrupted';

export interface ViewActions {
  nonce: string;
  viewId?: string;
  terminal: boolean;
  retries?: Scenario[];
  locations: SourceLocation[];
}

/** Accept only absolute feature paths and one-based line numbers from the formatter. */
function sourceLocation(value: unknown): SourceLocation | undefined {
  if (value && typeof value === 'object' && 'file' in value && 'line' in value
    && typeof value.file === 'string' && isAbsolute(value.file) && /\.feature$/i.test(value.file)
    && typeof value.line === 'number' && Number.isSafeInteger(value.line) && value.line > 0) {
    return { file: value.file, line: value.line };
  }
}

/** Read a version-one report, ignoring a partial last record while Behave is writing. */
export function readScenarioResults(source: string, allowPartial = false): { complete: boolean; scenarios: Scenario[] } {
  const completeLines = allowPartial ? source.slice(0, source.lastIndexOf('\n') + 1) : source;
  const lines = completeLines.trim().split(/\r?\n/);
  const events = lines.map((line) => JSON.parse(line));
  const complete = events.at(-1)?.event === 'runFinished';
  if (events[0]?.event !== 'runStarted' || events[0].version !== 1
    || (!allowPartial && !complete)) {
    throw new Error('The Behave results file is incomplete or uses an unsupported format.');
  }

  const scenarios = new Map<number, Scenario>();
  let feature: string | undefined;
  for (const event of events) {
    if (!event || typeof event !== 'object') {
      throw new Error('The Behave results file contains an invalid event.');
    }
    const scenario = scenarios.get(event.scenarioId);
    switch (event.event) {
      case 'feature':
        feature = event.name;
        break;
      case 'scenarioStarted':
        scenarios.set(event.scenarioId, {
          id: event.scenarioId, name: event.name, example: event.example,
          location: sourceLocation(event.location), feature, steps: new Map()
        });
        break;
      case 'step':
        scenario?.steps.set(event.stepId, { name: `${event.keyword} ${event.name}`, location: sourceLocation(event.location) });
        break;
      case 'stepStarted': {
        const step = scenario?.steps.get(event.stepId);
        if (step) {
          step.running = true;
        }
        break;
      }
      case 'stepFinished': {
        const step = scenario?.steps.get(event.stepId);
        if (step) {
          step.running = false;
          step.result = event;
        }
        break;
      }
      case 'scenarioFinished':
        if (scenario) {
          scenario.result = event;
        }
        break;
    }
  }
  return { complete, scenarios: [...scenarios.values()] };
}

/** Escape report text before placing it in the webview. */
function escapeHtml(value: unknown): string {
  return String(value ?? '').replaceAll('&', '&amp;').replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;').replaceAll('"', '&quot;').replaceAll("'", '&#39;');
}

/** Map Behave statuses to display categories while preserving the original status label. */
function category(result?: Result): 'passed' | 'failed' | 'skipped' | 'pending' {
  switch (result?.status) {
    case 'passed':
      return 'passed';
    case 'skipped':
      return 'skipped';
    case 'undefined':
    case 'pending':
    case 'failed':
    case 'error':
    case 'hook_error':
    case 'cleanup_error':
      return 'failed';
    default:
      return 'pending';
  }
}

/** Format an accessible status marker and elapsed time. */
function status(result?: Result): string {
  const kind = category(result);
  const active = result?.status === 'running';
  const icon = active ? '▶' : { passed: '✓', failed: '✕', skipped: '–', pending: '○' }[kind];
  const label = typeof result?.status === 'string' ? result.status.replaceAll('_', ' ') : 'No result';
  const seconds = result?.duration;
  const duration = typeof seconds === 'number' && Number.isFinite(seconds)
    ? `<span class="time">${seconds.toFixed(2)} s</span>` : '';
  return `<span class="status ${active ? 'running' : kind}" title="${escapeHtml(label)}" aria-label="${escapeHtml(label)}">${icon}</span>${duration}`;
}

/** Render the first error line as a summary and keep the full error available on expansion. */
function errorDetail(key: string, result?: Result): string {
  if (typeof result?.error !== 'string' || !result.error.trim()) {
    return '';
  }
  return `<details class="error" data-detail="${key}"><summary>${escapeHtml(result.error.trim().split(/\r?\n/, 1)[0])}</summary>
    <pre>${escapeHtml(result.error)}</pre></details>`;
}

/** Register a source action for a validated location in the current report. */
function sourceButton(actions: ViewActions | undefined, location: SourceLocation | undefined,
  label: string, titleLink = false): string {
  if (!actions || !location) {
    return '';
  }
  const index = actions.locations.push(location) - 1;
  return `<button type="button"${titleLink ? ' class="source-title" title="Open in feature file"' : ''}
    data-location="${index}">${escapeHtml(label)}</button>`;
}

/** Include failures already reported by a step while its scenario is still running. */
function hasFailure(scenario: Scenario): boolean {
  return category(scenario.result) === 'failed'
    || [...scenario.steps.values()].some((step) => category(step.result) === 'failed');
}

/** Render a scenario or Examples row with its emitted steps in source order. */
function scenarioDetails(scenario: Scenario, state: RunState, actions?: ViewActions): string {
  const key = `scenario-${escapeHtml(scenario.id)}`;
  const hasFailedStep = [...scenario.steps.values()].some((step) => category(step.result) === 'failed');
  const scenarioFailure = category(scenario.result) === 'failed' && (!hasFailedStep || !!scenario.result?.error);
  const title = sourceButton(actions, scenario.location, scenario.name, true) || `<span>${escapeHtml(scenario.name)}</span>`;
  const retry = actions?.retries && scenario.location
    ? `<button type="button" data-retry="${actions.retries.push(scenario) - 1}" aria-label="Retry ${escapeHtml(scenario.name)}"${state === 'running' ? ' disabled' : ''}>↻ Retry</button>`
    : '';
  const steps = [...scenario.steps].map(([id, step]) => {
    const stepKey = `${key}-step-${escapeHtml(id)}`;
    const failed = category(step.result) === 'failed';
    return `<li data-anchor="${stepKey}"${failed ? ' data-failure tabindex="-1"' : ''}>
      <div class="entry">${status(step.result ?? (step.running && state === 'running' ? { status: 'running' } : undefined))}<span>${escapeHtml(step.name)}</span></div>
      ${errorDetail(stepKey + '-error', step.result)}${failed ? sourceButton(actions, step.location, 'Go to Step') : ''}</li>`;
  }).join('');
  const row = scenario.example ? `<span class="meta">Examples line ${escapeHtml(scenario.example.rowLine)}</span>` : '';
  const expanded = !scenario.example || category(scenario.result) === 'failed' || (state === 'running' && !scenario.result);
  return `<details class="scenario" data-detail="${key}"${expanded ? ' open' : ''}${hasFailure(scenario) ? ' data-has-failure' : ''}>
    <summary data-anchor="${key}"${scenarioFailure ? ' data-failure' : ''}><span class="entry">${status(scenario.result)}${title}${row}${retry}</span></summary>
    ${errorDetail(key + '-error', scenario.result)}
    ${scenario.result?.error && category(scenario.result) === 'failed' ? sourceButton(actions, scenario.location, 'Go to Scenario') : ''}
    ${steps ? `<ol>${steps}</ol>` : ''}
  </details>`;
}

/** Render a report snapshot and populate the action locations for that render. */
export function scenarioResultsHtml(scenarios: readonly Scenario[], state: RunState = 'finished', actions?: ViewActions): string {
  const groups = new Map<string | Scenario, Scenario[]>();
  for (const scenario of scenarios) {
    const key = scenario.example
      ? JSON.stringify([scenario.example.location.file, scenario.example.location.line])
      : scenario;
    const group = groups.get(key);
    if (group) {
      group.push(scenario);
    } else {
      groups.set(key, [scenario]);
    }
  }
  const counts = { passed: 0, failed: 0, skipped: 0, pending: 0 };
  for (const scenario of scenarios) {
    counts[category(scenario.result)]++;
  }
  const stats = Object.entries(counts).filter(([, count]) => count)
    .map(([kind, count]) => `<span class="${kind}">${count} ${kind}</span>`).join(' · ');
  const content = [...groups.values()].map((group) => {
    const { example, feature } = group[0];
    const outlineTitle = example
      ? sourceButton(actions, sourceLocation(example.location), example.name, true) || escapeHtml(example.name)
      : '';
    return `<section${group.some(hasFailure) ? ' data-has-failure' : ''}>${feature ? `<p class="meta">${escapeHtml(feature)}</p>` : ''}
      ${example ? `<h2>${outlineTitle}</h2>` : ''}${group.map((scenario) => scenarioDetails(scenario, state, actions)).join('')}</section>`;
  }).join('');
  const runLabel = { running: 'Running', finished: 'Finished', cancelled: 'Cancelled', interrupted: 'Interrupted' }[state];

  return `<!doctype html>
  <html lang="en"><head><meta charset="utf-8">
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'${actions ? `; script-src 'nonce-${actions.nonce}'` : ''}">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>Scenario Results</title>
  <style>
    body { margin: 0; padding: 1.5rem; color: var(--vscode-editor-foreground); background: var(--vscode-editor-background); }
    header { display: flex; align-items: baseline; justify-content: space-between; flex-wrap: wrap; gap: .5rem 1rem; }
    h1 { font-size: 1.4em; margin: 0; } h2 { font-size: 1.15em; margin: .25rem 0 .65rem; }
    section { margin-top: 1.25rem; } .meta, .time { color: var(--vscode-descriptionForeground); }
    .meta { margin: 0; } .time { font-variant-numeric: tabular-nums; order: 1; margin-left: auto; white-space: nowrap; }
    .scenario { margin: .5rem 0; border: 1px solid var(--vscode-widget-border, var(--vscode-editorGroup-border)); border-radius: 4px; }
    summary { padding: .65rem .75rem; cursor: pointer; overflow-wrap: anywhere; }
    summary:focus-visible { outline: 1px solid var(--vscode-focusBorder); outline-offset: -1px; }
    summary .entry { display: inline-flex; margin-left: .35rem; width: calc(100% - 1.6rem); }
    .entry { display: flex; align-items: baseline; gap: .55rem; overflow-wrap: anywhere; }
    .status { display: inline-block; flex: 0 0 1em; font-weight: bold; }
    .passed { color: var(--vscode-testing-iconPassed, var(--vscode-charts-green)); }
    .failed { color: var(--vscode-testing-iconFailed, var(--vscode-errorForeground)); }
    .running { color: var(--vscode-progressBar-background); }
    .skipped, .pending { color: var(--vscode-descriptionForeground); }
    ol { margin: 0; padding: 0 .75rem .65rem 1.55rem; list-style: none; }
    li { margin: .45rem 0; font-family: var(--vscode-editor-font-family); }
    pre { margin: .45rem .75rem; padding: .65rem; white-space: pre-wrap; overflow-wrap: anywhere; color: var(--vscode-errorForeground); background: var(--vscode-textCodeBlock-background); }
    .error { color: var(--vscode-errorForeground); }
    button { background: transparent; border: 0; padding: .4rem .75rem; color: var(--vscode-textLink-foreground); font: inherit; cursor: pointer; }
    button:hover { text-decoration: underline; }
    [data-retry] { order: 2; margin-left: auto; white-space: nowrap; padding: 0; }
    .source-title { padding: 0; text-align: left; overflow-wrap: anywhere; min-width: 0; }
    button:focus-visible { outline: 1px solid var(--vscode-focusBorder); }
    button[aria-pressed="true"] { color: var(--vscode-button-foreground); background: var(--vscode-button-background); }
    button:disabled { color: var(--vscode-disabledForeground); cursor: default; }
    [data-failure]:focus { outline: 1px solid var(--vscode-focusBorder); }
    .only-failures section:not([data-has-failure]),
    .only-failures .scenario:not([data-has-failure]) { display: none; }
    #no-failures { display: none; }
    .only-failures #no-failures { display: block; }
    .only-failures #empty-report { display: none; }
    .run-status { display: flex; align-items: center; gap: .45rem; }
    .run-spinner {
      width: .75em; height: .75em; border: 2px solid currentColor;
      border-right-color: transparent; border-radius: 50%; animation: run-spin 1s linear infinite;
    }
    @keyframes run-spin { to { transform: rotate(360deg); } }
    @media (prefers-reduced-motion: reduce) { .run-spinner { animation: none; } }
  </style></head><body>
  <header><h1>Scenario Results</h1><div>${stats}</div></header>
  <p class="meta run-status" role="status">${state === 'running' ? '<span class="run-spinner" aria-hidden="true"></span>' : ''}${runLabel}</p>
  ${actions ? `<nav aria-label="Result actions">
    <button type="button" id="only-failures" aria-pressed="false">Only Failures</button>
    <button type="button" id="next-failure"${scenarios.some(hasFailure) ? '' : ' disabled'}>Next Failure</button>
    ${actions.terminal ? '<button type="button" data-terminal>Show Terminal</button>' : ''}
  </nav>` : ''}
  ${scenarios.some(hasFailure) ? '' : '<p id="no-failures">No failures recorded.</p>'}
  ${content || `<p id="empty-report">${state === 'running' ? 'Waiting for scenario results…' : 'No scenario results were recorded.'}</p>`}
  ${actions ? `<script nonce="${actions.nonce}">
    const vscode = acquireVsCodeApi();
    const viewId = ${JSON.stringify(actions.viewId ?? actions.nonce)};
    const previous = vscode.getState();
    const saved = previous?.viewId === viewId ? previous
      : { viewId, disclosure: {}, onlyFailures: false, scroll: 0 };
    const filter = document.getElementById('only-failures');
    const next = document.getElementById('next-failure');
    const anchors = [...document.querySelectorAll('[data-anchor]')];
    const details = [...document.querySelectorAll('[data-detail]')];
    const failures = [...document.querySelectorAll('[data-failure]')];

    /** Restore the current filter and update its accessible state. */
    function updateFilter() {
      document.body.classList.toggle('only-failures', saved.onlyFailures);
      filter.setAttribute('aria-pressed', String(saved.onlyFailures));
    }

    /** Record a visible source row so content changes above it do not move the reader. */
    function saveScroll() {
      const anchor = anchors.find((entry) => {
        const bounds = entry.getBoundingClientRect();
        return bounds.bottom > 0 && bounds.top < window.innerHeight;
      });
      saved.anchor = anchor?.dataset.anchor;
      saved.offset = anchor?.getBoundingClientRect().top;
      saved.scroll = window.scrollY;
      vscode.setState(saved);
    }

    for (const detail of details) {
      const key = detail.dataset.detail;
      if (Object.hasOwn(saved.disclosure, key)) {
        detail.open = saved.disclosure[key];
      }
      // Record explicit user choices. Defaults can still evolve with the running scenario.
      detail.querySelector('summary').addEventListener('click', function rememberDisclosure(event) {
        if (event.target.closest('button')) return;
        saved.disclosure[key] = !detail.open;
        vscode.setState(saved);
      });
    }
    updateFilter();
    const anchor = anchors.find((entry) => entry.dataset.anchor === saved.anchor && entry.getClientRects().length);
    if (anchor) {
      window.scrollTo(0, window.scrollY + anchor.getBoundingClientRect().top - saved.offset);
    } else {
      window.scrollTo(0, saved.scroll);
    }
    window.addEventListener('scroll', saveScroll, { passive: true });

    /** Toggle the failure-only view and persist the choice across live snapshots. */
    filter.addEventListener('click', function toggleFailures() {
      saved.onlyFailures = !saved.onlyFailures;
      updateFilter();
      saveScroll();
    });

    /** Move to the next failed step or scenario error and wrap after the last failure. */
    next.addEventListener('click', function nextFailure() {
      if (!failures.length) return;
      const index = failures.findIndex((entry) => entry.dataset.anchor === saved.failure);
      const failure = failures[(index + 1) % failures.length];
      const scenario = failure.closest('.scenario');
      scenario.open = true;
      saved.disclosure[scenario.dataset.detail] = true;
      saved.failure = failure.dataset.anchor;
      failure.focus({ preventScroll: true });
      failure.scrollIntoView({ block: 'center' });
      saveScroll();
    });

    // Send only the identifier of a button rendered for this report.
    document.addEventListener('click', function handleAction(event) {
      const button = event.target.closest('button');
      if (button?.hasAttribute('data-retry')) {
        event.preventDefault();
        vscode.postMessage({ nonce: '${actions.nonce}', action: 'retry', index: Number(button.dataset.retry) });
        return;
      }
      if (button?.matches('[data-terminal], [data-location]')) {
        // A scenario title sits inside a summary. Jump without toggling its details.
        event.preventDefault();
        vscode.postMessage({ nonce: '${actions.nonce}', action: button.hasAttribute('data-terminal')
          ? 'terminal' : 'location', index: Number(button.dataset.location) });
      }
    });
  </script>` : ''}
  </body></html>`;
}
