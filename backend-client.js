/* Website ke folder mai daalo. Settings > Subscription ke buttons se in functions ko bulao.
   API_URL mai apna Render address daalo (end mai / nahi). */
import { currentUser } from "./auth.js?v=37";

const API_URL = "https://gyaan-backend-zk65.onrender.com";   // <- deploy ke baad apna Render address yahan daalo
export const backendReady = !API_URL.includes("YOUR-APP");

async function call(path, body) {
  const u = currentUser();
  if (!u) throw new Error("Please sign in first");
  const r = await fetch(API_URL + path, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: "Bearer " + await u.getIdToken() },
    body: JSON.stringify(body || {}),
  });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(j.error || "Something went wrong");
  return j;
}

// pehli request par Render ko jaagne mai ~1 minute lag sakta hai; page khulte hi chupchap jaga do
export const wakeBackend = () => !backendReady ? 0 : fetch(API_URL + "/api/health").catch(() => {});

export const redeemPromo = code => call("/api/promo/redeem", { code });   // -> {ok, plan, until}

function loadCheckout() {
  return new Promise((ok, no) => {
    if (window.Razorpay) return ok();
    const s = document.createElement("script");
    s.src = "https://checkout.razorpay.com/v1/checkout.js";
    s.onload = ok; s.onerror = () => no(new Error("Could not load payment window"));
    document.head.appendChild(s);
  });
}

// plan: "basic" | "plus" | "premium". Payment ho jaye to {ok, plan, until} deta hai.
export async function payForPlan(plan) {
  const [order] = await Promise.all([call("/api/pay/create-order", { plan }), loadCheckout()]);
  const u = currentUser();
  return new Promise((resolve, reject) => {
    const rzp = new window.Razorpay({
      key: order.keyId, order_id: order.orderId, amount: order.amount, currency: order.currency,
      name: "Gyaan Hub", description: plan + " plan (30 days)",
      prefill: { email: u.email || "" },
      handler: async r => {
        try { resolve(await call("/api/pay/verify", { orderId: r.razorpay_order_id, paymentId: r.razorpay_payment_id, signature: r.razorpay_signature })); }
        catch (e) { reject(e); }
      },
      modal: { ondismiss: () => reject(new Error("Payment cancelled")) },
    });
    rzp.open();
  });
}
