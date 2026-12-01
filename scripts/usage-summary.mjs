#!/usr/bin/env node
/**
 * Summarise the usage log written by src/http.js (MCP_USAGE_LOG, one JSON line per POST /mcp).
 *
 *   node scripts/usage-summary.mjs /path/to/usage.jsonl [--days 14]
 *
 * Per day: requests, connections (initialize calls) by client, tool calls by tool, distinct search
 * queries (by hash) and failed requests. A connection is the nearest thing to a conversation the
 * stateless server can see: a client initializes once when it attaches the connector.
 */
import { readFileSync } from 'node:fs';

const file = process.argv[2];
if (!file) { console.error('usage: node scripts/usage-summary.mjs <usage.jsonl> [--days N]'); process.exit(2); }
const di = process.argv.indexOf('--days');
const days = di > 0 ? Number(process.argv[di + 1]) : 14;
const since = new Date(Date.now() - days * 86400e3).toISOString().slice(0, 10);

const byDay = new Map();
const day = (d) => byDay.get(d) || byDay.set(d, { requests: 0, failed: 0, clients: {}, tools: {}, queries: new Set() }).get(d);
const bump = (o, k) => { o[k] = (o[k] || 0) + 1; };

for (const line of readFileSync(file, 'utf8').split('\n')) {
  if (!line.trim()) continue;
  let r; try { r = JSON.parse(line); } catch { continue; }
  const d = String(r.ts || '').slice(0, 10);
  if (d < since) continue;
  const s = day(d);
  s.requests++;
  if (r.status >= 400) s.failed++;
  for (const c of r.calls || []) {
    if (c.rpc === 'initialize') bump(s.clients, String(c.client || '?').split('/')[0]);
    if (c.rpc === 'tools/call') { bump(s.tools, c.tool || '?'); if (c.queryHash) s.queries.add(c.queryHash); }
  }
}

const fmt = (o) => Object.entries(o).sort((a, b) => b[1] - a[1]).map(([k, v]) => `${k} ${v}`).join(', ') || '—';
for (const d of [...byDay.keys()].sort()) {
  const s = byDay.get(d);
  console.log(`${d}  requests ${s.requests} (failed ${s.failed})  connections: ${fmt(s.clients)}`);
  console.log(`            tool calls: ${fmt(s.tools)}  ·  distinct searches ${s.queries.size}`);
}
