// Host tests only. Routing, parsing and payload cases live in blasto/main.blasto.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import { runBridge } from "../scripts/intake_bridge.mjs";

const folder = mkdtempSync(join(tmpdir(), "intake-test-"));
after(() => rmSync(folder, { recursive: true }));

const spec = JSON.parse(readFileSync(new URL("../spec/bugs.blastospec", import.meta.url), "utf8"));
const config = { BLASTO_CORE_URL: "https://intake.example.test/", BLASTO_INTAKE_TOKEN: "test-only" };
const body = "### Severity\r\n\r\nHigh\r\n\r\n### Actual Behavior\r\n\r\nCafé 😀 ![shot](https://example.test/a.png)";

let files = 0;
function env(content, extra = {}) {
  const path = join(folder, `event-${files++}.json`);
  writeFileSync(path, typeof content === "string" ? content : JSON.stringify(content, null, 2));
  return { ...config, GITHUB_EVENT_PATH: path, ...extra };
}

function labeled(name, existing = []) {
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

for (const [label, existing, route, path, expected] of [
  ["confirmed", ["bug"], "bug", "/api/intake/bugs", { severity: "High" }],
  ["confirmed", ["feature-request"], "feature-request", "/api/intake/feature-requests", { auto_build_pr: false }],
  ["build-pr", [], "build-pr", "/api/intake/feature-requests", { auto_build_pr: true }],
]) {
  test(route + " runs the compiled program and sends one POST that matches the BlastoSpec", async () => {
    const calls = [];
    const message = await runBridge({
      env: env(labeled(label, existing), { INTAKE_ROUTE: route }),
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
    assert.deepEqual(Object.keys(payload).sort(), [...endpoint.required_request_fields].sort());
    assert.equal(payload.issue_number, 42);
    assert.equal(payload.body, body);
    assert.deepEqual(payload.attachments, [{ url: "https://example.test/a.png", kind: "image" }]);
    for (const [field, value] of Object.entries(expected)) assert.equal(payload[field], value);
  });
}

test("an ineligible event is skipped and a route mismatch fails without a request", async () => {
  assert.match(await runBridge({ env: env(labeled("triage")), fetchImpl: assert.fail }), /Skipping intake/);
  await assert.rejects(
    runBridge({ env: env(labeled("confirmed"), { INTAKE_ROUTE: "build-pr" }), fetchImpl: assert.fail }),
    /different routes/,
  );
});

test("missing or blank configuration returns a notice before reading an event", async () => {
  for (const missing of [
    {},
    { BLASTO_CORE_URL: config.BLASTO_CORE_URL },
    { BLASTO_INTAKE_TOKEN: "test-only" },
    { ...config, BLASTO_INTAKE_TOKEN: "  " },
  ]) {
    const message = await runBridge({ env: missing, fetchImpl: assert.fail });
    assert.match(message, /Skipping intake.*BLASTO_CORE_URL.*BLASTO_CORE_DEV_URL.*BLASTO_INTAKE_TOKEN/);
  }
});

test("unreadable events fail without repeating their path or content", async () => {
  const send = env => runBridge({ env, fetchImpl: assert.fail });
  await assert.rejects(send({ ...config, GITHUB_EVENT_PATH: join(folder, "private") }),
    { message: "Unable to process the GitHub event." });
  await assert.rejects(send(config), { message: "Unable to process the GitHub event." });
  await assert.rejects(send(env('{"private":')),
    { message: "Unable to read the GitHub event from GITHUB_EVENT_PATH." });
  // The program stops on more than 1 MiB of input.
  await assert.rejects(send(env(JSON.stringify("private".repeat(200_000)))),
    { message: "Unable to process the GitHub event." });
});

test("HTTP errors, timeouts and network failures do not leak response or request details", async () => {
  const send = fetchImpl => runBridge({ env: env(labeled("confirmed")), fetchImpl });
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

test("a lone development URL still forwards, and both URLs receive the same payload", async () => {
  const calls = [];
  const fetchImpl = async (url, options) => {
    calls.push({ url, options });
    return new Response(null, { status: 202 });
  };
  assert.match(await runBridge({
    env: env(labeled("confirmed", ["bug"]), {
      BLASTO_CORE_URL: "",
      BLASTO_CORE_DEV_URL: "https://dev.example.test/",
      INTAKE_ROUTE: "bug",
    }),
    fetchImpl,
  }), /forwarded/);
  assert.deepEqual(calls.map(call => call.url), ["https://dev.example.test/api/intake/bugs"]);

  calls.length = 0;
  assert.match(await runBridge({
    env: env(labeled("confirmed", ["feature-request"]), {
      BLASTO_CORE_DEV_URL: "https://dev.example.test",
      BLASTO_CORE_TARGET: "both",
      INTAKE_ROUTE: "feature-request",
    }),
    fetchImpl,
  }), /forwarded/);
  assert.deepEqual(calls.map(call => call.url), [
    "https://intake.example.test/api/intake/feature-requests",
    "https://dev.example.test/api/intake/feature-requests",
  ]);
  assert.deepEqual(JSON.parse(calls[0].options.body).attachments, [
    { url: "https://example.test/a.png", kind: "image" },
  ]);
});

test("both targets are attempted before a production delivery failure is reported", async () => {
  const both = env(labeled("confirmed", ["bug"]), {
    BLASTO_CORE_DEV_URL: "https://dev.example.test",
    BLASTO_CORE_TARGET: "both",
    INTAKE_ROUTE: "bug",
  });
  const expected = [
    "https://intake.example.test/api/intake/bugs",
    "https://dev.example.test/api/intake/bugs",
  ];

  const statusCalls = [];
  await assert.rejects(runBridge({
    env: both,
    fetchImpl: async url => {
      statusCalls.push(url);
      return new Response("private", { status: url.startsWith("https://intake.example.test") ? 503 : 202 });
    },
  }), { message: "Intake returned HTTP 503." });
  assert.deepEqual(statusCalls, expected);

  const timeoutCalls = [];
  await assert.rejects(runBridge({
    env: both,
    fetchImpl: async url => {
      timeoutCalls.push(url);
      if (url.startsWith("https://intake.example.test")) throw new DOMException("private", "TimeoutError");
      return new Response(null, { status: 202 });
    },
  }), { message: "Intake request timed out." });
  assert.deepEqual(timeoutCalls, expected);

  const networkCalls = [];
  await assert.rejects(runBridge({
    env: both,
    fetchImpl: async url => {
      networkCalls.push(url);
      if (url.startsWith("https://intake.example.test")) throw new Error("private");
      return new Response(null, { status: 202 });
    },
  }), { message: "Intake request failed." });
  assert.deepEqual(networkCalls, expected);
});

test("a development target keeps the development token when both bases match", async () => {
  const calls = [];
  assert.match(await runBridge({
    env: env(labeled("confirmed", ["bug"]), {
      BLASTO_CORE_URL: "https://intake.example.test/",
      BLASTO_CORE_DEV_URL: "https://intake.example.test",
      BLASTO_CORE_TARGET: "dev",
      BLASTO_INTAKE_DEV_TOKEN: "dev-only",
      INTAKE_ROUTE: "bug",
    }),
    fetchImpl: async (url, options) => {
      calls.push({ url, options });
      return new Response(null, { status: 202 });
    },
  }), /forwarded/);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, "https://intake.example.test/api/intake/bugs");
  assert.equal(calls[0].options.headers.Authorization, "Bearer dev-only");
});

test("the command prints workflow messages and sets the exit code", () => {
  const script = fileURLToPath(new URL("../scripts/intake_bridge.mjs", import.meta.url));
  const run = env => spawnSync(process.execPath, [script], { env, encoding: "utf8" });
  const skipped = run(env(labeled("triage")));
  assert.equal(skipped.status, 0);
  assert.match(skipped.stdout, /^::notice::Skipping intake\./);
  const failed = run(env(labeled("confirmed"), { INTAKE_ROUTE: "build-pr" }));
  assert.equal(failed.status, 1);
  assert.match(failed.stderr, /^::error::.*different routes/m);
  assert.doesNotMatch(failed.stderr + failed.stdout, /test-only|Saving a draft/);
});
