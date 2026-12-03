"use strict";
/**
 * 把一次检查结果排成一份「检查报告」：单个 HTML 文件（自带样式，不依赖任何外部资源，能直接打开、打印、另存为 PDF）。
 * 所有文字都做了转义；密钥在采集阶段就已经打码。
 */
const { SRC_LABEL, NOTES } = require("./analyze.cjs");

const esc = s => String(s == null ? "" : s).replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const fmt = s => esc(s).replace(/`([^`]+)`/g, "<code>$1</code>").replace(/\n/g, "<br>");
const SEV = { critical: "严重", warn: "警告", info: "建议" };
const WK = { endpoint: "接口", code: "代码", config: "配置", sql: "SQL", instance: "实例", trace: "链路", metric: "指标" };
const CK = { ok: "通过", warn: "注意", bad: "异常", skip: "未检查", info: "信息" };
const GRADE_COLOR = { 健康: "#16a34a", 良好: "#0d9488", 需关注: "#d97706", 不健康: "#dc2626", 无数据: "#6b7280" };
const DIM_COLOR = s => (s == null ? "#9ca3af" : s >= 90 ? "#16a34a" : s >= 70 ? "#d97706" : "#dc2626");
const when = t => {
  const d = new Date(t);
  const p = n => String(n).padStart(2, "0");
  return d.getFullYear() + "-" + p(d.getMonth() + 1) + "-" + p(d.getDate()) + " " + p(d.getHours()) + ":" + p(d.getMinutes()) + ":" + p(d.getSeconds());
};
const ms = v => (v == null ? "—" : v >= 1000 ? (v / 1000).toFixed(1) + " s" : Math.round(v) + " ms");

const CSS = `
*{box-sizing:border-box}
body{margin:0;background:#f3f4f6;color:#1f2430;font:14px/1.65 system-ui,"Segoe UI","PingFang SC","Microsoft YaHei",sans-serif}
.page{max-width:980px;margin:0 auto;padding:24px 20px 48px}
.cover{background:#fff;border:1px solid #e5e7eb;border-radius:14px;padding:26px 28px;display:flex;gap:28px;align-items:center;flex-wrap:wrap}
.cover h1{margin:0 0 4px;font-size:22px}
.cover .meta{color:#6b7280;font-size:13px}
.cover .vd{margin-top:10px;font-size:15px}
.ring{position:relative;width:140px;height:140px;flex:none}
.ring svg{width:140px;height:140px}
.ring .n{position:absolute;inset:0;display:flex;flex-direction:column;align-items:center;justify-content:center}
.ring .n b{font-size:38px;line-height:1}
.ring .n span{font-size:13px;font-weight:600;margin-top:3px}
h2{font-size:17px;margin:30px 0 10px;padding-bottom:6px;border-bottom:2px solid #e5e7eb}
h2 .sn{color:#6b7280;font-weight:400;font-size:13px;margin-left:8px}
.card{background:#fff;border:1px solid #e5e7eb;border-radius:12px;padding:14px 18px}
.pills{display:flex;gap:8px;flex-wrap:wrap;margin:10px 0 0}
.pill{border-radius:999px;padding:1px 12px;font-size:12px;background:#eef0f3}
.pill.c{background:#fee2e2;color:#b91c1c}.pill.w{background:#fef3c7;color:#b45309}.pill.i{background:#dbeafe;color:#1d4ed8}.pill.o{background:#ccfbf1;color:#0f766e}.pill.p{background:#dcfce7;color:#15803d}
table{border-collapse:collapse;width:100%;font-size:13px}
th,td{text-align:left;padding:7px 10px;border-bottom:1px solid #eceef1;vertical-align:top}
th{background:#f8f9fb;font-weight:600;color:#4b5563}
.bar{height:8px;background:#eceef1;border-radius:99px;overflow:hidden;min-width:90px}.bar i{display:block;height:100%}
.kpis{display:grid;grid-template-columns:repeat(auto-fill,minmax(130px,1fr));gap:8px}
.kpi{border:1px solid #e5e7eb;border-radius:8px;padding:6px 10px;background:#fff}.kpi span{display:block;font-size:11px;color:#6b7280}.kpi b{font-size:17px}
ol.pri{margin:0;padding-left:22px}ol.pri li{margin:4px 0}
.tag{display:inline-block;border-radius:4px;padding:0 7px;font-size:11px;line-height:19px;background:#eef0f3;color:#4b5563;white-space:nowrap}
.tag.critical{background:#fee2e2;color:#b91c1c;font-weight:600}.tag.warn{background:#fef3c7;color:#b45309;font-weight:600}.tag.info{background:#dbeafe;color:#1d4ed8;font-weight:600}.tag.opt{background:#ccfbf1;color:#0f766e}.tag.cf-fact{background:#dcfce7;color:#15803d}.tag.cf-infer{background:#fef3c7;color:#b45309}.tag.cf-sample{background:#e0e7ff;color:#4338ca}.cfn{font-size:12px;color:#6b7280;margin:2px 0 6px}
.fd{background:#fff;border:1px solid #e5e7eb;border-left:5px solid #9ca3af;border-radius:10px;padding:12px 18px 14px;margin:12px 0;break-inside:avoid-page}
.fd.critical{border-left-color:#dc2626}.fd.warn{border-left-color:#d97706}.fd.info{border-left-color:#2563eb}
.fd h3{margin:0 0 4px;font-size:15px;display:flex;gap:8px;align-items:center;flex-wrap:wrap}
.fd h4{margin:12px 0 4px;font-size:12px;color:#6b7280;letter-spacing:.03em}
.fd ul,.fd ol{margin:0;padding-left:20px}.fd li{margin:2px 0;overflow-wrap:anywhere}
.fd .loc{list-style:none;padding:0}.fd .loc li{display:flex;gap:8px;flex-wrap:wrap;align-items:baseline}
.k{font-size:11px;border-radius:4px;padding:0 6px;background:#eef0f3;color:#4b5563}.k.code{background:#dbeafe;color:#1d4ed8}.k.config{background:#fef3c7;color:#b45309}.k.sql{background:#ede9fe;color:#6d28d9}
code,pre{font-family:ui-monospace,Consolas,monospace;font-size:12px}
code{background:#eef0f3;border-radius:4px;padding:0 4px}
pre{margin:0;padding:8px 10px;border-radius:6px;overflow:auto;border:1px solid #e5e7eb;white-space:pre-wrap;word-break:break-all}
.cmp{display:grid;grid-template-columns:1fr 1fr;gap:10px}.cmp>div{min-width:0}.cmp b{display:block;font-size:11px;margin-bottom:3px}
.bf b{color:#b91c1c}.bf pre{background:#fef2f2}.af b{color:#15803d}.af pre{background:#f0fdf4}
.snip{margin:3px 0 0;background:#f8f9fb}.snip div{white-space:pre}.snip .h{background:#fee2e2}.snip i{font-style:normal;color:#9ca3af;display:inline-block;min-width:34px}
.bn{margin-top:12px;background:#f0fdf4;border:1px solid #bbf7d0;border-radius:8px;padding:8px 12px}.bn b{color:#15803d}.bn small{display:block;color:#6b7280;margin-top:2px}
.st{display:inline-block;min-width:44px;text-align:center;border-radius:4px;font-size:11px;background:#eef0f3;color:#4b5563}.st.ok{background:#dcfce7;color:#15803d}.st.warn{background:#fef3c7;color:#b45309}.st.bad{background:#fee2e2;color:#b91c1c}.st.info{background:#dbeafe;color:#1d4ed8}
.note li{margin:3px 0;color:#4b5563}
.foot{margin-top:28px;color:#9ca3af;font-size:12px;text-align:center}
@media (max-width:760px){.cmp{grid-template-columns:1fr}}
@media print{body{background:#fff}.page{max-width:none;padding:0}.card,.cover,.fd{border-color:#d1d5db}h2{break-after:avoid}}
`;

function ring(score, grade) {
  const R = 60, C = 2 * Math.PI * R, off = score == null ? C : C * (1 - score / 100), col = GRADE_COLOR[grade] || "#6b7280";
  return '<div class="ring"><svg viewBox="0 0 140 140"><g transform="rotate(-90 70 70)"><circle cx="70" cy="70" r="' + R + '" fill="none" stroke="#eceef1" stroke-width="11"/><circle cx="70" cy="70" r="' + R + '" fill="none" stroke="' + col + '" stroke-width="11" stroke-linecap="round" stroke-dasharray="' + C.toFixed(1) + '" stroke-dashoffset="' + off.toFixed(1) + '"/></g></svg><div class="n" style="color:' + col + '"><b>' + (score == null ? "—" : score) + "</b><span>" + esc(grade) + "</span></div></div>";
}

function kpiList(f) {
  const k = [];
  const add = (l, v) => k.push('<div class="kpi"><span>' + l + "</span><b>" + v + "</b></div>");
  if (f.status) add("服务状态", esc(f.status === "UNREACHABLE" ? "连不上" : f.status));
  if (f.instances) add("健康实例", f.instances.healthy + " / " + f.instances.total);
  if (f.sla != null) add("成功率", f.sla.toFixed(2) + "%");
  if (f.resp != null) add("平均响应", ms(f.resp));
  if (f.p99 != null) add("P99", ms(f.p99));
  if (f.cpm != null) add("吞吐", (f.cpm >= 10 ? Math.round(f.cpm) : f.cpm.toFixed(1)) + " 次/分");
  if (f.heapPct != null) add("堆内存", f.heapPct + "%");
  if (f.cpu != null) add("CPU", f.cpu + "%");
  if (f.healthMs != null) add("健康检查耗时", f.healthMs + " ms");
  return k.length ? '<div class="kpis">' + k.join("") + "</div>" : "";
}

function finding(rep, f, idx) {
  const dim = (rep.dims.find(d => d.key === f.dim) || {}).label || f.dim;
  let h = '<section class="fd ' + f.sev + '" id="f' + idx + '"><h3><span class="tag ' + f.sev + '">' + SEV[f.sev] + "</span>" + (f.kind === "optimize" ? '<span class="tag opt">优化点</span>' : "") + (f.conf ? '<span class="tag cf-' + f.conf.level + '" title="' + esc(f.conf.note) + '">' + esc(f.conf.label) + "</span>" : "") + "<span>" + esc(f.title) + '</span><span class="tag">' + esc(dim) + "</span></h3>";
  if (f.conf) h += '<div class="cfn">把握：' + esc(f.conf.label) + "——" + esc(f.conf.note) + "</div>";
  h += "<h4>位置</h4><ul class=\"loc\">" + f.where.slice(0, 12).map(w => '<li><span class="k ' + w.type + '">' + (WK[w.type] || w.type) + "</span><code>" + esc(w.label) + "</code>" + (w.note ? "<span>" + esc(w.note) + "</span>" : "") + (w.snippet && w.snippet.length ? '<pre class="snip" style="width:100%">' + w.snippet.map(s => '<div class="' + (s.hit ? "h" : "") + '"><i>' + s.n + "</i>" + esc(s.t) + "</div>").join("") + "</pre>" : "") + "</li>").join("") + (f.where.length > 12 ? "<li>…还有 " + (f.where.length - 12) + " 处</li>" : "") + "</ul>";
  if (f.evidence.length) h += "<h4>证据</h4><ul>" + f.evidence.map(e => "<li>" + fmt(e) + "</li>").join("") + "</ul>";
  h += "<h4>为什么是问题</h4><div>" + fmt(f.why) + "</div>";
  if (f.steps.length) h += "<h4>怎么改（按顺序）</h4><ol>" + f.steps.map(s => "<li>" + fmt(s) + "</li>").join("") + "</ol>";
  if (f.stack) h += "<h4>示例堆栈</h4><pre>" + esc(f.stack) + "</pre>";
  if (f.code) h += '<h4>改前 / 改后</h4><div class="cmp"><div class="bf"><b>改前</b><pre>' + esc(f.code.before) + '</pre></div><div class="af"><b>改后</b><pre>' + esc(f.code.after) + "</pre></div></div>";
  h += '<div class="bn"><b>预期收益</b>　' + fmt(f.benefit.summary) + (f.benefit.basis ? "<small>推算依据：" + esc(f.benefit.basis) + "</small>" : "") + "</div></section>";
  return h;
}

/**
 * 报告里的「#f3」锚点：报告放在 srcdoc 的 iframe 里时，浏览器会把 #f3 当成「打开宿主页面#f3」，在受限的界面里就变成空白页。
 * 所以报告自己接管点击：不让浏览器导航，只滚到对应的位置（单独打开 HTML 文件时同样可用）。
 */
const ANCHOR_JS = "document.addEventListener('click',function(e){var a=e.target&&e.target.closest&&e.target.closest('a[href^=\"#\"]');if(!a)return;e.preventDefault();var id=decodeURIComponent(a.getAttribute('href').slice(1));var el=document.getElementById(id);if(el){el.scrollIntoView({block:'start'});}},true);";

function toHtml(rep) {
  const S = rep.summary || { headline: "", verdict: "", weakest: [], priorities: [], quick: [] };
  const c = rep.counts;
  const idxOf = new Map(rep.findings.map((f, i) => [f.id, i]));
  const issues = rep.findings.filter(f => f.kind === "issue");
  const opts = rep.findings.filter(f => f.kind === "optimize");
  let h = '<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>服务健康检查报告 · ' + esc(rep.name) + "</title><style>" + CSS + '</style></head><body><div class="page">';
  h += '<div class="cover">' + ring(rep.score, rep.grade) + '<div style="flex:1;min-width:260px"><h1>服务健康检查报告</h1><div class="meta"><b>' + esc(rep.name) + "</b>" + (rep.service && rep.service !== rep.name ? "　服务名 " + esc(rep.service) : "") + "　·　检查时间 " + when(rep.at) + "　·　用时 " + (rep.ms / 1000).toFixed(1) + " 秒</div>" +
    '<div class="vd"><b>' + esc(S.headline) + "</b>。" + esc(S.verdict) + (rep.capped ? "（存在严重问题，总分已封顶）" : "") + '</div><div class="pills"><span class="pill c">严重 ' + c.critical + '</span><span class="pill w">警告 ' + c.warn + '</span><span class="pill i">建议 ' + c.info + '</span><span class="pill o">其中优化点 ' + c.optimize + '</span><span class="pill p">通过 ' + c.passed + " / " + c.checks + " 项</span></div></div></div>";
  if (rep.partial) h += '<div style="margin:12px 0 0;padding:10px 14px;border-radius:10px;background:#fffbeb;border:1px solid #fcd34d;color:#92400e"><b>注意：</b>' + esc(rep.partial.note) + "</div>";
  h += "<h2>1. 结论</h2><div class=\"card\">";
  if (S.weakest.length) h += "<div>最弱的维度：" + S.weakest.map(w => "<b>" + esc(w.label) + "</b>（" + w.score + " 分）").join("、") + "。</div>";
  if (rep.facts) h += '<div style="margin:10px 0">' + kpiList(rep.facts) + "</div>";
  if (S.priorities.length) h += "<div><b>建议先处理（按严重程度排序）</b></div><ol class=\"pri\">" + S.priorities.map(p => '<li><span class="tag ' + p.sev + '">' + SEV[p.sev] + '</span> <a href="#f' + idxOf.get(p.id) + '">' + esc(p.title) + "</a>" + (p.first ? '<div style="color:#6b7280;font-size:12px">第一步：' + fmt(p.first.split("\n")[0]) + "</div>" : "") + "</li>").join("") + "</ol>";
  else h += "<div>没有发现需要处理的问题。</div>";
  if (S.quick.length) h += '<div style="margin-top:10px"><b>改动小、收益有依据的优化</b></div><ul>' + S.quick.map(p => '<li><a href="#f' + idxOf.get(p.id) + '">' + esc(p.title) + "</a>：" + fmt(p.benefit) + "</li>").join("") + "</ul>";
  h += "</div>";
  h += '<h2>2. 各维度评分<span class="sn">权重见括号；没有数据的维度不参与总分</span></h2><div class="card"><table><tr><th>维度</th><th style="width:34%">评分</th><th>主要结论</th><th>问题</th></tr>' + rep.dims.map(d => '<tr><td><b>' + esc(d.label) + '</b> <span style="color:#9ca3af">(' + d.weight + '%)</span></td><td><div style="display:flex;gap:8px;align-items:center"><b style="color:' + DIM_COLOR(d.score) + ';min-width:30px">' + (d.score == null ? "—" : d.score) + '</b><div class="bar" style="flex:1"><i style="width:' + (d.score == null ? 0 : d.score) + "%;background:" + DIM_COLOR(d.score) + '"></i></div></div></td><td>' + esc(d.score == null ? "未检查：" + d.summary : d.summary) + "</td><td>严 " + d.counts.critical + " 警 " + d.counts.warn + " 建 " + d.counts.info + "</td></tr>").join("") + "</table></div>";
  let n = 3;
  if (issues.length) h += "<h2>" + n++ + ". 问题（" + issues.length + "）<span class=\"sn\">每条都有位置、证据、原因、修改步骤和预期收益</span></h2>" + issues.map(f => finding(rep, f, idxOf.get(f.id))).join("");
  if (opts.length) h += "<h2>" + n++ + ". 优化点（" + opts.length + "）<span class=\"sn\">不一定是故障，但改了有收益</span></h2>" + opts.map(f => finding(rep, f, idxOf.get(f.id))).join("");
  h += "<h2>" + n++ + ". 检查项明细</h2>" + rep.dims.map(d => '<div class="card" style="margin-bottom:10px"><b>' + esc(d.label) + '</b> <span style="color:#9ca3af;font-size:12px">' + esc(d.hint) + "</span><table>" + (d.checks.length ? d.checks.map(k => '<tr><td style="width:60px"><span class="st ' + k.status + '">' + CK[k.status] + '</span></td><td style="width:32%">' + esc(k.name) + "</td><td>" + esc(k.detail) + "</td></tr>").join("") : '<tr><td style="color:#9ca3af">没有检查项</td></tr>') + "</table></div>").join("");
  h += "<h2>" + n++ + ". 数据来源</h2><div class=\"card\"><table>" + Object.entries(rep.sources).map(([k, v]) => "<tr><td style=\"width:160px\"><b>" + esc(SRC_LABEL[k] || k) + "</b></td><td style=\"width:70px\">" + ({ ok: "已检查", fail: "失败", skip: "未配置" }[v.state] || esc(v.state)) + "</td><td>" + esc(v.info || v.note || "") + "</td></tr>").join("") + "</table>" + (rep.notes && rep.notes.length ? '<div style="margin-top:8px;color:#6b7280;font-size:12px">没取到的数据：' + rep.notes.slice(0, 10).map(esc).join("；") + "</div>" : "") + "</div>";
  h += "<h2>" + n++ + ". 说明</h2><ul class=\"note\">" + NOTES.map(x => "<li>" + esc(x) + "</li>").join("") + "</ul>";
  h += '<div class="foot">由 M-Market · 服务健康检查 ' + esc(rep.version || "") + " 生成</div></div><script>" + ANCHOR_JS + "</script></body></html>";
  return h;
}

module.exports = { toHtml };
