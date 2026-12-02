import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { createHandoffNotes } from "./notes.mjs";

const mount = "/handoff/api/notes";
const origin = "https://example.test";

function store() {
  const db = new DatabaseSync(":memory:");
  db.exec(readFileSync(new URL("./notes.sql", import.meta.url), "utf8"));
  const binding = {
    prepare(sql) {
      const statement = db.prepare(sql);
      return { bind(...args) {
        return { async first() { return statement.get(...args); }, async run() { return statement.run(...args); } };
      } };
    },
  };
  const handle = createHandoffNotes();
  const call = (method, path, body, headers = {}) => handle(new Request(origin + path, {
    method, body, headers: { ...(body === undefined ? {} : { "Content-Type": "text/plain; charset=UTF-8" }), ...headers },
  }), binding);
  return { db, call };
}

test("one conditional writer wins and all committed versions remain unchanged", async t => {
  const { db, call } = store();
  t.after(() => db.close());
  const created = await call("POST", mount, "早班原文\n");
  assert.equal(created.status, 201);
  assert.equal(created.headers.get("Handoff-Revision"), "1");
  const path = created.headers.get("Location");
  assert.match(path, /^\/handoff\/api\/notes\/[\da-f-]+$/);
  const tag = created.headers.get("ETag");
  const retry = await call("PUT", path, "早班原文\n", { "If-Match": tag });
  assert.equal(retry.status, 204);
  assert.equal(retry.headers.get("ETag"), tag);
  assert.equal(retry.headers.get("Handoff-Revision"), "1");
  const edits = ["早班已交接\n", "晚班已覆核\n"];
  const competing = await Promise.all(edits.map(body => call("PUT", path, body, { "If-Match": tag })));
  assert.deepEqual(competing.map(result => result.status).sort(), [204, 412]);
  const expected = edits[competing.findIndex(result => result.status === 204)];
  const head = await call("GET", path);
  assert.equal(await head.text(), expected);
  assert.equal(head.headers.get("Handoff-ETag"), head.headers.get("ETag"));
  assert.equal(head.headers.get("Handoff-Revision"), "2");
  assert.equal(await (await call("GET", path + "/revisions/1")).text(), "早班原文\n");
  assert.equal(await (await call("GET", path + "/revisions/2")).text(), expected);
  assert.equal((await call("GET", path + "/revisions/3")).status, 404);
  assert.equal((await call("GET", path, undefined, { "If-None-Match": head.headers.get("ETag") })).status, 304);
});

test("rejects malformed and cross-origin writes and enforces the byte limit", async t => {
  const { db, call } = store();
  t.after(() => db.close());
  assert.equal((await call("POST", mount, "測試", { Origin: "https://elsewhere.test" })).status, 403);
  assert.equal((await call("POST", mount, "", {})).status, 400);
  assert.equal((await call("POST", mount, Uint8Array.of(0xff), {})).status, 400);
  assert.equal((await call("POST", mount, "資料", { "Content-Type": "application/json" })).status, 415);
  const max = "界".repeat(5_461) + "a";
  assert.equal((await call("POST", mount, max + "b")).status, 413);
  const created = await call("POST", mount, max);
  assert.equal(created.status, 201);
  const path = created.headers.get("Location");
  assert.equal(await (await call("GET", path)).text(), max);
  const weak = "W/" + created.headers.get("ETag");
  assert.equal((await call("PUT", path, "變更", { "If-Match": weak })).status, 400);
  assert.equal((await call("PUT", path, "變更")).status, 428);
  assert.equal((await call("PUT", path, "變更", { "If-Match": "*" })).status, 400);
  assert.equal((await call("PUT", path, "變更", { Origin: "https://elsewhere.test", "If-Match": created.headers.get("ETag") })).status, 403);
  assert.equal((await call("GET", path)).headers.get("Handoff-Revision"), "1");
  assert.equal(db.prepare("SELECT COUNT(*) AS total FROM handoff_revision").get().total, 1);
});
