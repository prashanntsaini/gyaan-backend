// Tigris (S3 compatible). Secret key sirf yahan (Render env) rehti hai; browser ko thodi der wale signed URL milte hain.
import crypto from "node:crypto";
import { S3Client, PutObjectCommand, GetObjectCommand, DeleteObjectCommand, PutBucketCorsCommand } from "@aws-sdk/client-s3";
import { getSignedUrl } from "@aws-sdk/s3-request-presigner";

const MAX_BYTES = 50 * 1024 * 1024;
const GET_SECONDS = 6 * 3600;
const BLOCKED = /\.(exe|msi|bat|cmd|scr|vbs|ps1|com|pif)$/i;

export function mountStorage(app, { db, authed, limit, origins }) {
  const { TIGRIS_ACCESS_KEY_ID: id, TIGRIS_SECRET_ACCESS_KEY: secret, TIGRIS_BUCKET: Bucket } = process.env;
  if (!id || !secret || !Bucket) { console.warn("Tigris env missing: file uploads are off"); return; }
  const s3 = new S3Client({
    region: "auto", endpoint: "https://t3.storage.dev",
    credentials: { accessKeyId: id, secretAccessKey: secret },
    requestChecksumCalculation: "WHEN_REQUIRED",
  });

  // browser seedha Tigris pe upload karta hai, isliye bucket ko CORS chahiye
  if (origins.length) s3.send(new PutBucketCorsCommand({ Bucket, CORSConfiguration: { CORSRules: [{
    AllowedOrigins: origins, AllowedMethods: ["GET", "PUT", "HEAD"], AllowedHeaders: ["*"], ExposeHeaders: ["ETag"], MaxAgeSeconds: 3600,
  }] } })).then(() => console.log("Tigris CORS set")).catch(e => console.error("Tigris CORS failed, set it in the console:", e.message));

  const isAdmin = async uid => (await db.doc(`admins/${uid}`).get()).exists;
  // key: chat/{a_b}/{uploader}/x | posts/{uploader}/x | questions/{admin}/x
  const parse = key => {
    const p = String(key || "").split("/");
    if (p[0] === "chat" && p.length === 4) return { type: "chat", cid: p[1], owner: p[2] };
    if ((p[0] === "posts" || p[0] === "questions") && p.length === 3) return { type: p[0], owner: p[1] };
    return null;
  };
  const inChat = (cid, uid) => cid.split("_").includes(uid);
  const fail = res => e => { console.error("storage", e.message); res.status(500).json({ error: "Storage error, try again" }); };

  app.post("/api/files/upload-url", authed, limit("up", 30, 60000), async (req, res) => {
    try {
      const { type, cid, name, mime, size } = req.body || {};
      if (!Number.isInteger(size) || size < 1 || size > MAX_BYTES) return res.status(400).json({ error: "File must be 50 MB or smaller" });
      const safe = String(name || "file").replace(/[^\w.\- ()]+/g, "_").slice(-80);
      if (BLOCKED.test(safe)) return res.status(400).json({ error: "This file type is not allowed" });
      const file = `${crypto.randomBytes(10).toString("hex")}_${safe}`;
      let key;
      if (type === "chat" && /^[A-Za-z0-9]+_[A-Za-z0-9]+$/.test(cid || "") && inChat(cid, req.uid)) key = `chat/${cid}/${req.uid}/${file}`;
      else if (type === "post") key = `posts/${req.uid}/${file}`;
      else if (type === "question" && await isAdmin(req.uid)) key = `questions/${req.uid}/${file}`;
      else return res.status(403).json({ error: "Not allowed" });
      const contentType = /^[\w.+-]+\/[\w.+-]+$/.test(mime || "") ? mime : "application/octet-stream";
      const url = await getSignedUrl(s3, new PutObjectCommand({ Bucket, Key: key, ContentType: contentType, ContentLength: size }),
        { expiresIn: 900, signableHeaders: new Set(["content-type", "content-length"]) });
      res.json({ key, url, contentType });
    } catch (e) { fail(res)(e); }
  });

  app.post("/api/files/url", authed, limit("geturl", 300, 60000), async (req, res) => {
    try {
      const key = String(req.body?.key || ""), k = parse(key);
      if (!k || (k.type === "chat" && !inChat(k.cid, req.uid))) return res.status(403).json({ error: "Not allowed" });
      const name = key.split("/").pop().replace(/^[0-9a-f]{20}_/, "");
      const download = !/\.(jpe?g|png|webp|gif|mp4|webm|mov|m4v|3gp|mkv|mp3|m4a|wav|ogg|aac|opus|pdf)$/i.test(name);
      const url = await getSignedUrl(s3, new GetObjectCommand({ Bucket, Key: key,
        ...(download ? { ResponseContentDisposition: `attachment; filename="${name}"` } : {}) }), { expiresIn: GET_SECONDS });
      res.json({ url, expiresIn: GET_SECONDS });
    } catch (e) { fail(res)(e); }
  });

  app.post("/api/files/delete", authed, limit("del", 60, 60000), async (req, res) => {
    try {
      const key = String(req.body?.key || ""), k = parse(key);
      if (!k || (k.owner !== req.uid && !(await isAdmin(req.uid)))) return res.status(403).json({ error: "Not allowed" });
      await s3.send(new DeleteObjectCommand({ Bucket, Key: key }));
      res.json({ ok: true });
    } catch (e) { fail(res)(e); }
  });

  // ---------- purana Firestore / Firebase Storage data Tigris mai copy (sirf admin). Purana data delete nahi hota ----------
  async function copyOne(att, fsPath, prefix) {
    let body, fid;
    if (att.store === "fs" && /^\w+$/.test(att.fid || "")) {
      const n = att.chunks || 1;
      if (!Number.isInteger(n) || n < 1 || n > 30) throw new Error("bad chunk count");
      const snaps = await db.getAll(...Array.from({ length: n }, (_, i) => db.doc(`${fsPath}/${att.fid}_${i}`)));
      if (snaps.some(x => !x.exists)) throw new Error("file pieces missing");
      body = Buffer.from(snaps.map(x => x.data().d).join(""), "base64");
      fid = att.fid;
    } else if (att.store === "st" && /^https:\/\/firebasestorage\.googleapis\.com\//.test(att.url || "")) {
      const r = await fetch(att.url);
      if (!r.ok) throw new Error("download failed " + r.status);
      body = Buffer.from(await r.arrayBuffer());
      fid = crypto.createHash("sha1").update(att.path || att.url).digest("hex").slice(0, 20);
    } else throw new Error("unknown file type");
    const safe = String(att.name || "file").replace(/[^\w.\- ()]+/g, "_").slice(-80);
    const key = `${prefix}/${fid}_${safe}`;   // same file = same key, dobara chalane par duplicate nahi
    await s3.send(new PutObjectCommand({ Bucket, Key: key, Body: body, ContentType: att.mime || "application/octet-stream" }));
    return { ...att, store: "tg", key, url: null, path: null, fid: null, chunks: null };
  }
  const old = a => a && (a.store === "fs" || a.store === "st");

  app.post("/api/files/migrate", authed, limit("mig", 120, 60000), async (req, res) => {
    try {
      if (!(await isAdmin(req.uid))) return res.status(403).json({ error: "Admins only" });
      const phase = req.body?.phase === "chats" ? "chats" : "posts";
      const after = String(req.body?.after || "");
      let q = db.collection(phase).orderBy("__name__").limit(phase === "posts" ? 5 : 1);
      if (after) q = q.startAfter(after);
      const snap = await q.get();
      let copied = 0; const failed = [];
      const move = async (ref, field, att, fsPath, prefix) => {
        try { await ref.update({ [field]: await copyOne(att, fsPath, prefix) }); copied++; }
        catch (e) { console.error("migrate", ref.path, e.message); failed.push(`${ref.path}: ${e.message}`); }
      };
      for (const d of snap.docs) {
        if (phase === "posts") {
          const p = d.data();
          if (old(p.media)) await move(d.ref, "media", p.media, "postFiles", `posts/${p.uid}`);
          continue;
        }
        const group = d.data().group === true;
        const msgs = await d.ref.collection("messages").get();
        for (const m of msgs.docs) {
          const { att, from } = m.data();
          if (!old(att)) continue;
          // group files postFiles mai thi, 1:1 chat ki files chat ke andar
          await move(m.ref, "att", att, group ? "postFiles" : `chats/${d.id}/files`, group ? `posts/${from}` : `chat/${d.id}/${from}`);
        }
      }
      const last = snap.docs.at(-1)?.id || "";
      const next = last ? { phase, after: last } : phase === "posts" ? { phase: "chats", after: "" } : null;
      res.json({ copied, failed, next });
    } catch (e) { fail(res)(e); }
  });
}
