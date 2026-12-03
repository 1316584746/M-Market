"use strict";
/**
 * Redis 插件后台：自己实现了 RESP2 协议的客户端（只用 Node 自带的 net / tls，不带任何第三方代码）。
 *   连接     redis:// / rediss://（TLS），账号（ACL）+ 密码，选库
 *   浏览     SCAN 分页找键（不会用会卡住服务器的 KEYS）、按类型看 string / hash / list / set / zset / stream
 *   服务器   INFO 概览、慢查询、客户端、配置（CONFIG GET）
 *   修改     默认只读；在「连接」里关闭只读后才能改键值 / 过期时间 / 删除。给 AI 的工具永远只读。
 *
 * 约定：读命令一律走 ro()，里面有白名单；写命令一律走 rw()，只读模式下直接拒绝。
 */
const net = require("node:net");
const tls = require("node:tls");
const fs = require("node:fs");
const path = require("node:path");
const { serve, settings, harnessHome } = require("./rpc.cjs");

const cfg = settings();
const VERSION = require("../manifest.json").version;

// ───────── 协议 ─────────
class RedisError extends Error {
  constructor(line) {
    super(line);
    this.code = String(line).split(" ")[0];
    this.redis = true;
  }
}

function encode(args) {
  const parts = [Buffer.from("*" + args.length + "\r\n")];
  for (const a of args) {
    const b = Buffer.isBuffer(a) ? a : Buffer.from(String(a), "utf8");
    parts.push(Buffer.from("$" + b.length + "\r\n"), b, Buffer.from("\r\n"));
  }
  return Buffer.concat(parts);
}

/** 从 pos 开始解析一条回复；数据还没收全返回 null，否则 [值, 下一个位置] */
function parseReply(buf, pos) {
  if (pos >= buf.length) return null;
  const t = buf[pos];
  const eol = buf.indexOf("\r\n", pos + 1);
  if (eol < 0) return null;
  const head = buf.toString("utf8", pos + 1, eol);
  const next = eol + 2;
  if (t === 43) return [head, next]; // +
  if (t === 45) return [new RedisError(head), next]; // -
  if (t === 58) return [Number(head), next]; // :
  if (t === 36) {
    const n = Number(head);
    if (n < 0) return [null, next];
    if (n > 512 * 1024 * 1024) throw new Error("Redis 回复太大（" + n + " 字节），已放弃");
    if (next + n + 2 > buf.length) return null;
    return [buf.subarray(next, next + n), next + n + 2];
  }
  if (t === 42) {
    const n = Number(head);
    if (n < 0) return [null, next];
    const arr = [];
    let p = next;
    for (let i = 0; i < n; i++) {
      const r = parseReply(buf, p);
      if (!r) return null;
      arr.push(r[0]);
      p = r[1];
    }
    return [arr, p];
  }
  throw new Error("不认识的 Redis 回复（第一个字节 " + t + "）：这个地址可能不是 Redis");
}

// ───────── 连接 ─────────
class Conn {
  constructor(o) {
    this.o = o;
    this.sock = null;
    this.buf = Buffer.alloc(0);
    this.q = [];
    this.db = 0;
    this.dead = true;
    this.lastUse = Date.now();
  }

  open() {
    const o = this.o;
    return new Promise((resolve, reject) => {
      let settled = false;
      const fail = e => {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          reject(e);
        }
        this.destroy(e);
      };
      const sock = o.tls
        ? tls.connect({ host: o.host, port: o.port, servername: net.isIP(o.host) ? undefined : o.host, rejectUnauthorized: !o.tlsInsecure })
        : net.connect({ host: o.host, port: o.port });
      this.sock = sock;
      const timer = setTimeout(() => fail(new Error("连接超时（8 秒）：" + o.host + ":" + o.port)), 8000);
      sock.once(o.tls ? "secureConnect" : "connect", () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        sock.setNoDelay(true);
        sock.setKeepAlive(true, 30000);
        this.dead = false;
        resolve();
      });
      sock.on("data", d => this.onData(d));
      sock.on("error", e => fail(e));
      sock.on("close", () => this.destroy(new Error("连接被服务器关闭了")));
    });
  }

  onData(d) {
    this.buf = this.buf.length ? Buffer.concat([this.buf, d]) : d;
    let pos = 0;
    try {
      for (;;) {
        const r = parseReply(this.buf, pos);
        if (!r) break;
        pos = r[1];
        const it = this.q.shift();
        if (!it) continue; // 没人等的回复（不应该发生），丢掉
        clearTimeout(it.timer);
        if (r[0] instanceof RedisError) it.rej(r[0]);
        else it.res(r[0]);
      }
    } catch (e) {
      this.destroy(e);
      return;
    }
    this.buf = pos ? this.buf.subarray(pos) : this.buf;
  }

  destroy(err) {
    if (this.dead && !this.sock) return;
    this.dead = true;
    const s = this.sock;
    this.sock = null;
    try {
      s && s.destroy();
    } catch {}
    const q = this.q;
    this.q = [];
    for (const it of q) {
      clearTimeout(it.timer);
      it.rej(err || new Error("连接断开了"));
    }
  }

  cmd(args, ms = 15000) {
    return new Promise((res, rej) => {
      if (this.dead || !this.sock) return rej(new Error("连接已断开"));
      this.lastUse = Date.now();
      const it = { res, rej, timer: setTimeout(() => this.destroy(new Error("命令超时（" + ms / 1000 + " 秒）：" + String(args[0]))), ms) };
      this.q.push(it);
      this.sock.write(encode(args));
    });
  }

  /** 一次发多条（流水线），回复按顺序对应；某条被服务器拒绝时那一项是 Error，不影响其它 */
  async pipe(list, ms = 20000) {
    const ps = list.map(a => this.cmd(a, ms).catch(e => (e && e.redis ? e : Promise.reject(e))));
    return Promise.all(ps);
  }

  async handshake() {
    const o = this.o;
    if (o.password) await this.cmd(o.username ? ["AUTH", o.username, o.password] : ["AUTH", o.password]);
    if (o.db) {
      await this.cmd(["SELECT", o.db]);
      this.db = o.db;
    }
  }
}

// ───────── 配置 ─────────
const DEFAULTS = { host: "", port: 6379, username: "", password: "", db: 0, tls: false, tlsInsecure: false, readonly: true };
const str = (v, max = 500) => String(v == null ? "" : v).trim().slice(0, max);

/**
 * M-Harness 把「设置 → 连接 → Redis」里的连接交给我们（connection/connect，密码由它解密后给）：
 * 连接信息只放在内存里，不写进插件自己的设置。界面 / AI 调用带着 connectionId 时就用对应的那个。
 */
const hostSess = new Map(); // connectionId → 配置
let activeId = ""; // 这一次调用用的连接；空 = 插件自己保存的那个
const getCfg = () => {
  const own = cfg.get();
  const h = activeId && hostSess.get(activeId);
  // 只读开关是插件自己的设置（默认只读）；生产环境的连接永远只读
  if (h) return { ...DEFAULTS, ...h, readonly: h.prod ? true : own.readonly !== false };
  return { ...DEFAULTS, ...own };
};

function toSession(raw) {
  const c = raw && typeof raw === "object" ? raw : {};
  const ext = c.config || c.external_config || c.externalConfig || {};
  const id = str(c.id || c.connectionId, 200);
  if (!id) throw new Error("缺少连接 ID");
  const host = str(c.host, 255).replace(/^\[|\]$/g, "");
  if (!host) throw new Error("这个连接没有填主机");
  const port = Number(c.port) || 6379;
  const db = Number(c.db != null ? c.db : ext.db != null ? ext.db : 0) || 0;
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("端口不合法");
  if (!Number.isInteger(db) || db < 0 || db > 255) throw new Error("库号要是 0~255 的整数");
  const tls = c.tls === true || c.tls === "true" || ext.tls === true || ext.tls === "true";
  return { id, name: str(c.name || c.display_name, 100), env: str(ext.environment, 40), host, port, username: str(c.username, 200), password: c.password ? String(c.password).slice(0, 400) : "", db, tls, tlsInsecure: false, prod: ext.is_production === true || ext.is_production === "true", fromHost: true };
}
/** 这次调用该用哪个连接：带 connectionId 就用 M-Harness 给的，没连上就让宿主重连；不带就用插件自己保存的 */
function useConn(p) {
  const id = p && typeof p === "object" && typeof p.connectionId === "string" ? p.connectionId : "";
  if (!id) {
    activeId = "";
    return;
  }
  if (!hostSess.has(id)) throw new Error("连接尚未建立或已经断开，请重新连接");
  activeId = id;
}

function parseTarget(s) {
  s = str(s, 1000);
  if (!s) throw new Error("请填 Redis 地址，比如 redis://主机:6379 或 主机:6379");
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(s)) s = "redis://" + s;
  let u;
  try {
    u = new URL(s);
  } catch {
    throw new Error("地址格式不对：应该是 redis://主机:端口（TLS 用 rediss://）");
  }
  if (!/^rediss?:$/.test(u.protocol)) throw new Error("地址要以 redis:// 或 rediss:// 开头");
  if (!u.hostname) throw new Error("地址里没有主机名");
  const dec = x => {
    try {
      return decodeURIComponent(x);
    } catch {
      return x;
    }
  };
  const db = u.pathname.length > 1 ? Number(u.pathname.slice(1)) : undefined;
  return { host: u.hostname.replace(/^\[|\]$/g, ""), port: Number(u.port) || 6379, tls: u.protocol === "rediss:", username: dec(u.username), password: dec(u.password), db: Number.isInteger(db) ? db : undefined };
}

const urlOf = c => (c.tls ? "rediss" : "redis") + "://" + (c.host.includes(":") ? "[" + c.host + "]" : c.host) + ":" + c.port + (c.db ? "/" + c.db : "");

function publicCfg() {
  const c = getCfg();
  const h = activeId && hostSess.get(activeId);
  return { saved: !!c.host, host: c.host, port: c.port, username: c.username, hasPassword: !!c.password, db: c.db, tls: c.tls, tlsInsecure: c.tlsInsecure, readonly: c.readonly !== false, url: c.host ? urlOf(c) : "", ...(h ? { fromHost: true, connName: h.name, env: h.env, prod: !!h.prod } : {}) };
}

/**
 * M-Harness「连接」页里配置的 Redis 连接（<家目录>/connections.json，kind = redis）。
 * 只取地址 / 端口 / 库号 / 账号：密码由 M-Harness 加密保存（enc:…），插件拿不到也不去破解，所以密码仍要在这里输入一次。
 */
function hostConns() {
  try {
    const home = harnessHome();
    if (!home) return [];
    const j = JSON.parse(fs.readFileSync(path.join(home, "connections.json"), "utf8").replace(/^\uFEFF/, ""));
    const hasSecret = (() => {
      try {
        return JSON.parse(fs.readFileSync(path.join(home, "connection-secrets.json"), "utf8").replace(/^\uFEFF/, "")) || {};
      } catch {
        return {};
      }
    })();
    return (Array.isArray(j.connections) ? j.connections : [])
      .filter(c => c && c.kind === "redis" && c.enabled !== false && c.fields && c.fields.host)
      .slice(0, 50)
      .map(c => {
        const f = c.fields;
        const port = Number(f.port) || 6379;
        const db = Number(f.db);
        return { id: String(c.id), name: str(c.name, 100), env: str(c.env, 40), host: str(f.host, 255), port, db: Number.isInteger(db) && db >= 0 ? db : 0, username: str(f.username, 100), tls: f.tls === true || f.tls === "true" || f.ssl === true || f.ssl === "true", hasPassword: !!(hasSecret[c.id] && hasSecret[c.id].password) };
      });
  } catch {
    return [];
  }
}

/** 把表单 / 连接串合成一份配置（密码留空 = 沿用已保存的，除非地址没变就不动） */
function buildCfg(p) {
  const old = getCfg();
  const t = parseTarget(p.url || (p.host ? p.host + ":" + (p.port || 6379) : ""));
  const username = str(p.username) || t.username || "";
  let password = p.password ? String(p.password).slice(0, 400) : t.password || "";
  if (p.clearPassword) password = "";
  else if (!password && old.host === t.host && old.port === t.port && old.username === username) password = old.password; // 没改地址和账号，留空就是沿用
  const db = p.db != null && p.db !== "" ? Number(p.db) : t.db != null ? t.db : 0;
  if (!Number.isInteger(db) || db < 0 || db > 255) throw new Error("库号要是 0~255 的整数");
  return { host: t.host, port: t.port, username, password, db, tls: !!(p.tls || t.tls), tlsInsecure: !!p.tlsInsecure, readonly: old.readonly !== false };
}

// ───────── 连接管理：一个共享连接，命令串行 ─────────
let conn = null;
let sigNow = "";
let chain = Promise.resolve();
const sigOf = c => JSON.stringify([c.host, c.port, c.username, c.password, c.tls, c.tlsInsecure, c.db]);

async function ensure(c) {
  const sg = sigOf(c);
  if (conn && (conn.dead || sg !== sigNow)) {
    conn.destroy();
    conn = null;
  }
  if (conn) return conn;
  const k = new Conn(c);
  await k.open();
  try {
    await k.handshake();
  } catch (e) {
    k.destroy();
    throw e;
  }
  conn = k;
  sigNow = sg;
  return k;
}

/** 在共享连接上串行执行；db 不同就先 SELECT */
function run(fn, o = {}) {
  const c = o.cfg || getCfg();
  if (!c.host) return Promise.reject(new Error("还没有连接：先到「连接」里填 Redis 地址"));
  const p = chain.then(async () => {
    const k = await ensure(c);
    const want = o.db != null && o.db !== "" ? Number(o.db) : k.o.db || 0;
    if (!Number.isInteger(want) || want < 0 || want > 255) throw new Error("库号要是 0~255 的整数");
    if (want !== k.db) {
      await k.cmd(["SELECT", want]);
      k.db = want;
    }
    return fn(k);
  });
  chain = p.catch(() => {});
  return p.catch(e => {
    throw nice(e, c);
  });
}

setInterval(() => {
  if (conn && !conn.dead && Date.now() - conn.lastUse > 120000) {
    conn.destroy();
    conn = null;
  }
}, 30000).unref();

/** 报错说人话，并且不带密码 */
function nice(e, c) {
  let m = e && e.message ? String(e.message) : String(e);
  if (c && c.password) m = m.split(c.password).join("••••");
  const code = e && (e.code || "");
  const at = c ? c.host + ":" + c.port : "";
  if (code === "ECONNREFUSED") return new Error("连不上 " + at + "（拒绝连接）：确认地址端口对、Redis 在运行、防火墙放行了");
  if (code === "ENOTFOUND" || code === "EAI_AGAIN") return new Error("找不到主机 " + (c ? c.host : "") + "：检查域名 / 网络");
  if (code === "ETIMEDOUT" || code === "EHOSTUNREACH" || code === "ENETUNREACH") return new Error("连不上 " + at + "（超时或网络不通）：多半是网络 / 安全组没放行");
  if (code === "ECONNRESET") return new Error("连接被对方重置：" + (c && !c.tls ? "如果服务器要求 TLS，请勾选「使用 TLS」" : "检查 TLS 设置和证书"));
  if (/CERT|SSL|TLS|self.signed|certificate/i.test(code + m)) return new Error("TLS 握手失败：" + m + "（自签名证书可以勾选「不校验证书」）");
  if (e && e.redis) {
    if (/^WRONGPASS|invalid username-password|invalid password/i.test(m)) return new Error("账号或密码不对");
    if (/^NOAUTH|Authentication required/i.test(m)) return new Error("这个 Redis 需要密码：在「连接」里填密码");
    if (/^NOPERM/i.test(m)) return new Error("这个账号没有权限执行这条命令：" + m.replace(/^NOPERM\s*/i, ""));
    if (/unknown command|unknown subcommand|disabled/i.test(m)) return new Error("这个 Redis 不支持或禁用了这条命令（托管版 Redis 常见）：" + m.replace(/^ERR\s*/i, ""));
    if (/^READONLY/i.test(m)) return new Error("这是只读副本，不能写：" + m);
    if (/^MOVED|^ASK/i.test(m)) return new Error("这是 Redis 集群，键在别的节点上（" + m + "）。本插件只连单个节点，请直接连那个节点");
    if (/DB index is out of range/i.test(m)) return new Error("库号超出范围（这个 Redis 的库数量更少）");
    return new Error(m.replace(/^ERR\s*/i, ""));
  }
  return e instanceof Error ? (m === e.message ? e : new Error(m)) : new Error(m);
}

// ───────── 读写分流 ─────────
const RO = new Set(["PING", "INFO", "SCAN", "TYPE", "TTL", "PTTL", "EXISTS", "GET", "STRLEN", "GETRANGE", "HLEN", "HSCAN", "LLEN", "LRANGE", "SCARD", "SSCAN", "ZCARD", "ZSCAN", "ZRANGE", "XLEN", "XRANGE", "DBSIZE", "TIME", "SELECT", "AUTH"]);
const RO_SUB = { CLIENT: ["LIST", "INFO", "GETNAME"], CONFIG: ["GET"], SLOWLOG: ["GET", "LEN"], MEMORY: ["USAGE", "STATS"], OBJECT: ["ENCODING", "IDLETIME", "FREQ"] };
function ro(c, args, ms) {
  const name = String(args[0]).toUpperCase();
  const sub = RO_SUB[name];
  if (sub ? !sub.includes(String(args[1] || "").toUpperCase()) : !RO.has(name)) throw new Error("内部错误：读操作里出现了非只读命令 " + name);
  return c.cmd(args, ms);
}
function needWrite() {
  if (getCfg().readonly !== false) throw new Error("现在是只读模式：要修改，先到「连接」里关闭只读");
}
/** 流水线读：每条都过只读白名单 */
function roPipe(c, list) {
  for (const a of list) {
    const name = String(a[0]).toUpperCase();
    const sub = RO_SUB[name];
    if (sub ? !sub.includes(String(a[1] || "").toUpperCase()) : !RO.has(name)) throw new Error("内部错误：读操作里出现了非只读命令 " + name);
  }
  return c.pipe(list);
}
function rw(c, args) {
  needWrite();
  return c.cmd(args);
}

// ───────── 小工具 ─────────
const dec = new TextDecoder("utf-8", { fatal: true });
const hex = (b, n = 256) => {
  const s = b.subarray(0, n);
  let out = "";
  for (let i = 0; i < s.length; i += 16) {
    const row = s.subarray(i, i + 16);
    out += i.toString(16).padStart(6, "0") + "  " + [...row].map(x => x.toString(16).padStart(2, "0")).join(" ").padEnd(48) + " " + [...row].map(x => (x >= 32 && x < 127 ? String.fromCharCode(x) : ".")).join("") + "\n";
  }
  return out.trimEnd();
};
/** Buffer → 展示用文本：能按 UTF-8 解码就是文本，否则给十六进制预览 */
function show(b, max = 8192) {
  if (b == null) return { t: "", bytes: 0, bin: false, cut: false, nil: true };
  if (!Buffer.isBuffer(b)) return { t: String(b), bytes: String(b).length, bin: false, cut: false };
  const cut = b.length > max;
  const s = cut ? b.subarray(0, max) : b;
  let text;
  for (let k = 0; k <= 3 && text == null && s.length - k >= 0; k++) {
    try {
      text = dec.decode(s.subarray(0, s.length - k));
    } catch {}
  }
  if (text == null || /[\x00-\x08\x0e-\x1f]/.test(text)) return { t: hex(s), bytes: b.length, bin: true, cut: b.length > 256 };
  return { t: text, bytes: b.length, bin: false, cut };
}
const txt = b => (b == null ? "" : Buffer.isBuffer(b) ? b.toString("utf8") : String(b));
const keyName = b => {
  const s = show(b, 1024);
  return s.bin ? "\\x" + [...b.subarray(0, 64)].map(x => x.toString(16).padStart(2, "0")).join("\\x") : s.t;
};
const kb = k => Buffer.from(String(k), "utf8");
const needKey = k => {
  const s = String(k == null ? "" : k);
  if (!s) throw new Error("键名不能为空");
  if (s.length > 4096) throw new Error("键名太长");
  return s;
};
const num = (v, d, lo, hi) => {
  const n = Number(v);
  return Number.isFinite(n) ? Math.min(hi, Math.max(lo, Math.trunc(n))) : d;
};

const SENS = /(pass(word)?|pwd|secret|token|access[_-]?key|api[_-]?key|private[_-]?key|credential|auth)/i;
/** 给 AI 的文本里隐藏看起来像密码 / 密钥的值 */
function maskText(s) {
  return String(s).replace(/("?[\w.-]*(?:pass(?:word)?|pwd|secret|token|access[_-]?key|api[_-]?key|private[_-]?key|credential)[\w.-]*"?\s*[:=]\s*)("[^"]*"|'[^']*'|[^\s,;&}\]]+)/gi, (m, a) => a + '"••••••"');
}

function parseInfo(text) {
  const sections = [];
  let cur = { section: "Default", items: [] };
  for (const line of String(text).split(/\r?\n/)) {
    if (!line.trim()) continue;
    if (line[0] === "#") {
      if (cur.items.length) sections.push(cur);
      cur = { section: line.slice(1).trim(), items: [] };
      continue;
    }
    const i = line.indexOf(":");
    if (i > 0) cur.items.push([line.slice(0, i), line.slice(i + 1)]);
  }
  if (cur.items.length) sections.push(cur);
  const flat = {};
  for (const s of sections) for (const [k, v] of s.items) flat[k] = v;
  return { sections, flat };
}

const fmtBytes = n => {
  n = Number(n);
  if (!Number.isFinite(n)) return "";
  const u = ["B", "KB", "MB", "GB", "TB"];
  let i = 0;
  while (n >= 1024 && i < u.length - 1) {
    n /= 1024;
    i++;
  }
  return (i ? n.toFixed(n >= 100 ? 0 : 1) : n) + " " + u[i];
};

async function infoOf(c, section) {
  const r = await ro(c, section ? ["INFO", section] : ["INFO", "everything"]).catch(e => {
    if (!section && e && e.redis) return ro(c, ["INFO"]); // 老版本不认识 everything
    throw e;
  });
  return parseInfo(txt(r));
}

function keyspaceOf(flat) {
  const out = [];
  for (const [k, v] of Object.entries(flat)) {
    const m = /^db(\d+)$/.exec(k);
    if (!m) continue;
    const o = Object.fromEntries(String(v).split(",").map(x => x.split("=")));
    out.push({ db: Number(m[1]), keys: Number(o.keys) || 0, expires: Number(o.expires) || 0, avgTtl: Number(o.avg_ttl) || 0 });
  }
  return out.sort((a, b) => a.db - b.db);
}

// ───────── 对界面 / AI 的功能 ─────────
async function status() {
  const p = publicCfg();
  if (!p.saved) return { ...p, connected: false };
  try {
    const r = await run(async c => {
      const i = await infoOf(c, "server");
      const ks = await infoOf(c, "keyspace");
      return { flat: i.flat, ks: keyspaceOf(ks.flat) };
    });
    return { ...p, connected: true, version: r.flat.redis_version || "", mode: r.flat.redis_mode || "standalone", os: r.flat.os || "", uptimeDays: Number(r.flat.uptime_in_days) || 0, dbs: r.ks };
  } catch (e) {
    return { ...p, connected: false, error: e.message };
  }
}

async function connTest(p) {
  const c = buildCfg(p);
  const t0 = Date.now();
  const k = new Conn(c);
  try {
    await k.open();
    await k.handshake();
    const i = parseInfo(txt(await ro(k, ["INFO", "server"])));
    return { ok: true, version: i.flat.redis_version || "", mode: i.flat.redis_mode || "standalone", ms: Date.now() - t0 };
  } catch (e) {
    throw nice(e, c);
  } finally {
    k.destroy();
  }
}

function connSave(p) {
  if (activeId) throw new Error("这是 M-Harness「设置 → 连接」里的连接，请在那里修改");
  const c = buildCfg(p);
  cfg.set({ ...c });
  if (conn) {
    conn.destroy();
    conn = null;
  }
  return publicCfg();
}

function disconnect() {
  if (activeId) throw new Error("这是 M-Harness「设置 → 连接」里的连接，请在那里修改");
  cfg.set({ host: "", password: "", username: "" });
  if (conn) {
    conn.destroy();
    conn = null;
  }
  return publicCfg();
}

async function overview() {
  return run(async c => {
    const all = await infoOf(c);
    const f = all.flat;
    const hits = Number(f.keyspace_hits) || 0;
    const miss = Number(f.keyspace_misses) || 0;
    return {
      cards: {
        version: f.redis_version || "",
        mode: f.redis_mode || "standalone",
        role: f.role || "",
        uptimeDays: Number(f.uptime_in_days) || 0,
        clients: Number(f.connected_clients) || 0,
        blocked: Number(f.blocked_clients) || 0,
        memory: fmtBytes(f.used_memory),
        memoryPeak: fmtBytes(f.used_memory_peak),
        maxmemory: Number(f.maxmemory) ? fmtBytes(f.maxmemory) : "不限制",
        maxmemoryPolicy: f.maxmemory_policy || "",
        fragmentation: f.mem_fragmentation_ratio || "",
        opsPerSec: Number(f.instantaneous_ops_per_sec) || 0,
        hitRate: hits + miss ? Math.round((hits / (hits + miss)) * 1000) / 10 : null,
        hits,
        misses: miss,
        evicted: Number(f.evicted_keys) || 0,
        expired: Number(f.expired_keys) || 0,
        rejected: Number(f.rejected_connections) || 0,
        slaves: Number(f.connected_slaves) || 0,
        masterLink: f.master_link_status || "",
        rdbStatus: f.rdb_last_bgsave_status || "",
        rdbLastSave: Number(f.rdb_last_save_time) ? Number(f.rdb_last_save_time) * 1000 : 0,
        aof: f.aof_enabled === "1",
        netIn: fmtBytes(f.total_net_input_bytes),
        netOut: fmtBytes(f.total_net_output_bytes),
        commands: Number(f.total_commands_processed) || 0,
      },
      dbs: keyspaceOf(f),
      sections: all.sections,
    };
  });
}

const TYPE_OK = new Set(["string", "hash", "list", "set", "zset", "stream"]);

async function keys(p) {
  const limit = num(p.limit, 100, 1, 1000);
  const match = str(p.match, 500) || "*";
  const type = TYPE_OK.has(String(p.type)) ? String(p.type) : "";
  const budgetMs = 3000;
  return run(
    async c => {
      const t0 = Date.now();
      let cursor = String(p.cursor || "0");
      if (!/^\d+$/.test(cursor)) cursor = "0";
      const found = [];
      let scanned = 0;
      let first = true;
      while ((first || cursor !== "0") && found.length < limit && Date.now() - t0 < budgetMs) {
        first = false;
        const args = ["SCAN", cursor, "MATCH", match, "COUNT", Math.max(100, Math.min(1000, limit))];
        if (type) args.push("TYPE", type);
        const r = await ro(c, args).catch(e => {
          if (type && e && e.redis && /syntax/i.test(e.message)) throw new Error("这个 Redis 版本不支持按类型过滤（需要 6.0 以上）：把「类型」改回「全部」");
          throw e;
        });
        cursor = txt(r[0]);
        for (const k of r[1]) found.push(k);
        scanned++;
      }
      // 游标已经走过的键不能丢：一页可能比 limit 多一点（最多多出一个 COUNT）
      const slice = found.slice(0, 3000);
      const meta = await roPipe(c, slice.flatMap(k => [["TYPE", k], ["PTTL", k]]));
      const items = slice.map((k, i) => {
        const ty = meta[i * 2];
        const tt = meta[i * 2 + 1];
        return { key: keyName(k), type: ty instanceof Error ? "" : String(ty), ttl: tt instanceof Error ? null : Number(tt) };
      });
      return { items, cursor, done: cursor === "0", scanned, match, ms: Date.now() - t0 };
    },
    { db: p.db },
  );
}

const SHOW_ITEMS = 100;
const SHOW_BYTES = 4096;

async function keyDetail(p) {
  const key = needKey(p.key);
  const k = kb(key);
  return run(
    async c => {
      const [type, pttl, enc, mem] = await roPipe(c, [["TYPE", k], ["PTTL", k], ["OBJECT", "ENCODING", k], ["MEMORY", "USAGE", k]]);
      const out = { key, db: p.db != null && p.db !== "" ? Number(p.db) : c.db, type: type instanceof Error ? "" : String(type), ttl: pttl instanceof Error ? null : Number(pttl), encoding: enc instanceof Error || enc == null ? "" : txt(enc), memory: mem instanceof Error || mem == null ? null : Number(mem) };
      if (out.type === "none" || out.ttl === -2) return { ...out, type: "none", exists: false };
      out.exists = true;
      const off = num(p.offset, 0, 0, 1e9);
      const cursor = /^\d+$/.test(String(p.cursor || "")) ? String(p.cursor) : "0";
      if (out.type === "string") {
        const len = Number(await ro(c, ["STRLEN", k]));
        const b = len > SHOW_BYTES * 4 ? await ro(c, ["GETRANGE", k, 0, SHOW_BYTES * 4 - 1]) : await ro(c, ["GET", k]);
        const s = show(b, SHOW_BYTES * 4);
        let json = null;
        if (!s.bin && len <= SHOW_BYTES * 4) {
          try {
            const v = JSON.parse(s.t);
            if (v && typeof v === "object") json = JSON.stringify(v, null, 2);
          } catch {}
        }
        out.size = len;
        out.value = { kind: "string", text: s.t, bin: s.bin, bytes: len, cut: len > SHOW_BYTES * 4, json };
      } else if (out.type === "hash") {
        out.size = Number(await ro(c, ["HLEN", k]));
        const r = await ro(c, ["HSCAN", k, cursor, "COUNT", SHOW_ITEMS]);
        const flat = r[1];
        const items = [];
        for (let i = 0; i + 1 < flat.length; i += 2) items.push({ field: keyName(flat[i]), value: show(flat[i + 1], 1024) });
        out.value = { kind: "hash", items, next: txt(r[0]) };
      } else if (out.type === "list") {
        out.size = Number(await ro(c, ["LLEN", k]));
        const r = await ro(c, ["LRANGE", k, off, off + SHOW_ITEMS - 1]);
        out.value = { kind: "list", items: r.map((v, i) => ({ i: off + i, value: show(v, 1024) })), offset: off, next: off + r.length < out.size ? off + r.length : null };
      } else if (out.type === "set") {
        out.size = Number(await ro(c, ["SCARD", k]));
        const r = await ro(c, ["SSCAN", k, cursor, "COUNT", SHOW_ITEMS]);
        out.value = { kind: "set", items: r[1].map(v => ({ value: show(v, 1024) })), next: txt(r[0]) };
      } else if (out.type === "zset") {
        out.size = Number(await ro(c, ["ZCARD", k]));
        const r = await ro(c, ["ZRANGE", k, off, off + SHOW_ITEMS - 1, "WITHSCORES"]);
        const items = [];
        for (let i = 0; i + 1 < r.length; i += 2) items.push({ member: show(r[i], 1024), score: txt(r[i + 1]) });
        out.value = { kind: "zset", items, offset: off, next: off + items.length < out.size ? off + items.length : null };
      } else if (out.type === "stream") {
        out.size = Number(await ro(c, ["XLEN", k]));
        const r = await ro(c, ["XRANGE", k, "-", "+", "COUNT", 50]);
        out.value = {
          kind: "stream",
          items: r.map(e => {
            const f = e[1] || [];
            const fields = [];
            for (let i = 0; i + 1 < f.length; i += 2) fields.push([keyName(f[i]), show(f[i + 1], 1024).t]);
            return { id: txt(e[0]), fields };
          }),
          more: out.size > r.length,
        };
      } else out.value = { kind: "other" };
      return out;
    },
    { db: p.db },
  );
}

async function slowlog(p) {
  const n = num(p.count, 50, 1, 200);
  return run(async c => {
    const [len, rows, th] = await Promise.all([ro(c, ["SLOWLOG", "LEN"]), ro(c, ["SLOWLOG", "GET", n]), ro(c, ["CONFIG", "GET", "slowlog-log-slower-than"]).catch(() => null)]);
    return {
      total: Number(len),
      thresholdUs: th && th[1] != null ? Number(txt(th[1])) : null,
      items: rows.map(r => ({ id: Number(r[0]), time: Number(r[1]) * 1000, ms: Math.round(Number(r[2]) / 10) / 100, cmd: (r[3] || []).map(x => txt(x)).join(" ").slice(0, 300), client: r[4] ? txt(r[4]) : "", name: r[5] ? txt(r[5]) : "" })),
    };
  });
}

async function clients() {
  return run(async c => {
    const t = txt(await ro(c, ["CLIENT", "LIST"]));
    const items = t
      .split(/\r?\n/)
      .filter(Boolean)
      .slice(0, 500)
      .map(line => {
        const o = {};
        for (const kv of line.split(" ")) {
          const i = kv.indexOf("=");
          if (i > 0) o[kv.slice(0, i)] = kv.slice(i + 1);
        }
        return { id: o.id, addr: o.addr || "", name: o.name || "", age: Number(o.age) || 0, idle: Number(o.idle) || 0, db: o.db, cmd: o.cmd || "", user: o.user || "", flags: o.flags || "" };
      });
    return { total: items.length, items };
  });
}

async function configGet(p) {
  const pat = str(p.pattern, 100) || "*";
  return run(async c => {
    const r = await ro(c, ["CONFIG", "GET", pat]);
    const items = [];
    for (let i = 0; i + 1 < r.length; i += 2) {
      const k = txt(r[i]);
      items.push({ key: k, value: SENS.test(k) && txt(r[i + 1]) ? "••••••（已隐藏）" : txt(r[i + 1]).slice(0, 500) });
    }
    return { items: items.sort((a, b) => a.key.localeCompare(b.key)) };
  });
}

// ───────── 修改（只在关闭只读后可用）─────────
const sec = v => {
  const n = Number(v);
  if (!Number.isInteger(n) || n <= 0 || n > 3.2e8) throw new Error("过期时间要是正整数（秒）");
  return n;
};
async function write(p) {
  needWrite();
  // 这次调用该不该放行，在这里（还没切到别的连接时）定下来；后面排队执行时不再看全局状态
  const rw = (c, args) => c.cmd(args);
  const op = String(p.op || "");
  const key = needKey(p.key);
  const k = kb(key);
  return run(
    async c => {
      const f = () => needKey(p.field);
      const v = () => String(p.value == null ? "" : p.value);
      if (op === "set") {
        const args = ["SET", k, v()];
        if (p.ttl != null && p.ttl !== "" && Number(p.ttl) > 0) args.push("EX", sec(p.ttl));
        else if (p.keepTtl) args.push("KEEPTTL");
        await rw(c, args);
      } else if (op === "del") {
        const n = await rw(c, ["DEL", k]);
        if (!n) throw new Error("键已经不存在了");
      } else if (op === "expire") await rw(c, ["EXPIRE", k, sec(p.ttl)]);
      else if (op === "persist") await rw(c, ["PERSIST", k]);
      else if (op === "rename") {
        const to = needKey(p.to);
        await rw(c, ["RENAMENX", k, kb(to)]).then(n => {
          if (!n) throw new Error("新键名已经存在，或原键不存在");
        });
      } else if (op === "hset") await rw(c, ["HSET", k, kb(f()), v()]);
      else if (op === "hdel") await rw(c, ["HDEL", k, kb(f())]);
      else if (op === "sadd") await rw(c, ["SADD", k, v()]);
      else if (op === "srem") await rw(c, ["SREM", k, v()]);
      else if (op === "zadd") {
        const sc = Number(p.score);
        if (!Number.isFinite(sc)) throw new Error("分数要是数字");
        await rw(c, ["ZADD", k, sc, v()]);
      } else if (op === "zrem") await rw(c, ["ZREM", k, v()]);
      else if (op === "rpush") await rw(c, ["RPUSH", k, v()]);
      else if (op === "lset") await rw(c, ["LSET", k, num(p.index, 0, -1e9, 1e9), v()]);
      else if (op === "lrem") await rw(c, ["LREM", k, 1, v()]);
      else throw new Error("不认识的操作：" + op);
      return { ok: true };
    },
    { db: p.db },
  );
}

function setReadonly(p) {
  const h = activeId && hostSess.get(activeId);
  if (h && h.prod && p.readonly === false) throw new Error("这是「生产」环境的连接，只能只读");
  cfg.set({ readonly: p.readonly !== false });
  return { readonly: p.readonly !== false };
}

// ───────── 给 AI 的工具（全部只读，隐藏密码 / 密钥）─────────
const fmtTtl = ms => (ms == null ? "?" : ms === -1 ? "永不过期" : ms < 0 ? "不存在" : ms < 1000 ? ms + "ms" : ms < 60000 ? (ms / 1000).toFixed(1) + "s" : ms < 3600000 ? Math.round(ms / 60000) + "min" : ms < 86400000 ? (ms / 3600000).toFixed(1) + "h" : (ms / 86400000).toFixed(1) + "d");

const tools = [
  {
    name: "redis_status",
    readOnly: true,
    description: "查看 Redis 是否连得上，以及版本、运行模式、每个库的键数量、是否只读。",
    run: async () => {
      const s = await status();
      if (!s.saved) return "还没有连接 Redis：请先在插件的「连接」里填地址。";
      if (!s.connected) return "连不上 " + s.url + "：" + s.error;
      return ["地址 " + s.url + (s.tls ? "（TLS）" : ""), "Redis " + s.version + "，" + s.mode + " 模式，已运行 " + s.uptimeDays + " 天", "只读：" + (s.readonly ? "是" : "否（给 AI 的工具始终只读）"), "各库键数：" + (s.dbs.length ? s.dbs.map(d => "db" + d.db + "=" + d.keys + "（" + d.expires + " 个有过期）").join("，") : "没有键")].join("\n");
    },
  },
  {
    name: "redis_keys",
    readOnly: true,
    description: "按模式查键（用 SCAN，不会卡住服务器），返回键名、类型、剩余过期时间。match 支持 * ? [] 通配符，比如 session:*。",
    inputSchema: { type: "object", properties: { match: { type: "string", description: "匹配模式，默认 *" }, db: { type: "number", description: "库号，默认当前连接的库" }, limit: { type: "number", description: "最多返回多少个，默认 50，最大 200" }, type: { type: "string", description: "只看某种类型：string / hash / list / set / zset / stream" } } },
    run: async a => {
      const r = await keys({ match: a.match, db: a.db, limit: Math.min(200, num(a.limit, 50, 1, 200)), type: a.type });
      if (!r.items.length) return "没有匹配「" + r.match + "」的键" + (r.done ? "（已扫完）。" : "（只扫了一部分，还没扫完，可以换更精确的模式）。");
      return r.items.map(i => i.key + "  [" + (i.type || "?") + "]  " + fmtTtl(i.ttl)).join("\n") + (r.done ? "" : "\n…还没扫完，结果不是全部（用更精确的 match 缩小范围）");
    },
  },
  {
    name: "redis_key",
    readOnly: true,
    description: "查看一个键的类型、过期时间、大小和内容（最多前 100 项；二进制值给十六进制预览；看起来像密码 / 密钥的值会被隐藏）。",
    inputSchema: { type: "object", properties: { key: { type: "string" }, db: { type: "number" } }, required: ["key"] },
    run: async a => {
      const d = await keyDetail({ key: a.key, db: a.db });
      if (!d.exists) return "键 " + d.key + " 不存在（或已过期）。";
      const head = ["键 " + d.key + "（db" + d.db + "）", "类型 " + d.type + "，" + (d.size != null ? "大小/元素数 " + d.size : "") + (d.memory != null ? "，占内存约 " + fmtBytes(d.memory) : "") + "，过期 " + fmtTtl(d.ttl) + (d.encoding ? "，编码 " + d.encoding : "")];
      const v = d.value;
      let body = "";
      const sv = x => (x.bin ? "[二进制 " + x.bytes + " 字节]" : maskText(x.t));
      if (v.kind === "string") body = v.bin ? "[二进制 " + v.bytes + " 字节]\n" + v.text : maskText(v.json || v.text) + (v.cut ? "\n…（只显示了前面一部分）" : "");
      else if (v.kind === "hash") body = v.items.map(i => i.field + " = " + (SENS.test(i.field) ? "••••••" : sv(i.value))).join("\n");
      else if (v.kind === "list") body = v.items.map(i => i.i + ": " + sv(i.value)).join("\n");
      else if (v.kind === "set") body = v.items.map(i => sv(i.value)).join("\n");
      else if (v.kind === "zset") body = v.items.map(i => sv(i.member) + "  (" + i.score + ")").join("\n");
      else if (v.kind === "stream") body = v.items.map(i => i.id + "  " + i.fields.map(f => f[0] + "=" + (SENS.test(f[0]) ? "••••••" : maskText(f[1]))).join(" ")).join("\n");
      return head.join("\n") + "\n" + body + (v.next && v.next !== "0" ? "\n…还有更多（只显示了前 " + SHOW_ITEMS + " 项）" : "");
    },
  },
  {
    name: "redis_info",
    readOnly: true,
    description: "查看 Redis 服务器的运行情况：内存、客户端数、每秒操作数、命中率、淘汰 / 过期的键、持久化和主从状态。可以指定 section（server / memory / stats / clients / replication / persistence / keyspace）看原始字段。",
    inputSchema: { type: "object", properties: { section: { type: "string" } } },
    run: async a => {
      if (a.section) {
        const s = String(a.section);
        if (!/^[a-z]+$/i.test(s)) throw new Error("section 只能是字母");
        const r = await run(c => infoOf(c, s));
        return r.sections.map(x => "# " + x.section + "\n" + x.items.map(([k, v]) => k + ":" + (SENS.test(k) ? "••••••" : v)).join("\n")).join("\n\n") || "没有这个 section";
      }
      const o = await overview();
      const c = o.cards;
      return [
        "Redis " + c.version + "，" + c.mode + "，角色 " + c.role + "，已运行 " + c.uptimeDays + " 天",
        "内存 " + c.memory + "（峰值 " + c.memoryPeak + "，上限 " + c.maxmemory + (c.maxmemoryPolicy ? "，淘汰策略 " + c.maxmemoryPolicy : "") + "），碎片率 " + c.fragmentation,
        "客户端 " + c.clients + "（阻塞 " + c.blocked + "，被拒绝的连接 " + c.rejected + "），每秒约 " + c.opsPerSec + " 次操作",
        "命中率 " + (c.hitRate == null ? "无数据" : c.hitRate + "%") + "（命中 " + c.hits + " / 未命中 " + c.misses + "），已淘汰 " + c.evicted + " 个键，已过期 " + c.expired + " 个键",
        "持久化：RDB 上次 " + (c.rdbStatus || "?") + "，AOF " + (c.aof ? "开" : "关") + (c.slaves ? "；从节点 " + c.slaves + " 个" : "") + (c.masterLink ? "；主从链路 " + c.masterLink : ""),
        "各库：" + (o.dbs.length ? o.dbs.map(d => "db" + d.db + "=" + d.keys).join("，") : "无"),
      ].join("\n");
    },
  },
  {
    name: "redis_slowlog",
    readOnly: true,
    description: "查看 Redis 的慢查询日志（最近执行得慢的命令、耗时、来源）。",
    inputSchema: { type: "object", properties: { count: { type: "number", description: "最多几条，默认 20" } } },
    run: async a => {
      const r = await slowlog({ count: num(a.count, 20, 1, 100) });
      if (!r.items.length) return "慢查询日志是空的（共 " + r.total + " 条）" + (r.thresholdUs != null ? "，慢的标准是超过 " + r.thresholdUs / 1000 + " ms。" : "。");
      return "共 " + r.total + " 条，下面是最近 " + r.items.length + " 条" + (r.thresholdUs != null ? "（慢的标准：超过 " + r.thresholdUs / 1000 + " ms）" : "") + "：\n" + r.items.map(i => new Date(i.time).toISOString().replace("T", " ").slice(0, 19) + "Z  " + i.ms + " ms  " + maskText(i.cmd) + (i.client ? "  来自 " + i.client : "")).join("\n");
    },
  },
];

const methods = {
  "rd/status": async () => status(),
  "rd/connInfo": async () => ({ ...publicCfg(), hostConns: hostConns() }),
  "rd/hostConns": async () => ({ items: hostConns() }),
  "rd/connTest": async p => connTest(p),
  "rd/connSave": async p => connSave(p),
  "rd/disconnect": async () => disconnect(),
  "rd/setReadonly": async p => setReadonly(p),
  "rd/overview": async () => overview(),
  "rd/keys": async p => keys(p),
  "rd/key": async p => keyDetail(p),
  "rd/slowlog": async p => slowlog(p),
  "rd/clients": async () => clients(),
  "rd/config": async p => configGet(p),
  "rd/write": async p => write(p),
};

// 每个 rd/* 调用先定下用哪个连接（同步，紧接着就会排队执行，不会被别的调用插队改掉）
for (const k of Object.keys(methods)) {
  const f = methods[k];
  methods[k] = async p => {
    useConn(p);
    return f(p);
  };
}

/** 宿主的连接生命周期：connection/connect 把连接（含解密后的密码）交给我们，只放内存 */
methods["connection/connect"] = async p => {
  const s = toSession(p && p.connection);
  const old = hostSess.get(s.id);
  hostSess.set(s.id, s);
  if (old && conn && sigOf(old) !== sigOf(s)) {
    conn.destroy();
    conn = null;
  }
  return { ok: true };
};
methods["connection/disconnect"] = async p => {
  const id = str((p && (p.connectionId || p.id)) || "", 200);
  hostSess.delete(id);
  if (activeId === id) {
    activeId = "";
    if (conn) {
      conn.destroy();
      conn = null;
    }
  }
  return null;
};

/** AI 调工具：宿主把选好的连接放在 lifecycle.connection 里；没有就用插件自己保存的 */
const toolByName = new Map(tools.map(t => [t.name, t]));
methods["mcp/call"] = async params => {
  const t = toolByName.get(String((params && params.tool) || ""));
  if (!t) return { content: [{ type: "text", text: "没有这个工具：" + (params && params.tool) }], isError: true };
  try {
    const lc = params && params.lifecycle && params.lifecycle.connection;
    if (lc) {
      const s = toSession(lc);
      hostSess.set(s.id, s);
      activeId = s.id;
    } else activeId = "";
    const r = await t.run((params && params.arguments) || {});
    return { content: [{ type: "text", text: typeof r === "string" ? r : JSON.stringify(r, null, 2) }] };
  } catch (e) {
    return { content: [{ type: "text", text: e instanceof Error ? e.message : String(e) }], isError: true };
  }
};

if (require.main === module) serve({ id: "redis", version: VERSION, methods, tools });

module.exports = { parseReply, encode, parseTarget, maskText, show };
