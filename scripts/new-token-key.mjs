// Prints a new random TOKEN_KEY (32 bytes, base64). Pipe it straight into `wrangler secret put TOKEN_KEY`.
import { randomBytes } from "node:crypto";
process.stdout.write(randomBytes(32).toString("base64"));
