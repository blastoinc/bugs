import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import { runRunner } from "../scripts/oss_runner.mjs";

const dir = mkdtempSync(join(tmpdir(), "runner-test-"));
after(() => rmSync(dir, { recursive: true }));
let count = 0;
function fixture(value) {
  const path = join(dir, String(count++));
  writeFileSync(path, typeof value === "string" ? value : JSON.stringify(value));
  return path;
}
const issue = { number: 42, title: "Saving a draft", body: "### Severity\nHigh",
  labels: [{ name: "Confirmed" }], state: "OPEN", url: "https://example.test/issues/42" };
const event = { action: "labeled", label: { name: "confirmed" }, issue: { ...issue, html_url: issue.url } };
const env = { GITHUB_EVENT_PATH: fixture(event), BLASTO_AGENT_CMD: "agent dummy-secret",
  BLASTO_VERIFY_CMD: "check", GH_TOKEN: "dummy-token" };
const preview = { env, openPr: true, dryRun: true, execute: assert.fail };

test("event dry run executes only WASI and previews steps without credentials", async () => {
  const result = await runRunner(preview);
  assert.equal(result.branch, "blasto/issue-42-saving-a-draft");
  assert.equal(result.issue_number, 42);
  assert.equal(result.issue_url, issue.url);
  assert.match(result.prompt, /severity: High/);
  assert.match(result.prompt, /run relevant tests/);
  assert.ok(result.commands.includes("gh pr create"));
  assert.doesNotMatch(JSON.stringify(result), /dummy/);
});

test("gh lookup uses argv, accepts uppercase state and skips unapproved issues", async () => {
  for (const labels of [[], ["bug"], ["confirmed", "Spam"], ["build-pr"]]) {
    const result = await runRunner({ ...preview, issue: 42, repo: "example/project", workdir: dir,
      execute(file, args, options) {
        assert.equal(file, "gh");
        assert.deepEqual(args, ["issue", "view", "42", "--json", "number,title,body,state,url,labels", "--repo", "example/project"]);
        assert.equal(options.cwd, dir);
        return JSON.stringify({ ...issue, labels });
      } });
    assert.equal(result.outcome, labels.includes("build-pr") ? "run" : "skip");
  }
});

test("REST issue uses html_url, veto stops all commands, force overrides", async () => {
  const input = fixture({ ...issue, html_url: issue.url, url: "https://api.example.test/42", labels: ["duplicate"] });
  assert.equal((await runRunner({ ...preview, dryRun: false, input })).outcome, "skip");
  assert.equal((await runRunner({ ...preview, input, force: true })).issue_url, issue.url);
});

test("local fields reach the agent on stdin before verification", async () => {
  const input = fixture({ kind: "feature-request", title: "More colors", summary: "Palette",
    expected: "Red", actual: "Blue", steps: ["Open", "Select"] });
  const calls = [];
  const result = await runRunner({ env, input, execute(file, args, options) {
    const input = calls.length ? undefined : readFileSync(options.stdio[0], "utf8");
    calls.push([file, args, { ...options, input }]);
  } });
  assert.equal(result.branch, "blasto/feature-request-more-colors");
  assert.match(result.prompt, /Palette[\s\S]*Open\nSelect[\s\S]*Red[\s\S]*Blue/);
  assert.deepEqual(calls.map(([file, args]) => [file, ...args]),
    [["sh", "-c", env.BLASTO_AGENT_CMD], ["sh", "-c", "check"]]);
  assert.equal(calls[0][2].input, result.prompt);
  assert.equal(calls[0][2].env.GH_TOKEN, undefined);
});

test("file placeholder, git and gh keep issue text out of shell syntax", async () => {
  const title = 'Save "$(touch bad)" & `exit`';
  const body = "private contents\n$(false) ' ; echo";
  const input = fixture({ ...issue, title, body });
  let promptFile, bodyFile, branch, status = 0;
  const calls = [];
  const result = await runRunner({ input, env: {}, openPr: true, agentCmd: "agent --file {prompt_file}",
    execute(file, args, options) {
      calls.push([file, ...args]);
      if (file === "sh") {
        assert.equal(args[1], 'agent --file "$BLASTO_PROMPT_FILE"');
        promptFile = options.env.BLASTO_PROMPT_FILE;
        assert.ok(readFileSync(promptFile, "utf8").includes(body));
      } else if (file === "git") {
        if (args[0] === "status") return status++ ? " M file" : "";
        if (args[0] === "switch") branch = args[2];
        if (args[1] === "--show-current") return branch;
      } else {
        assert.equal(file, "gh");
        bodyFile = args.at(-1);
        assert.match(readFileSync(bodyFile, "utf8"), /#42/);
        assert.deepEqual(args, ["pr", "create", "--head", branch, "--title", "Fix: " + title, "--body-file", bodyFile]);
      }
    } });
  assert.equal(result.branch, "blasto/issue-42-save-touch-bad-exit");
  assert.deepEqual(calls.slice(-3).map(call => call[1]), ["commit", "push", "pr"]);
  assert.ok(!existsSync(promptFile) && !existsSync(bodyFile));
});

test("clean tree after agent skips publishing, dirty initial tree stops before agent", async () => {
  for (const dirty of [false, true]) {
    const calls = [];
    const task = runRunner({ env, openPr: true, execute(file, args) {
      calls.push([file, ...args]);
      if (args[0] === "status") return dirty ? " M file" : "";
      if (args[0] === "branch") return "blasto/issue-42-saving-a-draft";
    } });
    if (dirty) {
      await assert.rejects(task, /clean working tree/);
      assert.equal(calls.length, 1);
    } else {
      await task;
      assert.deepEqual(calls[2], ["git", "switch", "blasto/issue-42-saving-a-draft"]);
      assert.equal(calls.at(-1)[1], "status");
    }
  }
});

test("agent and verification failures stop execution and hide child output", async () => {
  for (const failure of [1, 2]) {
    let calls = 0;
    await assert.rejects(runRunner({ env, execute() {
      if (++calls === failure) throw new Error("dummy-secret");
    } }), { message: failure === 1 ? "Agent failed." : "Verification failed." });
    assert.equal(calls, failure);
  }
});

test("invalid JSON, absent titles and missing commands fail closed", async () => {
  for (const report of ['{"title":"x",}', '{"title":"x","ignored":falsee}', {}, { title: " " }]) {
    await assert.rejects(runRunner({ ...preview, force: true, input: fixture(report) }), /JSON/);
  }
  await assert.rejects(runRunner({ env: {}, input: fixture(event) }), /agent-cmd/);
});

test("CLI help, local preview and Actions log redaction", () => {
  const script = fileURLToPath(new URL("../scripts/oss_runner.mjs", import.meta.url));
  const cli = (args, extra = {}) => spawnSync(process.execPath, [script, ...args],
    { encoding: "utf8", env: { ...env, ...extra } });
  assert.match(cli(["--help"]).stdout, /--workdir/);
  assert.match(JSON.parse(cli(["--dry-run"]).stdout).prompt, /Saving a draft/);
  const ci = cli(["--dry-run"], { GITHUB_ACTIONS: "true" });
  assert.equal(ci.status, 0);
  assert.doesNotMatch(ci.stdout + ci.stderr, /dummy|Saving|draft|High/);
});
