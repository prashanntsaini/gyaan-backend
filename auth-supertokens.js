// Login sirf SuperTokens se: email+password aur Google.
import crypto from "node:crypto";
import supertokens from "supertokens-node";
import Session from "supertokens-node/recipe/session";
import EmailPassword from "supertokens-node/recipe/emailpassword";
import ThirdParty from "supertokens-node/recipe/thirdparty";
import { middleware, errorHandler } from "supertokens-node/framework/express";

const ABC = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";
const newUid = () => Array.from({ length: 28 }, () => ABC[crypto.randomInt(ABC.length)]).join("");

// uid mai "-" nahi hona chahiye (chat id "uidA_uidB" banti hai), isliye apna uid
async function attachUid(result) {
  const uid = newUid();
  try {
    const m = await supertokens.createUserIdMapping({ superTokensUserId: result.user.id, externalUserId: uid });
    if (m.status !== "OK") throw new Error("uid mapping: " + m.status);
  } catch (e) { await supertokens.deleteUser(result.user.id); throw e; }
  return { ...result, user: await supertokens.getUser(uid), recipeUserId: supertokens.convertToRecipeUserId(uid) };
}

export function initAuth({ origins }) {
  const { SUPERTOKENS_CONNECTION_URI, SUPERTOKENS_API_KEY, GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET, API_URL, RENDER_EXTERNAL_URL, PORT = 3000 } = process.env;
  if (!SUPERTOKENS_CONNECTION_URI || !origins.length) throw new Error("SUPERTOKENS_CONNECTION_URI and SITE_ORIGINS are required");
  const recipes = [
    EmailPassword.init({
      // reset link website ke reset.html par khule
      emailDelivery: { override: o => ({ ...o, sendEmail: input => o.sendEmail({ ...input,
        passwordResetLink: `${origins[0]}/reset.html?${input.passwordResetLink.split("?")[1]}` }) }) },
      override: { functions: o => ({ ...o, signUp: async input => {
      const r = await o.signUp(input);
      return r.status === "OK" ? attachUid(r) : r;
    } }) },
    }),
    Session.init(),
  ];
  if (GOOGLE_CLIENT_ID && GOOGLE_CLIENT_SECRET) recipes.push(ThirdParty.init({
    signInAndUpFeature: { providers: [{ config: { thirdPartyId: "google",
      clients: [{ clientId: GOOGLE_CLIENT_ID, clientSecret: GOOGLE_CLIENT_SECRET }] } }] },
    override: { functions: o => ({ ...o, signInUp: async input => {
      const r = await o.signInUp(input);
      return r.status === "OK" && r.createdNewRecipeUser ? attachUid(r) : r;
    } }) },
  }));
  supertokens.init({
    framework: "express",
    supertokens: { connectionURI: SUPERTOKENS_CONNECTION_URI, apiKey: SUPERTOKENS_API_KEY || undefined },
    appInfo: { appName: "Gyaan Hub", apiDomain: API_URL || RENDER_EXTERNAL_URL || `http://localhost:${PORT}`,
      websiteDomain: origins[0], apiBasePath: "/auth" },
    recipeList: recipes,
  });
}

// access token -> { uid, exp }
export async function verify(token) {
  const s = await Session.getSessionWithoutRequestResponse(token, undefined, { antiCsrfCheck: false });
  return { uid: s.getUserId(), exp: s.getAccessTokenPayload().exp };
}

export const authCorsHeaders = () => supertokens.getAllCORSHeaders();

export function mountAuth(app, { limit }) {
  const tries = limit("login", 10, 60000);
  app.use((req, res, next) =>
    req.method === "POST" && /^\/auth\/(?:[\w-]+\/)?(signin|signup|signinup|user\/password\/reset)/.test(req.path)
      ? tries(req, res, next) : next());
  app.use(middleware());
}

export const mountAuthErrors = app => app.use(errorHandler());
