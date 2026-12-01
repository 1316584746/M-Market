"use strict";
/**
 * SkyWalking 只读控制台：连接用户自己的 Apache SkyWalking（OAP 的 GraphQL 接口 /graphql，
 * 也就是 SkyWalking 网页自己用的那个），查看服务指标（响应时间 / 吞吐 / 成功率 / Apdex / 百分位）、
 * 端点排行、实例、链路（含调用树）和告警。
 * 只发 GraphQL 查询，不发 mutation；不会改任何配置。
 * 登录方式：不需要登录（内网直连 OAP）/ 账号 + 密码（前面有 nginx 之类的网关，HTTP Basic）/ 令牌（Bearer）。
 * 密码 / 令牌只存在插件数据目录里，不回传给界面，也不写进工具结果。不跟随重定向，避免把凭据送到别的主机。
 */
const { serve, settings } = require("./rpc.cjs");

const VERSION = require("../manifest.json").version;
const cfg = settings();
const MAX_BODY = 8 * 1024 * 1024;

// ───────── 凭据 ─────────

/** 已保存的凭据：{kind:"none"|"basic"|"token", ...}；还没连接过就是 null */
function cred() {
  const c = cfg.get();
  if (!c.url) return null;
  if (c.token) return { kind: "token", token: String(c.token) };
  if (c.user && c.password) return { kind: "basic", user: String(c.user), password: String(c.password) };
  return { kind: "none" };
}
function authHeader(k) {
  if (k.kind === "token") return "Bearer " + k.token;
  if (k.kind === "basic") return "Basic " + Buffer.from(k.user + ":" + k.password, "utf8").toString("base64");
  return "";
}

/** 把凭据从文本里抹掉：令牌、密码，以及 Basic 的 base64 形式 */
function scrub(s, k = cred()) {
  let out = String(s ?? "");
  const secrets = [];
  if (k && k.kind === "token") secrets.push(k.token);
  if (k && k.kind === "basic") secrets.push(k.password, authHeader(k).slice(6));
  for (const t of secrets) if (t) out = out.split(String(t)).join("***");
  return out;
}

class SwError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

// ───────── 地址 ─────────

function isPrivateHost(hostname) {
  const h = String(hostname || "").replace(/^\[|\]$/g, "").toLowerCase();
  if (h === "localhost" || h.endsWith(".localhost") || h.endsWith(".local")) return true;
  if (h === "::1") return true;
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(h);
  if (!m) return false;
  const a = Number(m[1]);
  const b = Number(m[2]);
  if ([a, b, Number(m[3]), Number(m[4])].some(n => n > 255)) return false;
  if (a === 127 || a === 10) return true;
  if (a === 192 && b === 168) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  return false;
}

// SkyWalking 网页自己的页面路径：从浏览器复制来的地址要砍到根（子路径保留）
const APP_ROUTES = new Set(["dashboard", "marketplace", "alerting", "alarm", "alarms", "settings", "setting", "trace", "traces", "topology", "log", "logs", "profiling", "ebpf", "event", "events", "general", "mesh", "k8s", "database", "browser", "graphql", "login", "metrics", "dashboards", "layer", "service", "endpoint", "instance"]);

function stripAppRoute(pathname) {
  const parts = String(pathname || "/").split("/");
  const at = parts.findIndex((p, i) => i > 0 && APP_ROUTES.has(p.toLowerCase()));
  return at < 0 ? pathname : parts.slice(0, at).join("/") || "/";
}

/** 公网必须 https；本机和局域网允许 http。拒绝把账号写进地址。 */
function checkBase(raw) {
  let u;
  try {
    u = new URL(String(raw || "").trim());
  } catch {
    throw new Error("地址不合法");
  }
  if (u.username || u.password) throw new Error("不要把账号密码写在地址里，在下面单独填写");
  if (u.protocol !== "https:" && u.protocol !== "http:") throw new Error("地址只支持 http 或 https");
  if (u.protocol === "http:" && !isPrivateHost(u.hostname)) throw new Error("公网地址请用 https；http 只允许本机或局域网");
  u.search = "";
  u.hash = "";
  u.pathname = stripAppRoute(u.pathname);
  return u.toString().replace(/\/$/, "");
}

/**
 * 从浏览器里复制的仪表盘地址里取出默认服务：
 *   /dashboard/GENERAL/Service/Y2Etc3R1ZGlv.1/General-Service  → { layer: "GENERAL", name: "ca-studio" }
 * 服务 id 是「服务名的 base64 + .1（普通服务）/ .0（虚拟服务）」。
 */
function serviceFromUrl(raw) {
  try {
    const u = new URL(String(raw || "").trim());
    const parts = u.pathname.split("/").filter(Boolean);
    const at = parts.findIndex(p => p.toLowerCase() === "dashboard");
    if (at < 0) return null;
    const layer = parts[at + 1] || "";
    const scope = (parts[at + 2] || "").toLowerCase();
    const id = parts[at + 3] || "";
    if (scope !== "service" || !id) return null;
    const name = nameFromId(id);
    return name ? { layer: /^[A-Za-z0-9_]{1,40}$/.test(layer) ? layer : "", name } : null;
  } catch {
    return null;
  }
}
function nameFromId(id) {
  const m = /^([A-Za-z0-9+/=_-]+)\.[01]$/.exec(String(id || ""));
  if (!m) return "";
  try {
    const s = Buffer.from(m[1].replace(/-/g, "+").replace(/_/g, "/"), "base64").toString("utf8");
    return s && s.length <= 300 && !/[\u0000-\u001f]/.test(s) ? s : "";
  } catch {
    return "";
  }
}
const idOfName = (name, normal = true) => Buffer.from(String(name), "utf8").toString("base64") + (normal ? ".1" : ".0");

// ───────── 请求 ─────────

function httpError(status, k) {
  if (status === 401) return new SwError(status, k && k.kind === "none" ? "网关要求登录：选「账号 + 密码」，填浏览器打开时弹出的那个账号密码" : "账号、密码或令牌不对（网关返回 401）");
  if (status === 403) return new SwError(status, "没有权限（网关返回 403）：这个账号不能访问接口，或者来源 IP / 网络被限制");
  if (status === 404) return new SwError(status, "这个地址上没有 /graphql。请填 SkyWalking 网页的根地址（挂在子路径下要带上子路径）");
  return new SwError(status, "SkyWalking 返回 " + status);
}

/** 返回的不是 JSON 时说清楚是什么 */
function nonJson(res, text) {
  const ct = (res.headers.get("content-type") || "").split(";")[0].trim();
  const title = ((/<title[^>]*>([^<]{1,80})/i.exec(text) || [])[1] || "").trim();
  const server = res.headers.get("server") || "";
  let why;
  if (res.status === 403) why = "请求被网关拒绝了，常见原因是只允许内网 / VPN，或限制了来源 IP";
  else if (res.status === 401) why = "网关要求先登录";
  else if (res.status >= 500) why = "服务端出错了，稍后再试";
  else if (res.ok) why = "返回的是网页，像是登录页，或者地址不是 SkyWalking 的根";
  else why = "地址可能不是 SkyWalking";
  return "SkyWalking 返回的不是 JSON：HTTP " + res.status + (ct ? "，" + ct : "") + (title ? "，页面标题「" + title + "」" : "") + (server ? "，服务器 " + server : "") + "。" + why;
}

async function readJson(res) {
  const buf = Buffer.from(await res.arrayBuffer());
  if (buf.length > MAX_BODY) throw new Error("SkyWalking 返回的内容太大，缩小时间范围再试");
  const text = buf.toString("utf8");
  if (!text) return null;
  try {
    return JSON.parse(text);
  } catch {
    throw new SwError(res.status, nonJson(res, text));
  }
}

function graphqlUrl(base) {
  const u = new URL(checkBase(base));
  u.pathname = u.pathname.replace(/\/$/, "") + "/graphql";
  u.search = "";
  return u;
}

/** 执行一条 GraphQL 查询；只允许 query，不允许 mutation / subscription */
async function gqlAt(base, k, query, timeout = 25000) {
  if (!k) throw new Error("还没有连接：先到「连接」里填写 SkyWalking 地址");
  if (/^\s*(mutation|subscription)\b/i.test(query)) throw new Error("只允许查询");
  const headers = { accept: "application/json", "content-type": "application/json", "user-agent": "m-market-skywalking/" + VERSION };
  const auth = authHeader(k);
  if (auth) headers.authorization = auth;
  let res;
  try {
    res = await fetch(graphqlUrl(base), { method: "POST", headers, body: JSON.stringify({ query }), redirect: "manual", signal: AbortSignal.timeout(timeout) });
  } catch (e) {
    const name = e && e.name;
    throw new Error(name === "TimeoutError" || name === "AbortError" ? "连接 SkyWalking 超时" : "连不上 SkyWalking，请检查地址是否可达");
  }
  if (res.status >= 300 && res.status < 400) throw new Error("SkyWalking 返回了重定向，已拒绝跟随，避免把凭据送到别的地址");
  let data;
  try {
    data = await readJson(res);
  } catch (e) {
    // 网关的 401 / 403 通常回的是 HTML 页面，直接给出明确的提示
    if (res.status === 401 || res.status === 403) throw httpError(res.status, k);
    throw e;
  }
  if (!res.ok && !(data && data.data)) throw httpError(res.status, k);
  if (data && Array.isArray(data.errors) && data.errors.length && !data.data) {
    throw new SwError(res.status, "SkyWalking 报错：" + scrub(String(data.errors[0].message || "未知错误"), k).slice(0, 300));
  }
  if (!data || typeof data !== "object" || !data.data) throw new SwError(res.status, "SkyWalking 返回的内容无法识别");
  return data;
}

function savedBase() {
  const url = cfg.get().url;
  if (!url) throw new Error("还没有连接：先到「连接」里填写 SkyWalking 地址");
  return checkBase(url);
}
const gql = (query, timeout) => gqlAt(savedBase(), cred(), query, timeout);

// ───────── 连接 ─────────

function checkUser(raw) {
  const u = String(raw || "").trim();
  if (!u || u.length > 256 || /[:\r\n\0]/.test(u)) throw new Error("账号格式不对：不能为空，也不能含冒号或换行");
  return u;
}
function checkPassword(raw) {
  const p = String(raw ?? "");
  if (!p || p.length > 1024 || /[\r\n\0]/.test(p)) throw new Error("密码格式不对：不能为空，也不能含换行");
  return p;
}
function checkToken(raw) {
  const t = String(raw || "").trim();
  if (t.length < 8 || t.length > 4096 || /[\r\n]/.test(t)) throw new Error("令牌格式不对");
  return t;
}

/** 这次提交里要用哪种凭据：mode = none | basic | token；密码 / 令牌留空且没换账号时沿用已保存的 */
function pickCred({ mode, token, username, password }) {
  const saved = cred();
  const m = mode === "basic" || mode === "token" ? mode : mode === "none" ? "none" : username ? "basic" : token ? "token" : "none";
  if (m === "none") return { kind: "none" };
  if (m === "basic") {
    const user = checkUser(username);
    const pw = String(password ?? "") || (saved && saved.kind === "basic" && saved.user === user ? saved.password : "");
    return { kind: "basic", user, password: checkPassword(pw) };
  }
  const t = String(token || "").trim() || (saved && saved.kind === "token" ? saved.token : "");
  return { kind: "token", token: checkToken(t) };
}

function shape(url, k, version, tz) {
  return {
    connected: true,
    saved: true,
    authMode: k.kind,
    username: k.kind === "basic" ? k.user : "",
    url,
    version: version || "",
    timezone: tz || "",
    service: String(cfg.get().service || ""),
    layer: String(cfg.get().layer || ""),
  };
}

async function probe(base, k) {
  const r = await gqlAt(base, k, "{ version }", 15000);
  const v = r.data && r.data.version;
  if (v == null) throw new Error("这个地址没有返回 SkyWalking 的版本信息");
  let tz = "";
  try {
    const t = await gqlAt(base, k, "{ getTimeInfo { timezone } }", 15000);
    tz = String((t.data && t.data.getTimeInfo && t.data.getTimeInfo.timezone) || "");
  } catch {
    tz = "";
  }
  return { version: String(v), tz };
}

async function connect(p) {
  const rawUrl = String(p.url || "");
  const nextUrl = checkBase(rawUrl);
  const k = pickCred(p);
  const info = await probe(nextUrl, k);
  // 验证通过才保存；三种凭据只留一种。地址里带了仪表盘页面就把对应的服务记成默认服务
  const dflt = serviceFromUrl(rawUrl);
  const prevSame = cfg.get().url === nextUrl;
  const next = {
    url: nextUrl,
    token: k.kind === "token" ? k.token : "",
    user: k.kind === "basic" ? k.user : "",
    password: k.kind === "basic" ? k.password : "",
    service: dflt ? dflt.name : prevSame ? String(cfg.get().service || "") : "",
    layer: dflt ? dflt.layer : prevSame ? String(cfg.get().layer || "") : "",
  };
  cfg.set(next);
  tzCache = null;
  svcCache = null;
  return shape(nextUrl, k, info.version, info.tz);
}

function disconnect() {
  cfg.set({ url: "", token: "", user: "", password: "", service: "", layer: "" });
  tzCache = null;
  svcCache = null;
  return { connected: false, saved: false, url: "" };
}

async function status() {
  const c = cfg.get();
  const url = c.url ? checkBase(c.url) : "";
  const k = cred();
  if (!url || !k) return { connected: false, saved: false, url };
  try {
    const info = await probe(url, k);
    return shape(url, k, info.version, info.tz);
  } catch (e) {
    return { connected: false, saved: true, url, authMode: k.kind, username: k.kind === "basic" ? k.user : "", service: String(c.service || ""), layer: String(c.layer || ""), error: scrub(e.message, k) };
  }
}

function setDefault({ service, layer } = {}) {
  const name = checkName(service, true);
  cfg.set({ service: name, layer: /^[A-Za-z0-9_]{0,40}$/.test(String(layer || "")) ? String(layer || "") : "" });
  return { service: name };
}

// ───────── 时间 ─────────

const STEPS = { MINUTE: 60000, HOUR: 3600000, DAY: 86400000 };
const RANGES = {
  "15m": [15 * 60000, "MINUTE"],
  "30m": [30 * 60000, "MINUTE"],
  "1h": [3600000, "MINUTE"],
  "3h": [3 * 3600000, "MINUTE"],
  "6h": [6 * 3600000, "MINUTE"],
  "12h": [12 * 3600000, "MINUTE"],
  "24h": [24 * 3600000, "MINUTE"],
  "3d": [3 * 86400000, "HOUR"],
  "7d": [7 * 86400000, "HOUR"],
  "30d": [30 * 86400000, "DAY"],
};

let tzCache = null;
/** OAP 的时区（分钟）；取不到就用本机的 */
async function tzMinutes() {
  if (tzCache && Date.now() - tzCache.at < 600000) return tzCache.min;
  let min = -new Date().getTimezoneOffset();
  try {
    const r = await gql("{ getTimeInfo { timezone } }", 10000);
    const raw = String((r.data && r.data.getTimeInfo && r.data.getTimeInfo.timezone) || "");
    const m = /([+-])?\s*(\d{1,2}):?(\d{2})?\s*$/.exec(raw);
    if (m) {
      const sign = m[1] === "-" ? -1 : 1;
      const v = sign * (Number(m[2]) * 60 + Number(m[3] || 0));
      if (Math.abs(v) <= 14 * 60) min = v;
    }
  } catch {
    /* 用本机时区 */
  }
  tzCache = { at: Date.now(), min };
  return min;
}

const p2 = n => String(n).padStart(2, "0");
function fmtTime(ms, step, tz) {
  const d = new Date(ms + tz * 60000);
  const day = d.getUTCFullYear() + "-" + p2(d.getUTCMonth() + 1) + "-" + p2(d.getUTCDate());
  if (step === "DAY") return day;
  if (step === "HOUR") return day + " " + p2(d.getUTCHours());
  return day + " " + p2(d.getUTCHours()) + p2(d.getUTCMinutes());
}

/** 一个时间范围：给 GraphQL 用的 {start,end,step}，以及每个点的时间戳 */
async function durationOf(rangeKey, now = Date.now()) {
  const [len, step] = RANGES[rangeKey] || RANGES["30m"];
  const tz = await tzMinutes();
  const size = STEPS[step];
  const floorTo = ms => Math.floor((ms + tz * 60000) / size) * size - tz * 60000;
  const endMs = floorTo(now);
  const startMs = floorTo(now - len);
  const times = [];
  for (let t = startMs; t <= endMs; t += size) times.push(t);
  return { gql: `{ start: ${JSON.stringify(fmtTime(startMs, step, tz))}, end: ${JSON.stringify(fmtTime(endMs, step, tz))}, step: ${step} }`, step, startMs, endMs, times, range: RANGES[rangeKey] ? rangeKey : "30m" };
}

// ───────── 参数校验 ─────────

function checkName(raw, allowEmpty = false) {
  const s = String(raw ?? "").trim();
  if (!s) {
    if (allowEmpty) return "";
    throw new Error("请选择服务");
  }
  if (s.length > 300 || /[\u0000-\u001f]/.test(s)) throw new Error("名称不合法");
  return s;
}
const q = s => JSON.stringify(String(s));
const num = (v, lo, hi, d) => {
  const n = Number(v);
  return Number.isFinite(n) ? Math.min(hi, Math.max(lo, Math.round(n))) : d;
};

// ───────── 服务 ─────────

let svcCache = null;
const SVC_FIELDS = "id name group shortName normal layers";

async function services() {
  if (svcCache && Date.now() - svcCache.at < 60000) return svcCache.data;
  let list;
  try {
    const r = await gql(`{ listServices { ${SVC_FIELDS} } }`);
    list = r.data && r.data.listServices;
  } catch (e) {
    // 老一点的版本 listServices 要带 layer
    const r = await gql(`{ listServices(layer: "GENERAL") { ${SVC_FIELDS} } }`).catch(() => {
      throw e;
    });
    list = r.data && r.data.listServices;
  }
  if (!Array.isArray(list)) throw new Error("SkyWalking 返回的服务列表无法识别");
  const seen = new Set();
  const items = [];
  for (const s of list) {
    if (!s || !s.name || seen.has(s.id || s.name)) continue;
    seen.add(s.id || s.name);
    items.push({
      id: String(s.id || idOfName(s.name, s.normal !== false)),
      name: String(s.name),
      group: String(s.group || ""),
      layers: Array.isArray(s.layers) ? s.layers.map(String) : [],
      normal: s.normal !== false,
    });
  }
  items.sort((a, b) => a.name.localeCompare(b.name));
  const data = { items: items.slice(0, 2000), truncated: items.length > 2000, defaultService: String(cfg.get().service || ""), defaultLayer: String(cfg.get().layer || "") };
  svcCache = { at: Date.now(), data };
  return data;
}

async function serviceId(name) {
  const n = checkName(name);
  try {
    const s = (await services()).items.find(x => x.name === n);
    if (s) return s.id;
  } catch {
    /* 取不到列表就按规则算 */
  }
  return idOfName(n, true);
}

// ───────── 指标 ─────────

const SERVICE_ENTITY = name => `{ scope: Service, serviceName: ${q(name)}, normal: true }`;

/** 一条指标的时间序列。isEmptyValue 老版本没有的话去掉重试 */
async function metricValues(metric, entity, dur) {
  const body = (extra) => `{ readMetricsValues(condition: { name: ${q(metric)}, entity: ${entity} }, duration: ${dur.gql}) { values { values { value ${extra} } } } }`;
  let r;
  try {
    r = await gql(body("isEmptyValue"));
  } catch (e) {
    if (!/isEmptyValue|Cannot query field|Validation/i.test(String(e.message))) throw e;
    r = await gql(body(""));
  }
  const arr = r.data && r.data.readMetricsValues && r.data.readMetricsValues.values && r.data.readMetricsValues.values.values;
  return toPoints(arr, dur);
}

function toPoints(arr, dur) {
  const out = [];
  const list = Array.isArray(arr) ? arr : [];
  for (let i = 0; i < list.length && i < dur.times.length; i++) {
    const it = list[i] || {};
    const v = it.isEmptyValue ? null : it.value == null ? null : Number(it.value);
    out.push([dur.times[i], v == null || !Number.isFinite(v) ? null : v]);
  }
  return out;
}

function summary(points, scale = 1) {
  const vals = points.map(p => p[1]).filter(v => v != null);
  const last = [...points].reverse().find(p => p[1] != null);
  return {
    last: last ? last[1] / scale : null,
    avg: vals.length ? vals.reduce((a, b) => a + b, 0) / vals.length / scale : null,
    max: vals.length ? Math.max(...vals) / scale : null,
    min: vals.length ? Math.min(...vals) / scale : null,
  };
}

const SERIES = [
  // key, 指标名, 缩放（Apdex 是万分数，成功率是万分数 → 百分数）, 单位
  { key: "resp", metric: "service_resp_time", scale: 1, unit: "ms", title: "平均响应时间" },
  { key: "cpm", metric: "service_cpm", scale: 1, unit: "calls/min", title: "吞吐量" },
  { key: "sla", metric: "service_sla", scale: 100, unit: "%", title: "成功率" },
  { key: "apdex", metric: "service_apdex", scale: 10000, unit: "", title: "Apdex" },
];
const PCT_LABELS = ["P50", "P75", "P90", "P95", "P99"];

async function overview({ service, range } = {}) {
  const name = checkName(service);
  const dur = await durationOf(range);
  const entity = SERVICE_ENTITY(name);
  const errors = [];
  const metrics = {};
  await Promise.all([
    ...SERIES.map(async s => {
      try {
        const pts = await metricValues(s.metric, entity, dur);
        metrics[s.key] = { title: s.title, unit: s.unit, points: pts.map(p => [p[0], p[1] == null ? null : p[1] / s.scale]), ...summary(pts, s.scale) };
      } catch (e) {
        errors.push(s.title + "：" + scrub(e.message));
      }
    }),
    (async () => {
      try {
        const r = await gql(`{ readLabeledMetricsValues(condition: { name: "service_percentile", entity: ${entity} }, labels: ["0","1","2","3","4"], duration: ${dur.gql}) { label values { values { value } } } }`);
        const rows = (r.data && r.data.readLabeledMetricsValues) || [];
        metrics.percentile = rows.slice(0, 5).map((row, i) => {
          const idx = Number(row.label);
          const label = PCT_LABELS[Number.isInteger(idx) && idx >= 0 && idx < 5 ? idx : i];
          const pts = toPoints(row.values && row.values.values, dur);
          return { label, points: pts, ...summary(pts) };
        });
      } catch (e) {
        errors.push("响应时间百分位：" + scrub(e.message));
      }
    })(),
  ]);
  return { service: name, range: dur.range, step: dur.step, startMs: dur.startMs, endMs: dur.endMs, metrics, errors };
}

// ───────── 端点 / 实例 ─────────

async function sortMetrics(metric, service, order, dur, topN) {
  const r = await gql(`{ sortMetrics(condition: { name: ${q(metric)}, parentService: ${q(service)}, normal: true, scope: Endpoint, topN: ${topN}, order: ${order} }, duration: ${dur.gql}) { name value } }`);
  const list = (r.data && r.data.sortMetrics) || [];
  return list.filter(x => x && x.name != null).map(x => ({ name: String(x.name), value: Number(x.value) }));
}

async function endpoints({ service, range, top } = {}) {
  const name = checkName(service);
  const dur = await durationOf(range);
  const n = num(top, 1, 50, 15);
  const errors = [];
  const run = async (label, metric, order) => {
    try {
      return await sortMetrics(metric, name, order, dur, n);
    } catch (e) {
      errors.push(label + "：" + scrub(e.message));
      return [];
    }
  };
  const [slow, load, lowSla] = await Promise.all([run("最慢端点", "endpoint_resp_time", "DES"), run("请求量最高", "endpoint_cpm", "DES"), run("成功率最低", "endpoint_sla", "ASC")]);
  return { service: name, range: dur.range, slow, load, lowSla: lowSla.map(x => ({ name: x.name, value: x.value / 100 })), errors };
}

async function instances({ service, range } = {}) {
  const name = checkName(service);
  const id = await serviceId(name);
  const dur = await durationOf(range);
  const r = await gql(`{ listInstances(duration: ${dur.gql}, serviceId: ${q(id)}) { id name language instanceUUID attributes { name value } } }`);
  const list = (r.data && r.data.listInstances) || [];
  return {
    service: name,
    items: list.slice(0, 300).map(i => ({
      id: String(i.id || ""),
      name: String(i.name || ""),
      language: String(i.language || ""),
      attributes: (Array.isArray(i.attributes) ? i.attributes : []).slice(0, 20).map(a => ({ name: String(a.name || ""), value: String(a.value || "").slice(0, 200) })),
    })),
  };
}

// ───────── 链路 ─────────

const TRACE_ID = /^[A-Za-z0-9._:@+=/-]{1,300}$/;

async function traces({ service, range, state, order, minDuration, page, size } = {}) {
  const name = checkName(service);
  const id = await serviceId(name);
  const dur = await durationOf(range);
  const st = ["ALL", "SUCCESS", "ERROR"].includes(state) ? state : "ALL";
  const od = order === "BY_DURATION" ? "BY_DURATION" : "BY_START_TIME";
  const pageNum = num(page, 1, 200, 1);
  const pageSize = num(size, 1, 50, 20);
  const min = num(minDuration, 0, 3600000, 0);
  const r = await gql(`{ queryBasicTraces(condition: { serviceId: ${q(id)}, queryDuration: ${dur.gql}, traceState: ${st}, queryOrder: ${od}, paging: { pageNum: ${pageNum}, pageSize: ${pageSize}, needTotal: true }${min ? `, minTraceDuration: ${min}` : ""} }) { traces { segmentId endpointNames duration start isError traceIds } } }`);
  const list = (r.data && r.data.queryBasicTraces && r.data.queryBasicTraces.traces) || [];
  return {
    service: name,
    page: pageNum,
    items: list.slice(0, 50).map(t => ({
      traceId: String((t.traceIds && t.traceIds[0]) || ""),
      segmentId: String(t.segmentId || ""),
      endpoints: Array.isArray(t.endpointNames) ? t.endpointNames.slice(0, 3).map(String) : [],
      duration: Number(t.duration) || 0,
      start: Number(t.start) || 0,
      error: !!t.isError,
    })),
  };
}

/** 把 spans 排成调用树：同一段（segment）里按 parentSpanId，跨进程按 refs 接起来 */
function buildTree(spans) {
  const byKey = new Map();
  for (const s of spans) byKey.set(s.segmentId + "#" + s.spanId, s);
  const kids = new Map();
  const roots = [];
  for (const s of spans) {
    let parent = null;
    if (s.parentSpanId >= 0) parent = byKey.get(s.segmentId + "#" + s.parentSpanId) || null;
    else if (Array.isArray(s.refs) && s.refs.length) parent = byKey.get(s.refs[0].parentSegmentId + "#" + s.refs[0].parentSpanId) || null;
    if (parent) {
      const k = parent.segmentId + "#" + parent.spanId;
      if (!kids.has(k)) kids.set(k, []);
      kids.get(k).push(s);
    } else roots.push(s);
  }
  const out = [];
  const walk = (s, depth) => {
    if (out.length >= 600) return;
    out.push({ s, depth });
    const list = (kids.get(s.segmentId + "#" + s.spanId) || []).sort((a, b) => a.startTime - b.startTime);
    for (const c of list) walk(c, depth + 1);
  };
  roots.sort((a, b) => a.startTime - b.startTime).forEach(r => walk(r, 0));
  return out;
}

async function trace({ traceId } = {}) {
  const id = String(traceId || "").trim();
  if (!TRACE_ID.test(id)) throw new Error("链路 id 不合法");
  const r = await gql(`{ queryTrace(traceId: ${q(id)}) { spans { traceId segmentId spanId parentSpanId refs { type parentSegmentId parentSpanId } serviceCode serviceInstanceName startTime endTime endpointName type peer component isError layer tags { key value } logs { time data { key value } } } } }`, 40000);
  const raw = (r.data && r.data.queryTrace && r.data.queryTrace.spans) || [];
  if (!raw.length) return { traceId: id, spans: [], total: 0, durationMs: 0, startMs: 0 };
  const spans = raw.map(s => ({ ...s, spanId: Number(s.spanId), parentSpanId: Number(s.parentSpanId), startTime: Number(s.startTime) || 0, endTime: Number(s.endTime) || 0, segmentId: String(s.segmentId || "") }));
  const startMs = Math.min(...spans.map(s => s.startTime));
  const endMs = Math.max(...spans.map(s => s.endTime));
  const flat = buildTree(spans);
  return {
    traceId: id,
    total: spans.length,
    truncated: spans.length > flat.length,
    startMs,
    durationMs: Math.max(0, endMs - startMs),
    spans: flat.map(({ s, depth }) => ({
      depth,
      service: String(s.serviceCode || ""),
      instance: String(s.serviceInstanceName || ""),
      endpoint: String(s.endpointName || ""),
      type: String(s.type || ""),
      layer: String(s.layer || ""),
      component: String(s.component || ""),
      peer: String(s.peer || ""),
      error: !!s.isError,
      offset: s.startTime - startMs,
      duration: Math.max(0, s.endTime - s.startTime),
      tags: (Array.isArray(s.tags) ? s.tags : []).slice(0, 30).map(t => ({ key: String(t.key || ""), value: String(t.value ?? "").slice(0, 500) })),
      logs: (Array.isArray(s.logs) ? s.logs : []).slice(0, 10).map(l => ({ time: Number(l.time) || 0, data: (Array.isArray(l.data) ? l.data : []).slice(0, 10).map(d => ({ key: String(d.key || ""), value: String(d.value ?? "").slice(0, 1000) })) })),
    })),
  };
}

// ───────── 告警 ─────────

async function alarms({ keyword, range, size } = {}) {
  const dur = await durationOf(range || "24h");
  const kw = String(keyword || "").trim().slice(0, 200);
  const r = await gql(`{ getAlarm(duration: ${dur.gql}, ${kw ? `keyword: ${q(kw)}, ` : ""}paging: { pageNum: 1, pageSize: ${num(size, 1, 100, 30)}, needTotal: true }) { total msgs { startTime scope name message tags { key value } } } }`);
  const a = (r.data && r.data.getAlarm) || {};
  return {
    total: Number(a.total) || 0,
    items: (a.msgs || []).slice(0, 100).map(m => ({
      startTime: Number(m.startTime) || 0,
      scope: String(m.scope || ""),
      name: String(m.name || ""),
      message: String(m.message || "").slice(0, 600),
      tags: (Array.isArray(m.tags) ? m.tags : []).slice(0, 10).map(t => ({ key: String(t.key || ""), value: String(t.value ?? "") })),
    })),
  };
}

// ───────── AI 工具的文字输出 ─────────

const n1 = v => (v == null || !Number.isFinite(v) ? "—" : Math.abs(v) >= 100 ? String(Math.round(v)) : String(Math.round(v * 100) / 100));
const when = ms => (ms ? new Date(ms).toISOString().replace("T", " ").slice(0, 19) + "Z" : "");
const RANGE_PROP = { type: "string", description: "时间范围：15m / 30m / 1h / 3h / 6h / 12h / 24h / 3d / 7d / 30d，默认 30m" };
const SERVICE_PROP = { type: "string", description: "服务名；省略则用连接时记住的默认服务" };
const pickService = a => String((a && a.service) || cfg.get().service || "");

serve({
  id: "skywalking",
  version: VERSION,
  methods: {
    "sw/status": async () => status(),
    "sw/connect": async p => connect(p || {}),
    "sw/disconnect": async () => disconnect(),
    "sw/default": async p => setDefault(p || {}),
    "sw/services": async () => services(),
    "sw/overview": async p => overview(p || {}),
    "sw/endpoints": async p => endpoints(p || {}),
    "sw/instances": async p => instances(p || {}),
    "sw/traces": async p => traces(p || {}),
    "sw/trace": async p => trace(p || {}),
    "sw/alarms": async p => alarms(p || {}),
  },
  tools: [
    {
      name: "skywalking_status",
      description: "查看已保存的 SkyWalking 是否连得上，以及版本、时区、默认服务。不返回密码或令牌。",
      readOnly: true,
      inputSchema: { type: "object", properties: {} },
      run: async () => {
        const s = await status();
        if (!s.saved || !s.url) return "还没连接 SkyWalking。";
        if (!s.connected) return "已保存连接，但现在连不上：" + (s.error || "未知错误");
        return `地址 ${s.url}\n版本 ${s.version || "未知"}\n时区 ${s.timezone || "未知"}\n默认服务 ${s.service || "（未设置）"}`;
      },
    },
    {
      name: "skywalking_services",
      description: "列出 SkyWalking 里的服务（名称、层、分组）。",
      readOnly: true,
      inputSchema: { type: "object", properties: {} },
      run: async () => {
        const r = await services();
        return r.items.length ? r.items.map(s => `${s.name}${s.layers.length ? "（" + s.layers.join(",") + "）" : ""}${s.group ? " 分组 " + s.group : ""}`).join("\n") : "没有服务。";
      },
    },
    {
      name: "skywalking_service_metrics",
      description: "查看一个服务在时间范围内的指标：平均响应时间、吞吐量、成功率、Apdex、响应时间百分位（最新 / 平均 / 最大）。",
      readOnly: true,
      inputSchema: { type: "object", properties: { service: SERVICE_PROP, range: RANGE_PROP } },
      run: async a => {
        const o = await overview({ service: pickService(a), range: a.range });
        const lines = [`${o.service}（最近 ${o.range}）`];
        for (const s of SERIES) {
          const m = o.metrics[s.key];
          if (m) lines.push(`${m.title}：最新 ${n1(m.last)}${m.unit} 平均 ${n1(m.avg)}${m.unit} 最大 ${n1(m.max)}${m.unit}`);
        }
        if (o.metrics.percentile) lines.push("响应时间百分位（ms）：" + o.metrics.percentile.map(p => `${p.label}=${n1(p.last)}`).join(" "));
        if (o.errors.length) lines.push("未取到：" + o.errors.join("；"));
        return lines.join("\n");
      },
    },
    {
      name: "skywalking_endpoints",
      description: "查看一个服务的端点排行：最慢、请求量最高、成功率最低。",
      readOnly: true,
      inputSchema: { type: "object", properties: { service: SERVICE_PROP, range: RANGE_PROP, top: { type: "number", description: "每个排行取几条，默认 15" } } },
      run: async a => {
        const o = await endpoints({ service: pickService(a), range: a.range, top: a.top });
        const part = (title, list, unit) => `${title}\n` + (list.length ? list.map(x => `  ${n1(x.value)}${unit}  ${x.name}`).join("\n") : "  （无）");
        return [`${o.service}（最近 ${o.range}）`, part("最慢（平均响应时间）", o.slow, "ms"), part("请求量最高", o.load, "/min"), part("成功率最低", o.lowSla, "%"), o.errors.length ? "未取到：" + o.errors.join("；") : ""].filter(Boolean).join("\n\n");
      },
    },
    {
      name: "skywalking_traces",
      description: "查一个服务的链路列表，可只看出错的、或按耗时排序、设最小耗时。返回 trace id，详情用 skywalking_trace。",
      readOnly: true,
      inputSchema: {
        type: "object",
        properties: {
          service: SERVICE_PROP,
          range: RANGE_PROP,
          only_error: { type: "boolean", description: "只看出错的链路" },
          slowest: { type: "boolean", description: "按耗时从长到短排序（默认按时间）" },
          min_duration_ms: { type: "number", description: "只看耗时不小于这个值（毫秒）" },
          limit: { type: "number", description: "返回几条，默认 20，最多 50" },
        },
      },
      run: async a => {
        const r = await traces({ service: pickService(a), range: a.range, state: a.only_error ? "ERROR" : "ALL", order: a.slowest ? "BY_DURATION" : "BY_START_TIME", minDuration: a.min_duration_ms, size: a.limit });
        return r.items.length ? r.items.map(t => `${t.error ? "[出错] " : ""}${t.duration}ms  ${when(t.start)}  ${t.endpoints.join(" | ")}\n  trace ${t.traceId}`).join("\n") : "没有符合条件的链路。";
      },
    },
    {
      name: "skywalking_trace",
      description: "查看一条链路的调用树（每个 span 的服务、端点、耗时、是否出错、关键标签）。",
      readOnly: true,
      inputSchema: { type: "object", properties: { trace_id: { type: "string", description: "链路 id，来自 skywalking_traces" } }, required: ["trace_id"] },
      run: async a => {
        const t = await trace({ traceId: a.trace_id });
        if (!t.spans.length) return "没有找到这条链路（可能已过期）。";
        const lines = [`trace ${t.traceId}  共 ${t.total} 个 span  总耗时 ${t.durationMs}ms${t.truncated ? "（只显示前 600 个）" : ""}`];
        for (const s of t.spans.slice(0, 200)) {
          const keyTags = s.tags.filter(x => /^(http\.|db\.|rpc|status|error|mq\.|url|exception)/i.test(x.key)).slice(0, 3).map(x => `${x.key}=${x.value.slice(0, 80)}`).join(" ");
          lines.push(`${"  ".repeat(Math.min(s.depth, 20))}${s.error ? "✗ " : ""}${s.endpoint || s.component || s.type}  ${s.duration}ms  [${s.service}]${s.peer ? " → " + s.peer : ""}${keyTags ? "  " + keyTags : ""}`);
        }
        return lines.join("\n");
      },
    },
    {
      name: "skywalking_alarms",
      description: "查看告警。可按关键词（比如服务名）过滤，时间范围默认 24h。",
      readOnly: true,
      inputSchema: { type: "object", properties: { keyword: { type: "string", description: "关键词，可空" }, range: RANGE_PROP } },
      run: async a => {
        const r = await alarms({ keyword: a.keyword, range: a.range });
        return r.items.length ? `共 ${r.total} 条\n` + r.items.map(x => `${when(x.startTime)}  [${x.scope}] ${x.name}\n  ${x.message}`).join("\n") : "这段时间没有告警。";
      },
    },
  ],
});
