"""share/vscode: the VS Code extension. The manifest and the commands it runs are checked here; model.js runs
under a real `node` (skipped without it)."""
import json
import re
import shutil
import sys
import unittest

from unittest import mock

from helpers import REAL_RUN, ROOT, AgentboxTestCase, ab

EXT = ROOT / "share" / "vscode"


class ManifestTests(unittest.TestCase):
    def setUp(self):
        self.pkg = json.loads((EXT / "package.json").read_text())
        code = lambda f: re.sub(r"^\s*//.*$", "", (EXT / f).read_text(encoding="utf-8"), flags=re.M)   # not comments
        self.review = code("review.js")
        self.src = code("extension.js") + self.review

    def test_every_contributed_command_is_registered(self):
        ids = {c["command"] for c in self.pkg["contributes"]["commands"]}
        registered = set(re.findall(r'cmd\("(agentbox\.[A-Za-z]+)"', self.src))
        self.assertEqual(ids, registered)
        for menu in self.pkg["contributes"]["menus"].values():
            for item in menu:
                self.assertIn(item["command"], ids)

    def test_runs_only_the_dashboards_verbs_and_never_destructive_flags(self):
        verbs = set(re.findall(r'\[\s*"([a-z]+)", name', self.src)) | set(re.findall(r'\["(dashboard)", "--', self.src))
        self.assertEqual(verbs, {"progress", "logs", "fetch", "up", "stop", "review", "code", "dashboard"})
        for bad in ("--force", "--start", '"down"', '"fresh"', '"run"', '"resume"'):
            self.assertNotIn(bad, self.src)

    def test_review_runs_only_review_and_read_only_git(self):
        calls = re.findall(r'runAgentbox\(\[\s*"([a-z]+)"', self.review)
        self.assertEqual(set(calls), {"review"})
        self.assertEqual(set(re.findall(r'"--[a-z-]+"', self.review)), {'"--files"', '"--json"', '"--tip"',
                                                                       '"--mark"', '"--merge"', '"--delete"',
                                                                       '"--no-pager"'})
        self.assertEqual(set(re.findall(r'git\(ws, \["([a-z-]+)", "([a-z-]+)"', self.review)),
                         {("cat-file", "-s"), ("cat-file", "blob")})
        self.assertNotIn("shell", re.sub(r"agentbox\.cmd", "", self.review.split("function git(")[1].split("\n}\n")[0]))

    def test_review_menus_use_registered_commands_and_a_context_key(self):
        title = self.pkg["contributes"]["menus"]["editor/title"]
        self.assertTrue(title and all("agentbox.reviewing" in m["when"] and "agentbox-git" in m["when"] for m in title))
        for kb in self.pkg["contributes"]["keybindings"]:
            self.assertIn("agentbox.reviewing", kb["when"])

    def test_files_exist(self):
        self.assertTrue((EXT / self.pkg["main"]).is_file())
        icon = self.pkg["contributes"]["viewsContainers"]["activitybar"][0]["icon"]
        self.assertTrue((EXT / icon).is_file())


class PackTests(unittest.TestCase):
    def test_vsix_holds_the_extension_and_a_manifest(self):
        import tempfile, zipfile
        from xml.dom import minidom
        with tempfile.TemporaryDirectory() as d:
            vsix = ab.pack_vsix(d, EXT)
            with zipfile.ZipFile(vsix) as z:
                names = set(z.namelist())
                self.assertEqual(names, {"[Content_Types].xml", "extension.vsixmanifest"}
                                 | {f"extension/{f}" for f in ab.VSCODE_EXT_FILES})
                ident = minidom.parseString(z.read("extension.vsixmanifest")).getElementsByTagName("Identity")[0]
                self.assertEqual(ident.getAttribute("Publisher") + "." + ident.getAttribute("Id"), "sedaudio.agentbox")
                minidom.parseString(z.read("[Content_Types].xml"))

    def test_every_file_the_extension_needs_is_packed(self):
        shipped = {str(p.relative_to(EXT)).replace("\\", "/") for p in EXT.rglob("*") if p.is_file()}
        self.assertEqual(shipped, set(ab.VSCODE_EXT_FILES))


class CommandTests(AgentboxTestCase):
    """`agentbox vscode`: `code` is stubbed; nothing touches the real VS Code."""

    def fake_code(self, listed="", list_rc=0):
        calls = []
        def run(cmd, **kw):
            calls.append(cmd[1:])
            if "--list-extensions" in cmd:
                return mock.Mock(returncode=list_rc, stdout=listed, stderr="boom" if list_rc else "")
            return mock.Mock(returncode=0, stdout="")
        for p in (mock.patch.object(ab, "find_vscode", lambda cfg: "/x/code"),
                  mock.patch.object(ab.shutil, "which", lambda c: "/x/code"),
                  mock.patch.object(ab.subprocess, "run", run)):
            p.start()
            self.addCleanup(p.stop)
        return calls

    def test_status(self):
        self.fake_code("ms-python.python@1.0\nsedaudio.agentbox@0.0.9\n")
        code, out, _ = self.run_main("vscode", "status", "--json")
        self.assertEqual(code, 0)
        self.assertEqual(json.loads(out)["state"], "outdated")

    def test_install_packs_and_installs_with_force(self):
        calls = self.fake_code()
        code, out, err = self.run_main("vscode", "install")
        self.assertEqual(code, 0, err)
        inst = [c for c in calls if c[0] == "--install-extension"]
        self.assertEqual(len(inst), 1)
        self.assertTrue(inst[0][1].endswith(".vsix") and inst[0][2] == "--force")
        self.assertFalse(any(c[0] == "--list-extensions" for c in calls))     # install doesn't need the list

    def test_a_failed_listing_is_an_error_not_missing(self):
        self.fake_code(list_rc=1)
        for action in ("status", "uninstall"):
            code, _, err = self.run_main("vscode", action)
            self.assertNotEqual(code, 0)
            self.assertIn("boom", err)

    def test_uninstall_only_when_installed(self):
        calls = self.fake_code()
        self.assertEqual(self.run_main("vscode", "uninstall")[0], 0)
        self.assertFalse(any(c[0] == "--uninstall-extension" for c in calls))
        calls = self.fake_code("sedaudio.agentbox@0.1.0\n")
        self.run_main("vscode", "uninstall")
        self.assertIn(["--uninstall-extension", "sedaudio.agentbox"], calls)

    def test_json_only_for_status(self):
        self.assertEqual(self.run_main("vscode", "install", "--json")[0], 2)


@unittest.skipUnless(shutil.which("node"), "needs node")
class ModelTests(unittest.TestCase):
    def test_model(self):
        r = REAL_RUN(["node", str(ROOT / "tests" / "fixtures" / "vscode_model_test.js"), str(EXT / "model.js")],
                     capture_output=True, text=True, timeout=60)
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertEqual(r.stdout.strip(), "ok")

    def test_review_commands_with_a_stub_vscode(self):
        r = REAL_RUN(["node", str(ROOT / "tests" / "fixtures" / "vscode_review_test.js"), str(EXT)],
                     capture_output=True, text=True, timeout=60)
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertEqual(r.stdout.strip(), "ok")
