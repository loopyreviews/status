// Checks every component once, then records the result in the data directory:
//   state.json      each component's current status and open incident
//   daily.json      seconds spent in each status per UTC day, per component
//   recent.json     the last 24 hours of checks, for the response-time line
//   incidents.json  incidents the checks opened and closed on their own
// Usage: node scripts/check.mjs <data directory>
import { join } from 'node:path';

import { DAY_MS, config, dayOf, github, readJson, writeJson } from './lib.mjs';

const dataDir = process.argv[2] ?? 'data';
const TIMEOUT_MS = 15_000;
const SLOW_MS = 5_000;
const RETRY_DELAY_MS = 5_000;
// A gap longer than this between two runs is not counted toward any status.
const MAX_GAP_SECONDS = 15 * 60;
const DEFAULT_GAP_SECONDS = 5 * 60;
const USER_AGENT = `loopy-status (+${config.site})`;

const REVIEW_LEVELS = {
  ok: { status: 'up', detail: 'Reviews are finishing normally' },
  idle: { status: 'up', detail: 'Few reviews in the last hour' },
  degraded: { status: 'degraded', detail: 'More reviews than usual are failing' },
  failing: { status: 'down', detail: 'Most reviews are failing' },
};
const MAC_LEVELS = {
  connected: { status: 'up', detail: 'Macs are connected' },
  none: { status: 'degraded', detail: 'No Mac is connected right now' },
};

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function request(component) {
  const started = performance.now();
  const response = await fetch(component.url, {
    method: component.method ?? 'GET',
    redirect: 'follow',
    signal: AbortSignal.timeout(TIMEOUT_MS),
    headers: { 'user-agent': USER_AGENT, 'cache-control': 'no-cache' },
  });
  const body = component.method === 'HEAD' ? '' : await response.text();
  return { response, body, ms: Math.round(performance.now() - started) };
}

async function checkHttp(component) {
  try {
    const { response, body, ms } = await request(component);
    if (!response.ok) return { status: 'down', detail: `HTTP ${response.status}`, ms };
    if (component.expectBody && !body.includes(component.expectBody)) {
      return { status: 'down', detail: 'Unexpected response', ms };
    }
    if (ms > SLOW_MS) return { status: 'degraded', detail: 'Slow to respond', ms };
    return { status: 'up', detail: 'Operational', ms };
  } catch (error) {
    const timedOut = error?.name === 'TimeoutError';
    return { status: 'down', detail: timedOut ? 'Timed out' : 'No connection', ms: null };
  }
}

// Review health comes from Loopy's own aggregate endpoint. When Loopy itself is unreachable the API
// component already says so, so these read as unknown rather than as a second outage.
const summaries = new Map();
function summary(url) {
  if (!summaries.has(url)) {
    summaries.set(
      url,
      (async () => {
        try {
          const { response, body } = await request({ url });
          if (!response.ok) return null;
          return JSON.parse(body);
        } catch {
          return null;
        }
      })(),
    );
  }
  return summaries.get(url);
}

async function checkSummary(component, key, levels) {
  const data = await summary(component.url);
  const level = data?.[key];
  if (!level || !levels[level]) return { status: 'unknown', detail: 'No data', ms: null };
  return { ...levels[level], ms: null };
}

async function checkOnce(component) {
  switch (component.check) {
    case 'http':
      return checkHttp(component);
    case 'reviews':
      return checkSummary(component, 'reviews', REVIEW_LEVELS);
    case 'macs':
      return checkSummary(component, 'macs', MAC_LEVELS);
    default:
      throw new Error(`Unknown check ${component.check}`);
  }
}

// One retry, so a single dropped connection is not reported.
async function check(component) {
  const first = await checkOnce(component);
  if (first.status !== 'down' || component.check !== 'http') return first;
  await sleep(RETRY_DELAY_MS);
  return checkOnce(component);
}

function transition(previous, result, now) {
  const failures = result.status === 'down' ? (previous?.failures ?? 0) + 1 : 0;
  let status = result.status;
  let detail = result.detail;
  // A component is down only after it fails `downAfterFailures` runs in a row; before that it shows
  // as degraded, so one bad minute does not open an incident.
  if (status === 'down' && failures < config.downAfterFailures && previous?.status !== 'down') {
    status = 'degraded';
    detail = `${result.detail} (checking again)`;
  }
  const changed = status !== previous?.status;
  return {
    status,
    detail,
    ms: result.ms,
    failures,
    firstFailureAt: failures === 1 ? now : (previous?.firstFailureAt ?? null),
    since: changed ? now : (previous?.since ?? now),
    incident: previous?.incident ?? null,
  };
}

function addTime(daily, id, day, status, seconds) {
  daily[id] ??= {};
  daily[id][day] ??= { up: 0, degraded: 0, down: 0, unknown: 0 };
  daily[id][day][status] += seconds;
}

async function openIssue(api, component, incident) {
  const labels = ['incident', 'auto', `component:${component.id}`];
  for (const name of labels) {
    await api('POST', '/labels', { name, color: name === 'incident' ? 'd73a4a' : 'ededed' });
  }
  const issue = await api('POST', '/issues', {
    title: incident.title,
    labels,
    body: [
      `Automatic checks found **${component.name}** down since ${incident.startedAt} (UTC).`,
      '',
      `Last result: ${incident.detail}.`,
      '',
      'This issue closes itself once the checks pass again. Comments from the Loopy team appear on the status page as updates.',
    ].join('\n'),
  });
  return issue?.number ?? null;
}

async function closeIssue(api, incident) {
  const minutes = Math.max(1, Math.round((Date.parse(incident.resolvedAt) - Date.parse(incident.startedAt)) / 60_000));
  await api('POST', `/issues/${incident.issue}/comments`, {
    body: `Resolved: checks passing again since ${incident.resolvedAt} (UTC), after about ${minutes} minute${minutes === 1 ? '' : 's'}.`,
  });
  await api('PATCH', `/issues/${incident.issue}`, { state: 'closed', state_reason: 'completed' });
}

async function main() {
  const now = new Date().toISOString();
  const statePath = join(dataDir, 'state.json');
  const dailyPath = join(dataDir, 'daily.json');
  const recentPath = join(dataDir, 'recent.json');
  const incidentsPath = join(dataDir, 'incidents.json');

  const state = readJson(statePath, { checkedAt: null, components: {} });
  const daily = readJson(dailyPath, {});
  const recent = readJson(recentPath, {});
  const incidents = readJson(incidentsPath, []);
  const api = process.env.GITHUB_TOKEN ? github() : null;

  const gap = state.checkedAt ? (Date.parse(now) - Date.parse(state.checkedAt)) / 1000 : DEFAULT_GAP_SECONDS;
  const seconds = gap > 0 && gap <= MAX_GAP_SECONDS ? Math.round(gap) : DEFAULT_GAP_SECONDS;

  const results = await Promise.all(config.components.map(check));
  const cutoff = Date.parse(now) - DAY_MS;

  for (const [index, component] of config.components.entries()) {
    const previous = state.components[component.id];
    const next = transition(previous, results[index], now);

    addTime(daily, component.id, dayOf(now), next.status, seconds);
    recent[component.id] = [
      ...(recent[component.id] ?? []).filter(([at]) => at * 1000 >= cutoff),
      [Math.round(Date.parse(now) / 1000), next.status[0], next.ms],
    ];

    if (next.status === 'down' && !next.incident) {
      const incident = {
        id: `${component.id}-${next.firstFailureAt}`,
        component: component.id,
        title: `${component.name} is down`,
        detail: next.detail,
        startedAt: next.firstFailureAt ?? now,
        resolvedAt: null,
        issue: null,
      };
      if (api) {
        try {
          incident.issue = await openIssue(api, component, incident);
        } catch (error) {
          console.error(error.message);
        }
      }
      incidents.push(incident);
      next.incident = incident.id;
    } else if (next.incident && next.status !== 'down' && next.status !== 'unknown' && next.failures === 0) {
      const incident = incidents.find((entry) => entry.id === next.incident);
      if (incident) {
        incident.resolvedAt = now;
        if (api && incident.issue) {
          try {
            await closeIssue(api, incident);
          } catch (error) {
            console.error(error.message);
          }
        }
      }
      next.incident = null;
    }

    state.components[component.id] = next;
    console.log(`${component.id.padEnd(10)} ${next.status.padEnd(8)} ${next.ms ?? '-'}ms ${next.detail}`);
  }

  state.checkedAt = now;
  const oldest = dayOf(Date.parse(now) - config.historyDays * DAY_MS);
  for (const byDay of Object.values(daily)) {
    for (const day of Object.keys(byDay)) if (day < oldest) delete byDay[day];
  }
  const keepIncidents = incidents.filter((entry) => !entry.resolvedAt || entry.resolvedAt.slice(0, 10) >= oldest);

  writeJson(statePath, state);
  writeJson(dailyPath, daily);
  writeJson(recentPath, recent);
  writeJson(incidentsPath, keepIncidents);
}

await main();
