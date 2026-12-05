import type { TrialRecord } from '../results/store.js';
import { pct, seconds, usd } from './markdown.js';
import { type Comparison, compare, type RunSummary, splitByVariant, summarize } from './summary.js';

/** Everything from a run is data (task ids, agent output): escaped before it reaches the page. */
const esc = (value: unknown): string =>
  String(value)
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');

const STYLE = `
.viz-root{color-scheme:light;--page:#f9f9f9;--surface-1:#fff;--text-primary:#191919;--text-secondary:#666;
--grid:#e7e7e7;--axis:#c2c2c2;--border:rgba(11,11,11,.10);--series-1:#257de0;--good:#0aac23;--warning:#fbb315;
--critical:#dc3c3d;--good-text:#006c10}
@media (prefers-color-scheme:dark){:root:where(:not([data-theme="light"])) .viz-root{color-scheme:dark;--page:#0b0b0b;
--surface-1:#191919;--text-primary:#efefef;--text-secondary:#9c9c9c;--grid:#303030;--axis:#474747;
--border:rgba(255,255,255,.10);--series-1:#338ced;--good-text:#53c556}}
:root[data-theme="dark"] .viz-root{color-scheme:dark;--page:#0b0b0b;--surface-1:#191919;--text-primary:#efefef;
--text-secondary:#9c9c9c;--grid:#303030;--axis:#474747;--border:rgba(255,255,255,.10);--series-1:#338ced;--good-text:#53c556}
*{box-sizing:border-box}
body{margin:0}
.viz-root{background:var(--page);color:var(--text-primary);font:14px/1.5 system-ui,-apple-system,"Segoe UI",sans-serif;
min-height:100vh;padding:32px 24px}
main{max-width:1080px;margin:0 auto}
h1{font-size:22px;margin:0 0 4px}h2{font-size:16px;margin:0 0 12px}
.sub{color:var(--text-secondary);margin:0 0 24px}
.card{background:var(--surface-1);border:1px solid var(--border);border-radius:8px;padding:20px;margin:0 0 16px}
.tiles{display:grid;grid-template-columns:repeat(auto-fit,minmax(180px,1fr));gap:16px;margin:0 0 16px}
.tile{background:var(--surface-1);border:1px solid var(--border);border-radius:8px;padding:16px}
.tile .label{color:var(--text-secondary);font-size:13px}.tile .value{font-size:26px;font-weight:600}
.tile .note{color:var(--text-secondary);font-size:12px}
.verdict{font-weight:600}
.bars{display:grid;grid-template-columns:minmax(120px,max-content) 1fr;gap:6px 12px;align-items:center}
.bars .name{color:var(--text-secondary);font-size:13px;text-align:right;overflow-wrap:anywhere}
.track{position:relative;height:24px;border-left:1px solid var(--axis)}
.bar{position:absolute;left:0;top:5px;height:14px;background:var(--series-1);border-radius:0 4px 4px 0;outline:none}
.bar:hover,.bar:focus-visible{filter:brightness(1.15)}
.ci{position:absolute;top:11px;height:2px;background:var(--text-primary);opacity:.55}
.tip-value{position:absolute;top:2px;font-size:12px;color:var(--text-primary);white-space:nowrap;padding-left:6px}
table{border-collapse:collapse;width:100%;font-variant-numeric:tabular-nums}
th,td{text-align:left;padding:6px 10px;border-bottom:1px solid var(--grid);vertical-align:top}
th{color:var(--text-secondary);font-weight:500;font-size:13px}
.status{display:inline-flex;align-items:center;gap:6px;white-space:nowrap}
.status i{font-style:normal;display:inline-grid;place-items:center;width:16px;height:16px;border-radius:50%;
font-size:11px;font-weight:700;color:#fff}
.status.pass i{background:var(--good)}.status.fail i{background:var(--critical)}
.status.partial i{background:var(--warning);color:#0b0b0b}
.muted{color:var(--text-secondary)}
details{border-top:1px solid var(--grid);padding:8px 0}details:first-of-type{border-top:0}
summary{cursor:pointer}
pre{background:var(--page);border:1px solid var(--border);border-radius:6px;padding:10px;overflow:auto;
max-height:360px;font-size:12px;white-space:pre-wrap;overflow-wrap:anywhere}
svg text{fill:var(--text-secondary);font-size:12px}
.dot{fill:var(--series-1);stroke:var(--surface-1);stroke-width:2}
.hit{outline:none}.hit:focus-visible{stroke:var(--text-primary);stroke-width:1}
#tooltip{position:fixed;pointer-events:none;background:var(--surface-1);color:var(--text-primary);
border:1px solid var(--border);border-radius:6px;padding:6px 10px;font-size:12px;box-shadow:0 2px 8px rgba(0,0,0,.15);
display:none;max-width:320px}
#tooltip strong{display:block;font-size:13px}
`;

/** Tooltips for every mark with data-tip (text only, never HTML), on hover and keyboard focus. */
const SCRIPT = `
const tip=document.getElementById('tooltip');
function show(el,x,y){const [value,label]=el.dataset.tip.split('\\n');tip.replaceChildren();
const strong=document.createElement('strong');strong.textContent=value;tip.append(strong);
if(label){const span=document.createElement('span');span.textContent=label;tip.append(span);}
tip.style.display='block';tip.style.left=Math.min(x+12,innerWidth-tip.offsetWidth-8)+'px';tip.style.top=(y+12)+'px';}
for(const el of document.querySelectorAll('[data-tip]')){
el.addEventListener('pointermove',e=>show(el,e.clientX,e.clientY));
el.addEventListener('pointerleave',()=>{tip.style.display='none'});
el.addEventListener('focus',()=>{const r=el.getBoundingClientRect();show(el,r.right,r.top)});
el.addEventListener('blur',()=>{tip.style.display='none'});}
`;

function tile(label: string, value: string, note = ''): string {
  return `<div class="tile"><div class="label">${esc(label)}</div><div class="value">${esc(value)}</div>${note ? `<div class="note">${esc(note)}</div>` : ''}</div>`;
}

function tiles(summary: RunSummary): string {
  return `<div class="tiles">
${tile('Pass rate', pct(summary.passRate), `${summary.passed}/${summary.trials} trials · 95% CI ${pct(summary.interval.low)}–${pct(summary.interval.high)}`)}
${tile('Tasks solved', `${summary.tasksSolved}/${summary.tasks.length}`, summary.passAtK ? `pass@${summary.passAtK.k} ${pct(summary.passAtK.value)}` : 'solved in at least half their trials')}
${tile(`Cost per solved trial${summary.costEstimated ? ' (estimated)' : ''}`, usd(summary.costPerSolvedTaskUsd), `${usd(summary.costUsd)} total`)}
${tile('Median agent time', seconds(summary.medianDurationMs), summary.tampered > 0 ? `${summary.tampered} trial(s) edited hidden tests` : '')}
</div>`;
}

/** Horizontal bars from one baseline, a value at each tip; optional 95% CI whiskers. */
function barChart(
  rows: Array<{
    name: string;
    value: number;
    label: string;
    tip: string;
    ci?: { low: number; high: number };
  }>,
  max: number,
): string {
  const scale = (value: number) => `${max > 0 ? Math.min(100, (value / max) * 100) * 0.82 : 0}%`;
  return `<div class="bars">${rows
    .map(
      (row) => `<div class="name">${esc(row.name)}</div><div class="track">
<div class="bar" style="width:${scale(row.value)}" tabindex="0" data-tip="${esc(row.tip)}"></div>
${row.ci ? `<div class="ci" style="left:${scale(row.ci.low)};width:calc(${scale(row.ci.high)} - ${scale(row.ci.low)})"></div>` : ''}
<div class="tip-value" style="left:${scale(Math.max(row.value, row.ci?.high ?? 0))}">${esc(row.label)}</div></div>`,
    )
    .join('\n')}</div>`;
}

function failureModes(records: TrialRecord[]): string {
  const counts = summarize(records).byFailureMode;
  const rows = Object.entries(counts).sort((a, b) => b[1] - a[1]);
  const max = Math.max(...rows.map(([, n]) => n), 1);
  return `<div class="card"><h2>How attempts ended</h2>${barChart(
    rows.map(([mode, n]) => ({
      name: mode,
      value: n,
      label: String(n),
      tip: `${n} trial${n === 1 ? '' : 's'}\n${mode}`,
    })),
    max,
  )}</div>`;
}

function statusCell(trials: TrialRecord[]): string {
  if (trials.length === 0) return '<span class="muted">—</span>';
  const passes = trials.filter((record) => record.passed).length;
  if (passes === trials.length)
    return `<span class="status pass"><i aria-hidden="true">✓</i>${trials.length > 1 ? `${passes}/${trials.length} ` : ''}pass</span>`;
  const modes = [...new Set(trials.filter((r) => !r.passed).map((r) => r.failureMode))].join(', ');
  if (passes > 0)
    return `<span class="status partial"><i aria-hidden="true">!</i>${passes}/${trials.length} pass</span> <span class="muted">${esc(modes)}</span>`;
  return `<span class="status fail"><i aria-hidden="true">✗</i>fail</span> <span class="muted">${esc(modes)}</span>`;
}

function taskGrid(records: TrialRecord[], names: string[]): string {
  const taskIds = [...new Set(records.map((record) => record.taskId))];
  const head =
    names.length > 1 ? names.map((name) => `<th>${esc(name)}</th>`).join('') : '<th>Result</th>';
  const rows = taskIds.map((taskId) => {
    const first = records.find((record) => record.taskId === taskId) as TrialRecord;
    const cells = names
      .map(
        (name) =>
          `<td>${statusCell(records.filter((r) => r.taskId === taskId && r.variant === name))}</td>`,
      )
      .join('');
    return `<tr><td>${esc(taskId)}<div class="muted">${esc(first.title)}</div></td><td>${esc(first.category)}</td>${cells}</tr>`;
  });
  return `<div class="card"><h2>Tasks</h2><table><thead><tr><th>Task</th><th>Category</th>${head}</tr></thead>
<tbody>${rows.join('\n')}</tbody></table></div>`;
}

function failures(records: TrialRecord[], withVariant: boolean): string {
  const failed = records.filter((record) => !record.passed);
  if (failed.length === 0) return '';
  const items = failed.map((record) => {
    const check = record.checks.find((c) => !c.passed && !c.skipped);
    const parts = [
      `<p>${esc(record.summary)}</p>`,
      record.changedFiles.length > 0
        ? `<p class="muted">Changed: ${record.changedFiles.map(esc).join(', ')} (+${record.diff.added} −${record.diff.removed})</p>`
        : '',
      check?.command ? `<p class="muted">Check <code>${esc(check.command)}</code></p>` : '',
      check?.output ? `<pre>${esc(check.output)}</pre>` : '',
      record.transcriptPath ? `<p class="muted">Transcript: ${esc(record.transcriptPath)}</p>` : '',
      record.diffPath ? `<p class="muted">Diff: ${esc(record.diffPath)}</p>` : '',
    ];
    const label = `${record.taskId}${record.trial > 1 ? ` #${record.trial}` : ''}${withVariant ? ` · ${record.variant}` : ''}`;
    return `<details><summary><strong>${esc(label)}</strong> <span class="muted">${esc(record.failureMode)}</span></summary>${parts.join('')}</details>`;
  });
  return `<div class="card"><h2>Why attempts failed</h2>${items.join('\n')}</div>`;
}

function comparisonCard(comparison: Comparison, title: string): string {
  const flips = [
    comparison.fixed.length > 0 ? `<p>Fixed: ${comparison.fixed.map(esc).join(', ')}</p>` : '',
    comparison.regressed.length > 0
      ? `<p>Regressed: ${comparison.regressed.map(esc).join(', ')}</p>`
      : '',
  ].join('');
  return `<div class="card"><h2>${esc(title)}</h2><p class="verdict">${esc(comparison.verdict)}</p>${flips}</div>`;
}

/** Pass rate (y) against cost per solved trial (x), a labeled dot per variant. */
function costScatter(rows: Array<{ name: string; summary: RunSummary }>): string {
  const points = rows.filter((row) => row.summary.costPerSolvedTaskUsd !== null);
  if (points.length < 2) return '';
  const width = 640;
  const height = 280;
  const pad = { left: 56, right: 140, top: 16, bottom: 40 };
  const maxCost = Math.max(...points.map((p) => p.summary.costPerSolvedTaskUsd as number)) * 1.1;
  const x = (cost: number) => pad.left + (cost / maxCost) * (width - pad.left - pad.right);
  const y = (rate: number) => pad.top + (1 - rate) * (height - pad.top - pad.bottom);
  const grid = [0, 0.25, 0.5, 0.75, 1]
    .map(
      (rate) =>
        `<line x1="${pad.left}" x2="${width - pad.right}" y1="${y(rate)}" y2="${y(rate)}" stroke="var(--grid)"/><text x="${pad.left - 8}" y="${y(rate) + 4}" text-anchor="end">${rate * 100}%</text>`,
    )
    .join('');
  const dots = points
    .map((p) => {
      const cx = x(p.summary.costPerSolvedTaskUsd as number);
      const cy = y(p.summary.passRate);
      // The visible dot is 12px; the hover and focus target around it is 28px.
      return `<circle class="dot" cx="${cx}" cy="${cy}" r="6"/><circle class="hit" cx="${cx}" cy="${cy}" r="14" fill="transparent" tabindex="0" data-tip="${esc(`${pct(p.summary.passRate)} · ${usd(p.summary.costPerSolvedTaskUsd)} per solved trial\n${p.name}`)}"/><text x="${cx + 12}" y="${cy + 4}" style="fill:var(--text-primary)">${esc(p.name)}</text>`;
    })
    .join('');
  return `<div class="card"><h2>Pass rate against cost per solved trial</h2>
<svg viewBox="0 0 ${width} ${height}" width="100%" style="max-width:${width}px" role="img" aria-label="Pass rate against cost per solved trial, one dot per variant">
${grid}<line x1="${pad.left}" x2="${width - pad.right}" y1="${y(0)}" y2="${y(0)}" stroke="var(--axis)"/>
<text x="${pad.left}" y="${height - 8}">$0</text><text x="${width - pad.right}" y="${height - 8}" text-anchor="end">${esc(usd(maxCost))} per solved trial</text>
${dots}</svg></div>`;
}

/**
 * A run as one self-contained HTML file: no server, no network, light and dark. One variant gets
 * headline tiles; several get a pass-rate chart with 95% intervals, comparisons with the first,
 * and pass rate against cost. Both get failure modes, a task grid and each failure's check output.
 */
export function htmlReport(title: string, records: TrialRecord[], comparison?: Comparison): string {
  const byVariant = splitByVariant(records);
  const names = [...byVariant.keys()];
  const sections: string[] = [];
  const subtitle = `${names.length > 1 ? `${names.length} variants` : esc(names[0] ?? '—')} · ${new Set(records.map((r) => r.taskId)).size} tasks · ${records.length} attempts`;

  if (names.length > 1) {
    const rows = names.map((name) => ({ name, summary: summarize(byVariant.get(name) ?? []) }));
    sections.push(
      `<div class="card"><h2>Pass rate by variant</h2><p class="muted">Bars show the pass rate; the line is its 95% interval.</p>${barChart(
        rows.map((row) => ({
          name: row.name,
          value: row.summary.passRate,
          label: pct(row.summary.passRate),
          ci: row.summary.interval,
          tip: `${pct(row.summary.passRate)} (${row.summary.passed}/${row.summary.trials}) · ${usd(row.summary.costUsd)}${row.summary.costEstimated ? ' est.' : ''}\n${row.name}`,
        })),
        1,
      )}</div>`,
    );
    const [baselineName] = names;
    for (const name of names.slice(1)) {
      sections.push(
        comparisonCard(
          compare(byVariant.get(baselineName as string) ?? [], byVariant.get(name) ?? []),
          `${name} vs ${baselineName}`,
        ),
      );
    }
    sections.push(costScatter(rows));
  } else {
    sections.push(tiles(summarize(records)));
    if (comparison) sections.push(comparisonCard(comparison, 'Compared with the baseline'));
  }
  sections.push(
    failureModes(records),
    taskGrid(records, names),
    failures(records, names.length > 1),
  );

  return `<!DOCTYPE html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${esc(title)}</title><style>${STYLE}</style></head>
<body><div class="viz-root"><main>
<h1>${esc(title)}</h1><p class="sub">${subtitle}</p>
${sections.filter(Boolean).join('\n')}
<p class="muted">Made by hindsight-bench. The records are in the run's JSONL file.</p>
</main><div id="tooltip" role="tooltip"></div></div>
<script>${SCRIPT}</script></body></html>
`;
}
