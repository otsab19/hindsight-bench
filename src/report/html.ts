import type { TrialRecord } from '../results/store.js';
import { pct, seconds, usd } from './markdown.js';
import {
  type Comparison,
  compare,
  filterBySplit,
  hasHoldoutTasks,
  type RunSummary,
  splitByVariant,
  summarize,
} from './summary.js';

export interface HtmlReportOptions {
  /**
   * Optional diff text by `record.diffPath` (from `run --include-diffs`), shown inside each
   * failure card. Leave unset to keep code out of the HTML report.
   */
  diffs?: Record<string, string> | ((diffPath: string) => string | null | undefined);
  /** Prominent notices at the top of the report (e.g. `--allow-changes` comparability warnings). */
  notices?: string[];
}

/** Everything from a run is data (task ids, agent output, diffs): escaped before it reaches the page. */
const esc = (value: unknown): string =>
  String(value)
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');

const anchorId = (text: string): string =>
  `fail-${text
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '')}`;

const SERIES_COLORS = ['var(--series-1)', 'var(--series-2)', 'var(--series-3)', 'var(--series-4)'];
const seriesColor = (index: number) => SERIES_COLORS[index % SERIES_COLORS.length] as string;

const STYLE = `
.viz-root{color-scheme:light;--page:#f6f7f9;--surface-1:#ffffff;--surface-2:#f0f2f5;--text-primary:#14171c;
--text-secondary:#5b6472;--grid:#e6e9ef;--axis:#bcc4d0;--border:rgba(16,24,40,.10);
--series-1:#2563eb;--series-2:#7c3aed;--series-3:#0891b2;--series-4:#d97706;
--good:#15803d;--good-bg:rgba(21,128,61,.11);--warning:#b45309;--warning-bg:rgba(217,119,6,.13);
--critical:#dc2626;--critical-bg:rgba(220,38,38,.10);--diff-add:rgba(21,128,61,.12);--diff-del:rgba(220,38,38,.11);
background:var(--page);color:var(--text-primary);font:14px/1.55 system-ui,-apple-system,"Segoe UI",Roboto,sans-serif;
min-height:100vh;padding:32px 24px 48px}
@media (prefers-color-scheme:dark){:root:where(:not([data-theme="light"])) .viz-root{color-scheme:dark;
--page:#0c0f14;--surface-1:#141923;--surface-2:#1b2230;--text-primary:#eef2f7;--text-secondary:#98a4b7;
--grid:#242d3d;--axis:#3c4960;--border:rgba(255,255,255,.10);
--series-1:#60a5fa;--series-2:#a78bfa;--series-3:#22d3ee;--series-4:#fbbf24;
--good:#4ade80;--good-bg:rgba(74,222,128,.14);--warning:#fbbf24;--warning-bg:rgba(251,191,36,.15);
--critical:#f87171;--critical-bg:rgba(248,113,113,.15);--diff-add:rgba(74,222,128,.13);--diff-del:rgba(248,113,113,.14)}}
:root[data-theme="dark"] .viz-root{color-scheme:dark;
--page:#0c0f14;--surface-1:#141923;--surface-2:#1b2230;--text-primary:#eef2f7;--text-secondary:#98a4b7;
--grid:#242d3d;--axis:#3c4960;--border:rgba(255,255,255,.10);
--series-1:#60a5fa;--series-2:#a78bfa;--series-3:#22d3ee;--series-4:#fbbf24;
--good:#4ade80;--good-bg:rgba(74,222,128,.14);--warning:#fbbf24;--warning-bg:rgba(251,191,36,.15);
--critical:#f87171;--critical-bg:rgba(248,113,113,.15);--diff-add:rgba(74,222,128,.13);--diff-del:rgba(248,113,113,.14)}
*{box-sizing:border-box}
body{margin:0}
main{max-width:1120px;margin:0 auto}
header{display:flex;justify-content:space-between;align-items:flex-start;gap:16px;margin:0 0 24px}
h1{font-size:24px;letter-spacing:-.02em;margin:0 0 4px}
h2{font-size:15px;letter-spacing:-.01em;margin:0 0 12px}
.sub{color:var(--text-secondary);margin:0;font-size:13px}
.theme-btn{appearance:none;background:var(--surface-1);color:var(--text-secondary);border:1px solid var(--border);
border-radius:8px;padding:6px 12px;font:inherit;font-size:12px;font-weight:500;cursor:pointer;white-space:nowrap}
.theme-btn:hover{color:var(--text-primary);background:var(--surface-2)}
.notice{background:var(--warning-bg);border:1px solid var(--warning);border-radius:10px;padding:12px 16px;margin:0 0 16px;font-size:13px}
.notice strong{color:var(--warning)}
.card{background:var(--surface-1);border:1px solid var(--border);border-radius:10px;padding:20px;margin:0 0 16px}
.grid-2{display:grid;grid-template-columns:repeat(auto-fit,minmax(320px,1fr));gap:16px}
.grid-2 .card{margin:0}
.grid-wrap{margin:0 0 16px}
.tiles{display:grid;grid-template-columns:repeat(auto-fit,minmax(200px,1fr));gap:14px;margin:0 0 16px}
.tile{background:var(--surface-1);border:1px solid var(--border);border-radius:10px;padding:16px 18px}
.tile .label{color:var(--text-secondary);font-size:12px;font-weight:500;text-transform:uppercase;letter-spacing:.04em}
.tile .value{font-size:28px;font-weight:650;letter-spacing:-.02em;margin:4px 0 2px;font-variant-numeric:tabular-nums}
.tile .note{color:var(--text-secondary);font-size:12px}
.verdict-head{display:flex;align-items:center;gap:10px;flex-wrap:wrap;margin:0 0 8px}
.verdict-head h2{margin:0}
.pill{display:inline-flex;align-items:center;padding:2px 8px;border-radius:999px;font-size:12px;font-weight:600}
.pill.good{background:var(--good-bg);color:var(--good)}
.pill.bad{background:var(--critical-bg);color:var(--critical)}
.pill.neutral{background:var(--surface-2);color:var(--text-secondary)}
.verdict{font-weight:500;margin:0 0 8px}
.flips{display:flex;flex-wrap:wrap;gap:6px;align-items:center;margin:8px 0 0;font-size:12px}
.flip{padding:2px 8px;border-radius:6px;font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:12px}
.flip.fixed{background:var(--good-bg);color:var(--good)}
.flip.regressed{background:var(--critical-bg);color:var(--critical)}
.bars{display:grid;grid-template-columns:minmax(120px,max-content) 1fr;gap:8px 12px;align-items:center}
.bars .name{color:var(--text-secondary);font-size:13px;text-align:right;overflow-wrap:anywhere}
.track{position:relative;height:24px;border-left:1px solid var(--axis)}
.bar{position:absolute;left:0;top:5px;height:14px;background:var(--series-1);border-radius:0 4px 4px 0;outline:none;transition:filter .12s}
.bar.good{background:var(--good)}.bar.bad{background:var(--critical)}.bar.warn{background:var(--warning)}
.bar:hover,.bar:focus-visible{filter:brightness(1.15)}
.ci{position:absolute;top:11px;height:2px;background:var(--text-primary);opacity:.65}
.ci::before,.ci::after{content:"";position:absolute;top:-3px;width:2px;height:8px;background:var(--text-primary)}
.ci::before{left:0}.ci::after{right:0}
.tip-value{position:absolute;top:2px;font-size:12px;color:var(--text-primary);white-space:nowrap;padding-left:8px;font-variant-numeric:tabular-nums}
.table-wrap{overflow-x:auto}
table{border-collapse:collapse;width:100%;font-variant-numeric:tabular-nums}
th,td{text-align:left;padding:8px 10px;border-bottom:1px solid var(--grid);vertical-align:top}
th{color:var(--text-secondary);font-weight:500;font-size:12px;text-transform:uppercase;letter-spacing:.03em}
tbody tr:last-child td{border-bottom:0}
.cat-tag{display:inline-block;padding:2px 7px;border-radius:6px;background:var(--surface-2);color:var(--text-secondary);font-size:12px}
.status{display:inline-flex;align-items:center;gap:6px;white-space:nowrap;font-weight:500;text-decoration:none;color:inherit}
a.status:hover{text-decoration:underline}
.status i{font-style:normal;display:inline-grid;place-items:center;width:16px;height:16px;border-radius:50%;
font-size:11px;font-weight:700;color:#fff}
.status.pass i{background:var(--good)}.status.fail i{background:var(--critical)}
.status.partial i{background:var(--warning);color:#fff}
.muted{color:var(--text-secondary);font-size:13px}
.small{font-size:12px}
.controls{display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:8px;margin:0 0 12px}
.chips{display:flex;flex-wrap:wrap;gap:6px}
.chip{appearance:none;background:var(--surface-2);color:var(--text-secondary);border:1px solid transparent;
border-radius:999px;padding:4px 10px;font:inherit;font-size:12px;cursor:pointer}
.chip:hover{color:var(--text-primary)}
.chip.active{background:var(--series-1);color:#fff}
details.fail-item{border-top:1px solid var(--grid);padding:10px 0}
details.fail-item:first-of-type{border-top:0}
details.fail-item.flash{background:var(--surface-2);border-radius:6px;padding:10px}
details.fail-item summary{cursor:pointer;display:flex;align-items:center;gap:8px;flex-wrap:wrap;list-style:none}
details.fail-item summary::-webkit-details-marker{display:none}
details.fail-item summary::before{content:"▸";color:var(--text-secondary);transition:transform .12s}
details.fail-item[open] summary::before{transform:rotate(90deg)}
details.diff-box{margin:10px 0 0;border:1px solid var(--border);border-radius:6px;padding:8px 10px;background:var(--page)}
details.diff-box summary{cursor:pointer;font-size:12px;color:var(--text-secondary);font-weight:500}
pre{background:var(--page);border:1px solid var(--border);border-radius:6px;padding:10px 12px;overflow:auto;
max-height:360px;font:12px/1.45 ui-monospace,SFMono-Regular,Menlo,monospace;white-space:pre-wrap;overflow-wrap:anywhere;margin:8px 0 0}
pre.diff{border:0;padding:8px 0 0;margin:0;white-space:pre;overflow-x:auto}
pre.diff .add{display:block;background:var(--diff-add);padding:0 6px}
pre.diff .del{display:block;background:var(--diff-del);padding:0 6px}
pre.diff .hunk{display:block;color:var(--series-1);padding:2px 6px}
pre.diff .ctx{display:block;padding:0 6px;color:var(--text-secondary)}
code{font:12px ui-monospace,SFMono-Regular,Menlo,monospace;background:var(--surface-2);padding:1px 5px;border-radius:4px}
svg text{fill:var(--text-secondary);font-size:12px}
.dot{stroke:var(--surface-1);stroke-width:2}
.hit{outline:none}.hit:focus-visible{stroke:var(--text-primary);stroke-width:1.5}
.summary-table{margin-top:16px}
footer{color:var(--text-secondary);font-size:12px;margin-top:20px}
#tooltip{position:fixed;pointer-events:none;background:var(--surface-1);color:var(--text-primary);
border:1px solid var(--border);border-radius:8px;padding:7px 11px;font-size:12px;box-shadow:0 6px 20px rgba(0,0,0,.18);
display:none;max-width:340px;z-index:20}
#tooltip strong{display:block;font-size:13px;margin-bottom:2px}
`;

/** Tooltips, theme toggle, failure filter chips, expand/collapse, and jump-to-failure links. */
const SCRIPT = `
const tip=document.getElementById('tooltip');
function show(el,x,y){const [value,label]=el.dataset.tip.split('\\n');tip.replaceChildren();
const strong=document.createElement('strong');strong.textContent=value;tip.append(strong);
if(label){const span=document.createElement('span');span.textContent=label;tip.append(span);}
tip.style.display='block';
const left=Math.min(x+12,Math.max(8,innerWidth-tip.offsetWidth-8));
const top=y+12+tip.offsetHeight>innerHeight?Math.max(8,y-tip.offsetHeight-8):y+12;
tip.style.left=\`\${left}px\`;tip.style.top=\`\${top}px\`;}
for(const el of document.querySelectorAll('[data-tip]')){
el.addEventListener('pointermove',e=>show(el,e.clientX,e.clientY));
el.addEventListener('pointerleave',()=>{tip.style.display='none'});
el.addEventListener('focus',()=>{const r=el.getBoundingClientRect();show(el,r.right,r.top)});
el.addEventListener('blur',()=>{tip.style.display='none'});}

const themeBtn=document.getElementById('theme-toggle');
if(themeBtn){
const isDark=()=>document.documentElement.dataset.theme==='dark'||(!document.documentElement.dataset.theme&&matchMedia('(prefers-color-scheme:dark)').matches);
const sync=()=>{themeBtn.textContent=isDark()?'Light mode':'Dark mode';};
sync();
themeBtn.addEventListener('click',()=>{document.documentElement.dataset.theme=isDark()?'light':'dark';sync();});
}

const filterRoot=document.getElementById('failure-filters');
if(filterRoot){
const items=[...document.querySelectorAll('details.fail-item')];
let activeMode='all',activeVariant='all';
const apply=()=>{for(const item of items){
const okMode=activeMode==='all'||item.dataset.mode===activeMode;
const okVar=activeVariant==='all'||item.dataset.variant===activeVariant;
item.hidden=!(okMode&&okVar);}};
for(const chip of filterRoot.querySelectorAll('[data-filter-mode]')){
chip.addEventListener('click',()=>{activeMode=chip.dataset.filterMode;
for(const c of filterRoot.querySelectorAll('[data-filter-mode]'))c.classList.toggle('active',c===chip);
apply();});}
for(const chip of filterRoot.querySelectorAll('[data-filter-variant]')){
chip.addEventListener('click',()=>{activeVariant=chip.dataset.filterVariant;
for(const c of filterRoot.querySelectorAll('[data-filter-variant]'))c.classList.toggle('active',c===chip);
apply();});}
const toggleAll=document.getElementById('toggle-all-failures');
if(toggleAll){
toggleAll.addEventListener('click',()=>{
const visible=items.filter(i=>!i.hidden);
const openSome=visible.some(i=>!i.open);
for(const i of visible)i.open=openSome;
toggleAll.textContent=openSome?'Collapse all':'Expand all';});}}

for(const link of document.querySelectorAll('a[data-jump]')){
link.addEventListener('click',e=>{const id=link.dataset.jump;const el=document.getElementById(id);
if(!el)return;e.preventDefault();el.hidden=false;el.open=true;
el.scrollIntoView({behavior:'smooth',block:'center'});
el.classList.add('flash');setTimeout(()=>el.classList.remove('flash'),1200);});}
`;

function resolveDiff(options: HtmlReportOptions | undefined, diffPath?: string): string | null {
  if (!diffPath || !options?.diffs) return null;
  if (typeof options.diffs === 'function') return options.diffs(diffPath) ?? null;
  return options.diffs[diffPath] ?? null;
}

function renderDiff(patch: string): string {
  const lines = patch.split('\n').map((line) => {
    const cls =
      line.startsWith('+') && !line.startsWith('+++')
        ? 'add'
        : line.startsWith('-') && !line.startsWith('---')
          ? 'del'
          : line.startsWith('@@') || line.startsWith('diff --git')
            ? 'hunk'
            : 'ctx';
    return `<span class="${cls}">${esc(line || ' ')}</span>`;
  });
  return `<pre class="diff">${lines.join('')}</pre>`;
}

function tile(label: string, value: string, note = ''): string {
  return `<div class="tile"><div class="label">${esc(label)}</div><div class="value">${esc(value)}</div>${note ? `<div class="note">${esc(note)}</div>` : ''}</div>`;
}

function tiles(summary: RunSummary): string {
  const solvedNote = summary.passAtK
    ? `pass@${summary.passAtK.k} ${pct(summary.passAtK.value)}${summary.passAllK ? ` · pass^${summary.passAllK.k} ${pct(summary.passAllK.value)}` : ''}`
    : 'solved in at least half their trials';
  return `<div class="tiles">
${tile('Pass rate', pct(summary.passRate), `${summary.passed}/${summary.trials} trials · 95% CI ${pct(summary.interval.low)}–${pct(summary.interval.high)}`)}
${tile('Tasks solved', `${summary.tasksSolved}/${summary.tasks.length}`, solvedNote)}
${tile(`Cost per solved trial${summary.costEstimated ? ' (est.)' : ''}`, usd(summary.costPerSolvedTaskUsd), `${usd(summary.costUsd)} total`)}
${tile('Median agent time', seconds(summary.medianDurationMs), summary.tampered > 0 ? `${summary.tampered} trial(s) edited hidden tests` : 'no hidden tests edited')}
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
    color?: string;
    tone?: 'good' | 'bad' | 'warn';
  }>,
  max: number,
): string {
  const scale = (value: number) => `${max > 0 ? Math.min(100, (value / max) * 100) * 0.78 : 0}%`;
  return `<div class="bars">${rows
    .map((row) => {
      const toneClass = row.tone ? ` ${row.tone}` : '';
      const bg = row.color ? `;background:${row.color}` : '';
      return `<div class="name">${esc(row.name)}</div><div class="track">
<div class="bar${toneClass}" style="width:${scale(row.value)}${bg}" tabindex="0" data-tip="${esc(row.tip)}"></div>
${row.ci ? `<div class="ci" style="left:${scale(row.ci.low)};width:calc(${scale(row.ci.high)} - ${scale(row.ci.low)})"></div>` : ''}
<div class="tip-value" style="left:${scale(Math.max(row.value, row.ci?.high ?? 0))}">${esc(row.label)}</div></div>`;
    })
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
      tone: mode === 'pass' ? 'good' : mode === 'no_changes' ? 'warn' : 'bad',
    })),
    max,
  )}</div>`;
}

function categoryBreakdown(records: TrialRecord[]): string {
  const byCategory = summarize(records).byCategory;
  const entries = Object.entries(byCategory).sort((a, b) => {
    const rateA = a[1].trials > 0 ? a[1].passed / a[1].trials : 0;
    const rateB = b[1].trials > 0 ? b[1].passed / b[1].trials : 0;
    return rateB - rateA || a[0].localeCompare(b[0]);
  });
  return `<div class="card"><h2>Pass rate by category</h2>${barChart(
    entries.map(([category, stats]) => {
      const rate = stats.trials > 0 ? stats.passed / stats.trials : 0;
      return {
        name: category,
        value: rate,
        label: `${pct(rate)} (${stats.passed}/${stats.trials})`,
        tip: `${pct(rate)} (${stats.passed}/${stats.trials} trials)\n${category}`,
        tone: rate === 1 ? 'good' : rate === 0 ? 'bad' : undefined,
      };
    }),
    1,
  )}</div>`;
}

function failureAnchor(record: TrialRecord): string {
  return anchorId(`${record.taskId}-${record.variant}-${record.trial}`);
}

function statusCell(trials: TrialRecord[]): string {
  if (trials.length === 0) return '<span class="muted">—</span>';
  const passes = trials.filter((record) => record.passed).length;
  const tampered = trials.some((record) => record.tamperedTests.length > 0);
  const tamperBadge = tampered
    ? ' <span class="pill bad" title="Agent edited hidden tests">tampered</span>'
    : '';
  if (passes === trials.length) {
    return `<span class="status pass"><i aria-hidden="true">✓</i>${trials.length > 1 ? `${passes}/${trials.length} ` : ''}pass</span>${tamperBadge}`;
  }
  const firstFail = trials.find((r) => !r.passed) as TrialRecord;
  const jump = failureAnchor(firstFail);
  const modes = [...new Set(trials.filter((r) => !r.passed).map((r) => r.failureMode))].join(', ');
  if (passes > 0) {
    return `<a class="status partial" href="#${esc(jump)}" data-jump="${esc(jump)}"><i aria-hidden="true">!</i>${passes}/${trials.length} pass</a> <span class="muted small">${esc(modes)}</span>${tamperBadge}`;
  }
  return `<a class="status fail" href="#${esc(jump)}" data-jump="${esc(jump)}"><i aria-hidden="true">✗</i>fail</a> <span class="muted small">${esc(modes)}</span>${tamperBadge}`;
}

function taskGrid(records: TrialRecord[], names: string[]): string {
  const taskIds = [...new Set(records.map((record) => record.taskId))];
  const single = names.length === 1;
  const head = single
    ? '<th>Result</th><th>Time</th><th>Cost</th><th>Scope (fix/extra)</th>'
    : names.map((name) => `<th>${esc(name)}</th>`).join('');
  const rows = taskIds.map((taskId) => {
    const first = records.find((record) => record.taskId === taskId) as TrialRecord;
    let cells: string;
    if (single) {
      const taskTrials = records.filter((r) => r.taskId === taskId);
      const taskSummary = summarize(taskTrials);
      const last = taskTrials[taskTrials.length - 1] as TrialRecord;
      cells = [
        `<td>${statusCell(taskTrials)}</td>`,
        `<td>${esc(seconds(taskSummary.medianDurationMs))}</td>`,
        `<td>${esc(usd(taskSummary.costUsd))}</td>`,
        `<td class="muted small">${last.scope.touchedGoldFiles}/${last.scope.goldFiles} · +${last.scope.extraFiles} <span title="Lines added / removed">(+${last.diff.added} −${last.diff.removed})</span></td>`,
      ].join('');
    } else {
      cells = names
        .map(
          (name) =>
            `<td>${statusCell(records.filter((r) => r.taskId === taskId && r.variant === name))}</td>`,
        )
        .join('');
    }
    return `<tr><td><strong>${esc(taskId)}</strong><div class="muted small">${esc(first.title)}</div></td><td><span class="cat-tag">${esc(first.category)}</span></td>${cells}</tr>`;
  });
  return `<div class="card"><h2>Tasks</h2><div class="table-wrap"><table><thead><tr><th>Task</th><th>Category</th>${head}</tr></thead>
<tbody>${rows.join('\n')}</tbody></table></div></div>`;
}

function variantTable(rows: Array<{ name: string; summary: RunSummary }>): string {
  const hasMultiTrial = rows.some((r) => r.summary.passAtK !== null);
  const k = rows.find((r) => r.summary.passAtK)?.summary.passAtK?.k;
  const kHead = hasMultiTrial ? `<th>pass@${k} / pass^${k}</th>` : '';
  const body = rows
    .map(({ name, summary }, index) => {
      const kCell = hasMultiTrial
        ? `<td>${summary.passAtK ? `${pct(summary.passAtK.value)} / ${summary.passAllK ? pct(summary.passAllK.value) : '—'}` : '—'}</td>`
        : '';
      return `<tr><td><span style="display:inline-block;width:9px;height:9px;border-radius:50%;background:${seriesColor(index)};margin-right:8px"></span><strong>${esc(name)}</strong></td>
<td><strong>${pct(summary.passRate)}</strong> <span class="muted small">(${summary.passed}/${summary.trials})</span></td>
<td class="muted small">${pct(summary.interval.low)}–${pct(summary.interval.high)}</td>
<td>${summary.tasksSolved}/${summary.tasks.length}</td>
${kCell}<td>${esc(usd(summary.costUsd))}${summary.costEstimated ? ' <span class="muted small">est.</span>' : ''}</td>
<td>${esc(usd(summary.costPerSolvedTaskUsd))}</td>
<td>${esc(seconds(summary.medianDurationMs))}</td></tr>`;
    })
    .join('\n');
  return `<div class="table-wrap summary-table"><table><thead><tr><th>Variant</th><th>Pass rate</th><th>95% CI</th><th>Solved</th>${kHead}<th>Total cost</th><th>Per solved</th><th>Median time</th></tr></thead>
<tbody>${body}</tbody></table></div>`;
}

function failures(records: TrialRecord[], names: string[], options?: HtmlReportOptions): string {
  const failed = records.filter((record) => !record.passed);
  if (failed.length === 0) return '';
  const withVariant = names.length > 1;
  const modes = [...new Set(failed.map((record) => record.failureMode))].sort();
  const filterBar = `<div class="controls" id="failure-filters">
<div class="chips">
<button type="button" class="chip active" data-filter-mode="all">All (${failed.length})</button>
${modes
  .map((mode) => {
    const count = failed.filter((r) => r.failureMode === mode).length;
    return `<button type="button" class="chip" data-filter-mode="${esc(mode)}">${esc(mode)} (${count})</button>`;
  })
  .join('')}
${
  withVariant
    ? `<span style="width:8px"></span><button type="button" class="chip active" data-filter-variant="all">All variants</button>${names
        .map(
          (name) =>
            `<button type="button" class="chip" data-filter-variant="${esc(name)}">${esc(name)}</button>`,
        )
        .join('')}`
    : ''
}
</div>
<button type="button" class="theme-btn" id="toggle-all-failures">Expand all</button>
</div>`;

  const items = failed.map((record) => {
    const check = record.checks.find((c) => !c.passed && !c.skipped);
    const diffText = resolveDiff(options, record.diffPath);
    const parts = [
      `<p>${esc(record.summary)}</p>`,
      record.changedFiles.length > 0
        ? `<p class="muted small">Changed: ${record.changedFiles.map((f) => `<code>${esc(f)}</code>`).join(', ')} (+${record.diff.added} −${record.diff.removed}; gold files ${record.scope.touchedGoldFiles}/${record.scope.goldFiles}, extra ${record.scope.extraFiles})</p>`
        : '',
      check?.command ? `<p class="muted small">Check: <code>${esc(check.command)}</code></p>` : '',
      check?.output ? `<pre>${esc(check.output)}</pre>` : '',
      diffText
        ? `<details class="diff-box"><summary>Agent diff (+${record.diff.added} −${record.diff.removed})</summary>${renderDiff(diffText)}</details>`
        : record.diffPath
          ? `<p class="muted small">Diff: <code>${esc(record.diffPath)}</code></p>`
          : '',
      record.transcriptPath
        ? `<p class="muted small">Transcript: <code>${esc(record.transcriptPath)}</code></p>`
        : '',
    ];
    const label = `${record.taskId}${record.trial > 1 ? ` #${record.trial}` : ''}${withVariant ? ` · ${record.variant}` : ''}`;
    return `<details class="fail-item" id="${esc(failureAnchor(record))}" data-mode="${esc(record.failureMode)}" data-variant="${esc(record.variant)}"><summary><strong>${esc(label)}</strong> <span class="pill bad">${esc(record.failureMode)}</span> <span class="muted small">${esc(seconds(record.durationMs))}</span></summary>${parts.join('')}</details>`;
  });
  return `<div class="card"><h2>Why attempts failed</h2>${filterBar}${items.join('\n')}</div>`;
}

function comparisonCard(comparison: Comparison, title: string): string {
  const pillClass = comparison.significant
    ? comparison.direction === 'better'
      ? 'good'
      : 'bad'
    : 'neutral';
  const pillText = comparison.significant
    ? comparison.direction === 'better'
      ? 'Significantly better'
      : 'Significantly worse'
    : 'Not significant';
  const flips = [
    ...comparison.fixed.map((id) => `<span class="flip fixed">+ fixed: ${esc(id)}</span>`),
    ...comparison.regressed.map(
      (id) => `<span class="flip regressed">− regressed: ${esc(id)}</span>`,
    ),
  ];
  return `<div class="card"><div class="verdict-head"><h2>${esc(title)}</h2><span class="pill ${pillClass}">${pillText}</span></div>
<p class="verdict">${esc(comparison.verdict)}</p>${flips.length > 0 ? `<div class="flips">${flips.join('')}</div>` : ''}</div>`;
}

/** Pass rate (y) against cost per solved trial (x), a labeled dot per variant. */
function costScatter(rows: Array<{ name: string; summary: RunSummary }>): string {
  const points = rows
    .map((row, index) => ({ ...row, color: seriesColor(index) }))
    .filter((row) => row.summary.costPerSolvedTaskUsd !== null);
  if (points.length < 2) return '';
  const width = 680;
  const height = 280;
  const pad = { left: 56, right: 160, top: 20, bottom: 40 };
  const maxCost = Math.max(...points.map((p) => p.summary.costPerSolvedTaskUsd as number)) * 1.1;
  if (!(maxCost > 0)) return '';
  const x = (cost: number) => pad.left + (cost / maxCost) * (width - pad.left - pad.right);
  const y = (rate: number) => pad.top + (1 - rate) * (height - pad.top - pad.bottom);
  const grid = [0, 0.25, 0.5, 0.75, 1]
    .map(
      (rate) =>
        `<line x1="${pad.left}" x2="${width - pad.right}" y1="${y(rate)}" y2="${y(rate)}" stroke="var(--grid)"/><text x="${pad.left - 8}" y="${y(rate) + 4}" text-anchor="end">${rate * 100}%</text>`,
    )
    .join('');
  const dots = points
    .map((p, idx) => {
      const cx = x(p.summary.costPerSolvedTaskUsd as number);
      const cy = y(p.summary.passRate);
      // Offset label slightly vertically when dots sit close together.
      const dy = idx % 2 === 0 ? 4 : -10;
      return `<circle class="dot" cx="${cx}" cy="${cy}" r="6.5" fill="${p.color}"/><circle class="hit" cx="${cx}" cy="${cy}" r="14" fill="transparent" tabindex="0" data-tip="${esc(`${pct(p.summary.passRate)} · ${usd(p.summary.costPerSolvedTaskUsd)} per solved trial\n${p.name}`)}"/><text x="${cx + 12}" y="${cy + dy}" style="fill:var(--text-primary);font-weight:500">${esc(p.name)}</text>`;
    })
    .join('');
  return `<div class="card"><h2>Pass rate against cost per solved trial</h2><p class="muted small" style="margin:-6px 0 12px">Higher and further left is better: more bugs fixed for less spend.</p>
<svg viewBox="0 0 ${width} ${height}" width="100%" style="max-width:${width}px" role="img" aria-label="Pass rate against cost per solved trial, one dot per variant">
${grid}<line x1="${pad.left}" x2="${width - pad.right}" y1="${y(0)}" y2="${y(0)}" stroke="var(--axis)"/>
<text x="${pad.left}" y="${height - 8}">$0</text><text x="${(pad.left + width - pad.right) / 2}" y="${height - 8}" text-anchor="middle">${esc(usd(maxCost / 2))}</text><text x="${width - pad.right}" y="${height - 8}" text-anchor="end">${esc(usd(maxCost))} per solved trial</text>
${dots}</svg></div>`;
}

/**
 * A run as one self-contained HTML file: no server, no network, light and dark. One variant gets
 * headline tiles; several get a pass-rate chart with 95% intervals, a summary table, comparisons
 * with the first, and pass rate against cost. Both get failure modes, a category breakdown, a
 * clickable task grid, filterable failures and optional inline diffs.
 */
function splitCard(rows: Array<{ name: string; summary: RunSummary }>): string {
  if (!rows.some((row) => row.summary.bySplit)) return '';
  const body = rows
    .map(({ name, summary }) => {
      const cell = (split: 'holdout' | 'dev') => {
        const st = summary.bySplit?.[split];
        if (!st) return '<span class="muted">—</span>';
        const rate = st.trials > 0 ? st.passed / st.trials : 0;
        return `<strong>${pct(rate)}</strong> <span class="muted small">(${st.passed}/${st.trials} · ${st.tasksSolved}/${st.tasks} tasks)</span>`;
      };
      return `<tr><td><strong>${esc(name)}</strong></td><td>${cell('holdout')}</td><td>${cell('dev')}</td></tr>`;
    })
    .join('\n');
  return `<div class="card"><h2>By split (holdout vs dev)</h2><p class="muted small" style="margin:-6px 0 12px">Tune prompts and rules on <code>dev</code>; judge comparisons on <code>holdout</code>.</p><div class="table-wrap"><table><thead><tr><th>Variant</th><th>Holdout</th><th>Dev</th></tr></thead><tbody>${body}</tbody></table></div></div>`;
}

export function htmlReport(
  title: string,
  records: TrialRecord[],
  comparison?: Comparison,
  options?: HtmlReportOptions,
): string {
  const byVariant = splitByVariant(records);
  const names = [...byVariant.keys()];
  const sections: string[] = [];
  if (options?.notices?.length) {
    sections.push(
      ...options.notices.map(
        (notice) => `<div class="notice"><strong>Note:</strong> ${esc(notice)}</div>`,
      ),
    );
  }
  const taskCount = new Set(records.map((r) => r.taskId)).size;
  const subtitle = `${names.length > 1 ? `${names.length} variants` : esc(names[0] ?? '—')} · ${taskCount} task${taskCount === 1 ? '' : 's'} · ${records.length} attempt${records.length === 1 ? '' : 's'}`;
  const holdoutOnly = hasHoldoutTasks(records);

  if (names.length > 1) {
    const rows = names.map((name) => ({ name, summary: summarize(byVariant.get(name) ?? []) }));
    sections.push(
      `<div class="card"><h2>Pass rate by variant</h2><p class="muted small" style="margin:-6px 0 12px">Bars show the pass rate; whiskers show the 95% Wilson interval.</p>${barChart(
        rows.map((row, index) => ({
          name: row.name,
          value: row.summary.passRate,
          label: pct(row.summary.passRate),
          ci: row.summary.interval,
          color: seriesColor(index),
          tip: `${pct(row.summary.passRate)} (${row.summary.passed}/${row.summary.trials}) · ${usd(row.summary.costUsd)}${row.summary.costEstimated ? ' est.' : ''}\n${row.name}`,
        })),
        1,
      )}${variantTable(rows)}</div>`,
    );
    sections.push(splitCard(rows));
    const [baselineName] = names;
    const baseAll = byVariant.get(baselineName as string) ?? [];
    for (const name of names.slice(1)) {
      const nextAll = byVariant.get(name) ?? [];
      const cmpBase = holdoutOnly ? filterBySplit(baseAll, 'holdout') : baseAll;
      const cmpNext = holdoutOnly ? filterBySplit(nextAll, 'holdout') : nextAll;
      sections.push(
        comparisonCard(
          compare(cmpBase, cmpNext),
          `${name} vs ${baselineName}${holdoutOnly ? ' (holdout only)' : ''}`,
        ),
      );
    }
    sections.push(costScatter(rows));
  } else {
    const summary = summarize(records);
    sections.push(tiles(summary));
    sections.push(splitCard([{ name: names[0] ?? 'run', summary }]));
    if (comparison) sections.push(comparisonCard(comparison, 'Compared with the baseline'));
  }

  sections.push(
    `<div class="grid-2 grid-wrap">${failureModes(records)}${categoryBreakdown(records)}</div>`,
    taskGrid(records, names),
    failures(records, names, options),
  );

  return `<!DOCTYPE html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${esc(title)}</title><style>${STYLE}</style></head>
<body><div class="viz-root"><main>
<header><div><h1>${esc(title)}</h1><p class="sub">${subtitle}</p></div><button type="button" class="theme-btn" id="theme-toggle">Dark mode</button></header>
${sections.filter(Boolean).join('\n')}
<footer>Made by <strong>hindsight-bench</strong>. Self-contained report — no network calls; full records live in the run's JSONL file.</footer>
</main><div id="tooltip" role="tooltip"></div></div>
<script>${SCRIPT}</script></body></html>
`;
}
