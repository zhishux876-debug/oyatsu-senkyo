/**
 * テスト用の Upstash REST モック。
 * tally.mjs が叩く POST {REST_URL}/pipeline を横取りして、
 * 使っているコマンド（SET/EX, GETDEL, HINCRBY, HGETALL, INCR, EXPIRE）だけを再現する。
 * 期限切れは now() を差し替えて試験できるようにしてある。
 */
export function createFakeUpstash({ url = "http://fake-upstash" } = {}) {
  const store = new Map();      // key -> { value, expiresAt|null }
  const hashes = new Map();     // key -> Map(field -> number)
  let clock = () => Date.now();

  const alive = (k) => {
    const e = store.get(k);
    if (!e) return null;
    if (e.expiresAt != null && clock() >= e.expiresAt) { store.delete(k); return null; }
    return e;
  };

  function run(cmd) {
    const [op, ...args] = cmd.map((x) => (typeof x === "number" ? String(x) : x));
    switch (String(op).toUpperCase()) {
      case "SET": {
        const [k, v, ...rest] = args;
        const exIdx = rest.findIndex((r) => String(r).toUpperCase() === "EX");
        const ttl = exIdx >= 0 ? Number(rest[exIdx + 1]) : null;
        store.set(k, { value: v, expiresAt: ttl ? clock() + ttl * 1000 : null });
        return "OK";
      }
      case "GET": {
        const e = alive(args[0]);
        return e ? e.value : null;
      }
      case "GETDEL": {
        const e = alive(args[0]);
        store.delete(args[0]);
        return e ? e.value : null;
      }
      case "INCR": {
        const e = alive(args[0]);
        const n = (e ? Number(e.value) : 0) + 1;
        store.set(args[0], { value: String(n), expiresAt: e ? e.expiresAt : null });
        return n;
      }
      case "EXPIRE": {
        const e = alive(args[0]);
        if (e) e.expiresAt = clock() + Number(args[1]) * 1000;
        return e ? 1 : 0;
      }
      case "HINCRBY": {
        const [k, f, by] = args;
        if (!hashes.has(k)) hashes.set(k, new Map());
        const h = hashes.get(k);
        const n = (h.get(f) || 0) + Number(by);
        h.set(f, n);
        return n;
      }
      case "HGETALL": {
        const h = hashes.get(args[0]);
        if (!h) return [];
        const out = [];
        for (const [f, v] of h) out.push(f, String(v));
        return out;
      }
      default:
        throw new Error("fake-upstash: 未対応のコマンド " + op);
    }
  }

  const fetchImpl = async (target, init) => {
    if (!String(target).startsWith(url)) throw new Error("想定外の宛先: " + target);
    const cmds = JSON.parse(init.body);
    const results = cmds.map((c) => ({ result: run(c) }));
    return new Response(JSON.stringify(results), {
      status: 200, headers: { "content-type": "application/json" },
    });
  };

  return {
    url,
    fetch: fetchImpl,
    hash: (k) => Object.fromEntries(hashes.get(k) || new Map()),
    keys: () => [...store.keys()],
    setClock: (fn) => { clock = fn; },
    reset: () => { store.clear(); hashes.clear(); clock = () => Date.now(); },
  };
}
