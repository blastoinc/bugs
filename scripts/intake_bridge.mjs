// Host shim only. Routing, parsing and payloads belong in blasto/*.blasto.
import { mkdtemp, open, readFile, rm } from "node:fs/promises";
import { devNull, tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { WASI } from "node:wasi";

const program = new URL("../generated/blasto/program.wasm", import.meta.url);
const timeoutMs = 15_000;

// Give the event file to the program as stdin and read its JSON decision from stdout.
async function decide(eventPath, expectedRoute) {
  const files = [];
  const folder = await mkdtemp(join(tmpdir(), "intake-"));
  try {
    const output = join(folder, "decision.json");
    for (const [path, mode] of [[eventPath, "r"], [output, "w"], [devNull, "w"]]) files.push(await open(path, mode));
    const [stdin, stdout, stderr] = files.map(file => file.fd);
    const wasi = new WASI({ version: "preview1", args: ["intake", expectedRoute], stdin, stdout, stderr });
    const { instance } = await WebAssembly.instantiate(await readFile(program), wasi.getImportObject());
    if (wasi.start(instance) !== 0) throw new Error();
    return JSON.parse(await readFile(output, "utf8"));
  } catch {
    // Do not echo program output or paths into public logs.
    throw new Error("Unable to process the GitHub event.");
  } finally {
    for (const file of files) await file.close();
    await rm(folder, { recursive: true, force: true });
  }
}

export async function runBridge({ env = process.env, fetchImpl = fetch } = {}) {
  const base = env.BLASTO_CORE_URL?.trim();
  const token = env.BLASTO_INTAKE_TOKEN?.trim();
  if (!base || !token) {
    return "Skipping intake. Configure both BLASTO_CORE_URL and BLASTO_INTAKE_TOKEN.";
  }

  const { outcome, message, path, body } = await decide(env.GITHUB_EVENT_PATH, env.INTAKE_ROUTE ?? "");
  if (outcome === "skip") return message;
  if (outcome !== "send") throw new Error(message);

  const signal = AbortSignal.timeout(timeoutMs);
  let response;
  try {
    response = await fetchImpl(base.replace(/\/+$/, "") + path, {
      method: "POST",
      headers: {
        "Authorization": "Bearer " + token,
        "Content-Type": "application/json",
        "X-Blasto-Source": "github-blastoinc-bugs",
      },
      body,
      redirect: "error",
      signal,
    });
    await response.body?.cancel();
  } catch (error) {
    // Do not echo secrets, issue content, or remote error details into public logs.
    if (signal.aborted || error.name === "TimeoutError") throw new Error("Intake request timed out.");
    throw new Error("Intake request failed.");
  }
  if (!response.ok) throw new Error("Intake returned HTTP " + response.status + ".");
  return "Issue forwarded to intake.";
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    console.log("::notice::" + await runBridge());
  } catch (error) {
    console.error("::error::" + error.message);
    process.exitCode = 1;
  }
}
