// Makes LOGIN_PASSWORD_HASH. Usage: node scripts/hash-password.mjs   (then type the password)
// Or pipe it:  printf '%s' "$PW" | node scripts/hash-password.mjs
import { webcrypto as crypto } from "node:crypto";
import { createInterface } from "node:readline";

async function readPassword() {
  if (!process.stdin.isTTY) {
    let s = "";
    for await (const chunk of process.stdin) s += chunk;
    return s.replace(/\r?\n$/, "");
  }
  process.stdout.write("Password (not shown): ");
  const rl = createInterface({ input: process.stdin, terminal: true });
  rl._writeToOutput = () => {};
  const pw = await new Promise((r) => rl.question("", r));
  rl.close();
  process.stdout.write("\n");
  return pw;
}

const pw = await readPassword();
if (pw.length < 12) {
  console.error("Use at least 12 characters.");
  process.exit(1);
}
const iterations = 100000; // Cloudflare Workers' PBKDF2 maximum
const salt = crypto.getRandomValues(new Uint8Array(16));
const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(pw), "PBKDF2", false, ["deriveBits"]);
const bits = new Uint8Array(await crypto.subtle.deriveBits({ name: "PBKDF2", hash: "SHA-256", salt, iterations }, key, 256));
const b64 = (u) => Buffer.from(u).toString("base64");
console.log(`pbkdf2-sha256$${iterations}$${b64(salt)}$${b64(bits)}`);
