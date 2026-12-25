// I/O only. The WASI program owns eligibility and all generated text.
import { execFileSync } from "node:child_process";
import { closeSync, mkdtempSync, openSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { devNull, tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { WASI } from "node:wasi";

const program = new URL("../generated/blasto/program.wasm", import.meta.url);
const help = `Usage: node scripts/oss_runner.mjs [--input PATH | --issue NUMBER [--repo OWNER/REPO]]
  --input PATH       JSON report or issue (default GITHUB_EVENT_PATH)
  --agent-cmd CMD    BLASTO_AGENT_CMD, reads stdin or uses {prompt_file}
  --verify-cmd CMD   BLASTO_VERIFY_CMD, runs after the agent
  --workdir DIR      Repository directory (default cwd)
  --open-pr          Switch branch, commit changes, push and create a PR
  --force            Override report eligibility
  --dry-run          Preview the decision without making changes
  --help             Show this help`;

class RunnerError extends Error {}

export async function decideRunner(path, force = false) {
  const folder = mkdtempSync(join(tmpdir(), "decision-"));
  const files = [];
  try {
    const output = join(folder, "decision.json");
    for (const [name, mode] of [[path, "r"], [output, "w"], [devNull, "w"]]) {
      files.push(openSync(name, mode));
    }
    const [stdin, stdout, stderr] = files;
    const wasi = new WASI({ version: "preview1", args: ["bugs", force ? "runner:force" : "runner", "", "", ""],
      stdin, stdout, stderr });
    const { instance } = await WebAssembly.instantiate(readFileSync(program), wasi.getImportObject());
    if (wasi.start(instance) !== 0) throw new Error();
    return JSON.parse(readFileSync(output, "utf8"));
  } catch {
    throw new RunnerError("Unable to process the report.");
  } finally {
    files.forEach(fd => closeSync(fd));
    rmSync(folder, { recursive: true, force: true });
  }
}

export async function runRunner({
  env = process.env, input, issue, repo, workdir = process.cwd(), force = false,
  dryRun = false, openPr = false, agentCmd = env.BLASTO_AGENT_CMD,
  verifyCmd = env.BLASTO_VERIFY_CMD, execute = execFileSync,
} = {}) {
  function run(step, file, args, options = {}) {
    try {
      return execute(file, args, { cwd: workdir, env, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], ...options }) ?? "";
    } catch {
      throw new RunnerError(step + " failed.");
    }
  }
  const git = (...args) => run("Git " + args[0], "git", args);
  const folder = mkdtempSync(join(tmpdir(), "runner-"));
  try {
    if (issue !== undefined) {
      if (input !== undefined || !/^[1-9][0-9]*$/.test(issue)) {
        throw new RunnerError("Use --issue with a positive number and omit --input.");
      }
      const args = ["issue", "view", String(issue), "--json", "number,title,body,state,url,labels"];
      if (repo) args.push("--repo", repo);
      input = join(folder, "issue.json");
      writeFileSync(input, run("Issue lookup", "gh", args));
    }
    input ??= env.GITHUB_EVENT_PATH;
    if (!input) throw new RunnerError("Provide --input, --issue or GITHUB_EVENT_PATH.");
    const decision = await decideRunner(input, force);
    if (decision.outcome === "error") throw new RunnerError(decision.message);
    if (decision.outcome === "skip") return decision;
    if (dryRun) {
      // Configured shell commands may contain credentials. Show only the steps.
      const commands = [];
      if (openPr) commands.push("git status", "git switch");
      commands.push(agentCmd?.trim() ? "agent" : "agent (unconfigured)");
      if (verifyCmd?.trim()) commands.push("verify");
      if (openPr) commands.push("git status", "git add", "git commit", "git push", "gh pr create");
      return { ...decision, commands };
    }
    if (!agentCmd?.trim()) throw new RunnerError("Configure --agent-cmd or BLASTO_AGENT_CMD.");
    const { branch, prompt, pr_title, pr_body } = decision;
    if (openPr) {
      if (git("status", "--porcelain").trim()) throw new RunnerError("Start with a clean working tree.");
      if (git("branch", "--list", branch).trim()) git("switch", branch);
      else git("switch", "-c", branch);
    }

    // Only trusted configuration is shell syntax. Pass report data separately.
    const childEnv = { ...env };
    delete childEnv.GH_TOKEN;
    delete childEnv.GITHUB_TOKEN;
    const promptFile = join(folder, "prompt.txt");
    const useFile = agentCmd.includes("{prompt_file}");
    writeFileSync(promptFile, prompt);
    const stdin = openSync(promptFile, "r");
    try {
      run("Agent", "sh", ["-c", agentCmd.replaceAll("{prompt_file}", '"$BLASTO_PROMPT_FILE"')], {
        env: { ...childEnv, BLASTO_PROMPT_FILE: promptFile },
        stdio: [useFile ? "ignore" : stdin, "ignore", "ignore"],
      });
    } finally {
      closeSync(stdin);
    }
    if (verifyCmd?.trim()) {
      run("Verification", "sh", ["-c", verifyCmd], { env: childEnv, stdio: "ignore" });
    }
    if (openPr && git("status", "--porcelain").trim()) {
      if (git("branch", "--show-current").trim() !== branch) throw new RunnerError("Unexpected branch.");
      const body = join(folder, "body.md");
      writeFileSync(body, pr_body);
      git("add", "-A");
      git("commit", "-m", pr_title);
      const auth = env.GH_TOKEN ? ["-c", "credential.https://github.com.helper=!gh auth git-credential"] : [];
      run("Git push", "git", [...auth, "push", "--set-upstream", "origin", branch]);
      run("PR creation", "gh", ["pr", "create", "--head", branch, "--title", pr_title, "--body-file", body]);
    }
    return decision;
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const string = { type: "string" };
    const boolean = { type: "boolean" };
    const { values } = parseArgs({ options: {
      input: string, issue: string, repo: string, workdir: string,
      "agent-cmd": string, "verify-cmd": string, "open-pr": boolean,
      force: boolean, "dry-run": boolean, help: boolean,
    } });
    if (values.help) console.log(help);
    else {
      const result = await runRunner({ ...values, agentCmd: values["agent-cmd"],
        verifyCmd: values["verify-cmd"], dryRun: values["dry-run"], openPr: values["open-pr"] });
      // Only explicit local previews display user content.
      if (values["dry-run"] && !process.env.GITHUB_ACTIONS) console.log(JSON.stringify(result, null, 2));
      else console.log(JSON.stringify({ outcome: result.outcome, message: result.message, commands: result.commands }));
    }
  } catch (error) {
    console.error(error instanceof RunnerError ? error.message : "Runner failed. Check options and files.");
    process.exitCode = 1;
  }
}
