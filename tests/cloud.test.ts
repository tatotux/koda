import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { request } from "../pilot/cloud.ts";

async function serve(t: any, status: number, headers: any, body: string) {
  const server = createServer((_req, res) => {
    res.writeHead(status, headers);
    res.end(body);
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  t.after(() => server.close());
  return "http://127.0.0.1:" + (server.address() as any).port + "/repos/o/r";
}

test("a refusal names the reason and the permission GitHub asks for", async (t) => {
  const url = await serve(
    t,
    403,
    { "x-accepted-github-permissions": "issues=write", "Content-Type": "application/json" },
    JSON.stringify({ message: "Resource not accessible by personal access token" })
  );
  await assert.rejects(
    request(url, "Bearer x", {}),
    /POST \/repos\/o\/r HTTP 403 \(Resource not accessible by personal access token; the token needs issues=write\)/
  );
});

test("a refusal without a readable body keeps the plain status", async (t) => {
  const url = await serve(t, 502, {}, "<html>Bad gateway</html>");
  await assert.rejects(request(url, "Bearer x"), (e: any) => {
    assert.equal(e.message, "GET /repos/o/r HTTP 502");
    return true;
  });
});

test("only the message field of an error body is copied", async (t) => {
  const url = await serve(
    t,
    400,
    { "Content-Type": "application/json" },
    JSON.stringify({ message: "x".repeat(500), echo: "secret-value" })
  );
  await assert.rejects(request(url, "Bearer x"), (e: any) => {
    assert.ok(e.message.length < 300);
    assert.ok(!e.message.includes("secret-value"));
    return true;
  });
});
