import assert from "node:assert/strict";
import { createHmac, randomUUID } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";
import { parseEnv } from "node:util";

// node scripts/smoke-compose-image.mjs <env> [--record <state> | --verify <state>]
// --record saves a synthetic book and writes its details to <state>; --verify
// checks that book after an upgrade. Without either, the script does both.
const config = parseEnv(readFileSync(process.argv[2], "utf8"));
const [mode, statePath] = process.argv.slice(3);
assert(
  mode === undefined || (["--record", "--verify"].includes(mode) && statePath),
  "Usage: smoke-compose-image.mjs <env> [--record <state> | --verify <state>]",
);
const author = `http://localhost:${config.PROSER_WEB_PORT}`;
const factory = `http://127.0.0.1:${config.PROSER_FACTORY_PORT}`;
assert.equal(config.PROSER_ORIGIN, author);
assert.equal(config.LOCAL_AUTH_USERNAME, "author");

async function request(base, path, options) {
  return fetch(base + path, { signal: AbortSignal.timeout(20000), ...options });
}

async function signIn() {
  const csrf = await request(author, "/api/auth/csrf");
  assert(csrf.ok, "Author did not provide a CSRF token");
  const cookies = new Map(
    csrf.headers
      .getSetCookie()
      .map((entry) => [entry.split("=", 1)[0], entry.split(";", 1)[0]]),
  );
  const { csrfToken } = await csrf.json();
  const response = await request(author, "/api/auth/callback/iam", {
    method: "POST",
    redirect: "manual",
    headers: {
      "content-type": "application/x-www-form-urlencoded",
      cookie: [...cookies.values()].join("; "),
    },
    body: new URLSearchParams({
      csrfToken,
      username: config.LOCAL_AUTH_USERNAME,
      password: config.LOCAL_AUTH_PASSWORD,
      callbackUrl: author + "/",
    }),
  });
  const cookie = response.headers
    .getSetCookie()
    .find((entry) => entry.startsWith("authjs.session-token="));
  assert(cookie, "Author sign-in did not issue a session");
  return cookie.split(";", 1)[0];
}

function factoryCredential() {
  const encode = (value) =>
    Buffer.from(JSON.stringify(value)).toString("base64url");
  const now = Math.floor(Date.now() / 1000);
  const header = encode({ alg: "HS256", typ: "JWT" });
  const payload = encode({
    iss: "proser-author",
    aud: "proser-factory",
    sub: "iam:author",
    githubId: "iam:author",
    username: "author",
    iat: now,
    exp: now + 60,
  });
  const signature = createHmac("sha256", config.FACTORY_AUTH_SECRET)
    .update(`${header}.${payload}`)
    .digest("base64url");
  return `Bearer ${header}.${payload}.${signature}`;
}

async function api(base, path, headers, payload, status = 200) {
  const response = await request(
    base,
    path,
    payload
      ? {
          method: "POST",
          headers: {
            ...headers,
            origin: author,
            "content-type": "application/json",
          },
          body: JSON.stringify(payload),
        }
      : { headers },
  );
  assert.equal(response.status, status, path);
  const envelope = await response.json();
  assert(envelope.success, path);
  return envelope.data;
}

for (const base of [author, factory]) {
  assert.equal((await api(base, "/api/readiness", {})).ready, true);
  assert.equal((await request(base, "/api/books")).status, 401);
}

async function record() {
  const title = `Compose image smoke ${randomUUID()}`;
  const text =
    "A synthetic manuscript paragraph persisted through the public image.";
  const cookie = await signIn();
  const book = await api(
    author,
    "/api/books",
    { cookie },
    { title, operationId: randomUUID() },
    201,
  );
  const path = `/api/books/${book.id}`;
  const head = await api(author, `${path}/document-manifest`, { cookie });
  const draft = await api(
    author,
    `${path}/document-quick-drafts`,
    { cookie },
    {
      schemaVersion: 1,
      operationId: randomUUID(),
      expectedRevisionId: head.revisionId,
      expectedScopes: { structure: head.scopes.structure.revisionId },
      summary: "Release smoke test",
      outline: "Save a synthetic scene.",
    },
    201,
  );
  const documentPath = `${path}/scenes/${draft.result.sceneId}/document`;
  const scene = await api(author, documentPath, { cookie });
  scene.document.blocks[0].runs[0].text = text;
  await api(
    author,
    `${path}/document-commits`,
    { cookie },
    {
      schemaVersion: 1,
      operationId: randomUUID(),
      expectedRevisionId: scene.bookRevisionId,
      scenes: [
        {
          sceneId: scene.sceneId,
          expectedRevisionId: scene.revisionId,
          document: scene.document,
        },
      ],
    },
  );
  return { path, documentPath, title, text };
}

async function verify({ path, documentPath, title, text }) {
  const reopened = await signIn();
  assert.equal((await api(author, path, { cookie: reopened })).title, title);
  assert.equal(
    (await api(author, documentPath, { cookie: reopened })).projection.text,
    text,
  );
  assert.equal(
    (await api(factory, documentPath, { authorization: factoryCredential() }))
      .projection.text,
    text,
  );
}

async function verifyPdf(path) {
  const cookie = await signIn();
  const capabilities = await api(
    author,
    `${path}/document-publication-capabilities`,
    { cookie },
  );
  assert.equal(
    capabilities.formats.find(({ format }) => format === "pdf")?.available,
    true,
    "Factory must expose PDF publication with the installed renderer and fonts",
  );
  const head = await api(author, `${path}/document-manifest`, { cookie });
  let job = await api(
    author,
    `${path}/document-publication-jobs`,
    { cookie },
    {
      operationId: randomUUID(),
      expectedRevisionId: head.revisionId,
      options: { format: "pdf", mode: "final", preset: "saved" },
    },
    202,
  );
  const jobPath = `${path}/document-publication-jobs/${job.id}`;
  const deadline = Date.now() + 90_000;
  while (["pending", "running"].includes(job.status) && Date.now() < deadline) {
    await delay(500);
    job = await api(author, jobPath, { cookie });
  }
  assert.equal(
    job.status,
    "completed",
    "The worker must render the smoke-test PDF",
  );
  assert(
    job.downloadPath?.startsWith(`${path}/document-publication-artifacts/`),
  );
  const download = await request(author, job.downloadPath, {
    headers: { cookie },
  });
  assert.equal(download.status, 200);
  assert.equal(download.headers.get("content-type"), "application/pdf");
  const bytes = Buffer.from(await download.arrayBuffer());
  assert.equal(bytes.subarray(0, 5).toString("ascii"), "%PDF-");
  console.log(
    "The worker rendered a PDF with the installed Chromium and licensed fonts.",
  );
}

if (mode === "--verify") {
  await verify(JSON.parse(readFileSync(statePath, "utf8")));
  console.log("The synthetic book saved before the upgrade reopened intact.");
} else {
  const saved = await record();
  await verify(saved);
  if (mode === "--record")
    writeFileSync(statePath, JSON.stringify(saved), { mode: 0o600 });
  else await verifyPdf(saved.path);
  console.log(
    "Author sign-in, synthetic manuscript save and reopen, and protected Factory access passed.",
  );
}
