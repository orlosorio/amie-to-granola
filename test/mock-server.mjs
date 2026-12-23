// Local stand-in for the Amie and Granola MCP servers (with OAuth), using synthetic notes only.
import http from 'node:http';
import crypto from 'node:crypto';

const LINE = /^.+ \[(\d{1,2}:)?\d{2}:\d{2}\]: .+$/;

export function makeNotes(count) {
  const notes = [];
  for (let i = 0; i < count; i++) {
    const start = new Date(Date.UTC(2026, 0, 1 + i, 15, 0, 0));
    notes.push({
      id: `note-${String(i).padStart(4, '0')}`,
      title: i % 5 === 0 ? 'Ad-hoc meeting' : (i % 13 === 4 ? 'Existing weekly' : `Weekly sync ${i}`),
      status: 'completed', duration: i % 11 === 3 ? 45 : 600 + i * 7,
      meeting: { startAt: start.toISOString().replace('.000Z', '.000-06:00'), attendeesCount: 2 },
      createdAt: new Date(start.getTime() + 6 * 3600e3 + 90e3).toISOString(),
    });
  }
  return notes.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
}

function fullNote(n, idx) {
  const base = {
    ...n, suggestedTitle: `Suggested title ${idx}`, summary: 'Synthetic summary',
    meeting: { ...n.meeting, provider: 'GOOGLE', calendarEventId: `evt${idx}`, attendees: [{ email: 'ana@example.com' }, { email: 'not an email@@x' }, { email: 'room@resource.calendar.google.com' }, { email: `guest${idx}@example.org` }] },
  };
  if (idx % 17 === 5) return { ...base, transcript: '', transcript_detailed: { speakers: [], segments: [] } };
  if (idx % 17 === 6) return { ...base, transcript: 'Ana: hello without timestamps\nSpeaker 2: an answer\na loose line', transcript_detailed: null };
  const big = idx % 17 === 7; const nseg = big ? 2600 : 20 + (idx % 40);
  const segments = [];
  for (let i = 0; i < nseg; i++) {
    segments.push({ id: `s${i}`, speakerName: i % 3 ? 'Ana Example' : (i % 2 ? 'Speaker 2' : ''), start: i * 4100, end: i * 4100 + 3000,
      text: (big ? 'word '.repeat(22) : 'hello there ') + `segment ${i}` + (i === 3 ? ' with [brackets]: and colons\nand a line break' : '') });
  }
  if (idx % 17 === 8) segments.push({ id: 'long', speakerName: 'Long: [x]', start: nseg * 4100, end: 1, text: 'a very long sentence. '.repeat(1500) });
  return { ...base, transcript: 'x', transcript_detailed: { language: 'en', duration: n.duration, speakers: [{ id: '1', name: 'Ana Example', email: 'ana@example.com' }], segments } };
}

export function startMock({ port = 7801, notes = makeNotes(60), dailyLimit = Infinity, tokenCalls = 40 } = {}) {
  const base = `http://127.0.0.1:${port}`;
  const tokens = new Map(); const codes = new Map(); const refreshes = new Map();
  const imported = new Map(); const uploads = new Map();
  const stats = { logins: 0, refreshes: 0, sse: 0, imports: 0, calls: 0, rejected: [], newToday: 0 };
  const send = (res, code, obj, headers = {}) => { res.writeHead(code, { 'content-type': 'application/json', ...headers }); res.end(typeof obj === 'string' ? obj : JSON.stringify(obj)); };
  const read = (req) => new Promise((r) => { let b = ''; req.on('data', (c) => { b += c; }); req.on('end', () => r(b)); });
  const tool = (obj, isError = false) => ({ content: [{ type: 'text', text: typeof obj === 'string' ? obj : JSON.stringify(obj) }], isError });

  function create(a) {
    stats.calls++;
    if (stats.calls % 9 === 0 && !a._retried && (stats.rateLimited = (stats.rateLimited || 0) + 1) && stats.calls !== stats.lastLimited + 1) { stats.lastLimited = stats.calls; return tool('Rate limit reached for this account (shared by all its sessions). Wait at least 1 second before retrying this call; each further call needs another 6 seconds, so retry one call at a time.\n{"error":{"code":"rate_limit","reason":"exhausted","retryable":true,"retry_after_seconds":0}}', true); }
    const t = a.transcript || ''; const lines = t.split('\n');
    const untimed = lines.every((l) => /\[00:00\]: /.test(l));
    if (t.length > (untimed ? 200000 : 100000)) return tool(`Transcript too long: ${t.length} characters`, true);
    for (const [i, l] of lines.entries()) if (!LINE.test(l)) { stats.rejected.push(l.slice(0, 80)); return tool(`Line ${i + 1} is not in "Speaker name [mm:ss]: text" format`, true); }
    let up;
    if (a.upload_id) {
      up = uploads.get(a.upload_id);
      if (!up) return tool('Unknown upload_id', true);
      if (a.title) return tool('title is not allowed with upload_id', true);
    } else {
      if (!a.title || !a.meeting_started_at || Number.isNaN(Date.parse(a.meeting_started_at))) return tool('title and meeting_started_at are required', true);
      const key = `${a.source.app}:${a.source.meeting_id}`;
      for (const at of a.attendees || []) if (!/^[^@\s]+@[^@\s]+\.[A-Za-z]{2,}$/.test(at.email) || at.email.includes('resource.calendar')) return tool(`invalid attendee email ${at.email}`, true);
      if (imported.has(key)) return tool({ meeting_id: imported.get(key), outcome: 'already_imported' });
      if (a.title === 'Existing weekly') return tool({ outcome: 'existing_meeting', meeting_id: 'not_existing' });
      if (stats.newToday >= dailyLimit) return tool('Daily import limit reached: new imports in a rolling 24 hours.', true);
      up = { id: crypto.randomUUID(), key, utter: 0, last: -1, title: a.title }; uploads.set(up.id, up);
    }
    for (const l of lines) {
      const m = l.match(/\[(?:(\d{1,2}):)?(\d{2}):(\d{2})\]: /); const s = (+(m[1] || 0)) * 3600 + (+m[2]) * 60 + (+m[3]);
      if (s < up.last) return tool('timestamps go backwards', true);
      up.last = s; up.utter++;
    }
    if (a.more_parts) return tool({ upload_id: up.id, outcome: 'part_saved' });
    if (a.meeting_ended_at && Number.isNaN(Date.parse(a.meeting_ended_at))) return tool('bad meeting_ended_at', true);
    const id = `not_${crypto.randomBytes(7).toString('hex')}`; imported.set(up.key, id); stats.newToday++; stats.imports++;
    return tool({ meeting_id: id, url: `https://notes.granola.ai/d/${id}`, upload_id: up.id, outcome: 'imported', transcript_read_as: { utterances: up.utter } });
  }

  const server = http.createServer(async (req, res) => {
    const u = new URL(req.url, base); const svc = u.pathname.split('/')[1];
    if (u.pathname.endsWith('/.well-known/oauth-protected-resource')) return send(res, 200, { resource: `${base}/${svc}/mcp`, authorization_servers: [`${base}/${svc}/as`] });
    if (u.pathname.endsWith('/as/.well-known/oauth-authorization-server')) return send(res, 200, { issuer: `${base}/${svc}/as`, authorization_endpoint: `${base}/${svc}/as/authorize`, token_endpoint: `${base}/${svc}/as/token`, registration_endpoint: `${base}/${svc}/as/register` });
    if (u.pathname.endsWith('/as/register')) { const b = JSON.parse(await read(req)); return send(res, 201, { client_id: `client_${svc}`, redirect_uris: b.redirect_uris }); }
    if (u.pathname.endsWith('/as/authorize')) {
      const code = crypto.randomUUID(); codes.set(code, { ch: u.searchParams.get('code_challenge'), svc });
      res.writeHead(302, { location: `${u.searchParams.get('redirect_uri')}?code=${code}&state=${u.searchParams.get('state')}` }); return res.end();
    }
    if (u.pathname.endsWith('/as/token')) {
      const p = new URLSearchParams(await read(req));
      if (p.get('grant_type') === 'authorization_code') {
        const c = codes.get(p.get('code'));
        if (!c || crypto.createHash('sha256').update(p.get('code_verifier')).digest('base64url') !== c.ch) return send(res, 400, { error: 'invalid_grant' });
        stats.logins++;
      } else if (!refreshes.has(p.get('refresh_token'))) return send(res, 400, { error: 'invalid_grant' }); else stats.refreshes++;
      const at = `at_${crypto.randomUUID()}`; const rt = `rt_${crypto.randomUUID()}`; tokens.set(at, { svc, calls: 0 }); refreshes.set(rt, true);
      return send(res, 200, { access_token: at, refresh_token: rt, token_type: 'Bearer' });
    }
    if (u.pathname.endsWith('/mcp')) {
      const tok = tokens.get((req.headers.authorization || '').replace('Bearer ', '')); const raw = await read(req);
      if (!tok || tok.svc !== svc || ++tok.calls > tokenCalls) return send(res, 401, { message: 'Unauthorized' }, { 'www-authenticate': `Bearer resource_metadata="${base}/${svc}/.well-known/oauth-protected-resource"` });
      const msg = JSON.parse(raw);
      if (msg.id === undefined) { res.writeHead(202); return res.end(); }
      let result;
      if (msg.method === 'initialize') result = { protocolVersion: '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: svc, version: '1' } };
      else if (msg.method === 'tools/call') {
        const { name, arguments: a } = msg.params;
        if (svc === 'amie' && name === 'list_notes') { const off = a.cursor ? parseInt(a.cursor, 10) : 0; result = tool({ data: notes.slice(off, off + a.limit), pagination: { cursor: String(off + a.limit), hasMore: off + a.limit < notes.length } }); }
        else if (svc === 'amie' && name === 'get_note') { const i = notes.findIndex((n) => n.id === a.note_id); result = i < 0 ? tool('not found', true) : tool(fullNote(notes[i], i)); }
        else if (svc === 'granola' && name === 'get_account_info') result = tool({ email: 'ana@example.com', active_workspace: { display_name: 'Example Inc' } });
        else if (svc === 'granola' && name === 'create_meeting_note_from_transcript') result = create(a);
        else result = tool('unknown tool', true);
      }
      const out = JSON.stringify({ jsonrpc: '2.0', id: msg.id, result });
      if (msg.id % 2) { stats.sse++; res.writeHead(200, { 'content-type': 'text/event-stream', 'mcp-session-id': `sess-${svc}` }); return res.end(`event: message\ndata: {"jsonrpc":"2.0","method":"notifications/progress","params":{}}\n\nevent: message\ndata: ${out}\n\n`); }
      return send(res, 200, out, { 'mcp-session-id': `sess-${svc}` });
    }
    return send(res, 404, {});
  });
  return new Promise((resolve) => server.listen(port, '127.0.0.1', () => resolve({
    base, stats, imported, uploads, notes,
    newDay: () => { stats.newToday = 0; },
    close: () => new Promise((r) => { server.closeAllConnections?.(); server.close(r); }),
  })));
}
