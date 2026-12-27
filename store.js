// RAM database: cols[collection][id] = doc. Sirf text/JSON, media nahi.
export function createStore(maxBytes = 100 * 1024 * 1024) {
  let cols = Object.create(null), bytes = 0;
  const size = v => (v == null ? 0 : Buffer.byteLength(JSON.stringify(v)));
  const bad = k => k === "__proto__" || k === "constructor" || k === "prototype";
  const s = {
    version: 0, dirty: false,
    get: (c, id) => cols[c]?.[id] ?? null,
    all: c => Object.entries(cols[c] || {}).map(([id, d]) => ({ id, ...d })),
    bytes: () => bytes,
    set(c, id, doc) {
      if (bad(c) || bad(id)) throw new Error("bad key");
      const next = bytes - size(s.get(c, id)) + size(doc);
      if (doc != null && next > maxBytes && next > bytes) throw Object.assign(new Error("Database is full"), { status: 507 });
      cols[c] ||= Object.create(null);
      if (doc == null) delete cols[c][id]; else cols[c][id] = doc;
      bytes = next; s.version++; s.dirty = true;
      return { v: s.version, c, id, doc };
    },
    dump: () => JSON.stringify({ version: s.version, cols }),
    load(text) {
      const j = JSON.parse(text);
      cols = Object.assign(Object.create(null), j.cols);
      s.version = j.version || 0; s.dirty = false; bytes = 0;
      for (const c of Object.values(cols)) for (const d of Object.values(c)) bytes += size(d);
    },
  };
  return s;
}
