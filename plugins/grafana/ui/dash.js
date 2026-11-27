// 仪表盘页：文件夹树，以及和 Grafana 一样按网格摆放的面板（折线 / 柱 / 单值 / 仪表 / 表格 / 饼图 / 文本）。
// 数据来自后台的 gf/tree、gf/dash/view、gf/panel；图都是现画的 SVG，不依赖任何库。
(function () {
  "use strict";
  var NAMED = { green: "#73BF69", red: "#F2495C", orange: "#FF9830", yellow: "#FADE2A", blue: "#5794F2", purple: "#B877D9", text: "#ccccdc", white: "#ffffff", black: "#000000", gray: "#8e8e8e", grey: "#8e8e8e", transparent: "transparent" };
  var PAL = ["#7EB26D", "#EAB839", "#6ED0E0", "#EF843C", "#E24D42", "#1F78C1", "#BA43A9", "#705DA0", "#508642", "#CCA300", "#447EBC", "#C15C17"];
  var RANGES = [["now-5m", "最近 5 分钟"], ["now-15m", "最近 15 分钟"], ["now-30m", "最近 30 分钟"], ["now-1h", "最近 1 小时"], ["now-3h", "最近 3 小时"], ["now-6h", "最近 6 小时"], ["now-12h", "最近 12 小时"], ["now-24h", "最近 24 小时"], ["now-2d", "最近 2 天"], ["now-7d", "最近 7 天"], ["now-30d", "最近 30 天"], ["now-90d", "最近 90 天"]];
  var LIGHT_TYPES = { timeseries: 1, graph: 1, trend: 1, barchart: 1, histogram: 1, "state-timeline": 1, "status-history": 1, heatmap: 1, xychart: 1, candlestick: 1 };

  function colorOf(c) {
    if (!c) return "";
    var s = String(c);
    var m = /^(?:dark-|semi-dark-|light-|super-light-)?(green|red|orange|yellow|blue|purple|text)$/.exec(s);
    if (m) return NAMED[m[1]];
    return NAMED[s] || s;
  }
  function thColor(p, v) {
    var steps = p.thresholds || [];
    var c = "";
    for (var i = 0; i < steps.length; i++) if (steps[i].value == null || v >= steps[i].value) c = steps[i].color;
    return colorOf(c);
  }

  // ───────── 数字和单位 ─────────
  function num(v, dec) {
    if (dec != null) return v.toFixed(dec);
    var a = Math.abs(v);
    if (a === 0) return "0";
    if (a >= 100) return String(Math.round(v * 10) / 10);
    if (a >= 1) return String(Math.round(v * 100) / 100);
    return String(Number(v.toPrecision(3)));
  }
  function dur(sec, dec) {
    var a = Math.abs(sec);
    if (a < 1) return num(sec * 1000, dec) + " ms";
    if (a < 60) return num(sec, dec) + " s";
    if (a < 3600) return num(sec / 60, dec) + " min";
    if (a < 86400) return num(sec / 3600, dec) + " h";
    return num(sec / 86400, dec) + " d";
  }
  function scale(v, base, units, dec) {
    var a = Math.abs(v);
    var i = 0;
    while (a >= base && i < units.length - 1) { a /= base; v /= base; i++; }
    return num(v, dec) + " " + units[i];
  }
  var CUR = { USD: "$", CNY: "¥", EUR: "€", GBP: "£", JPY: "¥", RUB: "₽", KRW: "₩", BTC: "฿" };
  function fmtUnit(v, unit, dec) {
    if (v == null || typeof v !== "number" || isNaN(v)) return "—";
    unit = unit || "";
    switch (unit) {
      case "percent": return num(v, dec) + "%";
      case "percentunit": return num(v * 100, dec) + "%";
      case "ms": return Math.abs(v) >= 1000 ? dur(v / 1000, dec) : num(v, dec) + " ms";
      case "s": return dur(v, dec);
      case "m": return num(v, dec) + " min";
      case "h": return num(v, dec) + " h";
      case "d": return num(v, dec) + " d";
      case "µs": case "us": return Math.abs(v) >= 1000 ? fmtUnit(v / 1000, "ms", dec) : num(v, dec) + " µs";
      case "ns": return Math.abs(v) >= 1e6 ? fmtUnit(v / 1e6, "ms", dec) : Math.abs(v) >= 1000 ? num(v / 1000, dec) + " µs" : num(v, dec) + " ns";
      case "dtdurations": return dur(v, dec);
      case "dtdurationms": return dur(v / 1000, dec);
      case "bytes": case "IECbytes": return scale(v, 1024, ["B", "KiB", "MiB", "GiB", "TiB", "PiB"], dec);
      case "decbytes": return scale(v, 1000, ["B", "kB", "MB", "GB", "TB", "PB"], dec);
      case "kbytes": return scale(v * 1024, 1024, ["B", "KiB", "MiB", "GiB", "TiB", "PiB"], dec);
      case "mbytes": return scale(v * 1048576, 1024, ["B", "KiB", "MiB", "GiB", "TiB", "PiB"], dec);
      case "gbytes": return scale(v * 1073741824, 1024, ["B", "KiB", "MiB", "GiB", "TiB", "PiB"], dec);
      case "bits": return scale(v, 1000, ["b", "kb", "Mb", "Gb", "Tb"], dec);
      case "Bps": return scale(v, 1000, ["B/s", "kB/s", "MB/s", "GB/s", "TB/s"], dec);
      case "binBps": return scale(v, 1024, ["B/s", "KiB/s", "MiB/s", "GiB/s", "TiB/s"], dec);
      case "bps": return scale(v, 1000, ["b/s", "kb/s", "Mb/s", "Gb/s"], dec);
      case "reqps": return num(v, dec) + " req/s";
      case "rps": return num(v, dec) + " r/s";
      case "ops": return num(v, dec) + " op/s";
      case "iops": return num(v, dec) + " IOPS";
      case "cps": return num(v, dec) + " c/s";
      case "wps": return num(v, dec) + " w/s";
      case "hertz": return scale(v, 1000, ["Hz", "kHz", "MHz", "GHz"], dec);
      case "celsius": return num(v, dec) + " °C";
      case "fahrenheit": return num(v, dec) + " °F";
      case "short": return scale(v, 1000, ["", "K", "Mil", "Bil", "Tri"], dec).trim();
      case "locale": return v.toLocaleString();
      case "bool": return v ? "True" : "False";
      case "bool_yes_no": return v ? "Yes" : "No";
      case "bool_on_off": return v ? "On" : "Off";
      case "none": case "": return num(v, dec);
    }
    var m = /^currency(\w+)$/.exec(unit);
    if (m) return (CUR[m[1]] || m[1] + " ") + num(v, dec);
    m = /^suffix:(.*)$/.exec(unit);
    if (m) return num(v, dec) + m[1];
    m = /^prefix:(.*)$/.exec(unit);
    if (m) return m[1] + num(v, dec);
    return num(v, dec);
  }
  function fmtTime(ms, withDate) {
    var d = new Date(ms);
    var p = function (n) { return (n < 10 ? "0" : "") + n; };
    var t = p(d.getHours()) + ":" + p(d.getMinutes());
    return withDate ? p(d.getMonth() + 1) + "-" + p(d.getDate()) + " " + t : t;
  }
  function niceTicks(lo, hi, n) {
    if (!(hi > lo)) { hi = lo + 1; }
    var span = hi - lo;
    var step = Math.pow(10, Math.floor(Math.log(span / n) / Math.LN10));
    var err = span / n / step;
    step *= err >= 7.5 ? 10 : err >= 3.5 ? 5 : err >= 1.5 ? 2 : 1;
    var start = Math.floor(lo / step) * step;
    var out = [];
    for (var v = start; v <= hi + step * 0.001; v += step) out.push(Math.round(v / step) * step);
    return out;
  }

  window.GfDash = {
    create: function (kit) {
      var $ = kit.$, esc = kit.esc, call = kit.call;
      var D = { tree: null, fold: null, open: {}, q: "", mode: "folder", starred: false, view: null, uid: "", range: null, vars: {}, rowsClosed: {}, res: {}, loading: {}, tok: 0, obs: null };
      var queue = [];
      var running = 0;

      // ───────── 列表（文件夹树） ─────────
      function buildFold(t) {
        var byParent = {};
        var byUid = {};
        var dashBy = {};
        t.folders.forEach(function (f) { byUid[f.uid] = f; });
        t.folders.forEach(function (f) {
          var p = f.parent && byUid[f.parent] ? f.parent : "";
          (byParent[p] = byParent[p] || []).push(f);
        });
        t.dashboards.forEach(function (d) {
          var p = d.folder && byUid[d.folder] ? d.folder : "";
          (dashBy[p] = dashBy[p] || []).push(d);
        });
        var cmp = function (a, b) { return String(a.title).localeCompare(String(b.title), "zh"); };
        Object.keys(byParent).forEach(function (k) { byParent[k].sort(cmp); });
        Object.keys(dashBy).forEach(function (k) { dashBy[k].sort(cmp); });
        var memo = {};
        function count(uid) {
          if (memo[uid] != null) return memo[uid];
          var n = (dashBy[uid] || []).filter(keep).length;
          (byParent[uid] || []).forEach(function (f) { n += count(f.uid); });
          memo[uid] = n;
          return n;
        }
        return { byParent: byParent, byUid: byUid, dashBy: dashBy, count: count };
      }
      function keep(d) { return !D.starred || d.starred; }
      function pathOf(uid) {
        var parts = [];
        var f = D.fold.byUid[uid];
        var guard = 0;
        while (f && guard++ < 10) { parts.unshift(f.title); f = f.parent ? D.fold.byUid[f.parent] : null; }
        return parts.join(" / ");
      }
      var ICON_FOLDER = '<svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="2" stroke-linejoin="round"><path d="M3 6a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"/></svg>';
      var ICON_DASH = '<svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="2" stroke-linejoin="round"><rect x="3" y="3" width="7" height="7"/><rect x="14" y="3" width="7" height="7"/><rect x="3" y="14" width="7" height="7"/><rect x="14" y="14" width="7" height="7"/></svg>';
      var ICON_STAR = '<svg viewBox="0 0 24 24" width="13" height="13" fill="currentColor" stroke="currentColor" stroke-width="1"><path d="M12 2l3.1 6.3 6.9 1-5 4.9 1.2 6.8L12 17.8 5.8 21l1.2-6.8-5-4.9 6.9-1z"/></svg>';

      function tags(d) { return (d.tags || []).map(function (t) { return '<span class="tagc">' + esc(t) + "</span>"; }).join(""); }
      function dashRow(d, depth, withPath) {
        return '<div class="trow dash" data-act="open-dash" data-uid="' + esc(d.uid) + '" style="padding-left:' + (10 + depth * 20) + 'px"><span class="car"></span><span class="ico">' + ICON_DASH + '</span><span class="nm">' + esc(d.title) + (d.starred ? ' <span class="star">' + ICON_STAR + "</span>" : "") + "</span>" +
          (withPath ? '<span class="pth">' + esc(d.folder && D.fold.byUid[d.folder] ? pathOf(d.folder) : "") + "</span>" : "") + '<span class="tg">' + tags(d) + "</span></div>";
      }
      function folderRows(uid, depth) {
        var out = "";
        (D.fold.byParent[uid] || []).forEach(function (f) {
          var n = D.fold.count(f.uid);
          if (D.starred && !n) return;
          var open = !!D.open[f.uid];
          out += '<div class="trow folder" data-act="tg-folder" data-uid="' + esc(f.uid) + '" style="padding-left:' + (10 + depth * 20) + 'px"><span class="car">' + (open ? "▾" : "▸") + '</span><span class="ico">' + ICON_FOLDER + '</span><span class="nm">' + esc(f.title) + ' <span class="cnt">' + n + "</span></span><span class=\"tg\"></span></div>";
          if (open) out += folderRows(f.uid, depth + 1) + (D.fold.dashBy[f.uid] || []).filter(keep).map(function (d) { return dashRow(d, depth + 1); }).join("");
        });
        return out;
      }
      function listBody() {
        var q = D.q.trim().toLowerCase();
        var all = D.tree.dashboards.filter(keep);
        if (q || D.mode === "list") {
          var hit = all.filter(function (d) { return !q || d.title.toLowerCase().indexOf(q) >= 0 || (d.tags || []).some(function (t) { return t.toLowerCase().indexOf(q) >= 0; }) || pathOf(d.folder).toLowerCase().indexOf(q) >= 0; });
          hit.sort(function (a, b) { return a.title.localeCompare(b.title, "zh"); });
          return hit.length ? hit.slice(0, 500).map(function (d) { return dashRow(d, 0, true); }).join("") : '<div class="empty">没有匹配的仪表盘。</div>';
        }
        var html = folderRows("", 0) + (D.fold.dashBy[""] || []).filter(keep).map(function (d) { return dashRow(d, 0); }).join("");
        return html || '<div class="empty">没有仪表盘。</div>';
      }
      function paintList() {
        var el = $("tlist");
        if (el) el.innerHTML = listBody();
      }
      function renderList() {
        $("view").innerHTML = '<div class="dtop"><h2>仪表盘</h2><span class="sp"></span><button class="dbx-btn" data-act="reload-tree" type="button">刷新</button></div>' +
          '<div class="dbar"><input class="dbx-input" id="q" placeholder="搜索仪表盘、文件夹、标签" value="' + esc(D.q) + '" />' +
          '<label class="chk"><input type="checkbox" id="starred"' + (D.starred ? " checked" : "") + " /> 仅看星标</label>" +
          '<div class="seg" id="vmode"><button type="button" data-act="vmode" data-m="folder" class="' + (D.mode === "folder" ? "on" : "") + '">文件夹</button><button type="button" data-act="vmode" data-m="list" class="' + (D.mode === "list" ? "on" : "") + '">列表</button></div></div>' +
          '<div class="tbl"><div class="trow head"><span class="car"></span><span class="ico"></span><span class="nm">名称</span><span class="tg">标签</span></div><div id="tlist"><span class="hint pad">加载中…</span></div></div>';
        var t = ++D.tok;
        var go = function () { if (t === D.tok) { paintList(); bindList(); } };
        if (D.tree) return go();
        call("gf/tree").then(function (r) { D.tree = r; D.fold = buildFold(r); go(); }).catch(function (e) { if (t === D.tok && $("tlist")) $("tlist").innerHTML = '<div class="warn pad">' + esc(e.message || String(e)) + "</div>"; });
      }
      function bindList() {
        var q = $("q");
        if (q) q.oninput = function () { D.q = q.value; paintList(); };
        var st = $("starred");
        if (st) st.onchange = function () { D.starred = st.checked; D.fold = buildFold(D.tree); paintList(); };
      }

      // ───────── 仪表盘页 ─────────
      function curRange() { return D.range || { from: D.view.time.from, to: D.view.time.to }; }
      function rangeSelect() {
        var r = curRange();
        var opts = RANGES.slice();
        var isDefault = r.from === D.view.time.from && r.to === D.view.time.to;
        var known = opts.some(function (o) { return o[0] === r.from; }) && r.to === "now";
        var html = "";
        if (!known) html += '<option value="' + esc(r.from + "|" + r.to) + '" selected>' + esc(isDefault ? "仪表盘默认（" + r.from + " → " + r.to + "）" : r.from + " → " + r.to) + "</option>";
        opts.forEach(function (o) { html += '<option value="' + o[0] + '|now"' + (known && o[0] === r.from ? " selected" : "") + ">" + esc(o[1]) + "</option>"; });
        return '<select id="range" title="时间范围">' + html + "</select>";
      }
      function varsHtml() {
        var vs = D.view.vars || [];
        if (!vs.length) return "";
        return '<div class="dvars">' + vs.map(function (v) {
          var label = v.hideLabel ? "" : '<span class="vl">' + esc(v.label) + "</span>";
          var ov = D.vars[v.name];
          if (v.options.length && !v.multi) {
            var cur = ov != null ? ov : v.all ? "$__all" : v.value;
            var o = (v.includeAll ? [{ text: "All", value: "$__all" }] : []).concat(v.options);
            if (!o.some(function (x) { return x.value === cur; })) o.unshift({ text: cur === "$__all" ? "All" : v.text || String(cur), value: cur });
            return '<label class="var">' + label + '<select data-var="' + esc(v.name) + '">' + o.map(function (x) { return '<option value="' + esc(x.value) + '"' + (x.value === cur ? " selected" : "") + ">" + esc(x.text) + "</option>"; }).join("") + "</select></label>";
          }
          return '<span class="var">' + label + '<span class="vv" title="' + esc(v.multi ? "多选变量暂时只能看，不能改" : "") + '">' + esc(v.text || (Array.isArray(v.value) ? v.value.join(", ") : v.value) || "—") + "</span></span>";
        }).join("") + "</div>";
      }
      function sectionHtml(row, ri) {
        var closed = D.rowsClosed[ri] != null ? D.rowsClosed[ri] : row.collapsed;
        var head = row.title || ri > 0 ? '<div class="drow" data-act="tg-row" data-ri="' + ri + '"><span class="car">' + (closed ? "▸" : "▾") + "</span><b>" + esc(row.title || "（未命名行）") + '</b><span class="cnt">' + row.panels.length + "</span></div>" : "";
        if (closed) return '<section class="dsec">' + head + "</section>";
        var minY = row.panels.reduce(function (m, p) { return Math.min(m, p.gridPos.y); }, 1e9);
        var cells = row.panels.map(function (p) {
          var g = p.gridPos;
          var h = g.h * 30 + (g.h - 1) * 8;
          return '<div class="gpanel" id="gp-' + p.id + '" data-pid="' + p.id + '" style="grid-column:' + (g.x + 1) + " / span " + g.w + ";grid-row:" + (g.y - minY + 1) + " / span " + g.h + ';height:' + h + 'px">' +
            '<div class="gh"><span class="gerr" id="ge-' + p.id + '" hidden></span><span class="gt" title="' + esc(p.description || p.title) + '">' + esc(p.title || "") + '</span></div><div class="gb" id="gb-' + p.id + '"></div></div>';
        }).join("");
        return '<section class="dsec">' + head + '<div class="pgrid">' + cells + "</div></section>";
      }
      function renderView() {
        var v = D.view;
        $("view").innerHTML = '<div class="dtop"><button class="dbx-btn" data-act="back" type="button">← 返回</button><div class="dtt"><b>' + esc(v.title) + '</b><span class="hint">' + esc(v.folder || "无文件夹") + "</span></div><span class=\"sp\"></span>" + rangeSelect() + '<button class="dbx-btn" data-act="reload-panels" type="button">刷新</button></div>' +
          varsHtml() + '<div class="dbody">' + v.rows.map(sectionHtml).join("") + "</div>" +
          '<p class="url">' + esc(v.url) + "</p>";
        bindView();
        paintAll();
        observe();
      }
      function allPanels() {
        var out = [];
        D.view.rows.forEach(function (r, ri) { var closed = D.rowsClosed[ri] != null ? D.rowsClosed[ri] : r.collapsed; if (!closed) r.panels.forEach(function (p) { out.push(p); }); });
        return out;
      }
      function findP(id) {
        var hit = null;
        D.view.rows.forEach(function (r) { r.panels.forEach(function (p) { if (String(p.id) === String(id)) hit = p; }); });
        return hit;
      }
      function bindView() {
        var rg = $("range");
        if (rg) rg.onchange = function () { var a = rg.value.split("|"); D.range = { from: a[0], to: a[1] }; reloadPanels(); };
        Array.prototype.forEach.call(document.querySelectorAll("select[data-var]"), function (s) {
          s.onchange = function () { D.vars[s.getAttribute("data-var")] = s.value; reloadPanels(); };
        });
      }

      // ───────── 取数 ─────────
      function reloadPanels() {
        D.res = {};
        queue = [];
        D.tok++;
        renderView();
      }
      function observe() {
        if (D.obs) D.obs.disconnect();
        var t = D.tok;
        var els = Array.prototype.slice.call(document.querySelectorAll(".gpanel"));
        var start = function (pid) {
          var p = findP(pid);
          if (p && p.hasQuery && !D.res[pid]) enqueue(p, t);
        };
        if (typeof IntersectionObserver !== "function") { els.forEach(function (e) { start(e.getAttribute("data-pid")); }); return; }
        D.obs = new IntersectionObserver(function (es) {
          es.forEach(function (e) { if (e.isIntersecting) { D.obs.unobserve(e.target); start(e.target.getAttribute("data-pid")); } });
        }, { root: $("view"), rootMargin: "200px" });
        els.forEach(function (e) { D.obs.observe(e); });
      }
      function enqueue(p, t) {
        D.res[p.id] = { state: "loading" };
        paintPanel(p);
        queue.push({ p: p, t: t });
        pump();
      }
      function pump() {
        while (running < 3 && queue.length) {
          var job = queue.shift();
          if (job.t !== D.tok) { continue; }
          running++;
          run(job);
        }
      }
      function run(job) {
        var r = curRange();
        call("gf/panel", { uid: D.uid, panelId: job.p.id, from: r.from, to: r.to, vars: D.vars }, 60000).then(function (d) {
          if (job.t === D.tok) { D.res[job.p.id] = { state: "ok", data: d }; paintPanel(job.p); }
        }).catch(function (e) {
          if (job.t === D.tok) { D.res[job.p.id] = { state: "err", error: e.message || String(e) }; paintPanel(job.p); }
        }).then(function () { running--; pump(); });
      }

      // ───────── 画面板 ─────────
      function paintAll() { allPanels().forEach(paintPanel); }
      function paintPanel(p) {
        var body = $("gb-" + p.id);
        if (!body) return;
        var r = D.res[p.id];
        var ge = $("ge-" + p.id);
        var errs = [];
        if (r && r.state === "err") errs.push(r.error);
        if (r && r.state === "ok" && r.data.errors && r.data.errors.length) errs = errs.concat(r.data.errors);
        if (ge) { ge.hidden = !errs.length; ge.title = errs.join("\n"); ge.innerHTML = errs.length ? "⚠" : ""; }
        if (p.type === "text") { body.innerHTML = textBody(p); return; }
        if (!p.hasQuery) { body.innerHTML = '<div class="gnod">这个面板没有查询</div>'; return; }
        if (!r || r.state === "loading") { body.innerHTML = '<div class="gnod">加载中…</div>'; return; }
        if (r.state === "err") { body.innerHTML = '<div class="gnod bad">' + esc(r.error) + "</div>"; return; }
        var W = body.clientWidth, H = body.clientHeight;
        var d = r.data;
        var hasData = (d.series && d.series.length) || (d.tables && d.tables.length && d.tables.some(function (t) { return t.rows.length; }));
        if (!hasData) { body.innerHTML = errs.length ? '<div class="gnod bad">' + esc(errs[0]) + "</div>" : '<div class="gnod">没有数据</div>'; return; }
        var html;
        var t = p.type;
        if (t === "stat") html = statBody(p, d, W, H);
        else if (t === "gauge") html = gaugeBody(p, d, W, H);
        else if (t === "bargauge") html = barGaugeBody(p, d, W, H);
        else if (t === "table" || t === "table-old") html = tableBody(p, d, W, H);
        else if (t === "piechart") html = pieBody(p, d, W, H);
        else if (d.series.length) html = lineBody(p, d, W, H);
        else html = tableBody(p, d, W, H);
        body.innerHTML = html;
        if (/class="chart"/.test(html)) hover(body, p);
      }

      function textBody(p) {
        var c = String(p.content || "");
        var html;
        if (p.mode === "html") html = esc(c.replace(/<[^>]*>/g, " ").replace(/\s+\n/g, "\n"));
        else {
          html = esc(c).replace(/^### (.*)$/gm, "<h4>$1</h4>").replace(/^## (.*)$/gm, "<h3>$1</h3>").replace(/^# (.*)$/gm, "<h2>$1</h2>").replace(/\*\*([^*]+)\*\*/g, "<b>$1</b>").replace(/`([^`]+)`/g, "<code>$1</code>").replace(/\[([^\]]+)\]\(([^)]+)\)/g, "$1");
        }
        return '<div class="gtext">' + html.replace(/\n/g, "<br>") + "</div>";
      }

      // 把序列 / 表格化成「一个名字 + 一个值」的列表（单值、仪表、饼图共用）
      function reduceItems(p, d) {
        var out = [];
        if (d.series && d.series.length) {
          d.series.forEach(function (s) {
            var st = s.stats || {};
            var v = p.calc === "last" ? (s.points.length ? s.points[s.points.length - 1][1] : null) : p.calc === "mean" ? st.mean : p.calc === "max" ? st.max : p.calc === "min" ? st.min : p.calc === "sum" ? st.sum : p.calc === "first" ? st.first : p.calc === "count" ? st.count : st.last;
            out.push({ name: s.name, v: v, unit: s.unit, spark: s.points });
          });
        } else if (d.tables && d.tables.length) {
          var t = d.tables[0];
          var row = t.rows[t.rows.length - 1] || [];
          var any = false;
          t.cols.forEach(function (c, i) {
            if (c.type === "number") { any = true; out.push({ name: c.name, v: row[i], unit: c.unit }); }
          });
          if (!any) t.cols.forEach(function (c, i) { if (c.type !== "time" && out.length < 1) out.push({ name: c.name, v: null, text: row[i] == null ? "—" : String(row[i]) }); });
        }
        return out;
      }
      function mapped(p, v) {
        var ms = p.mappings || [];
        for (var i = 0; i < ms.length; i++) {
          var m = ms[i];
          if (m.type === "value" && m.options && v != null && m.options[String(v)]) return m.options[String(v)];
          if (m.type === "range" && m.options && v != null && typeof v === "number" && v >= (m.options.from == null ? -Infinity : m.options.from) && v <= (m.options.to == null ? Infinity : m.options.to)) return m.options.result || null;
        }
        return null;
      }
      function valText(p, it) {
        var m = mapped(p, it.v);
        if (m && m.text != null) return { text: String(m.text), color: colorOf(m.color) };
        if (it.text != null) return { text: it.text, color: "" };
        return { text: fmtUnit(it.v, p.unit || it.unit, p.decimals), color: it.v != null ? thColor(p, it.v) : "" };
      }
      function spark(points, color, W, H) {
        var pts = points.filter(function (x) { return x[1] != null; });
        if (pts.length < 2) return "";
        var t0 = pts[0][0], t1 = pts[pts.length - 1][0];
        var lo = Infinity, hi = -Infinity;
        pts.forEach(function (x) { if (x[1] < lo) lo = x[1]; if (x[1] > hi) hi = x[1]; });
        if (hi === lo) hi = lo + 1;
        var line = pts.map(function (x) { return ((x[0] - t0) / (t1 - t0 || 1) * W).toFixed(1) + "," + (H - 2 - (x[1] - lo) / (hi - lo) * (H - 4)).toFixed(1); });
        return '<svg class="spark" viewBox="0 0 ' + W + " " + H + '" preserveAspectRatio="none"><polygon points="0,' + H + " " + line.join(" ") + " " + W + "," + H + '" fill="' + color + '" opacity=".18"/><polyline points="' + line.join(" ") + '" fill="none" stroke="' + color + '" stroke-width="1.5" opacity=".6"/></svg>';
      }
      // 只有一条且叫 Value 的时候不显示名字（和 Grafana 一样）
      function nameOf(it, n) { return n > 1 || (it.name && !/^value$/i.test(it.name) && !/^[A-Z]$/.test(it.name)) ? it.name : ""; }
      function statBody(p, d, W, H) {
        var items = reduceItems(p, d).slice(0, 12);
        if (!items.length) return '<div class="gnod">没有数据</div>';
        var n = items.length;
        var cols = Math.min(n, Math.max(1, Math.floor(W / 140)));
        var rows = Math.ceil(n / cols);
        var tw = W / cols, th = H / rows;
        return '<div class="stat" style="grid-template-columns:repeat(' + cols + ',1fr)">' + items.map(function (it, i) {
          var vt = valText(p, it);
          var color = vt.color || "#5794F2";
          var size = Math.max(16, Math.min(72, Math.floor(Math.min(th * 0.42, tw / Math.max(3, vt.text.length) * 1.5))));
          var bg = p.colorMode === "background" && vt.color;
          return '<div class="st" style="' + (bg ? "background:" + color + "55;" : "") + '">' + (p.graphMode !== "none" && it.spark ? spark(it.spark, color, Math.round(tw), Math.round(th * 0.5)) : "") +
            (nameOf(it, n) ? '<div class="sn" title="' + esc(it.name) + '">' + esc(nameOf(it, n)) + "</div>" : "") + '<div class="sv" style="font-size:' + size + "px;color:" + (bg ? "#fff" : color) + '">' + esc(vt.text) + "</div></div>";
        }).join("") + "</div>";
      }
      function range(p, items) {
        var lo = p.min != null ? p.min : 0;
        var hi = p.max;
        if (hi == null) hi = p.unit === "percent" ? 100 : p.unit === "percentunit" ? 1 : Math.max.apply(null, items.map(function (i) { return i.v || 0; }).concat([1]));
        return [lo, hi];
      }
      function arc(cx, cy, r, a0, a1) {
        var x0 = cx + r * Math.cos(a0), y0 = cy + r * Math.sin(a0), x1 = cx + r * Math.cos(a1), y1 = cy + r * Math.sin(a1);
        return "M" + x0.toFixed(1) + " " + y0.toFixed(1) + " A" + r + " " + r + " 0 " + (a1 - a0 > Math.PI ? 1 : 0) + " 1 " + x1.toFixed(1) + " " + y1.toFixed(1);
      }
      function gaugeBody(p, d, W, H) {
        var items = reduceItems(p, d).slice(0, 8);
        var r0 = range(p, items);
        var n = items.length;
        var cols = Math.min(n, Math.max(1, Math.floor(W / 160)));
        var tw = W / cols, th = H / Math.ceil(n / cols);
        return '<div class="stat" style="grid-template-columns:repeat(' + cols + ',1fr)">' + items.map(function (it) {
          var vt = valText(p, it);
          var color = vt.color || "#5794F2";
          var f = it.v == null ? 0 : Math.max(0, Math.min(1, (it.v - r0[0]) / ((r0[1] - r0[0]) || 1)));
          var R = Math.max(30, Math.min(tw * 0.42, th * 0.7));
          var cx = tw / 2, cy = Math.min(th * 0.72, R + 8);
          return '<div class="st"><svg width="' + tw + '" height="' + th + '" viewBox="0 0 ' + tw + " " + th + '"><path d="' + arc(cx, cy, R, Math.PI, 2 * Math.PI) + '" fill="none" stroke="var(--color-muted)" stroke-width="' + Math.max(8, R * 0.18) + '" stroke-linecap="round"/>' +
            (f > 0 ? '<path d="' + arc(cx, cy, R, Math.PI, Math.PI + f * Math.PI) + '" fill="none" stroke="' + color + '" stroke-width="' + Math.max(8, R * 0.18) + '" stroke-linecap="round"/>' : "") +
            '<text x="' + cx + '" y="' + (cy - 2) + '" text-anchor="middle" font-size="' + Math.max(14, R * 0.38) + '" font-weight="600" fill="' + color + '">' + esc(vt.text) + "</text>" +
            '<text x="' + cx + '" y="' + (cy + 16) + '" text-anchor="middle" font-size="11" fill="var(--color-muted-foreground)">' + esc(nameOf(it, n).slice(0, 30)) + "</text></svg></div>";
        }).join("") + "</div>";
      }
      function barGaugeBody(p, d, W, H) {
        var items = reduceItems(p, d).slice(0, 30);
        var r0 = range(p, items);
        return '<div class="bgs">' + items.map(function (it) {
          var vt = valText(p, it);
          var color = vt.color || "#5794F2";
          var f = it.v == null ? 0 : Math.max(0, Math.min(1, (it.v - r0[0]) / ((r0[1] - r0[0]) || 1)));
          return '<div class="bg"><span class="bn" title="' + esc(it.name) + '">' + esc(it.name) + '</span><span class="bt"><i style="width:' + (f * 100).toFixed(1) + "%;background:" + color + '"></i></span><span class="bv" style="color:' + color + '">' + esc(vt.text) + "</span></div>";
        }).join("") + "</div>";
      }
      function tableBody(p, d) {
        var t = d.tables && d.tables.length ? d.tables[0] : null;
        var cols, rows;
        if (t) {
          cols = t.cols;
          rows = t.rows;
        } else {
          cols = [{ name: "名称", type: "string" }, { name: "最新", type: "number" }, { name: "最小", type: "number" }, { name: "最大", type: "number" }, { name: "平均", type: "number" }];
          rows = d.series.map(function (s) { var st = s.stats || {}; return [s.name, st.last, st.min, st.max, st.mean]; });
        }
        var head = "<tr>" + cols.map(function (c) { return "<th>" + esc(c.name) + "</th>"; }).join("") + "</tr>";
        var body = rows.slice(0, 200).map(function (r) {
          return "<tr>" + r.map(function (v, i) {
            var c = cols[i] || {};
            var m = c.type === "number" ? mapped(p, v) : null;
            var txt = m && m.text != null ? String(m.text) : v == null ? "—" : c.type === "time" ? fmtTime(v, true) : c.type === "number" ? fmtUnit(v, c.unit || p.unit, p.decimals) : String(typeof v === "object" ? JSON.stringify(v) : v);
            return '<td class="' + (c.type === "number" ? "r" : "") + '">' + esc(txt) + "</td>";
          }).join("") + "</tr>";
        }).join("");
        return '<div class="gtbl"><table><thead>' + head + "</thead><tbody>" + body + "</tbody></table></div>";
      }
      function pieBody(p, d, W, H) {
        var items = reduceItems(p, d).filter(function (i) { return i.v != null && i.v > 0; }).slice(0, 20);
        if (!items.length) return '<div class="gnod">没有数据</div>';
        var total = items.reduce(function (s, i) { return s + i.v; }, 0);
        var R = Math.max(30, Math.min(H, W * 0.55) / 2 - 6);
        var cx = R + 8, cy = H / 2;
        var a = -Math.PI / 2;
        var segs = items.map(function (it, i) {
          var f = it.v / total;
          var a1 = a + f * 2 * Math.PI;
          var path = f > 0.9999 ? '<circle cx="' + cx + '" cy="' + cy + '" r="' + R * 0.75 + '" fill="none" stroke="' + PAL[i % PAL.length] + '" stroke-width="' + R * 0.5 + '"/>' : '<path d="' + arc(cx, cy, R * 0.75, a, a1) + '" fill="none" stroke="' + PAL[i % PAL.length] + '" stroke-width="' + R * 0.5 + '"><title>' + esc(it.name + " " + fmtUnit(it.v, p.unit || it.unit, p.decimals)) + "</title></path>";
          a = a1;
          return path;
        }).join("");
        var leg = items.map(function (it, i) { return '<div class="lg"><i style="background:' + PAL[i % PAL.length] + '"></i><span title="' + esc(it.name) + '">' + esc(it.name) + "</span><b>" + esc(fmtUnit(it.v, p.unit || it.unit, p.decimals)) + "</b></div>"; }).join("");
        return '<div class="pie"><svg width="' + (R * 2 + 16) + '" height="' + H + '">' + segs + '</svg><div class="pleg">' + leg + "</div></div>";
      }

      // 折线 / 柱 / 点 + 图例 + 悬停提示
      var models = {};
      function lineBody(p, d, W, H) {
        var ser = d.series.filter(function (s) { return s.points.length; });
        if (!ser.length) return '<div class="gnod">没有数据</div>';
        var perRow = Math.max(1, Math.floor(W / 190));
        var legRows = p.legend ? Math.min(3, Math.ceil(Math.min(ser.length, perRow * 3) / perRow)) : 0;
        var legH = legRows ? legRows * 20 + 6 : 0;
        var CH = Math.max(50, H - legH);
        var L = 8, R = 10, T = 8, B = 20;
        var t0 = Infinity, t1 = -Infinity, lo = Infinity, hi = -Infinity;
        var stacked = p.stack && ser.length > 1 && ser.every(function (s) { return s.points.length === ser[0].points.length; });
        var tops;
        if (stacked) {
          tops = [];
          ser.forEach(function (s, si) { tops[si] = s.points.map(function (pt, i) { return (pt[1] || 0) + (si ? tops[si - 1][i] : 0); }); });
        } else tops = ser.map(function (s) { return s.points.map(function (pt) { return pt[1]; }); });
        ser.forEach(function (s) { s.points.forEach(function (pt) { if (pt[0] < t0) t0 = pt[0]; if (pt[0] > t1) t1 = pt[0]; }); });
        tops.forEach(function (arr) { arr.forEach(function (v) { if (v != null) { if (v < lo) lo = v; if (v > hi) hi = v; } }); });
        if (!isFinite(lo)) return '<div class="gnod">没有数据</div>';
        if (p.min != null) lo = Math.min(lo, p.min);
        var pad = (hi - lo) * 0.08 || Math.abs(hi) * 0.1 || 1;
        var ylo = p.min != null ? p.min : (lo >= 0 ? Math.max(0, lo - pad) : lo - pad);
        var yhi = p.max != null ? p.max : hi + pad;
        if (p.drawStyle === "bars" || stacked || (p.fillOpacity > 0 && lo >= 0)) ylo = Math.min(ylo, lo >= 0 ? 0 : ylo);
        var ticks = niceTicks(ylo, yhi, Math.max(2, Math.floor(CH / 40)));
        ylo = Math.min(ylo, ticks[0]);
        yhi = Math.max(yhi, ticks[ticks.length - 1]);
        var labels = ticks.map(function (v) { return fmtUnit(v, p.unit, p.decimals); });
        L = Math.max(36, Math.min(90, Math.max.apply(null, labels.map(function (s) { return s.length; })) * 6.2 + 12));
        var pw = W - L - R, ph = CH - T - B;
        var X = function (t) { return L + (t - t0) / ((t1 - t0) || 1) * pw; };
        var Y = function (v) { return T + (1 - (v - ylo) / ((yhi - ylo) || 1)) * ph; };
        var g = "";
        ticks.forEach(function (v, i) {
          var y = Y(v);
          g += '<line x1="' + L + '" x2="' + (W - R) + '" y1="' + y.toFixed(1) + '" y2="' + y.toFixed(1) + '" stroke="currentColor" opacity=".1"/><text x="' + (L - 6) + '" y="' + (y + 3).toFixed(1) + '" text-anchor="end">' + esc(labels[i]) + "</text>";
        });
        var nx = Math.max(2, Math.floor(pw / 90));
        var withDate = t1 - t0 > 2 * 86400000;
        for (var i = 0; i <= nx; i++) {
          var t = t0 + (t1 - t0) * i / nx;
          g += '<text x="' + X(t).toFixed(1) + '" y="' + (CH - 5) + '" text-anchor="' + (i === 0 ? "start" : i === nx ? "end" : "middle") + '">' + fmtTime(t, withDate) + "</text>";
        }
        var bars = p.drawStyle === "bars";
        var points = p.drawStyle === "points";
        ser.forEach(function (s, si) {
          var col = PAL[si % PAL.length];
          var arr = tops[si];
          var run = [];
          var segs = [];
          s.points.forEach(function (pt, i) {
            if (arr[i] == null) { if (run.length) segs.push(run); run = []; return; }
            run.push([X(pt[0]), Y(arr[i]), i]);
          });
          if (run.length) segs.push(run);
          if (bars) {
            var bw = Math.max(1, Math.min(24, pw / s.points.length * 0.8));
            segs.forEach(function (sg) { sg.forEach(function (pt) { var y0 = Y(stacked && si ? tops[si - 1][pt[2]] : Math.max(ylo, 0)); g += '<rect x="' + (pt[0] - bw / 2).toFixed(1) + '" y="' + Math.min(pt[1], y0).toFixed(1) + '" width="' + bw.toFixed(1) + '" height="' + Math.max(0.5, Math.abs(y0 - pt[1])).toFixed(1) + '" fill="' + col + '" opacity=".85"/>'; }); });
          } else if (points) {
            segs.forEach(function (sg) { sg.forEach(function (pt) { g += '<circle cx="' + pt[0].toFixed(1) + '" cy="' + pt[1].toFixed(1) + '" r="2" fill="' + col + '"/>'; }); });
          } else {
            segs.forEach(function (sg) {
              var line = sg.map(function (pt) { return pt[0].toFixed(1) + "," + pt[1].toFixed(1); }).join(" ");
              if (p.fillOpacity > 0 || stacked) {
                var floor = stacked && si ? null : Y(Math.max(ylo, 0));
                var back = floor != null ? [sg[sg.length - 1][0].toFixed(1) + "," + floor.toFixed(1), sg[0][0].toFixed(1) + "," + floor.toFixed(1)].join(" ") : sg.slice().reverse().map(function (pt) { return pt[0].toFixed(1) + "," + Y(tops[si - 1][pt[2]]).toFixed(1); }).join(" ");
                g += '<polygon points="' + line + " " + back + '" fill="' + col + '" opacity="' + (stacked ? 0.35 : Math.min(0.6, (p.fillOpacity || 10) / 100)) + '"/>';
              }
              if (sg.length === 1) g += '<circle cx="' + sg[0][0].toFixed(1) + '" cy="' + sg[0][1].toFixed(1) + '" r="2.5" fill="' + col + '"/>';
              else g += '<polyline points="' + line + '" fill="none" stroke="' + col + '" stroke-width="1.5" stroke-linejoin="round"/>';
            });
          }
        });
        g += '<line class="xh" x1="0" x2="0" y1="' + T + '" y2="' + (CH - B) + '" stroke="currentColor" opacity=".4" visibility="hidden"/><rect class="hit" x="' + L + '" y="' + T + '" width="' + pw + '" height="' + ph + '" fill="transparent"/>';
        models[p.id] = { ser: ser, L: L, pw: pw, t0: t0, t1: t1, p: p, W: W };
        var leg = "";
        if (legRows) {
          leg = '<div class="leg">' + ser.slice(0, perRow * legRows).map(function (s, si) {
            return '<span class="lg"><i style="background:' + PAL[si % PAL.length] + '"></i><span class="ln" title="' + esc(s.name) + '">' + esc(s.name) + "</span>" + (ser.length <= 6 ? '<b>' + esc(fmtUnit(s.stats.last, p.unit || s.unit, p.decimals)) + "</b>" : "") + "</span>";
          }).join("") + (ser.length > perRow * legRows ? '<span class="hint">… 还有 ' + (ser.length - perRow * legRows) + " 条</span>" : "") + "</div>";
        }
        return '<div class="chartw"><svg class="chart" width="' + W + '" height="' + CH + '" viewBox="0 0 ' + W + " " + CH + '">' + g + '</svg><div class="tip" hidden></div></div>' + leg;
      }
      function hover(body, p) {
        var m = models[p.id];
        var svg = body.querySelector("svg.chart");
        var tip = body.querySelector(".tip");
        if (!m || !svg || !tip) return;
        var hit = svg.querySelector(".hit");
        var xh = svg.querySelector(".xh");
        hit.onmouseleave = function () { tip.hidden = true; xh.setAttribute("visibility", "hidden"); };
        hit.onmousemove = function (e) {
          var rc = svg.getBoundingClientRect();
          var x = e.clientX - rc.left;
          var t = m.t0 + (x - m.L) / (m.pw || 1) * (m.t1 - m.t0);
          xh.setAttribute("x1", x); xh.setAttribute("x2", x); xh.setAttribute("visibility", "visible");
          var rows = m.ser.map(function (s, si) {
            var best = null;
            for (var i = 0; i < s.points.length; i++) if (s.points[i][1] != null && (best == null || Math.abs(s.points[i][0] - t) < Math.abs(best[0] - t))) best = s.points[i];
            return best ? { n: s.name, v: best[1], c: PAL[si % PAL.length], t: best[0], u: s.unit } : null;
          }).filter(Boolean).sort(function (a, b) { return b.v - a.v; }).slice(0, 12);
          if (!rows.length) { tip.hidden = true; return; }
          tip.innerHTML = '<div class="tt">' + fmtTime(rows[0].t, true) + "</div>" + rows.map(function (r) { return '<div><i style="background:' + r.c + '"></i>' + esc(r.n) + " <b>" + esc(fmtUnit(r.v, p.unit || r.u, p.decimals)) + "</b></div>"; }).join("");
          tip.hidden = false;
          var wrap = tip.parentNode.getBoundingClientRect();
          var left = x + 14;
          if (left + tip.offsetWidth > wrap.width) left = x - tip.offsetWidth - 14;
          tip.style.left = Math.max(0, left) + "px";
          tip.style.top = Math.max(0, Math.min(e.clientY - rc.top, wrap.height - tip.offsetHeight)) + "px";
        };
      }

      // ───────── 对外 ─────────
      function openDash(uid) {
        D.uid = uid;
        D.view = null;
        D.range = null;
        D.vars = {};
        D.rowsClosed = {};
        D.res = {};
        queue = [];
        var t = ++D.tok;
        $("view").innerHTML = '<div class="hint pad">加载仪表盘…</div>';
        call("gf/dash/view", { uid: uid, vars: D.vars }).then(function (v) {
          if (t !== D.tok) return;
          D.view = v;
          renderView();
        }).catch(function (e) { if (t === D.tok) $("view").innerHTML = '<button class="dbx-btn" data-act="back" type="button">← 返回</button><div class="warn pad">' + esc(e.message || String(e)) + "</div>"; });
      }
      function render() {
        if (D.view) { D.tok++; renderView(); } else renderList();
      }
      function click(act, el) {
        if (act === "tg-folder") { var u = el.getAttribute("data-uid"); D.open[u] = !D.open[u]; paintList(); return true; }
        if (act === "open-dash") { openDash(el.getAttribute("data-uid")); return true; }
        if (act === "vmode") { D.mode = el.getAttribute("data-m"); renderList(); return true; }
        if (act === "reload-tree") { D.tree = null; renderList(); return true; }
        if (act === "back") { D.view = null; D.tok++; D.res = {}; renderList(); return true; }
        if (act === "reload-panels") { reloadPanels(); return true; }
        if (act === "tg-row") { var ri = Number(el.getAttribute("data-ri")); var row = D.view.rows[ri]; var cur = D.rowsClosed[ri] != null ? D.rowsClosed[ri] : row.collapsed; D.rowsClosed[ri] = !cur; D.tok++; renderView(); return true; }
        return false;
      }
      var rz;
      window.addEventListener("resize", function () {
        clearTimeout(rz);
        rz = setTimeout(function () { if (D.view && document.querySelector(".gpanel")) paintAll(); }, 200);
      });
      return {
        render: render,
        click: click,
        reset: function () { D.tree = null; D.view = null; D.res = {}; D.tok++; },
        reload: function () { if (D.view) reloadPanels(); else { D.tree = null; renderList(); } },
        active: function () { return !!D.view; },
      };
    },
  };
})();
