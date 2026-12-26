"""Tests for blastospec_coverage.py. Run: python3 scripts/test_blastospec_coverage.py"""
import json
import os
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

sys.dont_write_bytecode = True
import blastospec_coverage as coverage

REPO = Path(__file__).resolve().parent.parent
SCRIPT = REPO / "scripts" / "blastospec_coverage.py"


def found(source):
    return {(method + " " + path).strip() for method, path in coverage.blasto_routes(source)}


class BlastoRoutes(unittest.TestCase):
    def test_absolute_routes(self):
        cases = {
            '@GET("/reports")': "GET /reports",
            '@post("/api/reports")': "POST /api/reports",
            'if (action === "PUT /api/reports") {}': "PUT /api/reports",
            'if (action === "GET /reports/latest") {}': "GET /reports/latest",
            'if (path == "/api/reports") {}': "/api/reports",
            'if (path === "/reports") {}': "/reports",
            'if (url.pathname === "/reports") {}': "/reports",
            'return `/icons/${name}.svg` === path;': "/icons/${name}.svg",
            'const paths = ["/api/reports"];': "/api/reports",
        }
        for source, route in cases.items():
            with self.subTest(source):
                self.assertIn(route, found(source))

    def test_match_arms(self):
        source = 'match (path) { "/api/a" => one(), "/b" | "/c" => two(), _ => none() }'
        self.assertEqual(found(source), {"/api/a", "/b", "/c"})

    def test_prefixes(self):
        source = '''
            if (path.startsWith("/api/v1/items/")) {}
            if (action.startsWith("POST /api/things/")) {}
            const file = action.stripPrefix("GET items/");
            if (value.startsWith("https://") || value.startsWith("bearer ")) {}
        '''
        self.assertEqual(found(source), {"/api/v1/items/*", "POST /api/things/*", "GET items/*"})

    def test_relative_tables(self):
        self.assertEqual(found('if (key === "POST items/:id/undo") {}'), {"POST items/:id/undo"})
        self.assertEqual(found('if (rest === "items/redeem" || rest === "") {}'), {"items/redeem"})
        self.assertEqual(found('const row = record(rest.stripPrefix("shop/"), "apples pears", "none");'), {"apples", "pears"})
        self.assertEqual(found('const part = record(rest, "items", "open close");'), {"items", "{}/open", "{}/close"})

    def test_comments_and_assertions_are_not_routes(self):
        source = '''
            /// Answers "GET /api/comment".
            /* path === "/api/block" */
            const link = "https://example.test"; if (path === "/api/real") {}
test(command("route.resolve", ["GET", "/api/absent; still a string"]) ===
    "missing /api/absent");
test(route("GET /api/absent") === "missing");
if (path === "/api/after") {}
        '''
        self.assertEqual(found(source), {"/api/real", "/api/after"})

    def test_repository_routes_are_scanned(self):
        routes = coverage.code_routes(REPO)
        self.assertEqual(set(routes), {"/api/intake/bugs", "/api/intake/feature-requests"})
        for route, file in routes.items():
            with self.subTest(route):
                self.assertTrue(file.endswith(".blasto"))


class Enforcement(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.root = Path(directory.name)
        self.write("CLAUDE.md", "Read spec/service.blastospec.")
        self.write("AGENTS.md", "Read spec/service.blastospec.")
        self.write(coverage.SETTINGS_FILE, (REPO / coverage.SETTINGS_FILE).read_text(encoding="utf-8"))
        self.spec("/api/listed")

    def write(self, name, text):
        file = self.root / name
        file.parent.mkdir(parents=True, exist_ok=True)
        file.write_text(text, encoding="utf-8")

    def spec(self, *paths):
        self.write("spec/service.blastospec", json.dumps({"endpoints": [{"method": "GET", "path": p} for p in paths]}))

    def check(self, **variables):
        env = {k: v for k, v in os.environ.items() if not k.startswith("BLASTOSPEC_") and k != "GITHUB_ACTIONS"}
        done = subprocess.run([sys.executable, str(SCRIPT), "--root", str(self.root)], env={**env, **variables}, capture_output=True, text=True)
        return done.returncode, done.stdout

    def test_repository_requires_coverage_and_spec(self):
        level = json.loads((REPO / coverage.SETTINGS_FILE).read_text(encoding="utf-8"))
        self.assertEqual((level["coverage_check"], level["require_spec"]), ("required", "required"))

    def test_listed_route_passes(self):
        self.write("blasto/routes.blasto", 'if (action === "GET /api/listed") {}')
        # The workflow passes unset repository variables as empty strings.
        self.assertEqual(self.check(BLASTOSPEC_COVERAGE_CHECK="", BLASTOSPEC_REQUIRE_SPEC="")[0], 0)

    def test_unlisted_routes_fail(self):
        for source in ['if (action === "GET /api/extra") {}', 'if (action === "GET /extra") {}', 'if (path.startsWith("/api/extra/")) {}',
                       'const part = record(rest, "extra", "none");']:
            with self.subTest(source):
                self.write("blasto/routes.blasto", source)
                code, output = self.check()
                self.assertEqual(code, 1, output)
                self.assertIn("extra", output)
                self.assertIn("(blasto/routes.blasto) is not listed", output)

    def test_code_routes_skips_commented_out_blasto_routes(self):
        self.write("blasto/routes.blasto", '''
// path === "/api/retired"
// if (action === "GET /api/retired/line") {}
/// Formerly "POST /api/retired/doc".
/* if (url.pathname === "/api/retired/block") {}
   "DELETE /api/retired/block" */
if (path === "/api/listed") {} // path === "/api/retired/trailing"
''')
        self.assertEqual(coverage.code_routes(self.root), {"/api/listed": "blasto/routes.blasto"})
        code, output = self.check()
        self.assertEqual(code, 0, output)

    def test_commented_out_command_is_not_a_command(self):
        self.write("blasto/help.blasto", "/*\n  blasto retired\n*/\nconst help = `\n  blasto extra\n`;")
        self.assertEqual(coverage.cli_commands(self.root), {"blasto extra"})

    def test_unlisted_command_fails(self):
        self.write("blasto/help.blasto", "const help = `\n  blasto extra\n`;")
        code, output = self.check()
        self.assertEqual(code, 1, output)
        self.assertIn("CLI command 'blasto extra'", output)

    def test_relative_route_needs_an_entry_under_a_mount(self):
        self.write("blasto/routes.blasto", 'if (path.startsWith("/api/example/")) {}')
        self.write("blasto/example.blasto", 'if (key === "GET usage") {}')
        # The same path on a consumed service is not an entry for this one.
        self.spec("/api/example/audit", "/api/other/usage")
        self.assertEqual(self.check()[0], 1)
        self.spec("/api/example/usage")
        self.assertEqual(self.check()[0], 0)

    def test_missing_spec_or_pointer_fails(self):
        self.write("AGENTS.md", "No pointer.")
        self.assertEqual(self.check()[0], 1)
        self.write("AGENTS.md", "Read spec/service.blastospec.")
        (self.root / "spec/service.blastospec").unlink()
        self.assertEqual(self.check()[0], 1)


if __name__ == "__main__":
    unittest.main()
