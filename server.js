// Gyaan Hub backend (Render free). Ek hi service: health + promo + Razorpay payment.
// Firestore mai subs/{uid} wahi format mai likhta hai jo sub.js padhta hai:
//   { plan: "basic"|"plus"|"premium", until: <ms>, gift: true|false, grantedAt }
import express from "express";
import cors from "cors";
import compression from "compression";
import crypto from "node:crypto";
import admin from "firebase-admin";
import { getFirestore } from "firebase-admin/firestore";
import { mountRealtime } from "./realtime.js";
import { mountStorage } from "./storage.js";
import { mountDb } from "./db.js";
import { initAuth, mountAuth, mountAuthErrors, authCorsHeaders } from "./auth-supertokens.js";

const {
  FIREBASE_SERVICE_ACCOUNT,
  SITE_ORIGINS = "",
  RAZORPAY_KEY_ID,
  RAZORPAY_KEY_SECRET,
  RAZORPAY_WEBHOOK_SECRET,
  PROMO_CODES = "",
  FIRESTORE_DATABASE_ID,   // optional: force a database id
  PORT = 3000,
} = process.env;

if (!FIREBASE_SERVICE_ACCOUNT) { console.error("FIREBASE_SERVICE_ACCOUNT missing"); process.exit(1); }
const fbApp = admin.initializeApp({ credential: admin.credential.cert(JSON.parse(FIREBASE_SERVICE_ACCOUNT)) });

// Website tries both "(default)" and "default" databases; do the same here (gRPC 5 NOT_FOUND = wrong database id)
const VERSION = "v4-realtime";
let dbId = "?";
async function pickDb() {
  const ids = FIRESTORE_DATABASE_ID ? [FIRESTORE_DATABASE_ID] : ["(default)", "default"];
  for (const id of ids) {
    const d = getFirestore(fbApp, id);
    try { await d.runTransaction(tx => tx.get(d.doc("meta/ping"))); console.log("Firestore database in use:", id); dbId = id; return d; }
    catch (e) { console.error("Firestore", id, "failed:", e.code, e.message, e.details || ""); }
  }
  console.error("No Firestore database reachable. Create one in Firebase Console > Firestore Database.");
  process.exit(1);
}
const db = await pickDb();

const DAY = 86400000;
const PLAN_DAYS = 30;
const REFUND_DAYS = 3;   // itne din ke andar self-cancel = poora refund
const PLANS = { basic: { price: 19 }, plus: { price: 29 }, premium: { price: 49 } }; // sub.js jaisa

// "GYAAN49=30=100,STUDY7=7" -> Map(code -> {days, max})
const PROMOS = new Map(
  PROMO_CODES.split(",").map(s => s.trim()).filter(Boolean).map(s => {
    const [code, days, max] = s.split("=");
    return [code.trim().toUpperCase(), { days: Number(days) || 30, max: Number(max) || 0 }];
  })
);

const origins = SITE_ORIGINS.split(",").map(s => s.trim()).filter(Boolean);
const app = express();
app.set("trust proxy", 1);
initAuth({ admin, origins });
app.use(compression());
app.use(cors({
  origin: (o, cb) => cb(null, !o || origins.includes(o)),   // browser ke liye sirf apni site; curl/UptimeRobot (no Origin) ok
  allowedHeaders: ["Content-Type", "Authorization", "If-None-Match", ...authCorsHeaders()],
  exposedHeaders: ["st-access-token", "st-refresh-token", "front-token", "anti-csrf", "ETag"],
  methods: ["GET", "POST", "PUT", "DELETE", "OPTIONS"],
}));

/* ---------- health (UptimeRobot yahin ping karega) ---------- */
app.get(["/", "/api/health"], (_req, res) => res.json({ status: "ok", v: VERSION, db: dbId, project: JSON.parse(FIREBASE_SERVICE_ACCOUNT).project_id, ts: Date.now() }));

/* ---------- Razorpay webhook (raw body chahiye, isliye json parser se PEHLE) ---------- */
app.post("/api/pay/webhook", express.raw({ type: "*/*", limit: "1mb" }), async (req, res) => {
  try {
    if (!RAZORPAY_WEBHOOK_SECRET) return res.sendStatus(503);
    const sig = String(req.headers["x-razorpay-signature"] || "");
    const want = crypto.createHmac("sha256", RAZORPAY_WEBHOOK_SECRET).update(req.body).digest("hex");
    if (!safeEq(sig, want)) return res.sendStatus(400);
    const ev = JSON.parse(req.body.toString("utf8"));
    if (ev.event === "payment.captured" || ev.event === "order.paid") {
      const pay = ev.payload?.payment?.entity;
      if (pay?.id && pay.order_id) {
        const order = await rz("/orders/" + pay.order_id);
        const plan = order.notes?.plan, uid = order.notes?.uid;
        if (PLANS[plan] && uid && order.amount === PLANS[plan].price * 100 && pay.amount === order.amount) {
          await applyPayment(uid, plan, pay.id);
        }
      }
    }
    if (ev.event === "refund.created" || ev.event === "refund.processed") {
      const id = ev.payload?.refund?.entity?.payment_id;
      if (/^\w+$/.test(id || "")) {
        const pay = await rz("/payments/" + id);
        if (pay.amount_refunded >= pay.amount) await revokePayment(id);   // sirf poore refund par
      }
    }
    res.sendStatus(200);
  } catch (e) { console.error("webhook", e.message); res.sendStatus(500); } // 500 = Razorpay baad mai retry karega
});

const smallJson = express.json({ limit: "10kb" });
app.use((req, res, next) => (req.path === "/internal/delta" ? next() : smallJson(req, res, next)));   // delta ka apna bada limit db.js mai

/* ---------- helpers ---------- */
const safeEq = (a, b) => {
  const x = Buffer.from(a), y = Buffer.from(b);
  return x.length === y.length && crypto.timingSafeEqual(x, y);
};

async function authed(req, res, next) {
  const m = /^Bearer (.+)$/.exec(req.headers.authorization || "");
  if (!m) return res.status(401).json({ error: "Login required" });
  try { req.uid = (await admin.auth().verifyIdToken(m[1])).uid; next(); }
  catch { res.status(401).json({ error: "Login expired, please sign in again" }); }
}

const hits = new Map();
const limit = (name, max, ms) => (req, res, next) => {
  const k = name + ":" + (req.uid || req.ip), now = Date.now();
  const arr = (hits.get(k) || []).filter(t => now - t < ms);
  if (arr.length >= max) return res.status(429).json({ error: "Too many tries, wait a minute" });
  arr.push(now); hits.set(k, arr);
  if (hits.size > 5000) for (const [key, v] of hits) if (!v.some(t => now - t < ms)) hits.delete(key);
  next();
};

async function rz(path, opts = {}) {
  if (!RAZORPAY_KEY_ID || !RAZORPAY_KEY_SECRET) throw new Error("Payments not set up");
  const r = await fetch("https://api.razorpay.com/v1" + path, {
    ...opts,
    headers: {
      Authorization: "Basic " + Buffer.from(`${RAZORPAY_KEY_ID}:${RAZORPAY_KEY_SECRET}`).toString("base64"),
      "Content-Type": "application/json",
    },
  });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(j.error?.description || "Razorpay error " + r.status);
  return j;
}

// Paid plan: ek payment id sirf ek baar plan deta hai (webhook + verify dono aaye to bhi double nahi hoga)
async function applyPayment(uid, plan, paymentId) {
  if (!/^\w+$/.test(paymentId)) throw new Error("bad payment id");
  return db.runTransaction(async tx => {
    const pRef = db.doc(`payments/${paymentId}`), sRef = db.doc(`subs/${uid}`);
    const [p, s] = await Promise.all([tx.get(pRef), tx.get(sRef)]);
    if (p.exists) return s.data() || null;
    const now = Date.now(), cur = s.exists ? s.data() : null;
    const active = cur && Number(cur.until) > now;
    const base = active && !cur.gift ? Number(cur.until) : now;   // chalta paid plan aage badhta hai
    const rec = { plan, until: base + PLAN_DAYS * DAY, gift: false, grantedAt: now };
    tx.set(pRef, { uid, plan, ts: now, prevPlan: active && !cur.gift ? cur.plan : null });
    tx.set(sRef, rec);
    return rec;
  });
}

// Refund hua: us payment ke 30 din wapas lo (ek payment par sirf ek baar)
async function revokePayment(paymentId) {
  return db.runTransaction(async tx => {
    const pRef = db.doc(`payments/${paymentId}`), p = await tx.get(pRef);
    if (!p.exists || p.data().revoked) return;
    const { uid, prevPlan } = p.data();
    const sRef = db.doc(`subs/${uid}`), s = await tx.get(sRef);
    tx.update(pRef, { revoked: true, revokedAt: Date.now() });
    if (!s.exists || s.data().gift) return;   // promo/gift plan ko mat chhedo
    const until = Number(s.data().until) - PLAN_DAYS * DAY;
    if (until > Date.now()) tx.update(sRef, { until, plan: prevPlan || s.data().plan });
    else tx.delete(sRef);
  });
}

app.post("/api/pay/cancel", authed, limit("cancel", 4, 60000), async (req, res) => {
  const useRef = db.doc(`refundUses/${req.uid}`);
  try {
    const list = await db.collection("payments").where("uid", "==", req.uid).get();
    const last = list.docs.filter(d => !d.data().revoked).sort((a, b) => b.data().ts - a.data().ts)[0];
    if (!last || Date.now() - last.data().ts > REFUND_DAYS * DAY)
      return res.status(400).json({ error: `Refund is only available within ${REFUND_DAYS} days of payment. Your plan stays on until it ends.` });
    // lock: do baar click ya baar-baar buy+refund na ho
    const locked = await db.runTransaction(async tx => {
      if ((await tx.get(useRef)).exists) return false;
      tx.set(useRef, { paymentId: last.id, ts: Date.now() });
      return true;
    });
    if (!locked) return res.status(409).json({ error: "You have already used your one-time refund" });
    try { await rz(`/payments/${last.id}/refund`, { method: "POST", body: "{}" }); }
    catch (e) { await useRef.delete(); throw e; }
    await revokePayment(last.id);
    res.json({ ok: true });
  } catch (e) { console.error("cancel", e.message); res.status(500).json({ error: "Could not refund, please contact support" }); }
});

/* ---------- promo: Premium (Rs 49) ke features, bina payment ---------- */
app.post("/api/promo/redeem", authed, limit("promo", 6, 60000), async (req, res) => {
  const code = String(req.body?.code || "").trim().toUpperCase();
  const promo = /^[A-Z0-9_-]{3,30}$/.test(code) && PROMOS.get(code);
  if (!promo) return res.status(400).json({ error: "Invalid promo code" });
  try {
    const out = await db.runTransaction(async tx => {
      const useRef = db.doc(`promoUses/${code}_${req.uid}`);
      const cntRef = db.doc(`promoCounts/${code}`);
      const sRef = db.doc(`subs/${req.uid}`);
      const [u, c, s] = await Promise.all([tx.get(useRef), tx.get(cntRef), tx.get(sRef)]);
      if (u.exists) return { err: [409, "You already used this code"] };
      const used = c.exists ? Number(c.data().n) || 0 : 0;
      if (promo.max && used >= promo.max) return { err: [410, "This code has reached its limit"] };
      const now = Date.now(), cur = s.exists ? s.data() : null;
      if (cur && Number(cur.until) > now && !cur.gift && cur.plan === "premium")
        return { err: [409, "You already have an active Premium plan"] };
      const rec = { plan: "premium", until: now + promo.days * DAY, gift: true, grantedAt: now, promo: code };
      tx.set(useRef, { uid: req.uid, ts: now });
      tx.set(cntRef, { n: used + 1 });
      tx.set(sRef, rec);
      return { rec };
    });
    if (out.err) return res.status(out.err[0]).json({ error: out.err[1] });
    res.json({ ok: true, plan: out.rec.plan, until: out.rec.until });
  } catch (e) { console.error("promo", e.code, e.message, "| details:", e.details || "-", "| db:", dbId, "|", (e.stack || "").split("\n").slice(0, 4).join(" / ")); res.status(500).json({ error: "Server error, try again" }); }
});

/* ---------- payment: order banao -> checkout -> verify ---------- */
app.post("/api/pay/create-order", authed, limit("order", 10, 60000), async (req, res) => {
  const plan = req.body?.plan;
  if (!PLANS[plan]) return res.status(400).json({ error: "Unknown plan" });
  try {
    const o = await rz("/orders", {
      method: "POST",
      body: JSON.stringify({
        amount: PLANS[plan].price * 100, currency: "INR",
        receipt: `${req.uid.slice(0, 12)}_${Date.now()}`.slice(0, 40),
        notes: { uid: req.uid, plan },
      }),
    });
    res.json({ orderId: o.id, amount: o.amount, currency: o.currency, keyId: RAZORPAY_KEY_ID });
  } catch (e) { console.error("order", e.message); res.status(500).json({ error: "Could not start payment" }); }
});

app.post("/api/pay/verify", authed, limit("verify", 10, 60000), async (req, res) => {
  const { orderId, paymentId, signature } = req.body || {};
  if (![orderId, paymentId, signature].every(x => typeof x === "string" && /^\w+$/.test(x)))
    return res.status(400).json({ error: "Bad request" });
  try {
    const want = crypto.createHmac("sha256", RAZORPAY_KEY_SECRET || "").update(orderId + "|" + paymentId).digest("hex");
    if (!safeEq(signature, want)) return res.status(400).json({ error: "Payment signature invalid" });
    const [order, pay] = await Promise.all([rz("/orders/" + orderId), rz("/payments/" + paymentId)]);
    const plan = order.notes?.plan;
    if (order.notes?.uid !== req.uid || !PLANS[plan] || pay.order_id !== orderId
        || pay.status !== "captured" || pay.amount !== PLANS[plan].price * 100)
      return res.status(400).json({ error: "Payment does not match" });
    const rec = await applyPayment(req.uid, plan, paymentId);
    res.json({ ok: true, plan, until: rec?.until });
  } catch (e) { console.error("verify", e.message); res.status(500).json({ error: "Could not verify, contact support with your payment id" }); }
});

mountAuth(app, { admin, limit });
mountStorage(app, { db, authed, limit, origins });
mountRealtime(app, { db, limit, verify: t => admin.auth().verifyIdToken(t) });

const ownDb = await mountDb(app, { db, authed, limit, origins, verify: t => admin.auth().verifyIdToken(t) });

mountAuthErrors(app);

ownDb.attach(app.listen(PORT, () => console.log("Gyaan backend on " + PORT)));
