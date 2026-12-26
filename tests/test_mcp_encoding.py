#!/usr/bin/env python3
"""tools/mcp_server.py speaks UTF-8 on stdin and stdout even when the platform code page is not (Windows pipes).
Starts it with PYTHONIOENCODING=cp1252, sends initialize and tools/list (the reaction tool names an emoji), and checks
the answers. Needs no running Multaqa and no network."""
import json
import os
import subprocess
import sys
import unittest
from pathlib import Path

SERVER = Path(__file__).resolve().parent.parent / "tools" / "mcp_server.py"


class McpEncoding(unittest.TestCase):
    def test_cp1252_pipes(self):
        env = {k: v for k, v in os.environ.items() if not k.startswith("MULTAQA_")}
        env["PYTHONIOENCODING"] = "cp1252"
        env.pop("PYTHONUTF8", None)
        msgs = [{"jsonrpc": "2.0", "id": 1, "method": "initialize", "params": {}},
                {"jsonrpc": "2.0", "method": "notifications/initialized"},
                {"jsonrpc": "2.0", "id": 2, "method": "tools/list"}]
        stdin = "".join(json.dumps(m, ensure_ascii=False) + "\n" for m in msgs).encode("utf-8")
        r = subprocess.run([sys.executable, str(SERVER)], input=stdin, capture_output=True, env=env, timeout=30)
        self.assertEqual(r.returncode, 0, r.stderr.decode("utf-8", "replace"))
        lines = [json.loads(x) for x in r.stdout.decode("utf-8").splitlines()]
        self.assertEqual([m["id"] for m in lines], [1, 2])
        tools = lines[1]["result"]["tools"]
        self.assertGreater(len(tools), 10)
        self.assertIn("\U0001F44D", json.dumps(tools, ensure_ascii=False), "the emoji should arrive as UTF-8")


if __name__ == "__main__":
    unittest.main()
