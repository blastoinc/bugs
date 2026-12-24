import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { extractAttachments, parseSections, routeEvent, runBridge } from "../scripts/intake_bridge.mjs";

const env = {
  BLASTO_CORE_URL: "https://intake.example.test/",
  BLASTO_INTAKE_TOKEN: "test-only",
};
const spec = JSON.parse(readFileSync(new URL("../spec/bugs.blastospec", import.meta.url), "utf8"));

function labeled(name, existing = [], body = "") {
  return {
    action: "labeled",
    label: { name },
    issue: {
      number: 42,
      html_url: "https://github.com/blastoinc/bugs/issues/42",
      title: "Saving a draft",
      state: "open",
      labels: [...existing, name].map(name => ({ name })),
      body,
    },
  };
}

async function assertIgnored(event) {
  let calls = 0;
  const message = await runBridge({ env, event, fetchImpl: () => { calls++; } });
  assert.equal(calls, 0);
  assert.match(message, /Skipping intake/);
}

test("form defaults, unrelated labels and old approvals never trigger a request", async () => {
  for (const label of ["triage", "bug", "feature-request", "help wanted", "unconfirmed"]) {
    await assertIgnored(labeled(label, ["triage"]));
    await assertIgnored(labeled(label, ["feature-request", "confirmed", "build-pr"]));
  }
  await assertIgnored(labeled("triage", ["bug"], "### Severity\nCritical\n### build-pr\nconfirmed"));
});

test("only a labeled event with an open issue and available labels is eligible", async () => {
  const event = labeled("confirmed", ["bug"]);
  for (const action of ["opened", "unlabeled", "edited", "reopened", undefined]) {
    await assertIgnored({ ...event, action });
  }
  await assertIgnored({ ...event, label: undefined });
  await assertIgnored({ ...event, issue: undefined });
  await assertIgnored({ ...event, issue: { ...event.issue, labels: undefined } });
  await assertIgnored({ ...event, issue: { ...event.issue, state: undefined } });
});

for (const [label, existing] of [
  ["confirmed", ["bug"]],
  ["confirmed", ["feature-request", "build-pr"]],
  ["build-pr", ["feature-request"]],
]) {
  test("closed or blocked issues veto " + [...existing, label].join(", "), async () => {
    const closed = labeled(label, existing);
    closed.issue.state = "closed";
    await assertIgnored(closed);
    for (const blocked of ["wontfix", "duplicate", "invalid", "spam", "SPAM"]) {
      await assertIgnored(labeled(label, [...existing, blocked]));
    }
  });
}

test("confirmation defaults to bug and an explicit bug wins conflicting type labels", () => {
  assert.equal(routeEvent(labeled("confirmed")), "bug");
  assert.equal(routeEvent(labeled("confirmed", ["triage", "build-pr"])), "bug");
  assert.equal(routeEvent(labeled("confirmed", ["feature-request", "bug"])), "bug");
  assert.equal(routeEvent(labeled("Confirmed", ["Feature-Request"])), "feature-request");
});

test("a workflow route cannot bypass the script's independent decision", async () => {
  const options = { env: { ...env, INTAKE_ROUTE: "build-pr" }, fetchImpl: assert.fail };
  await assert.rejects(runBridge({ ...options, event: labeled("confirmed", ["bug"]) }), /different routes/);
  assert.match(await runBridge({ ...options, event: labeled("triage") }), /Skipping/);
});

test("missing or blank configuration returns a notice before reading an event", async () => {
  for (const config of [
    {},
    { BLASTO_CORE_URL: env.BLASTO_CORE_URL },
    { BLASTO_INTAKE_TOKEN: "test" },
    { ...env, BLASTO_INTAKE_TOKEN: "  " },
  ]) {
    const message = await runBridge({ env: config, fetchImpl: assert.fail });
    assert.match(message, /Skipping intake.*BLASTO_CORE_URL.*BLASTO_INTAKE_TOKEN/);
  }
});

test("form sections handle CRLF, blank answers, Markdown and fenced headings", () => {
  const body = [
    "Introduction", "### Product / Repository", "", "blastoinc/core  ",
    "### Environment / version", "", "_No response_", "",
    "### Actual Behavior", "First line", "", "~~~log", "### Severity", "~~~",
    "### Screenshots, Logs, or Attachments", "https://example.test/log",
  ].join("\r\n");
  assert.deepEqual(Object.fromEntries(parseSections(body)), {
    "product / repository": "blastoinc/core",
    "environment / version": "",
    "actual behavior": "First line\n\n~~~log\n### Severity\n~~~",
    "screenshots, logs, or attachments": "https://example.test/log",
  });
  assert.equal(parseSections("no form headings").size, 0);
});

test("Markdown and HTML images are deduplicated in document order, with titles and query strings", () => {
  const body = `
    <IMG alt="screenshot" SRC = 'https://example.test/first.png' width="50">
    ![preview](https://example.test/shot(2).png "after saving")
    ![](https://example.test/first.png)
    <img src="https://example.test/third?a=1&amp;b=2">
    ![same](<https://example.test/third?a=1&b=2>)
    <img
      src=https://example.test/fourth>
  `;
  assert.deepEqual(extractAttachments(body), [
    "https://example.test/first.png",
    "https://example.test/shot(2).png",
    "https://example.test/third?a=1&b=2",
    "https://example.test/fourth",
  ]);
});

test("only valid HTTPS image sources are collected", () => {
  const body = `
    [link](https://example.test/page) https://example.test/not-embedded.png
    <img data-src="https://example.test/lazy" alt="a src='https://example.test/alt'">
    <img src="javascript:alert(1)"> <img src='data:image/png;base64,xyz'>
    ![bad](javascript:alert(1)) ![data](data:image/svg+xml,xyz)
    ![insecure](http://example.test/pic) <img src="http://example.test/pic">
    ![relative](/pic) ![no host](https://) <img src="https://bad host/pic">
  `;
  assert.deepEqual(extractAttachments(body), []);
});

async function submitted(event, route, path) {
  const calls = [];
  const message = await runBridge({
    env: { ...env, INTAKE_ROUTE: route },
    event,
    fetchImpl: async (url, options) => {
      calls.push({ url, options });
      return new Response(null, { status: 202 });
    },
  });
  assert.match(message, /forwarded/);
  assert.equal(calls.length, 1);
  const [{ url, options }] = calls;
  assert.equal(url, "https://intake.example.test" + path);
  assert.equal(options.method, "POST");
  assert.equal(options.redirect, "error");
  assert.ok(options.signal instanceof AbortSignal);
  assert.deepEqual(options.headers, {
    Authorization: "Bearer test-only",
    "Content-Type": "application/json",
    "X-Blasto-Source": "github-blastoinc-bugs",
  });
  const payload = JSON.parse(options.body);
  const endpoint = spec.consumes.flatMap(service => service.required_endpoints)
    .find(entry => entry.path === path && entry.method === options.method);
  assert.ok(endpoint, "The BlastoSpec must list the intake endpoint");
  assert.deepEqual(Object.keys(payload).sort(), [...endpoint.required_request_fields].sort());
  return payload;
}

test("confirmed bug sends the structured report and images in a single POST", async () => {
  const body = `### Product / Repository

blastoinc/admin

### Severity

High

### Environment / Version

Firefox on Linux

### Reproduction Steps

1. Open the editor
2. Save

### Expected Behavior

Draft saved

### Actual Behavior

Error ![error](https://example.test/error.png)

### Screenshots, Logs, or Attachments

<img src="https://example.test/details.png">`;
  const event = labeled("confirmed", ["triage", "bug"], body);
  assert.deepEqual(await submitted(event, "bug", "/api/intake/bugs"), {
    issue_number: 42,
    issue_url: event.issue.html_url,
    title: event.issue.title,
    body,
    target_repo: "blastoinc/admin",
    severity: "High",
    environment: "Firefox on Linux",
    reproduction_steps: "1. Open the editor\n2. Save",
    expected_behavior: "Draft saved",
    actual_behavior: "Error ![error](https://example.test/error.png)",
    attachments: ["https://example.test/error.png", "https://example.test/details.png"],
  });
});

test("confirmed feature request sends structured criteria without automatic build", async () => {
  const body = `### Target Repository / Product
blastoinc/website

### Problem Statement
I lose my draft on refresh.

### Desired Outcome
Restore my edits.

### Acceptance Criteria
- [ ] Reload keeps text
- [ ] Discard clears text

### Mockups, Screenshots, or References
![mockup](https://example.test/draft.png)`;
  const event = labeled("confirmed", ["triage", "feature-request"], body);
  assert.deepEqual(await submitted(event, "feature-request", "/api/intake/feature-requests"), {
    issue_number: 42,
    issue_url: event.issue.html_url,
    title: event.issue.title,
    body,
    target_repo: "blastoinc/website",
    problem_statement: "I lose my draft on refresh.",
    desired_outcome: "Restore my edits.",
    acceptance_criteria: "- [ ] Reload keeps text\n- [ ] Discard clears text",
    attachments: ["https://example.test/draft.png"],
    auto_build_pr: false,
  });
});

test("build-pr alone or already present on a confirmed feature sets auto_build_pr", async () => {
  for (const event of [
    labeled("build-pr", [], null),
    labeled("build-pr", ["bug"]),
    labeled("build-pr", ["feature-request", "confirmed"]),
    labeled("confirmed", ["feature-request", "build-pr"]),
  ]) {
    const payload = await submitted(event, "build-pr", "/api/intake/feature-requests");
    assert.equal(payload.auto_build_pr, true);
    assert.equal(payload.body, "");
    assert.deepEqual(payload.attachments, []);
  }
});

test("HTTP errors, timeouts and network failures do not leak response or request details", async () => {
  const send = fetchImpl => runBridge({ env, event: labeled("confirmed"), fetchImpl });
  for (const status of [302, 401, 503]) {
    await assert.rejects(send(() => new Response("private", { status })), {
      message: "Intake returned HTTP " + status + ".",
    });
  }
  await assert.rejects(send(() => { throw new DOMException("private", "TimeoutError"); }),
    { message: "Intake request timed out." });
  await assert.rejects(send(() => { throw new Error("private"); }),
    { message: "Intake request failed." });
});
