import type { TrialRecord } from '../results/store.js';
import { type Comparison, type RunSummary, summarize } from './summary.js';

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
  if (summary.passAtK) lines.push(`| pass@${summary.passAtK.k} | ${pct(summary.passAtK.value)} |`);
  lines.push(
    `| Cost | ${usd(summary.costUsd)} total, ${usd(summary.costPerSolvedTaskUsd)} per solved trial |`,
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

export function runReport(title: string, records: TrialRecord[], comparison?: Comparison): string {
  const summary = summarize(records);
  const variants = [
    ...new Set(
      records.map(
        (record) => `${record.runner}${record.model !== 'default' ? ` (${record.model})` : ''}`,
      ),
    ),
  ];
  const out: string[] = [
    `# ${title}`,
    '',
    `Variant: ${variants.join(', ') || '—'}`,
    '',
    ...headline(summary),
    '',
  ];

  out.push('## Failure modes', '', '| Mode | Trials |', '|---|---|');
  for (const [mode, n] of Object.entries(summary.byFailureMode).sort((a, b) => b[1] - a[1]))
    out.push(`| ${mode} | ${n} |`);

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
    const trial =
      records.filter((other) => other.taskId === record.taskId).length > 1
        ? ` #${record.trial}`
        : '';
    out.push(
      `| ${record.taskId}${trial} | ${record.category} | ${result} | ${record.passed ? '' : record.failureMode} | ${seconds(record.durationMs)} | ${usd(record.usage.costUsd)} | ${record.scope.touchedGoldFiles}/${record.scope.goldFiles} · +${record.scope.extraFiles} |`,
    );
  }

  const failures = records.filter((record) => !record.passed);
  if (failures.length > 0) {
    out.push('', '## Why tasks failed', '');
    for (const record of failures) {
      out.push(
        `- **${record.taskId}${records.filter((o) => o.taskId === record.taskId).length > 1 ? ` #${record.trial}` : ''}**: ${record.summary}`,
      );
    }
  }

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
