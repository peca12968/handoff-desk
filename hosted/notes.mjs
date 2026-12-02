export function createHandoffNotes() {
  const mount = "/handoff/api/notes";
  const uuid = "[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}";
  const notePath = new RegExp("^(" + uuid + ")(?:/revisions/([1-9][0-9]*))?$", "i");
  const strongTag = /^"[a-f0-9]{32}"$/;
  const limit = 16_384;
  const latest = "SELECT revision, tag, body FROM handoff_revision WHERE note_id=? ORDER BY revision DESC LIMIT 1";
  const version = "SELECT revision, tag, body FROM handoff_revision WHERE note_id=? AND revision=?";
  const insert = "INSERT INTO handoff_revision (note_id,revision,tag,body) VALUES (?,1,?,?)";
  const append = `INSERT INTO handoff_revision (note_id,revision,tag,body)
    SELECT note_id,revision+1,?,? FROM handoff_revision
    WHERE note_id=? AND revision=(SELECT MAX(revision) FROM handoff_revision WHERE note_id=?)
      AND tag=? AND body<>?
    RETURNING revision,tag`;
  const newTag = () => '"' + crypto.randomUUID().replaceAll("-", "") + '"';

  function reply(status, body = null, headers = {}) {
    return new Response(body, { status, headers: { "Cache-Control": "private, no-store, no-transform",
      "Content-Type": "text/plain; charset=utf-8", "X-Content-Type-Options": "nosniff", ...headers } });
  }

  const noteReply = (status, row, body = null, extra = {}) => reply(status, body, {
    ETag: row.tag, "Handoff-ETag": row.tag, "Handoff-Revision": String(row.revision), ...extra,
  });

  async function readBody(request) {
    const type = request.headers.get("Content-Type") ?? "";
    if (!/^text\/plain(?:\s*;\s*charset\s*=\s*(?:utf-8|"utf-8"))?$/i.test(type) || request.headers.has("Content-Encoding")) {
      return reply(415, "Send unencoded UTF-8 text/plain.");
    }
    if (Number(request.headers.get("Content-Length")) > limit) return reply(413, "Maximum note size is 16 KiB.");
    const reader = request.body?.getReader();
    if (!reader) return reply(400, "Empty note.");
    const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
    let count = 0;
    let body = "";
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        count += value.byteLength;
        if (count > limit) {
          await reader.cancel();
          return reply(413, "Maximum note size is 16 KiB.");
        }
        body += decoder.decode(value, { stream: true });
      }
      body += decoder.decode();
    } catch {
      return reply(400, "Expected a complete UTF-8 note.");
    } finally {
      reader.releaseLock();
    }
    return count ? body : reply(400, "Empty note.");
  }

  return async function handleHandoffNotes(request, db) {
    const { origin, pathname } = new URL(request.url);
    const collection = pathname === mount;
    const match = pathname.startsWith(mount + "/") && notePath.exec(pathname.slice(mount.length + 1));
    if (!collection && !match) return reply(404, "Note or revision not found.");
    const id = match ? match[1].toLowerCase() : null;
    const revision = match?.[2] ? Number(match[2]) : null;
    if (revision !== null && !Number.isSafeInteger(revision)) return reply(404, "Revision not found.");
    if (!collection && request.method === "GET") {
      const row = await (revision === null ? db.prepare(latest).bind(id) : db.prepare(version).bind(id, revision)).first();
      if (!row) return reply(404, "Note or revision not found.");
      const condition = request.headers.get("If-None-Match");
      return condition === row.tag || condition === "*" ? noteReply(304, row) : noteReply(200, row, row.body);
    }
    const create = collection && request.method === "POST";
    const update = !collection && revision === null && request.method === "PUT";
    if (!create && !update) return reply(405, "Method not allowed", { Allow: collection ? "POST" : revision === null ? "GET, PUT" : "GET" });
    const sender = request.headers.get("Origin");
    if (sender && sender !== origin) return reply(403, "Cross-origin write rejected.");
    const expected = request.headers.get("If-Match");
    if (update && !expected) return reply(428, "Read the current revision and send its ETag.");
    if (update && !strongTag.test(expected)) return reply(400, "Expected a single strong ETag.");
    const body = await readBody(request);
    if (body instanceof Response) return body;
    const tag = newTag();
    if (create) {
      const createdId = crypto.randomUUID();
      await db.prepare(insert).bind(createdId, tag, body).run();
      return noteReply(201, { revision: 1, tag }, null, { Location: mount + "/" + createdId });
    }
    const saved = await db.prepare(append).bind(tag, body, id, id, expected, body).first();
    if (saved) return noteReply(204, saved);
    const current = await db.prepare(latest).bind(id).first();
    if (!current) return reply(404, "Note not found.");
    if (current.tag === expected && current.body === body) return noteReply(204, current);
    return reply(412, "The note has a newer revision.");
  };
}
