"use strict";
/**
 * 三个数据源的采集：
 *   httpCheck   服务自己的健康检查端点和 Actuator 指标（/actuator/health、/actuator/metrics/…）
 *   swCheck     SkyWalking：响应时间 / 吞吐 / 成功率 / 百分位、端点排行、实例 JVM、错误和慢链路（含 SQL）、告警
 *   nacosCheck  Nacos：服务实例的健康 / 上下线 / 权重，以及这个服务的配置（只跑配置规则，内容不进报告）
 * 全部只读：只发 GET（Nacos 登录是 POST /auth/login）和 GraphQL 查询。不跟随重定向；凭据不进错误信息。
 */
const { scanText } = require("./code.cjs");

const VERSION = require("../manifest.json").version;

class SrcError extends Error {}

// ───────── 公共 ─────────

function isPrivateHost(hostname) {
  const h = String(hostname || "").replace(/^\[|\]$/g, "").toLowerCase();
  if (h === "localhost" || h.endsWith(".localhost") || h.endsWith(".local") || h === "::1") return true;
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(h);
  if (!m) return false;
  const [a, b, c, d] = m.slice(1).map(Number);
  if ([a, b, c, d].some(n => n > 255)) return false;
  return a === 127 || a === 10 || (a === 192 && b === 168) || (a === 172 && b >= 16 && b <= 31);
}
/** 公网必须 https；本机和局域网允许 http；不允许把账号写进地址 */
function checkUrl(raw, what) {
  let u;
  try {
    u = new URL(String(raw || "").trim());
  } catch {
    throw new SrcError(what + "的地址不合法");
  }
  if (u.username || u.password) throw new SrcError(what + "：不要把账号密码写在地址里");
  if (u.protocol !== "https:" && u.protocol !== "http:") throw new SrcError(what + "：地址只支持 http 或 https");
  if (u.protocol === "http:" && !isPrivateHost(u.hostname)) throw new SrcError(what + "：公网地址请用 https；http 只允许本机或局域网");
  u.search = "";
  u.hash = "";
  return u;
}
const cleanPath = (p, d) => {
  const s = String(p || d || "").trim() || d;
  return "/" + s.replace(/^\/+/, "").replace(/\/+$/, "");
};
const basicOf = (u, p) => "Basic " + Buffer.from(String(u) + ":" + String(p), "utf8").toString("base64");
const sleep = ms => new Promise(r => setTimeout(r, ms));

function scrubber(secrets) {
  return s => {
    let out = String(s ?? "");
    for (const t of secrets) if (t && String(t).length >= 3) out = out.split(String(t)).join("***");
    return out;
  };
}

/** 一次请求；网络错误不抛，放在 error 里，方便健康检查把「连不上」当结果 */
async function request(url, opts = {}) {
  // 网络抖动（代理 / VPN 瞬间断开）：连接被重置这类，连不上、还没拿到任何回复的，等一下再试，最多再试 2 次
  let r;
  for (let i = 0; i < 3; i++) {
    r = await request1(url, opts);
    // 网关偶发的 502 / 503 / 504（比如 SkyWalking 前面的代理忙）也再试一下
    const transient = r.error ? /^(ECONNRESET|EAI_AGAIN|UND_ERR_SOCKET|ECONNABORTED|EPIPE)$/.test(r.code || "") && !r.status : r.status === 502 || r.status === 503 || r.status === 504;
    if (!transient) return r;
    await new Promise(ok => setTimeout(ok, 400 * (i + 1)));
  }
  return r;
}
async function request1(url, { method = "GET", headers = {}, body, timeout = 10000, maxBytes = 4 * 1024 * 1024 } = {}) {
  const t0 = process.hrtime.bigint();
  let res;
  try {
    res = await fetch(url, { method, headers: { accept: "application/json, text/plain, */*", "user-agent": "m-market-service-health/" + VERSION, ...headers }, body, redirect: "manual", signal: AbortSignal.timeout(timeout) });
  } catch (e) {
    const name = e && e.name;
    const code = (e && e.cause && e.cause.code) || "";
    const why = name === "TimeoutError" || name === "AbortError" ? "超时（" + Math.round(timeout / 1000) + " 秒没有响应）" : code === "ECONNREFUSED" ? "连接被拒绝（端口没在监听或进程没起来）" : code === "ENOTFOUND" ? "域名解析失败" : code === "ECONNRESET" ? "连接被重置" : code === "EHOSTUNREACH" || code === "ENETUNREACH" ? "网络不可达" : "连不上";
    return { error: why, ms: Number((process.hrtime.bigint() - t0) / 1000000n), code };
  }
  const buf = Buffer.from(await res.arrayBuffer());
  const ms = Number((process.hrtime.bigint() - t0) / 1000000n);
  if (res.status >= 300 && res.status < 400) return { status: res.status, ms, error: "返回了重定向（已拒绝跟随）", text: "" };
  if (buf.length > maxBytes) return { status: res.status, ms, error: "返回的内容太大", text: "" };
  const text = buf.toString("utf8");
  let json;
  if (/^\s*[{[]/.test(text)) {
    try {
      json = JSON.parse(text);
    } catch {
      json = undefined;
    }
  }
  return { status: res.status, ok: res.ok, ms, text, json, ct: (res.headers.get("content-type") || "").split(";")[0].trim() };
}

// ───────── HTTP：健康端点 + Actuator 指标 ─────────

const METRICS = [
  ["heapUsed", "jvm.memory.used", "area:heap", "VALUE"],
  ["heapMax", "jvm.memory.max", "area:heap", "VALUE"],
  ["nonHeapUsed", "jvm.memory.used", "area:nonheap", "VALUE"],
  ["gcCount", "jvm.gc.pause", "", "COUNT"],
  ["gcTotal", "jvm.gc.pause", "", "TOTAL_TIME"],
  ["gcMax", "jvm.gc.pause", "", "MAX"],
  ["threads", "jvm.threads.live", "", "VALUE"],
  ["threadsPeak", "jvm.threads.peak", "", "VALUE"],
  ["cpuProcess", "process.cpu.usage", "", "VALUE"],
  ["cpuSystem", "system.cpu.usage", "", "VALUE"],
  ["cpuCount", "system.cpu.count", "", "VALUE"],
  ["load1", "system.load.average.1m", "", "VALUE"],
  ["uptime", "process.uptime", "", "VALUE"],
  ["hikariActive", "hikaricp.connections.active", "", "VALUE"],
  ["hikariMax", "hikaricp.connections.max", "", "VALUE"],
  ["hikariPending", "hikaricp.connections.pending", "", "VALUE"],
  ["hikariTimeout", "hikaricp.connections.timeout", "", "COUNT"],
  ["tomcatBusy", "tomcat.threads.busy", "", "VALUE"],
  ["tomcatMax", "tomcat.threads.config.max", "", "VALUE"],
  ["fdOpen", "process.files.open", "", "VALUE"],
  ["fdMax", "process.files.max", "", "VALUE"],
  ["diskFree", "disk.free", "", "VALUE"],
  ["diskTotal", "disk.total", "", "VALUE"],
];

function simpleDetails(d, depth = 0) {
  const out = {};
  if (!d || typeof d !== "object") return out;
  for (const [k, v] of Object.entries(d).slice(0, 12)) {
    if (/pass|secret|token|key|credential/i.test(k)) continue;
    if (v == null || typeof v === "object") continue;
    out[k] = typeof v === "string" ? v.slice(0, 160) : v;
  }
  return out;
}
function componentsOf(obj) {
  const out = [];
  const comps = obj && (obj.components || obj.details);
  const entries = comps && typeof comps === "object" ? Object.entries(comps) : Object.entries(obj || {}).filter(([k, v]) => k !== "status" && v && typeof v === "object" && "status" in v);
  for (const [name, v] of entries) {
    if (!v || typeof v !== "object") continue;
    out.push({ name, status: String(v.status || "UNKNOWN").toUpperCase(), details: simpleDetails(v.details || v) });
    if (v.components && typeof v.components === "object") for (const c of componentsOf(v)) out.push({ ...c, name: name + "/" + c.name });
  }
  return out.slice(0, 40);
}

async function httpCheck(h) {
  const u = checkUrl(h.url, "健康检查地址");
  const base = u.origin + u.pathname.replace(/\/$/, "");
  const hp = cleanPath(h.healthPath, "/actuator/health");
  const mp = cleanPath(h.metricsPath, "/actuator/metrics");
  const headers = h.user ? { authorization: basicOf(h.user, h.password || "") } : {};
  const scrub = scrubber([h.password]);
  const samples = [];
  let last = null;
  for (let i = 0; i < 3; i++) {
    last = await request(base + hp, { headers, timeout: 8000 });
    samples.push(last.error && last.status == null ? null : last.ms);
    if (i < 2) await sleep(150);
  }
  const health = { reachable: !(last.error && last.status == null), httpStatus: last.status || 0, error: last.error ? scrub(last.error) : "", samples, status: "", components: [] };
  const reachableOnce = samples.some(x => x != null);
  health.reachable = reachableOnce;
  if (last.json && typeof last.json === "object") {
    health.status = String(last.json.status || "").toUpperCase();
    health.components = componentsOf(last.json);
  }
  if (!health.status && last.status) health.status = last.status >= 200 && last.status < 300 ? "UP" : last.status === 503 ? "DOWN" : "UNKNOWN";
  if (last.status === 401 || last.status === 403) health.error = "健康端点需要鉴权（" + last.status + "）：到目标设置里填账号密码，或放开 /actuator/health";
  if (last.status === 404) health.error = "没有这个健康端点（404）：请确认地址和路径；Spring Boot 需要引入 spring-boot-starter-actuator";

  // 指标
  const metrics = {};
  const missing = [];
  let metricsNote = "";
  if (health.reachable) {
    await Promise.all(
      METRICS.map(async ([key, name, tag, stat]) => {
        const r = await request(base + mp + "/" + name + (tag ? "?tag=" + encodeURIComponent(tag) : ""), { headers, timeout: 6000 });
        if (r.status === 200 && r.json && Array.isArray(r.json.measurements)) {
          const m = r.json.measurements.find(x => x.statistic === stat) || r.json.measurements[0];
          if (m && Number.isFinite(Number(m.value))) return void (metrics[key] = Number(m.value));
        }
        missing.push(name);
      })
    );
    if (!Object.keys(metrics).length) metricsNote = last.status === 401 || last.status === 403 ? "指标端点需要鉴权" : "没有取到任何 Actuator 指标（没有暴露 metrics 端点，或路径不对）";
  }
  return { base, health, metrics, missing: [...new Set(missing)], metricsNote };
}

// ───────── SkyWalking ─────────

const q = s => JSON.stringify(String(s));
const p2 = n => String(n).padStart(2, "0");

async function swCheck(s, svcName) {
  const u = checkUrl(s.url, "SkyWalking 地址");
  const base = u.origin + u.pathname.replace(/\/$/, "").replace(/\/(dashboard|graphql)(\/.*)?$/i, "");
  const headers = { "content-type": "application/json" };
  if (s.token) headers.authorization = "Bearer " + s.token;
  else if (s.user) headers.authorization = basicOf(s.user, s.password || "");
  const scrub = scrubber([s.password, s.token]);
  const notes = [];

  async function gql(query, timeout = 25000) {
    const r = await request(base + "/graphql", { method: "POST", headers, body: JSON.stringify({ query }), timeout });
    if (r.error && r.status == null) throw new SrcError("连不上 SkyWalking：" + scrub(r.error));
    if (r.status === 401) throw new SrcError("SkyWalking 网关要求登录或账号密码不对（401）");
    if (r.status === 403) throw new SrcError("SkyWalking 拒绝访问（403）");
    if (r.status === 404) throw new SrcError("这个地址上没有 /graphql，请填 SkyWalking 网页的根地址");
    if (!r.json) throw new SrcError("SkyWalking 返回的不是 JSON（HTTP " + r.status + "）：地址可能不对，或是登录页");
    if (Array.isArray(r.json.errors) && r.json.errors.length && !r.json.data) throw new SrcError(scrub(String(r.json.errors[0].message || "查询出错")).slice(0, 200));
    return r.json.data || {};
  }
  const safe = async (label, fn, dflt) => {
    try {
      return await fn();
    } catch (e) {
      notes.push(label + "：" + scrub(e.message));
      return dflt;
    }
  };

  const ver = await gql("{ version }", 15000);
  let tz = -new Date().getTimezoneOffset();
  await safe("时区", async () => {
    const t = await gql("{ getTimeInfo { timezone } }", 10000);
    const m = /([+-])?\s*(\d{1,2}):?(\d{2})?\s*$/.exec(String((t.getTimeInfo && t.getTimeInfo.timezone) || ""));
    if (m) {
      const v = (m[1] === "-" ? -1 : 1) * (Number(m[2]) * 60 + Number(m[3] || 0));
      if (Math.abs(v) <= 14 * 60) tz = v;
    }
  });
  const fmt = ms => {
    const d = new Date(ms + tz * 60000);
    return d.getUTCFullYear() + "-" + p2(d.getUTCMonth() + 1) + "-" + p2(d.getUTCDate()) + " " + p2(d.getUTCHours()) + p2(d.getUTCMinutes());
  };
  const win = (endMs, lenMs) => {
    const end = Math.floor(endMs / 60000) * 60000;
    const start = end - lenMs;
    const n = Math.round(lenMs / 60000) + 1;
    return { gql: `{ start: ${q(fmt(start))}, end: ${q(fmt(end))}, step: MINUTE }`, n };
  };
  const now = Date.now();
  const MIN = 60000;
  const cur = win(now, 30 * MIN);
  const prev = win(now - 30 * MIN, 30 * MIN);
  const wide = win(now, 60 * MIN);
  const day = win(now, 24 * 60 * MIN);

  // 服务
  const list = await safe("服务列表", async () => {
    let r;
    try {
      r = await gql("{ listServices { id name normal layers } }");
    } catch {
      r = await gql('{ listServices(layer: "GENERAL") { id name normal layers } }');
    }
    return Array.isArray(r.listServices) ? r.listServices : [];
  }, []);
  const hit = list.find(x => x.name === svcName);
  const serviceFound = !!hit || !list.length;
  const similar = hit ? [] : list.filter(x => x.name.toLowerCase().includes(String(svcName).toLowerCase()) || String(svcName).toLowerCase().includes(x.name.toLowerCase())).slice(0, 5).map(x => x.name);
  if (!serviceFound) return { version: String(ver.version || ""), service: svcName, serviceFound: false, similar, notes };
  const serviceId = hit ? hit.id : Buffer.from(svcName, "utf8").toString("base64") + ".1";
  const entity = `{ scope: Service, serviceName: ${q(svcName)}, normal: true }`;

  const values = async (metric, ent, w) => {
    const body = extra => `{ readMetricsValues(condition: { name: ${q(metric)}, entity: ${ent} }, duration: ${w.gql}) { values { values { value ${extra} } } } }`;
    let r;
    try {
      r = await gql(body("isEmptyValue"));
    } catch (e) {
      if (!/isEmptyValue|Cannot query field|Validation/i.test(String(e.message))) throw e;
      r = await gql(body(""));
    }
    const arr = (r.readMetricsValues && r.readMetricsValues.values && r.readMetricsValues.values.values) || [];
    return arr.map(x => (x && !x.isEmptyValue && x.value != null && Number.isFinite(Number(x.value)) ? Number(x.value) : null));
  };
  const avg = a => {
    const v = a.filter(x => x != null);
    return v.length ? v.reduce((x, y) => x + y, 0) / v.length : null;
  };
  const max = a => {
    const v = a.filter(x => x != null);
    return v.length ? Math.max(...v) : null;
  };
  const wavg = (a, w) => {
    let s2 = 0;
    let n = 0;
    a.forEach((x, i) => {
      const wt = w[i] == null ? 0 : w[i];
      if (x != null && wt > 0) { s2 += x * wt; n += wt; }
    });
    return n > 0 ? s2 / n : avg(a);
  };
  async function window(w, label) {
    const [resp, cpm, sla, apdex] = await Promise.all(["service_resp_time", "service_cpm", "service_sla", "service_apdex"].map(m => safe(label + " " + m, () => values(m, entity, w), [])));
    return { resp: wavg(resp, cpm), respMax: max(resp), cpm: avg(cpm), cpmTotal: cpm.reduce((x, y) => x + (y || 0), 0), sla: sla.length ? wavg(sla, cpm) / 100 : null, apdex: apdex.length ? wavg(apdex, cpm) / 10000 : null, points: cpm.filter(x => x != null).length };
  }
  const [curM, prevM] = [await window(cur, "当前"), await window(prev, "前一段")];

  const pct = await safe("响应时间百分位", async () => {
    const r = await gql(`{ readLabeledMetricsValues(condition: { name: "service_percentile", entity: ${entity} }, labels: ["0","1","2","3","4"], duration: ${cur.gql}) { label values { values { value } } } }`);
    const rows = r.readLabeledMetricsValues || [];
    const names = ["P50", "P75", "P90", "P95", "P99"];
    const out = {};
    rows.slice(0, 5).forEach((row, i) => {
      const idx = Number(row.label);
      const v = ((row.values && row.values.values) || []).map(x => (x && x.value != null ? Number(x.value) : null));
      out[names[Number.isInteger(idx) && idx >= 0 && idx < 5 ? idx : i]] = avg(v.filter(x => x));
    });
    return out;
  }, {});

  const sort = async (metric, order, n) => {
    const r = await gql(`{ sortMetrics(condition: { name: ${q(metric)}, parentService: ${q(svcName)}, normal: true, scope: Endpoint, topN: ${n}, order: ${order} }, duration: ${cur.gql}) { name value } }`);
    return (r.sortMetrics || []).filter(x => x && x.name != null).map(x => ({ name: String(x.name), value: Number(x.value) }));
  };
  const [slow, load, lowSlaRaw] = await Promise.all([safe("最慢端点", () => sort("endpoint_resp_time", "DES", 8), []), safe("请求量最高端点", () => sort("endpoint_cpm", "DES", 20), []), safe("成功率最低端点", () => sort("endpoint_sla", "ASC", 8), [])]);
  const cpmOf = Object.fromEntries(load.map(x => [x.name, x.value]));
  const lowSla = lowSlaRaw.map(x => ({ name: x.name, value: x.value / 100, cpm: cpmOf[x.name] ?? null }));

  // 实例和 JVM
  const instRaw = await safe("实例列表", async () => {
    const r = await gql(`{ listInstances(duration: ${cur.gql}, serviceId: ${q(serviceId)}) { id name language attributes { name value } } }`);
    return r.listInstances || [];
  }, []);
  const JVM = [
    ["cpu", "instance_jvm_cpu"], ["heap", "instance_jvm_memory_heap"], ["heapMax", "instance_jvm_memory_heap_max"], ["threads", "instance_jvm_thread_live_count"],
    ["youngGcMs", "instance_jvm_young_gc_time"], ["oldGcMs", "instance_jvm_old_gc_time"], ["oldGcCount", "instance_jvm_old_gc_count"],
  ];
  const instances = [];
  for (const i of instRaw.slice(0, 4)) {
    const ent = `{ scope: ServiceInstance, serviceName: ${q(svcName)}, serviceInstanceName: ${q(i.name)}, normal: true }`;
    const jvm = {};
    await Promise.all(JVM.map(async ([k, m]) => {
      const v = await values(m, ent, cur).catch(() => []);
      if (v.some(x => x != null)) jvm[k] = { avg: avg(v), max: max(v) };
    }));
    instances.push({ name: String(i.name), language: String(i.language || ""), jvm });
  }

  // 链路：错误、慢
  // 链路查询在不同版本的 OAP 上写法有差异（时间粒度、needTotal），会回 400：依次换写法再试，都不行才报错
  const secFmt = ms => {
    const d = new Date(ms + tz * 60000);
    return d.getUTCFullYear() + "-" + p2(d.getUTCMonth() + 1) + "-" + p2(d.getUTCDate()) + " " + p2(d.getUTCHours()) + p2(d.getUTCMinutes()) + p2(d.getUTCSeconds());
  };
  const secWide = `{ start: ${q(secFmt(now - 60 * MIN))}, end: ${q(secFmt(now))}, step: SECOND }`;
  const traceQ = (state, order, size, dur, total) => `{ queryBasicTraces(condition: { serviceId: ${q(serviceId)}, queryDuration: ${dur}, traceState: ${state}, queryOrder: ${order}, paging: { pageNum: 1, pageSize: ${size}${total ? ", needTotal: true" : ""} } }) { traces { segmentId endpointNames duration start isError traceIds } } }`;
  const mapTrace = t => ({ traceId: String((t.traceIds && t.traceIds[0]) || ""), endpoint: String((t.endpointNames && t.endpointNames[0]) || ""), duration: Number(t.duration) || 0, start: Number(t.start) || 0, error: !!t.isError });
  const queryTraces = async (state, order, size) => {
    const variants = [traceQ(state, order, size, wide.gql, true), traceQ(state, order, size, secWide, true), traceQ(state, order, size, wide.gql, false), traceQ(state, order, size, secWide, false)];
    let last;
    for (const v of variants) {
      try {
        return ((await gql(v)).queryBasicTraces?.traces || []).map(mapTrace).filter(t => t.traceId);
      } catch (e) {
        last = e;
        if (!/Validation|Cannot query|undefined|syntax|invalid|HTTP 400|400/i.test(String(e.message))) throw e;
      }
    }
    throw last;
  };
  const [errTraces, slowTraces] = await Promise.all([safe("错误链路", () => queryTraces("ERROR", "BY_START_TIME", 30), []), safe("慢链路", () => queryTraces("ALL", "BY_DURATION", 10), [])]);
  const picked = [];
  for (const t of [...slowTraces.slice(0, 3), ...errTraces.slice(0, 6)]) if (!picked.some(x => x.traceId === t.traceId)) picked.push(t);
  const traceDetails = [];
  await Promise.all(picked.map(async t => {
    const d = await safe("链路 " + t.traceId.slice(0, 12), async () => {
      const body = extra => `{ queryTrace(traceId: ${q(t.traceId)}) { spans { segmentId spanId parentSpanId serviceCode startTime endTime endpointName type peer component isError ${extra} tags { key value } logs { time data { key value } } } } }`;
      let r;
      try {
        r = await gql(body("layer"), 40000);
      } catch (e) {
        if (!/layer|Cannot query|Validation|undefined|400/i.test(String(e.message))) throw e;
        r = await gql(body(""), 40000); // 老版本的 Span 没有 layer 字段
      }
      return (r.queryTrace && r.queryTrace.spans) || [];
    }, []);
    if (d.length) traceDetails.push(analyzeTrace(t, d));
  }));

  // 告警
  const alarmRaw = await safe("告警", async () => {
    // 不同版本的 OAP 字段不一样：9.7 的分页里没有 needTotal、Alarms 没有 total、AlarmMessage 没有 name（有 id）。
    // 从「新字段多」到「只留公共字段」依次试，被校验拒绝再换下一种
    const aq = v => `{ getAlarm(duration: ${day.gql}, keyword: ${q(svcName)}, paging: { pageNum: 1, pageSize: 20${v.total ? ", needTotal: true" : ""} }) { ${v.total ? "total " : ""}msgs { startTime scope ${v.name ? "name" : "id"} message } } }`;
    let r;
    let last;
    for (const v of [{ total: true, name: true }, { total: false, name: true }, { total: false, name: false }]) {
      try {
        r = await gql(aq(v));
        break;
      } catch (e) {
        if (!/Validation|Cannot query|undefined|syntax|invalid|WrongType|400/i.test(String(e.message))) throw e;
        last = e;
      }
    }
    if (!r) throw last;    const a = r.getAlarm || { msgs: [] };
    return { total: a.total != null ? a.total : (a.msgs || []).length, msgs: a.msgs || [] };
  }, { total: 0, msgs: [] });

  return {
    version: String(ver.version || ""),
    service: svcName,
    serviceFound: true,
    cur: { ...curM, pct },
    prev: prevM,
    slow,
    load: load.slice(0, 8),
    lowSla,
    instances,
    instanceCount: instRaw.length,
    errTraces: errTraces.slice(0, 30),
    slowTraces,
    traces: traceDetails,
    alarms: { total: Number(alarmRaw.total) || 0, items: (alarmRaw.msgs || []).slice(0, 10).map(m => ({ time: Number(m.startTime) || 0, name: String(m.name || ""), message: String(m.message || "").slice(0, 300) })) },
    notes,
  };
}

const normSql = s => String(s || "").replace(/\s+/g, " ").trim();
/** 一条链路里的关键信息：入口、数据库调用（按语句聚合，用来找 N+1 和慢 SQL）、下游调用、出错的 span */
function analyzeTrace(t, spans) {
  const sp = spans.map(s => ({ ...s, startTime: Number(s.startTime) || 0, endTime: Number(s.endTime) || 0, parentSpanId: Number(s.parentSpanId), spanId: Number(s.spanId) }));
  const dur = s => Math.max(0, s.endTime - s.startTime);
  const tagOf = (s, k) => ((s.tags || []).find(x => x.key === k) || {}).value;
  const entry = sp.filter(s => s.type === "Entry").sort((a, b) => a.startTime - b.startTime)[0] || sp[0];
  const start = Math.min(...sp.map(s => s.startTime));
  const end = Math.max(...sp.map(s => s.endTime));
  const isDb = s => tagOf(s, "db.statement") != null || s.layer === "Database" || (s.type === "Exit" && /mysql|jdbc|postgres|oracle|mariadb|sqlserver|ebean|hikari/i.test(String(s.component || "")));
  const dbMap = new Map();
  const peers = new Map();
  const errors = [];
  for (const s of sp) {
    if (isDb(s)) {
      const stmt = normSql(tagOf(s, "db.statement") || s.endpointName).slice(0, 700);
      const k = stmt || "(未知 SQL)";
      const o = dbMap.get(k) || { statement: k, count: 0, totalMs: 0, maxMs: 0, peer: s.peer || "", dbType: tagOf(s, "db.type") || "" };
      o.count++;
      o.totalMs += dur(s);
      o.maxMs = Math.max(o.maxMs, dur(s));
      dbMap.set(k, o);
    } else if (s.type === "Exit" && s.peer) {
      const o = peers.get(s.peer) || { peer: s.peer, count: 0, totalMs: 0, maxMs: 0, errors: 0 };
      o.count++;
      o.totalMs += dur(s);
      o.maxMs = Math.max(o.maxMs, dur(s));
      if (s.isError) o.errors++;
      peers.set(s.peer, o);
    }
    if (s.isError) {
      const data = (s.logs || []).flatMap(l => l.data || []);
      const log = data.find(d => /^message$/i.test(d.key)) || data.find(d => /message|error\.kind/i.test(d.key));
      // SkyWalking Agent 把异常堆栈放在 span 日志的 stack 字段里；没有这个字段就找任何看起来像堆栈的值
      const stackLog = data.find(d => /^stack$/i.test(d.key)) || data.find(d => /\n\s*at\s+[\w$.]+\(/.test(String(d.value || "")) || /\\n\s*(\\t)?at\s+[\w$.]+\(/.test(String(d.value || "")));
      const kind = data.find(d => /^error\.kind$/i.test(d.key));
      errors.push({ service: String(s.serviceCode || ""), endpoint: String(s.endpointName || ""), peer: String(s.peer || ""), message: String((log && log.value) || tagOf(s, "http.status_code") || (kind && kind.value) || "").slice(0, 300), kind: kind ? String(kind.value).slice(0, 200) : "", stack: stackLog ? String(stackLog.value).slice(0, 8000) : "", type: s.type });
    }
  }
  const db = [...dbMap.values()].sort((a, b) => b.totalMs - a.totalMs).slice(0, 8);
  return {
    traceId: t.traceId,
    kind: t.error ? "error" : "slow",
    endpoint: String((entry && entry.endpointName) || t.endpoint),
    durationMs: Math.max(0, end - start) || t.duration,
    spans: sp.length,
    db,
    dbTotalMs: Math.min(db.reduce((a, b) => a + b.totalMs, 0), Math.max(0, end - start) || Infinity),
    downstream: [...peers.values()].sort((a, b) => b.totalMs - a.totalMs).slice(0, 5),
    errors: errors.slice(0, 5),
  };
}

// ───────── Nacos ─────────

async function nacosCheck(n, svcName) {
  const u = checkUrl(n.url, "Nacos 地址");
  const given = u.pathname.split("/").filter(Boolean);
  const at = given.findIndex(p => p.toLowerCase() === "nacos");
  const keep = at >= 0 ? given.slice(0, at + 1) : given;
  const cands = keep.length ? [u.origin + "/" + keep.join("/")] : [u.origin + "/nacos", u.origin];
  const scrub = scrubber([n.password]);
  let base = "";
  let version = "";
  let firstErr = "";
  for (const c of cands) {
    const r = await request(c + "/v1/console/server/state", { timeout: 12000 });
    if (r.error && r.status == null) { firstErr = firstErr || "连不上 Nacos：" + scrub(r.error); continue; }
    if (r.status === 200 && r.json && (r.json.version || r.json.standalone_mode)) { base = c; version = String(r.json.version || ""); break; }
    if (r.status === 401 || r.status === 403) { base = c; break; }
    const v3 = await request(c + "/v3/console/server/state", { timeout: 8000 });
    if (v3.status === 200 && v3.json && JSON.stringify(v3.json).includes('"version"')) throw new SrcError("这是 Nacos 3.x，暂时只支持 1.x / 2.x");
    firstErr = firstErr || "这个地址不像 Nacos（找不到 /v1/console/server/state）";
  }
  if (!base) throw new SrcError(firstErr || "连不上 Nacos");

  let token = "";
  if (n.user) {
    const r = await request(base + "/v1/auth/login", { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ username: n.user, password: n.password || "" }).toString(), timeout: 15000 });
    if (r.status === 404) token = "";
    else if (r.status === 403 || r.status === 401 || (r.json == null && r.status >= 400)) throw new SrcError("Nacos 账号或密码不对");
    else if (r.json && r.json.accessToken) token = String(r.json.accessToken);
    else if (r.error) throw new SrcError("登录 Nacos 失败：" + scrub(r.error));
  }
  const get = async (ep, query = {}, timeout = 20000) => {
    const qs = new URLSearchParams({ ...query, ...(token ? { accessToken: token } : {}) });
    const r = await request(base + ep + "?" + qs.toString(), { headers: token ? { accesstoken: token } : {}, timeout });
    if (r.status === 401 || r.status === 403) throw new SrcError("Nacos 没有权限（" + r.status + "）" + (n.user ? "：这个账号不能读" : "：请填账号密码"));
    return r;
  };
  const notes = [];
  const mkSafe = sink => async (label, fn, dflt) => {
    try {
      return await fn();
    } catch (e) {
      sink.push(label + "：" + scrub(e.message));
      return dflt;
    }
  };
  const safe = mkSafe(notes);

  // 命名空间：可以填 id 或名称
  let ns = String(n.namespace || "").trim();
  if (ns && ns !== "public") {
    await safe("命名空间", async () => {
      const r = await get("/v1/console/namespaces");
      const list = (r.json && (r.json.data || r.json)) || [];
      const hit = Array.isArray(list) && (list.find(x => x.namespace === ns) || list.find(x => String(x.namespaceShowName).toLowerCase() === ns.toLowerCase()));
      if (hit) ns = hit.namespace;
    });
  }
  if (ns === "public") ns = "";
  const group = String(n.group || "DEFAULT_GROUP").trim() || "DEFAULT_GROUP";
  const name = String(n.service || svcName).trim();

  // 服务实例 + 这个服务名相关的配置：在某个命名空间里读一遍（sink = 出错说明往哪放）
  const readNs = async (nsId, sink) => {
    const sf = mkSafe(sink);
    let serviceFound = true;
    const instances = [];
    let protectThreshold = null;
    let usedGroup = group;
    const probe = { status: 0, reason: "", total: null, similar: [] };
    const listInstances = async g => get("/v1/ns/catalog/instances", { serviceName: name, groupName: g, namespaceId: nsId, clusterName: "", pageNo: 1, pageSize: 200 });
    await sf("服务实例", async () => {
      let r = await listInstances(group);
      probe.status = r.status;
      probe.reason = scrub(String((r.json && (r.json.message || r.json.error)) || (r.text || "")).replace(/\s+/g, " ").slice(0, 120));
      if (r.status >= 500 || r.status === 404 || !((r.json && (r.json.list || r.json.hosts)) || []).length) {
        // 没找到：到这个命名空间的服务列表里按名字查（所有分组），名字一样但分组不同就换分组再读
        await sf("服务列表", async () => {
          const all = await get("/v1/ns/catalog/services", { hasIpCount: "true", withInstances: "false", pageNo: 1, pageSize: 30, serviceNameParam: "", groupNameParam: "", namespaceId: nsId }, 12000);
          if (all.json && Number.isFinite(Number(all.json.count))) probe.total = Number(all.json.count);
          // 服务不多就把名字全列出来，让人一眼看出注册的是不是另一个名字
          if (probe.total != null && probe.total <= 30) probe.names = ((all.json && all.json.serviceList) || []).map(x => String(x.name) + " [" + String(x.groupName || "") + "]");
          const part = await get("/v1/ns/catalog/services", { hasIpCount: "true", withInstances: "false", pageNo: 1, pageSize: 30, serviceNameParam: name, groupNameParam: "", namespaceId: nsId }, 12000);
          for (const x of (part.json && part.json.serviceList) || []) probe.similar.push({ name: String(x.name), group: String(x.groupName || ""), ips: Number(x.ipCount) || 0 });
        });
        const same = probe.similar.find(x => x.name.toLowerCase() === name.toLowerCase() && x.group !== group);
        if (same) {
          const r2 = await listInstances(same.group);
          if (r2.status === 200 && ((r2.json && (r2.json.list || r2.json.hosts)) || []).length) { r = r2; usedGroup = same.group; }
        }
      }
      if (r.status >= 500 || r.status === 404) { serviceFound = false; return; }
      const list = (r.json && (r.json.list || r.json.hosts)) || [];
      for (const i of list.slice(0, 200)) instances.push({ ip: String(i.ip), port: Number(i.port) || 0, weight: Number(i.weight), healthy: i.healthy !== false, enabled: i.enabled !== false, ephemeral: i.ephemeral !== false, cluster: String(i.clusterName || "") });
      const d = await get("/v1/ns/catalog/service", { serviceName: name, groupName: usedGroup, namespaceId: nsId });
      if (d.json && d.json.service) protectThreshold = Number(d.json.service.protectThreshold);
    });
    // 配置：这个服务名相关的（以及用户指定的 Data ID），只跑配置规则
    const wanted = new Map();
    await sf("配置列表", async () => {
      const r = await get("/v1/cs/configs", { search: "blur", dataId: "*" + name + "*", group: "", pageNo: 1, pageSize: 20, tenant: nsId });
      for (const c of (r.json && r.json.pageItems) || []) wanted.set(c.group + "\u0001" + c.dataId, { dataId: String(c.dataId), group: String(c.group) });
      for (const id of String(n.dataIds || "").split(/[,\s]+/).filter(Boolean).slice(0, 10)) if (![...wanted.values()].some(w => w.dataId === id)) wanted.set(group + "\u0001" + id, { dataId: id, group });
    });
    const configs = [];
    const configHits = [];
    for (const w of [...wanted.values()].slice(0, 12)) {
      await sf("配置 " + w.dataId, async () => {
        const r = await get("/v1/cs/configs", { show: "all", dataId: w.dataId, group: w.group, tenant: nsId });
        if (r.status !== 200) return;
        const text = r.json && typeof r.json.content === "string" ? r.json.content : r.text;
        if (text.length > 256 * 1024) return void sink.push("配置 " + w.dataId + " 太大，已跳过");
        configs.push({ dataId: w.dataId, group: w.group, size: text.length, type: (r.json && r.json.type) || "" });
        for (const h of scanText(w.dataId, text)) configHits.push({ dataId: w.dataId, group: w.group, ...h });
      });
    }
    return { ns: nsId, serviceFound, instances, protectThreshold, configs, configHits, usedGroup, probe };
  };
  const nodes = await safe("集群节点", async () => {
    const r = await get("/v1/core/cluster/nodes", { withInstances: "false", pageNo: 1, pageSize: 50 }, 10000);
    const list = (r.json && (r.json.data || r.json)) || [];
    return Array.isArray(list) ? list.map(x => ({ address: String(x.address || x.ip + ":" + x.port), state: String(x.state || "") })) : [];
  }, []);

  let cur = await readNs(ns, notes);
  // 配置的命名空间里既没有这个服务的实例、也没有它的配置：很可能服务在别的命名空间（比如填了 public，其实在 test），到其它命名空间里找
  let elsewhere = null;
  let scanned = [];
  if (!cur.instances.length) {
    const others = await safe("命名空间列表", async () => {
      const r = await get("/v1/console/namespaces");
      const list = (r.json && (r.json.data || r.json)) || [];
      return Array.isArray(list) ? list.filter(x => String(x.namespace || "") !== ns).slice(0, 20) : [];
    }, []);
    let withCfg = null;
    let hit = null;
    scanned = [];
    for (const o of others) {
      const id = String(o.namespace || "");
      const r = await readNs(id, []);
      scanned.push({ name: String(o.namespaceShowName || id || "public"), total: r.probe.total, similar: r.probe.similar.slice(0, 5).map(x => x.name + " [" + x.group + "]") });
      if (r.instances.length) { hit = { r, o }; break; }
      if (r.configs.length && !withCfg) withCfg = { r, o };
    }
    if (hit && cur.configs.length) {
      elsewhere = { ns: hit.r.ns, name: String(hit.o.namespaceShowName || hit.r.ns || "public"), count: hit.r.instances.length, group: hit.r.usedGroup };
      notes.push("服务 " + name + " 在命名空间「" + elsewhere.name + "」里有 " + elsewhere.count + " 个实例，不在配置的命名空间里");
      hit = null;
    } else hit = hit || (cur.configs.length ? null : withCfg);
    if (hit) {
      const was = ns || "public";
      const showName = hit.o.namespaceShowName || hit.r.ns || "public";
      if (hit.r.instances.length) notes.push("命名空间「" + was + "」里没有服务 " + name + "，自动改用「" + showName + "」（" + (hit.r.ns || "public") + "）；请把目标里的命名空间改成它");
      else notes.push("命名空间「" + was + "」里没有 " + name + " 的配置；在「" + showName + "」（" + (hit.r.ns || "public") + "）里找到了它的 " + hit.r.configs.length + " 个配置，自动改用这个命名空间读配置；请把目标里的命名空间改成它");
      cur = hit.r;
      ns = hit.r.ns;
    }
  }
  const { serviceFound, instances, protectThreshold, configs, configHits, usedGroup, probe } = cur;
  return { base, version, ns, group: usedGroup || group, service: name, probe, elsewhere, scanned, configCount: configs.length, serviceFound, instances, protectThreshold, nodes, configs, configHits, notes };
}

module.exports = { httpCheck, swCheck, nacosCheck, checkUrl, SrcError, request };
