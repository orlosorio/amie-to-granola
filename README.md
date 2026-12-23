# amie-to-granola

Copy every meeting transcript from [Amie](https://amie.so) into [Granola](https://www.granola.ai), with one command.

I built this to leave Amie without losing my history: 1,873 meetings and 1,121 hours of transcripts. I found no bulk way to move them between the two apps, so this tool reads each note from Amie and creates it in Granola for you.

- **One file, zero dependencies.** It only needs Node.js 18 or newer.
- **Browser sign-in.** You log in to Amie and Granola in your browser. No API keys, no passwords in a config file.
- **Safe to re-run.** It never duplicates a meeting and always resumes where it stopped.
- **Local backup included.** Every Amie note is saved to your computer as JSON: transcript, Amie's summary and metadata.

> Unofficial tool. Not affiliated with, endorsed by or supported by Amie or Granola.

## Quick start

1. Install [Node.js](https://nodejs.org) (the LTS version) if you don't have it. Check with `node --version`.
2. Download the script and run a test with 3 meetings:

   **macOS / Linux**

   ```bash
   curl -fsSLO https://raw.githubusercontent.com/orlosorio/amie-to-granola/main/amie-to-granola.mjs
   node amie-to-granola.mjs --test
   ```

   **Windows (PowerShell)**

   ```powershell
   iwr https://raw.githubusercontent.com/orlosorio/amie-to-granola/main/amie-to-granola.mjs -OutFile amie-to-granola.mjs
   node amie-to-granola.mjs --test
   ```

3. Your browser opens twice, first for Amie and then for Granola. Log in and click **Allow** each time. The tab says "Done" and the terminal continues by itself.
4. Open Granola and check the 3 imported meetings. If they look right, import everything:

   ```bash
   node amie-to-granola.mjs
   ```

5. If Granola asks it to slow down, the tool waits and continues by itself. If it stops at a daily import limit, run the same command again 24 hours later. Repeat until it says **Everything is in Granola**.

On a Mac, `caffeinate -i node amie-to-granola.mjs` keeps the computer awake while it runs.

## Only want to export your Amie notes?

You don't need Granola for that. This saves every Amie note to your computer and stops there:

```bash
node amie-to-granola.mjs --export
```

It signs in to Amie only, with read-only access, and writes two things to `~/amie-to-granola`:

- `amie-export/`: one Markdown file per meeting, with the date, attendees, Amie's summary and the full transcript with speakers and timestamps. Open them in any editor, or drop them into Obsidian, Notion or an AI assistant.
- `amie-backup/`: the same notes as raw JSON, for scripts.

Add `--test` to try it with 3 notes first, `--since 2026-01-01` for a date range, or `--dir ~/Documents/amie` to choose the folder. Step by step on [orlandosorio.com/export-amie-meeting-notes](https://www.orlandosorio.com/export-amie-meeting-notes).

## What you will see

```text
1/3 Reading your list of notes in Amie...
   Amie has 412 notes with a transcript. (236 hours of meetings to copy)

2/3 Connecting to Granola...
   Granola account: you@example.com | Workspace: Example Inc

3/3 Copying meetings into Granola (newest first)...
[  1/412] 2026-12-22 Weekly product sync -> imported (84 turns)
[  2/412] 2026-12-22 Customer call: Acme -> imported (64 turns)
[  3/412] 2026-12-21 Hiring debrief -> Granola already had this meeting (existing_meeting)
...
 SUMMARY OF THIS RUN
  Imported into Granola now:      398
  Already in Granola:             6
  Still pending:                  0
```

## What gets copied

| From Amie | In Granola |
| --- | --- |
| Full transcript with speaker names and timestamps | The note's transcript, split by speaker and time |
| Meeting title | Note title. Generic titles such as "Ad-hoc meeting" use Amie's suggested title instead (turn off with `--keep-titles`) |
| Scheduled start time | The note is dated on the day the meeting happened, not the day you imported it |
| Attendee emails from the calendar invite | Attendees on the note |
| Amie's summary and action items | Not copied. Granola writes its own summary. Amie's summary stays in your local backup |

Each meeting becomes a **private** note in your active Granola workspace, marked as imported.

Not copied: audio or video, the link to the calendar event, Amie tags and pages.

## Options

| Option | What it does |
| --- | --- |
| `--test [N]` | Import only N meetings (default 3) |
| `--since YYYY-MM-DD` | Only meetings on or after this date |
| `--until YYYY-MM-DD` | Only meetings on or before this date |
| `--oldest-first` | Start with the oldest meeting (default: newest first) |
| `--include-short` | Also import recordings shorter than 2 minutes |
| `--min-seconds N` | Skip recordings shorter than N seconds (default 120) |
| `--keep-titles` | Keep generic titles such as "Ad-hoc meeting" |
| `--export` | Only export your Amie notes as Markdown and JSON. Granola is not needed |
| `--backup-only` | Only download the JSON backup of your Amie notes, do not touch Granola |
| `--dir PATH` | Working folder (default: `~/amie-to-granola`) |
| `--logout` | Delete the saved Amie and Granola sessions from this computer |

## Limits worth knowing

- **Granola's limits set the pace.** Granola lets a first batch through quickly and then slows imports down. On my account, 814 meetings went in before it asked for about one import every 6 seconds. The tool waits and keeps going by itself. Granola's help center also lists a daily cap on new imports (500 on paid plans and 50 on the free plan as of December 2026). If you hit it, the tool stops cleanly and you re-run it the next day. See [Granola's import docs](https://docs.granola.ai/help-center/sharing/integrations/import-transcripts-with-mcp).
- **Duplicates across a team.** Granola skips meetings *you* already have. If a teammate recorded the same meeting in Granola and shared it with you, you will see their note and your imported copy.
- **Short recordings.** Recordings under 2 minutes are skipped by default because they are usually tests. Use `--include-short` to import them too.
- **Enterprise workspaces.** A Granola admin may need to enable transcript imports for MCP.
- **Speaker labels.** You get the labels Amie had. If Amie called someone "Speaker 2", so will Granola.

## Where things are saved

Everything lives in `~/amie-to-granola` (change it with `--dir`):

| File | What it is |
| --- | --- |
| `amie-backup/` | One JSON file per Amie note: transcript, summary, attendees, dates |
| `amie-export/` | One Markdown file per Amie note. Only created with `--export` |
| `progress.json` | Which meetings are done, and the Granola note each one became |
| `run.log` | Everything the tool printed |
| `session-amie.json`, `session-granola.json` | Your sign-in sessions, readable only by your user |

When you finish, run `node amie-to-granola.mjs --logout` to delete the two session files. Keep the backup.

## Privacy and security

- Your transcripts travel only between your computer, Amie and Granola. There is no server in the middle and no analytics.
- Sign-in uses each product's own OAuth page (PKCE). The tool never sees your password.
- It asks Amie for read-only access to notes (`notes:read`). It cannot change or delete anything in Amie.
- In Granola it only creates notes. It does not edit or delete existing ones.
- The code is one readable file. Read it before you run it.

## How it works

Both products expose an official [MCP](https://modelcontextprotocol.io) server. The tool talks to them directly:

1. Registers itself as an OAuth client with each server (dynamic client registration) and opens your browser to sign in.
2. Calls Amie's `list_notes`, then `get_note` with the transcript for each note, and saves the raw result as a backup.
3. Converts the transcript to the `Speaker name [hh:mm:ss]: text` lines Granola imports. Long meetings are sent in parts.
4. Calls Granola's `create_meeting_note_from_transcript` with `source: { app: "amie", meeting_id }`. That source ID is what makes re-runs safe: Granola returns the existing note instead of creating a second one.

## Troubleshooting

**`command not found: node`** Install Node.js from [nodejs.org](https://nodejs.org), then close and reopen the terminal.

**The browser opened Amie but nothing asks for permission.** Copy the link the terminal printed and paste it into the same browser where you are logged in to Amie.

**"No sign-in after 10 minutes".** Run the command again. Nothing is lost.

**It says Granola asked to slow down.** Expected. It waits and continues by itself, at about one meeting every 6 seconds.

**It stopped with a daily limit message.** Expected. Run the same command again in 24 hours.

**A few meetings show `ERROR`.** Run the command again; only the failed ones are retried. If the same meeting keeps failing, open an issue with the error line (remove anything private).

**I want to start over.** Delete `progress.json`. Granola still refuses to duplicate meetings imported before.

## Development

```bash
npm test
```

The test runs the real CLI against a local stand-in for both servers with synthetic notes. It covers sign-in, token refresh, long transcripts in parts, rate limits, the daily limit, resuming, duplicate protection and the Markdown export. No real accounts and no real data.

## Credits

Made by [Orlando Osorio](https://www.orlandosorio.com) with Claude. More about why and how on [orlandosorio.com/amie-to-granola](https://www.orlandosorio.com/amie-to-granola).

## License

[MIT](LICENSE)
