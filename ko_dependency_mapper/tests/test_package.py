"""Static checks on the app package: things Splunk would only tell you about at install time."""
import ast
import configparser
import glob
import os
import re
import shutil
import subprocess
import unittest
import xml.etree.ElementTree as ET

APP = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))


def p(*parts):
    return os.path.join(APP, *parts)


def read(path):
    with open(path) as fh:
        return fh.read()


class Package(unittest.TestCase):
    def test_python_sources_parse_as_python_3_7(self):
        # Splunk 9.0 ships Python 3.7; the app must not use newer syntax.
        for f in glob.glob(p("bin", "*.py")):
            with open(f) as fh:
                ast.parse(fh.read(), f, feature_version=(3, 7))

    def test_conf_files_parse_and_command_file_exists(self):
        for f in glob.glob(p("default", "*.conf")):
            cp = configparser.ConfigParser(interpolation=None, strict=True)
            cp.optionxform = str
            with open(f) as fh:
                cp.read_file(fh)
        cp = configparser.ConfigParser(interpolation=None)
        cp.read(p("default", "commands.conf"))
        self.assertEqual(cp["kodeps"]["chunked"], "true")
        self.assertTrue(os.path.exists(p("bin", cp["kodeps"]["filename"])))
        app = configparser.ConfigParser(interpolation=None)
        app.read(p("default", "app.conf"))
        self.assertEqual(app["package"]["id"], os.path.basename(APP))
        self.assertRegex(app["launcher"]["version"], r"^\d+\.\d+\.\d+$")

    def test_every_view_is_valid_xml_and_in_the_nav(self):
        views = {os.path.basename(f)[:-4] for f in glob.glob(p("default", "data", "ui", "views", "*.xml"))}
        for f in glob.glob(p("default", "data", "ui", "views", "*.xml")):
            root = ET.parse(f).getroot()
            self.assertIn(root.tag, ("form", "dashboard"), f)
            self.assertTrue(root.findtext("label"), f)
        nav = ET.parse(p("default", "data", "ui", "nav", "default.xml")).getroot()
        listed = {v.get("name") for v in nav.iter("view")} - {"search"}
        self.assertEqual(listed, views)
        self.assertEqual([v.get("name") for v in nav.iter("view") if v.get("default") == "true"], ["overview"])

    def test_view_links_point_at_real_views(self):
        views = {os.path.basename(f)[:-4] for f in glob.glob(p("default", "data", "ui", "views", "*.xml"))}
        for f in glob.glob(p("default", "data", "ui", "views", "*.xml")):
            text = read(f)
            for target in re.findall(r"<link[^>]*>([a-z_]+)\?", text) + re.findall(r'href="([a-z_]+)"', text):
                self.assertIn(target, views, "%s links to unknown view %s" % (os.path.basename(f), target))

    def test_view_tokens_are_defined_and_dollars_balanced(self):
        for f in glob.glob(p("default", "data", "ui", "views", "*.xml")):
            text = read(f)
            defined = set(re.findall(r'token="([\w.]+)"', text)) | {"form." + t for t in re.findall(r'token="(\w+)"', text)}
            for tok in re.findall(r"(?<!\$)\$([A-Za-z_][\w.]*)(?:\|\w+)?\$(?!\$)", text):
                if tok.startswith("row."):
                    continue
                self.assertIn(tok, defined, "%s uses undefined token $%s$" % (os.path.basename(f), tok))
            stripped = text.replace("$$", "")
            self.assertEqual(stripped.count("$") % 2, 0, "unbalanced $ in " + os.path.basename(f))

    def test_view_searches_use_only_known_kodeps_options(self):
        import sys
        sys.path.insert(0, p("bin"))
        import kodeps
        options = {k for k, v in vars(kodeps.KoDepsCommand).items() if v.__class__.__name__ == "Option"}
        self.assertTrue({"mode", "app", "target", "audit_days"} <= options)
        modes = set(kodeps.MODES)
        for f in glob.glob(p("default", "data", "ui", "views", "*.xml")) + [p("appserver", "static", "dep_graph.js")]:
            text = read(f)
            calls = re.findall(r"\|\s*kodeps\s+([^<|`'\n]*)", text)
            if f.endswith(".js"):  # options appended piecemeal: q += ' app="...'
                calls += re.findall(r"q \+= ' ?([a-z_]+=)", text)
            for call in calls:
                for key, _ in re.findall(r"\b([a-z_]+)=(\"[^\"]*\"|\S+)", call):
                    self.assertIn(key, options, "%s uses unknown kodeps option %s" % (os.path.basename(f), key))
                m = re.search(r"mode=(\w+)", call)
                if m:
                    self.assertIn(m.group(1), modes)

    def test_js_syntax(self):
        node = shutil.which("node")
        if not node:
            self.skipTest("node not installed")
        subprocess.check_call([node, "--check", p("appserver", "static", "dep_graph.js")])

    def test_static_assets_referenced_by_views_exist(self):
        text = read(p("default", "data", "ui", "views", "dependency_map.xml"))
        for attr in ("script", "stylesheet"):
            name = re.search(r'%s="([^"]+)"' % attr, text).group(1)
            self.assertTrue(os.path.exists(p("appserver", "static", name)), name)
        self.assertTrue(os.path.exists(p("static", "appIcon.png")))

    def test_built_package_is_clean_and_self_contained(self):
        import sys
        import tarfile
        import tempfile
        sys.path.insert(0, os.path.join(APP, "tests"))
        from protocol import run_command
        with tempfile.TemporaryDirectory() as tmp:
            out = subprocess.check_output([p("package.sh"), tmp]).decode().strip()
            self.assertTrue(out.endswith(".spl") and os.path.exists(out))
            with tarfile.open(out) as tar:
                names = tar.getnames()
                tar.extractall(tmp)
            root = os.path.basename(APP)
            self.assertTrue(all(n == root or n.startswith(root + "/") for n in names))
            for needed in ("default/app.conf", "default/commands.conf", "bin/kodeps.py", "bin/ko_graph.py",
                           "bin/ko_collect.py", "bin/sample_inventory.json", "bin/lib/splunklib/__init__.py",
                           "appserver/static/dep_graph.js", "metadata/default.meta"):
                self.assertIn(root + "/" + needed, names)
            bad = [n for n in names if n.endswith((".pyc", ".orig", ".rej", ".swp", ".pem", ".key"))
                   or "/__pycache__" in n or "/tests" in n or "/local" in n or n.endswith("package.sh")]
            self.assertEqual(bad, [])
            # The extracted app must run on its own, with no access to the source tree or tests.
            rows, msgs, err = run_command("mode=summary", "source=sample",
                                          bin=os.path.join(tmp, root, "bin", "kodeps.py"))
            self.assertEqual((msgs, rows[0]["objects"]), ([], "39"), err)


if __name__ == "__main__":
    unittest.main()
