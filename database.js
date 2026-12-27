// PostgreSQL par document store. server/storage/realtime isi ke through data padhte-likhte hain.
import pg from "pg";

export async function openDb(url) {
  const pool = new pg.Pool({ connectionString: url });
  pool.on("error", e => console.error("postgres", e.message));
  await pool.query(`create table if not exists docs(path text primary key, col text not null, grp text not null, data jsonb not null);
    create index if not exists docs_col on docs(col); create index if not exists docs_grp on docs(grp);`);
  const listeners = new Set();

  const snap = (ref, row) => ({ id: ref.id, ref, exists: !!row, data: () => row?.data });
  const read = async (q, ref) => snap(ref, (await q.query("select data from docs where path=$1", [ref.path])).rows[0]);

  // set / update / delete: transaction ke andar chalta hai
  async function write(q, [op, ref, data, opts]) {
    if (op === "delete") { await q.query("delete from docs where path=$1", [ref.path]); return; }
    const merge = op === "update" || opts?.merge;
    const r = await q.query(
      op === "update" ? "update docs set data = data || $2::jsonb where path=$1"
        : `insert into docs(path,col,grp,data) values($1,$3,$4,$2::jsonb) on conflict(path) do update set data = ${merge ? "docs.data || excluded.data" : "excluded.data"}`,
      op === "update" ? [ref.path, JSON.stringify(data)] : [ref.path, JSON.stringify(data), ref.parent.path, ref.parent.id]);
    if (!r.rowCount) throw new Error("No document to update: " + ref.path);
  }

  async function runTransaction(fn) {
    for (let attempt = 0; ; attempt++) {
      const client = await pool.connect(), ops = [];
      try {
        await client.query("begin isolation level serializable");
        const add = op => (ref, data, opts) => { ops.push([op, ref, data, opts]); };
        const out = await fn({ get: ref => read(client, ref), set: add("set"), update: add("update"), delete: add("delete") });
        for (const o of ops) await write(client, o);
        await client.query("commit");
        ops.forEach(o => emit(o[1], o[0]));
        return out;
      } catch (e) {
        await client.query("rollback").catch(() => {});
        if (!["40001", "40P01"].includes(e.code) || attempt >= 4) throw e;
      } finally { client.release(); }
    }
  }
  const single = op => (ref, data, opts) => runTransaction(async tx => tx[op](ref, data, opts));

  function doc(path) {
    const parts = path.split("/"), ref = { path, id: parts.at(-1) };
    Object.defineProperty(ref, "parent", { get: () => collection(parts.slice(0, -1).join("/")) });
    ref.collection = name => collection(`${path}/${name}`);
    ref.get = () => read(pool, ref);
    ref.set = (d, o) => single("set")(ref, d, o);
    ref.update = d => single("update")(ref, d);
    ref.delete = () => single("delete")(ref);
    ref.onSnapshot = (ok, fail = console.error) => {
      let chain = Promise.resolve();
      const run = () => { chain = chain.then(async () => ok(await ref.get())).catch(fail); };
      const l = changed => { if (changed.path === path) run(); };
      listeners.add(l); run();
      return () => listeners.delete(l);
    };
    return ref;
  }

  function query(spec) {
    const next = extra => query({ ...spec, ...extra });
    const build = (select, onlyPath) => {
      const args = [spec.value], p = v => "$" + args.push(v);
      let sql = `select ${select} from docs where ${spec.field}=$1`;
      if (onlyPath) sql += ` and path=${p(onlyPath)}`;
      for (const [f, op, v] of spec.where) {
        if (!["==", ">", "<", ">=", "<="].includes(op)) throw new Error("bad operator " + op);
        sql += ` and data->${p(f)}::text ${op === "==" ? "=" : op} ${p(JSON.stringify(v instanceof Date ? v.getTime() : v))}::jsonb`;
      }
      if (spec.after) sql += ` and path > ${p(spec.value + "/" + spec.after)}`;
      if (spec.order) {
        const [f, dir] = spec.order;
        sql += f === "__name__" ? " order by path" : ` order by data->${p(f)}::text ${dir === "desc" ? "desc" : "asc"} nulls last`;
      }
      if (spec.max) sql += ` limit ${p(spec.max)}`;
      return [sql, args];
    };
    const toDoc = r => snap(doc(r.path), r);
    const get = async () => ({ docs: (await pool.query(...build("path,data"))).rows.map(toDoc) });
    return {
      where: (f, op, v) => next({ where: [...spec.where, [f, op, v]] }),
      orderBy: (f, dir) => next({ order: [f, dir] }),
      limit: max => next({ max }),
      startAfter: after => next({ after }),
      get,
      count: () => ({ get: async () => { const n = (await get()).docs.length; return { data: () => ({ count: n }) }; } }),
      onSnapshot(ok, fail = console.error) {
        let chain = Promise.resolve();
        const run = changed => { chain = chain.then(async () => {
          const all = await get();
          let changes = all.docs.map(d => ({ type: "added", doc: d }));
          if (changed) changes = all.docs.filter(d => d.ref.path === changed.path).map(d => ({ type: "modified", doc: d }));
          ok({ docs: all.docs, docChanges: () => changes });
        }).catch(fail); };
        const l = ref => { if (ref.parent[spec.field === "col" ? "path" : "id"] === spec.value) run(ref); };
        listeners.add(l); run();
        return () => listeners.delete(l);
      },
    };
  }
  function emit(ref) { listeners.forEach(l => l(ref)); }

  function collection(path) {
    const parts = path.split("/");
    const c = query({ field: "col", value: path, where: [] });
    c.path = path; c.id = parts.at(-1);
    Object.defineProperty(c, "parent", { get: () => (parts.length > 1 ? doc(parts.slice(0, -1).join("/")) : null) });
    c.doc = id => doc(`${path}/${id}`);
    return c;
  }

  return {
    doc, collection, runTransaction,
    collectionGroup: name => query({ field: "grp", value: name, where: [] }),
    getAll: (...refs) => Promise.all(refs.map(r => r.get())),
  };
}
