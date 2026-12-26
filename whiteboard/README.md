# Whiteboard

A local, Excalidraw-style whiteboard for brainstorming. People draw in the browser; Claude reads and writes the same board through a small JSON API; everyone sees changes live.

- Plain Python 3 standard library and plain JavaScript. No packages, no CDN, no build step.
- Listens on `127.0.0.1` only. It checks the Host header (no DNS rebinding) and refuses writes from other websites' pages.
- The board is written to disk at once after every change, as `boards/NAME.json` in the data repo, with snapshots in `boards/.history/` (at most one a minute, the last 50 kept). Multaqa's **Sync** is what commits it to Git.
- One whiteboard server serves every board; a board is picked with `?b=NAME`, for example `http://127.0.0.1:8797/?b=garden`.

```sh
python3 server.py                                       # starts the app and the whiteboard server (default port 8797)
```

The whiteboard alone, from the repo root. A board is only served when a project of the same name sits beside
the boards folder (`projects/garden` next to `boards/garden.json`), so make the demo data first and point at it:

```sh
python3 tools/make-demo.py ../Multaqa-demo
python3 whiteboard/server.py --board garden --port 8797 --boards-dir ../Multaqa-demo/boards
```

Then open http://127.0.0.1:8797/?b=garden (Windows PowerShell: `python`, and `..\Multaqa-demo\boards`).

## In the browser

Tools: select (V), pan (H or hold Space), sticky (S), box (R), ellipse (O), diamond (D), text (T), arrow (A, drag from one shape to another), pen (P), frame (F, a named section). Double-click to edit; on empty canvas it makes a new text. Undo/redo (⌘Z, ⇧⌘Z) covers your own changes. Dragging a frame by its title moves everything inside it. Text accepts `**bold**`, `*italic*` and `` `code` ``. Elements Claude made show an orange "Claude" tag on hover and flash when they arrive.

## API (for Claude)

Base `http://127.0.0.1:8797` (append `?b=NAME` to a URL to pick a board; without it you get the board the server was started with). The examples below use `?b=garden`, the demo's board. Send `Content-Type: application/json` and `X-Multaqa-Client: claude` on POST/PATCH/DELETE (writes without a browser's Origin need it) and `X-By: claude` so the board marks your elements.

| Call | What it does |
| --- | --- |
| `GET /api/board.md` | The board as Markdown: frames, what each holds, arrows. Read this first |
| `GET /api/board` | The board as JSON: `{board, version, elements: [...]}` back to front |
| `GET /api/elements/ID` | One element |
| `POST /api/elements` | Add one element, or `{"elements": [...]}` |
| `PATCH /api/elements/ID` | Change fields; `null` removes a field |
| `DELETE /api/elements/ID` | Remove it (and arrows attached to it) |
| `POST /api/batch` | `{"ops": [...]}`, all or nothing. Ops: `{"op":"add", ...element}`, `{"op":"update","id":..., ...fields}`, `{"op":"delete","id":...}`, `{"op":"front"/"back","id":...}` |
| `GET /api/events` | Server-sent events, one per change: `{version, by, ids}` |

Element fields:

| Field | Meaning |
| --- | --- |
| `type` | `sticky`, `rect`, `ellipse`, `diamond`, `text`, `frame`, `arrow`, `pen` |
| `id` | optional; the server gives `e1`, `e2`, … if left out |
| `x, y, w, h` | top-left corner and size; x grows right, y grows down. Sticky 180×180 by default |
| `in` | (add only) a frame id: leave out `x, y` and the server puts the element in the frame's next free spot, growing the frame if needed. With neither, it goes below everything |
| `text` | words (for a frame: its title). Up to 4000 characters |
| `color` | `ink`, `yellow`, `orange`, `pink`, `green`, `blue`, `purple`, `gray`, `none`, or `#rrggbb` |
| `fontSize` | default 16 (text 20); 48 for a heading |
| `align` | `left`, `center`, `right` |
| `from`, `to` | (arrow) element ids; or free ends `x, y` and `x2, y2` |
| `label` | (arrow) words on it |
| `points` | (pen) `[x0, y0, x1, y1, …]` relative to `x, y`; `w` is the line width |
| `dash` | dashed outline or line |

Examples:

```sh
B=http://127.0.0.1:8797; H=(-H 'Content-Type: application/json' -H 'X-Multaqa-Client: curl' -H 'X-By: claude')
curl -s "$B/api/board.md?b=garden"
curl -s "${H[@]}" -X POST "$B/api/elements?b=garden" -d '{"type":"frame","id":"f1","x":0,"y":0,"w":600,"h":400,"text":"Ideas"}'
curl -s "${H[@]}" -X POST "$B/api/elements?b=garden" -d '{"type":"sticky","text":"New idea","in":"f1"}'
curl -s "${H[@]}" -X POST "$B/api/batch?b=garden" -d '{"ops":[
  {"op":"add","id":"n1","type":"sticky","x":0,"y":0,"text":"Cause"},
  {"op":"add","id":"n2","type":"sticky","x":260,"y":0,"text":"Effect"},
  {"op":"add","type":"arrow","from":"n1","to":"n2","label":"leads to"}]}'
curl -s "${H[@]}" -X PATCH "$B/api/elements/n1?b=garden" -d '{"color":"green"}'
```

Good manners for Claude: read `board.md` before changing anything, change only what was asked, never rewrite or clear the board (people may be drawing at the same moment), and put new ideas in the frame they belong to.
