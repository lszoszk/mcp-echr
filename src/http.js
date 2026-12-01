#!/usr/bin/env node
/**
 * mcp-echr — HTTP (Streamable HTTP) entry point.
 *
 * Serves the same seven tools as the stdio entry over MCP's Streamable HTTP transport, so remote
 * clients (claude.ai custom connectors, Claude Code with --transport http, Cowork) can reach it at
 * a URL. Stateless: a fresh server + transport per request, which is safe because the tools hold no
 * session state; answers are plain JSON (no SSE stream), so any HTTP proxy can forward them.
 *
 * On the HUDOC Researcher VM it runs in a container on the API's Docker network with no published
 * port; the API forwards https://<host>/echr-api/mcp to it.
 *
 * Config (env):
 *   PORT            listen port              (default 8007)
 *   HOST            bind address             (default 0.0.0.0 — reachable only on the Docker network)
 *   MCP_AUTH_TOKEN  optional bearer token; when set, requests must send
 *                   `Authorization: Bearer <token>` or `X-API-Key: <token>`
 *   MCP_GUIDE_URL   page a browser GET is pointed to
 *   MCP_USAGE_LOG   optional JSON-lines file for the usage log (one line per POST /mcp); stdout when unset
 *   MCP_LOG_QUERY_TEXT  "1" to store search text (first 200 characters); by default only a hash and the length
 *   plus the ECHR_* vars consumed by ./server.js (ECHR_API_BASE: the API, e.g. http://echr-api:8000/api)
 */
import { appendFile } from 'node:fs';
import { createHash } from 'node:crypto';
import express from 'express';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { buildServer, config } from './server.js';

const PORT = Number(process.env.PORT || 8007);
const HOST = process.env.HOST || '0.0.0.0';
const AUTH_TOKEN = process.env.MCP_AUTH_TOKEN || '';
const GUIDE_URL = process.env.MCP_GUIDE_URL || 'https://lszoszk.github.io/ECHR-Dashboard/about.html#mcp';

const app = express();
app.use(express.json({ limit: '1mb' }));

app.get('/health', (_req, res) => {
  res.json({ status: 'ok', server: 'mcp-echr', transport: 'streamable-http', api: config.API_BASE });
});

function authorized(req) {
  if (!AUTH_TOKEN) return true;
  const auth = req.headers['authorization'];
  if (typeof auth === 'string' && auth.replace(/^Bearer\s+/i, '').trim() === AUTH_TOKEN) return true;
  return req.headers['x-api-key'] === AUTH_TOKEN;
}

// Usage log: which clients connect and which tools they call, so the operator can count conversations
// and see how the connector is used. One JSON line per request. No IP address (the API in front forwards
// none; nginx keeps its own access log) and, unless MCP_LOG_QUERY_TEXT=1, no search text: a query is
// logged as a short hash (repeats of one query can be counted) and its length.
const USAGE_LOG = process.env.MCP_USAGE_LOG || '';
const LOG_QUERY_TEXT = process.env.MCP_LOG_QUERY_TEXT === '1';
const FILTER_ARGS = ['articles', 'states', 'sections', 'importance', 'doc_types', 'date_from', 'date_to',
  'group', 'sort', 'language', 'translations', 'limit'];
const hash10 = (s) => createHash('sha256').update(s).digest('hex').slice(0, 10);

function describeCall(msg) {
  if (!msg || typeof msg !== 'object') return { rpc: '?' };
  const out = { rpc: msg.method || (msg.error ? 'error' : 'result' in msg ? 'response' : 'invalid') };
  const p = msg.params || {};
  if (msg.method === 'initialize') {
    const ci = p.clientInfo || {};
    out.client = `${ci.name || '?'}/${ci.version || '?'}`;
    if (p.protocolVersion) out.protocol = p.protocolVersion;
  } else if (msg.method === 'tools/call') {
    const a = p.arguments || {};
    out.tool = p.name;
    out.args = Object.keys(a).sort();
    if (typeof a.query === 'string' && a.query.trim()) {
      const q = a.query.trim();
      out.queryHash = hash10(q.toLowerCase());
      out.queryLen = q.length;
      if (LOG_QUERY_TEXT) out.query = q.slice(0, 200);
    }
    if (a.case_id) out.caseId = String(a.case_id).slice(0, 40);
    for (const k of FILTER_ARGS) if (a[k] !== undefined && a[k] !== null) out[k] = a[k];
  }
  return out;
}

function logUsage(req, res, started) {
  const calls = (Array.isArray(req.body) ? req.body : [req.body]).map(describeCall);
  const rec = { ts: new Date().toISOString(), status: res.statusCode, ms: Date.now() - started };
  const session = req.headers['mcp-session-id'];
  if (session) rec.session = String(session).slice(0, 64);
  rec.calls = calls;
  const line = JSON.stringify(rec);
  if (!USAGE_LOG) return console.log(line);
  appendFile(USAGE_LOG, line + '\n', (err) => { if (err) console.error('[mcp-http] usage log:', err.message); });
}

const jsonRpcError = (res, status, code, message) =>
  res.status(status).json({ jsonrpc: '2.0', error: { code, message }, id: null });

app.post('/mcp', async (req, res) => {
  const started = Date.now();
  res.on('finish', () => logUsage(req, res, started));
  if (!authorized(req)) return jsonRpcError(res, 401, -32001, 'Unauthorized');
  try {
    const server = buildServer();
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    res.on('close', () => { transport.close(); server.close(); });
    await server.connect(transport);
    await transport.handleRequest(req, res, req.body);
  } catch (err) {
    console.error('[mcp-http] request error:', err);
    if (!res.headersSent) jsonRpcError(res, 500, -32603, 'Internal server error');
  }
});

// A person who pastes the connector address into a browser gets a short page instead of the
// JSON-RPC 405 the Streamable HTTP spec requires for GET; MCP clients never ask for text/html.
const wantsHtml = (req) => String(req.headers.accept || '').includes('text/html');
app.get('/mcp', (req, res) => {
  if (wantsHtml(req)) {
    return res.type('html').send(`<!doctype html><meta charset="utf-8"><title>HUDOC Researcher · MCP</title>
<body style="font:16px/1.5 Georgia,serif;max-width:640px;margin:48px auto;padding:0 16px;color:#242328">
<h1 style="font-weight:500">HUDOC Researcher — MCP connector</h1>
<p>This address is for AI assistants, not for a browser. Add it as a custom connector in Claude
(Settings → Connectors → Add custom connector) or in Claude Code:
<code>claude mcp add --transport http echr https://150.254.115.204/echr-api/mcp</code></p>
<p><a href="${GUIDE_URL}">How to set it up</a> · <a href="https://lszoszk.github.io/ECHR-Dashboard/">HUDOC Researcher</a></p></body>`);
  }
  return jsonRpcError(res, 405, -32000, 'Method not allowed (stateless server: use POST /mcp).');
});
app.delete('/mcp', (_req, res) => jsonRpcError(res, 405, -32000, 'Method not allowed (stateless server).'));

app.listen(PORT, HOST, () => {
  console.error(`mcp-echr (streamable-http) on http://${HOST}:${PORT}/mcp · API ${config.API_BASE}`);
});
