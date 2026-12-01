# Data Desk v0

Built 2026-11-25. Replaces Pipeline Studio (`../artifact-sampler/pipeline-studio.*`) as the simpler client-facing demo: "send me your CSVs, get a data-quality read and a cited report".

Files: `index.html` (markup and CSS, no doctype: the Artifact tool wraps it) and `app.js` (logic). Published privately as a Claude Artifact (URL below).

## Flow

1. **Data.** Drop one or more CSVs (comma, semicolon, tab or pipe; detected from the header line), with an optional "What do you want to find out?". Nothing loads before the drop. "Load example" generates two synthetic files in code (orders + customers, seeded PRNG, with blanks, two duplicate rows, one outlier and one orphan customer id). No real data is in the page source.
2. **Understand.** Plain JS, no Claude. Per file: rows, columns, duplicate rows, likely key (filled and unique, or unique once exact duplicates go). Per column: inferred type (integer, number, date, boolean, text, empty), blank share, distinct count, min/max/median/mean, a 12-bin histogram for numbers and dates, top 5 values for text. Flags: blanks ≥20%, mixed types, ragged rows, values outside 1.5×IQR. With several files: candidate join columns and how many rows match each way.
3. **Question.** The landing question pre-fills the box. Claude (quick tier, `sample.json`) suggests 4 questions from the profile only.
4. **Analyse in the page.** `sample` with page tools `describe`, `group_by`, `filter`, `top_n`, all running over the in-memory rows. Each takes optional `where` filters and an optional `join` to attach another file's columns. Claude sees the profile, never the raw rows, except the small results its tools return. Every answer lists its numbered operations, their inputs and returned tables, and cites them as `[op n]`.
5. **Report.** Pick analyses (page answers and Claude Code feed items). "Preview report" builds Markdown with data-quality caveats (kept under 32 KB by shrinking tables). "Create Claude Doc" is the only write to another system, and runs only on that click.

Capabilities: `db`, `sample`, `mcp: [{server: "Claude Docs", tools: ["batch"]}]`. Default db rules (signed-in viewers read; Contributors and up write).

## Claude Code channel

The page and a Claude Code session share the artifact's `db`.

**Page → store** (on "Send to Claude Code", per file, never automatic):

| Path | Holds |
|---|---|
| `datasets/<id>` | `{name, columns[], types[], rowCount, key, duplicateRows, createdAt, chunkCount, complete}` |
| `datasets/<id>/chunks/<00000>` | `{i, start, rows: [[string, ...], ...]}`, ~1000 rows each, halved until under 240 KiB |

`<id>` is `<file-slug>-<5 random chars>`, shown in the page with a "Copy note for Claude Code" button. Read only when `complete: true`.

**Claude Code → page**: write `analyses/<id>`:

```json
{"title": "Revenue by region", "question": "…", "method": "plain-English what and how",
 "code": "pandas code that produced it", "table": {"columns": ["region", "revenue"], "rows": [["South", 65157]]},
 "dataset": "<dataset id>", "chart": null, "by": "claude-code", "at": "2026-11-25T16:30:00Z"}
```

The page subscribes once to `analyses` ordered by `at` desc (limit 50) and renders new docs live. `chart` is accepted but not drawn in v0.

**Session recipe** (Claude Code, with the artifact URL):

1. `ArtifactData list` on `datasets` to find the id, then `list` on `datasets/<id>/chunks` (or `get` each chunk).
2. Write the rows to a scratch CSV, run pandas locally.
3. `ArtifactData set` on `analyses/<new id>` with the shape above.

## Error handling

The UI branches on codes: `sample` (not_granted / sampling_disabled → hide Claude features; rate_limited with usage_limit; invalid_json; refused; prompt_too_large; cancelled), `db` (quota_exceeded, invalid_argument, resource_exhausted, revoked), Claude Docs (approval_required, `tool_error` with `{created: false, reason}`, needs_reauth, server_not_connected, not_in_manifest, self_only, and "may exist anyway" for tool_error / server_unavailable / upstream_error). Opened outside a Claude viewer, the profile still works and the Claude, store and Docs parts say why they're off.

## Verified 2026-11-25

Example data → profile and joins → 4 quick-tier suggestions → 2 cited in-page answers (join answer matched a Node check) → `example-customers.csv` sent to the store and read back into pandas identical → one `analyses` doc written with `write_db`, rendered live → report preview → Claude Doc created (the result carried a `url`; the doc lists as an artifact titled "Data Desk report: example-orders, example-customers"). Owner clicked both consent prompts.

## Limits

- Everything is in memory; files over 60 MB are refused. No sampling of large files yet.
- Type inference wants ≥95% of filled values to parse. Dates: ISO and d/m/yyyy (read as UK day/month).
- `join` keeps the first matching right-hand row; no many-to-many.
- 25k documents per artifact caps the store at roughly 25M rows across all sent files. Nothing deletes old datasets yet.
- `sample` calls use the viewer's own Claude usage.
