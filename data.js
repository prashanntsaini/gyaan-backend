// Website ka data API (HTTP) aur live updates (ek WebSocket).
import crypto from "node:crypto";
import express from "express";
import { WebSocketServer } from "ws";
import { makeRules } from "./rules.js";

const MAX_ROWS = 1000;
const KB = 1024;
const bad = (message = "Bad request") => Object.assign(new Error(message), { status: 400, code: "invalid-argument" });
const denied = () => Object.assign(new Error("Not allowed"), { status: 403, code: "permission-denied" });
const badKey = k => k === "__proto__" || k === "constructor" || k === "prototype";

// {"$ts":1} -> abhi ka time, khatarnak keys hatao
function clean(v, now, depth = 0) {
  if (depth > 12) throw bad("Too deeply nested");
  if (Array.isArray(v)) return v.map(x => clean(x, now, depth + 1));
  if (!v || typeof v !== "object") return v;
  if (v.$ts === 1) return now;
  return Object.fromEntries(Object.entries(v).filter(([k]) => !badKey(k)).map(([k, x]) => [k, clean(x, now, depth + 1)]));
}
const plain = v => v && typeof v === "object" && !Array.isArray(v);
const merge = (a, b) => {
  const out = { ...a };
  for (const [k, v] of Object.entries(b)) out[k] = plain(v) && plain(out[k]) ? merge(out[k], v) : v;
  return out;
};
const segments = (path, parity) => {
  const s = Array.isArray(path) ? path : [];
  if (!s.length || s.length > 4 || s.length % 2 !== parity
    || !s.every(x => typeof x === "string" && x.length > 0 && x.length <= 200 && !x.includes("/") && !badKey(x))) throw bad("Bad path");
  return s.join("/");
};
const querySpec = m => {
  const where = m.where ?? [];
  if (!Array.isArray(where) || where.length > 5 || !where.every(w => Array.isArray(w) && w.length === 3 && typeof w[0] === "string")) throw bad();
  const spec = { where, limit: Math.min(Number(m.limit) || MAX_ROWS, MAX_ROWS) };
  if (Array.isArray(m.order)) spec.order = [String(m.order[0]), m.order[1]];
  if (m.group != null) spec.group = String(m.group);
  else spec.path = segments(m.path, 1);
  return spec;
};

export function mountData(app, { db, limit, verify, origins }) {
  const can = makeRules(db);

  function list(uid, spec) {
    if (spec.group) {                   // sirf admin "Logins" tab
      if (spec.group !== "devices" || !db.read(`admins/${uid}`)) throw denied();
      return db.select(spec);
    }
    const max = spec.limit;
    return db.select({ ...spec, limit: 0 }).filter(r => can(uid, "read", r.path, r.data)).slice(0, max);
  }
  const rows = out => out.map(r => ({ id: r.id, path: r.path, data: r.data }));

  // ek user database bhar na de: 5 MB per minute
  const written = new Map();
  function quota(uid, bytes) {
    if (db.read(`admins/${uid}`)) return;
    const now = Date.now();
    let q = written.get(uid);
    if (!q || now - q.at > 60000) written.set(uid, (q = { at: now, n: 0 }));
    q.n += bytes;
    if (q.n > 5 * KB * KB) throw Object.assign(new Error("Too much data, wait a minute"), { status: 429, code: "resource-exhausted" });
    if (written.size > 5000) written.clear();
  }

  function write(uid, path, data, mode) {
    const cur = db.read(path);
    if (mode === "delete") {
      if (!can(uid, "delete", path, cur)) throw denied();
      return db.put(path, null);
    }
    if (!plain(data)) throw bad();
    if (mode === "update" && !cur) throw Object.assign(new Error("Not found"), { status: 404, code: "not-found" });
    const incoming = clean(data, Date.now());
    const next = !cur || mode === "set" ? incoming : mode === "merge" ? merge(cur, incoming) : { ...cur, ...incoming };
    if (!can(uid, cur ? "update" : "create", path, cur, next)) throw denied();
    const size = Buffer.byteLength(JSON.stringify(next));
    const big = /^images\/[^/]+$|^chats\/[^/]+\/bg\//.test(path);       // question photo, chat wallpaper
    if (size > (big ? 1000 * KB : 200 * KB)) throw bad("This is too large to save");
    quota(uid, size);
    db.put(path, next);
  }

  async function who(req, res, next) {
    const m = /^Bearer (.+)$/.exec(req.headers.authorization || "");
    if (!m) { req.uid = null; return next(); }
    try { req.uid = (await verify(m[1])).uid; next(); }
    catch { res.status(401).json({ error: "Login expired, please sign in again", code: "unauthenticated" }); }
  }
  const route = fn => (req, res) => {
    try { res.json(fn(req, res) ?? {}); }
    catch (e) {
      if (!e.status) console.error("data", e.message);
      res.status(e.status || 500).json({ error: e.status ? e.message : "Server error", code: e.code || "internal" });
    }
  };

  app.post("/api/data", who, limit("data", 900, 60000), express.json({ limit: "1100kb" }), route(req => {
    const m = req.body || {}, uid = req.uid;
    if (m.op === "get") {
      const path = segments(m.path, 0), cur = db.read(path);
      if (!can(uid, "read", path, cur)) throw denied();
      return { exists: !!cur, id: m.path.at(-1), data: cur };
    }
    if (!uid) throw denied();
    if (m.op === "query") return { docs: rows(list(uid, querySpec(m))) };
    if (m.op === "count") return { count: list(uid, { ...querySpec(m), limit: Infinity }).length };
    if (m.op === "add") {
      const id = Date.now().toString(36) + crypto.randomBytes(8).toString("hex");
      write(uid, segments([...(m.path || []), id], 0), m.data, "set");
      return { id };
    }
    if (["set", "merge", "update", "delete"].includes(m.op)) {
      write(uid, segments(m.path, 0), m.data, m.op);
      return { ok: true };
    }
    throw bad();
  }));

  // feed: ETag / 304 (kuch na badla ho to 0 KB)
  const started = crypto.randomBytes(4).toString("hex");
  app.get("/api/feed", who, limit("feed", 120, 60000), (req, res) => {
    if (!req.uid) return res.sendStatus(401);
    const tag = `"${started}-${db.version()}-${req.uid.slice(0, 8)}"`;
    res.set({ ETag: tag, "Cache-Control": "private, no-cache" });
    if (req.headers["if-none-match"]?.replace(/^W\//, "") === tag) return res.status(304).end();
    const posts = [];
    for (const r of db.select({ path: "posts", order: ["ts", "desc"] })) {
      if (r.data.repostOf || !can(req.uid, "read", r.path, r.data)) continue;
      const a = db.read(`profiles/${r.data.uid}`) || {};
      posts.push({ id: r.id, ...r.data, by: { name: a.name || "Student", avatar: a.avatar || "" },
        likes: db.select({ path: `posts/${r.id}/likes` }).length });
      if (posts.length === 40) break;
    }
    const n = new Map();
    for (const { data } of db.select({ path: "scores", order: ["updatedAt", "desc"], limit: 150 }))
      if (data.testId) n.set(data.testId, { id: data.testId, title: data.testTitle || "Test", n: (n.get(data.testId)?.n || 0) + 1 });
    res.json({ posts, trending: [...n.values()].sort((a, b) => b.n - a.n).slice(0, 8) });
  });

  app.get("/api/public", (_req, res) => {
    res.set("Cache-Control", "public, max-age=60");
    res.json({ site: db.read("settings/site"), banner: db.read("settings/banner") });
  });

  /* ---------- live: {token} -> {sub,path|group,where,...} / {unsub} ---------- */
  function attach(server) {
    const wss = new WebSocketServer({ server, path: "/ws", maxPayload: 4 * KB, perMessageDeflate: false,
      verifyClient: ({ origin }) => !origin || origins.includes(origin) });
    const clients = new Set();

    function run(ws, sub) {
      try {
        let msg;
        if (sub.doc) {
          const data = db.read(sub.doc);
          if (!can(ws.uid, "read", sub.doc, data)) throw denied();
          msg = { id: sub.id, doc: data ? { id: sub.doc.split("/").pop(), data } : null };
        } else msg = { id: sub.id, docs: rows(list(ws.uid, sub.spec)) };
        const text = JSON.stringify(msg);
        const hash = crypto.createHash("sha1").update(text).digest("base64");
        if (hash !== sub.hash) { sub.hash = hash; ws.send(text); }
      } catch (e) {
        ws.subs.delete(sub.id);
        ws.send(JSON.stringify({ id: sub.id, error: e.code || "internal" }));
      }
    }

    let pending = new Set(), scheduled = false;
    db.onChange(({ path, col, old, doc }) => {
      for (const ws of clients) for (const sub of ws.subs.values()) {
        const hit = sub.doc ? sub.doc === path
          : (sub.spec.group ? col.endsWith(sub.spec.group) : sub.spec.path === col)
            && ((old && db.match(old, sub.spec.where)) || (doc && db.match(doc, sub.spec.where)));
        if (hit) pending.add([ws, sub]);
      }
      if (scheduled || !pending.size) return;
      scheduled = true;
      setTimeout(() => {
        const batch = pending; pending = new Set(); scheduled = false;
        const done = new Set();
        for (const [ws, sub] of batch) if (!done.has(sub) && ws.readyState === 1 && ws.subs.get(sub.id) === sub) { done.add(sub); run(ws, sub); }
      }, 50);
    });

    setInterval(() => clients.forEach(ws => {
      if (!ws.alive || Date.now() > ws.exp) return ws.terminate();
      ws.alive = false; ws.ping();
    }), 30000).unref();

    wss.on("connection", ws => {
      ws.subs = new Map(); ws.alive = true; ws.exp = Infinity;
      const auth = setTimeout(() => ws.close(1008), 8000);
      let chain = Promise.resolve();    // messages order mai
      ws.on("error", () => {});
      ws.on("pong", () => (ws.alive = true));
      ws.on("message", raw => {
        chain = chain.then(async () => {
          const m = JSON.parse(raw);
          if (!ws.uid) {
            const t = await verify(m.token);
            ws.uid = t.uid; ws.exp = t.exp * 1000; clearTimeout(auth); clients.add(ws);
            return;
          }
          if (m.unsub != null) return void ws.subs.delete(m.unsub);
          if (ws.subs.size >= 60) return;
          const sub = { id: m.sub };
          try {
            if (Array.isArray(m.path) && m.path.length % 2 === 0) sub.doc = segments(m.path, 0);
            else sub.spec = querySpec(m);
          } catch { return ws.send(JSON.stringify({ id: m.sub, error: "invalid-argument" })); }
          ws.subs.set(sub.id, sub);
          run(ws, sub);
        }).catch(() => ws.close(1008));
      });
      ws.on("close", () => { clearTimeout(auth); clients.delete(ws); });
    });
  }
  return { attach };
}
