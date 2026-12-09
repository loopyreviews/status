// Builds the static status page from the data directory and the repository's incident issues.
// Usage: node scripts/build.mjs <data directory> <output directory>
import { copyFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { DAY_MS, ROOT, STATUS_RANK, config, dayOf, github, lastDays, readJson, sumDays, uptime, writeJson } from './lib.mjs';

const dataDir = process.argv[2] ?? 'data';
const outDir = process.argv[3] ?? 'site';

// Only the team's words reach the public page: anyone can open an issue on a public repository.
const TRUSTED = new Set(['OWNER', 'MEMBER', 'COLLABORATOR']);
const BOT = 'github-actions[bot]';
const trusted = (item) => TRUSTED.has(item.author_association) || item.user?.login === BOT;

// The UI kit's wordmark drawn inline, filled with the text colour, as tryloopy.app's header draws it;
// an <img> of it can be rasterized at low resolution by some browsers.
const WORDMARK = readFileSync(join(ROOT, 'assets', 'loopy-wordmark-ink.svg'), 'utf8')
  .replace('<svg ', '<svg class="wordmark" role="img" aria-label="Loopy" ')
  .replace(/ width="802" height="312"/, '')
  .replaceAll('#1A1A17', 'currentColor');

const STATUS_TEXT = {
  up: 'Operational',
  degraded: 'Degraded',
  down: 'Outage',
  unknown: 'No data',
};

const escape = (text) =>
  String(text ?? '').replace(/[&<>"']/g, (char) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char]);

// A small, safe subset of Markdown: paragraphs, line breaks, **bold**, `code` and https links.
function markdown(text) {
  return String(text ?? '')
    .replace(/\r/g, '')
    .split(/\n{2,}/)
    .map((block) => block.trim())
    .filter(Boolean)
    .map((block) => {
      const html = escape(block)
        .replace(/`([^`]+)`/g, '<code>$1</code>')
        .replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')
        .replace(/\[([^\]]+)\]\((https:\/\/[^)\s]+)\)/g, '<a href="$2" rel="noopener">$1</a>')
        .replace(/\n/g, '<br>');
      return `<p>${html}</p>`;
    })
    .join('');
}

const percent = (value) => (value === null ? '—' : `${(Math.floor(value * 10000) / 100).toFixed(2)}%`);

function dayClass(totals) {
  const measured = totals.up + totals.degraded + totals.down;
  if (measured === 0) return 'none';
  const downShare = totals.down / measured;
  if (downShare >= 0.05) return 'down';
  if (downShare > 0) return 'partial';
  if (totals.degraded > 0) return 'degraded';
  return 'up';
}

function minutes(seconds) {
  const value = Math.round(seconds / 60);
  if (value < 60) return `${value} min`;
  return `${Math.floor(value / 60)} h ${value % 60} min`;
}

async function loadIssues() {
  const api = github();
  if (!api) return [];
  try {
    const since = new Date(Date.now() - config.historyDays * DAY_MS).toISOString();
    const issues = await api('GET', `/issues?labels=incident&state=all&per_page=50&since=${since}`);
    const kept = issues.filter((issue) => !issue.pull_request && trusted(issue));
    for (const issue of kept) {
      const comments = issue.comments > 0 ? await api('GET', `/issues/${issue.number}/comments?per_page=100`) : [];
      issue.updates = comments.filter(trusted);
    }
    return kept;
  } catch (error) {
    console.error(`Incident issues not loaded: ${error.message}`);
    return [];
  }
}

// One list of incidents: those the checks opened, joined with their issues' updates, then issues the
// team opened by hand.
function mergeIncidents(autoIncidents, issues) {
  const byNumber = new Map(issues.map((issue) => [issue.number, issue]));
  const names = new Map(config.components.map((component) => [component.id, component.name]));
  const incidents = autoIncidents.map((incident) => {
    const issue = incident.issue ? byNumber.get(incident.issue) : null;
    byNumber.delete(incident.issue);
    return {
      title: issue?.title ?? incident.title,
      components: [names.get(incident.component)].filter(Boolean),
      startedAt: incident.startedAt,
      resolvedAt: incident.resolvedAt,
      url: issue?.html_url ?? null,
      summary: null,
      updates: (issue?.updates ?? []).map((comment) => ({ at: comment.created_at, body: comment.body })),
    };
  });
  for (const issue of byNumber.values()) {
    if (issue.labels.some((label) => label.name === 'auto')) continue;
    const components = issue.labels
      .map((label) => label.name)
      .filter((name) => name.startsWith('component:'))
      .map((name) => names.get(name.slice('component:'.length)))
      .filter(Boolean);
    incidents.push({
      title: issue.title,
      components,
      startedAt: issue.created_at,
      resolvedAt: issue.state === 'closed' ? issue.closed_at : null,
      url: issue.html_url,
      summary: issue.body,
      updates: issue.updates.map((comment) => ({ at: comment.created_at, body: comment.body })),
    });
  }
  return incidents.sort((a, b) => b.startedAt.localeCompare(a.startedAt));
}

function overall(components, incidents) {
  const worst = components.reduce((acc, component) => Math.max(acc, STATUS_RANK[component.status]), 0);
  const down = components.filter((component) => component.status === 'down').length;
  const open = incidents.filter((incident) => !incident.resolvedAt);
  if (down > 0 && down >= components.length / 2) return { level: 'down', text: 'Major outage' };
  if (down > 0) return { level: 'down', text: 'Partial outage' };
  if (worst >= STATUS_RANK.degraded || open.length > 0) return { level: 'degraded', text: 'Some systems are degraded' };
  return { level: 'up', text: 'All systems operational' };
}

function sparkline(points) {
  const values = points.filter(([, , ms]) => typeof ms === 'number');
  if (values.length < 2) return '';
  const width = 240;
  const height = 28;
  const first = values[0][0];
  const span = Math.max(1, values.at(-1)[0] - first);
  const max = Math.max(...values.map(([, , ms]) => ms), 500);
  const path = values
    .map(([at, , ms], index) => {
      const x = ((at - first) / span) * width;
      const y = height - 2 - (ms / max) * (height - 4);
      return `${index === 0 ? 'M' : 'L'}${x.toFixed(1)},${y.toFixed(1)}`;
    })
    .join(' ');
  const average = Math.round(values.reduce((acc, [, , ms]) => acc + ms, 0) / values.length);
  return `<div class="latency"><svg viewBox="0 0 ${width} ${height}" preserveAspectRatio="none" aria-hidden="true"><path d="${path}"/></svg><span>${average} ms avg, 24 h</span></div>`;
}

function renderComponent(component) {
  const bars = component.days
    .map((day) => {
      const label = day.uptime === null ? `${day.day}: no data` : `${day.day}: ${percent(day.uptime)} up${day.down > 0 ? `, down ${minutes(day.down)}` : ''}${day.degraded > 0 ? `, degraded ${minutes(day.degraded)}` : ''}`;
      return `<li class="bar ${day.className}" title="${escape(label)}" aria-label="${escape(label)}"></li>`;
    })
    .join('');
  return `
    <section class="component" id="${escape(component.id)}">
      <div class="component-head">
        <div>
          <h3>${escape(component.name)}</h3>
          <p class="muted">${escape(component.description)}</p>
        </div>
        <span class="pill ${component.status}" title="${escape(component.detail)}">${STATUS_TEXT[component.status]}</span>
      </div>
      <ol class="bars" aria-label="Daily uptime, last ${config.historyDays} days">${bars}</ol>
      <div class="component-foot muted">
        <span><span class="long">${config.historyDays} days ago</span><span class="short">30 days ago</span></span>
        <span class="uptime">${component.uptime90 === null ? 'No data yet' : `${percent(component.uptime90)} uptime over ${config.historyDays} days`}</span>
        <span>Today</span>
      </div>
      ${component.sparkline}
    </section>`;
}

function renderIncident(incident) {
  const updates = incident.updates
    .map((update) => `<li><time datetime="${escape(update.at)}">${escape(update.at)}</time>${markdown(update.body)}</li>`)
    .join('');
  const state = incident.resolvedAt ? 'resolved' : 'ongoing';
  return `
    <article class="incident ${state}">
      <header>
        <h3>${incident.url ? `<a href="${escape(incident.url)}" rel="noopener">${escape(incident.title)}</a>` : escape(incident.title)}</h3>
        <span class="pill ${incident.resolvedAt ? 'up' : 'down'}">${incident.resolvedAt ? 'Resolved' : 'Ongoing'}</span>
      </header>
      <p class="muted">
        ${incident.components.length ? `${escape(incident.components.join(', '))} · ` : ''}
        Started <time datetime="${escape(incident.startedAt)}">${escape(incident.startedAt)}</time>${incident.resolvedAt ? ` · resolved <time datetime="${escape(incident.resolvedAt)}">${escape(incident.resolvedAt)}</time> (${minutes((Date.parse(incident.resolvedAt) - Date.parse(incident.startedAt)) / 1000)})` : ''}
      </p>
      ${incident.summary ? markdown(incident.summary) : ''}
      ${updates ? `<ol class="updates">${updates}</ol>` : ''}
    </article>`;
}

function render({ components, incidents, status, checkedAt }) {
  const ongoing = incidents.filter((incident) => !incident.resolvedAt);
  const past = incidents.filter((incident) => incident.resolvedAt);
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escape(config.title)}</title>
<meta name="description" content="Live and historical status of Loopy: the app, code reviews, the Mac app, the website and docs.">
<link rel="icon" href="favicon.svg" type="image/svg+xml">
<link rel="alternate" type="application/json" href="status.json">
<link rel="stylesheet" href="style.css">
</head>
<body>
<main>
  <header class="top">
    <a class="brand" href="${escape(config.homepage)}" aria-label="Loopy home">${WORDMARK}<span>status</span></a>
    <a class="muted" href="${escape(config.homepage)}">tryloopy.app →</a>
  </header>

  <div id="stale" class="notice" hidden>Checks are running late. Statuses below are from the last check.</div>

  <section class="banner ${status.level}">
    <h1>${escape(status.text)}</h1>
    <p>Last checked <time id="checked" datetime="${escape(checkedAt)}">${escape(checkedAt)}</time></p>
  </section>

  ${ongoing.length ? `<section class="incidents"><h2>Ongoing incidents</h2>${ongoing.map(renderIncident).join('')}</section>` : ''}

  <section class="components">
    <h2>Components</h2>
    ${components.map(renderComponent).join('')}
    <ul class="legend muted" aria-label="Legend">
      <li><span class="bar up"></span>Operational</li>
      <li><span class="bar degraded"></span>Degraded</li>
      <li><span class="bar partial"></span>Brief outage</li>
      <li><span class="bar down"></span>Outage</li>
      <li><span class="bar none"></span>No data</li>
    </ul>
  </section>

  <section class="incidents">
    <h2>Past incidents</h2>
    ${past.length ? past.map(renderIncident).join('') : `<p class="muted">No incidents in the last ${config.historyDays} days.</p>`}
  </section>

  <footer class="muted">
    <p>Checked every few minutes from outside Loopy's own servers. Review health is an aggregate of all organizations' reviews; no names or code are published. <a href="status.json">status.json</a></p>
  </footer>
</main>
<script>
  const STALE_MS = 20 * 60 * 1000;
  const format = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' });
  const relative = new Intl.RelativeTimeFormat(undefined, { numeric: 'auto' });
  function ago(date) {
    const minutes = Math.round((date - Date.now()) / 60000);
    if (Math.abs(minutes) < 60) return relative.format(minutes, 'minute');
    const hours = Math.round(minutes / 60);
    if (Math.abs(hours) < 48) return relative.format(hours, 'hour');
    return format.format(date);
  }
  for (const node of document.querySelectorAll('time[datetime]')) {
    const date = new Date(node.getAttribute('datetime'));
    if (Number.isNaN(date.getTime())) continue;
    node.textContent = node.id === 'checked' ? ago(date) : format.format(date);
    node.title = date.toISOString();
  }
  const checked = new Date(document.getElementById('checked').getAttribute('datetime'));
  if (Date.now() - checked.getTime() > STALE_MS) document.getElementById('stale').hidden = false;
  setTimeout(() => location.reload(), 5 * 60 * 1000);
</script>
</body>
</html>
`;
}

async function main() {
  const state = readJson(join(dataDir, 'state.json'), { checkedAt: null, components: {} });
  const daily = readJson(join(dataDir, 'daily.json'), {});
  const recent = readJson(join(dataDir, 'recent.json'), {});
  const autoIncidents = readJson(join(dataDir, 'incidents.json'), []);
  const issues = await loadIssues();
  const incidents = mergeIncidents(autoIncidents, issues);

  const days = lastDays(config.historyDays);
  const components = config.components.map((component) => {
    const current = state.components[component.id] ?? { status: 'unknown', detail: 'No data' };
    const byDay = daily[component.id] ?? {};
    return {
      id: component.id,
      name: component.name,
      description: component.description,
      status: current.status,
      detail: current.detail,
      since: current.since ?? null,
      uptimeToday: uptime(sumDays(byDay, days.slice(-1))),
      uptime7d: uptime(sumDays(byDay, days.slice(-7))),
      uptime30d: uptime(sumDays(byDay, days.slice(-30))),
      uptime90: uptime(sumDays(byDay, days)),
      days: days.map((day) => {
        const totals = sumDays(byDay, [day]);
        return { day, ...totals, uptime: uptime(totals), className: dayClass(totals) };
      }),
      sparkline: sparkline(recent[component.id] ?? []),
    };
  });
  const status = overall(components, incidents);
  const checkedAt = state.checkedAt ?? new Date().toISOString();

  mkdirSync(outDir, { recursive: true });
  writeFileSync(join(outDir, 'index.html'), render({ components, incidents, status, checkedAt }));
  copyFileSync(join(ROOT, 'assets', 'style.css'), join(outDir, 'style.css'));
  copyFileSync(join(ROOT, 'assets', 'favicon.svg'), join(outDir, 'favicon.svg'));
  copyFileSync(join(ROOT, 'assets', 'satoshi-variable.woff2'), join(outDir, 'satoshi-variable.woff2'));
  writeJson(join(outDir, 'status.json'), {
    status: status.level,
    description: status.text,
    checkedAt,
    components: components.map((component) => ({
      id: component.id,
      name: component.name,
      status: component.status,
      since: component.since,
      uptime: {
        today: component.uptimeToday,
        week: component.uptime7d,
        month: component.uptime30d,
        [`${config.historyDays}d`]: component.uptime90,
      },
    })),
    incidents: incidents.map(({ title, components: names, startedAt, resolvedAt, url }) => ({
      title,
      components: names,
      startedAt,
      resolvedAt,
      url,
    })),
  });
  console.log(`Built ${join(outDir, 'index.html')}: ${status.text}, ${incidents.length} incidents (${dayOf(Date.now())}).`);
}

await main();
