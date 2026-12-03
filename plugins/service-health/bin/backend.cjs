"use strict";
/**
 * 服务健康检查：给一个服务做细致体检。
 *   数据源（都可选）：服务健康端点 / Actuator、SkyWalking、Nacos、本地代码目录
 *   产出：评分 + 8 个维度 + 问题清单（位置 / 证据 / 原因 / 修改步骤 / 改前改后代码 / 预期收益）
 *
 * 安全约定：
 *  - 全部只读：只发 GET / GraphQL 查询；代码目录只读文件，不改不传。
 *  - 账号密码只存在插件数据目录里，不回传给界面（界面只知道「已保存」），不写进报告、工具结果和报错。
 *  - 报告里扫到的密码 / 密钥 / 令牌会被打码。
 */
const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const { serve, settings, dataDir } = require("./rpc.cjs");
const { httpCheck, swCheck, nacosCheck, checkUrl, request, SrcError } = require("./sources.cjs");
const { scan } = require("./code.cjs");
const { slsCheck, slsList, slsUrl } = require("./logs.cjs");
const { analyze, registryDisabled, toMarkdown, DIMS } = require("./analyze.cjs");
const { toHtml } = require("./report.cjs");
const { listRepoServices } = require("./repos.cjs");

const VERSION = require("../manifest.json").version;
const cfg = settings();
const REPORT_DIR = path.join(dataDir(), "reports");
const MAX_TARGETS = 200;
const MAX_HISTORY = 40;
const MAX_RUNS = 20;

const str = (v, n = 500) => String(v == null ? "" : v).trim().slice(0, n);
const SECTION_SECRETS = { http: ["password"], sw: ["password", "token"], nacos: ["password"], code: [], log: ["accessKeySecret"] };
const LOG_FIELDS = ["endpoint", "project", "logstore", "accessKeyId", "accessKeySecret", "query", "windowMin", "maxLines", "budgetSec"];
// 服务自己可以单独改的日志字段（连接信息 endpoint / AccessKey 跟公共设置走）
const LOG_OWN = ["project", "logstore", "query", "windowMin", "maxLines", "budgetSec"];

// ───────── 目标（检查对象）─────────

function normTarget(t, old) {
  const o = old || {};
  const pick = (sec, fields) => {
    const src = (t && t[sec]) || {};
    const prev = o[sec] || {};
    const out = {};
    for (const f of fields) {
      const secret = SECTION_SECRETS[sec].includes(f);
      if (secret) {
        // 没填 = 保持原来的；clear 标记 = 清掉
        if (src["clear" + f[0].toUpperCase() + f.slice(1)]) out[f] = "";
        else out[f] = src[f] ? str(src[f], 400) : prev[f] || "";
      } else out[f] = str(src[f], f === "dir" ? 1000 : 500);
    }
    return out;
  };
  const id = o.id || str(t && t.id, 40) || crypto.randomUUID().slice(0, 8);
  return {
    id,
    name: str(t && t.name, 80) || "未命名服务",
    service: str(t && t.service, 200),
    http: pick("http", ["url", "healthPath", "metricsPath", "user", "password"]),
    sw: pick("sw", ["url", "service", "user", "password", "token"]),
    nacos: pick("nacos", ["url", "service", "namespace", "group", "dataIds", "user", "password"]),
    code: { ...pick("code", ["dir"]), includeTests: !!(t && t.code && t.code.includeTests) },
    log: pick("log", LOG_FIELDS),
    ...(o.repo ? { repo: o.repo } : {}),
    ...(o.auto ? { auto: true } : {}),
  };
}
// 老版本保存的目标没有 log 这一段：读出来时补上，后面的代码就不用到处判断
const allTargets = () => (Array.isArray(cfg.get().targets) ? cfg.get().targets : []).map(t => (t.log ? t : { ...t, log: {} }));
const getTarget = id => {
  const t = allTargets().find(x => x.id === id);
  if (!t) throw new Error("没有这个检查目标，请先在「目标管理」里添加");
  return t;
};
/** 给界面看的版本：密码 / 令牌换成「已保存」标记 */
function publicTarget(t) {
  const out = JSON.parse(JSON.stringify(t));
  for (const [sec, fields] of Object.entries(SECTION_SECRETS)) for (const f of fields) {
    out[sec]["has" + f[0].toUpperCase() + f.slice(1)] = !!out[sec][f];
    delete out[sec][f];
  }
  const eff = effective(t);
  out.sources = configured(eff);
  out.inherits = { sw: !t.sw.url && !!eff.sw.url, nacos: !t.nacos.url && !!eff.nacos.url, log: !t.log.endpoint && !!eff.log.endpoint };
  out.connFrom = connSource(t);
  const h = (loadStore(t.id).history || []).slice(-1)[0];
  out.last = h ? { at: h.at, score: h.score, grade: h.grade } : null;
  return out;
}

// ───────── 公共数据源（所有服务共用，服务自己没填时用它）─────────

const DEF_FIELDS = { sw: ["url", "user", "password", "token"], nacos: ["url", "user", "password", "namespace", "group", "dataIds"], log: LOG_FIELDS };
const DEF_SECRETS = { sw: ["password", "token"], nacos: ["password"], log: ["accessKeySecret"] };
const DEF_SECS = ["sw", "nacos", "log"];
const DEF_LABEL = { sw: "SkyWalking 地址", nacos: "Nacos 地址", log: "SLS 接入地址" };
function allDefaults() {
  const d = cfg.get().defaults || {};
  return { sw: d.sw || {}, nacos: d.nacos || {}, log: d.log || {}, reportDir: d.reportDir || "", useInstalled: d.useInstalled !== false };
}
/**
 * 已经装好的「SkyWalking」「Nacos」插件里保存的连接：直接拿来用，不用再填一遍。
 * 只读它们的 settings.json（同一个 plugin-data 目录下），只在内存里用，不复制、不回传给界面。
 */
function installedConn() {
  const out = { sw: null, nacos: null };
  try {
    const root = path.dirname(dataDir());
    if (path.basename(root) !== "plugin-data") return out;
    const rd = id => {
      try {
        return JSON.parse(fs.readFileSync(path.join(root, id, "settings.json"), "utf8").replace(/^\uFEFF/, "")) || {};
      } catch {
        return {};
      }
    };
    const s = rd("skywalking");
    if (s.url) out.sw = { url: str(s.url), user: str(s.user), password: str(s.password, 400), token: str(s.token, 400) };
    const n = rd("nacos");
    if (n.url) out.nacos = { url: str(n.url), user: str(n.user), password: str(n.password, 400), namespace: str(n.namespace) };
  } catch {}
  return out;
}
function saveDefaults(p) {
  const old = allDefaults();
  const next = { sw: {}, nacos: {}, log: {}, reportDir: str(p.reportDir, 1000), useInstalled: p.useInstalled !== false };
  for (const sec of DEF_SECS) {
    const src = (p[sec] || {});
    for (const f of DEF_FIELDS[sec]) {
      if (DEF_SECRETS[sec].includes(f)) next[sec][f] = src["clear" + f[0].toUpperCase() + f.slice(1)] ? "" : src[f] ? str(src[f], 400) : old[sec][f] || "";
      else next[sec][f] = str(src[f], 500);
    }
    if (sec === "log") {
      if (next.log.endpoint) checkLogConn(next.log);
    } else if (next[sec].url) checkUrl(next[sec].url, DEF_LABEL[sec]);
  }
  if (next.reportDir) {
    const d = path.resolve(next.reportDir);
    if (path.parse(d).root === d) throw new Error("报告保存目录不能是磁盘根目录");
    try {
      fs.mkdirSync(d, { recursive: true });
      fs.accessSync(d, fs.constants.W_OK);
    } catch {
      throw new Error("报告保存目录不能写入：" + d);
    }
  }
  cfg.set({ defaults: next });
  return publicDefaults();
}
function publicDefaults() {
  const d = allDefaults();
  const out = { sw: { ...d.sw }, nacos: { ...d.nacos }, log: { ...d.log }, reportDir: d.reportDir, useInstalled: d.useInstalled, defaultReportDir: path.join(dataDir(), "exports") };
  for (const sec of DEF_SECS) for (const f of DEF_SECRETS[sec]) {
    out[sec]["has" + f[0].toUpperCase() + f.slice(1)] = !!out[sec][f];
    delete out[sec][f];
  }
  const ins = installedConn();
  // 界面上显示「已保存」：自己存了的，或者和已装插件同一个地址 / 账号（后台会用已装插件里的密码）
  if (d.useInstalled) {
    const a = !out.sw.hasPassword && !out.sw.hasToken ? installedSecret("sw", d.sw, ins) : null;
    if (a) { out.sw.hasPassword = !!a.password; out.sw.hasToken = !!a.token; }
    const b = !out.nacos.hasPassword ? installedSecret("nacos", d.nacos, ins) : null;
    if (b) out.nacos.hasPassword = !!b.password;
  }
  out.installed = {
    sw: ins.sw ? { url: ins.sw.url, user: ins.sw.user, hasPassword: !!ins.sw.password, hasToken: !!ins.sw.token } : null,
    nacos: ins.nacos ? { url: ins.nacos.url, user: ins.nacos.user, namespace: ins.nacos.namespace, hasPassword: !!ins.nacos.password } : null,
  };
  return out;
}
/**
 * 公共设置 / 目标里填了和「已装插件」同一个地址、同一个账号，但没填密码：
 * 密码用已装插件里存的（界面从来看不到它，所以只能后台补）。不是同一个地址 / 账号就不补，免得把别处的密码发到不认识的地址。
 */
const sameOrigin = (a, b) => {
  try {
    return new URL(a).origin.toLowerCase() === new URL(b).origin.toLowerCase();
  } catch {
    return false;
  }
};
function installedSecret(sec, cur, ins) {
  const i = ins && ins[sec];
  if (!i || !cur || !cur.url || !sameOrigin(cur.url, i.url)) return null;
  if (String(cur.user || "") !== String(i.user || "")) return null;
  return i;
}
/** 检查时真正用的配置：服务自己没填 SkyWalking / Nacos 地址，先用公共设置，再用已装插件里保存的连接（服务名仍然用自己的） */
function effective(t) {
  const d = allDefaults();
  const ins = d.useInstalled ? installedConn() : { sw: null, nacos: null };
  const e = JSON.parse(JSON.stringify(t));
  if (!e.log) e.log = {};
  if (!e.log.endpoint && d.log.endpoint) {
    // 公共设置做底，服务自己填了的字段（Project / Logstore / 查询 / 时间范围…）覆盖它
    const own = {};
    for (const k of LOG_OWN) if (e.log[k]) own[k] = e.log[k];
    e.log = { ...d.log, ...own };
  }
  if (!e.sw.url) {
    if (d.sw.url) e.sw = { ...d.sw, service: e.sw.service };
    else if (ins.sw) e.sw = { ...ins.sw, service: e.sw.service };
  }
  if (!e.nacos.url) {
    if (d.nacos.url) e.nacos = { ...d.nacos, service: e.nacos.service, dataIds: e.nacos.dataIds || d.nacos.dataIds || "" };
    else if (ins.nacos) e.nacos = { ...ins.nacos, group: "", dataIds: e.nacos.dataIds || "", service: e.nacos.service };
  }
  // 地址 / 账号和已装插件一样、自己没填密码：用已装插件里存的密码
  const isw = !e.sw.password && !e.sw.token ? installedSecret("sw", e.sw, ins) : null;
  if (isw) e.sw = { ...e.sw, password: isw.password, token: isw.token };
  const inc = !e.nacos.password ? installedSecret("nacos", e.nacos, ins) : null;
  if (inc) e.nacos = { ...e.nacos, password: inc.password };
  return e;
}
/** 这个目标的 SkyWalking / Nacos 连接来自哪里：自己填的 / 公共设置 / 已装插件 */
function connSource(t) {
  const d = allDefaults();
  const ins = d.useInstalled ? installedConn() : {};
  const of = k => (t[k].url ? "own" : d[k].url ? "defaults" : ins[k] ? "plugin" : "");
  return { sw: of("sw"), nacos: of("nacos"), log: t.log.endpoint ? "own" : d.log.endpoint ? "defaults" : "" };
}
/** SLS 连接信息的基本校验（不联网） */
function checkLogConn(l) {
  const fill = s => String(s || "").replace(/\{service\}/g, "x"); // Project / Logstore 里可以写 {service}
  try {
    slsUrl(l.endpoint, fill(l.project) || "x");
  } catch (e) {
    throw new Error(e.message);
  }
  if (l.project && !/^[a-z0-9][a-z0-9-]{1,62}$/.test(fill(l.project))) throw new Error("SLS 的 Project 名不合法（小写字母、数字、中划线；可以写 {service}）");
  if (l.logstore && !/^[\w.-]{1,128}$/.test(fill(l.logstore))) throw new Error("SLS 的 Logstore 名不合法");
  for (const [k, label, hi] of [["windowMin", "时间范围（分钟）", 1440], ["maxLines", "最多读取行数", 2000], ["budgetSec", "读日志总时限（秒）", 600]]) {
    if (l[k] && (!/^\d{1,5}$/.test(String(l[k])) || Number(l[k]) < 1 || Number(l[k]) > hi)) throw new Error("SLS 的「" + label + "」要填 1 到 " + hi + " 之间的整数，留空用默认值");
  }
}
const secretsOfAll = t => [...secretsOf(t), ...secretsOf(effective(t))];

// ───────── 代码仓库里的服务 ─────────

function repoServices(p) {
  const r = listRepoServices(!!(p && p.refresh));
  const ts = allTargets();
  return {
    ...r,
    items: r.items.map(i => {
      const hit = ts.find(t => t.repo === i.repo && t.service === i.service) || ts.find(t => t.service === i.service && path.resolve(t.code.dir || "") === path.resolve(i.dir));
      return { ...i, targetId: hit ? hit.id : "" };
    }),
  };
}
/** 从代码仓库的服务一键建一个检查目标（代码目录 = 服务所在模块；SkyWalking / Nacos 用公共设置） */
function adoptService(p) {
  const r = listRepoServices(false);
  const it = r.items.find(i => i.key === p.key);
  if (!it) throw new Error("代码仓库里没有这个服务，点「刷新」重新读取仓库列表");
  const ts = allTargets();
  const hit = ts.find(t => t.repo === it.repo && t.service === it.service);
  if (hit) return { target: publicTarget(hit), created: false };
  const t = normTarget({ name: it.service, service: it.service, code: { dir: it.dir } }, null);
  t.repo = it.repo;
  t.auto = true;
  cfg.set({ targets: [...ts, t] });
  return { target: publicTarget(t), created: true };
}
// ───────── 同步：SkyWalking / SLS 里的服务 ─────────
// 左上角的服务列表除了代码仓库，还会把 SkyWalking 里已上报的服务、SLS 默认 Project 下的 Logstore 列出来，选一个就自动建立检查目标。
let remoteCache = { at: 0, key: "", data: null };

/** SkyWalking 里已上报的真实服务（虚拟的数据库 / MQ 不算） */
async function swServiceNames(sw) {
  const u = checkUrl(sw.url, "SkyWalking 地址");
  const base = u.origin + u.pathname.replace(/\/$/, "").replace(/\/(dashboard|graphql)(\/.*)?$/i, "");
  const headers = { "content-type": "application/json" };
  if (sw.token) headers.authorization = "Bearer " + sw.token;
  else if (sw.user) headers.authorization = "Basic " + Buffer.from(sw.user + ":" + sw.password).toString("base64");
  const ask = query => request(base + "/graphql", { method: "POST", headers, body: JSON.stringify({ query }), timeout: 15000 });
  let r = await ask("{ listServices { name normal layers } }");
  if (!(r.json && r.json.data && Array.isArray(r.json.data.listServices))) r = await ask('{ listServices(layer: "GENERAL") { name normal layers } }'); // 老版本要带 layer
  if (r.error && r.status == null) throw new Error(r.error);
  if (r.status === 401 || r.status === 403) throw new Error("SkyWalking 需要登录或账号密码不对（" + r.status + "）");
  const list = r.json && r.json.data && r.json.data.listServices;
  if (!Array.isArray(list)) throw new Error("SkyWalking 没有返回服务列表（HTTP " + r.status + "）");
  return list.filter(s => s && s.name && s.normal !== false).map(s => String(s.name));
}

async function remoteServices(p) {
  const e = effective(normTarget({ name: "x", service: "x" }, null));
  const l = e.log || {};
  const logOn = !!(l.endpoint && l.accessKeyId && l.accessKeySecret && l.project && !/\{service\}/.test(l.project));
  const key = JSON.stringify([e.sw.url, e.sw.user, logOn && [l.endpoint, l.project]]);
  const mark = data => ({ ...data, items: data.items.map(i => ({ ...i, targetId: (allTargets().find(t => t.service === i.service || t.name === i.service) || {}).id || "" })) });
  if (!(p && p.refresh) && remoteCache.data && remoteCache.key === key && Date.now() - remoteCache.at < 5 * 60 * 1000) return mark(remoteCache.data);
  const by = new Map();
  const errors = [];
  const add = (name, from) => {
    const k = name.toLowerCase();
    if (!by.has(k)) by.set(k, { service: name, from: [] });
    if (!by.get(k).from.includes(from)) by.get(k).from.push(from);
  };
  const sources = { sw: !!e.sw.url, log: logOn };
  await Promise.all([
    (async () => {
      if (!e.sw.url) return;
      try {
        for (const n of await swServiceNames(e.sw)) add(n, "sw");
      } catch (err) {
        errors.push({ src: "sw", message: scrubText(err.message, e) });
      }
    })(),
    (async () => {
      if (!logOn) return;
      try {
        for (const n of (await slsList(l, l.project)).logstores) add(n, "log");
      } catch (err) {
        errors.push({ src: "log", message: scrubText(err.message, e) });
      }
    })(),
  ]);
  const data = { items: [...by.values()].sort((a, b) => (a.service.toLowerCase() < b.service.toLowerCase() ? -1 : 1)).slice(0, 300), errors, sources };
  if (!errors.length) remoteCache = { at: Date.now(), key, data };
  return mark(data);
}
/** 选了一个 SkyWalking / SLS 里的服务：建一个检查目标（SkyWalking / Nacos / 日志用公共设置；代码仓库里有同名服务就带上代码目录） */
function adoptRemote(p) {
  const name = str(p.service, 200);
  if (!name || /[\u0000-\u001f"\\]/.test(name)) throw new Error("服务名不合法");
  const ts = allTargets();
  const hit = ts.find(t => t.service === name || t.name === name);
  if (hit) return { target: publicTarget(hit), created: false };
  if (ts.length >= MAX_TARGETS) throw new Error("检查目标最多 " + MAX_TARGETS + " 个，先删掉不用的");
  let repo = null;
  try {
    repo = listRepoServices(false).items.find(i => i.service.toLowerCase() === name.toLowerCase()) || null;
  } catch {}
  const t = normTarget({ name, service: name, code: repo ? { dir: repo.dir } : {} }, null);
  if (repo) t.repo = repo.repo;
  t.auto = true;
  cfg.set({ targets: [...ts, t] });
  return { target: publicTarget(t), created: true };
}
function configured(t) {
  const l = t.log || {};
  return { http: !!t.http.url, sw: !!t.sw.url, nacos: !!t.nacos.url, code: !!t.code.dir, log: !!(l.endpoint && l.project && l.logstore && l.accessKeyId && l.accessKeySecret) };
}
const secretsOf = t => [t.http.password, t.sw.password, t.sw.token, t.nacos.password, t.log && t.log.accessKeySecret, t.log && t.log.accessKeyId].filter(Boolean);
function scrubText(s, t) {
  let out = String(s ?? "");
  for (const x of secretsOfAll(t)) if (String(x).length >= 3) out = out.split(String(x)).join("***");
  return out;
}

function listTargets() {
  return { targets: allTargets().map(publicTarget), defaults: publicDefaults(), version: VERSION };
}
function saveTarget(p) {
  const list = allTargets();
  const i = list.findIndex(x => x.id === (p.target && p.target.id));
  if (i < 0 && list.length >= MAX_TARGETS) throw new Error("检查目标最多 " + MAX_TARGETS + " 个，先删掉不用的");
  const t = normTarget(p.target || {}, i >= 0 ? list[i] : null);
  const eff = effective(t);
  if (!t.service && !eff.sw.service && !eff.nacos.service && (eff.sw.url || eff.nacos.url)) throw new Error("请填「服务名」：SkyWalking / Nacos 里这个服务叫什么");
  for (const [k, label] of [["http", "健康检查地址"], ["sw", "SkyWalking 地址"], ["nacos", "Nacos 地址"]]) if (t[k].url) checkUrl(t[k].url, label);
  if (t.code.dir) codeDirOk(t.code.dir);
  if (t.log.endpoint) {
    checkLogConn(t.log);
    if (!t.log.project || !t.log.logstore || !t.log.accessKeyId || !t.log.accessKeySecret) throw new Error("SLS 要填全：Endpoint、Project、Logstore、AccessKey ID 和 Secret");
  }
  const cf = configured(eff);
  if (!cf.http && !cf.sw && !cf.nacos && !cf.code && !cf.log) throw new Error("至少接入一个数据源（健康检查地址 / SkyWalking / Nacos / 代码目录 / 日志）");
  if (i >= 0) list[i] = t;
  else list.push(t);
  cfg.set({ targets: list });
  return { target: publicTarget(t) };
}
function deleteTarget(p) {
  const list = allTargets().filter(x => x.id !== p.id);
  cfg.set({ targets: list });
  try {
    fs.rmSync(path.join(REPORT_DIR, safeId(p.id) + ".json"), { force: true });
    fs.rmSync(runDir(p.id), { recursive: true, force: true });
  } catch {}
  return { ok: true };
}
const safeId = id => String(id).replace(/[^\w-]/g, "");

function codeDirOk(dir) {
  const d = path.resolve(dir);
  if (path.parse(d).root === d) throw new Error("代码目录不能是磁盘根目录，请选具体的项目目录");
  let st;
  try {
    st = fs.statSync(d);
  } catch {
    throw new Error("代码目录不存在或没有权限读取：" + d);
  }
  if (!st.isDirectory()) throw new Error("代码目录需要是一个文件夹：" + d);
  return d;
}

// ───────── 报告保存 ─────────

function loadStore(id) {
  try {
    return JSON.parse(fs.readFileSync(path.join(REPORT_DIR, safeId(id) + ".json"), "utf8"));
  } catch {
    return { last: null, history: [] };
  }
}
function saveStore(id, store) {
  fs.mkdirSync(REPORT_DIR, { recursive: true });
  fs.writeFileSync(path.join(REPORT_DIR, safeId(id) + ".json"), JSON.stringify(store));
}
// 每次检查的完整报告单独存一份（最近 MAX_RUNS 次），能回看；同时把 HTML / Markdown 写成文件，方便发给别人
const runDir = id => path.join(REPORT_DIR, safeId(id) + ".runs");
function saveRun(id, rep) {
  const d = runDir(id);
  fs.mkdirSync(d, { recursive: true });
  fs.writeFileSync(path.join(d, rep.at + ".json"), JSON.stringify(rep));
  const all = fs.readdirSync(d).filter(f => /^\d+\.json$/.test(f)).sort((a, b) => Number(b.slice(0, -5)) - Number(a.slice(0, -5)));
  for (const f of all.slice(MAX_RUNS)) fs.rmSync(path.join(d, f), { force: true });
}
function loadRun(id, at) {
  if (!/^\d{10,16}$/.test(String(at))) throw new Error("报告编号不对");
  try {
    return JSON.parse(fs.readFileSync(path.join(runDir(id), at + ".json"), "utf8"));
  } catch {
    throw new Error("这份报告已经被清理（只保留最近 " + MAX_RUNS + " 次）");
  }
}
const stamp = t => {
  const d = new Date(t);
  const p = n => String(n).padStart(2, "0");
  return d.getFullYear() + p(d.getMonth() + 1) + p(d.getDate()) + "-" + p(d.getHours()) + p(d.getMinutes()) + p(d.getSeconds());
};
const reportDirOf = () => allDefaults().reportDir || path.join(dataDir(), "exports");
/** 写 HTML + Markdown；失败不影响检查本身，把原因带回去 */
function writeReportFiles(rep) {
  try {
    const dir = path.resolve(reportDirOf());
    fs.mkdirSync(dir, { recursive: true });
    const base = path.join(dir, (String(rep.service || rep.name).replace(/[^\w.\-]+/g, "_").slice(0, 60) || "service") + "-" + stamp(rep.at));
    fs.writeFileSync(base + ".html", toHtml(rep));
    fs.writeFileSync(base + ".md", toMarkdown(rep));
    // 导出目录里只留最近 60 份，免得越积越多（用户自己指定的目录不清理）
    if (!allDefaults().reportDir) {
      const old = fs.readdirSync(dir).map(f => ({ f, t: fs.statSync(path.join(dir, f)).mtimeMs })).sort((a, b) => b.t - a.t).slice(120);
      for (const o of old) fs.rmSync(path.join(dir, o.f), { force: true });
    }
    return { html: base + ".html", md: base + ".md", dir };
  } catch (e) {
    return { error: "报告文件没写成功：" + (e && e.message ? e.message : e) };
  }
}
function historyEntry(rep) {
  return { at: rep.at, score: rep.score, grade: rep.grade, critical: rep.counts.critical, warn: rep.counts.warn, info: rep.counts.info, dims: Object.fromEntries(rep.dims.map(d => [d.key, d.score])) };
}

// ───────── 检查任务 ─────────

const jobs = new Map(); // jobId -> job
const running = new Map(); // targetId -> jobId
const STEPS = [
  { key: "http", label: "健康端点 / Actuator" },
  { key: "sw", label: "SkyWalking" },
  { key: "nacos", label: "Nacos" },
  { key: "code", label: "代码和配置扫描" },
  { key: "log", label: "日志（SLS）异常堆栈" },
  { key: "analyze", label: "分析并生成报告" },
];

function startRun(p) {
  const t = effective(getTarget(p.id));
  const live = running.get(t.id);
  if (live && jobs.get(live) && jobs.get(live).state === "running") return { jobId: live, reused: true };
  const on = configured(t);
  if (!on.http && !on.sw && !on.nacos && !on.code && !on.log) throw new Error("这个目标没有接入任何数据源，先到「目标管理」里补充");
  const job = { id: crypto.randomUUID().slice(0, 10), targetId: t.id, state: "running", startedAt: Date.now(), steps: STEPS.map(s => ({ ...s, state: on[s.key] === false ? "skip" : "pending", note: on[s.key] === false ? "没有配置" : "", ms: 0 })), report: null, error: "" };
  job.steps.find(s => s.key === "analyze").state = "pending";
  jobs.set(job.id, job);
  running.set(t.id, job.id);
  for (const [k, v] of jobs) if (v.state !== "running" && Date.now() - v.startedAt > 30 * 60000) jobs.delete(k); // 不留旧任务
  execute(job, t).catch(e => {
    job.state = "error";
    job.error = scrubText(e && e.message ? e.message : String(e), t);
  }).finally(() => {
    if (running.get(t.id) === job.id) running.delete(t.id);
  });
  return { jobId: job.id };
}

async function execute(job, t) {
  const stepOf = k => job.steps.find(s => s.key === k);
  const src = { http: { state: "skip", note: "" }, sw: { state: "skip", note: "" }, nacos: { state: "skip", note: "" }, code: { state: "skip", note: "" }, log: { state: "skip", note: "" } };
  const res = {};
  const run = async (key, enabled, noteIfOff, fn) => {
    const s = stepOf(key);
    if (!enabled) {
      src[key] = { state: "skip", note: noteIfOff };
      s.state = "skip";
      s.note = noteIfOff;
      return;
    }
    s.state = "running";
    const t0 = Date.now();
    try {
      res[key] = await fn();
      s.state = "ok";
      src[key] = { state: "ok", note: "" };
    } catch (e) {
      const msg = scrubText(e && e.message ? e.message : String(e), t).slice(0, 300);
      s.state = "fail";
      s.note = msg;
      src[key] = { state: "fail", note: msg };
    }
    s.ms = Date.now() - t0;
    if (s.state === "ok" && res[key]) {
      try {
        s.info = scrubText(sourceInfo(key, res[key]), t); // 进度里写明读到了什么（比如扫了多少文件），不用等报告
      } catch {}
    }
    if (s.state === "ok" && res[key] && res[key].notes && res[key].notes.length) s.note = res[key].notes.length + " 项数据没取到（不影响其余检查）";
    // Nacos 和代码扫描谁后完成都要重写 Nacos 那一行（有没有注册要看代码里的开关）
    if ((key === "nacos" || key === "code") && res.nacos && stepOf("nacos").state === "ok") {
      try {
        stepOf("nacos").info = scrubText(sourceInfo("nacos", res.nacos, res.code), t);
      } catch {}
    }
  };
  const on = configured(t);
  const svc = t.service;
  await Promise.all([
    run("http", on.http, "没有配置健康检查地址", () => httpCheck(t.http)),
    run("sw", on.sw, "没有配置 SkyWalking", () => {
      const name = t.sw.service || svc;
      if (!name) throw new SrcError("没有填服务名");
      return swCheck({ ...t.sw }, name);
    }),
    run("nacos", on.nacos, "没有配置 Nacos", () => {
      const name = t.nacos.service || svc;
      if (!name) throw new SrcError("没有填服务名");
      return nacosCheck({ ...t.nacos }, name);
    }),
    run("code", on.code, "没有配置代码目录", () => scan(codeDirOk(t.code.dir), { includeTests: !!t.code.includeTests })),
    run("log", on.log, "没有配置日志（SLS）", () => slsCheck(t.log, t.sw.service || svc)),
  ]);
  const an = stepOf("analyze");
  an.state = "running";
  const t0 = Date.now();
  const nothing = !res.http && !res.sw && !res.nacos && !res.code && !res.log;
  if (nothing) {
    an.state = "fail";
    an.note = "所有数据源都没取到数据";
    job.state = "error";
    job.error = "所有数据源都失败了：" + Object.entries(src).filter(([, v]) => v.state === "fail").map(([k, v]) => k + "：" + v.note).join("；");
    return;
  }
  const a = analyze({ target: t, http: res.http || null, sw: res.sw || null, nacos: res.nacos || null, code: res.code || null, logs: res.log || null, src });
  const rep = {
    id: t.id, name: t.name, service: svc || t.sw.service || t.nacos.service || "", at: Date.now(), ms: Date.now() - job.startedAt, version: VERSION,
    ...a,
    sources: Object.fromEntries(Object.entries(src).map(([k, v]) => [k, { ...v, info: sourceInfo(k, res[k], res.code) }])),
    notes: ["sw", "nacos", "log"].flatMap(k => ((res[k] && res[k].notes) || []).map(n => (k === "sw" ? "SkyWalking · " : k === "log" ? "日志 · " : "Nacos · ") + n)),
  };
  // 最后一道保险：报告里不可能出现保存的密码和令牌
  const clean = JSON.parse(scrubText(JSON.stringify(rep), t));
  clean.files = writeReportFiles(clean);
  const store = loadStore(t.id);
  store.history = [...(store.history || []), historyEntry(clean)].slice(-MAX_HISTORY);
  store.last = clean;
  saveStore(t.id, store);
  saveRun(t.id, clean);
  an.state = "ok";
  an.ms = Date.now() - t0;
  job.report = clean;
  job.history = store.history;
  job.state = "done";
}
function sourceInfo(k, r, codeRes) {
  if (!r) return "";
  if (k === "nacos" && !r.serviceFound) {
    // 服务列表里没有它：要结合代码里的注册开关才能下结论
    const off = registryDisabled(codeRes);
    const head = "Nacos " + (r.version || "") + "，";
    const tail = "，" + r.configs.length + " 个配置已检查";
    if (off) return head + "只用作配置中心：代码里关了注册（" + off.file + ":" + off.line + " " + off.key + "=false），服务列表里没有它是正常的" + tail;
    if (codeRes && codeRes.index) return head + "服务列表里没有它，代码里也没有关掉注册：可能没启动或注册失败（详见报告）" + tail;
    return head + "服务列表里没有它（要看代码里是否关了注册才能判断，没配代码目录就无法确认）" + tail;
  }
  if (k === "http") return r.base + "，健康检查 " + (r.health.reachable ? "可访问" : "不可访问") + "，指标 " + Object.keys(r.metrics).length + " 项";
  if (k === "sw") return r.serviceFound === false ? "没有找到服务 " + r.service : "SkyWalking " + (r.version || "") + "，服务 " + r.service + "，" + r.instanceCount + " 个实例，" + r.traces.length + " 条链路已分析";
  if (k === "nacos") return "Nacos " + (r.version || "") + "，" + (r.serviceFound ? r.instances.length + " 个实例" : "服务列表里没有它（未注册，或本来就只用配置中心）") + "，" + r.configs.length + " 个配置已检查";
  if (k === "log") return "SLS " + r.project + "/" + r.logstore + "，最近 " + r.windowMin + " 分钟读到 " + r.lines + " 行（查询：" + r.query + "）";
  if (k === "code") return r.stats.files + " 个文件，" + r.stats.lines + " 行";
  return "";
}

function jobStatus(p) {
  const job = jobs.get(String(p.jobId));
  if (!job) throw new Error("这个检查任务已经过期，请重新检查");
  return { state: job.state, steps: job.steps, elapsed: Date.now() - job.startedAt, error: job.error, report: job.state === "done" ? job.report : null, history: job.state === "done" ? job.history : null };
}
async function waitJob(jobId, ms = 4 * 60000) {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) {
    const j = jobs.get(jobId);
    if (!j) throw new Error("检查任务丢失");
    if (j.state !== "running") return j;
    await new Promise(r => setTimeout(r, 400));
  }
  throw new Error("检查超过 " + Math.round(ms / 60000) + " 分钟还没完成，可以到界面里看进度");
}

function lastReport(p) {
  const t = getTarget(p.id);
  const s = loadStore(t.id);
  return { report: s.last || null, history: s.history || [] };
}
function pickReport(p) {
  const t = getTarget(p.id);
  const rep = p.at ? loadRun(t.id, p.at) : loadStore(t.id).last;
  if (!rep) throw new Error("还没有检查结果，先检查一次");
  return rep;
}
const fileBase = rep => (String(rep.service || rep.name).replace(/[^\w.\-]+/g, "_").slice(0, 60) || "service") + "-" + stamp(rep.at);
function markdown(p) {
  const rep = pickReport(p);
  return { text: toMarkdown(rep), filename: fileBase(rep) + ".md" };
}
function html(p) {
  const rep = pickReport(p);
  return { html: toHtml(rep), filename: fileBase(rep) + ".html", report: p.withReport ? rep : undefined };
}
/** 检查记录（最近的在前）：时间、分数、能不能回看 */
function runsOf(p) {
  const t = getTarget(p.id);
  const have = new Set();
  try {
    for (const f of fs.readdirSync(runDir(t.id))) if (/^\d+\.json$/.test(f)) have.add(Number(f.slice(0, -5)));
  } catch {}
  return { runs: (loadStore(t.id).history || []).slice().reverse().map(h => ({ ...h, viewable: have.has(h.at) })) };
}

// ───────── 测试连接 ─────────

/** 界面表单里填的（密钥没填就用已保存的）+ 公共设置，合成这次真正用的目标 */
function formTarget(p) {
  const old = p.useDefaults ? { id: "", sw: allDefaults().sw, nacos: allDefaults().nacos, log: allDefaults().log, http: {}, code: {} } : p.target && p.target.id ? allTargets().find(x => x.id === p.target.id) : null;
  return effective(normTarget(p.target || {}, old));
}
/** 列出账号下能看到的 SLS Project / Logstore，给界面下拉选择用（只读） */
async function logList(p) {
  const project = str(p.project, 80).replace(/\{service\}/g, "");
  let t = null;
  try {
    t = formTarget(p);
    return await slsList(t.log, project);
  } catch (e) {
    const msg = t ? scrubText(e.message, t) : e.message;
    // soft：界面自动联动时用，出错当结果返回（不弹红色的「插件后台出错」条）
    if (p.soft) return { projects: [], logstores: [], project, error: msg };
    throw new Error(msg);
  }
}

/** 账号下哪个 Project 里装着这些服务（Logstore 和服务同名）：界面用左上角的服务名来对，自动找出 Project */
const SYS_PROJECT = /^(cms-|default-cms|proj-xtrace|oss-log|sls-alert|log-service|workspace-)/;
async function logFind(p) {
  let t = null;
  try {
    t = formTarget(p);
    const names = [...new Set((Array.isArray(p.names) ? p.names : []).map(x => str(x, 200).toLowerCase()).filter(Boolean))].slice(0, 400);
    if (!names.length) throw new Error("没有可对照的服务名：左上角的服务列表里还没有服务");
    const cands = (await slsList(t.log, "")).projects.map(x => x.name).filter(n => !SYS_PROJECT.test(n)).slice(0, 60);
    const found = [];
    let next = 0;
    await Promise.all(
      Array.from({ length: 6 }, async () => {
        while (next < cands.length) {
          const name = cands[next++];
          try {
            const r = await slsList(t.log, name);
            const hit = r.logstores.filter(s => names.includes(s.toLowerCase()));
            if (hit.length) found.push({ project: name, matched: hit.slice(0, 30), matchedCount: hit.length, total: r.logstores.length });
          } catch {
            /* 这个 Project 没权限或读不了：跳过 */
          }
        }
      }),
    );
    const prefer = (Array.isArray(p.prefer) ? p.prefer : []).map(x => str(x, 200).toLowerCase()).filter(Boolean);
    const score = f => f.matched.filter(m => prefer.includes(m.toLowerCase())).length * 10000 + f.matchedCount; // 当前这个服务所在的 Project 排最前
    found.sort((a, b) => score(b) - score(a) || a.total - b.total || (a.project < b.project ? -1 : 1));
    return { found: found.slice(0, 5), scanned: cands.length };
  } catch (e) {
    const msg = t ? scrubText(e.message, t) : e.message;
    if (p.soft) return { found: [], scanned: 0, error: msg };
    throw new Error(msg);
  }
}

async function testSource(p) {
  const old = p.useDefaults ? { id: "", sw: allDefaults().sw, nacos: allDefaults().nacos, log: allDefaults().log, http: {}, code: {} } : p.target && p.target.id ? allTargets().find(x => x.id === p.target.id) : null;
  const t = effective(normTarget(p.target || {}, old));
  const which = String(p.which);
  const t0 = Date.now();
  const done = (ok, message) => ({ ok, message: scrubText(message, t), ms: Date.now() - t0 });
  try {
    if (which === "http") {
      const u = checkUrl(t.http.url, "健康检查地址");
      const hp = "/" + (t.http.healthPath || "/actuator/health").replace(/^\/+/, "");
      const r = await request(u.origin + u.pathname.replace(/\/$/, "") + hp, { headers: t.http.user ? { authorization: "Basic " + Buffer.from(t.http.user + ":" + t.http.password).toString("base64") } : {}, timeout: 8000 });
      if (r.error && r.status == null) return done(false, r.error);
      if (r.status === 401 || r.status === 403) return done(false, "需要鉴权（" + r.status + "）：填账号密码");
      if (r.status === 404) return done(false, "404：没有这个健康端点，检查地址和路径");
      return done(true, "HTTP " + r.status + (r.json && r.json.status ? "，状态 " + r.json.status : "") + "，" + r.ms + " ms");
    }
    if (which === "sw") {
      const u = checkUrl(t.sw.url, "SkyWalking 地址");
      const base = u.origin + u.pathname.replace(/\/$/, "").replace(/\/(dashboard|graphql)(\/.*)?$/i, "");
      const headers = { "content-type": "application/json" };
      if (t.sw.token) headers.authorization = "Bearer " + t.sw.token;
      else if (t.sw.user) headers.authorization = "Basic " + Buffer.from(t.sw.user + ":" + t.sw.password).toString("base64");
      const r = await request(base + "/graphql", { method: "POST", headers, body: JSON.stringify({ query: "{ version }" }), timeout: 12000 });
      if (r.error && r.status == null) return done(false, r.error);
      if (r.status === 401) return done(false, "需要登录或账号密码不对（401）");
      if (!r.json || !r.json.data) return done(false, "地址上没有 SkyWalking（HTTP " + r.status + "）");
      return done(true, "SkyWalking " + r.json.data.version);
    }
    if (which === "nacos") {
      const r = await nacosCheck({ ...t.nacos, dataIds: "" }, t.nacos.service || t.service || "x").catch(e => ({ __err: e }));
      if (r.__err) return done(false, r.__err.message);
      if (p.useDefaults) return done(true, "Nacos " + (r.version || "")); // 公共设置里没有具体服务，只说连上了
      return done(true, "Nacos " + (r.version || "") + (r.serviceFound ? "，服务有 " + r.instances.length + " 个实例" : "，连上了；服务列表里没有这个服务（未注册，或本来就只用配置中心）"));
    }
    if (which === "log") {
      const r = await slsCheck(t.log, t.sw.service || t.service || "x", { windowMin: 5, maxLines: 50 });
      return done(true, "连上了 SLS " + r.project + "/" + r.logstore + "，最近 5 分钟 " + r.lines + " 行匹配「" + r.query + "」");
    }
    if (which === "code") {
      const d = codeDirOk(t.code.dir);
      return done(true, "目录可读：" + d);
    }
  } catch (e) {
    return done(false, e.message);
  }
  throw new Error("不认识的数据源：" + which);
}

// ───────── 给 AI 的工具 ─────────

const resolveTarget = a => {
  const list = allTargets();
  const k = str(a.target || a.name || a.id).toLowerCase();
  if (!k) {
    if (list.length === 1) return list[0];
    throw new Error(list.length ? "有多个目标，请指定 target：" + list.map(x => x.name).join("、") : "还没有配置检查目标：请指定 target（代码仓库里的服务名或仓库名，可用 service_health_services 查看），或先在界面里添加");
  }
  const hit = list.find(x => x.id === k || x.name.toLowerCase() === k || x.service.toLowerCase() === k) || list.find(x => x.name.toLowerCase().includes(k));
  if (hit) return hit;
  const svc = listRepoServices(false).items.find(i => i.service.toLowerCase() === k || i.repo.toLowerCase() === k);
  if (svc) return getTarget(adoptService({ key: svc.key }).target.id);
  throw new Error("没有叫 " + a.target + " 的目标或代码仓库服务，现有：" + list.map(x => x.name).join("、"));
};
function brief(rep, max = 20) {
  const r = { ...rep, findings: rep.findings.slice(0, max) };
  let text = toMarkdown(r);
  if (rep.findings.length > max) text += "\n（还有 " + (rep.findings.length - max) + " 个较轻的问题未列出，在界面里可以看全部）\n";
  return text.length > 40000 ? text.slice(0, 40000) + "\n…（已截断）" : text;
}

const TARGET_PROP = { type: "string", description: "服务名 / 检查目标名 / 代码仓库名；只配置了一个目标时可省略" };

serve({
  id: "service-health",
  version: VERSION,
  methods: {
    "sh/targets": async () => listTargets(),
    "sh/save": async p => saveTarget(p || {}),
    "sh/delete": async p => deleteTarget(p || {}),
    "sh/test": async p => testSource(p || {}),
    "sh/logList": async p => logList(p || {}),
    "sh/logFind": async p => logFind(p || {}),
    "sh/run": async p => startRun(p || {}),
    "sh/job": async p => jobStatus(p || {}),
    "sh/last": async p => lastReport(p || {}),
    "sh/markdown": async p => markdown(p || {}),
    "sh/html": async p => html(p || {}),
    "sh/runs": async p => runsOf(p || {}),
    "sh/services": async p => repoServices(p || {}),
    "sh/adopt": async p => adoptService(p || {}),
    "sh/remote": async p => remoteServices(p || {}),
    "sh/adoptRemote": async p => adoptRemote(p || {}),
    "sh/defaults": async () => publicDefaults(),
    "sh/saveDefaults": async p => saveDefaults(p || {}),
    "sh/dims": async () => ({ dims: DIMS }),
  },
  tools: [
    {
      name: "service_health_targets",
      description: "列出已经配置的服务健康检查目标，以及每个目标接入了哪些数据源（健康端点 / SkyWalking / Nacos / 代码目录）。",
      readOnly: true,
      inputSchema: { type: "object", properties: {} },
      run: async () => {
        const l = allTargets();
        if (!l.length) return "还没有配置检查目标（可以用 service_health_services 看代码仓库里的服务，直接把服务名当 target 检查）。";
        return l.map(t => {
          const on = configured(effective(t));
          const s = loadStore(t.id).last;
          return `${t.name}  数据源：${[on.http && "健康端点", on.sw && "SkyWalking", on.nacos && "Nacos", on.code && "代码目录", on.log && "日志(SLS)"].filter(Boolean).join("、") || "无"}${s ? `  最近一次 ${new Date(s.at).toISOString().slice(0, 16).replace("T", " ")}Z 评分 ${s.score}（${s.grade}）` : "  还没检查过"}`;
        }).join("\n");
      },
    },
    {
      name: "service_health_run",
      description: "对一个服务做一次完整体检（可能要 10~60 秒）：返回综合评分、8 个维度的结论，以及问题清单——每个问题都带位置（文件:行 / 接口 / SQL / 配置）、证据、原因、修改步骤、改前改后代码和预期收益；同时生成一份检查报告文件（HTML + Markdown，路径在结果末尾）。target 可以是已配置的目标名，也可以是代码仓库里的服务名 / 仓库名（会自动建目标）。只读，不会改动任何服务或代码，只会写报告文件。",
      readOnly: true,
      inputSchema: { type: "object", properties: { target: TARGET_PROP, max_findings: { type: "number", description: "最多列出多少个问题，默认 20" } } },
      run: async a => {
        const t = resolveTarget(a || {});
        const { jobId } = startRun({ id: t.id });
        const j = await waitJob(jobId);
        if (j.state === "error") throw new Error(j.error || "检查失败");
        const f = j.report.files || {};
        return brief(j.report, Math.min(50, Math.max(1, Number(a && a.max_findings) || 20))) + (f.html ? `\n完整报告文件（HTML，可直接打开 / 打印 / 发给别人）：${f.html}\nMarkdown 版：${f.md}\n` : f.error ? `\n${f.error}\n` : "");
      },
    },
    {
      name: "service_health_services",
      description: "列出 M-Harness 已登记的代码仓库里的服务（按 spring.application.name 找，多模块仓库会有多个；找不到就用仓库名），可以用其中的服务名当 service_health_run 的 target。可按关键字过滤。",
      readOnly: true,
      inputSchema: { type: "object", properties: { keyword: { type: "string", description: "按服务名 / 仓库名过滤" } } },
      run: async a => {
        const r = repoServices({});
        const k = str(a && a.keyword).toLowerCase();
        const l = r.items.filter(i => !k || i.service.toLowerCase().includes(k) || i.repo.toLowerCase().includes(k));
        if (!l.length) return r.repoCount ? "没有符合的服务。" : "M-Harness 里还没有登记代码仓库。";
        return l.map(i => `${i.service}  仓库 ${i.repo}  ${i.dir}${i.targetId ? "  （已配置）" : ""}${i.detected ? "" : "  （没找到 spring.application.name，用仓库名）"}`).join("\n") + (r.skipped.length ? "\n跳过：" + r.skipped.map(s => s.repo + "（" + s.why + "）").join("；") : "");
      },
    },
    {
      name: "service_health_last",
      description: "查看一个目标最近一次体检的结果和分数趋势（不重新检查）。",
      readOnly: true,
      inputSchema: { type: "object", properties: { target: TARGET_PROP, max_findings: { type: "number", description: "最多列出多少个问题，默认 20" } } },
      run: async a => {
        const t = resolveTarget(a || {});
        const s = loadStore(t.id);
        if (!s.last) return "这个目标还没有检查结果，请先用 service_health_run。";
        const trend = (s.history || []).slice(-8).map(h => h.score).join(" → ");
        return `分数趋势（最近 ${Math.min(8, s.history.length)} 次）：${trend}\n\n` + brief(s.last, Math.min(50, Math.max(1, Number(a && a.max_findings) || 20)));
      },
    },
  ],
});
