# The Multaqa website

A static page about Multaqa: plain HTML, CSS and JavaScript, no build step for the page itself and no
requests to other sites (fonts and icons come from `demo/`).

| File | What it is |
| --- | --- |
| `index.html` | The page: sticky nav with a progress line, hero (Before | After), the app in a window with chapters and a guided tour, AI, customising, hosting, set-up steps and Get links, questions |
| `site.css` | Styles and the scroll-started animations (their resting state is the end state, so reduced motion shows them finished) |
| `SETUP.md` | A byte-for-byte copy of the repo's `SETUP.md` (made by `tools/build-website.py`, or `--setup-only`): the "Copy setup guide for your AI" button fetches it |
| `site.js` | The hero's Before | After (chat clutter, counters, flip words, the turn into one window), the phone Sections menu, Host cards carousel, theme tabs, setup timeline, copy buttons, starting each animation when it scrolls into view, the nav's current section and progress line, the app window settling into place, command tabs, copy buttons |
| `tour.js` | The chapter list and guided tour: drive the embedded app (same origin), move a cursor, ring small things the caption talks about |
| `star.svg`, `arch.svg` | The eight-point star (hero background) and the arch (behind the app section) |
| `demo/` | Built by `tools/build-website.py`: a read-only copy of `web/` running on the made-up demo data |

## Rebuild the demo

The demo is made from `tools/make-demo.py` (a community garden and a book club; every name in it is made up).
Rebuild it after changing `web/` or the demo data:

```sh
python3 tools/build-website.py
```

It writes `website/demo/` only and never reads your real data folder or spaces. The copied `index.html` carries
`<meta name="multaqa-static">`, so the app stays read-only even on 127.0.0.1 (only that mark does it: no query
string). Every write is refused with a "read-only demo" notice, and search runs locally on the exported data.
`data.json` records the build date and the page moves every date forward by the days since, so the demo always
looks current. The export runs in a fresh process with a clean environment and stops unless the only space is the
temporary demo folder. Output goes only to `website/demo`.

## Preview

```sh
python3 -m http.server 8900 --bind 127.0.0.1 -d website
```

Then open http://127.0.0.1:8900. Use another free port if 8900 is taken (a real Multaqa uses 8796 and 8797,
the local demo 8896 and 8897). After changing `site.css`, `site.js` or `tour.js`, bump the `?v=` on their links
in `index.html` so browsers fetch the new files.

## Checks

`python3 tests/test_website.py`: the demo build and its isolation, read-only mode, date aging, local search, no
outside requests, the claims on the page, every command is the README's, and a privacy scan of everything under
`website/`. `node tests/test_website_tour.mjs` (headless Chrome): the Before | After toggle, the tour (pause, Next,
Escape, chapters) and the read-only demo. Both are part of `python3 tests/run_all.py`.

Publishing this folder (for example on GitHub Pages) makes it public, including the demo's made-up data.
