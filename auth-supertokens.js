// SuperTokens login. Data abhi Firestore mai hai, isliye SuperTokens session ke badle Firebase custom token milta hai.
// Purane user ka UID wahi rehta hai; naye user ko bhi Firebase jaisa UID milta hai (bina "-", chat keys ke liye zaroori).
import crypto from "node:crypto";
import supertokens, { RecipeUserId } from "supertokens-node";
import Session from "supertokens-node/recipe/session";
import EmailPassword from "supertokens-node/recipe/emailpassword";
import ThirdParty from "supertokens-node/recipe/thirdparty";
import { middleware, errorHandler } from "supertokens-node/framework/express";
import { verifySession } from "supertokens-node/recipe/session/framework/express";

export const authEnabled = !!process.env.SUPERTOKENS_CONNECTION_URI;
const ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";
const newUid = () => Array.from({ length: 28 }, () => ALPHABET[crypto.randomInt(ALPHABET.length)]).join("");
const EXISTS = "This email already has an account. Please sign in with your old method.";

export function initAuth({ admin, origins }) {
  if (!authEnabled) return false;
  const { SUPERTOKENS_CONNECTION_URI, SUPERTOKENS_API_KEY, GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET, API_URL, RENDER_EXTERNAL_URL, PORT = 3000 } = process.env;
  if (!origins.length) throw new Error("SITE_ORIGINS is required for SuperTokens");

  const firebaseUser = email => admin.auth().getUserByEmail(email)
    .catch(e => { if (e.code === "auth/user-not-found") return null; throw e; });

  // SuperTokens user ko hamara UID do; fail ho to adhoora account hata do
  async function attachUid(result, uid) {
    try {
      const m = await supertokens.createUserIdMapping({ superTokensUserId: result.user.id, externalUserId: uid });
      if (m.status !== "OK") throw new Error("uid mapping: " + m.status);
    } catch (e) { await supertokens.deleteUser(result.user.id); throw e; }
    return { ...result, user: await supertokens.getUser(uid), recipeUserId: new RecipeUserId(uid) };
  }

  const recipes = [
    EmailPassword.init({ override: {
      functions: o => ({ ...o, signUp: async input => {
        const r = await o.signUp(input);
        return r.status === "OK" ? attachUid(r, newUid()) : r;
      } }),
      // Firebase mai pehle se email hai to naya khali account mat banao
      apis: o => ({ ...o, signUpPOST: async input => {
        const email = input.formFields.find(f => f.id === "email")?.value;
        if (await firebaseUser(email)) return { status: "GENERAL_ERROR", message: EXISTS };
        return o.signUpPOST(input);
      } }),
    } }),
    Session.init(),
  ];

  if (GOOGLE_CLIENT_ID && GOOGLE_CLIENT_SECRET) recipes.push(ThirdParty.init({
    signInAndUpFeature: { providers: [{ config: { thirdPartyId: "google",
      clients: [{ clientId: GOOGLE_CLIENT_ID, clientSecret: GOOGLE_CLIENT_SECRET }] } }] },
    override: { functions: o => ({ ...o, signInUp: async input => {
      const verified = input.isVerified;
      const old = verified ? await firebaseUser(input.email) : null;
      const r = await o.signInUp(input);
      if (r.status !== "OK" || !r.createdNewRecipeUser) return r;
      // Sirf bharosemand purane account se jodo (warna koi doosre ka account le sakta hai)
      const trusted = old && (old.emailVerified || old.providerData.some(p => p.providerId === "google.com"));
      if (!verified || (old && !trusted)) {
        await supertokens.deleteUser(r.user.id);
        return { status: "SIGN_IN_UP_NOT_ALLOWED", reason: EXISTS };
      }
      return attachUid(r, old ? old.uid : newUid());
    } }) },
  }));

  supertokens.init({
    framework: "express",
    supertokens: { connectionURI: SUPERTOKENS_CONNECTION_URI, apiKey: SUPERTOKENS_API_KEY || undefined },
    appInfo: {
      appName: "Gyaan Hub",
      apiDomain: API_URL || RENDER_EXTERNAL_URL || `http://localhost:${PORT}`,
      websiteDomain: origins[0],
      apiBasePath: "/auth",
    },
    recipeList: recipes,
  });
  return true;
}

export const authCorsHeaders = () => authEnabled ? supertokens.getAllCORSHeaders() : [];

export function mountAuth(app, { admin, limit }) {
  if (!authEnabled) { console.warn("SuperTokens env missing: new login is off"); return; }
  const tries = limit("login", 10, 60000);
  app.use((req, res, next) =>
    req.method === "POST" && /^\/auth\/(?:[\w-]+\/)?(signin|signup|signinup|user\/password\/reset)/.test(req.path)
      ? tries(req, res, next) : next());
  app.use(middleware());

  // SuperTokens login ho gaya -> website isse Firebase mai signInWithCustomToken karegi
  app.post("/api/auth/firebase-token", verifySession(), async (req, res) => {
    try {
      const uid = req.session.getUserId();
      if (!/^[A-Za-z0-9]{1,128}$/.test(uid)) return res.status(409).json({ error: "Account not set up, contact support" });
      let user = await admin.auth().getUser(uid).catch(e => { if (e.code === "auth/user-not-found") return null; throw e; });
      if (user?.disabled) return res.status(403).json({ error: "Account disabled" });
      if (!user) {
        const st = await supertokens.getUser(uid);
        // Google se aaya email pehle se verified hai, warna verify.html par atak jata
        const emailVerified = !!st?.loginMethods.some(m => m.thirdParty && m.verified);
        user = await admin.auth().createUser({ uid, email: st?.emails[0], emailVerified });
      }
      res.json({ token: await admin.auth().createCustomToken(uid) });
    } catch (e) { console.error("firebase-token", e.code, e.message); res.status(500).json({ error: "Login failed, try again" }); }
  });
}

export const mountAuthErrors = app => { if (authEnabled) app.use(errorHandler()); };
