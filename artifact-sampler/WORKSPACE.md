# Workspace v1

`workspace.html` is a shared kanban board where people and agents change the same cards. Every change goes through one ops layer: optimistic apply, per-card leases, rev checks, an attributed event per change, and undo for each actor. It is published at https://claude.ai/artifact/FH3YNt58vLoEZ98T9VZc6A.

## Store seam

Every database call goes through the `store` object near the top of the script (`get`, `set`, `update`, `del`, `acquire`, `list`, `watch`). Nothing else touches the platform `db`. To port the board to a self-hosted server (op log plus MCP), you replace that one object.

Collections:

| Path | Written by | Holds |
|---|---|---|
| `cards/<id>` | the page only, via `commit()` | card state with `rev`, plus `src` for cards that come from the sheet |
| `events/<id>` | the page only | one attributed event per change (`actor`, `by`, `op`, `changes`, `source`) |
| `locks/<id>` | the page only | short leases |
| `config/sheet` | the page only (Connect button) | `{id, tab}` of the linked Google Sheet |
| `suggestions/<id>` | the page, or **external agents** | proposed changes waiting for a person to accept or reject |

## Suggestion inbox (external agents)

Other agents, such as Claude Code sessions using Artifact `write_db`, may write **only** to `suggestions/`. They never write to `cards/`, `events/`, `locks/` or `config/`.

```json
{
  "by": "claude-code:<session-name>",
  "source": "claude-code",
  "at": 1795600300000,
  "status": "pending",
  "summary": "T-01: widen the launch email to the waitlist",
  "ops": [
    {"op": "update", "id": "gs-t-01", "baseRev": 1, "title": "Draft launch email (beta + waitlist)"},
    {"op": "move",   "id": "gs-t-01", "baseRev": 1, "col": "doing"}
  ]
}
```

- `source` is `"claude-code"` or `"page"`. Each ghost card, the suggestion bar and the event log show who made the suggestion.
- `ops` holds 1 to 25 ops: `create {id?, title, body?, col, index?}`, `update {id, baseRev, title?, body?}`, `move {id, baseRev, col, index?}` or `delete {id, baseRev}`. `col` is one of `backlog`, `doing`, `review` or `done`.
- External ops on existing cards **must** carry `baseRev`, the card's `rev` when you read it. A suggestion without it is shown as invalid and can't be accepted.
- When someone clicks Accept, the page validates the suggestion again (`validateSuggestion`, then `normOp`/`simulate`) and refuses it if any `baseRev` no longer matches. The page sets `status` to `accepted`, `rejected` or `stale`. Agents should not change it.

## Google Sheets source

**Where sync runs:** in the page, through the viewer-side `mcp` capability (the viewer's own Google Sheets connector, using `get_values` and `update_values`). The accept click does the re-read, the comparison and the write in one place, so Claude never has to watch for accepts and nothing needs polling. Claude Code's only part is writing suggestions.

**Sheet layout:** a tab named `Tasks`. Row 1 holds headers, then the columns are A `ID`, B `Title`, C `Notes`, D `Status` (Backlog, Doing, Review or Done).

**Pull** (button): each row with an ID becomes card `gs-<id>`. The card's `src` keeps `{sheet, tab, rowId, row, seen: {title, body, status}}`, the values last read from or written to the sheet. Cards deleted on the board are not brought back.

**Write-back on accept:** for every sheet-backed card that the suggestion changes, the page:
1. re-reads that row,
2. refuses if column A no longer holds the same ID (the rows moved), or if any cell it would write differs from `seen`. In that case it writes nothing, marks the suggestion `stale` with a reason, and logs a `stale` event,
3. otherwise writes only the changed cells, updates `seen`, and then commits the card change. If that commit fails, it tries to put the old cell values back.

**Race window that remains:** Sheets has no conditional writes. A hand edit made between the re-read and the write (one connector round trip, about a second) is overwritten without warning. Rows inserted or sorted in that gap can also shift the target row. The page states this under "How write-back works". Deletes and new cards stay on the board and are never written to the sheet.
