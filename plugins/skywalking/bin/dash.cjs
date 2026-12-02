"use strict";
/**
 * 「网页看板」：把 SkyWalking 网页里的仪表盘模板（getAllTemplates）原样读出来，按它的布局和表达式（MQE）取数。
 * 网页上有什么图、什么名字、什么单位，这里就是什么；OAP 里改了模板，这里刷新后跟着变。
 * 只读：只发 getAllTemplates / execExpression / listInstances / findEndpoint 这几条查询。
 */
module.exports = function makeDash(d) {
  const { gql, firstOk, pool, q, num, checkName, scrub, durationOf, services, serviceId } = d;

  // ───────── 模板 ─────────
  let tplCache = null;
  const TPL_QUERIES = [
    "{ getAllTemplates { id name type configuration activated disabled } }",
    "{ getAllTemplates { id configuration } }",
    "{ getAllTemplates(onlyActivated: false) { id configuration } }",
  ];
  const parseJson = s => {
    try {
      return JSON.parse(String(s));
    } catch {
      return null;
    }
  };

  async function templates(force) {
    if (!force && tplCache && Date.now() - tplCache.at < 300000) return tplCache.list;
    const r = await firstOk(TPL_QUERIES, 30000);
    const raw = (r.data && r.data.getAllTemplates) || [];
    const list = [];
    for (const t of Array.isArray(raw) ? raw : []) {
      if (!t || t.disabled === true) continue;
      let conf = parseJson(t.configuration);
      if (Array.isArray(conf)) conf = conf[0];
      if (!conf || typeof conf !== "object") continue;
      const children = Array.isArray(conf.children) ? conf.children : Array.isArray(conf.configuration) ? conf.configuration : [];
      list.push({
        id: String(t.id || conf.id || conf.name || ""),
        name: String(conf.name || t.name || t.id || ""),
        layer: String(conf.layer || ""),
        entity: String(conf.entity || ""),
        isRoot: conf.isRoot === true,
        children,
      });
    }
    tplCache = { at: Date.now(), list };
    return list;
  }

  /** 这个服务该用哪个模板：同层级、实体是 Service、不是层级根页面；名字叫「<层级>-Service」的优先 */
  function pickTemplate(list, layers, want) {
    const svc = list.filter(t => /^service$/i.test(t.entity) && !t.isRoot);
    if (want) {
      const w = String(want).toLowerCase();
      const hit = svc.find(t => t.name.toLowerCase() === w || t.id.toLowerCase() === w);
      if (hit) return hit;
    }
    const ls = (layers && layers.length ? layers : ["GENERAL"]).map(x => String(x).toLowerCase());
    for (const l of ls) {
      const same = svc.filter(t => t.layer.toLowerCase() === l);
      const pref = same.find(t => t.name.toLowerCase().replace(/[^a-z0-9]/g, "") === (l + "service").replace(/[^a-z0-9]/g, ""));
      if (pref || same.length) return pref || same[0];
    }
    return svc[0] || null;
  }

  /** 模板里的页面：顶层有 Tab 就是它的各个标签页；没有就当一页 */
  function pagesOf(children) {
    const out = [];
    const loose = [];
    for (const n of children || []) {
      if (n && n.type === "Tab" && Array.isArray(n.children)) {
        for (const p of n.children) if (p && Array.isArray(p.children)) out.push({ name: String(p.name || "页面 " + (out.length + 1)), nodes: p.children });
      } else if (n) loose.push(n);
    }
    if (loose.length) out.unshift({ name: out.length ? "概览" : "概览", nodes: loose });
    return out;
  }

  // ───────── 表达式 ─────────
  const arr = v => (Array.isArray(v) ? v : v == null || v === "" ? [] : [v]);
  function normWidget(n) {
    const wg = n.widget || {};
    const g = n.graph || {};
    return {
      i: String(n.i == null ? "" : n.i),
      x: num(n.x, 0, 23, 0),
      y: num(n.y, 0, 5000, 0),
      w: num(n.w, 1, 24, 8),
      h: num(n.h, 2, 200, 10),
      type: String(n.type || "Widget"),
      title: String(wg.title || n.title || ""),
      tips: String(wg.tips || ""),
      graph: g,
      expressions: arr(n.expressions).map(String).filter(Boolean).slice(0, 8),
      metricConfig: arr(n.metricConfig),
      metrics: arr(n.metrics).map(String).filter(Boolean),
      metricTypes: arr(n.metricTypes).map(String),
      text: String(g.content || wg.text || n.text || ""),
    };
  }
  /** 老模板没有表达式，只有指标名 + 取值方式：翻成等价的 MQE */
  function exprsOf(w) {
    if (w.expressions.length) return w.expressions;
    return w.metrics.slice(0, 8).map((m, i) => (/sortMetrics/i.test(w.metricTypes[i] || "") ? `top_n(${m},10,des)` : m));
  }

  const CALC = {
    percentage: v => v / 100,
    apdex: v => v / 10000,
    byteToKB: v => v / 1024,
    byteToMB: v => v / 1048576,
    byteToGB: v => v / 1073741824,
    msTos: v => v / 1000,
    secondToDay: v => v / 86400,
    minuteToHour: v => v / 60,
  };
  const cfgOf = (w, i) => {
    const c = w.metricConfig[i] || w.metricConfig[0] || {};
    const calc = CALC[String(c.calculation || "")];
    let unit = String(c.unit || "").trim();
    if (!unit && c.calculation === "percentage") unit = "%";
    if (!unit && c.calculation === "apdex") unit = "apdex";
    return { label: String(c.label || ""), unit, calc };
  };
  const finite = v => (v == null || v === "" ? null : Number.isFinite(Number(v)) ? Number(v) : null);

  const entityGql = e => {
    const f = [`serviceName: ${q(e.service)}`, "normal: true"];
    if (e.instance) f.push(`serviceInstanceName: ${q(e.instance)}`);
    if (e.endpoint) f.push(`endpointName: ${q(e.endpoint)}`);
    return "{ " + f.join(", ") + " }";
  };
  let variant = 0; // 0 = 带 owner，1 = 不带（老版本没有这个字段）
  async function exec(expr, entity, dur) {
    const body = owner => `{ execExpression(expression: ${q(expr)}, entity: ${entityGql(entity)}, duration: ${dur.gql}) { type error results { metric { labels { key value } } values { id value${owner ? " owner { scope serviceName serviceInstanceName endpointName }" : ""} } } } }`;
    let r;
    if (variant === 0) {
      try {
        r = await gql(body(true), 25000);
      } catch (e) {
        if (!/owner|Cannot query|Validation|Unknown/i.test(String(e && e.message))) throw e;
        variant = 1;
      }
    }
    if (!r) r = await gql(body(false), 25000);
    const x = r.data && r.data.execExpression;
    if (!x) throw new Error("这个 SkyWalking 不支持表达式查询（需要 9.5 以上）");
    if (x.error) throw new Error(String(x.error).slice(0, 300));
    return x;
  }

  const b64 = s => {
    try {
      const t = Buffer.from(String(s).replace(/\.\d+$/, ""), "base64").toString("utf8");
      return t && !/[\u0000-\u0008\ufffd]/.test(t) ? t : String(s);
    } catch {
      return String(s);
    }
  };
  function ownerName(v) {
    const o = v.owner || {};
    if (o.endpointName) return String(o.endpointName);
    if (o.serviceInstanceName) return String(o.serviceInstanceName);
    if (o.serviceName) return String(o.serviceName);
    const id = String(v.id || "");
    return id.includes("_") ? id.split("_").map(b64).slice(-1)[0] : b64(id);
  }
  const labelOf = (m, k, n, cfg) => {
    const parts = cfg.label ? cfg.label.split(",").map(s => s.trim()).filter(Boolean) : [];
    if (n > 1 && parts.length >= n) return parts[k];
    if (n === 1 && cfg.label) return cfg.label;
    const ls = (m && m.labels) || [];
    return ls.length ? ls.map(l => l.value).join(" ") : "";
  };

  /** 一个表达式的结果 → 统一的数据形状 */
  function shape(x, dur, w, idx, expr) {
    const cfg = cfgOf(w, idx);
    const f = v => (v == null ? null : cfg.calc ? cfg.calc(v) : v);
    const results = Array.isArray(x.results) ? x.results : [];
    if (x.type === "SORTED_LIST" || x.type === "RECORD_LIST") {
      const vs = (results[0] && results[0].values) || [];
      return { kind: "list", unit: cfg.unit, items: vs.slice(0, 50).map(v => ({ name: ownerName(v), value: f(finite(v.value)) })).filter(i => i.value != null) };
    }
    if (x.type === "TIME_SERIES_VALUES") {
      const series = results.slice(0, 12).map((r, k) => {
        const vs = (r && r.values) || [];
        const points = [];
        for (let i = 0; i < dur.times.length; i++) points.push([dur.times[i], f(finite(vs[i] && vs[i].value))]);
        return { name: labelOf(r && r.metric, k, results.length, cfg) || cfg.label || expr, points };
      });
      return { kind: "series", unit: cfg.unit, series };
    }
    // SINGLE_VALUE（含带标签的多行）
    const rows = results.slice(0, 20).map((r, k) => {
      const v = r && r.values && r.values[0];
      return { name: labelOf(r && r.metric, k, results.length, cfg) || cfg.label || "", value: f(finite(v && v.value)) };
    });
    return { kind: "single", unit: cfg.unit, rows, name: cfg.label };
  }

  // ───────── 一个组件 ─────────
  const LINKS = { Topology: ["topo", "拓扑图：请看「拓扑」"], Trace: ["traces", "链路追踪：请看「链路」"], Alarm: ["alarm", "告警：请看顶部「告警」"], Log: ["", "日志：请在 SkyWalking 网页里看"], Event: ["", "事件：请在 SkyWalking 网页里看"], Profile: ["", "性能剖析：请在 SkyWalking 网页里看"], Ebpf: ["", "eBPF：请在 SkyWalking 网页里看"] };
  const LISTS = { InstanceList: "instance", EndpointList: "endpoint" };

  async function listEntities(kind, name, dur, id) {
    if (kind === "instance") {
      const r = await gql(`{ listInstances(duration: ${dur.gql}, serviceId: ${q(id)}) { id name } }`, 20000);
      return ((r.data && r.data.listInstances) || []).slice(0, 12).map(i => ({ name: String(i.name || "") })).filter(i => i.name);
    }
    const r = await gql(`{ findEndpoint(keyword: "", serviceId: ${q(id)}, limit: 12) { id name } }`, 20000);
    return ((r.data && r.data.findEndpoint) || []).slice(0, 12).map(i => ({ name: String(i.name || "") })).filter(i => i.name);
  }

  async function runWidget(raw, ctx) {
    const w = normWidget(raw);
    const base = { i: w.i, x: w.x, y: w.y, w: w.w, h: w.h, title: w.title, tips: w.tips, gtype: String((w.graph && w.graph.type) || w.type) };
    try {
      if (LINKS[w.type]) return { ...base, kind: "link", to: LINKS[w.type][0], note: LINKS[w.type][1] };
      if (w.type === "Text") return { ...base, kind: "text", text: w.text, url: String((w.graph && w.graph.url) || "") };
      if (w.type === "Tab") return { ...base, kind: "link", to: "", note: "嵌套标签页：请在 SkyWalking 网页里看" };
      const exprs = exprsOf(w);
      const gt = base.gtype;
      if (LISTS[gt]) {
        const kind = LISTS[gt];
        const ents = await listEntities(kind, ctx.service, ctx.dur, ctx.id);
        const cols = exprs.slice(0, 6).map((e, i) => ({ label: cfgOf(w, i).label || e, unit: cfgOf(w, i).unit }));
        const jobs = [];
        ents.forEach((en, ri) => exprs.slice(0, 6).forEach((e, ci) => jobs.push({ ri, ci, e, en })));
        const cells = ents.map(() => cols.map(() => null));
        const errs = [];
        await pool(jobs, 6, async j => {
          try {
            const x = await exec(j.e, { service: ctx.service, [kind]: j.en.name }, ctx.dur);
            const s = shape(x, ctx.dur, w, j.ci, j.e);
            let v = null;
            if (s.kind === "single") v = s.rows[0] ? s.rows[0].value : null;
            else if (s.kind === "series" && s.series[0]) {
              const vs = s.series[0].points.map(p => p[1]).filter(z => z != null);
              v = vs.length ? vs.reduce((a, b) => a + b, 0) / vs.length : null;
            }
            cells[j.ri][j.ci] = v;
          } catch (e) {
            if (errs.length < 2) errs.push(scrub(e.message));
          }
        });
        return { ...base, kind: "table", entity: kind, columns: cols, rows: ents.map((en, i) => ({ name: en.name, values: cells[i] })), error: errs.length ? errs.join("；") : "" };
      }
      if (!exprs.length) return { ...base, kind: "link", to: "", note: "这个组件没有配置指标" };
      const outs = await Promise.all(exprs.map(async (e, i) => {
        try {
          return shape(await exec(e, { service: ctx.service }, ctx.dur), ctx.dur, w, i, e);
        } catch (err) {
          return { kind: "error", error: scrub(err.message) };
        }
      }));
      const bad = outs.filter(o => o.kind === "error");
      if (bad.length === outs.length) return { ...base, kind: "error", error: bad[0].error };
      const ok = outs.filter(o => o.kind !== "error");
      const err = bad.length ? bad[0].error : "";
      const first = ok[0];
      if (ok.some(o => o.kind === "list")) {
        const l = ok.find(o => o.kind === "list");
        return { ...base, kind: "toplist", unit: l.unit, items: l.items, error: err };
      }
      if (/^(Card)$/.test(gt) || (ok.every(o => o.kind === "single") && gt !== "Table")) {
        const items = [];
        ok.forEach(o => {
          if (o.kind === "single") o.rows.forEach(r => items.push({ name: r.name, value: r.value, unit: o.unit }));
          else o.series.forEach(s => {
            const vs = s.points.map(p => p[1]).filter(z => z != null);
            items.push({ name: s.name, value: vs.length ? vs.reduce((a, b) => a + b, 0) / vs.length : null, unit: o.unit });
          });
        });
        return { ...base, kind: "card", items: items.slice(0, 12), error: err };
      }
      if (gt === "Table" || ok.every(o => o.kind === "single")) {
        const rows = [];
        ok.forEach(o => {
          if (o.kind === "single") o.rows.forEach(r => rows.push({ name: r.name, value: r.value, unit: o.unit }));
          else o.series.forEach(s => { const last = [...s.points].reverse().find(p => p[1] != null); rows.push({ name: s.name, value: last ? last[1] : null, unit: o.unit }); });
        });
        return { ...base, kind: "kv", rows: rows.slice(0, 40), error: err };
      }
      const series = [];
      ok.forEach(o => {
        if (o.kind === "series") o.series.forEach(s => series.push({ ...s, unit: o.unit }));
      });
      return { ...base, kind: "series", unit: (first && first.unit) || "", bar: gt === "Bar", series: series.slice(0, 12), error: err };
    } catch (e) {
      return { ...base, kind: "error", error: scrub(e.message) };
    }
  }

  // ───────── 对外 ─────────
  async function dashboard({ service, range, template, tab, refresh } = {}) {
    const name = checkName(service);
    const list = await templates(!!refresh);
    let layers = [];
    try {
      const s = (await services()).items.find(x => x.name === name);
      if (s) layers = s.layers;
    } catch {
      /* 取不到层级就按 GENERAL */
    }
    const tpl = pickTemplate(list, layers, template);
    if (!tpl) throw new Error("没有找到适用于这个服务的仪表盘模板（OAP 里没有 Service 类型的看板）");
    const pages = pagesOf(tpl.children);
    const idx = Math.min(Math.max(0, num(tab, 0, 99, 0)), Math.max(0, pages.length - 1));
    const page = pages[idx] || { name: "", nodes: [] };
    const dur = await durationOf(range);
    const id = await serviceId(name);
    const ctx = { service: name, dur, id };
    const nodes = page.nodes.filter(n => n && typeof n === "object").slice(0, 60);
    const widgets = await pool(nodes, 5, n => runWidget(n, ctx));
    const layerNow = tpl.layer.toLowerCase();
    return {
      service: name,
      range: dur.range,
      step: dur.step,
      template: { id: tpl.id, name: tpl.name, layer: tpl.layer },
      templates: list.filter(t => /^service$/i.test(t.entity) && !t.isRoot).map(t => ({ id: t.id, name: t.name, layer: t.layer, current: t.id === tpl.id })).sort((a, b) => (b.layer.toLowerCase() === layerNow) - (a.layer.toLowerCase() === layerNow) || a.name.localeCompare(b.name)),
      tabs: pages.map((p, i) => ({ name: p.name, index: i, count: p.nodes.length })),
      tab: idx,
      widgets: widgets.sort((a, b) => a.y - b.y || a.x - b.x),
    };
  }

  return { dashboard, templates, pickTemplate, pagesOf };
};
