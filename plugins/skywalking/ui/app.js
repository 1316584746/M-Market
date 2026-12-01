(function () {
  "use strict";
  var api = window.dbxPlugin;
  var $ = function (id) { return document.getElementById(id); };
  var esc = function (s) { return String(s == null ? "" : s).replace(/[&<>"']/g, function (c) { return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]; }); };
  var call = function (m, p, ms) { return api.invoke(m, p || {}, { timeoutMs: ms || 60000 }); };
  var S = { tab: "svc", status: null, mode: "", services: null, service: "", range: "30m", sub: "overview", q: "", seq: 0, tr: { state: "ALL", order: "BY_START_TIME", min: "" }, trace: "", alarmQ: null, alarmRange: "24h", spanData: null };
  var COLORS = ["#3b82f6", "#10b981", "#f59e0b", "#ef4444", "#8b5cf6", "#06b6d4"];
  var RANGES = [["15m", "最近 15 分钟"], ["30m", "最近 30 分钟"], ["1h", "最近 1 小时"], ["3h", "最近 3 小时"], ["6h", "最近 6 小时"], ["12h", "最近 12 小时"], ["24h", "最近 24 小时"], ["3d", "最近 3 天"], ["7d", "最近 7 天"], ["30d", "最近 30 天"]];

  // ───────── 小工具 ─────────
  function rangeSelect(id, cur) {
    return '<select id="' + id + '">' + RANGES.map(function (r) { return '<option value="' + r[0] + '"' + (r[0] === cur ? " selected" : "") + ">" + r[1] + "</option>"; }).join("") + "</select>";
  }
  function trim(n) { return String(Math.round(n * 100) / 100); }
  function fmtVal(v, unit) {
    if (v == null || !isFinite(v)) return "—";
    if (unit === "ms") return v >= 60000 ? trim(v / 60000) + " min" : v >= 1000 ? trim(v / 1000) + " s" : trim(v) + " ms";
    if (unit === "%") return trim(v) + "%";
    if (unit === "calls/min") return (v >= 10000 ? trim(v / 1000) + "k" : trim(v)) + "/min";
    if (unit === "apdex") return v.toFixed(2);
    return trim(v);
  }
  function ms2(v) { return v >= 1000 ? trim(v / 1000) + " s" : v + " ms"; }
  function pad(n) { return (n < 10 ? "0" : "") + n; }
  function hhmm(t, withDay) { var d = new Date(t); return (withDay ? pad(d.getMonth() + 1) + "-" + pad(d.getDate()) + " " : "") + pad(d.getHours()) + ":" + pad(d.getMinutes()); }
  function full(t) { var d = new Date(t); return d.getFullYear() + "-" + pad(d.getMonth() + 1) + "-" + pad(d.getDate()) + " " + pad(d.getHours()) + ":" + pad(d.getMinutes()) + ":" + pad(d.getSeconds()); }
  function loading() { return '<span class="hint">加载中…</span>'; }
  function failBox(e) { return '<div class="warn">' + esc((e && e.message) || String(e)) + "</div>"; }

  var EYE = '<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M1 12s4-7 11-7 11 7 11 7-4 7-11 7S1 12 1 12z"/><circle cx="12" cy="12" r="3"/></svg>';
  var EYE_OFF = '<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M17.94 17.94A10.07 10.07 0 0 1 12 19c-7 0-11-7-11-7a18.45 18.45 0 0 1 5.06-5.94"/><path d="M9.9 4.24A9.12 9.12 0 0 1 12 4c7 0 11 7 11 7a18.5 18.5 0 0 1-2.16 3.19"/><path d="M14.12 14.12a3 3 0 1 1-4.24-4.24"/><path d="M1 1l22 22"/></svg>';
  function pw(id, placeholder) {
    return '<span class="pw"><input class="dbx-input" id="' + id + '" type="password" placeholder="' + esc(placeholder) + '" autocomplete="off" /><button type="button" class="eye" data-act="eye" data-for="' + id + '" title="显示 / 隐藏" aria-label="显示 / 隐藏">' + EYE + "</button></span>";
  }

  function paintChip() {
    var s = S.status;
    var el = $("chip");
    if (!s || !s.saved) { el.textContent = "未连接"; el.className = "chip"; el.title = ""; return; }
    if (!s.connected) { el.textContent = "连接失败"; el.className = "chip"; el.title = s.error || ""; return; }
    var host = "";
    try { host = new URL(s.url).host; } catch (e) { host = s.url; }
    el.textContent = host + (s.version ? " · " + s.version : "");
    el.className = "chip ok";
    el.title = s.url + (s.timezone ? " · 时区 " + s.timezone : "");
  }

  function needConn() {
    $("view").innerHTML = '<div class="empty">' + (S.status && S.status.saved && S.status.error ? '<div class="warn" style="margin-bottom:8px">' + esc(S.status.error) + "</div>" : "") + '还没有连上 SkyWalking。<button class="dbx-btn" data-act="goto-conn" type="button">去连接</button></div>';
  }

  // ───────── 折线图（SVG） ─────────
  var CH = {};
  function niceStep(span, n) {
    var raw = span / Math.max(1, n);
    var p = Math.pow(10, Math.floor(Math.log10(raw)));
    var f = raw / p;
    return (f <= 1 ? 1 : f <= 2 ? 2 : f <= 5 ? 5 : 10) * p;
  }
  /** series: [{name, color, points:[[t,v]]}]；o: {unit, fit, max, h, id} */
  function chartHtml(series, o) {
    var vals = [];
    var times = [];
    series.forEach(function (s) { s.points.forEach(function (p) { if (p[1] != null) vals.push(p[1]); }); });
    if (series.length) times = series[0].points.map(function (p) { return p[0]; });
    if (!vals.length || times.length < 2) return '<div class="nodata">这段时间没有数据</div>';
    var W = 640, H = o.h || 170, L = 46, R = 10, T = 8, B = 20;
    var lo = Math.min.apply(null, vals), hi = Math.max.apply(null, vals);
    if (o.fit) { var pad2 = (hi - lo || Math.abs(hi) || 1) * 0.15; lo = lo - pad2; hi = hi + pad2; if (o.max != null && hi > o.max) hi = o.max; } else { lo = Math.min(0, lo); }
    if (hi === lo) hi = lo + 1;
    var step = niceStep(hi - lo, 4);
    lo = Math.floor(lo / step) * step;
    hi = Math.ceil(hi / step) * step;
    var t0 = times[0], t1 = times[times.length - 1];
    var X = function (t) { return L + (t - t0) / (t1 - t0 || 1) * (W - L - R); };
    var Y = function (v) { return T + (1 - (v - lo) / (hi - lo)) * (H - T - B); };
    var g = "";
    for (var v = lo; v <= hi + step / 2; v += step) g += '<line x1="' + L + '" x2="' + (W - R) + '" y1="' + Y(v).toFixed(1) + '" y2="' + Y(v).toFixed(1) + '" stroke="currentColor" opacity=".12"/><text x="' + (L - 5) + '" y="' + (Y(v) + 3).toFixed(1) + '" text-anchor="end">' + esc(fmtVal(v, o.unit)) + "</text>";
    var withDay = t1 - t0 > 20 * 3600000;
    for (var i = 0; i <= 4; i++) { var tt = t0 + (t1 - t0) * i / 4; g += '<text x="' + X(tt).toFixed(1) + '" y="' + (H - 5) + '" text-anchor="' + (i === 0 ? "start" : i === 4 ? "end" : "middle") + '">' + hhmm(tt, withDay) + "</text>"; }
    series.forEach(function (s) {
      var segs = [], cur = [];
      s.points.forEach(function (p) { if (p[1] == null) { if (cur.length) segs.push(cur); cur = []; } else cur.push(X(p[0]).toFixed(1) + "," + Y(p[1]).toFixed(1)); });
      if (cur.length) segs.push(cur);
      segs.forEach(function (sg) {
        if (series.length === 1 && sg.length > 1) g += '<polygon points="' + sg[0].split(",")[0] + "," + (H - B) + " " + sg.join(" ") + " " + sg[sg.length - 1].split(",")[0] + "," + (H - B) + '" fill="' + s.color + '" opacity=".12"/>';
        g += sg.length === 1 ? '<circle cx="' + sg[0].split(",")[0] + '" cy="' + sg[0].split(",")[1] + '" r="2" fill="' + s.color + '"/>' : '<polyline points="' + sg.join(" ") + '" fill="none" stroke="' + s.color + '" stroke-width="1.6" stroke-linejoin="round"/>';
      });
    });
    var id = "c" + Math.random().toString(36).slice(2, 9);
    CH[id] = { series: series, times: times, unit: o.unit, W: W, H: H, L: L, R: R, T: T, B: B, t0: t0, t1: t1 };
    var legend = series.length > 1 ? '<div class="leg">' + series.map(function (s) { return '<span><i style="background:' + s.color + '"></i>' + esc(s.name) + "</span>"; }).join("") + "</div>" : "";
    return '<div class="chartw" data-ch="' + id + '"><svg class="chart" viewBox="0 0 ' + W + " " + H + '">' + g + '<line class="vl" x1="0" x2="0" y1="' + T + '" y2="' + (H - B) + '" stroke="currentColor" opacity=".4" style="display:none"/></svg><div class="tip" hidden></div></div>' + legend;
  }

  document.addEventListener("mousemove", function (e) {
    var w = e.target.closest && e.target.closest(".chartw");
    document.querySelectorAll(".chartw .tip:not([hidden])").forEach(function (t) { if (!w || t.parentNode !== w) { t.hidden = true; var l = t.parentNode.querySelector(".vl"); if (l) l.style.display = "none"; } });
    if (!w) return;
    var d = CH[w.getAttribute("data-ch")];
    if (!d) return;
    var svg = w.querySelector("svg");
    var r = svg.getBoundingClientRect();
    var px = (e.clientX - r.left) / r.width * d.W;
    if (px < d.L - 4 || px > d.W - d.R + 4) { w.querySelector(".tip").hidden = true; w.querySelector(".vl").style.display = "none"; return; }
    var t = d.t0 + (px - d.L) / (d.W - d.L - d.R) * (d.t1 - d.t0);
    var best = 0, bd = Infinity;
    d.times.forEach(function (x, i) { var dd = Math.abs(x - t); if (dd < bd) { bd = dd; best = i; } });
    var x = d.L + (d.times[best] - d.t0) / (d.t1 - d.t0 || 1) * (d.W - d.L - d.R);
    var vl = w.querySelector(".vl");
    vl.setAttribute("x1", x); vl.setAttribute("x2", x); vl.style.display = "";
    var tip = w.querySelector(".tip");
    tip.innerHTML = '<div class="tt">' + full(d.times[best]) + "</div>" + d.series.map(function (s) { var p = s.points[best]; return '<div><i style="background:' + s.color + '"></i>' + (d.series.length > 1 ? esc(s.name) + "　" : "") + "<b>" + esc(fmtVal(p && p[1], d.unit)) + "</b></div>"; }).join("");
    tip.hidden = false;
    var left = x / d.W * r.width + 10;
    if (left + tip.offsetWidth > r.width) left = x / d.W * r.width - tip.offsetWidth - 10;
    tip.style.left = Math.max(0, left) + "px";
    tip.style.top = "4px";
  });

  // ───────── 连接 ─────────
  function renderConn() {
    var st = S.status || {};
    var saved = !!st.saved;
    var mode = S.mode || (saved && st.authMode) || "basic";
    var url = st.url || "";
    var err = st.error || "";
    $("view").innerHTML =
      "<h2>连接</h2>" +
      '<div class="form">' +
      '<label>SkyWalking 地址<input class="dbx-input" id="url" placeholder="https://skywalking.example.com（也可以直接粘贴浏览器里的仪表盘页面地址）" value="' + esc(url) + '" /></label>' +
      '<div class="seg" id="mode"><button type="button" data-act="mode" data-mode="basic" class="' + (mode === "basic" ? "on" : "") + '">账号 + 密码</button><button type="button" data-act="mode" data-mode="token" class="' + (mode === "token" ? "on" : "") + '">令牌</button><button type="button" data-act="mode" data-mode="none" class="' + (mode === "none" ? "on" : "") + '">无需登录</button></div>' +
      (mode === "basic"
        ? '<label>账号<input class="dbx-input" id="username" placeholder="打开 SkyWalking 网页时弹出登录框填的账号" value="' + esc(st.authMode === "basic" ? st.username || "" : "") + '" autocomplete="off" /></label><label>密码' + pw("password", saved && st.authMode === "basic" ? "已保存。要更换就重新输入" : "登录框里的密码") + "</label>"
        : mode === "token"
          ? "<label>令牌（作为 Bearer 发给网关）" + pw("token", saved && st.authMode === "token" ? "已保存。要更换就重新粘贴" : "网关给的令牌") + "</label>"
          : "") +
      '<div class="row"><button class="dbx-btn dbx-btn--primary" data-act="connect" type="button">连接</button>' +
      (saved ? '<button class="dbx-btn" data-act="disconnect" type="button">断开</button>' : "") +
      '<span class="warn" id="connerr">' + esc(err) + "</span></div>" +
      '<p class="hint">如果浏览器打开 SkyWalking 时先弹出一个账号密码框（网关的 HTTP Basic 登录），就选「账号 + 密码」，填同一个账号密码。直接连内网 OAP、没有登录的，选「无需登录」。</p>' +
      '<p class="hint">地址里粘贴了某个服务的仪表盘页面（形如 …/dashboard/GENERAL/Service/…）时，会自动把这个服务记成默认服务，打开插件就直接看它。插件只读：只发 GraphQL 查询，不改任何配置；密码 / 令牌明文存在本机插件数据目录，不会发回界面。公网地址请用 https，本机和局域网可以用 http。</p>' +
      "</div>";
  }

  function doConnect() {
    var box = $("connerr");
    box.textContent = "";
    var mode = S.mode || (S.status && S.status.authMode) || "basic";
    var val = function (id) { return $(id) ? $(id).value : ""; };
    call("sw/connect", { url: val("url"), mode: mode, username: val("username").trim(), password: val("password"), token: val("token").trim() }, 40000).then(function (s) {
      S.status = s; S.services = null; S.service = s.service || ""; S.sub = "overview"; S.trace = ""; S.tab = "svc"; S.mode = "";
      render();
    }).catch(function (e) { box.textContent = e.message || String(e); });
  }

  // ───────── 服务：列表 ─────────
  function loadServices() {
    if (S.services) return Promise.resolve(S.services);
    return call("sw/services").then(function (r) { S.services = r; return r; });
  }

  function renderSvc() {
    var n = S.seq;
    $("view").innerHTML = loading();
    loadServices().then(function (r) {
      if (n !== S.seq || S.tab !== "svc") return;
      if (!S.service && r.defaultService && r.items.some(function (s) { return s.name === r.defaultService; })) S.service = r.defaultService;
      if (S.service) renderDetail(); else renderList();
    }).catch(function (e) { if (n === S.seq) $("view").innerHTML = failBox(e); });
  }

  function renderList() {
    var r = S.services;
    $("view").innerHTML =
      '<div class="bar"><input class="dbx-input" id="q" placeholder="搜索服务名" value="' + esc(S.q) + '" /><span class="hint">' + r.items.length + " 个服务</span></div>" +
      '<div id="slist"></div>';
    paintList();
  }
  function paintList() {
    var r = S.services;
    var q = S.q.trim().toLowerCase();
    var items = r.items.filter(function (s) { return !q || s.name.toLowerCase().indexOf(q) >= 0 || s.layers.join(",").toLowerCase().indexOf(q) >= 0; });
    $("slist").innerHTML = items.length ? '<div class="list">' + items.map(function (s) {
      return '<div class="li click" data-act="pick" data-name="' + esc(s.name) + '"><div class="main"><div class="t">' + esc(s.name) + '</div><div class="s">' + esc((s.group ? s.group + " · " : "") + (s.normal ? "" : "虚拟服务")) + "</div></div>" +
        (s.name === r.defaultService ? '<span class="badge def">默认</span>' : "") + s.layers.slice(0, 3).map(function (l) { return '<span class="badge">' + esc(l) + "</span>"; }).join("") + "</div>";
    }).join("") + "</div>" : '<div class="empty">没有符合的服务。</div>';
  }

  // ───────── 服务：详情 ─────────
  var SUBS = [["overview", "概览"], ["endpoints", "端点"], ["instances", "实例"], ["traces", "链路"]];

  function renderDetail() {
    var r = S.services;
    var isDef = r.defaultService === S.service;
    $("view").innerHTML =
      '<div class="dtop">' +
      (r.items.length > 1 ? '<button class="dbx-btn" data-act="back" type="button">← 服务列表</button>' : "") +
      '<select id="svcsel" title="切换服务">' + r.items.map(function (s) { return '<option value="' + esc(s.name) + '"' + (s.name === S.service ? " selected" : "") + ">" + esc(s.name) + "</option>"; }).join("") + "</select>" +
      (isDef ? '<span class="badge def">默认服务</span>' : '<button class="dbx-btn" data-act="setdef" type="button">设为默认</button>') +
      '<span class="sp"></span>' + rangeSelect("range", S.range) +
      "</div>" +
      '<div class="seg" id="subs" style="margin-bottom:10px">' + SUBS.map(function (s) { return '<button type="button" data-act="sub" data-sub="' + s[0] + '" class="' + (S.sub === s[0] ? "on" : "") + '">' + s[1] + "</button>"; }).join("") + "</div>" +
      '<div id="body"></div>';
    loadSub();
  }

  function loadSub() {
    var n = S.seq;
    var body = $("body");
    if (!body) return;
    if (S.sub === "overview") return loadOverview(n, body);
    if (S.sub === "endpoints") return loadEndpoints(n, body);
    if (S.sub === "instances") return loadInstances(n, body);
    return loadTraces(n, body);
  }
  var alive = function (n) { return n === S.seq && S.tab === "svc" && $("body"); };

  function statCard(title, m, unit, level) {
    return '<div class="card ' + (level || "") + '"><div class="k">' + title + '</div><div class="v">' + (m ? esc(fmtVal(m.last, unit)) : "—") + '</div><div class="m">' + (m ? "平均 " + esc(fmtVal(m.avg, unit)) + " · 最大 " + esc(fmtVal(m.max, unit)) : "") + "</div></div>";
  }
  function level(v, warn, bad, below) {
    if (v == null) return "";
    return below ? (v < bad ? "bad" : v < warn ? "warn" : "") : (v > bad ? "bad" : v > warn ? "warn" : "");
  }

  function loadOverview(n, body) {
    body.innerHTML = loading();
    call("sw/overview", { service: S.service, range: S.range }).then(function (o) {
      if (!alive(n)) return;
      var m = o.metrics;
      var unitOf = { resp: "ms", cpm: "calls/min", sla: "%", apdex: "apdex" };
      var panel = function (key, title, extra) {
        var x = m[key];
        return '<div class="panel' + (extra ? " " + extra : "") + '"><div class="pt">' + title + (x ? "<small>最新 " + esc(fmtVal(x.last, unitOf[key])) + "</small>" : "") + "</div>" +
          (x ? chartHtml([{ name: title, color: COLORS[0], points: x.points }], { unit: unitOf[key], fit: key === "sla" || key === "apdex", max: key === "sla" ? 100 : key === "apdex" ? 1 : null }) : '<div class="nodata">没有取到</div>') + "</div>";
      };
      var pct = m.percentile ? '<div class="panel wide"><div class="pt">响应时间百分位<small>' + m.percentile.map(function (p) { return p.label + " " + esc(fmtVal(p.last, "ms")); }).join(" · ") + "</small></div>" +
        chartHtml(m.percentile.map(function (p, i) { return { name: p.label, color: COLORS[i % COLORS.length], points: p.points }; }), { unit: "ms" }) + "</div>" : '<div class="panel wide"><div class="nodata">没有取到响应时间百分位</div></div>';
      body.innerHTML =
        '<div class="cards">' + statCard("平均响应时间", m.resp, "ms") + statCard("吞吐量", m.cpm, "calls/min") +
        statCard("成功率", m.sla, "%", m.sla ? level(m.sla.last, 99, 95, true) : "") + statCard("Apdex", m.apdex, "apdex", m.apdex ? level(m.apdex.last, 0.75, 0.5, true) : "") + "</div>" +
        '<div class="charts">' + panel("resp", "平均响应时间") + panel("cpm", "吞吐量") + panel("sla", "成功率") + panel("apdex", "Apdex") + pct + "</div>" +
        (o.errors.length ? '<p class="hint warn" style="margin-top:8px">有几项没取到：' + esc(o.errors.join("；")) + "</p>" : "");
    }).catch(function (e) { if (alive(n)) body.innerHTML = failBox(e); });
  }

  function loadEndpoints(n, body) {
    body.innerHTML = loading();
    call("sw/endpoints", { service: S.service, range: S.range, top: 15 }).then(function (o) {
      if (!alive(n)) return;
      var rank = function (title, list, unit, invert) {
        var max = Math.max.apply(null, list.map(function (x) { return x.value; }).concat([1e-9]));
        return '<div class="panel"><div class="pt">' + title + "</div>" + (list.length ? list.map(function (x) {
          var w = invert ? Math.max(2, 100 - x.value) : (x.value / max * 100);
          return '<div class="rank"><span class="nm" title="' + esc(x.name) + '">' + esc(x.name) + '</span><span class="vv">' + esc(fmtVal(x.value, unit)) + '</span><span class="bt"><i style="width:' + w.toFixed(1) + '%"></i></span></div>';
        }).join("") : '<div class="nodata">没有数据</div>') + "</div>";
      };
      body.innerHTML = '<div class="tri">' + rank("最慢（平均响应时间）", o.slow, "ms") + rank("请求量最高", o.load, "calls/min") + rank("成功率最低", o.lowSla, "%", true) + "</div>" +
        (o.errors.length ? '<p class="hint warn" style="margin-top:8px">有几项没取到：' + esc(o.errors.join("；")) + "</p>" : "");
    }).catch(function (e) { if (alive(n)) body.innerHTML = failBox(e); });
  }

  function loadInstances(n, body) {
    body.innerHTML = loading();
    call("sw/instances", { service: S.service, range: S.range }).then(function (o) {
      if (!alive(n)) return;
      body.innerHTML = o.items.length ? '<div class="tblw"><table class="tbl"><thead><tr><th>实例</th><th>语言</th><th>属性</th></tr></thead><tbody>' + o.items.map(function (i) {
        return "<tr><td>" + esc(i.name) + "</td><td>" + esc(i.language) + '</td><td><div class="attrs">' + i.attributes.map(function (a) { return "<span>" + esc(a.name) + "：" + esc(a.value) + "</span>"; }).join("") + "</div></td></tr>";
      }).join("") + "</tbody></table></div>" : '<div class="empty">这段时间没有实例。</div>';
    }).catch(function (e) { if (alive(n)) body.innerHTML = failBox(e); });
  }

  // ───────── 链路 ─────────
  function loadTraces(n, body) {
    if (S.trace) return loadTraceDetail(n, body);
    body.innerHTML =
      '<div class="bar"><select id="tstate"><option value="ALL">全部</option><option value="ERROR">只看出错</option><option value="SUCCESS">只看成功</option></select>' +
      '<select id="torder"><option value="BY_START_TIME">按时间</option><option value="BY_DURATION">按耗时（长→短）</option></select>' +
      '<input type="number" id="tmin" min="0" placeholder="最小耗时 ms" style="width:130px" value="' + esc(S.tr.min) + '" />' +
      '<button class="dbx-btn" data-act="tsearch" type="button">查询</button></div><div id="tlist">' + loading() + "</div>";
    $("tstate").value = S.tr.state; $("torder").value = S.tr.order;
    runTraces(n);
  }
  function runTraces(n) {
    var box = $("tlist");
    box.innerHTML = loading();
    call("sw/traces", { service: S.service, range: S.range, state: S.tr.state, order: S.tr.order, minDuration: S.tr.min, size: 30 }).then(function (r) {
      if (!alive(n)) return;
      box.innerHTML = r.items.length ? '<div class="list">' + r.items.map(function (t) {
        return '<div class="trace" data-act="trace" data-id="' + esc(t.traceId) + '"><span class="d" ' + (t.error ? 'style="color:#dc2626"' : "") + ">" + ms2(t.duration) + '</span><div class="main" style="flex:1;min-width:0"><div class="t" style="font-weight:600;overflow:hidden;text-overflow:ellipsis;white-space:nowrap">' + esc(t.endpoints.join(" | ") || "（无端点名）") + '</div><div class="s hint">' + esc(full(t.start)) + " · " + esc(t.traceId) + "</div></div>" + (t.error ? '<span class="badge bad">出错</span>' : "") + "</div>";
      }).join("") + "</div>" : '<div class="empty">没有符合条件的链路（可能已过期，或这段时间没有请求）。</div>';
    }).catch(function (e) { if (alive(n)) box.innerHTML = failBox(e); });
  }

  function loadTraceDetail(n, body) {
    body.innerHTML = '<div class="dtop"><button class="dbx-btn" data-act="trace-back" type="button">← 链路列表</button><span class="mono" id="tid">' + esc(S.trace) + "</span></div><div id=\"wf\">" + loading() + "</div>";
    call("sw/trace", { traceId: S.trace }, 60000).then(function (t) {
      if (!alive(n)) return;
      S.spanData = t;
      if (!t.spans.length) { $("wf").innerHTML = '<div class="empty">没有找到这条链路（可能已过期）。</div>'; return; }
      var total = Math.max(1, t.durationMs);
      $("wf").innerHTML = '<p class="hint">共 ' + t.total + " 个 span · 总耗时 " + ms2(t.durationMs) + (t.truncated ? "（只显示前 600 个）" : "") + " · 点一行看详情</p>" +
        '<div class="wf">' + t.spans.map(function (s, i) {
          var left = s.offset / total * 100;
          var w = Math.max(0.3, s.duration / total * 100);
          // 条靠右放不下文字时，把耗时放到条的左边
          var label = w > 60
            ? '<b style="left:' + (left + 1).toFixed(2) + '%;color:#fff;top:3px">' + ms2(s.duration) + "</b>"
            : left + w > 86
            ? '<b style="right:' + (100 - left + 0.5).toFixed(2) + '%">' + ms2(s.duration) + "</b>"
            : '<b style="left:' + (left + w + 0.5).toFixed(2) + '%">' + ms2(s.duration) + "</b>";
          return '<div class="sp-row" data-act="span" data-i="' + i + '"><div class="nm" style="padding-left:' + (8 + Math.min(s.depth, 24) * 14) + 'px" title="' + esc(s.endpoint) + '">' + (s.error ? '<span style="color:#dc2626">✗ </span>' : "") + esc(s.endpoint || s.component || s.type) + '<span class="sv">' + esc(s.service) + '</span></div><div class="bar2"><i class="' + (s.error ? "err" : "") + '" style="left:' + left.toFixed(2) + "%;width:" + w.toFixed(2) + '%"></i>' + label + "</div></div>";
        }).join("") + "</div>";
    }).catch(function (e) { if (alive(n)) $("wf").innerHTML = failBox(e); });
  }

  function toggleSpan(row) {
    var next = row.nextElementSibling;
    if (next && next.classList.contains("sp-det")) { next.remove(); return; }
    var s = S.spanData && S.spanData.spans[Number(row.getAttribute("data-i"))];
    if (!s) return;
    var kv = function (k, v) { return v ? "<tr><td>" + k + "</td><td>" + esc(v) + "</td></tr>" : ""; };
    var det = document.createElement("div");
    det.className = "sp-det";
    det.innerHTML = "<table>" + kv("服务", s.service) + kv("实例", s.instance) + kv("端点", s.endpoint) + kv("类型", s.type + (s.layer ? " · " + s.layer : "")) + kv("组件", s.component) + kv("对端", s.peer) + kv("耗时", ms2(s.duration) + "（开始于 +" + s.offset + " ms）") + kv("状态", s.error ? "出错" : "") +
      s.tags.map(function (t) { return kv(t.key, t.value); }).join("") +
      s.logs.map(function (l) { return kv("日志 " + full(l.time), l.data.map(function (d) { return d.key + "=" + d.value; }).join(" ")); }).join("") + "</table>";
    row.parentNode.insertBefore(det, row.nextSibling);
  }

  // ───────── 告警 ─────────
  function renderAlarm() {
    var n = S.seq;
    if (S.alarmQ == null) S.alarmQ = S.service || (S.status && S.status.service) || "";
    $("view").innerHTML = '<div class="bar"><input class="dbx-input" id="aq" placeholder="关键词（比如服务名），可空" value="' + esc(S.alarmQ) + '" />' + rangeSelect("arange", S.alarmRange) + '<button class="dbx-btn" data-act="asearch" type="button">查询</button></div><div id="alist">' + loading() + "</div>";
    call("sw/alarms", { keyword: S.alarmQ, range: S.alarmRange }).then(function (r) {
      if (n !== S.seq || S.tab !== "alarm") return;
      $("alist").innerHTML = r.items.length ? '<p class="hint">共 ' + r.total + ' 条</p><div class="list">' + r.items.map(function (a) {
        return '<div class="li"><span class="badge warn">' + esc(a.scope || "告警") + '</span><div class="main"><div class="t" style="white-space:normal">' + esc(a.name) + '</div><div class="s" style="white-space:normal">' + esc(a.message) + '</div><div class="s">' + esc(full(a.startTime)) + (a.tags.length ? " · " + esc(a.tags.map(function (t) { return t.key + "=" + t.value; }).join(" ")) : "") + "</div></div></div>";
      }).join("") + "</div>" : '<div class="empty">这段时间没有告警。</div>';
    }).catch(function (e) { if (n === S.seq && $("alist")) $("alist").innerHTML = failBox(e); });
  }

  // ───────── 框架 ─────────
  function render() {
    S.seq++;
    paintChip();
    Array.prototype.forEach.call($("tabs").querySelectorAll("button"), function (b) { b.classList.toggle("on", b.getAttribute("data-t") === S.tab); });
    if (S.tab === "conn") return renderConn();
    if (!S.status || !S.status.connected) return needConn();
    if (S.tab === "alarm") return renderAlarm();
    return renderSvc();
  }

  function reload() {
    return call("sw/status", {}, 40000).then(function (s) {
      S.status = s;
      if (!S.service && s.service) S.service = s.service;
      if (!s.saved) S.tab = "conn";
      render();
    }).catch(function (e) { S.status = { connected: false, saved: false, error: e.message || String(e) }; render(); });
  }

  $("tabs").addEventListener("click", function (e) {
    var t = e.target.getAttribute && e.target.getAttribute("data-t");
    if (!t) return;
    S.tab = t;
    render();
  });
  $("refresh").addEventListener("click", function () { S.services = null; reload(); });

  document.addEventListener("change", function (e) {
    var id = e.target.id;
    if (id === "range") { S.range = e.target.value; S.trace = ""; loadSub(); }
    else if (id === "svcsel") { S.service = e.target.value; S.trace = ""; S.alarmQ = null; renderDetail(); }
    else if (id === "arange") { S.alarmRange = e.target.value; renderAlarm(); }
  });
  document.addEventListener("input", function (e) { if (e.target.id === "q") { S.q = e.target.value; paintList(); } });
  document.addEventListener("keydown", function (e) {
    if (e.key !== "Enter") return;
    if (e.target.id === "aq") { S.alarmQ = e.target.value; renderAlarm(); }
    else if (e.target.id === "tmin") { S.tr.min = e.target.value; S.tr.state = $("tstate").value; S.tr.order = $("torder").value; runTraces(S.seq); }
    else if (S.tab === "conn" && (e.target.id === "url" || e.target.id === "username" || e.target.id === "password" || e.target.id === "token")) doConnect();
  });

  document.addEventListener("click", function (e) {
    var el = e.target.closest && e.target.closest("[data-act]");
    if (!el) return;
    var act = el.getAttribute("data-act");
    if (act === "goto-conn") { S.tab = "conn"; render(); }
    else if (act === "mode") { S.mode = el.getAttribute("data-mode"); renderConn(); }
    else if (act === "connect") doConnect();
    else if (act === "disconnect") {
      call("sw/disconnect").then(function () { S.status = { connected: false, saved: false, url: "" }; S.services = null; S.service = ""; S.trace = ""; S.mode = ""; S.tab = "conn"; render(); })
        .catch(function (err) { var box = $("connerr"); if (box) box.textContent = err.message || String(err); });
    }
    else if (act === "eye") {
      var inp = $(el.getAttribute("data-for"));
      if (inp) { var show = inp.type === "password"; inp.type = show ? "text" : "password"; el.innerHTML = show ? EYE_OFF : EYE; }
    }
    else if (act === "pick") { S.service = el.getAttribute("data-name"); S.sub = "overview"; S.trace = ""; S.alarmQ = null; renderDetail(); }
    else if (act === "back") { S.service = ""; S.trace = ""; renderList(); }
    else if (act === "setdef") {
      call("sw/default", { service: S.service, layer: "" }).then(function () { S.services.defaultService = S.service; renderDetail(); }).catch(function (err) { $("body").innerHTML = failBox(err); });
    }
    else if (act === "sub") { S.sub = el.getAttribute("data-sub"); S.trace = ""; Array.prototype.forEach.call($("subs").querySelectorAll("button"), function (b) { b.classList.toggle("on", b === el); }); loadSub(); }
    else if (act === "tsearch") { S.tr.state = $("tstate").value; S.tr.order = $("torder").value; S.tr.min = $("tmin").value; runTraces(S.seq); }
    else if (act === "trace") { S.trace = el.getAttribute("data-id"); loadSub(); }
    else if (act === "trace-back") { S.trace = ""; loadSub(); }
    else if (act === "span") toggleSpan(el);
    else if (act === "asearch") { S.alarmQ = $("aq").value; S.alarmRange = $("arange").value; renderAlarm(); }
  });

  api.ready.then(reload);
})();
