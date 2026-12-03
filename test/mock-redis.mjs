// 假的 Redis（RESP2）：够 redis 插件用的命令子集，数据放内存里。测试和 `node scripts/dev-ui.mjs redis` 共用。
// 密码 pw；账号模式：用户 ops / 密码 pw2（只能读，写命令回 NOPERM）。
import net from "node:net";

export const PASS = "pw";
export const USER = "ops";
export const USER_PASS = "pw2";

const glob = p => new RegExp("^" + p.replace(/[.+^${}()|\\]/g, "\\$&").replace(/\*/g, ".*").replace(/\?/g, ".").replace(/\[\^/g, "[^") + "$", "s");

export async function startMockRedis(opts = {}) {
  const needPass = opts.password ?? PASS;
  const dbs = Array.from({ length: 16 }, () => new Map()); // key(string) -> { type, v, exp }
  const log = []; // 收到的命令（大写命令名 + 第一个参数），测试用来断言「只读时没发过写命令」
  const clients = new Set();
  const put = (db, k, type, v, ttlMs) => dbs[db].set(k, { type, v, exp: ttlMs ? Date.now() + ttlMs : 0 });
  const live = (db, k) => {
    const e = dbs[db].get(k);
    if (!e) return null;
    if (e.exp && e.exp < Date.now()) {
      dbs[db].delete(k);
      return null;
    }
    return e;
  };

  // 数据
  put(0, "user:1", "hash", new Map([["name", "张三"], ["password", "s3cret-pass"], ["age", "18"]]));
  put(0, "user:2", "hash", new Map([["name", "李四"], ["age", "20"]]));
  put(0, "session:abc", "string", JSON.stringify({ uid: 1, token: "tok-abcdef", nested: { a: 1 } }), 3600_000);
  put(0, "config:app", "string", "db.password=hunter2\nport=8080\n");
  put(0, "counter", "string", "42");
  put(0, "queue:jobs", "list", ["job-1", "job-2", "job-3"]);
  put(0, "tags", "set", new Set(["a", "b", "c"]));
  put(0, "rank", "zset", new Map([["alice", 90], ["bob", 80], ["carol", 70]]));
  put(0, "events", "stream", [["1700000000000-0", ["type", "login", "uid", "1"]], ["1700000000001-0", ["type", "logout", "uid", "1"]]]);
  put(0, "bin:key", "string", Buffer.from([0, 1, 2, 255, 254, 65, 66]));
  for (let i = 0; i < 250; i++) put(0, "bulk:" + String(i).padStart(3, "0"), "string", "v" + i);
  put(1, "other-db-key", "string", "hello from db1");

  const server = net.createServer(sock => {
    clients.add(sock);
    sock.on("close", () => clients.delete(sock));
    let buf = Buffer.alloc(0);
    const st = { db: 0, authed: !needPass, user: "default" };
    const w = x => sock.write(x);
    const ok = () => w("+OK\r\n");
    const err = m => w("-" + m + "\r\n");
    const int = n => w(":" + n + "\r\n");
    const bulk = v => {
      if (v == null) return w("$-1\r\n");
      const b = Buffer.isBuffer(v) ? v : Buffer.from(String(v));
      w(Buffer.concat([Buffer.from("$" + b.length + "\r\n"), b, Buffer.from("\r\n")]));
    };
    const arr = list => {
      w("*" + list.length + "\r\n");
      for (const x of list) {
        if (Array.isArray(x)) arr(x);
        else if (typeof x === "number") int(x);
        else bulk(x);
      }
    };

    const exec = a => {
      const cmd = a[0].toString().toUpperCase();
      const arg = i => (a[i] == null ? "" : a[i].toString());
      const sub = arg(1).toUpperCase();
      log.push(cmd + (["CLIENT", "CONFIG", "SLOWLOG", "MEMORY", "OBJECT"].includes(cmd) ? " " + sub : "") + " " + arg(1));
      if (cmd === "AUTH") {
        if (a.length === 3) {
          if (arg(1) === USER && arg(2) === USER_PASS) { st.authed = true; st.user = USER; return ok(); }
          return err("WRONGPASS invalid username-password pair or user is disabled.");
        }
        if (!needPass) return err("ERR AUTH <password> called without any password configured for the default user. Are you sure your configuration is correct?");
        if (arg(1) === needPass) { st.authed = true; return ok(); }
        return err("WRONGPASS invalid username-password pair or user is disabled.");
      }
      if (!st.authed) return err("NOAUTH Authentication required.");
      const WRITES = ["SET", "DEL", "EXPIRE", "PERSIST", "RENAMENX", "HSET", "HDEL", "SADD", "SREM", "ZADD", "ZREM", "RPUSH", "LSET", "LREM", "FLUSHDB", "FLUSHALL"];
      if (st.user === USER && WRITES.includes(cmd)) return err("NOPERM this user has no permissions to run the '" + cmd.toLowerCase() + "' command");
      const db = dbs[st.db];
      const E = k => live(st.db, k);
      switch (cmd) {
        case "PING": return w("+PONG\r\n");
        case "SELECT": {
          const n = Number(arg(1));
          if (!Number.isInteger(n) || n < 0 || n > 15) return err("ERR DB index is out of range");
          st.db = n;
          return ok();
        }
        case "INFO": {
          const secs = {
            Server: ["redis_version:7.2.4", "redis_mode:standalone", "os:Linux 5.15 x86_64", "uptime_in_days:12"],
            Clients: ["connected_clients:" + clients.size, "blocked_clients:0"],
            Memory: ["used_memory:1048576", "used_memory_peak:2097152", "maxmemory:0", "maxmemory_policy:noeviction", "mem_fragmentation_ratio:1.10"],
            Persistence: ["rdb_last_save_time:1700000000", "rdb_last_bgsave_status:ok", "aof_enabled:0"],
            Stats: ["total_commands_processed:1000", "instantaneous_ops_per_sec:12", "keyspace_hits:90", "keyspace_misses:10", "evicted_keys:0", "expired_keys:5", "rejected_connections:0", "total_net_input_bytes:2048", "total_net_output_bytes:4096"],
            Replication: ["role:master", "connected_slaves:0"],
            Keyspace: dbs.map((m, i) => (m.size ? "db" + i + ":keys=" + m.size + ",expires=" + [...m.values()].filter(x => x.exp).length + ",avg_ttl=0" : null)).filter(Boolean),
          };
          const pick = sub && sub !== "EVERYTHING" && sub !== "ALL" ? Object.entries(secs).filter(([k]) => k.toUpperCase() === sub) : Object.entries(secs);
          return bulk(pick.map(([k, v]) => "# " + k + "\r\n" + v.join("\r\n") + "\r\n").join("\r\n"));
        }
        case "DBSIZE": return int(db.size);
        case "SCAN": {
          let cur = Number(arg(1));
          let match = "*";
          let count = 10;
          let type = "";
          for (let i = 2; i < a.length; i += 2) {
            const o = arg(i).toUpperCase();
            if (o === "MATCH") match = arg(i + 1);
            else if (o === "COUNT") count = Number(arg(i + 1));
            else if (o === "TYPE") type = arg(i + 1);
            else return err("ERR syntax error");
          }
          const names = [...db.keys()].sort();
          const re = glob(match);
          const out = [];
          let i = cur;
          for (; i < Math.min(names.length, cur + count); i++) {
            const e = E(names[i]);
            if (e && re.test(names[i]) && (!type || e.type === type)) out.push(names[i]);
          }
          return arr([i >= names.length ? "0" : String(i), out]);
        }
        case "TYPE": { const e = E(arg(1)); return w("+" + (e ? e.type : "none") + "\r\n"); }
        case "PTTL": { const e = E(arg(1)); return int(!e ? -2 : e.exp ? Math.max(1, e.exp - Date.now()) : -1); }
        case "TTL": { const e = E(arg(1)); return int(!e ? -2 : e.exp ? Math.ceil((e.exp - Date.now()) / 1000) : -1); }
        case "EXISTS": return int(E(arg(1)) ? 1 : 0);
        case "OBJECT": { const e = E(arg(2)); return e ? bulk(e.type === "string" ? "embstr" : e.type === "hash" ? "listpack" : "quicklist") : bulk(null); }
        case "MEMORY": { const e = E(arg(2)); return e ? int(64 + String(typeof e.v === "string" ? e.v : "x").length) : bulk(null); }
        case "GET": { const e = E(arg(1)); if (!e) return bulk(null); if (e.type !== "string") return err("WRONGTYPE Operation against a key holding the wrong kind of value"); return bulk(Buffer.isBuffer(e.v) ? e.v : Buffer.from(e.v)); }
        case "STRLEN": { const e = E(arg(1)); return int(e ? Buffer.byteLength(e.v) : 0); }
        case "GETRANGE": { const e = E(arg(1)); return bulk(e ? Buffer.from(e.v).subarray(Number(arg(2)), Number(arg(3)) + 1) : ""); }
        case "HLEN": { const e = E(arg(1)); return int(e ? e.v.size : 0); }
        case "HSCAN": { const e = E(arg(1)); const out = []; if (e) for (const [k, v] of e.v) out.push(k, v); return arr(["0", out]); }
        case "LLEN": { const e = E(arg(1)); return int(e ? e.v.length : 0); }
        case "LRANGE": { const e = E(arg(1)); const s = Number(arg(2)); const t = Number(arg(3)); return arr(e ? e.v.slice(s, t + 1) : []); }
        case "SCARD": { const e = E(arg(1)); return int(e ? e.v.size : 0); }
        case "SSCAN": { const e = E(arg(1)); return arr(["0", e ? [...e.v] : []]); }
        case "ZCARD": { const e = E(arg(1)); return int(e ? e.v.size : 0); }
        case "ZRANGE": { const e = E(arg(1)); const s = Number(arg(2)); const t = Number(arg(3)); const rows = e ? [...e.v].sort((x, y) => x[1] - y[1]).slice(s, t + 1) : []; return arr(rows.flatMap(([m, sc]) => [m, String(sc)])); }
        case "XLEN": { const e = E(arg(1)); return int(e ? e.v.length : 0); }
        case "XRANGE": { const e = E(arg(1)); return arr(e ? e.v.slice(0, Number(arg(5)) || 100).map(([id, f]) => [id, f]) : []); }
        case "SLOWLOG": {
          if (sub === "LEN") return int(2);
          return arr([[2, 1700000100, 15230, ["KEYS", "*"], "10.0.0.5:51234", ""], [1, 1700000000, 8100, ["SORT", "mylist", "BY", "password-*"], "10.0.0.6:40000", "app"]]);
        }
        case "CONFIG": {
          if (sub !== "GET") return err("ERR unknown subcommand");
          const all = { maxmemory: "0", "slowlog-log-slower-than": "10000", requirepass: "pw", masterauth: "", databases: "16", save: "3600 1 300 100 60 10000" };
          const re = glob(arg(2));
          return arr(Object.entries(all).filter(([k]) => re.test(k)).flat());
        }
        case "CLIENT": {
          if (sub !== "LIST") return err("ERR unknown subcommand");
          return bulk([...clients].map((_, i) => "id=" + (i + 1) + " addr=127.0.0.1:" + (50000 + i) + " name= age=10 idle=1 flags=N db=0 cmd=client user=default").join("\n") + "\n");
        }
        case "SET": {
          let ttl = 0;
          for (let i = 3; i < a.length; i++) if (arg(i).toUpperCase() === "EX") ttl = Number(arg(i + 1)) * 1000;
          const prev = E(arg(1));
          dbs[st.db].set(arg(1), { type: "string", v: arg(2), exp: ttl ? Date.now() + ttl : arg(3).toUpperCase() === "KEEPTTL" && prev ? prev.exp : 0 });
          return ok();
        }
        case "DEL": return int(db.delete(arg(1)) ? 1 : 0);
        case "EXPIRE": { const e = E(arg(1)); if (!e) return int(0); e.exp = Date.now() + Number(arg(2)) * 1000; return int(1); }
        case "PERSIST": { const e = E(arg(1)); if (!e) return int(0); e.exp = 0; return int(1); }
        case "RENAMENX": { const e = E(arg(1)); if (!e || E(arg(2))) return int(0); db.delete(arg(1)); db.set(arg(2), e); return int(1); }
        case "HSET": { const e = E(arg(1)) || (db.set(arg(1), { type: "hash", v: new Map(), exp: 0 }), db.get(arg(1))); e.v.set(arg(2), arg(3)); return int(1); }
        case "HDEL": { const e = E(arg(1)); return int(e && e.v.delete(arg(2)) ? 1 : 0); }
        case "SADD": { const e = E(arg(1)) || (db.set(arg(1), { type: "set", v: new Set(), exp: 0 }), db.get(arg(1))); e.v.add(arg(2)); return int(1); }
        case "SREM": { const e = E(arg(1)); return int(e && e.v.delete(arg(2)) ? 1 : 0); }
        case "ZADD": { const e = E(arg(1)) || (db.set(arg(1), { type: "zset", v: new Map(), exp: 0 }), db.get(arg(1))); e.v.set(arg(3), Number(arg(2))); return int(1); }
        case "ZREM": { const e = E(arg(1)); return int(e && e.v.delete(arg(2)) ? 1 : 0); }
        case "RPUSH": { const e = E(arg(1)) || (db.set(arg(1), { type: "list", v: [], exp: 0 }), db.get(arg(1))); e.v.push(arg(2)); return int(e.v.length); }
        case "LSET": { const e = E(arg(1)); if (!e) return err("ERR no such key"); e.v[Number(arg(2))] = arg(3); return ok(); }
        case "LREM": { const e = E(arg(1)); if (!e) return int(0); const i = e.v.indexOf(arg(3)); if (i >= 0) e.v.splice(i, 1); return int(i >= 0 ? 1 : 0); }
        default: return err("ERR unknown command '" + cmd.toLowerCase() + "'");
      }
    };

    sock.on("data", d => {
      buf = Buffer.concat([buf, d]);
      for (;;) {
        // 解析一条 *N 的请求
        if (buf[0] !== 42) { if (buf.length) { err("ERR Protocol error"); buf = Buffer.alloc(0); } return; }
        let p = buf.indexOf("\r\n");
        if (p < 0) return;
        const n = Number(buf.toString("utf8", 1, p));
        p += 2;
        const a = [];
        for (let i = 0; i < n; i++) {
          if (buf[p] !== 36) return;
          const e = buf.indexOf("\r\n", p);
          if (e < 0) return;
          const len = Number(buf.toString("utf8", p + 1, e));
          if (e + 2 + len + 2 > buf.length) return;
          a.push(buf.subarray(e + 2, e + 2 + len));
          p = e + 2 + len + 2;
        }
        buf = buf.subarray(p);
        try {
          exec(a);
        } catch (e) {
          err("ERR " + e.message);
        }
      }
    });
    sock.on("error", () => {});
  });
  await new Promise(r => server.listen(0, "127.0.0.1", r));
  const port = server.address().port;
  return {
    port,
    url: `redis://127.0.0.1:${port}`,
    log,
    dbs,
    close: () => new Promise(r => { for (const s of clients) s.destroy(); server.close(r); }),
  };
}
