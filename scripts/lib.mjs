import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

export const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
export const config = JSON.parse(readFileSync(join(ROOT, 'config.json'), 'utf8'));

export const DAY_MS = 24 * 60 * 60 * 1000;

// Statuses ordered from best to worst; `unknown` is left out of uptime.
export const STATUS_RANK = { up: 0, unknown: 1, degraded: 2, down: 3 };

export function readJson(path, fallback) {
  try {
    return JSON.parse(readFileSync(path, 'utf8'));
  } catch {
    return fallback;
  }
}

export function writeJson(path, value) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `${JSON.stringify(value, null, 1)}\n`);
}

export function dayOf(date) {
  return new Date(date).toISOString().slice(0, 10);
}

// The last `count` UTC days, oldest first, ending today.
export function lastDays(count, now = Date.now()) {
  const days = [];
  for (let index = count - 1; index >= 0; index -= 1) {
    days.push(dayOf(now - index * DAY_MS));
  }
  return days;
}

// Share of measured time a component was not down; null when nothing was measured.
export function uptime(totals) {
  const measured = (totals.up ?? 0) + (totals.degraded ?? 0) + (totals.down ?? 0);
  if (measured === 0) return null;
  return ((totals.up ?? 0) + (totals.degraded ?? 0)) / measured;
}

export function sumDays(byDay, days) {
  const totals = { up: 0, degraded: 0, down: 0, unknown: 0 };
  for (const day of days) {
    const entry = byDay?.[day];
    if (!entry) continue;
    for (const key of Object.keys(totals)) totals[key] += entry[key] ?? 0;
  }
  return totals;
}

export function github() {
  const token = process.env.GITHUB_TOKEN;
  const repository = process.env.GITHUB_REPOSITORY;
  if (!repository) return null;
  return async function request(method, path, body) {
    const headers = {
      accept: 'application/vnd.github+json',
      'x-github-api-version': '2022-11-28',
      'user-agent': 'loopy-status',
    };
    if (token) headers.authorization = `Bearer ${token}`;
    if (body) headers['content-type'] = 'application/json';
    const response = await fetch(`https://api.github.com/repos/${repository}${path}`, {
      method,
      headers,
      body: body ? JSON.stringify(body) : undefined,
    });
    if (!response.ok && response.status !== 422) {
      throw new Error(`GitHub ${method} ${path}: ${response.status} ${await response.text()}`);
    }
    return response.status === 204 ? null : response.json();
  };
}
