// Khud ka database: RAM primary, S3-compatible storage (Backblaze B2 / Tigris) "hard disk".
import crypto from "node:crypto";
import zlib from "node:zlib";
import express from "express";
import { WebSocketServer } from "ws";
import { S3Client, GetObjectCommand, PutObjectCommand } from "@aws-sdk/client-s3";
import { createStore } from "./store.js";

const HISTORY = 50, IDLE_MS = 45000, SAVE_MS = 30000, KEY = "db/snapshot.json.gz";

export async function mountDb(app, { db, authed, limit, verify, origins }) {
  const E = process.env;
  if (E.DB_ENABLED !== "1") return { attach() {} };

  const replica = E.DB_ROLE === "replica";
  const secret = E.SYNC_SECRET || "";
  const MASTER = E.MASTER_URL || "";
  const REPLICAS = (E.REPLICA_URLS || "").split(",").map(x => x.trim()).filter(Boolean);
  if ((replica || REPLICAS.length) && secret.length < 24) throw new Error("SYNC_SECRET (24+ chars) is required");
  if (replica && !MASTER) throw new Error("MASTER_URL is required on a replica");

  const bucket = E.DB_BUCKET || E.TIGRIS_BUCKET;
  const s3 = new S3Client({
    region: E.DB_REGION || "auto",
    endpoint: E.DB_ENDPOINT || "https://t3.storage.dev",
    credentials: { accessKeyId: E.DB_KEY_ID || E.TIGRIS_ACCESS_KEY_ID, secretAccessKey: E.DB_SECRET || E.TIGRIS_SECRET_ACCESS_KEY },
    requestChecksumCalculation: "WHEN_REQUIRED", responseChecksumValidation: "WHEN_REQUIRED",
  });
  const store = createStore(Number(E.DB_MAX_MB || 100) * 1048576);
  let epoch = crypto.randomBytes(4).toString("hex");
  const rooms = new Map();              // cid -> Set(socket)
  let archive = [];                     // 50 se purane messages

  /* ---------- boot ---------- */
  if (!replica) {
    try {
      const o = await s3.send(new GetObjectCommand({ Bucket: bucket, Key: KEY }));
      store.load(zlib.gunzipSync(Buffer.from(await o.Body.transformToByteArray())).toString());
    } catch (e) {
      // Sirf "file abhi bani hi nahi" par khali shuru karo. Baaki error par ruk jao, warna khali DB purana data mita dega.
      if (e.name !== "NoSuchKey") throw e;
    }
  }

  /* ---------- backup (sirf badlav hone par) ---------- */
  let saving = Promise.resolve();
  const flush = () => (saving = saving.then(async () => {
    if (replica) return;
    if (archive.length) {
      const batch = archive; archive = [];
      try { await s3.send(new PutObjectCommand({ Bucket: bucket, Key: `db/archive/${Date.now()}-${epoch}.json.gz`, Body: zlib.gzipSync(JSON.stringify(batch)) })); }
      catch (e) { archive = batch.concat(archive); throw e; }
    }
    if (!store.dirty) return;
    const body = zlib.gzipSync(store.dump());
    store.dirty = false;
    try { await s3.send(new PutObjectCommand({ Bucket: bucket, Key: KEY, Body: body })); }
    catch (e) { store.dirty = true; throw e; }
  }).catch(e => console.error("db backup", e.message)));
  if (!replica) {
    setInterval(flush, SAVE_MS).unref();
    process.once("SIGTERM", async () => { await flush(); process.exit(0); });
  }

  /* ---------- WebSocket broadcast ---------- */
  const touch = ws => { clearTimeout(ws.idle); ws.idle = setTimeout(() => ws.close(1000, "idle"), IDLE_MS); };
  const broadcast = (cid, msg, except) => rooms.get(cid)?.forEach(ws => {
    if (ws !== except && ws.readyState === 1) { ws.send(JSON.stringify(msg)); touch(ws); }
  });

  /* ---------- delta sync: master -> replicas ---------- */
  const queues = new Map(REPLICAS.map(u => [u, Promise.resolve()]));
  const push = d => REPLICAS.forEach(url => queues.set(url, queues.get(url).then(() =>
    fetch(url + "/internal/delta", {
      method: "POST", signal: AbortSignal.timeout(5000),
      headers: { "Content-Type": "application/json", "x-sync-secret": secret },
      body: JSON.stringify({ epoch, ...d }),
    })).catch(e => console.error("sync", url, e.message))));
  const write = (c, id, doc, msg) => { push({ ...store.set(c, id, doc), msg }); };

  let pulling = null;
  const resync = () => (pulling ||= (async () => {
    const r = await fetch(MASTER + "/internal/snapshot", { headers: { "x-sync-secret": secret }, signal: AbortSignal.timeout(60000) });
    if (!r.ok) throw new Error("snapshot " + r.status);
    epoch = r.headers.get("x-epoch");
    store.load(await r.text());
  })().finally(() => (pulling = null)));

  const internal = (req, res, next) => {
    const a = Buffer.from(String(req.headers["x-sync-secret"] || "")), b = Buffer.from(secret);
    secret && a.length === b.length && crypto.timingSafeEqual(a, b) ? next() : res.sendStatus(403);
  };
  if (replica) {
    app.post("/internal/delta", internal, express.json({ limit: "2mb" }), async (req, res) => {
      const d = req.body;
      try {
        if (d.epoch !== epoch || d.v > store.version + 1) await resync();   // kuch chhoot gaya
        else if (d.v === store.version + 1) store.set(d.c, d.id, d.doc);
        if (d.msg) broadcast(d.id, { t: "msg", ...d.msg });
        res.sendStatus(204);
      } catch (e) { console.error("delta", e.message); res.sendStatus(500); }
    });
    await resync().catch(e => console.error("first sync", e.message));
  } else {
    app.get("/internal/snapshot", internal, (_req, res) => res.set("x-epoch", epoch).type("json").send(store.dump()));
  }

  /* ---------- helpers ---------- */
  const clean = (v, max) => String(v ?? "").trim().slice(0, max);
  const master = (_req, res, next) => (replica ? res.status(421).json({ error: "Send writes to the main server" }) : next());
  const route = fn => (req, res) => Promise.resolve(fn(req, res)).catch(e => {
    console.error("db", e.message); res.status(e.status || 500).json({ error: e.status ? e.message : "Server error" });
  });
  const newId = () => Date.now().toString(36) + crypto.randomBytes(6).toString("hex");

  const blockCache = new Map();         // Firestore wale block yahan bhi laagu
  async function canChat(cid, uid) {
    if (!/^[A-Za-z0-9]{1,128}_[A-Za-z0-9]{1,128}$/.test(cid)) return false;
    const [a, b] = cid.split("_");
    if (a !== uid && b !== uid) return false;
    const hit = blockCache.get(cid);
    if (hit && Date.now() - hit.at < 60000) return hit.ok;
    const snaps = await db.getAll(db.doc(`blocks/${a}_${b}`), db.doc(`blocks/${b}_${a}`));
    const ok = !snaps.some(x => x.exists);
    if (blockCache.size > 5000) blockCache.clear();
    blockCache.set(cid, { at: Date.now(), ok });
    return ok;
  }

  /* ---------- feed: ETag / 304 ---------- */
  app.get("/api/db/feed", authed, limit("dbfeed", 120, 60000), (req, res) => {
    res.set({ ETag: `"${epoch}-${store.version}"`, "Cache-Control": "private, no-cache" });
    // req.fresh nahi: browser If-None-Match ke saath Cache-Control: no-cache bhejta hai, tab 304 kabhi nahi aata
    if (req.headers["if-none-match"]?.replace(/^W\//, "") === `"${epoch}-${store.version}"`) return res.status(304).end();
    const posts = store.all("posts").sort((a, b) => b.ts - a.ts).slice(0, 40)
      .map(({ likes, comments, ...p }) => ({ ...p, likes: Object.keys(likes).length, comments: comments.slice(-20) }));
    res.json({ posts });
  });

  app.post("/api/db/posts", master, authed, limit("dbpost", 10, 60000), route((req, res) => {
    const text = clean(req.body?.text, 2000), media = clean(req.body?.media, 500);
    if ((!text && !media) || /^data:/i.test(media)) return res.status(400).json({ error: "Text or a media link is required" });
    const id = newId();
    write("posts", id, { uid: req.uid, text, media, ts: Date.now(), likes: {}, comments: [] });
    res.json({ id });
  }));

  app.post("/api/db/like", master, authed, limit("dblike", 60, 60000), route((req, res) => {
    const id = clean(req.body?.id, 64), p = store.get("posts", id);
    if (!p) return res.sendStatus(404);
    const likes = { ...p.likes };
    if (req.body?.on === false) delete likes[req.uid]; else likes[req.uid] = 1;
    write("posts", id, { ...p, likes });
    res.json({ n: Object.keys(likes).length });
  }));

  app.post("/api/db/comment", master, authed, limit("dbcom", 20, 60000), route((req, res) => {
    const id = clean(req.body?.id, 64), text = clean(req.body?.text, 500), p = store.get("posts", id);
    if (!p) return res.sendStatus(404);
    if (!text) return res.status(400).json({ error: "Empty comment" });
    write("posts", id, { ...p, comments: [...p.comments, { uid: req.uid, text, ts: Date.now() }].slice(-200) });
    res.json({ ok: true });
  }));

  /* ---------- chat ---------- */
  app.post("/chat/send", master, authed, limit("dbchat", 60, 60000), route(async (req, res) => {
    const cid = clean(req.body?.cid, 260), text = clean(req.body?.text, 2000);
    if (!text) return res.status(400).json({ error: "Empty message" });
    if (!(await canChat(cid, req.uid))) return res.status(403).json({ error: "Not allowed" });
    const msg = { id: newId(), from: req.uid, text, ts: Date.now() };
    const all = [...(store.get("chat", cid)?.m || []), msg];
    write("chat", cid, { m: all.slice(-HISTORY) }, msg);
    all.slice(0, -HISTORY).forEach(old => archive.push({ cid, ...old }));
    broadcast(cid, { t: "msg", ...msg });
    res.json({ ok: true, id: msg.id });
  }));

  return {
    attach(server) {
      const wss = new WebSocketServer({ server, path: "/ws", maxPayload: 4096, perMessageDeflate: false,
        verifyClient: ({ origin }) => !origin || origins.includes(origin) });
      wss.on("connection", ws => {
        let cid = null, uid = null, typed = 0, joining = false;
        const auth = setTimeout(() => ws.close(1008), 8000);
        ws.on("error", () => {});
        ws.on("message", async raw => {
          try {
            const m = JSON.parse(raw);
            if (!cid) {                 // pehla message: {token, cid} (token URL mai nahi)
              if (joining) return;
              joining = true;
              uid = (await verify(m.token)).uid;
              if (!(await canChat(String(m.cid), uid))) return ws.close(1008);
              if (ws.readyState !== 1) return;
              cid = String(m.cid); clearTimeout(auth);
              if (!rooms.has(cid)) rooms.set(cid, new Set());
              rooms.get(cid).add(ws);
              ws.send(JSON.stringify({ t: "history", m: store.get("chat", cid)?.m || [] }));
              touch(ws);
            } else if (m.t === "typing" && Date.now() - typed > 1000) {
              typed = Date.now(); broadcast(cid, { t: "typing", from: uid }, ws);   // save nahi hota
            }
          } catch { ws.close(1008); }
        });
        ws.on("close", () => {
          clearTimeout(auth); clearTimeout(ws.idle);
          const set = rooms.get(cid);
          if (set?.delete(ws) && !set.size) rooms.delete(cid);
        });
      });
    },
  };
}
