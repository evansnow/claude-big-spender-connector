// Local testing only. Forwards http://127.0.0.1:8790/<path> to https://sandbox.plaid.com/<path>.
// Exists because the local Workers runtime does not use this machine's HTTPS proxy. Never deployed.
// Run with: NODE_USE_ENV_PROXY=1 node test/sandbox-forwarder.mjs
import { createServer } from "node:http";
createServer(async (req, res) => {
  let body = "";
  for await (const c of req) body += c;
  const headers = {};
  for (const h of ["content-type", "plaid-client-id", "plaid-secret", "plaid-version"]) if (req.headers[h]) headers[h] = req.headers[h];
  try {
    const r = await fetch("https://sandbox.plaid.com" + req.url, { method: "POST", headers, body });
    res.writeHead(r.status, { "content-type": r.headers.get("content-type") ?? "application/json" });
    res.end(await r.text());
  } catch (e) {
    res.writeHead(502);
    res.end(JSON.stringify({ error_code: "FORWARDER_ERROR", error_message: String(e) }));
  }
}).listen(8790, "127.0.0.1", () => console.log("sandbox forwarder on 8790"));
