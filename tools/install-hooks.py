#!/usr/bin/env python3
"""Install the optional pre-push check in Git's hooks folder."""
import subprocess
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]


def install():
    name = subprocess.check_output(["git", "rev-parse", "--git-path", "hooks/pre-push"], cwd=ROOT)
    dest = ROOT / name.decode("utf-8").rstrip("\r\n")
    source = (ROOT / "tools/hooks/pre-push").read_bytes()
    dest.parent.mkdir(parents=True, exist_ok=True)
    try:
        with dest.open("xb") as f:
            f.write(source)
    except FileExistsError:
        if dest.is_symlink() or not dest.is_file() or dest.read_bytes() != source:
            raise SystemExit(f"Kept the existing hook at {dest}.")
    dest.chmod(dest.stat().st_mode | 0o111)
    print(f"Pre-push check ready at {dest}")


if __name__ == "__main__":
    install()
