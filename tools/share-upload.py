#!/usr/bin/env python3
"""Replace the text of an online view-only copy (share/worker.js) with the one tools/share-copy.py just built.

    python3 tools/share-upload.py local/share/garden-site

Sends data.json and boards/*.json as one value, so visitors get the old copy or the new one, never half of each.
Needs CLOUDFLARE_API_TOKEN (Workers KV Storage: Edit, nothing else), CLOUDFLARE_ACCOUNT_ID and COPY_NAMESPACE_ID
in the environment. Never prints the token.
"""
import importlib.util
import json
import os
import pathlib
import re
import sys
import urllib.error
import urllib.request

LIMIT = 2 * 1024 * 1024      # share/worker.js reads all of it for each request


class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *a):      # the token must not follow a redirect to another address
        return None


def bundle(site):
    spec = importlib.util.spec_from_file_location("multaqa_share_copy", pathlib.Path(__file__).with_name("share-copy.py"))
    tool = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(tool)
    if tool.MARK not in (site / "index.html").read_text(encoding="utf-8"):
        raise ValueError("not a copy made by tools/share-copy.py")
    files = [site / "data.json", *sorted((site / "boards").glob("*.json"))]
    out = {}
    for f in files:
        if f.is_symlink():
            raise ValueError(f"{f.name} is a link")
        out[f.relative_to(site).as_posix()] = text = f.read_text(encoding="utf-8")
        json.loads(text)
    raw = json.dumps(out, ensure_ascii=False).encode("utf-8")
    if len(raw) > LIMIT:
        raise ValueError("the copy is too big")
    return raw, len(out)


def main(site):
    raw, n = bundle(pathlib.Path(site))
    token = os.environ.get("CLOUDFLARE_API_TOKEN", "").strip()
    account, space = (os.environ.get(k, "").strip() for k in ("CLOUDFLARE_ACCOUNT_ID", "COPY_NAMESPACE_ID"))
    if not token or not all(re.fullmatch(r"[0-9a-f]{32}", x) for x in (account, space)):
        raise ValueError("set CLOUDFLARE_API_TOKEN, CLOUDFLARE_ACCOUNT_ID and COPY_NAMESPACE_ID")
    req = urllib.request.Request(f"https://api.cloudflare.com/client/v4/accounts/{account}/storage/kv/namespaces/{space}/values/copy",
                                 data=raw, method="PUT", headers={"Authorization": "Bearer " + token, "Content-Type": "application/octet-stream"})
    try:
        with urllib.request.build_opener(NoRedirect).open(req, timeout=60) as r:
            ok = json.load(r).get("success")
    except urllib.error.HTTPError as e:
        raise ValueError(f"Cloudflare refused the update (HTTP {e.code}); the old copy is still up") from None
    if not ok:
        raise ValueError("Cloudflare didn't confirm the update")
    print(f"updated: {n} files, {len(raw) // 1024} KB")


if __name__ == "__main__":
    if len(sys.argv) != 2 or sys.argv[1].startswith("-"):
        sys.exit(__doc__)
    try:
        main(sys.argv[1])
    except (ValueError, OSError) as e:
        sys.exit(str(e))
