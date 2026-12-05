import type { TrialRecord } from '../results/store.js';
import { type Comparison, compare, type RunSummary, splitByVariant, summarize } from './summary.js';

export const pct = (value: number) => `${(value * 100).toFixed(1)}%`;
export const usd = (value: number | null) =>
  value === null ? '—' : `$${value.toFixed(value < 1 ? 4 : 2)}`;
export const seconds = (ms: number | null) => (ms === null ? '—' : `${(ms / 1000).toFixed(1)}s`);
const count = (value: number) => value.toLocaleString('en-US');

function headline(summary: RunSummary): string[] {
  const lines = [
    '| | |',
    '|---|---|',
    `| Pass rate | **${pct(summary.passRate)}** (${summary.passed}/${summary.trials} trials; 95% CI ${pct(summary.interval.low)}–${pct(summary.interval.high)}) |`,
    `| Tasks solved | ${summary.tasksSolved}/${summary.tasks.length} |`,
  ];
  if (summary.passAtK) {
    const consistency = summary.passAllK
      ? ` · pass^${summary.passAllK.k} ${pct(summary.passAllK.value)}`
      : '';
    lines.push(
      `| pass@${summary.passAtK.k} / pass^${summary.passAtK.k} | ${pct(summary.passAtK.value)}${consistency} |`,
    );
  }
  lines.push(
    `| Cost${summary.costEstimated ? ' (estimated)' : ''} | ${usd(summary.costUsd)} total, ${usd(summary.costPerSolvedTaskUsd)} per solved trial |`,
    `| Median agent time | ${seconds(summary.medianDurationMs)} |`,
  );
  if (summary.tokens) {
    lines.push(
      `| Tokens | ${count(summary.tokens.input)} in, ${count(summary.tokens.output)} out, ${count(summary.tokens.cacheRead)} cache read |`,
    );
  }
  if (summary.tampered > 0)
    lines.push(`| Hidden tests edited by the agent | ${summary.tampered} trials |`);
  return lines;
}

/** Repeated tasks get their trial number: "slug-fix #2". */
function trialLabel(records: TrialRecord[], record: TrialRecord): string {
  const repeated = records.filter(
    (other) => other.taskId === record.taskId && other.variant === record.variant,
  ).length;
  return repeated > 1 ? `${record.taskId} #${record.trial}` : record.taskId;
}

function failuresSection(records: TrialRecord[], withVariant: boolean): string[] {
  const failures = records.filter((record) => !record.passed);
  if (failures.length === 0) return [];
  const out = ['', '## Why tasks failed', ''];
  for (const record of failures) {
    const variant = withVariant ? ` (${record.variant})` : '';
    out.push(`- **${trialLabel(records, record)}**${variant}: ${record.summary}`);
  }
  return out;
}

function failureModesSection(summary: RunSummary): string[] {
  const out = ['## Failure modes', '', '| Mode | Trials |', '|---|---|'];
  for (const [mode, n] of Object.entries(summary.byFailureMode).sort((a, b) => b[1] - a[1]))
    out.push(`| ${mode} | ${n} |`);
  return out;
}

/** Several variants in one run: a row each, comparisons with the first, and a task grid. */
function variantsReport(title: string, records: TrialRecord[]): string {
  const byVariant = splitByVariant(records);
  const names = [...byVariant.keys()];
  const [baselineName] = names;
  const baseline = byVariant.get(baselineName as string) as TrialRecord[];
  const out: string[] = [
    `# ${title}`,
    '',
    `${names.length} variants on the same tasks; the first, **${baselineName}**, is the baseline.`,
    '',
    '| Variant | Pass rate | 95% CI | Tasks solved | Cost | Per solved trial | Median time |',
    '|---|---|---|---|---|---|---|',
  ];
  for (const [name, list] of byVariant) {
    const summary = summarize(list);
    out.push(
      `| ${name} | **${pct(summary.passRate)}** (${summary.passed}/${summary.trials}) | ${pct(summary.interval.low)}–${pct(summary.interval.high)} | ${summary.tasksSolved}/${summary.tasks.length} | ${usd(summary.costUsd)}${summary.costEstimated ? ' (est.)' : ''} | ${usd(summary.costPerSolvedTaskUsd)} | ${seconds(summary.medianDurationMs)} |`,
    );
  }
  for (const name of names.slice(1)) {
    const comparison = compare(baseline, byVariant.get(name) as TrialRecord[]);
    out.push('', `## ${name} vs ${baselineName}`, '', `**${comparison.verdict}**`);
    if (comparison.fixed.length > 0) out.push('', `Fixed: ${comparison.fixed.join(', ')}`);
    if (comparison.regressed.length > 0)
      out.push('', `Regressed: ${comparison.regressed.join(', ')}`);
  }

  out.push(
    '',
    '## Tasks',
    '',
    `| Task | ${names.join(' | ')} |`,
    `|---|${names.map(() => '---').join('|')}|`,
  );
  const taskIds = [...new Set(records.map((record) => record.taskId))];
  for (const taskId of taskIds) {
    const cells = names.map((name) => {
      const trials = (byVariant.get(name) ?? []).filter((record) => record.taskId === taskId);
      if (trials.length === 0) return '—';
      const passes = trials.filter((record) => record.passed).length;
      if (trials.length === 1) return passes === 1 ? 'PASS' : `FAIL (${trials[0]?.failureMode})`;
      return `${passes}/${trials.length}`;
    });
    out.push(`| ${taskId} | ${cells.join(' | ')} |`);
  }
  out.push('', ...failureModesSection(summarize(records)));
  out.push(...failuresSection(records, true));
  return `${out.join('\n')}\n`;
}

export function runReport(title: string, records: TrialRecord[], comparison?: Comparison): string {
  if (splitByVariant(records).size > 1) return variantsReport(title, records);
  const summary = summarize(records);
  const out: string[] = [
    `# ${title}`,
    '',
    `Variant: ${records[0]?.variant ?? '—'}`,
    '',
    ...headline(summary),
    '',
    ...failureModesSection(summary),
  ];

  out.push('', '## By category', '', '| Category | Passed | Trials |', '|---|---|---|');
  for (const [category, stats] of Object.entries(summary.byCategory).sort()) {
    out.push(`| ${category} | ${stats.passed} | ${stats.trials} |`);
  }

  out.push(
    '',
    '## Tasks',
    '',
    '| Task | Category | Result | Failure | Time | Cost | Files (fix/extra) |',
    '|---|---|---|---|---|---|---|',
  );
  for (const record of records) {
    const result = record.passed ? 'PASS' : 'FAIL';
    out.push(
      `| ${trialLabel(records, record)} | ${record.category} | ${result} | ${record.passed ? '' : record.failureMode} | ${seconds(record.durationMs)} | ${usd(record.usage.costUsd)} | ${record.scope.touchedGoldFiles}/${record.scope.goldFiles} · +${record.scope.extraFiles} |`,
    );
  }
  out.push(...failuresSection(records, false));

  if (comparison) out.push('', ...compareSection(comparison));
  return `${out.join('\n')}\n`;
}

export function compareSection(comparison: Comparison): string[] {
  const out = ['## Compared with the baseline', '', `**${comparison.verdict}**`, ''];
  out.push(
    '| | Baseline | This run |',
    '|---|---|---|',
    `| Pass rate | ${pct(comparison.base.passRate)} | ${pct(comparison.next.passRate)} |`,
    `| Tasks solved | ${comparison.base.tasksSolved}/${comparison.base.tasks.length} | ${comparison.next.tasksSolved}/${comparison.next.tasks.length} |`,
    `| Cost per solved trial | ${usd(comparison.base.costPerSolvedTaskUsd)} | ${usd(comparison.next.costPerSolvedTaskUsd)} |`,
    `| Median agent time | ${seconds(comparison.base.medianDurationMs)} | ${seconds(comparison.next.medianDurationMs)} |`,
    '',
  );
  if (comparison.fixed.length > 0) out.push(`Fixed: ${comparison.fixed.join(', ')}`);
  if (comparison.regressed.length > 0) out.push(`Regressed: ${comparison.regressed.join(', ')}`);
  return out;
}
