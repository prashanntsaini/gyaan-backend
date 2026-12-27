// Login ke baad ke account kaam (SuperTokens).
import express from "express";
import supertokens from "supertokens-node";
import Session from "supertokens-node/recipe/session";
import EmailPassword from "supertokens-node/recipe/emailpassword";

const fail = (status, code, message) => Object.assign(new Error(message), { status, code });

export function mountAccount(app, { authed, limit }) {
  const route = fn => async (req, res) => {
    try { res.json(await fn(req)); }
    catch (e) {
      if (!e.status) console.error("account", e.message);
      res.status(e.status || 500).json({ error: e.status ? e.message : "Server error, try again", code: e.code || "internal" });
    }
  };
  async function load(uid) {
    const user = await supertokens.getUser(uid);
    if (!user) throw fail(401, "unauthenticated", "Please sign in again");
    const password = user.loginMethods.find(m => m.recipeId === "emailpassword");
    return { user, password };
  }
  // password wale account mai pehle purana password
  async function confirm(uid, current) {
    const a = await load(uid);
    if (a.password) {
      const r = await EmailPassword.verifyCredentials("public", a.password.email, String(current || ""));
      if (r.status !== "OK") throw fail(403, "auth/wrong-password", "Incorrect password.");
    }
    return a;
  }
  const json = express.json({ limit: "2kb" });

  app.get("/api/me", authed, route(async req => {
    const { user } = await load(req.uid);
    return { uid: req.uid, email: user.emails[0] || "", created: user.timeJoined,
      providers: user.loginMethods.map(m => (m.recipeId === "thirdparty" ? "google.com" : "password")) };
  }));

  app.post("/api/account/update", authed, limit("account", 6, 60000), json, route(async req => {
    const { current, password, email } = req.body || {};
    const a = await confirm(req.uid, current);
    if (!a.password) throw fail(400, "auth/operation-not-allowed", "This account signs in with Google.");
    const change = { recipeUserId: a.password.recipeUserId };
    if (password) change.password = String(password);
    if (email) change.email = String(email).trim().toLowerCase();
    const r = await EmailPassword.updateEmailOrPassword(change);
    if (r.status === "EMAIL_ALREADY_EXISTS_ERROR") throw fail(409, "auth/email-already-in-use", "This email is already in use.");
    if (r.status === "PASSWORD_POLICY_VIOLATED_ERROR") throw fail(400, "auth/weak-password", r.failureReason);
    if (r.status !== "OK") throw fail(400, "auth/operation-not-allowed", "Could not update the account.");
    return { ok: true };
  }));

  app.post("/api/account/signout-all", authed, limit("account", 6, 60000), route(async req => {
    await Session.revokeAllSessionsForUser(req.uid);
    return { ok: true };
  }));

  app.post("/api/account/delete", authed, limit("account", 6, 60000), json, route(async req => {
    await confirm(req.uid, req.body?.current);
    await Session.revokeAllSessionsForUser(req.uid);
    await supertokens.deleteUser(req.uid);
    return { ok: true };
  }));
}
