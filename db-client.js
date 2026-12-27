/* Website folder mai daalo. Writes -> main server, reads/WebSocket -> replica (ho to), fail ho to agla. */
import { currentUser } from "./auth.js?v=45";

const WRITE = "https://gyaan-backend-zk65.onrender.com";
const READS = [WRITE];          // replica ho to yahan uske address likho

const headers = async extra => ({ Authorization: "Bearer " + await currentUser().getIdToken(), ...extra });
const shuffled = () => [...READS].sort(() => Math.random() - 0.5);

let tag = "", cache = null;
export async function getFeed() {
  for (const base of shuffled()) {
    try {
      const r = await fetch(base + "/api/db/feed", { cache: "no-store", headers: await headers(tag ? { "If-None-Match": tag } : {}) });
      if (r.status === 304) return cache;
      if (!r.ok) continue;
      tag = r.headers.get("ETag") || ""; return (cache = await r.json());
    } catch { /* agla server */ }
  }
  return cache;
}

export async function post(path, body) {     // "/api/db/posts" | "/api/db/like" | "/api/db/comment" | "/chat/send"
  const r = await fetch(WRITE + path, { method: "POST", headers: await headers({ "Content-Type": "application/json" }), body: JSON.stringify(body) });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(j.error || "Something went wrong");
  return j;
}

let ws = null;
export async function openChat(cid, onEvent) {   // chat screen khulne par hi bulao
  closeChat();
  const token = await currentUser().getIdToken();
  const s = (ws = new WebSocket(shuffled()[0].replace(/^http/, "ws") + "/ws"));
  s.onopen = () => s.send(JSON.stringify({ token, cid }));
  s.onmessage = e => onEvent(JSON.parse(e.data));
  s.onclose = () => { if (ws === s) ws = null; };
}
export const typing = () => ws?.readyState === 1 && ws.send(JSON.stringify({ t: "typing" }));
export function closeChat() { ws?.close(1000); ws = null; }
document.addEventListener("visibilitychange", () => document.hidden && closeChat());
