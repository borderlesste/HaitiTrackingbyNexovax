import assert from "node:assert/strict";
import test from "node:test";
import { createUploadEvidenceHandler } from "../functions/upload-evidence/handler.ts";

const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGMQVDIGAACuAGcVHqFfAAAAAElFTkSuQmCC", "base64");
const user = "10000000-0000-4000-8000-000000000001";
const name = "20000000-0000-4000-8000-000000000002";
const testUrl = "https://project.example.invalid";

function fixture({ anonymous = false, existing, uploadStatus = 200, authStatus = 200 } = {}) {
  const calls = [];
  const run = createUploadEvidenceHandler({ url: testUrl, publicKey: "local-public", serviceKey: "local-service" }, async (url, init) => {
    const path = new URL(url).pathname;
    calls.push({ path, ...init });
    if (path === "/auth/v1/user") return Response.json({ id: user, is_anonymous: anonymous }, { status: authStatus });
    if (init.method === "POST") {
      if (existing) return Response.json({ statusCode: "409", error: "Duplicate" }, { status: 400 });
      return Response.json({ message: "private storage detail" }, { status: uploadStatus });
    }
    assert.equal(path, `/storage/v1/object/authenticated/evidence/${user}/${name}.png`);
    return new Response(existing);
  });
  return { run, calls };
}

function request({ method = "POST", body = png, headers = {} } = {}) {
  const merged = new Headers({
    Authorization: "Bearer local-test-token",
    "Content-Type": "application/octet-stream",
    "x-evidence-purpose": "contribution",
    "x-evidence-name": `${name}.png`,
    ...headers,
  });
  for (const [header, value] of Object.entries(headers)) if (value === null) merged.delete(header);
  return new Request(testUrl + "/upload-evidence", { method, headers: merged, body, duplex: "half" });
}

test("writes with detected MIME and a path derived from the authenticated account", async () => {
  const { run, calls } = fixture();
  const result = await run(request());
  assert.equal(result.status, 201);
  assert.equal(result.headers.get("cache-control"), "private, no-store");
  assert.deepEqual(await result.json(), { path: `${user}/${name}.png`, alreadyExists: false });
  assert.deepEqual(calls.map((entry) => entry.path), [
    "/auth/v1/user",
    `/storage/v1/object/evidence/${user}/${name}.png`,
  ]);
  assert.equal(calls[0].headers.Authorization, "Bearer local-test-token");
  assert.equal(calls[1].headers["Content-Type"], "image/png");
  assert.equal(calls[1].headers["x-upsert"], "false");
  assert.deepEqual(Buffer.from(calls[1].body), png);
});

test("keeps correction, company and historic draft paths compatible", async () => {
  for (const [purpose, filename, expected] of [
    ["correction", `${name}_921ac5e4.png`, `${user}/${name}_921ac5e4.png`],
    ["organization_document", `${name}.png`, `${user}/org-docs/${name}.png`],
    ["establishment", `${name}.png`, `${user}/establishments/${name}.png`],
    ["contribution", `${name}.jpg`, `${user}/${name}.jpg`],
  ]) {
    const { run } = fixture();
    const response = await run(request({ headers: { "x-evidence-purpose": purpose, "x-evidence-name": filename } }));
    assert.equal(response.status, 201);
    assert.equal((await response.json()).path, expected);
  }
});

test("rejects unauthorized accounts and incorrect transport metadata without writing", async () => {
  for (const [options, input, status, upstream] of [
    [{}, { headers: { Authorization: null } }, 401, 0],
    [{ anonymous: true }, {}, 401, 1],
    [{ authStatus: 401 }, {}, 401, 1],
    [{ authStatus: 502 }, {}, 503, 1],
    [{}, { method: "PUT" }, 405, 0],
    [{}, { headers: { "x-evidence-purpose": "unknown-purpose" } }, 400, 0],
    [{}, { headers: { "x-evidence-name": "a-photo.png" } }, 400, 0],
    [{}, { headers: { "Content-Type": "image/png" } }, 415, 0],
    [{}, { headers: { "Content-Encoding": "gzip" } }, 415, 0],
    [{}, { headers: { "Content-Length": "10485761" } }, 413, 0],
  ]) {
    const { run, calls } = fixture(options);
    assert.equal((await run(request(input))).status, status);
    assert.equal(calls.length, upstream);
  }
});

test("enforces streamed size and confirms format before sending bytes to Storage", async () => {
  const { run, calls } = fixture();
  let cancelled = false;
  const body = new ReadableStream({
    start(controller) { controller.enqueue(new Uint8Array(10 * 1024 * 1024 + 1)); },
    cancel() { cancelled = true; },
  });
  assert.equal((await run(request({ body }))).status, 413);
  assert.equal(cancelled, true);
  assert.equal((await run(request({ body: png.subarray(0, 16) }))).status, 415);
  assert.equal((await run(request({ headers: { "x-evidence-purpose": "establishment", "x-evidence-name": `${name}.jpg` } }))).status, 415);
  assert.ok(calls.every((entry) => entry.path === "/auth/v1/user"));
});

test("only an exact retry can reuse an existing storage object", async () => {
  const matching = fixture({ existing: png });
  const accepted = await matching.run(request());
  assert.equal(accepted.status, 200);
  assert.deepEqual(await accepted.json(), { path: `${user}/${name}.png`, alreadyExists: true });

  const incomplete = fixture({ existing: png.subarray(0, png.length - 1) });
  const conflict = await incomplete.run(request());
  assert.equal(conflict.status, 409);
  assert.deepEqual(await conflict.json(), { error: "file_conflict" });

  const failed = fixture({ uploadStatus: 502 });
  const unavailable = await failed.run(request());
  assert.equal(unavailable.status, 503);
  assert.deepEqual(await unavailable.json(), { error: "unavailable" });
});
