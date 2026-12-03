import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const compose = readFileSync("compose.yml", "utf8");

/** The `environment:` block of one service, as `NAME: value` lines. */
function serviceEnvironment(service) {
  const start = compose.indexOf(`\n  ${service}:\n`);
  assert.notEqual(start, -1, `service ${service} not found`);
  const next = compose.slice(start + 1).search(/\n {2}[a-z-]+:\n/);
  const block = compose.slice(
    start,
    next === -1 ? undefined : start + 1 + next,
  );
  const environment = /\n {4}environment:\n((?: {6}.*\n)+)/.exec(block);
  assert(environment, `service ${service} has no environment block`);
  return new Map(
    environment[1]
      .split("\n")
      .map((line) => /^ {6}([A-Z0-9_]+): (.*)$/.exec(line))
      .filter(Boolean)
      .map((match) => [match[1], match[2]]),
  );
}

test("Author receives the trusted-proxy settings its sign-in limits read", () => {
  const author = serviceEnvironment("author");
  // Off unless the operator sets them: zero hops trusts no forwarding header.
  assert.equal(
    author.get("LOCAL_AUTH_TRUSTED_PROXY_HOPS"),
    "${LOCAL_AUTH_TRUSTED_PROXY_HOPS:-0}",
  );
  assert.equal(
    author.get("LOCAL_AUTH_TRUSTED_PROXY_PEERS"),
    "${LOCAL_AUTH_TRUSTED_PROXY_PEERS:-}",
  );
});

test("Author keeps the sign-in settings existing installations set", () => {
  const author = serviceEnvironment("author");
  for (const name of [
    "LOCAL_AUTH_ENABLED",
    "LOCAL_AUTH_USERNAME",
    "LOCAL_AUTH_PASSWORD",
    "LOCAL_AUTH_PASSWORD_HASH",
    "NEXTAUTH_SECRET",
    "FACTORY_AUTH_SECRET",
  ]) {
    assert(author.has(name), `${name} is no longer passed to Author`);
  }
});
