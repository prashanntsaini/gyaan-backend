// Access rules (purane firestore.rules ka server version). Jo yahan allow nahi, wo band hai.
// can(uid, action, path, cur, next): action = read | create | update | delete. next = likhne ke baad ka doc.
export function makeRules(db) {
  const get = p => db.read(p);
  const isAdmin = uid => !!uid && !!get(`admins/${uid}`);
  const str = (v, max, min = 0) => typeof v === "string" && v.length >= min && v.length <= max;
  const num = v => typeof v === "number" && Number.isFinite(v);
  const arr = Array.isArray;
  const eq = (a, b) => JSON.stringify(a) === JSON.stringify(b);
  const changed = (a = {}, b = {}) => [...new Set([...Object.keys(a), ...Object.keys(b)])].filter(k => !eq(a[k], b[k]));
  const only = (keys, allowed) => keys.every(k => allowed.includes(k));
  const isPrivate = u => get(`profiles/${u}`)?.isPrivate === true;
  const follows = (a, b) => get(`follows/${a}_${b}`)?.status === "accepted";
  const blocked = p => arr(p) && !!(get(`blocks/${p[0]}_${p[1]}`) || get(`blocks/${p[1]}_${p[0]}`));
  const dmAllowed = (to, from) => {
    const p = get(`profiles/${to}`);
    if (!p) return true;
    const dm = p.dm ?? "followers";
    return dm === "all" || (dm === "followers" && follows(to, from));
  };
  const people = cid => get(`chats/${cid}`)?.participants || [];
  const UNAME = /^[a-z0-9_.]{3,20}$/, GROUP = /^g_[0-9a-f]{20}$/, KIND = ["audio", "video"];

  const collections = {
    materials: adminWrites, tests: adminWrites, images: adminWrites, subs: adminWrites,
    settings: c => c.action === "read" || isAdmin(c.uid),

    results: ({ uid, action, cur, next }) =>
      action === "create" ? next.uid === uid
      : action === "update" ? isAdmin(uid)
      : isAdmin(uid) || !cur || cur.uid === uid,

    scores: ({ uid, id, action, cur, next }) => {
      if (action === "read") return true;
      if (action === "delete") return isAdmin(uid) || cur?.uid === uid;
      return next.uid === uid && id === `${next.testId}_${uid}` && num(next.score) && num(next.total) && num(next.percent)
        && next.total > 0 && next.total <= 1000 && next.score >= 0 && next.score <= next.total
        && next.percent >= 0 && next.percent <= 100;
    },

    admins: ({ uid, id, action }) => action === "read" && uid === id,

    subRequests: ({ uid, id, action, next }) => {
      if (action === "read") return uid === id || isAdmin(uid);
      if (action === "delete") return uid === id || isAdmin(uid);
      return uid === id && only(Object.keys(next), ["uid", "name", "email", "plan", "note", "status", "ts", "updatedAt"])
        && next.uid === uid && ["basic", "plus", "premium"].includes(next.plan) && next.status === "pending"
        && String(next.note ?? "").length <= 120;
    },

    profiles: ({ uid, id, action, next }) => {
      if (action === "read") return true;
      if (action === "delete") return uid === id || isAdmin(uid);
      return isAdmin(uid) || (uid === id
        && only(Object.keys(next), ["name", "nameLc", "avatar", "isPrivate", "hideRank", "dm", "code", "username", "unameLog", "updatedAt"])
        && str(next.name, 40, 1) && typeof next.avatar === "string" && next.avatar.length < 40000
        && String(next.code ?? "").length <= 8 && (next.unameLog ?? []).length <= 5
        && (!("username" in next) || UNAME.test(next.username)) && ["all", "followers", "none"].includes(next.dm));
    },

    usernames: ({ uid, id, action, cur, next }) =>
      action === "read" ? true
      : action === "create" ? next.uid === uid && UNAME.test(id) && only(Object.keys(next), ["uid", "updatedAt"])
      : (cur?.uid === uid && (action === "delete" || next.uid === uid)) || isAdmin(uid),

    profileStats: ({ uid, id, action, cur, next }) => {
      if (action === "read") return !cur || uid === id || cur.shown === true || follows(uid, id);
      if (action === "delete") return uid === id || isAdmin(uid);
      return isAdmin(uid) || (uid === id && next.uid === uid && (!("bio" in next) || str(next.bio, 160)));
    },

    follows: ({ uid, id, action, cur, next }) => {
      if (action === "read") return !cur || cur.follower === uid || cur.target === uid
        || (cur.status === "accepted" && (cur.targetPrivate === false || follows(uid, cur.target)));
      if (action === "create") {
        const t = next.target;
        return next.follower === uid && typeof t === "string" && t !== uid && id === `${uid}_${t}`
          && !get(`blocks/${t}_${uid}`) && next.targetPrivate === isPrivate(t) && next.followerPrivate === isPrivate(uid)
          && next.status === (isPrivate(t) ? "pending" : "accepted");
      }
      if (action === "delete") return cur?.follower === uid || cur?.target === uid;
      const keys = changed(cur, next);
      return (cur.target === uid && only(keys, ["status", "targetPrivate", "updatedAt"]) && next.status === "accepted")
        || (cur.follower === uid && only(keys, ["followerPrivate", "updatedAt"]));
    },

    blocks: ({ uid, id, action, cur, next }) =>
      action === "create" ? next.blocker === uid && id === `${uid}_${next.blocked}`
      : action === "update" ? false
      : !cur || cur.blocker === uid,

    chats: ({ uid, id, action, cur, next }) => {
      if (action === "read") return !cur || !!cur.participants?.includes(uid);
      if (action === "delete") return false;
      const p = next.participants;
      if (!arr(p)) return false;
      if (action === "create") {
        if (!p.includes(uid)) return false;
        if (next.group !== true) return p.length === 2 && p[0] < p[1] && id === `${p[0]}_${p[1]}` && !blocked(p);
        return GROUP.test(id) && p.length >= 3 && p.length <= 30 && eq(next.admins, [uid])
          && next.createdBy === uid && str(next.name, 40, 1);
      }
      if (!cur.participants.includes(uid) || next.group !== cur.group || next.createdBy !== cur.createdBy) return false;
      const group = cur.group === true, admins = next.admins || [];
      // 1) koi bhi member: last message / seen
      if (eq(p, cur.participants) && eq(admins, cur.admins || []) && (next.name ?? "") === (cur.name ?? "")
        && (group || !blocked(p))) return true;
      if (!group) return false;
      // 2) group admin: rename, add / remove, admins
      if (cur.admins.includes(uid) && p.length >= 1 && p.length <= 30 && admins.length >= 1
        && only(admins, p) && str(next.name, 40, 1)) return true;
      // 3) group chhodna
      return !p.includes(uid) && p.length === cur.participants.length - 1 && only(p, cur.participants)
        && next.name === cur.name && (eq(admins, cur.admins) || (cur.admins.includes(uid) && admins.length >= 1 && only(admins, p)));
    },

    calls: ({ uid, action, cur, next }) => {
      if (action === "create") {
        const p = next.participants;
        return next.caller === uid && typeof next.callee === "string" && next.callee !== uid && arr(p) && p.length === 2
          && p.includes(uid) && p.includes(next.callee) && KIND.includes(next.type) && !blocked(p) && dmAllowed(next.callee, uid);
      }
      if (!cur) return action === "read";
      const mine = cur.caller === uid || cur.callee === uid;
      return action === "update" ? mine && next.caller === cur.caller && next.callee === cur.callee : mine;
    },

    presence: ({ uid, id, action, next }) =>
      action === "read" ? true
      : action === "delete" ? uid === id
      : uid === id && only(Object.keys(next), ["t", "hide", "updatedAt"]) && num(next.t) && typeof next.hide === "boolean",

    groupCalls: ({ uid, id, action, cur, next }) => {
      const parts = people(id);
      if (action === "create") return GROUP.test(id) && parts.includes(uid) && next.startedBy === uid
        && KIND.includes(next.type) && eq(next.allowed, parts);
      if (!cur) return action === "read";
      if (!cur.allowed?.includes(uid)) return false;
      return action !== "update" || eq(next.allowed, cur.allowed) || (parts.includes(uid) && eq(next.allowed, parts));
    },

    callInvites: ({ uid, action, cur, next }) => {
      if (action === "create") return next.from === uid && typeof next.to === "string" && typeof next.gid === "string"
        && KIND.includes(next.type) && people(next.gid).includes(uid) && people(next.gid).includes(next.to);
      if (action === "update") return false;
      return !!cur && (cur.to === uid || cur.from === uid);
    },

    posts: ({ uid, action, cur, next }) => {
      if (action === "read") return !cur || cur.uid === uid
        || ((!isPrivate(cur.uid) || follows(uid, cur.uid)) && !get(`blocks/${cur.uid}_${uid}`));
      if (action === "create") return next.uid === uid && ["post", "reel"].includes(next.kind) && str(next.caption, 500);
      if (action === "delete") return cur?.uid === uid || isAdmin(uid);
      return cur.uid === uid && only(changed(cur, next), ["caption", "edited", "editedAt", "updatedAt"]) && str(next.caption, 500);
    },

    postFiles: ({ uid, action, cur }) => action === "read" || (action === "delete" && (cur?.by === uid || isAdmin(uid))),
    communityReports: ({ uid, action, next }) => (action === "create" && next.reporter === uid) || isAdmin(uid),
  };

  function adminWrites({ uid, action }) { return action === "read" || isAdmin(uid); }

  // sub-collections: "posts/*/likes" jaisa naam
  const nested = {
    "chats/messages": ({ uid, up, action, cur, next }) => {
      const chat = get(`chats/${up}`), member = !!chat?.participants?.includes(uid);
      if (action === "read") return member;
      if (action === "delete") return cur?.from === uid;
      if (action === "create") {
        const map = v => v == null || (typeof v === "object" && !arr(v));
        return member && next.from === uid && str(next.text, 1000) && (next.text.length > 0 || next.att != null || next.share != null)
          && map(next.att) && map(next.share) && map(next.reply)
          && (chat.group === true || (chat.participants.includes(next.to) && next.to !== uid
            && !blocked(chat.participants) && dmAllowed(next.to, uid)));
      }
      const keys = changed(cur, next);
      if (cur.from === uid && only(keys, ["text", "edited", "editedAt", "deleted", "att", "share", "reply", "fwdc", "updatedAt"])
        && str(next.text, 1000)) return true;
      if (!member || !only(keys, ["react", "updatedAt"])) return false;
      return only(changed(cur.react || {}, next.react || {}), [uid]) && str(next.react?.[uid], 8);
    },
    "chats/bg": ({ uid, up, action, next }) => {
      const p = people(up);
      if (!p.includes(uid) || action === "delete") return false;
      if (action === "read") return true;
      return next.by === uid && (!("v" in next) || str(next.v, 900000)) && (get(`chats/${up}`).group === true || !blocked(p));
    },
    "chats/files": ({ uid, up, action, cur }) =>
      action === "read" ? people(up).includes(uid) : action === "delete" && cur?.by === uid,
    "calls/callerCandidates": candidates, "calls/calleeCandidates": candidates,
    "groupCalls/members": ({ uid, up, id, action }) => {
      const allowed = !!get(`groupCalls/${up}`)?.allowed?.includes(uid);
      return action === "read" ? allowed : action === "delete" ? uid === id : uid === id && allowed;
    },
    "groupCalls/sig": ({ uid, action, cur, next }) =>
      action === "create" ? next.from === uid && typeof next.to === "string" && ["offer", "answer", "ice"].includes(next.kind)
      : action === "read" ? cur?.to === uid
      : action === "delete" && (cur?.to === uid || cur?.from === uid),
    "posts/likes": ownMarker, "posts/reposts": ownMarker,
    "notifs/items": ({ uid, up, action, next }) =>
      action === "create" ? uid !== up && next.from === uid && str(next.name, 80) && str(next.post, 100, 1) && ["like", "comment", "reply"].includes(next.type)
      : uid === up && (action === "read" || action === "delete"),
    "posts/comments": ({ uid, up, action, cur, next }) =>
      action === "read" ? true
      : action === "create" ? next.uid === uid && str(next.text, 300, 1) && !next.likes && Math.abs(Date.now() - next.ts) < 6e5
      : action === "update" ? (only(changed(cur, next), ["likes"]) && only(changed(cur.likes, next.likes), [uid]))
        || (cur.uid === uid && Date.now() - cur.ts < 9e5 && only(changed(cur, next), ["text", "edited"]) && str(next.text, 300, 1))
      : action === "delete" && (cur?.uid === uid || get(`posts/${up}`)?.uid === uid || isAdmin(uid)),
  };
  function candidates({ uid, up }) {
    const c = get(`calls/${up}`);
    return !!c && (c.caller === uid || c.callee === uid);
  }
  function ownMarker({ uid, id, action }) { return action === "read" || uid === id; }

  return function can(uid, action, path, cur = null, next = null) {
    const s = path.split("/");
    if (!uid) return action === "read" && s[0] === "settings" && s.length === 2;   // login se pehle
    if (s[0] === "users") return uid === s[1];
    const c = { uid, action, cur, next, id: s.at(-1), up: s[1] };
    if (s.length === 2) return !!collections[s[0]]?.(c);
    if (s.length === 4) return !!nested[`${s[0]}/${s[2]}`]?.(c);
    return false;
  };
}
