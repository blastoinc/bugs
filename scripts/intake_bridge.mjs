import { readFile } from "node:fs/promises";
import { pathToFileURL } from "node:url";

const blockedLabels = ["wontfix", "duplicate", "invalid", "spam"];
const timeoutMs = 15_000;

export function routeEvent(event) {
  const issue = event?.issue;
  if (event?.action !== "labeled" || issue?.state !== "open" || !Array.isArray(issue.labels)) {
    return null;
  }

  const added = event.label?.name?.toLowerCase();
  if (added !== "confirmed" && added !== "build-pr") return null;

  const labels = new Set(issue.labels.map(label => (label.name ?? label).toLowerCase()));
  if (blockedLabels.some(label => labels.has(label))) return null;

  if (added === "build-pr") return "build-pr";
  // An explicit bug label wins if both product forms' labels are present.
  if (labels.has("bug") || !labels.has("feature-request")) return "bug";
  return labels.has("build-pr") ? "build-pr" : "feature-request";
}

export function parseSections(body) {
  const sections = new Map();
  let heading;
  let lines = [];
  let fence;

  function finish() {
    if (!heading || sections.has(heading)) return;
    const value = lines.join("\n").trim();
    sections.set(heading, value === "_No response_" ? "" : value);
  }

  for (const line of body.split(/\r?\n/)) {
    const marker = line.match(/^ {0,3}(`{3,}|~{3,})(.*)$/);
    if (marker) {
      if (!fence) fence = marker[1];
      else if (marker[1].startsWith(fence) && !marker[2].trim()) fence = undefined;
    }
    const match = !fence && line.match(/^###\s+(.+)$/);
    if (match) {
      finish();
      heading = match[1].trim().toLowerCase();
      lines = [];
    } else if (heading) {
      lines.push(line);
    }
  }
  finish();
  return sections;
}

function imageSource(attributes) {
  // Read entire attributes so data-src and text inside alt cannot act as src.
  const attribute = /([^\s=/>]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+)))?/g;
  for (const [, name, double, single, bare] of attributes.matchAll(attribute)) {
    if (name.toLowerCase() === "src") return double ?? single ?? bare;
  }
}

export function extractAttachments(body) {
  // Match both syntaxes in document order. Allow a title and parentheses in Markdown URLs.
  const images = /!\[[^\]\n]*\]\(\s*(?:<([^>\n]+)>|((?:[^\s<>()]|\([^\s()]*\))+))(?:\s+(?:"[^"]*"|'[^']*'|\([^)]*\)))?\s*\)|<img\s([^<>]*)>/gi;
  const urls = new Set();
  for (const [, enclosed, plain, attributes] of body.matchAll(images)) {
    const src = enclosed ?? plain ?? imageSource(attributes);
    if (!src || !/^https:\/\//i.test(src)) continue;
    const url = URL.parse(src.replaceAll("&amp;", "&"));
    if (url?.protocol === "https:") urls.add(url.href);
  }
  return [...urls];
}

function buildRequest(issue, route) {
  const body = issue.body ?? "";
  const sections = parseSections(body);
  const common = {
    issue_number: issue.number,
    issue_url: issue.html_url,
    title: issue.title,
    body,
    target_repo: sections.get("product / repository") ?? sections.get("target repository / product") ?? "",
    attachments: extractAttachments(body),
  };

  if (route === "bug") {
    return {
      path: "/api/intake/bugs",
      payload: {
        ...common,
        severity: sections.get("severity") ?? "",
        environment: sections.get("environment / version") ?? "",
        reproduction_steps: sections.get("reproduction steps") ?? "",
        expected_behavior: sections.get("expected behavior") ?? "",
        actual_behavior: sections.get("actual behavior") ?? "",
      },
    };
  }
  return {
    path: "/api/intake/feature-requests",
    payload: {
      ...common,
      problem_statement: sections.get("problem statement") ?? "",
      desired_outcome: sections.get("desired outcome") ?? "",
      acceptance_criteria: sections.get("acceptance criteria") ?? "",
      auto_build_pr: route === "build-pr",
    },
  };
}

async function readEvent(path) {
  try {
    return JSON.parse(await readFile(path, "utf8"));
  } catch {
    throw new Error("Unable to read the GitHub event from GITHUB_EVENT_PATH.");
  }
}

export async function runBridge({ env = process.env, event, fetchImpl = fetch } = {}) {
  const base = env.BLASTO_CORE_URL?.trim();
  const token = env.BLASTO_INTAKE_TOKEN?.trim();
  if (!base || !token) {
    return "Skipping intake. Configure both BLASTO_CORE_URL and BLASTO_INTAKE_TOKEN.";
  }

  event ??= await readEvent(env.GITHUB_EVENT_PATH);
  const route = routeEvent(event);
  if (!route) return "Skipping intake. This issue label event is ineligible.";
  if (env.INTAKE_ROUTE && env.INTAKE_ROUTE !== route) {
    throw new Error("Intake skipped because the workflow and script selected different routes.");
  }

  const { path, payload } = buildRequest(event.issue, route);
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
      body: JSON.stringify(payload),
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
