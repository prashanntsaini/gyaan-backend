// Realtime hub (SSE). Server database ko EK baar sunta hai, sab students ko memory se bhejta hai.
// Order: pehle messages/chats, phir (connection khali hone par) tests, materials, feed.
import express from "express";
import crypto from "node:crypto";

const MAX_BUF = 2000;      // itne recent message/chat events memory mai
const FEED_SIZE = 40;
const PING_MS = 20000;

export function mountRealtime(app, { db, verify, limit }) {
  const clients = new Map();          // uid -> Set(client)
  const lastSeen = new Map();         // uid -> { t, hide }
  const chats = new Map();            // cid -> participants[]
  const profiles = new Map();         // uid -> profile card
  const follows = new Map();          // viewer_author -> { at, ok }
  const likes = new Map();            // postId -> count
  const blocks = new Set();           // "a_b"
  const lists = { tests: [], materials: [], posts: [], trending: [], banner: null, site: null };
  const buf = [];                     // { at, kind, ... }
  let bufFrom = Date.now();           // is time ke baad ke saare events buf mai hain
  let msgLive = false, chatLive = false;

  const hash = s => crypto.createHash("sha1").update(s).digest("base64url").slice(0, 12);
  const warn = what => e => console.error("live", what, e.code, e.message);
  // Firestore Timestamp -> {seconds, nanoseconds} (website ka toMs yahi samajhta hai)
  const plain = v => {
    if (Array.isArray(v)) return v.map(plain);
    if (!v || typeof v !== "object") return v;
    if (typeof v.toMillis === "function") return { seconds: v.seconds, nanoseconds: v.nanoseconds };
    return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, plain(x)]));
  };
  const row = d => ({ id: d.id, ...plain(d.data()) });
  const event = d => {                // message/chat doc -> data + cursor
    const { updatedAt: u, ...data } = d.data();
    return { id: d.id, data: plain(data), cur: u ? [Math.floor(u / 1000), (u % 1000) * 1e6] : null };
  };

  const send = (c, msg) => c.res.write(`data: ${JSON.stringify(msg)}\n\n`);
  const sendTo = (uid, msg) => clients.get(uid)?.forEach(c => send(c, msg));
  const everyone = fn => clients.forEach(set => set.forEach(fn));

  const remember = e => {
    buf.push(e);
    if (buf.length > MAX_BUF) bufFrom = buf.shift().at;
  };

  async function members(cid) {
    if (!chats.has(cid)) {
      const s = await db.doc(`chats/${cid}`).get();
      chats.set(cid, s.exists ? s.data().participants || [] : []);
    }
    return chats.get(cid);
  }
  async function profile(uid) {
    if (!profiles.has(uid)) {
      const s = await db.doc(`profiles/${uid}`).get();
      profiles.set(uid, s.exists ? s.data() : {});
    }
    return profiles.get(uid);
  }

  /* ---------- live listeners ---------- */
  let queue = Promise.resolve();      // events ka order bana rahe
  const inOrder = fn => { queue = queue.then(fn).catch(warn("event")); };

  function watchNew(make, onDoc, flag) {
    let stop, tries = 0;
    const start = () => {
      const since = new Date(Date.now() - 60000);
      const prev = stop;
      let first = true;
      stop = make(since).onSnapshot(
        snap => {
          flag(true); tries = 0;
          if (first) { first = false; prev?.(); }
          snap.docChanges().forEach(ch => ch.type !== "removed" && inOrder(() => onDoc(ch.doc)));
        },
        e => {
          warn("listener")(e); flag(false); bufFrom = Date.now(); prev?.();
          if (e.code !== 9 && tries++ < 5) setTimeout(start, 30000);   // 9 = index nahi bana
        });
    };
    start();
    setInterval(() => { if (tries === 0) start(); }, 3600000).unref();  // memory halki rahe
  }

  const seen = new Map();             // doc path -> last cursor (dobara listen par repeat na ho)
  const isNew = (path, cur) => {
    const key = String(cur);
    if (seen.get(path) === key) return false;
    seen.set(path, key);
    if (seen.size > 5000) seen.delete(seen.keys().next().value);
    return true;
  };

  watchNew(
    since => db.collection("chats").where("updatedAt", ">", since),
    async d => {
      const ev = event(d);
      if (!isNew(d.ref.path, ev.cur)) return;
      const now = ev.data.participants || [];
      const gone = (chats.get(d.id) || []).filter(u => !now.includes(u));
      chats.set(d.id, now);
      const e = { at: Date.now(), kind: "chat", ...ev, who: now, gone };
      remember(e);
      now.forEach(u => sendTo(u, { t: "chat", id: e.id, data: e.data, cur: e.cur }));
      gone.forEach(u => sendTo(u, { t: "chat", id: e.id, gone: true }));
    },
    ok => (chatLive = ok));

  watchNew(
    since => db.collectionGroup("messages").where("updatedAt", ">", since),
    async d => {
      const cid = d.ref.parent.parent.id, ev = event(d);
      if (!isNew(d.ref.path, ev.cur)) return;
      const e = { at: Date.now(), kind: "msg", cid, ...ev };
      remember(e);
      (await members(cid)).forEach(u => sendTo(u, { t: "msg", cid, id: e.id, data: e.data, cur: e.cur }));
    },
    ok => (msgLive = ok));

  db.collection("profiles").where("updatedAt", ">", new Date()).onSnapshot(
    s => s.docChanges().forEach(c => { profiles.set(c.doc.id, c.doc.data()); }), warn("profiles"));
  db.collection("blocks").onSnapshot(s => {
    blocks.clear(); s.docs.forEach(d => blocks.add(d.id)); schedule("feed");
  }, warn("blocks"));

  const onList = (name, query) => query.onSnapshot(
    s => { lists[name] = s.docs.map(row); schedule(name); }, warn(name));
  onList("tests", db.collection("tests"));
  onList("materials", db.collection("materials"));
  onList("posts", db.collection("posts").orderBy("ts", "desc").limit(FEED_SIZE));
  db.doc("settings/banner").onSnapshot(s => { lists.banner = s.exists ? plain(s.data()) : null; }, warn("banner"));
  db.doc("settings/site").onSnapshot(s => { lists.site = s.exists ? plain(s.data()) : null; }, warn("site"));
  db.collection("scores").orderBy("updatedAt", "desc").limit(150).onSnapshot(s => {
    const n = new Map();
    s.docs.forEach(d => {
      const { testId, testTitle } = d.data();
      if (testId) n.set(testId, { id: testId, title: testTitle || "Test", n: (n.get(testId)?.n || 0) + 1 });
    });
    lists.trending = [...n.values()].sort((a, b) => b.n - a.n).slice(0, 8);
    schedule("feed");
  }, warn("scores"));

  /* ---------- feed (privacy + block ka dhyan) ---------- */
  async function canSee(me, author) {
    if (me === author) return true;
    if (blocks.has(`${me}_${author}`) || blocks.has(`${author}_${me}`)) return false;
    if (!(await profile(author)).isPrivate) return true;
    const key = `${me}_${author}`, hit = follows.get(key);
    if (hit && Date.now() - hit.at < 300000) return hit.ok;
    const s = await db.doc(`follows/${key}`).get();
    const ok = s.exists && s.data().status === "accepted";
    follows.set(key, { at: Date.now(), ok });
    return ok;
  }
  async function likeCount(id, fresh) {
    if (fresh || !likes.has(id)) {
      const s = await db.collection(`posts/${id}/likes`).count().get();
      likes.set(id, s.data().count);
    }
    return likes.get(id);
  }
  async function feedFor(uid) {
    const out = [];
    for (const p of lists.posts) {
      if (p.repostOf || !(await canSee(uid, p.uid))) continue;
      const a = await profile(p.uid);
      out.push({ ...p, by: { name: a.name || "Student", avatar: a.avatar || "" }, likes: await likeCount(p.id) });
    }
    return { posts: out, trending: lists.trending };
  }

  /* ---------- tests / materials / feed bhejna (version same ho to dobara nahi) ---------- */
  async function push(c, name) {
    const data = name === "feed" ? await feedFor(c.uid) : lists[name];
    const json = JSON.stringify(data), v = hash(json);
    if (c.have[name] === v) return send(c, { t: "same", name });
    c.have[name] = v;
    c.res.write(`data: {"t":"list","name":"${name}","v":"${v}","data":${json}}\n\n`);
  }
  const timers = {};
  function schedule(name) {
    const out = name === "posts" ? "feed" : name;
    if (!["tests", "materials", "feed"].includes(out)) return;
    clearTimeout(timers[out]);
    timers[out] = setTimeout(() => everyone(c => push(c, out).catch(warn(out))), 700);
  }

  const covered = after => msgLive && chatLive && after >= bufFrom;

  /* ---------- routes ---------- */
  const authed = async (req, res, next) => {
    const m = /^Bearer (.+)$/.exec(req.headers.authorization || "");
    if (!m) return res.sendStatus(401);
    try { const t = await verify(m[1]); req.uid = t.uid; req.exp = t.exp * 1000; next(); }
    catch { res.sendStatus(401); }
  };

  app.get("/api/public", (_req, res) => {
    res.set("Cache-Control", "public, max-age=60");
    res.json({ banner: lists.banner, site: lists.site });
  });

  app.get("/api/stream", authed, (req, res) => {
    const uid = req.uid, q = req.query;
    let set = clients.get(uid);
    if (!set) clients.set(uid, (set = new Set()));
    if (set.size >= 4) { const old = set.values().next().value; set.delete(old); old.res.end(); }
    res.set({ "Content-Type": "text/event-stream", "Cache-Control": "no-cache, no-transform", "X-Accel-Buffering": "no" });
    res.flushHeaders();
    const c = { uid, res, have: { tests: q.tests, materials: q.materials, feed: q.feed } };
    set.add(c);
    lastSeen.set(uid, { t: Date.now(), hide: q.hide === "1" });
    const ping = () => send(c, { t: "ping", now: Date.now(), msg: msgLive && chatLive, from: bufFrom });
    send(c, { t: "hello", now: Date.now(), msg: msgLive && chatLive, from: bufFrom });
    const beat = setInterval(() => {
      if (Date.now() > req.exp) return res.end();   // token khatam: client naye token se judega
      lastSeen.get(uid).t = Date.now(); ping();
    }, PING_MS);
    const idle = setTimeout(async () => {
      try { for (const name of ["tests", "materials", "feed"]) await push(c, name); }
      catch (e) { warn("push")(e); }
    }, 150);
    res.on("close", () => {
      clearInterval(beat); clearTimeout(idle); set.delete(c);
      if (!set.size && clients.get(uid) === set) clients.delete(uid);
    });
  });

  // cache ke baad kya badla? covered nahi to client khud Firestore se poochh leta hai
  app.get("/api/sync", authed, limit("sync", 120, 60000), async (req, res) => {
    const after = Number(req.query.after) || 0, cid = String(req.query.cid || "");
    if (!covered(after)) return res.json({ miss: true });
    try {
      let events;
      if (cid) {
        if (!/^[\w-]{3,140}$/.test(cid) || !(await members(cid)).includes(req.uid)) return res.sendStatus(403);
        events = buf.filter(e => e.kind === "msg" && e.cid === cid && e.at > after - 15000)
          .map(e => ({ t: "msg", cid, id: e.id, data: e.data, cur: e.cur }));
      } else {
        events = buf.filter(e => e.kind === "chat" && e.at > after - 15000 && (e.who.includes(req.uid) || e.gone.includes(req.uid)))
          .map(e => e.gone.includes(req.uid) ? { t: "chat", id: e.id, gone: true } : { t: "chat", id: e.id, data: e.data, cur: e.cur });
      }
      res.json({ events });
    } catch (e) { warn("sync")(e); res.sendStatus(500); }
  });

  app.get("/api/presence", authed, limit("presence", 60, 60000), (req, res) => {
    const out = {};
    String(req.query.ids || "").split(",").slice(0, 30).forEach(id => {
      const s = lastSeen.get(id);
      if (s) out[id] = s.hide ? { hide: true, t: 0 } : { hide: false, t: clients.has(id) ? Date.now() : s.t };
    });
    res.json(out);
  });

  // like ke baad client ye bulata hai: 1 read, sabko naya count
  app.post("/api/feed/ping", authed, limit("like", 40, 60000), express.json({ limit: "1kb" }), async (req, res) => {
    const id = String(req.body?.id || "");
    const p = lists.posts.find(x => x.id === id);
    if (!p) return res.sendStatus(404);
    try {
      if (!(await canSee(req.uid, p.uid))) return res.sendStatus(403);
      const n = await likeCount(id, true);
      res.json({ n });
      schedule("feed");
    } catch (e) { warn("like")(e); res.sendStatus(500); }
  });
}
