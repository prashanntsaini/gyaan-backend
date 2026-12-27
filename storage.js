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
}
