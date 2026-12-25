// Host shim only. Routing, parsing and payloads belong in blasto/*.blasto.
import { mkdtemp, open, readFile, rm } from "node:fs/promises";
import { devNull, tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { WASI } from "node:wasi";

const program = new URL("../generated/blasto/program.wasm", import.meta.url);
const timeoutMs = 15_000;

// Give the event file to the program as stdin and read its JSON decision from stdout.
async function decide(eventPath, expectedRoute, prod, dev, target) {
  const files = [];
  const folder = await mkdtemp(join(tmpdir(), "intake-"));
  try {
    const output = join(folder, "decision.json");
    for (const [path, mode] of [[eventPath, "r"], [output, "w"], [devNull, "w"]]) files.push(await open(path, mode));
    const [stdin, stdout, stderr] = files.map(file => file.fd);
    const wasi = new WASI({ version: "preview1", args: ["intake", expectedRoute, prod, dev, target], stdin, stdout, stderr });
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
  const prod = env.BLASTO_CORE_URL?.trim() ?? "";
  const dev = env.BLASTO_CORE_DEV_URL?.trim() ?? "";
  const token = env.BLASTO_INTAKE_TOKEN?.trim();
  const devToken = env.BLASTO_INTAKE_DEV_TOKEN?.trim() || token;
  if ((!prod && !dev) || !token) {
    return "Skipping intake. Configure BLASTO_CORE_URL or BLASTO_CORE_DEV_URL, and BLASTO_INTAKE_TOKEN.";
  }

  const { outcome, message, path, body, targets, roles } = await decide(
    env.GITHUB_EVENT_PATH, env.INTAKE_ROUTE ?? "", prod, dev, env.BLASTO_CORE_TARGET ?? "",
  );
  if (outcome === "skip") return message;
  if (outcome !== "send") throw new Error(message);

  let failure = "";
  for (const [index, base] of (targets ?? []).entries()) {
    const signal = AbortSignal.timeout(timeoutMs);
    const bearer = (roles ?? [])[index] === "dev" ? devToken : token;
    let response;
    try {
      response = await fetchImpl(base.replace(/\/+$/, "") + path, {
        method: "POST",
        headers: {
          "Authorization": "Bearer " + bearer,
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
      if (!failure) {
        failure = signal.aborted || error.name === "TimeoutError"
          ? "Intake request timed out."
          : "Intake request failed.";
      }
      continue;
    }
    if (!response.ok && !failure) failure = "Intake returned HTTP " + response.status + ".";
  }
  if (failure) throw new Error(failure);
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
