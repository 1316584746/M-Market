"use strict";
/**
 * Nacos 控制台：连接用户自己的 Nacos（1.x / 2.x 的 /nacos/v1 接口，也就是 Nacos 网页自己用的那些），
 * 提供和网页一样的功能：命名空间、配置管理（列表 / 详情 / 发布 / 删除 / 历史 / 回滚 / 监听查询 / 克隆）、
 * 服务管理（服务 / 实例 / 上下线 / 权重）、集群节点、权限控制（用户 / 角色 / 权限）。
 *
 * 安全约定：
 *  - 默认「只读模式」：任何写操作（发布、删除、上下线、改权限……）都会被后台拒绝，要到「连接」里主动关掉只读。
 *  - 给 AI 用的工具全部是只读的，并且读到的配置内容里疑似密码 / 密钥的值会被打码；完整内容只在界面里给你看。
 *  - 账号密码只存在插件数据目录里，不回传给界面，不写进工具结果和报错。不跟随重定向，避免把凭据送到别的主机。
 */
const { serve, settings } = require("./rpc.cjs");

const VERSION = require("../manifest.json").version;
const cfg = settings();
const MAX_BODY = 12 * 1024 * 1024;
const MAX_CONTENT = 1024 * 1024;

class NcError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

// ───────── 地址 ─────────

function isPrivateHost(hostname) {
  const h = String(hostname || "").replace(/^\[|\]$/g, "").toLowerCase();
  if (h === "localhost" || h.endsWith(".localhost") || h.endsWith(".local") || h === "::1") return true;
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(h);
  if (!m) return false;
  const [a, b, c, d] = m.slice(1).map(Number);
  if ([a, b, c, d].some(n => n > 255)) return false;
  return a === 127 || a === 10 || (a === 192 && b === 168) || (a === 172 && b >= 16 && b <= 31);
}

/**
 * 整理用户填的地址：去掉 # 之后的页面路由、去掉 /nacos 之后的页面路径；返回 { origin, path, namespace }。
 * 浏览器里复制来的 http://host:8848/nacos/#/configurationManagement?...&namespace=xxx 也能直接用。
 */
function parseBase(raw) {
  let u;
  try {
    u = new URL(String(raw || "").trim());
  } catch {
    throw new NcError(400, "地址不合法");
  }
  if (u.username || u.password) throw new NcError(400, "不要把账号密码写在地址里，在下面单独填写");
  if (u.protocol !== "https:" && u.protocol !== "http:") throw new NcError(400, "地址只支持 http 或 https");
  if (u.protocol === "http:" && !isPrivateHost(u.hostname)) throw new NcError(400, "公网地址请用 https；http 只允许本机或局域网");
  let namespace = "";
  const hq = /\?(.*)$/.exec(u.hash || "");
  if (hq) {
    const v = new URLSearchParams(hq[1]).get("namespace");
    if (v && /^[\w\-.:]{1,128}$/.test(v)) namespace = v;
  }
  const parts = u.pathname.split("/").filter(Boolean);
  const at = parts.findIndex(p => p.toLowerCase() === "nacos");
  let keep = at >= 0 ? parts.slice(0, at + 1) : parts;
  if (at < 0 && keep.length && /\.[a-z]{2,5}$/i.test(keep[keep.length - 1])) keep = keep.slice(0, -1); // index.html 之类
  return { origin: u.origin, path: keep.length ? "/" + keep.join("/") : "", namespace, explicit: keep.length > 0 };
}

// ───────── 请求 ─────────

function scrub(s, secrets = savedSecrets()) {
  let out = String(s ?? "");
  for (const t of secrets) if (t && String(t).length >= 3) out = out.split(String(t)).join("***");
  return out;
}
function savedSecrets() {
  const c = cfg.get();
  return [c.password, client && client.tok && client.tok.value];
}

async function readBody(res) {
  const buf = Buffer.from(await res.arrayBuffer());
  if (buf.length > MAX_BODY) throw new NcError(res.status, "Nacos 返回的内容太大，缩小范围再试");
  const text = buf.toString("utf8");
  let json;
  if (/^\s*[{[]/.test(text)) {
    try {
      json = JSON.parse(text);
    } catch {
      json = undefined;
    }
  }
  return { status: res.status, ok: res.ok, text, json, ct: (res.headers.get("content-type") || "").split(";")[0].trim() };
}

/** 单次请求（不带登录逻辑） */
async function raw(base, method, ep, o = {}) {
  const u = new URL(base + ep);
  for (const [k, v] of Object.entries(o.query || {})) if (v !== undefined && v !== null) u.searchParams.set(k, String(v));
  const headers = { accept: "application/json, text/plain, */*", "user-agent": "m-market-nacos/" + VERSION };
  if (o.token) {
    u.searchParams.set("accessToken", o.token);
    headers.accesstoken = o.token;
  }
  let body;
  if (o.form) {
    const f = new URLSearchParams();
    for (const [k, v] of Object.entries(o.form)) if (v !== undefined && v !== null) f.set(k, String(v));
    body = f.toString();
    headers["content-type"] = "application/x-www-form-urlencoded; charset=UTF-8";
  }
  let res;
  try {
    res = await fetch(u, { method, headers, body, redirect: "manual", signal: AbortSignal.timeout(o.timeout || 25000) });
  } catch (e) {
    const name = e && e.name;
    throw new NcError(0, name === "TimeoutError" || name === "AbortError" ? "连接 Nacos 超时" : "连不上 Nacos，请检查地址和端口是否可达");
  }
  if (res.status >= 300 && res.status < 400) throw new NcError(res.status, "Nacos 返回了重定向，已拒绝跟随，避免把凭据送到别的地址");
  return readBody(res);
}

/** 服务端返回的错误文字：Nacos 有时是纯文本、有时是 Spring 的 JSON */
function serverMessage(r) {
  let m = "";
  if (r.json && typeof r.json === "object") m = String(r.json.message || r.json.error || r.json.data || "");
  else if (r.ct !== "text/html") m = r.text;
  else m = ((/<title[^>]*>([^<]{1,80})/i.exec(r.text) || [])[1] || "").trim();
  return scrub(m.replace(/\s+/g, " ").trim()).slice(0, 240);
}

function failOf(r) {
  const m = serverMessage(r);
  if (r.status === 401 || r.status === 403) return new NcError(r.status, "没有权限或登录失效（" + r.status + "）" + (m ? "：" + m : ""));
  if (r.status === 404) return new NcError(404, "接口不存在（404）：地址不是 Nacos，或这个 Nacos 版本不支持这个功能" + (m && r.ct !== "text/html" ? "：" + m : ""));
  if (r.status === 410) return new NcError(410, "这个版本的 Nacos 已经不再提供这个接口（410）" + (m ? "：" + m : ""));
  if (r.status >= 500) return new NcError(r.status, "Nacos 服务端出错（" + r.status + "）" + (m ? "：" + m : ""));
  return new NcError(r.status, m || "Nacos 返回 " + r.status);
}

class Client {
  constructor(base, user, password) {
    this.base = base;
    this.user = user || "";
    this.password = password || "";
    this.tok = null; // { value, exp }
  }
  async login(force) {
    if (!this.user) return "";
    if (!force && this.tok && Date.now() < this.tok.exp) return this.tok.value;
    const r = await raw(this.base, "POST", "/v1/auth/login", { form: { username: this.user, password: this.password }, timeout: 15000 });
    if (r.status === 404) {
      // 服务端没开鉴权：不用登录
      this.tok = { value: "", exp: Date.now() + 5 * 60000 };
      return "";
    }
    if (r.status === 403 || r.status === 401 || (r.status === 500 && /unknown user|user not found|password/i.test(r.text))) {
      throw new NcError(403, "账号或密码不对");
    }
    if (!r.ok || !r.json || !r.json.accessToken) throw failOf(r);
    const ttl = Number(r.json.tokenTtl) > 0 ? Number(r.json.tokenTtl) : 18000;
    this.tok = { value: String(r.json.accessToken), exp: Date.now() + Math.max(30, ttl - 60) * 1000 };
    return this.tok.value;
  }
  /** 带登录的请求；token 失效时自动重新登录一次 */
  async req(method, ep, o = {}) {
    let r = await raw(this.base, method, ep, { ...o, token: await this.login(false) });
    if ((r.status === 401 || r.status === 403) && this.user) {
      r = await raw(this.base, method, ep, { ...o, token: await this.login(true) });
    }
    return r;
  }
  async ok(method, ep, o) {
    const r = await this.req(method, ep, o);
    if (!r.ok) throw failOf(r);
    return r;
  }
}

let client = null;
let clientKey = "";
function cli() {
  const c = cfg.get();
  if (!c.url) throw new NcError(400, "还没有连接：先到「连接」里填写 Nacos 地址");
  const key = [c.url, c.user || "", c.password || ""].join("\u0000");
  if (!client || key !== clientKey) {
    client = new Client(c.url, c.user, c.password);
    clientKey = key;
    nsCache = null;
  }
  return client;
}

function readonly() {
  return cfg.get().readonly !== false;
}
function needWrite() {
  if (readonly()) throw new NcError(403, "现在是只读模式，不能修改。要改请先到「连接」里关闭只读模式");
}

// ───────── 参数检查 ─────────

const nsId = x => {
  const s = String(x ?? "").trim();
  if (s === "public") return "";
  if (!/^[\w\-.:]{0,128}$/.test(s)) throw new NcError(400, "命名空间 ID 不合法");
  return s;
};
const nm = (x, what, max = 256) => {
  const s = String(x ?? "").trim();
  if (!s) throw new NcError(400, what + "不能为空");
  if (s.length > max || /[\u0000-\u001f]/.test(s)) throw new NcError(400, what + "不合法");
  return s;
};
const opt = (x, max = 1024) => {
  const s = String(x ?? "").trim();
  if (s.length > max || /[\u0000-\u0008\u000b\u000c\u000e-\u001f]/.test(s)) throw new NcError(400, "参数不合法");
  return s;
};
const pageOf = (p, def = 20) => ({ pageNo: Math.max(1, Math.floor(Number(p.pageNo) || 1)), pageSize: Math.min(200, Math.max(1, Math.floor(Number(p.pageSize) || def))) });
const CONFIG_TYPES = ["text", "json", "xml", "yaml", "html", "properties", "toml"];

function ts(v) {
  if (v == null || v === "") return 0;
  if (typeof v === "number") return v;
  const n = Date.parse(String(v));
  return Number.isFinite(n) ? n : 0;
}
const str = v => (v == null ? "" : String(v));
const arr = v => (Array.isArray(v) ? v : []);

// ───────── 连接 ─────────

/** 看这个地址是不是 Nacos、什么版本。3.x 把 v1 接口去掉了，这里明确告诉用户 */
async function detect(base) {
  const r = await raw(base, "GET", "/v1/console/server/state", { timeout: 15000 });
  if (r.status === 200 && r.json && (r.json.version || r.json.standalone_mode || r.json.function_mode)) {
    return { version: str(r.json.version), mode: str(r.json.standalone_mode), auth: r.json.auth_enabled !== "false" && r.json.auth_enabled !== false };
  }
  if (r.status === 401 || r.status === 403) return { version: "", mode: "", auth: true };
  let v3 = null;
  try {
    v3 = await raw(base, "GET", "/v3/console/server/state", { timeout: 10000 });
  } catch {
    v3 = null;
  }
  if (v3 && v3.status === 200 && v3.json && JSON.stringify(v3.json).includes('"version"')) {
    throw new NcError(400, "这是 Nacos 3.x：3.x 去掉了 /v1 接口，这个插件暂时只支持 Nacos 1.x / 2.x");
  }
  if (r.status === 404 || r.status === 410 || !r.json) {
    if (r.status === 404 || r.ct === "text/html" || !r.text) throw new NcError(404, "这个地址不像 Nacos（找不到 /v1/console/server/state）。Nacos 默认地址是 http://主机:8848/nacos");
  }
  throw failOf(r);
}

function shape(c) {
  return {
    connected: true,
    saved: true,
    url: c.url,
    version: c.version || "",
    mode: c.mode || "",
    username: c.user || "",
    readonly: c.readonly !== false,
    namespace: str(c.namespace),
  };
}

async function connect(p) {
  const given = parseBase(p.url);
  const cands = given.explicit ? [given.origin + given.path] : [given.origin + "/nacos", given.origin];
  let base = "";
  let info = null;
  let firstErr = null;
  for (const c of cands) {
    try {
      info = await detect(c);
      base = c;
      break;
    } catch (e) {
      if (!firstErr || (firstErr.status === 404 && e.status !== 404)) firstErr = e;
    }
  }
  if (!info) throw firstErr || new NcError(0, "连不上 Nacos");

  const saved = cfg.get();
  const user = String(p.username || "").trim();
  if (user && (/[\r\n\0]/.test(user) || user.length > 256)) throw new NcError(400, "账号格式不对");
  let password = String(p.password ?? "");
  if (user && !password && saved.user === user && saved.url === base) password = String(saved.password || "");
  if (user && !password) throw new NcError(400, "密码不能为空");
  if (password.length > 1024 || /[\r\n\0]/.test(password)) throw new NcError(400, "密码格式不对");

  const test = new Client(base, user, password);
  await test.login(true);
  const r = await test.req("GET", "/v1/console/namespaces", { timeout: 20000 });
  if (r.status === 401 || r.status === 403) {
    throw new NcError(403, user ? "账号没有权限访问控制台接口：" + serverMessage(r) : "这个 Nacos 开启了登录：请填写账号和密码");
  }
  if (!r.ok) throw failOf(r);

  const ns = given.namespace || (saved.url === base ? str(saved.namespace) : "");
  const next = {
    url: base,
    user,
    password: user ? password : "",
    version: info.version,
    mode: info.mode,
    namespace: ns,
    readonly: p.writable === true ? false : p.writable === false ? true : saved.readonly !== false,
  };
  cfg.set(next);
  client = test;
  clientKey = [next.url, next.user, next.password].join("\u0000");
  nsCache = null;
  return shape(next);
}

function disconnect() {
  cfg.set({ url: "", user: "", password: "", version: "", mode: "", namespace: "", readonly: true });
  client = null;
  clientKey = "";
  nsCache = null;
  return { connected: false, saved: false, url: "" };
}

async function status() {
  const c = cfg.get();
  if (!c.url) return { connected: false, saved: false, url: "", readonly: true };
  try {
    const info = await detect(c.url);
    const t = await cli().req("GET", "/v1/console/namespaces", { timeout: 15000 });
    if (!t.ok) throw failOf(t);
    const next = { ...c, version: info.version || c.version, mode: info.mode || c.mode };
    return shape(next);
  } catch (e) {
    return { connected: false, saved: true, url: c.url, username: c.user || "", readonly: c.readonly !== false, namespace: str(c.namespace), version: str(c.version), error: scrub(e.message) };
  }
}

function setReadonly(p) {
  if (!cfg.get().url) throw new NcError(400, "还没有连接");
  cfg.set({ readonly: p.readonly !== false });
  return { readonly: readonly() };
}
function setNamespace(p) {
  const ns = nsId(p.namespace);
  cfg.set({ namespace: ns });
  return { namespace: ns };
}

// ───────── 命名空间 ─────────

let nsCache = null;
async function namespaces(force) {
  if (!force && nsCache && Date.now() - nsCache.at < 30000) return nsCache.items;
  const r = await cli().ok("GET", "/v1/console/namespaces");
  const list = arr(r.json && (r.json.data || r.json));
  const items = list.map(n => ({
    id: str(n.namespace),
    name: str(n.namespaceShowName || n.namespace) || "public",
    desc: str(n.namespaceDesc),
    quota: Number(n.quota) || 0,
    configCount: Number(n.configCount) || 0,
    type: Number(n.type) || 0,
  }));
  if (!items.some(n => n.id === "")) items.unshift({ id: "", name: "public", desc: "", quota: 0, configCount: 0, type: 0 });
  nsCache = { at: Date.now(), items };
  return items;
}
async function nsList() {
  return { items: await namespaces(true), current: str(cfg.get().namespace), readonly: readonly() };
}
/** 工具里的命名空间参数：可以是 id 或名称；不填用界面里选的那个 */
async function resolveNs(x) {
  if (x === undefined || x === null || x === "") return str(cfg.get().namespace);
  const s = String(x).trim();
  if (s === "public") return "";
  const list = await namespaces();
  const hit = list.find(n => n.id === s) || list.find(n => n.name.toLowerCase() === s.toLowerCase());
  return hit ? hit.id : nsId(s);
}
async function nsCreate(p) {
  needWrite();
  const name = nm(p.name, "名称", 128);
  const id = opt(p.id, 128);
  if (id && !/^[\w\-.:]{1,128}$/.test(id)) throw new NcError(400, "命名空间 ID 只能含字母、数字、下划线、横线、点、冒号");
  const form = { namespaceName: name, namespaceDesc: opt(p.desc, 256) || name, customNamespaceId: id || undefined };
  if (!id) form.customNamespaceId = require("node:crypto").randomUUID();
  const r = await cli().ok("POST", "/v1/console/namespaces", { form });
  if (String(r.text).trim() === "false") throw new NcError(400, "创建失败：名称或 ID 可能已存在");
  nsCache = null;
  return { ok: true, id: form.customNamespaceId };
}
async function nsUpdate(p) {
  needWrite();
  const id = nsId(p.id);
  if (!id) throw new NcError(400, "public 命名空间不能修改");
  const name = nm(p.name, "名称", 128);
  const r = await cli().ok("PUT", "/v1/console/namespaces", { form: { namespace: id, namespaceShowName: name, namespaceDesc: opt(p.desc, 256) || name } });
  if (String(r.text).trim() === "false") throw new NcError(400, "修改失败");
  nsCache = null;
  return { ok: true };
}
async function nsDelete(p) {
  needWrite();
  const id = nsId(p.id);
  if (!id) throw new NcError(400, "public 命名空间不能删除");
  const r = await cli().ok("DELETE", "/v1/console/namespaces", { query: { namespaceId: id } });
  if (String(r.text).trim() === "false") throw new NcError(400, "删除失败");
  if (str(cfg.get().namespace) === id) cfg.set({ namespace: "" });
  nsCache = null;
  return { ok: true };
}

// ───────── 配置 ─────────

const pageShape = (j, map) => {
  const o = j || {};
  const items = arr(o.pageItems).map(map);
  return { total: Number(o.totalCount) || items.length, pageNo: Number(o.pageNumber) || 1, pages: Number(o.pagesAvailable) || 1, items };
};

async function configList(p) {
  const ns = nsId(p.ns ?? cfg.get().namespace);
  const { pageNo, pageSize } = pageOf(p);
  const blur = p.mode !== "accurate";
  // Nacos 的模糊查询只认 * 通配符：「ca-」会被当成精确匹配 → 什么都查不到。网页是在两头自动补 *，这里照做（用户自己写了 * 就尊重）
  const like = v => {
    const s = opt(v, 256);
    return blur && s && !s.includes("*") ? "*" + s + "*" : s;
  };
  const query = {
    search: blur ? "blur" : "accurate",
    dataId: like(p.dataId),
    group: like(p.group),
    appName: opt(p.appName, 128),
    config_tags: opt(p.tags, 256),
    pageNo,
    pageSize,
    tenant: ns,
  };
  const r = await cli().ok("GET", "/v1/cs/configs", { query });
  const out = pageShape(r.json, c => ({ id: str(c.id), dataId: str(c.dataId), group: str(c.group), appName: str(c.appName), type: str(c.type), md5: str(c.md5), size: str(c.content).length }));
  out.pageNo = pageNo;
  return out;
}

function configShape(j, ns, dataId, group) {
  return {
    exists: true,
    ns,
    dataId: str(j.dataId || dataId),
    group: str(j.group || group),
    content: str(j.content),
    md5: str(j.md5),
    type: str(j.type) || "text",
    desc: str(j.desc),
    appName: str(j.appName),
    tags: str(j.configTags),
    createTime: ts(j.createTime),
    modifyTime: ts(j.modifyTime),
    createUser: str(j.createUser),
    createIp: str(j.createIp),
  };
}

async function configGet(p) {
  const ns = nsId(p.ns ?? cfg.get().namespace);
  const dataId = nm(p.dataId, "Data ID");
  const group = nm(p.group, "Group");
  const c = cli();
  const query = { show: "all", dataId, group, tenant: ns };
  const r = await c.req("GET", "/v1/cs/configs", { query });
  if (r.status === 404) return { exists: false, ns, dataId, group };
  if (!r.ok) throw failOf(r);
  if (r.json && typeof r.json === "object" && "content" in r.json) return configShape(r.json, ns, dataId, group);
  // 老版本不支持 show=all：只拿得到正文
  return configShape({ content: r.text }, ns, dataId, group);
}

async function configPublish(p) {
  needWrite();
  const ns = nsId(p.ns ?? cfg.get().namespace);
  const dataId = nm(p.dataId, "Data ID");
  const group = nm(p.group, "Group");
  const content = String(p.content ?? "");
  if (!content.trim()) throw new NcError(400, "配置内容不能为空");
  if (content.length > MAX_CONTENT) throw new NcError(400, "配置内容超过 1MB");
  const type = String(p.type || "text").toLowerCase();
  if (!CONFIG_TYPES.includes(type)) throw new NcError(400, "不支持的格式：" + type);
  if (p.isNew) {
    const cur = await configGet({ ns, dataId, group });
    if (cur.exists) throw new NcError(409, "已经有同名配置（Data ID + Group 相同），换个名字，或者去编辑那一条");
  }
  const form = { dataId, group, content, tenant: ns, type, desc: opt(p.desc, 1024) || undefined, appName: opt(p.appName, 128) || undefined, config_tags: opt(p.tags, 256) || undefined };
  if (p.casMd5) form.casMd5 = opt(p.casMd5, 64);
  const r = await cli().ok("POST", "/v1/cs/configs", { form });
  if (String(r.text).trim() === "false") {
    throw new NcError(409, p.casMd5 ? "没有发布：这条配置在你打开之后被别人改过了。刷新后重新改" : "发布失败（服务端返回 false）");
  }
  return { ok: true };
}

async function configDelete(p) {
  needWrite();
  const ns = nsId(p.ns ?? cfg.get().namespace);
  const dataId = nm(p.dataId, "Data ID");
  const group = nm(p.group, "Group");
  const r = await cli().ok("DELETE", "/v1/cs/configs", { query: { dataId, group, tenant: ns } });
  if (String(r.text).trim() === "false") throw new NcError(404, "删除失败：配置不存在，或已经被删掉了");
  return { ok: true };
}

const OP = { I: "新增", U: "更新", D: "删除" };
async function historyList(p) {
  const ns = nsId(p.ns ?? cfg.get().namespace);
  const dataId = nm(p.dataId, "Data ID");
  const group = nm(p.group, "Group");
  const { pageNo, pageSize } = pageOf(p, 10);
  const r = await cli().ok("GET", "/v1/cs/history", { query: { search: "accurate", dataId, group, tenant: ns, pageNo, pageSize } });
  const out = pageShape(r.json, h => ({ nid: str(h.id), opType: str(h.opType).trim(), op: OP[str(h.opType).trim()] || str(h.opType), user: str(h.srcUser), ip: str(h.srcIp), time: ts(h.lastModifiedTime || h.createdTime), md5: str(h.md5) }));
  out.pageNo = pageNo;
  return out;
}
async function historyGet(p) {
  const ns = nsId(p.ns ?? cfg.get().namespace);
  const dataId = nm(p.dataId, "Data ID");
  const group = nm(p.group, "Group");
  const nid = nm(p.nid, "版本号", 40);
  if (!/^\d+$/.test(nid)) throw new NcError(400, "版本号不合法");
  const r = await cli().ok("GET", "/v1/cs/history", { query: { dataId, group, tenant: ns, nid } });
  const h = r.json || {};
  return { nid, opType: str(h.opType).trim(), op: OP[str(h.opType).trim()] || str(h.opType), user: str(h.srcUser), ip: str(h.srcIp), time: ts(h.lastModifiedTime || h.createdTime), md5: str(h.md5), content: str(h.content), appName: str(h.appName), type: str(h.type) };
}
async function listeners(p) {
  const ns = nsId(p.ns ?? cfg.get().namespace);
  const dataId = nm(p.dataId, "Data ID");
  const group = nm(p.group, "Group");
  const r = await cli().ok("GET", "/v1/cs/configs/listener", { query: { dataId, group, tenant: ns } });
  const j = r.json || {};
  const map = j.lisentersGroupkeyIpMap || j.listenersGroupkeyStatus || j.listenersGroupKeyStatus || {};
  return { items: Object.keys(map).sort().map(ip => ({ ip, md5: str(map[ip]) })) };
}
async function configClone(p) {
  needWrite();
  const ns = nsId(p.ns ?? cfg.get().namespace);
  const to = nsId(p.toNs);
  if (ns === to) throw new NcError(400, "目标命名空间和当前的一样");
  const src = await configGet({ ns, dataId: p.dataId, group: p.group });
  if (!src.exists) throw new NcError(404, "原配置不存在");
  const dst = await configGet({ ns: to, dataId: src.dataId, group: src.group });
  if (dst.exists && !p.overwrite) throw new NcError(409, "目标命名空间里已经有同名配置");
  await configPublish({ ns: to, dataId: src.dataId, group: src.group, content: src.content, type: src.type, desc: src.desc, appName: src.appName, tags: src.tags });
  return { ok: true };
}

// ───────── 服务 ─────────

async function serviceList(p) {
  const ns = nsId(p.ns ?? cfg.get().namespace);
  const { pageNo, pageSize } = pageOf(p);
  const r = await cli().ok("GET", "/v1/ns/catalog/services", { query: { hasIpCount: "true", withInstances: "false", pageNo, pageSize, serviceNameParam: opt(p.name, 256), groupNameParam: opt(p.group, 256), namespaceId: ns } });
  const j = r.json || {};
  const items = arr(j.serviceList).map(s => ({ name: str(s.name), group: str(s.groupName), clusterCount: Number(s.clusterCount) || 0, ipCount: Number(s.ipCount) || 0, healthy: Number(s.healthyInstanceCount) || 0, trigger: s.triggerFlag === true || s.triggerFlag === "true" }));
  return { total: Number(j.count) || items.length, pageNo, items };
}
const jsonObj = v => {
  if (v && typeof v === "object") return v;
  try {
    const o = JSON.parse(String(v || "{}"));
    return o && typeof o === "object" ? o : {};
  } catch {
    return {};
  }
};
async function serviceGet(p) {
  const ns = nsId(p.ns ?? cfg.get().namespace);
  const name = nm(p.name, "服务名");
  const group = opt(p.group, 256) || "DEFAULT_GROUP";
  const r = await cli().ok("GET", "/v1/ns/catalog/service", { query: { serviceName: name, groupName: group, namespaceId: ns } });
  const j = r.json || {};
  const s = j.service || {};
  return {
    ns,
    name: str(s.name || name),
    group: str(s.groupName || group),
    protectThreshold: Number(s.protectThreshold) || 0,
    metadata: jsonObj(s.metadata),
    selector: str((s.selector && s.selector.type) || "none"),
    clusters: arr(j.clusters).map(c => ({ name: str(c.name), checker: str(c.healthChecker && c.healthChecker.type), port: Number(c.defaultPort || c.defaultCheckPort) || 0, metadata: jsonObj(c.metadata) })),
  };
}
async function serviceSave(p) {
  needWrite();
  const ns = nsId(p.ns ?? cfg.get().namespace);
  const name = nm(p.name, "服务名");
  const group = opt(p.group, 256) || "DEFAULT_GROUP";
  const th = Number(p.protectThreshold);
  if (!(th >= 0 && th <= 1)) throw new NcError(400, "保护阈值要在 0 到 1 之间");
  const md = jsonObj(p.metadata);
  const sel = String(p.selector || "none") === "label" ? { type: "label", expression: opt(p.expression, 512) } : { type: "none" };
  const form = { serviceName: name, groupName: group, namespaceId: ns, protectThreshold: String(th), metadata: JSON.stringify(md), selector: JSON.stringify(sel) };
  if (p.isNew) {
    const r = await cli().ok("POST", "/v1/ns/service", { form });
    if (!/ok|true/i.test(String(r.text))) throw new NcError(400, "创建失败：" + serverMessage(r));
  } else {
    const r = await cli().ok("PUT", "/v1/ns/service", { form });
    if (!/ok|true/i.test(String(r.text))) throw new NcError(400, "保存失败：" + serverMessage(r));
  }
  return { ok: true };
}
async function serviceDelete(p) {
  needWrite();
  const ns = nsId(p.ns ?? cfg.get().namespace);
  const name = nm(p.name, "服务名");
  const group = opt(p.group, 256) || "DEFAULT_GROUP";
  await cli().ok("DELETE", "/v1/ns/service", { query: { serviceName: name, groupName: group, namespaceId: ns } });
  return { ok: true };
}
async function instanceList(p) {
  const ns = nsId(p.ns ?? cfg.get().namespace);
  const name = nm(p.name, "服务名");
  const group = opt(p.group, 256) || "DEFAULT_GROUP";
  const { pageNo, pageSize } = pageOf(p, 50);
  const r = await cli().ok("GET", "/v1/ns/catalog/instances", { query: { serviceName: name, groupName: group, clusterName: opt(p.cluster, 128), namespaceId: ns, pageNo, pageSize } });
  const j = r.json || {};
  const list = arr(j.list || j.hosts);
  return {
    total: Number(j.count) || list.length,
    pageNo,
    items: list.map(i => ({ ip: str(i.ip), port: Number(i.port) || 0, weight: Number(i.weight), healthy: i.healthy !== false, enabled: i.enabled !== false, ephemeral: i.ephemeral !== false, cluster: str(i.clusterName), metadata: jsonObj(i.metadata), instanceId: str(i.instanceId) })),
  };
}
async function instanceUpdate(p) {
  needWrite();
  const ns = nsId(p.ns ?? cfg.get().namespace);
  const name = nm(p.name, "服务名");
  const group = opt(p.group, 256) || "DEFAULT_GROUP";
  const ip = nm(p.ip, "IP", 128);
  const port = Math.floor(Number(p.port));
  if (!(port > 0 && port < 65536)) throw new NcError(400, "端口不合法");
  const weight = Number(p.weight);
  if (!(weight >= 0 && weight <= 10000)) throw new NcError(400, "权重要在 0 到 10000 之间");
  const form = { serviceName: name, groupName: group, namespaceId: ns, clusterName: opt(p.cluster, 128) || "DEFAULT", ip, port: String(port), ephemeral: p.ephemeral === false ? "false" : "true", weight: String(weight), enabled: p.enabled === false ? "false" : "true", metadata: JSON.stringify(jsonObj(p.metadata)) };
  const r = await cli().ok("PUT", "/v1/ns/instance", { form });
  if (!/ok|true/i.test(String(r.text))) throw new NcError(400, "保存失败：" + serverMessage(r));
  return { ok: true };
}
async function subscribers(p) {
  const ns = nsId(p.ns ?? cfg.get().namespace);
  const name = nm(p.name, "服务名");
  const group = opt(p.group, 256) || "DEFAULT_GROUP";
  const r = await cli().req("GET", "/v1/ns/service/subscribers", { query: { serviceName: name, groupName: group, namespaceId: ns, pageNo: 1, pageSize: 100 } });
  if (r.status === 404) return { supported: false, items: [] };
  if (!r.ok) throw failOf(r);
  const j = r.json || {};
  return { supported: true, total: Number(j.count) || 0, items: arr(j.subscribers).map(s => ({ addr: str(s.addrStr || s.ip), agent: str(s.agent), app: str(s.app) })) };
}

// ───────── 集群 ─────────

async function cluster() {
  const c = cli();
  const r = await c.req("GET", "/v1/core/cluster/nodes", { query: { withInstances: "false", pageNo: 1, pageSize: 100 } });
  if (r.ok && r.json) {
    const list = arr(r.json.data || r.json);
    return {
      items: list.map(n => {
        const ext = n.extendInfo || {};
        return { address: str(n.address || n.ip + ":" + n.port), state: str(n.state), version: str((n.abilities && n.abilities.version) || ext.version || n.version), lastRefresh: ts(ext.lastRefreshTime), failCount: Number(n.failAccessCnt) || 0 };
      }),
    };
  }
  const r2 = await c.req("GET", "/v1/ns/operator/servers", {});
  if (!r2.ok) throw failOf(r.ok ? r2 : r);
  return { items: arr(r2.json && r2.json.servers).map(s => ({ address: str(s.ip) + ":" + str(s.servePort), state: s.alive ? "UP" : "DOWN", version: "", lastRefresh: Number(s.lastRefTime) || 0, failCount: 0 })) };
}

// ───────── 权限 ─────────

const AUTH = {
  users: { path: "/v1/auth/users", list: j => pageShape(j, u => ({ username: str(u.username) })), create: p => ({ username: nm(p.username, "用户名", 128), password: needPw(p.password) }), key: p => ({ username: nm(p.username, "用户名", 128) }) },
  roles: { path: "/v1/auth/roles", list: j => pageShape(j, u => ({ role: str(u.role), username: str(u.username) })), create: p => ({ role: nm(p.role, "角色", 128), username: nm(p.username, "用户名", 128) }), key: p => ({ role: nm(p.role, "角色", 128), username: nm(p.username, "用户名", 128) }) },
  permissions: { path: "/v1/auth/permissions", list: j => pageShape(j, u => ({ role: str(u.role), resource: str(u.resource), action: str(u.action) })), create: p => ({ role: nm(p.role, "角色", 128), resource: nm(p.resource, "资源", 512), action: actionOf(p.action) }), key: p => ({ role: nm(p.role, "角色", 128), resource: nm(p.resource, "资源", 512), action: actionOf(p.action) }) },
};
function needPw(x) {
  const s = String(x ?? "");
  if (s.length < 1 || s.length > 1024 || /[\r\n\0]/.test(s)) throw new NcError(400, "密码格式不对");
  return s;
}
function actionOf(x) {
  const s = String(x || "").toLowerCase();
  if (s !== "r" && s !== "w" && s !== "rw") throw new NcError(400, "权限类型只能是 r、w 或 rw");
  return s;
}
function authKind(k) {
  const a = AUTH[String(k)];
  if (!a) throw new NcError(400, "不认识的类型");
  return a;
}
async function authList(p) {
  const a = authKind(p.kind);
  const { pageNo, pageSize } = pageOf(p);
  const key = String(p.kind) === "users" ? "username" : String(p.kind) === "roles" ? "role" : "role";
  const query = { pageNo, pageSize, search: "blur", [key]: opt(p.search, 128) };
  const r = await cli().ok("GET", a.path, { query });
  const out = a.list(r.json);
  out.pageNo = pageNo;
  return out;
}
async function authCreate(p) {
  needWrite();
  const a = authKind(p.kind);
  await cli().ok("POST", a.path, { form: a.create(p) });
  return { ok: true };
}
async function authDelete(p) {
  needWrite();
  const a = authKind(p.kind);
  await cli().ok("DELETE", a.path, { query: a.key(p) });
  return { ok: true };
}
async function userPassword(p) {
  needWrite();
  await cli().ok("PUT", "/v1/auth/users", { form: { username: nm(p.username, "用户名", 128), newPassword: needPw(p.password) } });
  return { ok: true };
}

// ───────── 给 AI 的文字：打码 ─────────

const SECRET_KEY = "pass(?:word|wd)?|pwd|secret|token|access[-_.]?key|private[-_.]?key|credential|api[-_.]?key|auth[-_.]?key|sign[-_.]?key";
const SECRET_LINE = new RegExp('^(\\s*[-#]?\\s*"?[\\w.\\-\\[\\]]*(?:' + SECRET_KEY + ')[\\w.\\-\\[\\]]*"?\\s*[:=]\\s*)(.*?)(\\s*,?\\s*)$', "i");
const SECRET_INLINE = new RegExp('("[\\w.\\-]*(?:' + SECRET_KEY + ')[\\w.\\-]*"\\s*:\\s*)("(?:[^"\\\\]|\\\\.)*"|[^,}\\s]+)', "gi");
const URL_CRED = /(\b[a-z][a-z0-9+.-]*:\/\/[^\s:/@]+:)([^\s@/]+)(@)/gi;
/** 配置内容里疑似密码 / 密钥 / 令牌的值打成 ******，连接串里的密码也打码 */
function maskSecrets(text) {
  return String(text)
    .split(/\r?\n/)
    .map(line => {
      let l = line.replace(URL_CRED, "$1******$3").replace(SECRET_INLINE, '$1"******"');
      const m = SECRET_LINE.exec(l);
      if (m && m[2] && !/^["']?\*{6}["']?$/.test(m[2])) l = m[1] + (/^["']/.test(m[2]) ? '"******"' : "******") + m[3];
      return l;
    })
    .join("\n");
}

const fmtTime = t => (t ? new Date(t).toISOString().replace("T", " ").slice(0, 19) + "Z" : "—");
const NS_PROP = { type: "string", description: "命名空间 ID 或名称；不填用界面里当前选的；public 填 public" };

serve({
  id: "nacos",
  version: VERSION,
  methods: {
    "nc/status": async () => status(),
    "nc/connect": async p => connect(p || {}),
    "nc/disconnect": async () => disconnect(),
    "nc/setReadonly": async p => setReadonly(p || {}),
    "nc/setNamespace": async p => setNamespace(p || {}),
    "nc/namespaces": async () => nsList(),
    "nc/nsCreate": async p => nsCreate(p || {}),
    "nc/nsUpdate": async p => nsUpdate(p || {}),
    "nc/nsDelete": async p => nsDelete(p || {}),
    "nc/configs": async p => configList(p || {}),
    "nc/config": async p => configGet(p || {}),
    "nc/configPublish": async p => configPublish(p || {}),
    "nc/configDelete": async p => configDelete(p || {}),
    "nc/configClone": async p => configClone(p || {}),
    "nc/history": async p => historyList(p || {}),
    "nc/historyItem": async p => historyGet(p || {}),
    "nc/listeners": async p => listeners(p || {}),
    "nc/services": async p => serviceList(p || {}),
    "nc/service": async p => serviceGet(p || {}),
    "nc/serviceSave": async p => serviceSave(p || {}),
    "nc/serviceDelete": async p => serviceDelete(p || {}),
    "nc/instances": async p => instanceList(p || {}),
    "nc/instanceUpdate": async p => instanceUpdate(p || {}),
    "nc/subscribers": async p => subscribers(p || {}),
    "nc/cluster": async () => cluster(),
    "nc/authList": async p => authList(p || {}),
    "nc/authCreate": async p => authCreate(p || {}),
    "nc/authDelete": async p => authDelete(p || {}),
    "nc/userPassword": async p => userPassword(p || {}),
  },
  tools: [
    {
      name: "nacos_status",
      description: "查看已保存的 Nacos 是否连得上，以及版本、模式、当前命名空间、是否只读。不返回密码。",
      readOnly: true,
      inputSchema: { type: "object", properties: {} },
      run: async () => {
        const s = await status();
        if (!s.saved || !s.url) return "还没连接 Nacos。";
        if (!s.connected) return "已保存连接，但现在连不上：" + (s.error || "未知错误");
        return `地址 ${s.url}\n版本 ${s.version || "未知"}${s.mode ? "（" + s.mode + "）" : ""}\n当前命名空间 ${s.namespace || "public"}\n插件模式 ${s.readonly ? "只读" : "可写（AI 工具仍然只读）"}`;
      },
    },
    {
      name: "nacos_namespaces",
      description: "列出所有命名空间（名称、ID、配置数）。",
      readOnly: true,
      inputSchema: { type: "object", properties: {} },
      run: async () => (await namespaces(true)).map(n => `${n.name}  id=${n.id || "（public，空）"}  配置 ${n.configCount}/${n.quota || "?"}${n.desc ? "  " + n.desc : ""}`).join("\n"),
    },
    {
      name: "nacos_configs",
      description: "查配置列表（只有名字，不含内容）。可按 Data ID、Group、应用名过滤，默认模糊匹配。要看内容用 nacos_config。",
      readOnly: true,
      inputSchema: { type: "object", properties: { namespace: NS_PROP, data_id: { type: "string", description: "Data ID，可含 * 模糊" }, group: { type: "string" }, app: { type: "string", description: "应用名" }, exact: { type: "boolean", description: "精确匹配，默认模糊" }, page: { type: "number" }, page_size: { type: "number", description: "默认 30，最多 100" } } },
      run: async a => {
        const ns = await resolveNs(a.namespace);
        const r = await configList({ ns, dataId: a.data_id, group: a.group, appName: a.app, mode: a.exact ? "accurate" : "blur", pageNo: a.page, pageSize: Math.min(100, Number(a.page_size) || 30) });
        return r.items.length ? `共 ${r.total} 条（第 ${r.pageNo} 页）\n` + r.items.map(c => `${c.dataId}  [${c.group}]${c.type ? "  " + c.type : ""}${c.appName ? "  app=" + c.appName : ""}`).join("\n") : "没有符合的配置。";
      },
    },
    {
      name: "nacos_config",
      description: "读取一条配置的内容和属性。疑似密码、密钥、令牌的值会被打成 ******（完整内容只在界面里显示）。",
      readOnly: true,
      inputSchema: { type: "object", properties: { namespace: NS_PROP, data_id: { type: "string" }, group: { type: "string", description: "默认 DEFAULT_GROUP" } }, required: ["data_id"] },
      run: async a => {
        const ns = await resolveNs(a.namespace);
        const c = await configGet({ ns, dataId: a.data_id, group: a.group || "DEFAULT_GROUP" });
        if (!c.exists) return "没有这条配置。";
        return `${c.dataId} [${c.group}] 格式 ${c.type}  md5 ${c.md5}\n修改时间 ${fmtTime(c.modifyTime)}${c.desc ? "\n描述 " + c.desc : ""}\n（已隐藏疑似密钥的值）\n\n` + maskSecrets(c.content);
      },
    },
    {
      name: "nacos_config_history",
      description: "查一条配置的历史版本（时间、操作类型、操作人、来源 IP）。",
      readOnly: true,
      inputSchema: { type: "object", properties: { namespace: NS_PROP, data_id: { type: "string" }, group: { type: "string", description: "默认 DEFAULT_GROUP" }, page_size: { type: "number", description: "默认 10" } }, required: ["data_id"] },
      run: async a => {
        const ns = await resolveNs(a.namespace);
        const r = await historyList({ ns, dataId: a.data_id, group: a.group || "DEFAULT_GROUP", pageSize: a.page_size });
        return r.items.length ? `共 ${r.total} 条\n` + r.items.map(h => `${fmtTime(h.time)}  ${h.op}  ${h.user || "—"}  ${h.ip || ""}`).join("\n") : "没有历史版本。";
      },
    },
    {
      name: "nacos_services",
      description: "列出服务（名称、分组、实例数、健康实例数）。可按服务名过滤。",
      readOnly: true,
      inputSchema: { type: "object", properties: { namespace: NS_PROP, name: { type: "string", description: "服务名，模糊匹配" }, group: { type: "string" }, page: { type: "number" }, page_size: { type: "number", description: "默认 30" } } },
      run: async a => {
        const ns = await resolveNs(a.namespace);
        const r = await serviceList({ ns, name: a.name, group: a.group, pageNo: a.page, pageSize: Math.min(100, Number(a.page_size) || 30) });
        return r.items.length ? `共 ${r.total} 个\n` + r.items.map(s => `${s.name} [${s.group}]  实例 ${s.healthy}/${s.ipCount} 健康  集群 ${s.clusterCount}`).join("\n") : "没有符合的服务。";
      },
    },
    {
      name: "nacos_service",
      description: "查看一个服务的详情和实例列表（IP、端口、权重、健康、是否上线、元数据）。",
      readOnly: true,
      inputSchema: { type: "object", properties: { namespace: NS_PROP, name: { type: "string" }, group: { type: "string", description: "默认 DEFAULT_GROUP" } }, required: ["name"] },
      run: async a => {
        const ns = await resolveNs(a.namespace);
        const s = await serviceGet({ ns, name: a.name, group: a.group });
        const i = await instanceList({ ns, name: a.name, group: a.group, pageSize: 100 });
        const lines = [`${s.name} [${s.group}]  保护阈值 ${s.protectThreshold}  集群 ${s.clusters.map(c => c.name).join(",") || "—"}`];
        for (const x of i.items) lines.push(`${x.ip}:${x.port}  权重 ${x.weight}  ${x.healthy ? "健康" : "不健康"}  ${x.enabled ? "已上线" : "已下线"}  ${x.ephemeral ? "临时" : "持久"}  [${x.cluster}]${Object.keys(x.metadata).length ? "  " + maskSecrets(JSON.stringify(x.metadata)).slice(0, 200) : ""}`);
        if (!i.items.length) lines.push("没有实例。");
        return lines.join("\n");
      },
    },
    {
      name: "nacos_cluster",
      description: "查看 Nacos 集群节点和状态。",
      readOnly: true,
      inputSchema: { type: "object", properties: {} },
      run: async () => {
        const r = await cluster();
        return r.items.length ? r.items.map(n => `${n.address}  ${n.state}${n.version ? "  " + n.version : ""}${n.failCount ? "  失败 " + n.failCount : ""}`).join("\n") : "没有节点信息。";
      },
    },
  ],
});
