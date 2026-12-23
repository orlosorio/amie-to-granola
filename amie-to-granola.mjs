#!/usr/bin/env node
// amie-to-granola
// Copy every meeting transcript from Amie into Granola.
//
// - Zero dependencies: one file, runs on Node.js 18+.
// - Signs in to Amie and Granola in your browser (OAuth). No API keys, no passwords in this file.
// - Saves a full local backup of every Amie note (transcript, summary, metadata).
// - Safe to re-run: never duplicates, always resumes where it stopped.
//
// Usage:
//   node amie-to-granola.mjs --test      import 3 meetings first, to check the result
//   node amie-to-granola.mjs             import everything
//   node amie-to-granola.mjs --help      all options
//
// Not affiliated with Amie or Granola. MIT License.

import http from 'node:http';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const AMIE_URL = process.env.AMIE_MCP_URL || 'https://mcp.amie.so/mcp';
const GRANOLA_URL = process.env.GRANOLA_MCP_URL || 'https://mcp.granola.ai/mcp';
const VERSION = '1.1.0';
const argv = process.argv.slice(2);
const has = (f) => argv.includes(f);
const opt = (f) => { const i = argv.indexOf(f); return i >= 0 && argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[i + 1] : null; };
const DATA_DIR = path.resolve(opt('--dir') || process.env.A2G_DIR || path.join(os.homedir(), 'amie-to-granola'));
const BACKUP_DIR = path.join(DATA_DIR, 'amie-backup');
const EXPORT_DIR = path.join(DATA_DIR, 'amie-export');
const STATE_FILE = path.join(DATA_DIR, 'progress.json');
const LOG_FILE = path.join(DATA_DIR, 'run.log');
const BASE_PORT = 53682;
const PART_CHARS = 90000; // Granola accepts up to 100,000 characters per call
const UNTIMED_MAX = 200000;
const MAX_LINE_CHARS = 9000;
const GENERIC_TITLES = new Set(['ad-hoc meeting', 'untitled', 'untitled meeting', '']);
const EMAIL_RE = /^(?:[A-Za-z0-9_'+\-]+\.)*[A-Za-z0-9_'+\-]*[A-Za-z0-9_+-]@(?:[A-Za-z0-9][A-Za-z0-9\-]*\.)+[A-Za-z]{2,}$/;

const TEST_N = has('--test') ? (parseInt(opt('--test'), 10) || 3) : 0;
const EXPORT = has('--export');
const MIN_SECONDS = opt('--min-seconds') !== null ? Math.max(0, parseInt(opt('--min-seconds'), 10) || 0) : (has('--include-short') || EXPORT ? 0 : 120);
const BACKUP_ONLY = has('--backup-only') || EXPORT;
const KEEP_TITLES = has('--keep-titles');
const OLDEST_FIRST = has('--oldest-first');
const SINCE = opt('--since');
const UNTIL = opt('--until');

const HELP = `amie-to-granola ${VERSION}
Copy every meeting transcript from Amie into Granola.

Usage
  node amie-to-granola.mjs --test         Import 3 meetings first, to check the result
  node amie-to-granola.mjs                Import everything (safe to re-run, resumes where it stopped)
  node amie-to-granola.mjs --export       Only export your Amie notes to Markdown and JSON files

Options
  --test [N]           Import only N meetings (default 3)
  --since YYYY-MM-DD   Only meetings on or after this date
  --until YYYY-MM-DD   Only meetings on or before this date
  --oldest-first       Start with the oldest meeting (default: newest first)
  --include-short      Also import recordings shorter than 2 minutes
  --min-seconds N      Skip recordings shorter than N seconds (default 120)
  --keep-titles        Keep generic titles such as "Ad-hoc meeting" (default: use Amie's suggested title)
  --export             Only export your Amie notes to this computer as Markdown and JSON. Granola is not needed
  --backup-only        Only download the JSON backup of your Amie notes, do not touch Granola
  --dir PATH           Working folder (default: ~/amie-to-granola)
  --logout             Delete the saved Amie and Granola sessions from this computer
  --version, --help

Your data stays between your computer, Amie and Granola. Not affiliated with Amie or Granola.`;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
function log(line) {
  try { fs.appendFileSync(LOG_FILE, `${new Date().toISOString()} ${line}\n`); } catch {}
}
function say(line = '') { console.log(line); log(line); }
function writeJson(file, data, mode) {
  const tmp = `${file}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 1), mode ? { mode } : undefined);
  fs.renameSync(tmp, file);
}
function readJson(file, fallback) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return fallback; }
}

const escapeHtml = (v) => String(v).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
class StopRun extends Error {}

// ---------------------------------------------------------------------------
// Browser sign-in (OAuth 2.1 + PKCE, dynamic client registration) and a minimal MCP client
// ---------------------------------------------------------------------------
class Service {
  constructor(name, label, url, scopeOptions) {
    this.name = name; this.label = label; this.url = url; this.scopeOptions = scopeOptions;
    this.sessionFile = path.join(DATA_DIR, `session-${name}.json`);
    this.auth = readJson(this.sessionFile, null);
    if (this.auth && this.auth.url !== url) this.auth = null;
    this.mcpSession = null; this.initialized = false; this.nextId = 1; this.scopeIdx = 0;
  }

  saveAuth() { writeJson(this.sessionFile, this.auth, 0o600); }

  async discover() {
    const probe = await fetch(this.url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 0, method: 'ping' }),
    });
    await probe.text().catch(() => '');
    const wa = probe.headers.get('www-authenticate') || '';
    const m = wa.match(/resource_metadata="([^"]+)"/);
    const prmUrl = m ? m[1] : new URL('/.well-known/oauth-protected-resource', this.url).href;
    const prm = await (await fetch(prmUrl)).json();
    const as = String(prm.authorization_servers[0]).replace(/\/$/, '');
    let metaRes = await fetch(`${as}/.well-known/oauth-authorization-server`);
    if (!metaRes.ok) metaRes = await fetch(`${as}/.well-known/openid-configuration`);
    const meta = await metaRes.json();
    return { resource: prm.resource || new URL(this.url).origin, meta };
  }

  async login() {
    const { resource, meta } = await this.discover();
    const { server, port } = await listenCallback();
    const redirectUri = `http://127.0.0.1:${port}/callback`;
    try {
      const regRes = await fetch(meta.registration_endpoint, {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          client_name: 'Amie to Granola Migrator', redirect_uris: [redirectUri],
          grant_types: ['authorization_code', 'refresh_token'], response_types: ['code'],
          token_endpoint_auth_method: 'none',
        }),
      });
      if (!regRes.ok) throw new Error(`Could not register this tool with ${this.label}: ${regRes.status} ${await regRes.text()}`);
      const reg = await regRes.json();
      const verifier = crypto.randomBytes(48).toString('base64url');
      const challenge = crypto.createHash('sha256').update(verifier).digest('base64url');
      const state = crypto.randomBytes(16).toString('hex');
      const scope = this.scopeOptions[Math.min(this.scopeIdx, this.scopeOptions.length - 1)];
      const u = new URL(meta.authorization_endpoint);
      u.searchParams.set('response_type', 'code');
      u.searchParams.set('client_id', reg.client_id);
      u.searchParams.set('redirect_uri', redirectUri);
      u.searchParams.set('code_challenge', challenge);
      u.searchParams.set('code_challenge_method', 'S256');
      u.searchParams.set('state', state);
      if (scope) u.searchParams.set('scope', scope);
      u.searchParams.set('resource', resource);

      // Some services (Amie) send the browser to their login page first and, if you were already signed in,
      // can leave you there. In that case open the consent page directly.
      let openUrl = u.href;
      try {
        const pre = await fetch(u.href, { redirect: 'manual', signal: AbortSignal.timeout(15000) });
        const loc = pre.headers.get('location');
        if (loc) {
          const L = new URL(loc, u.href);
          const ret = L.searchParams.get('oauth_return');
          if (ret && ret.startsWith('/oauth/authorize')) {
            const direct = new URL(ret, L.origin);
            direct.searchParams.delete('oauth_login_retried');
            openUrl = direct.href;
          }
        }
      } catch {}

      say(`\n>> Sign in to ${this.label}: your browser will open. Log in and click Allow.`);
      say(`   If it does not open by itself, paste this link into your browser:\n   ${openUrl}\n`);
      openBrowser(openUrl);
      const params = await server.waitForCode(state);
      const body = new URLSearchParams({
        grant_type: 'authorization_code', code: params.code, redirect_uri: redirectUri,
        client_id: reg.client_id, code_verifier: verifier, resource,
      });
      const tokRes = await fetch(meta.token_endpoint, {
        method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' }, body,
      });
      if (!tokRes.ok) throw new Error(`${this.label} did not complete the sign-in: ${tokRes.status} ${await tokRes.text()}`);
      const tok = await tokRes.json();
      this.auth = {
        url: this.url, resource, client_id: reg.client_id, token_endpoint: meta.token_endpoint,
        access_token: tok.access_token, refresh_token: tok.refresh_token || null,
        expires_at: tok.expires_in ? Date.now() + tok.expires_in * 1000 : null,
      };
      this.saveAuth();
      this.mcpSession = null; this.initialized = false;
      say(`   Signed in to ${this.label}.`);
    } finally {
      server.close();
    }
  }

  async refresh() {
    if (!this.auth?.refresh_token) return false;
    try {
      const body = new URLSearchParams({
        grant_type: 'refresh_token', refresh_token: this.auth.refresh_token,
        client_id: this.auth.client_id, resource: this.auth.resource,
      });
      const res = await fetch(this.auth.token_endpoint, {
        method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' }, body,
      });
      if (!res.ok) return false;
      const tok = await res.json();
      this.auth.access_token = tok.access_token;
      if (tok.refresh_token) this.auth.refresh_token = tok.refresh_token;
      this.auth.expires_at = tok.expires_in ? Date.now() + tok.expires_in * 1000 : null;
      this.saveAuth();
      return true;
    } catch { return false; }
  }

  async ensureToken() {
    if (!this.auth) { await this.login(); return; }
    if (this.auth.expires_at && Date.now() > this.auth.expires_at - 60000) {
      if (!(await this.refresh())) await this.login();
    }
  }

  async post(payload) {
    let authRetries = 0; let netRetries = 0;
    for (;;) {
      await this.ensureToken();
      const headers = {
        'content-type': 'application/json', accept: 'application/json, text/event-stream',
        authorization: `Bearer ${this.auth.access_token}`, 'mcp-protocol-version': '2025-06-18',
      };
      if (this.mcpSession) headers['mcp-session-id'] = this.mcpSession;
      let res;
      try {
        res = await fetch(this.url, { method: 'POST', headers, body: JSON.stringify(payload), signal: AbortSignal.timeout(300000) });
      } catch (e) {
        if (++netRetries > 5) throw new Error(`Cannot reach ${this.label}: ${e.message}`);
        await sleep(3000 * netRetries); continue;
      }
      if (res.status === 403) {
        const txt = await res.text().catch(() => '');
        throw new Error(`${this.label} does not allow this action (403): ${txt.slice(0, 300)}`);
      }
      if (res.status === 401) {
        await res.text().catch(() => '');
        if (++authRetries > 3) throw new Error(`${this.label} rejected the session (${res.status}).`);
        if (authRetries === 1 && (await this.refresh())) continue;
        if (authRetries >= 2) this.scopeIdx += 1;
        await this.login();
        throw new SessionReset();
      }
      if (res.status === 404 && this.mcpSession) {
        await res.text().catch(() => '');
        this.mcpSession = null; this.initialized = false;
        throw new SessionReset();
      }
      if (res.status === 429 || res.status >= 500) {
        const txt = await res.text().catch(() => '');
        if (++netRetries > 5) throw new Error(`${this.label} answered ${res.status}: ${txt.slice(0, 300)}`);
        await sleep(5000 * netRetries); continue;
      }
      const sid = res.headers.get('mcp-session-id');
      if (sid) this.mcpSession = sid;
      const text = await res.text();
      if (payload.id === undefined) return null;
      if (!res.ok) throw new Error(`${this.label} answered ${res.status}: ${text.slice(0, 300)}`);
      const ct = res.headers.get('content-type') || '';
      let msg = null;
      if (ct.includes('text/event-stream')) {
        for (const block of text.split(/\r?\n\r?\n/)) {
          const data = block.split(/\r?\n/).filter((l) => l.startsWith('data:')).map((l) => l.slice(5).replace(/^ /, '')).join('\n');
          if (!data) continue;
          try { const j = JSON.parse(data); if (j.id === payload.id) msg = j; } catch {}
        }
      } else {
        msg = JSON.parse(text);
      }
      if (!msg) throw new Error(`${this.label} returned no response.`);
      if (msg.error) throw new Error(`${this.label}: ${msg.error.message || JSON.stringify(msg.error)}`);
      return msg.result;
    }
  }

  async init() {
    if (this.initialized) return;
    await this.post({
      jsonrpc: '2.0', id: this.nextId++, method: 'initialize',
      params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'amie-to-granola', version: VERSION } },
    });
    await this.post({ jsonrpc: '2.0', method: 'notifications/initialized' });
    this.initialized = true;
  }

  // Calls a tool and returns { ok, data, text }
  async call(tool, args) {
    for (let attempt = 0; ; attempt++) {
      try {
        await this.init();
        const result = await this.post({ jsonrpc: '2.0', id: this.nextId++, method: 'tools/call', params: { name: tool, arguments: args } });
        const text = (result.content || []).filter((c) => c.type === 'text').map((c) => c.text).join('\n');
        let data = result.structuredContent ?? null;
        if (data === null) { try { data = JSON.parse(text); } catch { data = null; } }
        return { ok: !result.isError, data, text };
      } catch (e) {
        if (e instanceof SessionReset && attempt < 4) continue;
        throw e;
      }
    }
  }
}
class SessionReset extends Error {}

function listenCallback() {
  return new Promise((resolve, reject) => {
    let port = BASE_PORT; let waiter = null; let pending = null;
    const server = http.createServer((req, res) => {
      const u = new URL(req.url, 'http://127.0.0.1');
      if (u.pathname !== '/callback') { res.writeHead(404); res.end(); return; }
      const params = Object.fromEntries(u.searchParams);
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end(`<html><body style="font-family:system-ui;padding:40px"><h2>${params.code ? 'Done' : 'Something went wrong'}</h2><p>${params.code ? 'You can close this tab and go back to your terminal.' : escapeHtml(params.error_description || params.error || 'The permission was not granted.')}</p></body></html>`);
      if (waiter) waiter(params); else pending = params;
    });
    server.on('error', (e) => {
      if (e.code === 'EADDRINUSE' && port < BASE_PORT + 10) { port += 1; server.listen(port, '127.0.0.1'); } else reject(e);
    });
    server.on('listening', () => resolve({
      port,
      server: {
        close: () => { try { server.close(); server.closeAllConnections?.(); } catch {} },
        waitForCode: (state) => new Promise((res2, rej2) => {
          const timer = setTimeout(() => rej2(new Error('No sign-in after 10 minutes. Run the command again.')), 600000);
          const done = (p) => {
            clearTimeout(timer);
            if (p.error) rej2(new Error(`Sign-in cancelled: ${p.error_description || p.error}`));
            else if (p.state !== state) rej2(new Error('The browser response does not match this sign-in. Run the command again.'));
            else res2(p);
          };
          if (pending) done(pending); else waiter = done;
        }),
      },
    }));
    server.listen(port, '127.0.0.1');
  });
}

function openBrowser(url) {
  try {
    if (process.env.A2G_OPEN_CMD) { spawn(process.env.A2G_OPEN_CMD, [url], { stdio: 'ignore', detached: true }).unref(); return; }
    if (process.platform === 'darwin') spawn('open', [url], { stdio: 'ignore', detached: true }).unref();
    else if (process.platform === 'win32') spawn('cmd', ['/c', 'start', '""', url.replace(/&/g, '^&')], { stdio: 'ignore', detached: true }).unref();
    else spawn('xdg-open', [url], { stdio: 'ignore', detached: true }).unref();
  } catch {}
}

// ---------------------------------------------------------------------------
// Convert an Amie note into the transcript format Granola imports
// ---------------------------------------------------------------------------
function ts(ms) {
  const s = Math.max(0, Math.floor((ms || 0) / 1000));
  const p = (n) => String(n).padStart(2, '0');
  return `${p(Math.floor(s / 3600))}:${p(Math.floor((s % 3600) / 60))}:${p(s % 60)}`;
}
function cleanSpeaker(name) {
  return String(name || '').replace(/[\[\]:\r\n]+/g, ' ').replace(/\s+/g, ' ').trim() || 'Unknown speaker';
}
function splitLong(text) {
  const out = [];
  while (text.length > MAX_LINE_CHARS) {
    let cut = Math.max(text.lastIndexOf('. ', MAX_LINE_CHARS), text.lastIndexOf('? ', MAX_LINE_CHARS));
    cut = cut > 2000 ? cut + 1 : text.lastIndexOf(' ', MAX_LINE_CHARS);
    if (cut <= 0) cut = MAX_LINE_CHARS;
    out.push(text.slice(0, cut).trim());
    text = text.slice(cut).trim();
  }
  if (text) out.push(text);
  return out;
}

export function convert(note) {
  const det = note.transcript_detailed || {};
  const segs = [...(det.segments || [])].sort((a, b) => (a.start || 0) - (b.start || 0));
  let lines = []; let timed = true;
  for (const s of segs) {
    const text = String(s.text || '').replace(/\s+/g, ' ').trim();
    if (!text) continue;
    const spk = cleanSpeaker(s.speakerName);
    for (const piece of splitLong(text)) lines.push({ t: ts(s.start), line: `${spk} [${ts(s.start)}]: ${piece}` });
  }
  if (!lines.length && typeof note.transcript === 'string' && note.transcript.trim()) {
    timed = false;
    for (const raw of note.transcript.split(/\r?\n/)) {
      const row = raw.replace(/\s+/g, ' ').trim();
      if (!row) continue;
      const m = row.match(/^([^:\[\]]{1,80}):\s*(.+)$/);
      const spk = m ? cleanSpeaker(m[1]) : 'Unknown speaker';
      for (const piece of splitLong(m ? m[2] : row)) lines.push({ t: '00:00', line: `${spk} [00:00]: ${piece}` });
    }
  }

  const parts = []; let cur = []; let curLen = 0; let truncated = false;
  if (timed) {
    lines.forEach((l, i) => {
      const len = l.line.length + 1;
      const timeChanges = i > 0 && lines[i - 1].t !== l.t;
      if (cur.length && curLen + len > PART_CHARS && timeChanges) { parts.push(cur.join('\n')); cur = []; curLen = 0; }
      cur.push(l.line); curLen += len;
    });
    if (cur.length) parts.push(cur.join('\n'));
  } else if (lines.length) {
    for (const l of lines) {
      if (curLen + l.line.length + 1 > UNTIMED_MAX) { truncated = true; break; }
      cur.push(l.line); curLen += l.line.length + 1;
    }
    parts.push(cur.join('\n'));
  }

  const m = note.meeting || {};
  const startIso = m.startAt || note.createdAt;
  const start = new Date(startIso); const created = new Date(note.createdAt || startIso);
  const dur = note.duration || det.duration || 0;
  const end = new Date(Math.max(created.getTime() + dur * 1000, start.getTime() + Math.max(dur, 60) * 1000));

  let title = String(note.title || '').trim();
  if (!KEEP_TITLES && GENERIC_TITLES.has(title.toLowerCase()) && String(note.suggestedTitle || '').trim()) title = String(note.suggestedTitle).trim();
  if (!title) title = 'Amie meeting';

  const names = {}; for (const s of det.speakers || []) if (s.email) names[String(s.email).toLowerCase()] = s.name;
  const seen = new Set(); const attendees = [];
  for (const a of [...(m.attendees || []), ...Object.keys(names).map((email) => ({ email }))]) {
    const e = String(a.email || '').trim().toLowerCase();
    if (!e || seen.has(e) || !EMAIL_RE.test(e) || e.endsWith('calendar.google.com')) continue;
    seen.add(e);
    const name = a.displayName || names[e];
    attendees.push(name ? { email: e, name: String(name).slice(0, 200) } : { email: e });
  }
  return {
    title: title.slice(0, 1000), meeting_started_at: startIso, meeting_ended_at: end.toISOString(),
    attendees, parts, utterances: lines.length, timed, truncated,
  };
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------
const DAILY_RE = /(daily|24.?hour|quota|import limit|too many imports)/i;
const RATE_RE = /(rate.?limit|too many requests|try again)/i;
const PACE_MS = parseInt(process.env.A2G_PACE_MS || '6500', 10); // Granola's sustained rate once its burst allowance is used
let paceMs = 0;

// Reads Granola's structured error, when there is one: {"error":{"code":"rate_limit","retry_after_seconds":1,...}}
function limitInfo(msg) {
  const m = msg.match(/\{\s*"error"\s*:\s*\{[\s\S]*?\}\s*\}/);
  let err = null;
  if (m) { try { err = JSON.parse(m[0]).error; } catch {} }
  const wait = Number(err?.retry_after_seconds);
  const rate = err?.code === 'rate_limit' || RATE_RE.test(msg);
  const daily = DAILY_RE.test(msg) || DAILY_RE.test(String(err?.reason || '')) || (Number.isFinite(wait) && wait > 300);
  return { rate, daily, wait: Number.isFinite(wait) ? wait : null };
}
const DUP_RE = /(already|existing|duplicate)/i;

// Readable Markdown version of an Amie note: details, Amie's summary and the full transcript.
export function toMarkdown(note) {
  const det = note.transcript_detailed || {};
  const m = note.meeting || {};
  const oneLine = (v) => String(v || '').replace(/\s+/g, ' ').trim();
  const title = oneLine(note.title) || 'Amie meeting';
  const out = [`# ${title}`, ''];
  const start = m.startAt || note.createdAt;
  if (start) out.push(`- Date: ${start}`);
  const dur = note.duration || det.duration || 0;
  if (dur) out.push(`- Duration: ${Math.max(1, Math.round(dur / 60))} min`);
  const emails = [...new Set((m.attendees || []).map((a) => oneLine(a.email)).filter(Boolean))];
  if (emails.length) out.push(`- Attendees: ${emails.join(', ')}`);
  if (oneLine(note.suggestedTitle) && oneLine(note.suggestedTitle) !== title) out.push(`- Suggested title: ${oneLine(note.suggestedTitle)}`);
  if (note.webUrl) out.push(`- Amie note: ${note.webUrl}`);
  const summary = String(note.mdSummary || note.summary || '').trim();
  if (summary) out.push('', '## Summary (from Amie)', '', summary.replace(/^(#{1,5}) /gm, '##$1 '));
  out.push('', '## Transcript', '');
  const segs = [...(det.segments || [])].sort((a, b) => (a.start || 0) - (b.start || 0));
  let lines = 0;
  for (const s of segs) {
    const text = oneLine(s.text);
    if (!text) continue;
    out.push(`**${cleanSpeaker(s.speakerName)}** [${ts(s.start)}]: ${text}`, '');
    lines++;
  }
  if (!lines && typeof note.transcript === 'string' && note.transcript.trim()) {
    for (const raw of note.transcript.split(/\r?\n/)) { if (oneLine(raw)) { out.push(oneLine(raw), ''); lines++; } }
  }
  if (!lines) out.push('_No transcript in Amie for this note._', '');
  return out.join('\n');
}

function safeName(s) { return String(s).replace(/[^\p{L}\p{N} ._-]+/gu, ' ').replace(/\s+/g, ' ').trim().slice(0, 60); }

async function granolaImport(granola, note, conv) {
  let uploadId = null; let last = null;
  for (let i = 0; i < conv.parts.length; i++) {
    const isLast = i === conv.parts.length - 1;
    let args;
    if (i === 0) {
      args = {
        title: conv.title, meeting_started_at: conv.meeting_started_at, transcript: conv.parts[0],
        source: { app: 'amie', meeting_id: note.id }, transcript_type: 'meeting',
      };
      if (conv.attendees.length) args.attendees = conv.attendees;
    } else {
      args = { upload_id: uploadId, transcript: conv.parts[i] };
    }
    if (!isLast) args.more_parts = true; else args.meeting_ended_at = conv.meeting_ended_at;

    for (let attempt = 0; ; attempt++) {
      if (paceMs) await sleep(paceMs);
      const r = await granola.call('create_meeting_note_from_transcript', args);
      if (r.ok) { last = r; break; }
      const msg = r.text || JSON.stringify(r.data || '');
      const lim = limitInfo(msg);
      if (lim.daily) throw new StopRun(msg);
      if (lim.rate && attempt < 40) {
        const waitMs = ((lim.wait ?? 5) * 1000) + PACE_MS;
        if (!paceMs) say(`   Granola asked to slow down. Waiting ${Math.round(waitMs / 1000)}s, then continuing (from now on, about one meeting every ${Math.round(PACE_MS / 1000)}s).`);
        paceMs = PACE_MS;
        await sleep(waitMs);
        continue;
      }
      if (lim.rate) throw new StopRun(msg);
      if (DUP_RE.test(msg)) return { outcome: 'existing_meeting', detail: msg.slice(0, 300) };
      throw new Error(msg.slice(0, 500));
    }
    uploadId = last.data?.upload_id || uploadId;
    if (!isLast && !uploadId) throw new Error('Granola returned no upload_id to continue a long meeting.');
  }
  const d = last.data || {};
  return { outcome: d.outcome || 'imported', meeting_id: d.meeting_id || null, url: d.url || null, read: d.transcript_read_as || null };
}

async function main() {
  if (has('--help') || has('-h')) { console.log(HELP); return; }
  if (has('--version')) { console.log(VERSION); return; }
  if (parseInt(process.versions.node.split('.')[0], 10) < 18) {
    console.error('Node.js 18 or newer is required. Install the LTS version from https://nodejs.org and run this again.');
    process.exit(1);
  }
  for (const [flag, value] of [['--since', SINCE], ['--until', UNTIL]]) {
    if (has(flag) && !/^\d{4}-\d{2}-\d{2}$/.test(value || '')) { console.error(`${flag} needs a date like 2026-01-31`); process.exit(1); }
  }
  if (has('--logout')) {
    for (const name of ['amie', 'granola']) fs.rmSync(path.join(DATA_DIR, `session-${name}.json`), { force: true });
    console.log(`Saved sessions deleted from ${DATA_DIR}. Your backup and progress are untouched.`);
    return;
  }
  fs.mkdirSync(BACKUP_DIR, { recursive: true });
  if (EXPORT) fs.mkdirSync(EXPORT_DIR, { recursive: true });
  say('==============================================');
  say(` amie-to-granola ${VERSION}`);
  say(`  Working folder and backup: ${DATA_DIR}`);
  if (TEST_N) say(`  TEST MODE: only ${TEST_N} meetings`);
  say('==============================================');

  const amie = new Service('amie', 'Amie', AMIE_URL, ['notes:read']);
  const granola = new Service('granola', 'Granola', GRANOLA_URL, ['openid profile email offline_access', 'mcp', '']);

  // 1) Full list of Amie notes
  say('\n1/3 Reading your list of notes in Amie...');
  let notes = []; let cursor;
  for (;;) {
    const args = { limit: 100, sort: '-created_at' };
    if (cursor) args.cursor = cursor;
    const r = await amie.call('list_notes', args);
    if (!r.ok || !r.data?.data) throw new Error(`Amie did not return the list of notes: ${r.text.slice(0, 300)}`);
    notes.push(...r.data.data);
    process.stdout.write(`\r   ${notes.length} notes found...`);
    if (!r.data.pagination?.hasMore || !r.data.pagination?.cursor) break;
    cursor = r.data.pagination.cursor;
  }
  console.log('');
  const dateOf = (n) => String(n.meeting?.startAt || n.createdAt || '').slice(0, 10);
  const totalInAmie = notes.length;
  if (SINCE) notes = notes.filter((n) => dateOf(n) >= SINCE);
  if (UNTIL) notes = notes.filter((n) => dateOf(n) <= UNTIL);
  if (OLDEST_FIRST) notes.reverse();
  const totalHours = Math.round(notes.reduce((a, n) => a + (n.duration || 0), 0) / 3600);
  say(`   Amie has ${totalInAmie} notes with a transcript.${SINCE || UNTIL ? ` ${notes.length} are in the selected dates.` : ''} (${totalHours} hours of meetings to copy)`);

  // 2) Granola account
  if (!BACKUP_ONLY) {
    say('\n2/3 Connecting to Granola...');
    const acc = await granola.call('get_account_info', {});
    if (acc.ok && acc.data) say(`   Granola account: ${acc.data.email || '?'} | Workspace: ${acc.data.active_workspace?.display_name || '?'}`);
  }

  // 3) Migration
  say(`\n3/3 ${EXPORT ? 'Exporting your Amie notes' : BACKUP_ONLY ? 'Downloading the Amie backup' : 'Copying meetings into Granola'} (${OLDEST_FIRST ? 'oldest' : 'newest'} first)...`);
  const state = readJson(STATE_FILE, { done: {} });
  const count = { imported: 0, existing: 0, already: 0, short: 0, empty: 0, failed: 0, before: 0 };
  let processed = 0; let consecutiveFails = 0; let stopMsg = null;

  for (let i = 0; i < notes.length; i++) {
    const n = notes[i];
    const date = dateOf(n);
    const tag = `[${String(i + 1).padStart(String(notes.length).length)}/${notes.length}] ${date} ${String(n.title || '').slice(0, 50)}`;
    if (!BACKUP_ONLY && state.done[n.id]) { count.before++; continue; }
    if ((n.duration || 0) < MIN_SECONDS) { count.short++; continue; }
    if (TEST_N && processed >= TEST_N) break;

    try {
      const backupFile = path.join(BACKUP_DIR, `${date}_${safeName(n.title || 'note')}_${n.id}.json`);
      let note = readJson(backupFile, null);
      if (!note || !note.id) {
        const r = await amie.call('get_note', { note_id: n.id, include_transcript: true });
        if (!r.ok || !r.data?.id) throw new Error(`Amie did not return the note: ${r.text.slice(0, 200)}`);
        note = r.data;
        writeJson(backupFile, note);
      }
      if (EXPORT) fs.writeFileSync(path.join(EXPORT_DIR, `${date}_${safeName(n.title || 'note')}_${n.id}.md`), toMarkdown(note));
      if (BACKUP_ONLY) { processed++; process.stdout.write(`\r   ${processed} notes ${EXPORT ? 'exported' : 'backed up'}...`); continue; }

      const conv = convert(note);
      if (!conv.parts.length) {
        state.done[n.id] = { outcome: 'no_transcript', at: new Date().toISOString() };
        writeJson(STATE_FILE, state); count.empty++; say(`${tag} -> no transcript, skipped`);
        continue;
      }
      const res = await granolaImport(granola, note, conv);
      state.done[n.id] = { ...res, title: conv.title, at: new Date().toISOString() };
      writeJson(STATE_FILE, state);
      processed++; consecutiveFails = 0;
      if (res.outcome === 'imported') { count.imported++; say(`${tag} -> imported (${conv.utterances} turns${conv.parts.length > 1 ? `, ${conv.parts.length} parts` : ''})`); }
      else if (res.outcome === 'already_imported') { count.already++; say(`${tag} -> already imported`); }
      else { count.existing++; say(`${tag} -> Granola already had this meeting (${res.outcome})`); }
      await sleep(250);
    } catch (e) {
      if (e instanceof StopRun) { stopMsg = e.message; break; }
      count.failed++; consecutiveFails++;
      say(`${tag} -> ERROR: ${String(e.message).slice(0, 300)}`);
      if (consecutiveFails >= 5) { stopMsg = 'Five errors in a row. Stopping instead of insisting.'; break; }
      await sleep(2000);
    }
  }
  if (BACKUP_ONLY) console.log('');

  const doneInScope = notes.filter((n) => state.done[n.id]).length;
  const pending = notes.filter((n) => !state.done[n.id] && (n.duration || 0) >= MIN_SECONDS).length;
  say('\n==============================================');
  say(' SUMMARY OF THIS RUN');
  if (!BACKUP_ONLY) {
    say(`  Imported into Granola now:      ${count.imported}`);
    say(`  Already in Granola:             ${count.existing + count.already}`);
    say(`  Done in earlier runs:           ${count.before}`);
    say(`  No transcript:                  ${count.empty}`);
    say(`  Skipped (shorter than ${String(MIN_SECONDS).padStart(3)}s):   ${count.short}`);
    say(`  Errors:                         ${count.failed}`);
    say(`  Total done so far:              ${doneInScope} of ${notes.length}`);
    say(`  Still pending:                  ${TEST_N ? `${pending} (test mode)` : pending}`);
  }
  if (BACKUP_ONLY) {
    say(`  Notes ${EXPORT ? 'exported' : 'backed up'} in this run:  ${processed}${TEST_N ? ' (test mode)' : ''}`);
    if (count.short) say(`  Skipped (shorter than ${MIN_SECONDS}s):     ${count.short}`);
    if (count.failed) say(`  Errors:                        ${count.failed}`);
  }
  if (EXPORT) say(`  Markdown files: ${EXPORT_DIR}`);
  say(`  ${EXPORT ? 'JSON files:    ' : 'Amie backup:'} ${BACKUP_DIR}`);
  if (EXPORT && !stopMsg && !TEST_N) say('\n  Export finished. Run with --logout to remove the saved Amie session from this computer.');
  if (stopMsg) {
    say('\n  Stopped before finishing:');
    say(`  ${stopMsg.slice(0, 400)}`);
    say('  If this is a Granola limit, run the same command again later (24 hours if it says daily). It resumes where it stopped.');
  } else if (!BACKUP_ONLY && !TEST_N && pending === 0) {
    say('\n  Everything is in Granola.');
  } else if (TEST_N && BACKUP_ONLY) {
    say('\n  Test finished. Open the files and, if they look right, run the command without --test.');
  } else if (TEST_N) {
    say('\n  Test finished. Check those meetings in Granola and, if they look right, run the command without --test.');
  }
  say('==============================================');
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url))) {
  main().then(() => process.exit(0)).catch((e) => {
    say(`\nStopped by an error: ${e.message}`);
    say('You can run the same command again: it resumes where it stopped and never duplicates.');
    process.exit(1);
  });
}
