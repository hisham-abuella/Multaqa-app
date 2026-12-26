#!/usr/bin/env python3
"""Remove the legacy-migration block from web/app.js for the public snapshot.

    python3 tools/strip-private.py [path/to/app.js]

The block between `// legacy-migration:begin` and `// legacy-migration:end` is replaced by `const LEGACY = null;`
(the app then skips the migration). Fails, changing nothing, if either marker is missing, out of order, or
appears more than once. Run only when building the public snapshot, never in the private install.
"""
import re
import sys
from pathlib import Path

BEGIN, END = "// legacy-migration:begin", "// legacy-migration:end"


def strip(text):
    if text.count(BEGIN) != 1 or text.count(END) != 1:
        raise ValueError("expected exactly one %s and one %s" % (BEGIN, END))
    if text.index(BEGIN) > text.index(END):
        raise ValueError("%s comes before %s" % (END, BEGIN))
    return re.sub(re.escape(BEGIN) + r".*?" + re.escape(END), lambda m: "const LEGACY = null;", text, flags=re.S)


def main(argv):
    path = Path(argv[1]) if len(argv) > 1 else Path(__file__).resolve().parent.parent / "web" / "app.js"
    try:
        out = strip(path.read_text(encoding="utf-8"))
    except (ValueError, OSError) as e:
        print("strip-private: %s: %s" % (path, e), file=sys.stderr)
        return 1
    with open(path, "w", encoding="utf-8", newline="") as f:
        f.write(out)
    print("strip-private: legacy block removed from %s" % path)
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv))
