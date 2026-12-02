"use strict";
/**
 * 日志数据源：阿里云 SLS（日志服务）。
 * 只调用 GetLogs（GET，只读）：取最近一段时间的 ERROR 日志，交给 stacks.cjs 解析异常堆栈。
 * AccessKey 只用来签名，不会出现在地址、错误信息或报告里。建议给这个检查单独建一个只读（只有 log:GetLogStoreLogs）的子账号。
 */
const crypto = require("node:crypto");
const { checkUrl, SrcError } = require("./sources.cjs");

const VERSION = require("../manifest.json").version;
const MAX_LINES = 200; // 每次检查最多读这么多行（带堆栈的日志每行可达十几 KB，跨地域网络慢时 500 行读不完）
const PAGE = 50; // 每页行数：太大一页要传几 MB，跨地域时容易超时
const PAGE_TIMEOUT_MS = 45000; // 单页（含读取内容）的超时
const BUDGET_MS = 75000; // 整个检查读日志的总时间上限，到点用已经读到的
const WINDOW_MIN = 60;

const clampInt = (v, lo, hi, d) => {
  const n = Math.floor(Number(v));
  return Number.isFinite(n) && n > 0 ? Math.min(hi, Math.max(lo, n)) : d;
};

const isLocal = h => /^(localhost|127\.|10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(h);

function slsUrl(endpoint, project) {
  let raw = String(endpoint || "").trim();
  if (!raw) throw new SrcError("没有填 SLS 的接入地址（Endpoint），形如 cn-hangzhou.log.aliyuncs.com");
  if (!/^https?:\/\//i.test(raw)) raw = "https://" + raw;
  const u = checkUrl(raw, "SLS 接入地址");
  // 公网地址：project 在域名前面；本机 / 局域网（测试、专线网关）：原样使用
  if (!isLocal(u.hostname)) u.hostname = project + "." + u.hostname.replace(new RegExp("^" + project.replace(/[.*+?^${}()|[\]\\]/g, "\\$&") + "\\."), "");
  return u;
}

/** SLS 的 v1 签名（HMAC-SHA1） */
function sign({ secret, method, resource, headers, query }) {
  const canonHeaders = Object.keys(headers)
    .filter(k => /^x-(log|acs)-/i.test(k))
    .map(k => [k.toLowerCase(), String(headers[k]).trim()])
    .sort((a, b) => (a[0] < b[0] ? -1 : 1))
    .map(([k, v]) => k + ":" + v)
    .join("\n");
  const qs = Object.keys(query)
    .sort()
    .map(k => k + "=" + query[k])
    .join("&");
  const toSign = [method, "", headers["Content-Type"] || "", headers.Date, canonHeaders, resource + (qs ? "?" + qs : "")].join("\n");
  return crypto.createHmac("sha1", secret).update(toSign, "utf8").digest("base64");
}

function explain(status, body, scrub) {
  const code = (body && body.errorCode) || "";
  const msg = scrub(String((body && body.errorMessage) || "")).slice(0, 200);
  if (status === 401 || /Unauthorized|SignatureNotMatch|InvalidAccessKeyId/i.test(code)) return "AccessKey 不对或没有权限（" + (code || status) + "）：检查 AccessKey ID / Secret，以及这个账号有没有读这个 Logstore 的权限";
  if (/ProjectNotExist/i.test(code)) return "没有这个 Project（" + msg + "）：检查 Project 名和 Endpoint 的地域是否对应";
  if (/LogStoreNotExist/i.test(code)) return "没有这个 Logstore（" + msg + "）";
  if (/ParameterInvalid|InvalidQuery|SyntaxError/i.test(code) || status === 400) return "查询语句有问题：" + (msg || code || "HTTP 400");
  if (status === 403) return "没有权限（403）：" + (msg || code);
  if (status === 404) return "SLS 地址不对（404）：检查 Endpoint 和 Project";
  return "SLS 返回 " + status + (code ? "（" + code + "）" : "") + (msg ? "：" + msg : "");
}

async function getLogs(l, { from, to, offset, line, query, timeout = PAGE_TIMEOUT_MS }) {
  const u = slsUrl(l.endpoint, l.project);
  const resource = "/logstores/" + l.logstore;
  const q = { from: String(from), line: String(line), offset: String(offset), query, reverse: "true", to: String(to), type: "log" };
  const headers = {
    Date: new Date().toUTCString(),
    "Content-Type": "application/json",
    "x-log-apiversion": "0.6.0",
    "x-log-bodyrawsize": "0",
    "x-log-signaturemethod": "hmac-sha1",
  };
  headers.Authorization = "LOG " + l.accessKeyId + ":" + sign({ secret: l.accessKeySecret, method: "GET", resource, headers, query: q });
  const url = new URL(u.origin);
  url.pathname = (u.pathname.replace(/\/$/, "") + resource).replace(/\/+/g, "/");
  for (const [k, v] of Object.entries(q)) url.searchParams.set(k, v);
  let res;
  try {
    res = await fetch(url, { method: "GET", headers: { ...headers, accept: "application/json", "user-agent": "m-market-service-health/" + VERSION }, redirect: "manual", signal: AbortSignal.timeout(timeout) });
  } catch (e) {
    const name = e && e.name;
    throw new SrcError(name === "TimeoutError" || name === "AbortError" ? "连接 SLS 超时" : "连不上 SLS，检查 Endpoint 是否可达（内网地址要在阿里云内网或 VPN 下）");
  }
  if (res.status >= 300 && res.status < 400) throw new SrcError("SLS 返回了重定向，已拒绝跟随");
  const text = await res.arrayBuffer().then(b => Buffer.from(b).toString("utf8"), () => { throw new SrcError("读取 SLS 返回的日志超时（日志体积大或网络慢）"); });
  let body;
  try {
    body = text ? JSON.parse(text) : null;
  } catch {
    body = null;
  }
  return { status: res.status, body, progress: res.headers.get("x-log-progress") || "Complete" };
}

/**
 * 读最近 windowMin 分钟的日志。query 里的 {service} 会换成服务名。
 * 返回 { items: [{ time(ms), text }], lines, truncated, query, windowMin, notes }
 */
async function slsCheckOnce(l, svcName, opts = {}) {
  // 时间范围 / 行数 / 总时限都来自配置（界面里可改），调用方显式传的优先（比如「测试连接」只读一小段）
  const now = opts.now ?? Date.now();
  const windowMin = opts.windowMin ?? clampInt(l.windowMin, 1, 1440, WINDOW_MIN);
  const maxLines = opts.maxLines ?? clampInt(l.maxLines, 10, 2000, MAX_LINES);
  const budgetMs = opts.budgetMs ?? clampInt(l.budgetSec, 10, 600, BUDGET_MS / 1000) * 1000;
  const timeout = Math.min(PAGE_TIMEOUT_MS, Math.max(5000, budgetMs));
  for (const [k, label] of [["endpoint", "Endpoint"], ["project", "Project"], ["logstore", "Logstore"], ["accessKeyId", "AccessKey ID"], ["accessKeySecret", "AccessKey Secret"]]) {
    if (!String(l[k] || "").trim()) throw new SrcError("SLS 没有填 " + label);
  }
  // Project / Logstore 里可以写 {service}，换成这个目标的服务名：一份公共设置就能覆盖所有服务
  if (/\{service\}/.test(l.project + l.logstore)) {
    const name = String(svcName || "").trim().replace(/[^\w.-]/g, "");
    if (!name) throw new SrcError("Project / Logstore 里用了 {service}，但这个目标没有服务名");
    l = { ...l, project: l.project.replace(/\{service\}/g, name), logstore: l.logstore.replace(/\{service\}/g, name) };
  }
  if (!/^[a-z0-9][a-z0-9-]{1,62}$/.test(l.project)) throw new SrcError("SLS 的 Project 名不合法（小写字母、数字、中划线）");
  if (!/^[\w.-]{1,128}$/.test(l.logstore)) throw new SrcError("SLS 的 Logstore 名不合法");
  const scrubSecrets = s => String(s ?? "").split(l.accessKeySecret).join("***").split(l.accessKeyId).join("***");
  const query = String(l.query || "ERROR").replace(/\{service\}/g, String(svcName || "").replace(/["\\]/g, "")).trim().slice(0, 1000);
  if (/\|\s*(delete|drop|update|insert)\b/i.test(query)) throw new SrcError("查询语句里不能有写操作");
  const to = Math.floor(now / 1000);
  const from = to - windowMin * 60;
  const items = [];
  const notes = [];
  let offset = 0;
  let truncated = false;
  const deadline = Date.now() + budgetMs;
  try {
    while (items.length < maxLines && Date.now() < deadline) {
      let r = await getLogs(l, { from, to, offset, line: PAGE, query, timeout });
      for (let i = 0; i < 3 && r.status === 200 && r.progress !== "Complete"; i++) r = await getLogs(l, { from, to, offset, line: PAGE, query, timeout }); // 结果还没算完，再取一次
      if (r.status !== 200) throw new SrcError(explain(r.status, r.body, scrubSecrets));
      const rows = Array.isArray(r.body) ? r.body : [];
      for (const row of rows) {
        const text = Object.entries(row)
          .filter(([k, v]) => !/^__/.test(k) && typeof v === "string" && v)
          .map(([, v]) => v)
          .join("\n");
        items.push({ time: (Number(row.__time__) || 0) * 1000, text: text.slice(0, 20000) });
      }
      if (rows.length < PAGE) break;
      offset += PAGE;
      if (items.length >= maxLines) truncated = true;
      else if (Date.now() >= deadline) {
        truncated = true;
        notes.push("读日志花了很久（网络慢或日志体积大），只用了已经读到的 " + items.length + " 行");
      }
    }
  } catch (e) {
    // 已经读到一部分、后面的页超时：用已有的，并说明；一行都没读到才报错
    if (e instanceof SrcError && items.length && /超时/.test(e.message)) {
      truncated = true;
      notes.push("后面的日志读取超时，只用了已经读到的 " + items.length + " 行");
    } else if (e instanceof SrcError) throw new SrcError(scrubSecrets(e.message));
    else throw new SrcError(scrubSecrets(e && e.message ? e.message : String(e)));
  }
  if (truncated && !notes.length) notes.push("日志很多，只读了最近 " + maxLines + " 行 ERROR，次数是「抽样中的次数」，不是总数");
  return { project: l.project, logstore: l.logstore, query, windowMin, lines: items.length, truncated, items: items.slice(0, maxLines), notes };
}

/** 系统自带的 Project（云监控、ARMS、OSS 日志等），找 Logstore 时不翻它们 */
const SYS_PROJECT = /^(cms-|default-cms|proj-xtrace|oss-log|sls-alert|log-service|workspace-)/;
const lsCache = new Map(); // endpoint|AccessKeyId → { at, map: Logstore 名(小写) → [Project] }

/** 账号下哪些 Project 里有这个名字的 Logstore（翻一遍所有 Project，10 分钟内不重复翻） */
async function findLogstore(l, logstore) {
  const key = l.endpoint + "|" + l.accessKeyId;
  let c = lsCache.get(key);
  if (!c || Date.now() - c.at > 600000) {
    const projects = (await slsList(l, "")).projects.map(x => x.name).filter(n => !SYS_PROJECT.test(n)).slice(0, 80);
    const map = new Map();
    let next = 0;
    await Promise.all(
      Array.from({ length: 6 }, async () => {
        while (next < projects.length) {
          const name = projects[next++];
          try {
            for (const s of (await slsList(l, name)).logstores) {
              const k = s.toLowerCase();
              if (!map.has(k)) map.set(k, []);
              map.get(k).push(name);
            }
          } catch {
            /* 没权限的 Project 跳过 */
          }
        }
      }),
    );
    for (const v of map.values()) v.sort();
    c = { at: Date.now(), map, scanned: projects.length };
    lsCache.set(key, c);
  }
  return { projects: c.map.get(String(logstore).toLowerCase()) || [], scanned: c.scanned };
}

/**
 * 读日志。配置的 Project 里没有这个服务的 Logstore 时（服务分散在多个 Project 里很常见），
 * 自动到账号下别的 Project 里找同名 Logstore 再读，并在结果里说明改用了哪个 Project。
 */
async function slsCheck(l, svcName, opts = {}) {
  try {
    return await slsCheckOnce(l, svcName, opts);
  } catch (e) {
    if (!(e instanceof SrcError) || !/没有这个 (Logstore|Project)/.test(e.message) || opts.noResolve) throw e;
    const name = String(svcName || "").trim().replace(/[^\w.-]/g, "");
    const logstore = String(l.logstore || "").replace(/\{service\}/g, name);
    const project0 = String(l.project || "").replace(/\{service\}/g, name);
    let found;
    try {
      found = await findLogstore(l, logstore);
    } catch {
      throw e; // 找不了（没有 ListProject 权限等）：还是报原来的错
    }
    const hit = found.projects.find(p => p !== project0);
    if (!hit) throw new SrcError("账号下找不到叫「" + logstore + "」的 Logstore（对照了 " + found.scanned + " 个 Project）：确认这个服务的日志库名，或在公共设置里改 Logstore");
    const r = await slsCheckOnce({ ...l, project: hit, logstore }, svcName, opts);
    r.notes = [...(r.notes || []), "配置的 Project「" + project0 + "」里没有 Logstore「" + logstore + "」，自动改用 Project「" + hit + "」"];
    return r;
  }
}

/**
 * 列出这个账号能看到的 Project，或某个 Project 下的 Logstore（ListProject / ListLogStores，只读）。
 * 界面里用它做下拉选择，不用手敲、也不用写死。
 */
async function slsList(l, project) {
  for (const [k, label] of [["endpoint", "Endpoint"], ["accessKeyId", "AccessKey ID"], ["accessKeySecret", "AccessKey Secret"]]) {
    if (!String(l[k] || "").trim()) throw new SrcError("SLS 没有填 " + label);
  }
  const scrubSecrets = s => String(s ?? "").split(l.accessKeySecret).join("***").split(l.accessKeyId).join("***");
  const get = async (host, resource, query) => {
    const headers = { Date: new Date().toUTCString(), "Content-Type": "application/json", "x-log-apiversion": "0.6.0", "x-log-bodyrawsize": "0", "x-log-signaturemethod": "hmac-sha1" };
    headers.Authorization = "LOG " + l.accessKeyId + ":" + sign({ secret: l.accessKeySecret, method: "GET", resource, headers, query });
    const url = new URL(host.origin);
    url.pathname = resource;
    for (const [k, v] of Object.entries(query)) url.searchParams.set(k, v);
    let res;
    try {
      res = await fetch(url, { method: "GET", headers: { ...headers, accept: "application/json", "user-agent": "m-market-service-health/" + VERSION }, redirect: "manual", signal: AbortSignal.timeout(25000) });
    } catch (e) {
      throw new SrcError(e && (e.name === "TimeoutError" || e.name === "AbortError") ? "连接 SLS 超时" : "连不上 SLS，检查 Endpoint 是否可达");
    }
    if (res.status >= 300 && res.status < 400) throw new SrcError("SLS 返回了重定向，已拒绝跟随");
    const text = await res.text().catch(() => "");
    let body = null;
    try {
      body = text ? JSON.parse(text) : null;
    } catch {
      body = null;
    }
    if (res.status !== 200) throw new SrcError(explain(res.status, body, scrubSecrets));
    return body || {};
  };
  try {
    if (!project) {
      const base = slsUrl(l.endpoint, "x");
      // 列 Project 用不带 Project 前缀的域名
      const root = new URL(base.origin);
      root.hostname = root.hostname.replace(/^x\./, "");
      const projects = [];
      for (let offset = 0; offset < 500; offset += 100) {
        const b = await get(root, "/", { offset: String(offset), size: "100" });
        for (const p of b.projects || []) projects.push({ name: String(p.projectName), description: String(p.description || "").slice(0, 80), region: String(p.region || "") });
        if (!b.projects || b.projects.length < 100 || projects.length >= Number(b.total || 0)) break;
      }
      return { projects: projects.sort((a, b) => (a.name < b.name ? -1 : 1)), logstores: [] };
    }
    if (!/^[a-z0-9][a-z0-9-]{1,62}$/.test(project)) throw new SrcError("SLS 的 Project 名不合法（小写字母、数字、中划线）");
    const b = await get(slsUrl(l.endpoint, project), "/logstores", { offset: "0", size: "500" });
    return { projects: [], project, logstores: (b.logstores || []).map(String).sort() };
  } catch (e) {
    throw new SrcError(scrubSecrets(e && e.message ? e.message : String(e)));
  }
}

module.exports = { slsCheck, slsList, findLogstore, sign, slsUrl };
