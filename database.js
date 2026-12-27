// Khud ka database: RAM primary, S3-compatible storage (Backblaze B2 / Tigris) "hard disk".
// Rules (cheatsheet): sirf text/JSON, 100 MB cap, ek hi write server, badlav ho tabhi 30s par backup.
import zlib from "node:zlib";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { S3Client, GetObjectCommand, PutObjectCommand } from "@aws-sdk/client-s3";

const KEY = "db/snapshot.json.gz", SAVE_MS = 30000;
const bad = k => !k || k === "__proto__" || k === "constructor" || k === "prototype";
const fail = (status, code, message) => Object.assign(new Error(message), { status, code });

// snapshot kahan rahega: Backblaze B2 (DB_*), nahi to TIGRIS_*, nahi to temporary file
function local(file, kind) {
  return { kind,
    load: () => fs.readFile(file).catch(e => { if (e.code === "ENOENT") return null; throw e; }),
    save: async body => { await fs.writeFile(file + ".tmp", body); await fs.rename(file + ".tmp", file); },
  };
}
function disk(E) {
  if (E.DB_FILE) return local(E.DB_FILE, "temporary");
  const b2 = ["DB_ENDPOINT", "DB_BUCKET", "DB_KEY_ID", "DB_SECRET"];
  const useB2 = b2.some(k => E[k]);
  // aadhi bhari keys = galti: chupchap temporary par mat jao
  if (useB2 && !b2.every(k => E[k])) throw new Error("Backblaze setting incomplete, missing: " + b2.filter(k => !E[k]).join(", "));
  const Bucket = useB2 ? E.DB_BUCKET : E.TIGRIS_BUCKET;
  const accessKeyId = useB2 ? E.DB_KEY_ID : E.TIGRIS_ACCESS_KEY_ID;
  const secretAccessKey = useB2 ? E.DB_SECRET : E.TIGRIS_SECRET_ACCESS_KEY;
  if (!Bucket || !accessKeyId || !secretAccessKey) {
    console.warn("WARNING: no storage keys. Data is NOT permanent and will be lost on redeploy/restart.");
    return local(path.join(os.tmpdir(), "gyaan-db.json.gz"), "temporary");
  }
  const endpoint = useB2 ? E.DB_ENDPOINT.replace(/^(?!https?:)/, "https://") : "https://t3.storage.dev";
  const s3 = new S3Client({
    region: E.DB_REGION || /s3\.([\w-]+)\.backblazeb2/.exec(endpoint)?.[1] || "auto", endpoint,
    credentials: { accessKeyId, secretAccessKey },
    requestChecksumCalculation: "WHEN_REQUIRED", responseChecksumValidation: "WHEN_REQUIRED",
  });
  return {
    kind: useB2 ? "backblaze" : "tigris",
    async load() {
      try {
        const o = await s3.send(new GetObjectCommand({ Bucket, Key: KEY }));
        return Buffer.from(await o.Body.transformToByteArray());
      } catch (e) {
        // Sirf "file abhi bani hi nahi" par khali shuru karo, warna khali DB purana data mita dega
        if (e.name === "NoSuchKey") return null;
        throw e;
      }
    },
    save: body => s3.send(new PutObjectCommand({ Bucket, Key: KEY, Body: body })),
  };
}

export async function openDb(E = process.env) {
  const max = Number(E.DB_MAX_MB || 100) * 1048576;
  const store = disk(E);
  const cols = new Map();               // "chats/a_b/messages" -> Map(id -> doc)
  const listeners = new Set();
  let bytes = 0, version = 0, dirty = false;
  const size = d => (d == null ? 0 : Buffer.byteLength(JSON.stringify(d)));

  const split = path => {
    const i = path.lastIndexOf("/");
    return [path.slice(0, i), path.slice(i + 1)];
  };
  const read = path => { const [c, id] = split(path); return cols.get(c)?.get(id) ?? null; };

  function put(path, doc) {             // doc == null -> delete
    const [c, id] = split(path);
    if (!c || path.split("/").some(bad)) throw fail(400, "invalid-argument", "Bad path");
    const old = read(path);
    if (old == null && doc == null) return;
    const next = bytes - size(old) + size(doc);
    if (next > max && next > bytes) throw fail(507, "resource-exhausted", "Database is full");
    if (doc == null) { cols.get(c).delete(id); if (!cols.get(c).size) cols.delete(c); }
    else { if (!cols.has(c)) cols.set(c, new Map()); cols.get(c).set(id, doc); }
    bytes = next; version++; dirty = true;
    listeners.forEach(l => l({ path, col: c, id, old, doc }));
  }

  /* ---------- boot + backup ---------- */
  const saved = await store.load();
  if (saved) {
    const j = JSON.parse(zlib.gunzipSync(saved).toString());
    for (const [c, docs] of Object.entries(j.cols)) {
      cols.set(c, new Map(Object.entries(docs)));
      for (const d of Object.values(docs)) bytes += size(d);
    }
  }
  let saving = Promise.resolve();
  const flush = () => (saving = saving.then(async () => {
    if (!dirty) return;
    dirty = false;
    try {
      const out = {};
      for (const [c, m] of cols) out[c] = Object.fromEntries(m);
      await store.save(zlib.gzipSync(JSON.stringify({ cols: out })));
    } catch (e) { dirty = true; throw e; }
  }).catch(e => console.error("db backup", e.message)));
  const timer = setInterval(flush, SAVE_MS);
  timer.unref();

  /* ---------- query ---------- */
  const test = (d, [f, op, v]) => {
    const x = d?.[f];
    if (op === "==") return x !== undefined && JSON.stringify(x) === JSON.stringify(v);
    if (op === "!=") return x !== undefined && JSON.stringify(x) !== JSON.stringify(v);
    if (op === "array-contains") return Array.isArray(x) && x.includes(v);
    if (op === "in") return Array.isArray(v) && v.includes(x);
    if (typeof x !== typeof v) return false;
    if (op === ">") return x > v;
    if (op === "<") return x < v;
    if (op === ">=") return x >= v;
    if (op === "<=") return x <= v;
    throw fail(400, "invalid-argument", "Bad operator");
  };
  const match = (d, where) => where.every(w => test(d, w));

  // { path } ya { group }, where, order:[field,dir], limit  ->  [{ id, path, data }]
  function select({ path, group, where = [], order, limit }) {
    const names = group ? [...cols.keys()].filter(c => c === group || c.endsWith("/" + group)) : [path];
    let rows = [];
    for (const c of names)
      for (const [id, data] of cols.get(c) || [])
        if (match(data, where)) rows.push({ id, path: `${c}/${id}`, data });
    if (order) {
      const [f, dir] = order, sign = dir === "desc" ? -1 : 1;
      if (f !== "__name__") rows = rows.filter(r => r.data[f] !== undefined);
      const key = r => (f === "__name__" ? r.path : r.data[f]);
      rows.sort((a, b) => (key(a) > key(b) ? sign : key(a) < key(b) ? -sign : 0));
    }
    return limit ? rows.slice(0, limit) : rows;
  }

  /* ---------- server code ke liye (payment, promo, storage) ---------- */
  const snap = ref => {
    const d = read(ref.path), copy = d == null ? undefined : structuredClone(d);
    return { id: ref.id, ref, exists: d != null, data: () => copy };
  };
  const apply = (op, ref, data) => {
    if (op === "delete") return put(ref.path, null);
    const old = read(ref.path);
    if (op === "update" && old == null) throw new Error("No document to update: " + ref.path);
    put(ref.path, op === "update" ? { ...old, ...data } : data);
  };
  function doc(path) {
    const ref = { path, id: split(path)[1] };
    ref.get = async () => snap(ref);
    ref.set = async d => apply("set", ref, d);
    ref.update = async d => apply("update", ref, d);
    ref.delete = async () => apply("delete", ref);
    return ref;
  }
  const collection = path => {
    const q = spec => ({
      where: (f, op, v) => q({ ...spec, where: [...spec.where, [f, op, v]] }),
      get: async () => ({ docs: select(spec).map(r => snap(doc(r.path))) }),
    });
    return { ...q({ path, where: [] }), doc: id => doc(`${path}/${id}`) };
  };
  let lock = Promise.resolve();         // ek baar mai ek hi transaction
  function runTransaction(fn) {
    const run = lock.then(async () => {
      const ops = [];
      const add = op => (ref, data) => ops.push([op, ref, data]);
      const out = await fn({ get: ref => ref.get(), set: add("set"), update: add("update"), delete: add("delete") });
      ops.forEach(o => apply(...o));
      await flush();                    // paise wala data turant save
      return out;
    });
    lock = run.catch(() => {});
    return run;
  }

  return {
    storage: store.kind,
    doc, collection, runTransaction, read, put, select, match, flush,
    getAll: (...refs) => Promise.all(refs.map(r => r.get())),
    version: () => version,
    onChange: l => (listeners.add(l), () => listeners.delete(l)),
    close: async () => { clearInterval(timer); await flush(); },
  };
}
