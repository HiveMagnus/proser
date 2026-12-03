import { randomBytes, scryptSync } from "node:crypto";
import { readFileSync } from "node:fs";

// node scripts/hash-local-password.mjs < password-file
// Reads the password from standard input (one line; the trailing newline is
// dropped) and prints the value for LOCAL_AUTH_PASSWORD_HASH. The password is
// never taken from the command line, where other users could read it. From
// the image, without Node on the host:
//   docker run --rm -i <image> node scripts/hash-local-password.mjs < password-file
const N = 32768;
const r = 8;
const p = 1;

const password = readFileSync(0, "utf8").replace(/\r?\n$/, "");
if (!password) {
  console.error("Supply the password on standard input.");
  process.exit(1);
}
const salt = randomBytes(16);
const hash = scryptSync(password, salt, 32, {
  N,
  r,
  p,
  maxmem: 256 * N * r,
});
// Colon-separated and base64url: safe to paste into an env file as is.
process.stdout.write(
  `scrypt:${N}:${r}:${p}:${salt.toString("base64url")}:${hash.toString("base64url")}\n`,
);
