import { detectEvidenceType } from "./evidence.ts";

type UploadConfig = { url: string; publicKey: string; serviceKey: string };

const maxBytes = 10 * 1024 * 1024;
const uuidPattern = "[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}";
const uuid = new RegExp(`^${uuidPattern}$`, "i");
const names = {
  contribution: new RegExp(`^${uuidPattern}\\.(jpg|jpeg|png)$`, "i"),
  correction: new RegExp(`^${uuidPattern}_[0-9a-f]{8}\\.(jpg|jpeg|png)$`, "i"),
  organization_document: new RegExp(`^${uuidPattern}\\.(jpg|jpeg|png|pdf)$`, "i"),
  establishment: new RegExp(`^${uuidPattern}\\.(jpg|jpeg|png)$`, "i"),
};
const folders = { contribution: "", correction: "", organization_document: "org-docs/", establishment: "establishments/" };

function json(status: number, data: object) {
  return Response.json(data, {
    status,
    headers: { "Cache-Control": "private, no-store", "X-Content-Type-Options": "nosniff" },
  });
}

async function readUpload(body: ReadableStream<Uint8Array>) {
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let length = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      length += value.byteLength;
      if (length > maxBytes) {
        await reader.cancel();
        return null;
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const bytes = new Uint8Array(length);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return bytes;
}

async function sameBytes(body: ReadableStream<Uint8Array>, bytes: Uint8Array) {
  const reader = body.getReader();
  let offset = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return offset === bytes.length;
      for (const byte of value) {
        if (bytes[offset++] !== byte) {
          await reader.cancel();
          return false;
        }
      }
    }
  } finally {
    reader.releaseLock();
  }
}

export function createUploadEvidenceHandler(config: UploadConfig, fetcher: typeof fetch = fetch) {
  const base = config.url.replace(/\/$/, "");
  const service = { apikey: config.serviceKey, Authorization: `Bearer ${config.serviceKey}` };
  const upstream = (path: string, init: RequestInit) =>
    fetcher(base + path, { ...init, redirect: "error", signal: AbortSignal.timeout(20_000) });

  return async (request: Request) => {
    if (request.method !== "POST") return json(405, { error: "method_not_allowed" });
    const authorization = request.headers.get("authorization");
    if (!authorization?.match(/^Bearer [\w.-]+$/i)) return json(401, { error: "session_required" });
    const rawPurpose = request.headers.get("x-evidence-purpose") ?? "";
    if (!Object.hasOwn(names, rawPurpose)) return json(400, { error: "invalid_purpose" });
    const purpose = rawPurpose as keyof typeof names;
    const name = request.headers.get("x-evidence-name") ?? "";
    const extension = names[purpose].exec(name)?.[1]?.toLowerCase();
    if (!extension) return json(400, { error: "invalid_name" });
    const contentType = request.headers.get("Content-Type")?.split(";")[0].trim().toLowerCase();
    const encoding = request.headers.get("Content-Encoding");
    if (contentType !== "application/octet-stream" || (encoding && encoding.toLowerCase() !== "identity")) {
      return json(415, { error: "unsupported_encoding" });
    }
    const length = request.headers.get("Content-Length");
    if (length !== null && (!/^\d+$/.test(length) || Number(length) > maxBytes)) return json(413, { error: "too_large" });
    if (!request.body) return json(400, { error: "invalid_file" });

    try {
      const auth = await upstream("/auth/v1/user", { headers: { apikey: config.publicKey, Authorization: authorization } });
      if (!auth.ok) {
        const denied = auth.status === 401 || auth.status === 403;
        if (auth.body) await auth.body.cancel();
        return json(denied ? 401 : 503, { error: denied ? "session_required" : "unavailable" });
      }
      const user = await auth.json() as { id?: string; is_anonymous?: boolean };
      if (typeof user.id !== "string" || !uuid.test(user.id) || user.is_anonymous) return json(401, { error: "session_required" });

      const bytes = await readUpload(request.body);
      if (!bytes) return json(413, { error: "too_large" });
      const mime = detectEvidenceType(bytes);
      const namedMime = extension === "pdf" ? "application/pdf" : extension === "png" ? "image/png" : "image/jpeg";
      const legacyPng = purpose === "contribution" && extension === "jpg" && mime === "image/png";
      if (!mime || (mime !== namedMime && !legacyPng)) return json(415, { error: "invalid_file" });

      const path = `${user.id}/${folders[purpose]}${name}`;
      const object = `evidence/${path}`;
      const uploaded = await upstream(`/storage/v1/object/${object}`, {
        method: "POST",
        headers: { ...service, "Content-Type": mime, "x-upsert": "false" },
        body: bytes,
      });
      if (uploaded.ok) {
        if (uploaded.body) await uploaded.body.cancel();
        return json(201, { path, alreadyExists: false });
      }
      const failure = await uploaded.json().catch(() => null);
      const duplicate = uploaded.status === 409 || (uploaded.status === 400 && String(failure?.statusCode) === "409");
      if (!duplicate) return json(503, { error: "unavailable" });

      const existing = await upstream(`/storage/v1/object/authenticated/${object}`, { headers: service });
      if (!existing.ok || !existing.body) {
        if (existing.body) await existing.body.cancel();
        return json(503, { error: "unavailable" });
      }
      if (!await sameBytes(existing.body, bytes)) return json(409, { error: "file_conflict" });
      return json(200, { path, alreadyExists: true });
    } catch {
      return json(503, { error: "unavailable" });
    }
  };
}
