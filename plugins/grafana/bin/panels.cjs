"use strict";
/**
 * 仪表盘面板的纯函数：布局、变量替换、数据源挑选、查询结果（data frame）整理。
 * 不碰网络，所以能单独测。backend.cjs 负责把它们和 Grafana 的接口接起来。
 */
const MAX_SERIES = 30;
const MAX_POINTS = 500;
const MAX_ROWS = 200;

// ───────── 时间 ─────────

const UNIT_MS = { s: 1000, m: 60000, h: 3600000, d: 86400000, w: 7 * 86400000, M: 30 * 86400000, y: 365 * 86400000 };

/** 「now-3h」「now-1d/d」「now」这类相对时间，距离现在多少毫秒；认不出来返回 null */
function relMs(s) {
  const m = /^now(?:-(\d+)([smhdwMy]))?(?:\/[a-zA-Z]+)?$/.exec(String(s ?? "").trim());
  if (!m) return null;
  return m[1] ? Number(m[1]) * UNIT_MS[m[2]] : 0;
}

/** 时间范围有多长（毫秒）。from / to 可以是相对时间，也可以是毫秒时间戳；认不出来按 3 小时 */
function rangeMs(from, to) {
  const f = relMs(from);
  const t = relMs(to);
  if (f != null && t != null && f > t) return f - t;
  const nf = Number(from);
  const nt = Number(to);
  if (Number.isFinite(nf) && Number.isFinite(nt) && nt > nf) return nt - nf;
  return 3 * 3600000;
}

const NICE = [1000, 5000, 10000, 15000, 30000, 60000, 120000, 300000, 600000, 900000, 1800000, 3600000, 7200000, 21600000, 43200000, 86400000];
/** 一个点对应多长时间（毫秒），取常见的整数档 */
function intervalFor(range, maxDataPoints) {
  const raw = range / Math.max(1, maxDataPoints || 500);
  return NICE.find(x => x >= raw) || NICE[NICE.length - 1];
}

// ───────── 变量 ─────────

/** 把仪表盘里的变量整理成 name → {values, text, multi, raw}；overrides 是界面里改过的值 */
function buildVars(dash, overrides = {}) {
  const map = new Map();
  for (const v of (dash && dash.templating && dash.templating.list) || []) {
    if (!v || !v.name || v.type === "adhoc") continue;
    let val = Object.prototype.hasOwnProperty.call(overrides, v.name) ? overrides[v.name] : v.current && v.current.value;
    let text = v.current && v.current.text;
    const arr = Array.isArray(val) ? val.map(String) : val == null || val === "" ? [] : [String(val)];
    const opts = Array.isArray(v.options) ? v.options : [];
    const isAll = arr.includes("$__all");
    let values = arr;
    let raw = false;
    if (isAll) {
      if (v.allValue) {
        values = [String(v.allValue)];
        raw = true;
      } else values = opts.map(o => String(o.value)).filter(x => x !== "$__all");
    }
    if (v.type === "constant" && values.length === 0 && v.query != null) values = [String(v.query)];
    if (v.type === "textbox" && values.length === 0 && v.query != null) values = [String(v.query)];
    map.set(String(v.name), {
      values,
      text: Array.isArray(text) ? text.join(" + ") : String(text ?? values.join(" + ")),
      multi: !!v.multi || Array.isArray(val),
      includeAll: !!v.includeAll,
      raw,
    });
  }
  return map;
}

const SQL_TYPES = /^(mysql|postgres|mssql|grafana-postgresql-datasource|grafana-mysql-datasource|grafana-mssql-datasource|oracle|clickhouse|grafana-clickhouse-datasource|doris|starrocks|tidb)/i;
const sq = s => "'" + String(s).replace(/'/g, "''") + "'";
const reEsc = s => String(s).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** 一个变量代入查询时写成什么样：按 ${name:格式} 指定的，或按数据源类型的默认写法 */
function formatVar(v, fmt, dsType) {
  const vals = v.values;
  const f = String(fmt || "").toLowerCase();
  if (f === "text") return v.text;
  if (f === "raw") return vals.join(",");
  if (f === "csv") return vals.join(",");
  if (f === "pipe") return vals.join("|");
  if (f === "json") return JSON.stringify(vals);
  if (f === "singlequote") return vals.map(sq).join(",");
  if (f === "doublequote") return vals.map(x => '"' + String(x).replace(/"/g, '\\"') + '"').join(",");
  if (f === "lucene") return "(" + vals.map(x => '"' + x + '"').join(" OR ") + ")";
  if (f === "glob") return vals.length > 1 ? "{" + vals.join(",") + "}" : vals[0] ?? "";
  if (f === "regex") return vals.length > 1 ? "(" + vals.map(reEsc).join("|") + ")" : reEsc(vals[0] ?? "");
  if (f === "distributed") return vals.join(",");
  // 默认
  if (v.raw) return vals.join(",");
  if (!(v.multi || v.includeAll) && vals.length <= 1) return vals[0] ?? "";
  const t = String(dsType || "");
  if (/prometheus|loki|tempo|mimir|thanos|victoria/i.test(t)) return "(" + vals.map(reEsc).join("|") + ")";
  if (SQL_TYPES.test(t)) return vals.map(sq).join(",");
  if (/elastic|opensearch/i.test(t)) return "(" + vals.map(x => '"' + x + '"').join(" OR ") + ")";
  return vals.length > 1 ? "{" + vals.join(",") + "}" : vals[0] ?? "";
}

const VAR_RE = /\$\{(\w+)(?::(\w+))?\}|\[\[(\w+)(?::(\w+))?\]\]|\$(\w+)/g;
function substitute(str, vars, dsType) {
  if (typeof str !== "string" || !str.includes("$") && !str.includes("[[")) return str;
  return str.replace(VAR_RE, (m, a, af, b, bf, c) => {
    const v = vars.get(a || b || c);
    return v ? formatVar(v, af || bf, dsType) : m;
  });
}

/** 对象里所有字符串都替换变量（不改 refId 之类的标识） */
function deepSubstitute(val, vars, dsType, key = "") {
  if (typeof val === "string") return key === "refId" ? val : substitute(val, vars, dsType);
  if (Array.isArray(val)) return val.map(x => deepSubstitute(x, vars, dsType));
  if (val && typeof val === "object") {
    const out = {};
    for (const [k, v] of Object.entries(val)) out[k] = deepSubstitute(v, vars, dsType, k);
    return out;
  }
  return val;
}

// ───────── 面板 ─────────

function findPanel(panels, id) {
  for (const p of panels || []) {
    if (p && String(p.id) === String(id)) return p;
    if (p && Array.isArray(p.panels)) {
      const r = findPanel(p.panels, id);
      if (r) return r;
    }
  }
  return null;
}

const num = v => (typeof v === "number" && Number.isFinite(v) ? v : undefined);

function brief(p, vars) {
  const fc = (p.fieldConfig && p.fieldConfig.defaults) || {};
  const custom = fc.custom || {};
  const opt = p.options || {};
  const steps = fc.thresholds && Array.isArray(fc.thresholds.steps) ? fc.thresholds.steps : [];
  const calcs = opt.reduceOptions && Array.isArray(opt.reduceOptions.calcs) ? opt.reduceOptions.calcs : [];
  const gp = p.gridPos || {};
  const hasQuery = Array.isArray(p.targets) && p.targets.length > 0 && p.type !== "text" && p.type !== "row";
  return {
    id: p.id,
    title: substitute(String(p.title || ""), vars, ""),
    type: String(p.type || ""),
    description: String(p.description || "").slice(0, 400),
    gridPos: { x: num(gp.x) ?? 0, y: num(gp.y) ?? 0, w: Math.max(1, Math.min(24, num(gp.w) ?? 12)), h: Math.max(1, Math.min(60, num(gp.h) ?? 8)) },
    hasQuery: hasQuery || !!(p.libraryPanel && p.libraryPanel.uid),
    unit: typeof fc.unit === "string" ? fc.unit : "",
    decimals: num(fc.decimals),
    min: num(fc.min),
    max: num(fc.max),
    thresholds: steps.slice(0, 12).map(s => ({ value: num(s.value) ?? null, color: String(s.color || "") })),
    mappings: Array.isArray(fc.mappings) ? JSON.parse(JSON.stringify(fc.mappings.slice(0, 30))) : [],
    calc: String(calcs[0] || "lastNotNull"),
    colorMode: String(opt.colorMode || "value"),
    graphMode: String(opt.graphMode || "area"),
    drawStyle: String(custom.drawStyle || (p.type === "graph" ? (p.bars ? "bars" : "line") : "line")),
    fillOpacity: num(custom.fillOpacity) ?? (p.type === "graph" ? num(p.fill) * 10 || 0 : 0),
    stack: !!(custom.stacking && custom.stacking.mode && custom.stacking.mode !== "none") || !!p.stack,
    legend: opt.legend && opt.legend.showLegend === false ? false : true,
    mode: String(opt.mode || (p.mode) || "markdown"),
    content: p.type === "text" ? String(opt.content != null ? opt.content : p.content || "").slice(0, 6000) : "",
    pieType: String(opt.pieType || "pie"),
  };
}

/** 面板分成「行」：行里有标题、是否折叠、面板（带 gridPos） */
function layoutOf(dash, vars) {
  const rows = [];
  let cur = { id: null, title: "", collapsed: false, panels: [] };
  rows.push(cur);
  for (const p of (dash && dash.panels) || []) {
    if (!p || typeof p !== "object") continue;
    if (p.type === "row") {
      cur = { id: p.id, title: substitute(String(p.title || ""), vars, ""), collapsed: !!p.collapsed, panels: [] };
      rows.push(cur);
      for (const c of p.panels || []) if (c && typeof c === "object") cur.panels.push(brief(c, vars));
      continue;
    }
    cur.panels.push(brief(p, vars));
  }
  if (rows.length > 1 && !rows[0].panels.length) rows.shift();
  return rows;
}

function varsOf(dash, vars) {
  const out = [];
  for (const v of (dash && dash.templating && dash.templating.list) || []) {
    if (!v || !v.name || v.hide === 2) continue;
    const cur = vars.get(String(v.name));
    const opts = (Array.isArray(v.options) ? v.options : []).filter(o => o && o.value !== "$__all").slice(0, 200).map(o => ({ text: String(o.text ?? o.value), value: String(o.value) }));
    out.push({
      name: String(v.name),
      label: String(v.label || v.name),
      type: String(v.type || ""),
      multi: !!v.multi,
      includeAll: !!v.includeAll,
      hideLabel: v.hide === 1,
      text: cur ? cur.text : "",
      value: cur ? (cur.multi ? cur.values : cur.values[0] ?? "") : "",
      all: !!(v.current && ((Array.isArray(v.current.value) ? v.current.value : [v.current.value]).includes("$__all"))),
      options: opts,
    });
  }
  return out;
}

// ───────── 数据源 ─────────

const SPECIAL = { "-- Mixed --": "mixed", "-- Dashboard --": "dashboard", "-- Grafana --": "grafana" };

/** 把面板 / 查询上写的 datasource（对象、名字、变量）对应到数据源列表里的一项 */
function pickDatasource(ref, list, vars) {
  const defaults = list.find(d => d.isDefault) || null;
  if (ref == null || ref === "") return defaults ? { uid: defaults.uid, type: defaults.type, name: defaults.name } : null;
  let uid = typeof ref === "string" ? ref : ref.uid;
  const type = typeof ref === "object" ? ref.type : "";
  if (uid != null) uid = substitute(String(uid), vars, "");
  if (uid && SPECIAL[uid]) return { special: SPECIAL[uid], uid, type: SPECIAL[uid] };
  if (type === "datasource" && uid && SPECIAL[uid]) return { special: SPECIAL[uid], uid };
  const hit = list.find(d => d.uid === uid) || list.find(d => d.name === uid);
  if (hit) return { uid: hit.uid, type: hit.type, name: hit.name };
  if (uid) return { uid: String(uid), type: String(type || "") };
  if (type) {
    const t = list.find(d => d.type === type);
    if (t) return { uid: t.uid, type: t.type, name: t.name };
  }
  return defaults ? { uid: defaults.uid, type: defaults.type, name: defaults.name } : null;
}

/** /api/frontend/settings 里的 datasources（谁登录都能读）；退而求其次用 /api/datasources 的结果 */
function datasourcesFromSettings(settings) {
  const out = [];
  const m = settings && settings.datasources;
  if (m && typeof m === "object") {
    for (const [name, d] of Object.entries(m)) {
      if (!d) continue;
      out.push({ uid: String(d.uid || ""), name: String(d.name || name), type: String((d.meta && d.meta.id) || d.type || ""), isDefault: !!d.isDefault || name === settings.defaultDatasource });
    }
  }
  return out.filter(d => d.uid);
}
function datasourcesFromList(list) {
  return (Array.isArray(list) ? list : []).filter(d => d && d.uid).map(d => ({ uid: String(d.uid), name: String(d.name || d.uid), type: String(d.type || ""), isDefault: !!d.isDefault }));
}

// ───────── 查询结果 ─────────

function stats(points) {
  let min = Infinity;
  let max = -Infinity;
  let sum = 0;
  let n = 0;
  let first = null;
  let last = null;
  for (const [, v] of points) {
    if (v == null) continue;
    if (first == null) first = v;
    last = v;
    if (v < min) min = v;
    if (v > max) max = v;
    sum += v;
    n++;
  }
  return n ? { first, last, min, max, mean: sum / n, sum, count: n } : { first: null, last: null, min: null, max: null, mean: null, sum: null, count: 0 };
}

function downsample(points) {
  if (points.length <= MAX_POINTS) return points;
  const step = points.length / MAX_POINTS;
  const out = [];
  for (let i = 0; i < MAX_POINTS; i++) out.push(points[Math.floor(i * step)]);
  out.push(points[points.length - 1]);
  return out;
}

const labelText = labels => {
  const e = Object.entries(labels || {});
  return e.length ? "{" + e.map(([k, v]) => `${k}="${v}"`).join(", ") + "}" : "";
};

function legend(fmt, labels, fallback) {
  if (typeof fmt !== "string" || !fmt || fmt === "__auto") return fallback;
  const out = fmt.replace(/\{\{\s*([\w.:-]+)\s*\}\}/g, (m, k) => (labels && labels[k] != null ? String(labels[k]) : ""));
  return out.trim() || fallback;
}

/** ds/query 的返回 → 时间序列和表格。refTargets：refId → 查询（取 legendFormat） */
function parseResults(results, refTargets = {}) {
  const series = [];
  const tables = [];
  const errors = [];
  let truncated = false;
  for (const [ref, r] of Object.entries(results || {})) {
    if (!r) continue;
    if (r.error) errors.push((Object.keys(results).length > 1 ? ref + "：" : "") + String(r.error));
    const legendFmt = refTargets[ref] && refTargets[ref].legendFormat;
    for (const fr of r.frames || []) {
      const fields = (fr.schema && fr.schema.fields) || [];
      const cols = (fr.data && fr.data.values) || [];
      if (!fields.length) continue;
      const ti = fields.findIndex(f => f.type === "time");
      const nums = fields.map((f, i) => (f.type === "number" ? i : -1)).filter(i => i >= 0);
      if (ti >= 0 && nums.length) {
        for (const j of nums) {
          if (series.length >= MAX_SERIES) {
            truncated = true;
            break;
          }
          const f = fields[j];
          const times = cols[ti] || [];
          const vals = cols[j] || [];
          const pts = [];
          for (let i = 0; i < times.length; i++) {
            const v = vals[i];
            pts.push([times[i], typeof v === "number" && Number.isFinite(v) ? v : null]);
          }
          const labels = f.labels || {};
          const base = (f.config && f.config.displayNameFromDS) || (Object.keys(labels).length ? (f.name && f.name !== "Value" && f.name !== "value" ? f.name : "") + labelText(labels) : f.name && f.name !== "Value" ? f.name : fr.name || f.name || ref);
          const st = stats(pts);
          series.push({ ref, name: legend(legendFmt, labels, base) || ref, labels, unit: (f.config && f.config.unit) || "", points: downsample(pts), stats: st });
        }
      } else {
        const rowsN = Math.min((cols[0] || []).length, MAX_ROWS);
        const rows = [];
        for (let i = 0; i < rowsN; i++) rows.push(cols.map(c => (c ? c[i] : null)));
        if ((cols[0] || []).length > MAX_ROWS) truncated = true;
        tables.push({ ref, name: fr.name || ref, cols: fields.map(f => ({ name: String((f.config && f.config.displayNameFromDS) || f.name || ""), type: String(f.type || ""), unit: (f.config && f.config.unit) || "" })), rows, total: (cols[0] || []).length });
      }
    }
  }
  return { series, tables, errors, truncated };
}

module.exports = { relMs, rangeMs, intervalFor, buildVars, formatVar, substitute, deepSubstitute, findPanel, brief, layoutOf, varsOf, pickDatasource, datasourcesFromSettings, datasourcesFromList, parseResults, stats, MAX_SERIES };
