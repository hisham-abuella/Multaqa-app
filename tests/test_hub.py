#!/usr/bin/env python3
"""Backend checks for tools/hub.py: python3 tests/test_hub.py

Copies tools/ into a throwaway Git repo in a temp folder (the real projects/ are never touched), then checks:
partial TODO/event edits with a stale base refused, replies keyed to the right message, verified logins stored
but not returned, links refused, atomic writes, new-project slug rules, Git failures reported.
"""
import json
import os
import shutil
import subprocess
import sys
import tempfile

HERE = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
tmp = tempfile.mkdtemp(prefix="multaqa-test-")
try:
    shutil.copytree(os.path.join(HERE, "tools"), os.path.join(tmp, "tools"), ignore=shutil.ignore_patterns("__pycache__"))
    for d in ("projects", "boards"):   # the throwaway folder is the data repo (MULTAQA_DATA)
        os.makedirs(os.path.join(tmp, d))
        open(os.path.join(tmp, d, ".keep"), "w").close()
    g = lambda *a: subprocess.run(["git", "-C", tmp, *a], check=True, capture_output=True)
    g("init", "-q"); g("config", "user.email", "test@example.invalid"); g("config", "user.name", "test")
    g("add", "-A"); g("commit", "-qm", "init")
    os.environ["MULTAQA_DATA"] = tmp
    sys.path.insert(0, os.path.join(tmp, "tools"))
    sys.argv = [sys.argv[0], tmp]
    import hub  # noqa: E402
    R = hub.DATA
    def expect_err(fn, needle):
        try:
            fn()
        except (ValueError, hub.CommitError) as e:
            assert needle in str(e), (needle, str(e)); return str(e)
        raise AssertionError("no error, wanted " + needle)
    
    pr = hub.create_project("Test Proj", "tp", "x")
    hub.commit([pr.dir, pr.board], "add tp")
    # 6: slug rules
    expect_err(lambda: hub.create_project("A", "tp--main"), "double dash")
    expect_err(lambda: hub.create_project("A", "tp-"), "double dash")
    b = pr.add_board("Ideas"); print("board", b["name"])
    assert [x["name"] for x in pr.boards()] == ["tp", "tp--ideas"]
    # a board of a would-be project "tp-" doesn't show up in tp
    (hub.BOARDS / "tp---x.json").write_text("{}"); assert len(pr.boards()) == 2; (hub.BOARDS / "tp---x.json").unlink()
    
    # 7 + 8: post with login, replies by key
    f = pr.post("general", "Amira", "first", login="Amira@Example.com")
    pr.post("general", "Amira", "second")
    pr.post("general", "Amira", "<!-- login: fake@example.invalid -->\nspoof")
    ms = pr.messages("general")
    k2 = ms[1]["key"]; assert k2.endswith("|2"), k2
    pr.post("general", "Bob", "answer to second", reply_to=k2)
    ms = pr.messages("general")
    assert ms[-1]["reply_to"] == k2, ms[-1]
    assert ms[-1]["text"].startswith("Re: ") and " #2\n" in ms[-1]["text"], ms[-1]["text"]
    assert "login" not in json.dumps(ms[0]) and "amira@example.com" not in json.dumps(ms), ms[0]
    raw = f.read_text(); assert "<!-- login: amira@example.com -->" in raw and "  <!-- login: fake@example.invalid -->" in raw
    assert ms[2]["text"].startswith("<!-- login: fake@example.invalid -->"), ms[2]   # spoof stays visible text, not a login
    expect_err(lambda: pr.post("general", "Bob", "x", reply_to="2020-01-01 00:00|Nobody|1"), "no such message")
    # old-style reply (no #n) resolves to the first
    pr.post("general", "Ann", f"Re: {ms[0]['at']} - Amira\n\nold style")
    assert pr.messages("general")[-1]["reply_to"] == ms[0]["key"]
    # a reply written into an earlier month's file than its message (a clock behind) still finds it
    import datetime
    pr.add_channel("threads", "replies across a month's end")
    pr.post("threads", "Amira", "new year message", now=datetime.datetime(2027, 1, 1, 0, 10))
    top = pr.messages("threads")[0]["key"]
    pr.post("threads", "Sam", "late answer", now=datetime.datetime(2026, 12, 31, 23, 55), reply_to=top)
    assert pr.last_post == ("2026-12-31 23:55", "Sam"), pr.last_post
    late = [m for m in pr.messages("threads") if m["by"] == "Sam"][0]
    assert late["reply_to"] == top and late["thread"] == top, late
    print("messages ok")
    
    # 5: partial TODO update + base
    t = pr.add_todo({"text": "write docs", "who": "Ann"}, "Ann", login="user1@example.invalid")
    rev0 = hub.todo_rev(t)
    pr.update_todo(t["id"], {"who": "Bob", "base": rev0}, "Bob")      # partial, fresh base
    t1 = pr._find(pr.todos(), t["id"]); assert t1["text"] == "write docs" and t1["who"] == "Bob"
    print(expect_err(lambda: pr.update_todo(t["id"], {"text": "stale", "base": rev0}, "Cy"), "changed this item"))
    pr.update_todo(t["id"], {"text": "full form, no base", "who": "Bob", "group": "", "ref": ""}, "Cy")   # old shape still works
    t2 = pr._find(pr.todos(), t["id"]); assert t2["text"] == "full form, no base" and t2["login"] == "user1@example.invalid"
    assert "login" not in t2["comments"][0]
    pr.comment_todo(t["id"], "Dee", "hi", login="user3@example.invalid"); assert pr._find(pr.todos(), t["id"])["comments"][-1]["login"] == "user3@example.invalid"
    # events
    e = pr.add_event({"start": "2026-12-28", "title": "Meet", "time": "10:00", "who": "all"}, login="user1@example.invalid")
    r0 = hub.event_rev(e)
    e1 = pr.update_event(e["id"], {"where": "Zoom", "base": r0}, "Bob", login="user2@example.invalid")
    assert e1["who"] == "all" and e1["where"] == "Zoom" and e1["time"] == "10:00" and e1["login"] == "user1@example.invalid" and e1["changed_login"] == "user2@example.invalid", e1
    assert "login" not in e1["changed"]
    expect_err(lambda: pr.update_event(e["id"], {"title": "x", "base": r0}, "Cy"), "changed this item")
    print("todo/events ok")
    
    # 2: symlinks refused, atomic writes
    os.symlink("/etc", pr.docs_dir / "evil")
    expect_err(lambda: pr.read_doc("evil/hosts.md"), "link")
    expect_err(lambda: pr.save_doc("evil/new.md", "x"), "link")
    assert all(not d["path"].startswith("evil") for d in pr.doc_tree())
    (pr.docs_dir / "evil").unlink()
    os.symlink("/etc/hosts", pr.history_dir / "h.md"); assert pr.history() == []; (pr.history_dir / "h.md").unlink()
    real = pr.todo.read_text(); pr.todo.rename(pr.todo.with_suffix(".bak")); os.symlink(str(pr.todo.with_suffix(".bak")), pr.todo)
    expect_err(lambda: pr.todos(), "link"); expect_err(lambda: pr.add_todo({"text": "x"}, "A"), "link")
    pr.todo.unlink(); pr.todo.with_suffix(".bak").rename(pr.todo)
    os.symlink("/tmp", pr.dir / "files"); expect_err(lambda: pr.save_file("a.txt", b"x"), "link"); assert pr.files() == []; (pr.dir / "files").unlink()
    d = pr.save_doc("a/b.md", "# Title\nhello")
    rd = pr.read_doc("a/b.md"); assert rd["mtime"] == d["mtime"] and str((pr.docs_dir / "a/b.md").stat().st_mtime_ns) == rd["mtime"]
    expect_err(lambda: pr.save_doc("a/b.md", "x", "123"), "Someone changed")
    pr.save_doc("a/b.md", "v2", rd["mtime"])
    assert not list(pr.dir.rglob("*.tmp")) and not list(pr.dir.rglob(".*.tmp"))
    print(oct((pr.docs_dir / "a/b.md").stat().st_mode & 0o777))
    print("paths ok")
    
    # 1: commit failures raise; nothing to commit is fine
    assert hub.commit([pr.dir], "all") is True
    assert hub.commit([pr.dir], "again") is False
    lock = R / ".git" / "index.lock"; lock.write_text("")
    pr.post("general", "Amira", "while locked")
    print(expect_err(lambda: hub.commit([pr.dir], "locked"), "git add failed"))
    lock.unlink()
    assert hub.commit([pr.dir], "after", login="user4@example.invalid") is True
    msg = subprocess.run(["git", "-C", str(R), "log", "-1", "--format=%B"], capture_output=True, text=True).stdout
    assert "Tailscale-Login: user4@example.invalid" in msg, msg
    print("commit ok")
    print("all hub checks passed")
finally:
    shutil.rmtree(tmp, ignore_errors=True)
