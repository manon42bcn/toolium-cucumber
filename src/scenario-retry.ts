import type { Scenario } from './scenario-results';

// Behave accepts options before and after the positional paths. Never leave a
// directory or another feature in the command when selecting a single row.
const valueOptions = new Set([
  '-f', '--format', '-o', '--outfile', '-t', '--tags', '-n', '--name', '-D', '--define',
  '-i', '--include', '-e', '--exclude', '--lang', '--lang-help', '--stage', '--jobs', '--parallel', '-j', '-r', '--runner',
  '--logging-level', '--logging-format', '--logging-datefmt', '--logging-filter', '--junit-directory'
]);

/** Replace all original paths while retaining the resolved profile and formatter arguments. */
export function retryArguments(args: string[], selected: readonly Scenario[]): string[] {
  if (!selected.length) throw new Error('No scenarios selected.');
  const targets = selected.map(({ location }) => {
    if (!location) throw new Error('Missing scenario location.');
    return `${location.file}:${location.line}`;
  });
  const result: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === '--') break;
    if (!arg.startsWith('-')) continue;
    result.push(arg);
    if (valueOptions.has(arg)) {
      if (++i === args.length) throw new Error(`Missing value for ${arg}.`);
      result.push(args[i]);
    }
  }
  return [...result, ...targets];
}

/** Formatter IDs restart at each launch. Keep the original IDs and display order. */
export function mergeRetryResults(previous: readonly Scenario[], selected: readonly Scenario[],
  incoming: readonly Scenario[]): Scenario[] {
  const updates = new Map(incoming.filter(s => s.location).map(s => [locationKey(s), s]));
  const targets = new Set(selected);
  return previous.map(original => {
    const update = targets.has(original) && updates.get(locationKey(original));
    return update ? { ...update, id: original.id } : original;
  });
}

function locationKey(scenario: Scenario): string {
  return JSON.stringify([scenario.location?.file, scenario.location?.line]);
}
