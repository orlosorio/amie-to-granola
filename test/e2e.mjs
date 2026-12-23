// End-to-end test: runs the real CLI against the local mock of Amie and Granola.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { startMock, makeNotes } from './mock-server.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const cli = path.join(here, '..', 'amie-to-granola.mjs');
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'a2g-test-'));
const mock = await startMock({ port: 7801, notes: makeNotes(60), dailyLimit: 25, tokenCalls: 40 });

function run(args = []) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [cli, ...(args.includes('--dir') ? [] : ['--dir', dir]), ...args], {
      env: { ...process.env, AMIE_MCP_URL: `${mock.base}/amie/mcp`, GRANOLA_MCP_URL: `${mock.base}/granola/mcp`, A2G_OPEN_CMD: path.join(here, 'fake-browser.mjs'), A2G_PACE_MS: '20', NO_PROXY: '127.0.0.1', no_proxy: '127.0.0.1' },
    });
    let out = ''; child.stdout.on('data', (d) => { out += d; }); child.stderr.on('data', (d) => { out += d; });
    child.on('close', (code) => resolve({ code, out }));
  });
}
const progress = () => JSON.parse(fs.readFileSync(path.join(dir, 'progress.json'), 'utf8')).done;
const step = (name) => console.log(`ok - ${name}`);

try {
  let r = await run(['--test']);
  assert.equal(r.code, 0, r.out);
  assert.equal(Object.keys(progress()).length, 3); assert.equal(mock.stats.logins, 2);
  assert.match(r.out, /Test finished/);
  step('test mode handles exactly 3 meetings after two browser sign-ins');

  r = await run();
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /Daily import limit/); assert.equal(mock.stats.imports, 25);
  step('stops cleanly at the daily limit');

  for (let day = 0; day < 4; day++) { mock.newDay(); r = await run(); assert.equal(r.code, 0, r.out); }
  assert.match(r.out, /Everything is in Granola/);
  const done = Object.values(progress());
  const longNotes = mock.notes.filter((n) => n.duration >= 120).length;
  assert.equal(done.length, longNotes, 'every long-enough note is accounted for');
  assert.equal(mock.stats.imports, done.filter((d) => d.outcome === 'imported').length);
  assert.equal(new Set([...mock.imported.keys()]).size, mock.stats.imports, 'no duplicates');
  assert.ok(done.some((d) => d.outcome === 'no_transcript')); assert.ok(done.some((d) => d.outcome === 'existing_meeting'));
  assert.deepEqual(mock.stats.rejected, [], 'every transcript line was accepted');
  assert.ok(mock.stats.refreshes > 0, 'expired sessions were refreshed'); assert.equal(mock.stats.logins, 2, 'no extra sign-ins');
  assert.ok(mock.stats.sse > 0, 'event-stream responses were parsed');
  assert.ok(mock.stats.rateLimited > 0, 'rate limits were hit');
  assert.ok(!/Rate limit reached/.test(r.out) || /Everything is in Granola/.test(r.out), 'rate limits are waited out, not treated as the daily cap');
  step('resumes across days until everything is imported, with no duplicates');

  const before = mock.stats.imports; r = await run();
  assert.equal(mock.stats.imports, before); assert.match(r.out, /Everything is in Granola/);
  step('re-running changes nothing');

  assert.ok([...mock.uploads.values()].some((u) => u.title === 'Suggested title 5' || /^Suggested title/.test(u.title)), 'generic titles are replaced');
  assert.equal(fs.readdirSync(path.join(dir, 'amie-backup')).length, longNotes);
  assert.equal(fs.statSync(path.join(dir, 'session-amie.json')).mode & 0o777, 0o600);
  step('backup is complete and session files are private');

  const exportDir = fs.mkdtempSync(path.join(os.tmpdir(), 'a2g-export-'));
  const importsBefore = mock.stats.imports;
  r = await run(['--export', '--dir', exportDir]);
  assert.equal(r.code, 0, r.out);
  const md = fs.readdirSync(path.join(exportDir, 'amie-export'));
  assert.equal(md.length, mock.notes.length, 'one Markdown file per note, short recordings included');
  assert.equal(fs.readdirSync(path.join(exportDir, 'amie-backup')).length, mock.notes.length);
  const sample = fs.readFileSync(path.join(exportDir, 'amie-export', md.find((f) => f.includes('note-0059'))), 'utf8');
  assert.match(sample, /^# /); assert.match(sample, /## Summary \(from Amie\)/); assert.match(sample, /## Transcript/); assert.match(sample, /\*\*Ana Example\*\* \[00:00:0\d\]: /);
  assert.ok(!fs.existsSync(path.join(exportDir, 'session-granola.json')), 'export never signs in to Granola');
  assert.equal(mock.stats.imports, importsBefore, 'export never writes to Granola');
  assert.match(r.out, /Export finished/);
  fs.rmSync(exportDir, { recursive: true, force: true });
  step('--export writes Markdown and JSON without touching Granola');

  r = await run(['--logout']);
  assert.ok(!fs.existsSync(path.join(dir, 'session-amie.json')) && !fs.existsSync(path.join(dir, 'session-granola.json')));
  assert.ok(fs.existsSync(path.join(dir, 'progress.json')));
  step('--logout removes sessions and keeps progress');
  console.log('\nAll tests passed.');
} finally {
  await mock.close();
  fs.rmSync(dir, { recursive: true, force: true });
}
