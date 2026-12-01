# Pipeline Studio v0

Built 2026-11-25 16:00. Files: `pipeline-studio.html` (markup and CSS) and `pipeline-studio.js` (logic). Published privately at https://claude.ai/artifact/2uN5fh986xVg1ionEdfSCp.

Each pipeline is a list of steps. Every step shows rows in and out, the first rows (new columns highlighted), its errors, and how long it took. Nothing is written to a Sheet or a Doc until a person accepts rows in a review step and presses the write button.

## What the page can and can't link

- **Can:** the viewer's claude.ai connectors through `mcp` (v0 uses Google Sheets and Claude Docs), CSV upload through `<input type=file>`, `sample` for Claude steps, and `db` for pipelines and run history.
- **Could later:** `host:<name>` local MCP servers (desktop app only, owner only), and `files` for project files.
- **Can't:** `fetch` to outside URLs (blocked by CSP), and server-side or scheduled runs. A run happens only while someone has the page open.
- Viewers use their own connectors and their own Claude usage.

## Steps

| Step | Kind | Notes |
|---|---|---|
| Sheet range | source | `get_values`. Records a hash of the values read, used for the before-write check. |
| CSV upload | source | Parsed in the page. The file is never saved to `db`. |
| Filter | transform | equals, not equals, contains, not contains, empty, not empty. |
| Rename / keep | transform | `Old -> New` per line, plus an optional list of columns to keep. |
| Dedupe | transform | Keeps the first row. Lists the keys it dropped. |
| Claude classify | claude | `sample.json`, 20 rows per call. Returns label, reason and confidence. A label outside the allowed list gets confidence 0. |
| Review | review | Splits rows into ready (at or above the threshold) and queued. Accept or reject per row, relabel, or batch-accept everything above the threshold. |
| Write to Sheet | sink | New tab only (see below). |
| Claude Doc summary | sink | Claude Docs `batch` create: counts by label plus a table of accepted rows, kept under 32 KB. |

Only the first step can be a source in v0, and a run stops at the first failed step.

## Write guard (Sheet sink)

When someone clicks write:

1. Re-read the source range. If its hash differs from the run's, refuse.
2. If the target tab exists and holds data, refuse. Otherwise create the tab with `addSheet`.
3. Write the header and the accepted rows with `update_values`.
4. Read the range back and compare the row count.

The page never depends on what a write returns, only on reads. Sheets has no conditional write, so an edit made between the check and the write is not caught. If a write fails with `server_unavailable` or `upstream_error`, it may still have happened, and the page says so.

## Store seam

All database access goes through `store` in `pipeline-studio.js`. Writes to a document are queued one at a time and coalesced.

| Path | Holds |
|---|---|
| `pipelines/<id>` | `{name, keyColumn, steps[], example, rev, updatedAt, updatedBy, history[≤30]}`. A save re-reads the document and refuses if `rev` changed. |
| `runs/<id>` | `{pipelineId, startedAt, by, status, steps{id: in, out, state, errors, ms}, source{spreadsheetId, range, hash}, decisions{key: label, confidence, decision, by, at}, writes[], events[≤300]}`. Holds no row contents beyond keys and labels. |

Events are `{at, actor: person|claude|page, by, op, detail}`, with `by` set to a user id for a person. Names are looked up when the page renders.

`pipelines/example-ticket-triage` was seeded by Claude Code as an example. It reads the synthetic Drive Sheet "Pipeline Studio test" (tab `Tickets`, 12 made-up tickets).

## Verified 2026-11-25

- End-to-end run on the test Sheet: 12 rows → filter (Open) 10 → dedupe 9 (dropped T-105) → Claude quick tier labelled 9 of 9 in 5 s → batch-accepted 7 at ≥0.85 and accepted 1 queued row by hand, leaving 1 pending → wrote 8 rows to the new tab `Triaged` and read 8 back.
- Pressing write again was refused ("already holds data").
- The run document in `db` matches: step counts, decisions, one verified write, and 13 attributed events.

## Not exercised

- **Claude Docs sink.** Its arguments follow `mcp.d.ts`, but no Docs call has been made.
- **CSV source, Rename / keep step, pipeline save** (the rev conflict path included).
- **Source-changed refusal and most error branches.** Only the tab-exists refusal ran.
- **A second viewer and name lookup.**

## Next ideas

- Write labels back into the source rows (that needs a per-row stale check like `workspace.html` has).
- Undo for a write (clear the tab).
- An Airtable source.
- A Gmail source for cross-app flows.
