(function () {
  "use strict";
  const api = window.dbxPlugin;
  const $ = id => document.getElementById(id);
  const esc = s => String(s == null ? "" : s).replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  const call = (m, p, ms) => api.invoke(m, p || {}, { timeoutMs: ms || 60000 });
  const pad = n => (n < 10 ? "0" : "") + n;
  const when = t => { if (!t) return "—"; const d = new Date(t); return d.getFullYear() + "-" + pad(d.getMonth() + 1) + "-" + pad(d.getDate()) + " " + pad(d.getHours()) + ":" + pad(d.getMinutes()); };
  const ms = v => (v == null ? "—" : v >= 1000 ? (v / 1000).toFixed(v >= 10000 ? 0 : 1) + " s" : Math.round(v) + " ms");
  /** 文字里的 `代码` 转成 <code>，换行保留 */
  const fmt = s => esc(s).replace(/`([^`]+)`/g, "<code>$1</code>").replace(/\n/g, "<br>");

  const DIM_ORDER = ["availability", "errors", "performance", "resources", "dependencies", "config", "code", "observability"];
  const SEV = { critical: "严重", warn: "警告", info: "建议" };
  const WK = { endpoint: "接口", code: "代码", config: "配置", sql: "SQL", instance: "实例", trace: "链路", metric: "指标" };
  const GRADE_CLS = { 健康: "g-ok", 良好: "g-good", 需关注: "g-attn", 不健康: "g-bad", 无数据: "g-none" };
  const gradeColor = { 健康: "var(--ok)", 良好: "var(--good)", 需关注: "var(--attn)", 不健康: "var(--bad)" };
  const STEP_ICON = { pending: "", running: "", ok: "✓", fail: "!", skip: "–" };

  const S = {
    tab: "over", targets: [], cur: "", report: null, history: [], job: null, poll: 0,
    f: { dim: "", sev: "", kind: "", q: "" }, open: new Set(), snip: new Set(), form: null, ftest: {}, loading: true,
    services: { items: [], skipped: [], repoCount: 0, source: "" }, defaults: null, remote: { items: [], errors: [], sources: {}, loaded: false, loading: false }, dtres: {},
    pop: false, pq: "", hl: 0, runs: [], viewAt: null, html: "", htmlName: "", viewRep: null,
  };
  const curT = () => S.targets.find(t => t.id === S.cur) || null;

  let toastTimer = 0;
  function toast(msg) {
    let t = $("toast");
    if (!t) { t = document.createElement("div"); t.id = "toast"; t.className = "toast"; document.body.appendChild(t); }
    t.textContent = msg; t.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => { t.hidden = true; }, 2600);
  }
  function confirmBox(title, text, ok, onOk) {
    const m = document.createElement("div");
    m.className = "mask";
    m.innerHTML = '<div class="dlg"><h3>' + esc(title) + '</h3><div class="db">' + text + '</div><div class="df"><button class="dbx-btn danger" id="dok" type="button">' + esc(ok) + '</button><button class="dbx-btn" id="dno" type="button">取消</button></div></div>';
    document.body.appendChild(m);
    m.querySelector("#dno").onclick = () => m.remove();
    m.querySelector("#dok").onclick = async () => { m.remove(); try { await onOk(); } catch (e) { toast((e && e.message) || String(e)); } };
  }

  // ───────── 加载 ─────────
  async function loadTargets(keep) {
    const r = await call("sh/targets");
    S.targets = r.targets;
    S.defaults = r.defaults;
    if (!S.targets.some(t => t.id === S.cur)) S.cur = (S.targets[0] || {}).id || "";
    if (keep !== false) await loadLast();
  }
  async function loadServices(refresh) {
    try { S.services = await call("sh/services", { refresh: !!refresh }); } catch (e) { toast(e.message || String(e)); }
  }
  /** 同步 SkyWalking / SLS 里的服务：后台取，不挡界面；取回来刷新下拉 */
  function loadRemote(refresh) {
    S.remote.loading = true;
    if (S.pop) renderSwitcher();
    return call("sh/remote", { refresh: !!refresh }, 90000).then(r => { S.remote = { ...r, loaded: true, loading: false }; }).catch(e => { S.remote = { items: [], errors: [{ src: "all", message: (e && e.message) || String(e) }], sources: {}, loaded: true, loading: false }; }).then(() => { if (S.pop) renderSwitcher(); });
  }
  async function loadLast() {
    S.report = null; S.history = []; S.runs = []; S.html = ""; S.viewAt = null; S.viewRep = null;
    if (S.cur) {
      try { const r = await call("sh/last", { id: S.cur }); S.report = r.report; S.history = r.history; } catch (e) { toast(e.message); }
      if (S.report) try { S.runs = (await call("sh/runs", { id: S.cur })).runs; } catch {}
    }
  }
  /** 检查报告：取 HTML（viewAt 为空 = 最新一次） */
  async function loadHtml() {
    if (!S.report) { S.html = ""; return; }
    try {
      const r = await call("sh/html", { id: S.cur, at: S.viewAt || undefined, withReport: true });
      S.html = r.html; S.htmlName = r.filename; S.viewRep = r.report || S.report;
    } catch (e) { S.html = ""; toast(e.message || String(e)); }
  }
  async function boot() {
    try {
      await loadTargets();
      await loadServices(false);
      if (!S.targets.length && !S.services.items.length) S.tab = "targets";
    } catch (e) { $("view").innerHTML = '<div class="errt">' + esc(e.message || e) + "</div>"; return; }
    S.loading = false;
    render();
    loadRemote(false);
  }

  // ───────── 检查 ─────────
  async function startRun() {
    if (!S.cur) { openPop(); return toast("先在左上角选一个服务"); }
    if (S.job && S.job.state === "running") return;
    try {
      const { jobId } = await call("sh/run", { id: S.cur });
      S.job = { id: jobId, state: "running", steps: [], elapsed: 0 };
      if (S.tab === "targets") S.form = null;
      S.tab = "over";
      render();
      poll();
    } catch (e) { toast(e.message || String(e)); }
  }
  function poll() {
    clearTimeout(S.poll);
    S.poll = setTimeout(async () => {
      if (!S.job) return;
      try {
        const j = await call("sh/job", { jobId: S.job.id });
        S.job = { ...j, id: S.job.id };
        if (j.state === "done") {
          S.report = j.report; S.history = j.history || S.history; S.f = { dim: "", sev: "", kind: "", q: "" }; S.open = new Set();
          S.viewAt = null; S.job = null;
          try { S.runs = (await call("sh/runs", { id: S.cur })).runs; } catch {}
          await loadHtml();
          loadTargets(false).then(() => renderSwitcher()).catch(() => {});
          S.tab = "report"; // 检查完直接看报告
          toast("检查完成，报告已生成" + (S.report.files && S.report.files.html ? "：" + S.report.files.html : ""));
          return render();
        }
        if (j.state === "error") toast("检查失败：" + j.error);
        render(true);
        if (j.state === "running") poll();
      } catch (e) { S.job = { ...S.job, state: "error", error: e.message || String(e) }; render(); }
    }, 500);
  }
  async function copyText(text, okMsg) {
    try { await navigator.clipboard.writeText(text); } catch {
      const ta = document.createElement("textarea"); ta.value = text; document.body.appendChild(ta); ta.select(); document.execCommand("copy"); ta.remove();
    }
    toast(okMsg);
  }
  async function copyReport() {
    try {
      const { text } = await call("sh/markdown", { id: S.cur, at: S.viewAt || undefined });
      await copyText(text, "报告已复制（Markdown，可以直接贴到文档 / 工单）");
    } catch (e) { toast(e.message || String(e)); }
  }
  function downloadHtml() {
    if (!S.html) return;
    try {
      const a = document.createElement("a");
      a.href = URL.createObjectURL(new Blob([S.html], { type: "text/html;charset=utf-8" }));
      a.download = S.htmlName || "service-health-report.html";
      document.body.appendChild(a); a.click(); a.remove();
      toast("已开始下载；如果没反应，用「复制文件路径」去报告目录里找已保存的文件");
    } catch (e) { toast("下载没成功：" + (e.message || e)); }
  }
  function printReport() {
    try { const f = $("rptframe"); f.contentWindow.focus(); f.contentWindow.print(); } catch { toast("这里不能直接打印：先下载 HTML 再用浏览器打开打印"); }
  }

  // ───────── 服务切换（可搜索）─────────
  const scoreCls = s => (s == null ? "g-none" : s >= 90 ? "g-ok" : s >= 75 ? "g-good" : s >= 60 ? "g-attn" : "g-bad");
  /** 列表：已配置的目标 + 代码仓库里还没建过目标的服务；按关键字过滤 */
  function popItems() {
    const q = S.pq.trim().toLowerCase();
    const hit = (...a) => !q || a.some(x => String(x || "").toLowerCase().includes(q));
    const have = S.targets.filter(t => hit(t.name, t.service, t.repo)).map(t => ({ kind: "t", id: t.id, label: t.name, repo: t.repo || "", last: t.last }));
    const repo = S.services.items.filter(i => !i.targetId && hit(i.service, i.repo)).map(i => ({ kind: "r", key: i.key, label: i.service, repo: i.repo }));
    // SkyWalking / SLS 里的服务：已经有目标的、代码仓库里已列出的不重复显示
    const taken = new Set([...S.services.items.map(i => i.service.toLowerCase()), ...S.targets.flatMap(t => [t.name, t.service]).map(x => String(x || "").toLowerCase())]);
    const FROM = { sw: "SkyWalking", log: "SLS" };
    const remote = (S.remote.items || []).filter(i => !i.targetId && !taken.has(i.service.toLowerCase()) && hit(i.service)).map(i => ({ kind: "s", key: i.service, label: i.service, from: i.from.map(x => FROM[x] || x).join(" + ") }));
    return { have, repo, remote, all: [...have, ...repo, ...remote] };
  }
  function renderSwitcher() {
    const t = curT();
    $("svcname").textContent = t ? t.name : "选择服务";
    if (!S.pop) return;
    const { have, repo, remote, all } = popItems();
    if (S.hl >= all.length) S.hl = Math.max(0, all.length - 1);
    let idx = 0;
    const row = it => {
      const i = idx++;
      return '<button type="button" class="pit' + (i === S.hl ? " hl" : "") + (it.kind === "t" && it.id === S.cur ? " cur" : "") + '" data-i="' + i + '" data-kind="' + it.kind + '" data-id="' + esc(it.id || it.key) + '"><span class="nm" title="' + esc(it.label) + '">' + esc(it.label) + "</span>" + (it.repo ? '<span class="rp" title="仓库 ' + esc(it.repo) + '">' + esc(it.repo) + "</span>" : "") + (it.from ? '<span class="rp" title="来自 ' + esc(it.from) + '">' + esc(it.from) + "</span>" : "") + (it.kind === "t" ? (it.last ? '<span class="sc ' + scoreCls(it.last.score) + '" title="最近一次 ' + when(it.last.at) + '">' + it.last.score + "</span>" : '<span class="nw">没检查过</span>') : '<span class="nw">未配置</span>') + "</button>";
    };
    let h = "";
    if (have.length) h += '<div class="pgrp">已配置的服务（' + have.length + "）</div>" + have.map(row).join("");
    if (repo.length) h += '<div class="pgrp">代码仓库里的服务（' + repo.length + "）· 选中后自动建立检查目标</div>" + repo.map(row).join("");
    if (remote.length) h += '<div class="pgrp">SkyWalking / SLS 里的服务（' + remote.length + "）· 选中后自动建立检查目标</div>" + remote.map(row).join("");
    if (!h) h = '<div class="pempty">' + (S.services.repoCount || S.targets.length ? "没有符合“" + esc(S.pq) + "”的服务" : "M-Harness 里还没有登记代码仓库，也没有手动添加的目标") + "</div>";
    $("plist").innerHTML = h;
    const sk = S.services.skipped || [];
    const rs = S.remote.sources || {};
    const rerr = (S.remote.errors || []).map(e => (e.src === "sw" ? "SkyWalking" : e.src === "log" ? "SLS" : "同步") + "：" + e.message);
    $("pinfo").textContent = (S.services.repoCount ? S.services.repoCount + " 个已登记仓库" : "没有已登记的仓库") + (sk.length ? "，跳过 " + sk.length + " 个" : "") + (S.remote.loading ? " · 正在同步 SkyWalking / SLS…" : rs.sw || rs.log ? " · 已同步 " + [rs.sw && "SkyWalking", rs.log && "SLS"].filter(Boolean).join(" / ") + " " + (S.remote.items || []).length + " 个服务" : " · 没配 SkyWalking / SLS，没法同步") + (rerr.length ? "（有失败，鼠标放这里看原因）" : "");
    $("pinfo").title = sk.map(s => s.repo + "：" + s.why).concat(rerr).join("\n");
    const cur = $("plist").querySelector(".hl");
    if (cur) cur.scrollIntoView({ block: "nearest" });
  }
  function openPop() {
    S.pop = true; S.pq = ""; S.hl = 0;
    $("pop").hidden = false; $("svcq").value = "";
    renderSwitcher();
    $("svcq").focus();
  }
  function closePop() { S.pop = false; $("pop").hidden = true; }
  async function choose(kind, id) {
    closePop();
    try {
      if (kind === "s") {
        const r = await call("sh/adoptRemote", { service: id });
        await loadTargets(false);
        (S.remote.items || []).forEach(i => { if (i.service === id) i.targetId = r.target.id; });
        S.cur = r.target.id;
        toast(r.created ? "已为 " + r.target.name + " 建立检查目标" + (r.target.code && r.target.code.dir ? "（代码目录：" + r.target.code.dir + "）" : "（没找到对应的代码仓库，只检查线上数据）") : "已切换");
      } else if (kind === "r") {
        const r = await call("sh/adopt", { key: id });
        await loadTargets(false);
        await loadServices(false);
        S.cur = r.target.id;
        toast(r.created ? "已为 " + r.target.name + " 建立检查目标（代码目录：" + r.target.code.dir + "）" : "已切换");
      } else S.cur = id;
      S.job = null; S.open = new Set();
      await loadLast();
      if (S.tab === "targets") S.form = null;
      if (S.tab === "report") await loadHtml();
      render();
    } catch (e) { toast(e.message || String(e)); }
  }

  // ───────── 渲染：框架 ─────────
  function render(soft) {
    renderSwitcher();
    const r = S.report;
    $("chip").textContent = S.job && S.job.state === "running" ? "检查中…" : r ? "检查于 " + when(r.at) + " · 用时 " + (r.ms / 1000).toFixed(1) + " 秒" : "还没检查";
    document.querySelectorAll("#tabs button").forEach(b => b.classList.toggle("on", b.dataset.t === S.tab));
    const n = r ? r.findings.length : 0;
    const c = $("cnt-find");
    c.textContent = n ? String(n) : "";
    c.className = "cnt" + (r && r.counts.critical ? " bad" : "");
    $("run").disabled = !!(S.job && S.job.state === "running");
    $("run").textContent = S.job && S.job.state === "running" ? "检查中…" : r ? "重新检查" : "开始检查";
    if (soft && S.tab === "targets") return; // 正在填表单时，后台刷新进度不要把填的内容冲掉
    const v = $("view");
    const y = v.scrollTop;
    v.innerHTML = S.tab === "over" ? viewOver() : S.tab === "report" ? viewReport() : S.tab === "find" ? viewFind() : S.tab === "checks" ? viewChecks() : viewTargets();
    if (S.tab === "report" && S.html && $("rptframe")) {
      const fr = $("rptframe");
      fr.srcdoc = S.html;
      // 报告里的「#f3」锚点在 srcdoc 页面里会跳到空白页：自己接管，滚到对应位置
      fr.onload = () => {
        try {
          const d = fr.contentDocument;
          d.addEventListener("click", e => {
            const a = e.target && e.target.closest && e.target.closest("a[href^=\"#\"]");
            if (!a) return;
            e.preventDefault();
            const el = d.getElementById(decodeURIComponent(a.getAttribute("href").slice(1)));
            if (el) el.scrollIntoView({ block: "start" });
          });
        } catch {}
      };
    }
    v.scrollTop = S.tab === "report" ? 0 : y;
    if (S.tab === "targets") paintDefaultsTests();
  }
  /** 公共设置里已经有连接信息的（自己填的 / 从已装插件读到的），进来就自动测一遍，在「测试连接」旁边直接显示连上没有 */
  function paintDefaultsTests() {
    const d = S.defaults;
    if (!d || !$("dform")) return;
    const ins = d.installed || {};
    const useIns = d.useInstalled !== false;
    const l = d.log || {};
    const fixed = x => x && !/\{service\}/.test(x);
    const want = [];
    if (d.sw.url || (useIns && ins.sw)) want.push("sw");
    if (d.nacos.url || (useIns && ins.nacos)) want.push("nacos");
    if (l.endpoint && l.hasAccessKeySecret && l.accessKeyId && fixed(l.project) && fixed(l.logstore)) want.push("log");
    if (l.endpoint && l.accessKeyId && l.hasAccessKeySecret) linkLogs("d-log", false, false);
    for (const w of want) {
      const out = $("dtr-" + w);
      if (!out) continue;
      const show = r => { const o = $("dtr-" + w); if (!o) return; o.className = "tres " + (r.ok ? "ok" : "bad"); o.textContent = (r.ok ? "✓ 连接成功：" : "✗ ") + r.message + "（" + r.ms + " ms）"; };
      if (S.dtres[w]) { show(S.dtres[w]); continue; }
      if (S.dtres["_busy" + w]) continue;
      S.dtres["_busy" + w] = true;
      out.className = "tres"; out.textContent = "测试中…";
      call("sh/test", { target: readDefaults(), which: w, useDefaults: true }, 60000)
        .then(r => { S.dtres[w] = r; show(r); })
        .catch(e => show({ ok: false, message: (e && e.message) || String(e), ms: 0 }))
        .then(() => { delete S.dtres["_busy" + w]; });
    }
  }

  // ───────── 总览 ─────────
  function ring(score, grade) {
    const R = 56, C = 2 * Math.PI * R;
    const off = score == null ? C : C * (1 - score / 100);
    return '<div class="ring"><svg viewBox="0 0 132 132"><circle class="bg" cx="66" cy="66" r="' + R + '" fill="none" stroke-width="10"/><circle class="fg" cx="66" cy="66" r="' + R + '" fill="none" stroke-width="10" stroke="' + (gradeColor[grade] || "var(--color-muted-foreground)") + '" stroke-dasharray="' + C.toFixed(1) + '" stroke-dashoffset="' + off.toFixed(1) + '"/></svg><div class="num ' + (GRADE_CLS[grade] || "") + '"><b>' + (score == null ? "—" : score) + "</b><span>" + esc(grade) + "</span></div></div>";
  }
  function kpi(label, val, unit, cls) { return '<div class="kpi ' + (cls || "") + '"><span>' + esc(label) + "</span><b>" + val + (unit ? "<small>" + unit + "</small>" : "") + "</b></div>"; }
  function kpis(f) {
    const k = [];
    if (f.status) k.push(kpi("服务状态", esc(f.status === "UNREACHABLE" ? "连不上" : f.status), "", f.status === "UP" ? "ok" : "bad"));
    if (f.instances) k.push(kpi("健康实例", f.instances.healthy + " / " + f.instances.total, "", f.instances.healthy < f.instances.total ? "warn" : "ok"));
    if (f.sla != null) k.push(kpi("成功率", f.sla.toFixed(2), "%", f.sla < 95 ? "bad" : f.sla < 99 ? "warn" : "ok"));
    if (f.resp != null) k.push(kpi("平均响应", ms(f.resp), "", f.resp > 1000 ? "bad" : f.resp > 500 ? "warn" : "ok"));
    if (f.p99 != null) k.push(kpi("P99", ms(f.p99), "", f.p99 > 8000 ? "bad" : f.p99 > 3000 ? "warn" : ""));
    if (f.cpm != null) k.push(kpi("吞吐", f.cpm >= 10 ? Math.round(f.cpm) : f.cpm.toFixed(1), "次/分"));
    if (f.heapPct != null) k.push(kpi("堆内存", f.heapPct, "%", f.heapPct >= 92 ? "bad" : f.heapPct >= 85 ? "warn" : "ok"));
    if (f.cpu != null) k.push(kpi("CPU", f.cpu, "%", f.cpu >= 95 ? "bad" : f.cpu >= 80 ? "warn" : "ok"));
    if (f.healthMs != null) k.push(kpi("健康检查耗时", f.healthMs, "ms", f.healthMs > 2000 ? "bad" : f.healthMs > 500 ? "warn" : ""));
    return k.join("");
  }
  function spark(h) {
    if (!h || h.length < 2) return '<div class="hint">再检查几次，这里会显示分数趋势。</div>';
    const W = 400, H = 90, px = 14, py = 12;
    const pts = h.slice(-20).map((x, i, a) => [px + (i * (W - 2 * px)) / (a.length - 1), py + ((100 - (x.score == null ? 0 : x.score)) * (H - 2 * py)) / 100, x]);
    const line = pts.map(p => p[0].toFixed(1) + "," + p[1].toFixed(1)).join(" ");
    const area = "M" + pts[0][0] + "," + (H - py) + " L" + line.replace(/ /g, " L") + " L" + pts[pts.length - 1][0] + "," + (H - py) + " Z";
    const last = pts[pts.length - 1];
    return '<svg class="spark" viewBox="0 0 ' + W + " " + H + '" preserveAspectRatio="none"><line class="gl" x1="' + px + '" x2="' + (W - px) + '" y1="' + (py + (H - 2 * py) * 0.1) + '" y2="' + (py + (H - 2 * py) * 0.1) + '"/><path class="ar" d="' + area + '"/><polyline class="ln" points="' + line + '"/>' + pts.map(p => '<circle cx="' + p[0].toFixed(1) + '" cy="' + p[1].toFixed(1) + '" r="' + (p === last ? 4 : 2.5) + '"><title>' + when(p[2].at) + "  " + p[2].score + "（" + esc(p[2].grade) + "）</title></circle>").join("") + "</svg>";
  }
  function viewOver() {
    if (S.job && S.job.state !== "done") return viewProgress();
    const t = curT();
    if (!t) return '<div class="empty"><b>还没有选服务</b>点左上角的服务名，从你登记的代码仓库里选一个（可搜索），再点「开始检查」。</div>';
    const r = S.report;
    if (!r) return '<div class="empty"><b>' + esc(t.name) + " 还没有检查过</b>点右上角「开始检查」，大约需要 10~60 秒。<br>已接入：" + srcNames(t.sources) + "</div>";
    const c = r.counts;
    let h = '<div class="card hero">' + ring(r.score, r.grade) + '<div class="side"><div class="title">' + esc(r.name) + (r.service && r.service !== r.name ? ' <span class="hint">· ' + esc(r.service) + "</span>" : "") + '</div><div class="pills"><span class="pill crit">严重 ' + c.critical + '</span><span class="pill warn">警告 ' + c.warn + '</span><span class="pill info">建议 ' + c.info + '</span><span class="pill opt">其中优化点 ' + c.optimize + '</span><span class="pill pass">通过 ' + c.passed + " / " + c.checks + " 项</span></div>" +
      (r.capped ? '<div class="hint">存在严重问题，总分已封顶（有严重问题时不会显示“健康”）。</div>' : "") + '<div class="kpis">' + kpis(r.facts) + "</div></div></div>";
    if (r.partial) h += '<div class="card note"><b>' + (r.partial.failed && r.partial.failed.length ? "有 " + r.partial.failed.length + " 个数据源没连上，分数不完整" : r.partial.staticOnly ? "只做了静态扫描" : "只检查了 " + r.partial.scored + " / " + r.partial.total + " 个维度") + "</b>　" + esc(r.partial.note) + ' <button type="button" class="lnk" data-act="totab" data-t="targets">去接入数据源</button></div>';
    h += '<div class="dims">' + r.dims.map(dimCard).join("") + "</div>";
    const top = r.findings.slice(0, 5);
    h += '<div class="two"><div class="card"><h3>最需要先处理的</h3>' + (top.length ? '<div class="top5">' + top.map(f => '<button type="button" data-act="goto" data-id="' + esc(f.id) + '"><span class="tag ' + f.sev + '">' + SEV[f.sev] + '</span><span class="t">' + esc(f.title) + '</span><span class="tag">' + esc(dimLabel(r, f.dim)) + "</span></button>").join("") + "</div>" : '<div class="hint">没有发现问题。</div>') + "</div>" +
      '<div class="card"><h3>分数趋势</h3>' + spark(S.history) + '<h3 style="margin-top:10px">数据来源</h3><div class="src">' + ["http", "sw", "nacos", "code", "log"].map(k => srcRow(k, r.sources[k])).join("") + "</div></div></div>";
    if (r.notes && r.notes.length) h += '<div class="card"><h3>有 ' + r.notes.length + ' 项数据没取到（不影响其它检查）</h3><div class="hint">' + r.notes.slice(0, 8).map(esc).join("<br>") + "</div></div>";
    return h;
  }
  const SRC_NAME = { http: "健康端点 / Actuator", sw: "SkyWalking", nacos: "Nacos", code: "代码目录", log: "日志（SLS）" };
  const srcNames = s => Object.keys(SRC_NAME).filter(k => s[k]).map(k => SRC_NAME[k]).join("、") || "无";
  function srcRow(k, s) {
    s = s || { state: "skip", note: "" };
    return '<div class="r"><span class="dot ' + s.state + '"></span><b>' + SRC_NAME[k] + '</b><span class="n">' + esc(s.state === "ok" ? s.info || "已检查" : s.state === "fail" ? s.note : s.note || "没配置") + "</span></div>";
  }
  const dimLabel = (r, k) => (r.dims.find(d => d.key === k) || {}).label || k;
  function dimCard(d) {
    const sc = d.score;
    const cn = d.counts;
    return '<button type="button" class="card dim ' + (sc == null ? "skip" : "") + '" data-act="dim" data-d="' + d.key + '"><div class="h"><b>' + esc(d.label) + '</b><span class="w">权重 ' + d.weight + '%</span><span class="sc ' + (d.status === "ok" ? "g-ok" : d.status === "warn" ? "g-attn" : d.status === "bad" ? "g-bad" : "g-none") + '">' + (sc == null ? "—" : sc) + '</span></div><div class="bar"><i class="' + d.status + '" style="width:' + (sc == null ? 0 : sc) + '%"></i></div><div class="sum">' + esc(sc == null ? "未检查：" + d.summary : d.summary) + '</div><div class="cn"><span>严重 ' + cn.critical + "</span><span>警告 " + cn.warn + "</span><span>建议 " + cn.info + "</span></div></button>";
  }
  function viewProgress() {
    const j = S.job;
    if (j.state === "error") return '<div class="prog card"><h3 class="errt">检查失败</h3><div>' + esc(j.error) + '</div><div class="hint" style="margin-top:8px">到「目标管理」里用「测试连接」确认每个数据源都能连上，再重新检查。</div></div>';
    return '<div class="prog card"><h3>正在检查 ' + esc((curT() || {}).name || "") + '…</h3>' + (j.steps || []).map(s => '<div class="step"><span class="ic ' + s.state + '">' + (STEP_ICON[s.state] || "") + "</span><span>" + esc(s.label) + '</span><span class="nt">' + esc(s.note || (s.state === "running" ? "进行中…" : s.state === "pending" ? "等待" : s.state === "ok" ? (s.ms / 1000).toFixed(1) + " 秒" + (s.info ? " · " + s.info : "") : "")) + "</span></div>").join("") + '<div class="hint" style="margin-top:8px">已用 ' + Math.round((j.elapsed || 0) / 1000) + " 秒；全程只读，不会改动任何服务、配置或代码。</div></div>";
  }

  // ───────── 检查报告 ─────────
  function viewReport() {
    const t = curT();
    if (!t) return '<div class="empty"><b>还没有选服务</b>点左上角的服务名，从代码仓库里选一个，再点「开始检查」生成检查报告。</div>';
    if (!S.report) return '<div class="empty"><b>' + esc(t.name) + " 还没有检查报告</b>点右上角「开始检查」，检查完会自动生成并显示在这里。</div>";
    const rep = S.viewRep || S.report;
    const latest = !S.viewAt;
    const opts = S.runs.map(r => '<option value="' + r.at + '"' + (String(r.at) === String(S.viewAt || (S.runs[0] || {}).at) ? " selected" : "") + (r.viewable ? "" : " disabled") + ">" + when(r.at) + "　" + (r.score == null ? "—" : r.score) + "（" + esc(r.grade) + "）" + (r === S.runs[0] ? "　最新" : "") + (r.viewable ? "" : "　（已清理）") + "</option>").join("");
    const f = rep.files || {};
    return '<div class="rbar"><b>检查报告</b><select id="rsel" title="历史报告（保留最近 20 次）">' + opts + "</select>" + (latest ? "" : '<button type="button" class="lnk" data-act="rlatest">回到最新</button>') + '<span class="sp"></span><button type="button" class="dbx-btn" data-act="rcopy-md">复制 Markdown</button><button type="button" class="dbx-btn" data-act="rdl">下载 HTML</button><button type="button" class="dbx-btn" data-act="rprint">打印 / 存 PDF</button></div>' +
      (f.html ? '<div class="rfile">已保存到：<span class="p">' + esc(f.html) + '</span><button type="button" class="lnk" data-act="rpath" data-p="' + esc(f.html) + '">复制 HTML 路径</button><button type="button" class="lnk" data-act="rpath" data-p="' + esc(f.md) + '">复制 Markdown 路径</button></div>' : f.error ? '<div class="rfile errt">' + esc(f.error) + "（可以先用「下载 HTML」或「复制 Markdown」）</div>" : "") +
      (S.html ? '<iframe id="rptframe" class="rframe" title="检查报告"></iframe>' : '<div class="hint">报告加载中…</div>');
  }

  // ───────── 问题与优化 ─────────
  function whereHtml(f) {
    return '<ul class="wh">' + f.where.slice(0, 10).map((w, i) => {
      const key = f.id + ":" + i;
      const has = w.snippet && w.snippet.length;
      return '<li><span class="k ' + w.type + '">' + (WK[w.type] || w.type) + '</span><span class="lb">' + esc(w.label) + "</span>" + (w.note ? '<span class="nt">' + esc(w.note) + "</span>" : "") + (has ? '<button type="button" class="sn" data-act="snip" data-k="' + esc(key) + '">' + (S.snip.has(key) ? "收起代码" : "看代码") + "</button>" : "") +
        (has && S.snip.has(key) ? '<div class="snip">' + w.snippet.map(s => '<div class="' + (s.hit ? "hit" : "") + '"><i>' + s.n + "</i>" + esc(s.t) + "</div>").join("") + "</div>" : "") + "</li>";
    }).join("") + (f.where.length > 10 ? '<li class="hint">…还有 ' + (f.where.length - 10) + " 处</li>" : "") + "</ul>";
  }
  function findingCard(r, f) {
    const open = S.open.has(f.id);
    const loc = f.where.find(w => w.type === "code" || w.type === "config" || w.type === "endpoint") || f.where[0];
    let h = '<div class="fd ' + f.sev + (open ? " open" : "") + '" id="fd-' + esc(f.id) + '"><button type="button" class="fd-h" data-act="tog" data-id="' + esc(f.id) + '"><span class="tag ' + f.sev + '">' + SEV[f.sev] + '</span>' + (f.kind === "optimize" ? '<span class="tag opt">优化点</span>' : "") + (f.conf ? '<span class="tag cf-' + esc(f.conf.level) + '" title="' + esc(f.conf.note) + '">' + esc(f.conf.label) + "</span>" : "") + '<span class="t">' + esc(f.title) + '</span><span class="tag">' + esc(dimLabel(r, f.dim)) + "</span>" + (loc ? '<span class="loc" title="' + esc(loc.label) + '">' + esc(loc.label) + "</span>" : "") + '<span class="car">›</span></button>';
    if (open) {
      h += '<div class="fd-b">' + (f.conf ? '<div class="cfn">把握：' + esc(f.conf.label) + "——" + esc(f.conf.note) + "</div>" : "") + "<h4>位置</h4>" + whereHtml(f);
      if (f.evidence.length) h += "<h4>证据</h4><ul class=\"ev\">" + f.evidence.map(e => "<li>" + fmt(e) + "</li>").join("") + "</ul>";
      h += "<h4>为什么是问题</h4><p>" + fmt(f.why) + "</p>";
      if (f.steps.length) h += "<h4>怎么改（按顺序）</h4><ol class=\"steps\">" + f.steps.map(s => "<li>" + fmt(s) + "</li>").join("") + "</ol>";
      if (f.stack) h += '<h4>示例堆栈</h4><pre class="cd">' + esc(f.stack) + "</pre>";
      if (f.code) h += '<h4>改前 / 改后</h4><div class="cmp"><div class="bf"><span>改前</span><pre class="cd">' + esc(f.code.before) + '</pre></div><div class="af"><span>改后</span><pre class="cd">' + esc(f.code.after) + "</pre></div></div>";
      h += '<div class="bn"><b>预期收益</b>　' + fmt(f.benefit.summary) + (f.benefit.basis ? '<div class="bs">推算依据：' + esc(f.benefit.basis) + "</div>" : "") + "</div></div>";
    }
    return h + "</div>";
  }
  function viewFind() {
    const r = S.report;
    if (!r) return '<div class="empty"><b>还没有检查结果</b>先点右上角「开始检查」。</div>';
    const F = S.f;
    const list = r.findings.filter(f => (!F.dim || f.dim === F.dim) && (!F.sev || f.sev === F.sev) && (!F.kind || f.kind === F.kind) && (!F.q || (f.title + " " + f.why + " " + f.where.map(w => w.label).join(" ")).toLowerCase().includes(F.q.toLowerCase())));
    const cnt = k => r.findings.filter(f => f.dim === k).length;
    const chip = (act, val, label, on, n) => '<button type="button" class="fchip' + (on ? " on" : "") + '" data-act="' + act + '" data-v="' + val + '">' + esc(label) + (n != null ? "<i>" + n + "</i>" : "") + "</button>";
    let h = '<div class="filters">' + chip("fdim", "", "全部维度", !F.dim, r.findings.length) + DIM_ORDER.filter(k => cnt(k)).map(k => chip("fdim", k, dimLabel(r, k), F.dim === k, cnt(k))).join("") + "</div>" +
      '<div class="filters">' + chip("fsev", "", "所有级别", !F.sev) + ["critical", "warn", "info"].map(s => chip("fsev", s, SEV[s], F.sev === s, r.findings.filter(f => f.sev === s).length)).join("") + '<span class="sepv"></span>' + chip("fkind", "", "问题和优化点", !F.kind) + chip("fkind", "issue", "问题", F.kind === "issue", r.findings.filter(f => f.kind === "issue").length) + chip("fkind", "optimize", "优化点", F.kind === "optimize", r.counts.optimize) + '<span class="sp"></span><input class="dbx-input" id="fq" placeholder="搜索标题 / 文件 / 接口…" value="' + esc(F.q) + '" /><button type="button" class="dbx-btn" data-act="expall">' + (list.every(f => S.open.has(f.id)) && list.length ? "全部收起" : "全部展开") + "</button></div>";
    h += list.length ? '<div class="fd-list">' + list.map(f => findingCard(r, f)).join("") + "</div>" : '<div class="empty"><b>没有符合条件的' + (r.findings.length ? "" : "问题") + "</b>" + (r.findings.length ? "换个筛选条件试试。" : "这次检查没有发现问题。") + "</div>";
    return h;
  }

  // ───────── 检查项 ─────────
  const CK = { ok: "通过", warn: "注意", bad: "异常", skip: "未检查", info: "信息" };
  function viewChecks() {
    const r = S.report;
    if (!r) return '<div class="empty"><b>还没有检查结果</b>先点右上角「开始检查」。</div>';
    return r.dims.map(d => '<div class="card cg"><h3>' + esc(d.label) + '<span class="hint">' + esc(d.hint) + '</span><span class="sc ' + (d.status === "ok" ? "g-ok" : d.status === "warn" ? "g-attn" : d.status === "bad" ? "g-bad" : "g-none") + '">' + (d.score == null ? "—" : d.score) + "</span></h3>" +
      (d.checks.length ? d.checks.map(c => '<div class="ck"><span class="st ' + c.status + '">' + CK[c.status] + '</span><span class="nm">' + esc(c.name) + '</span><span class="dt">' + esc(c.detail) + "</span></div>").join("") : '<div class="hint">没有检查项。</div>') + "</div>").join("");
  }

  // ───────── 目标管理 ─────────
  const MASK = "••••••••"; // 已保存的密码只显示成这个，真正的值不会传回界面
  const EYE = '<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M1 12s4-7 11-7 11 7 11 7-4 7-11 7S1 12 1 12z"/><circle cx="12" cy="12" r="3"/></svg>';
  const inp = (id, v, ph, label, extra) => '<label class="fld">' + esc(label) + '<input class="dbx-input" id="' + id + '" value="' + esc(v || "") + '" placeholder="' + esc(ph || "") + '" ' + (extra || "") + " autocomplete=\"off\" /></label>";
  const pwf = (id, has, label, ph) => '<label class="fld">' + esc(label) + '<span class="pw"><input class="dbx-input" id="' + id + '" type="password"' + (has ? ' value="' + MASK + '" data-mask="1"' : "") + ' placeholder="' + esc(ph || "") + '" autocomplete="new-password" /><button type="button" class="eye" data-act="eye" data-for="' + id + '" title="显示 / 隐藏" aria-label="显示 / 隐藏">' + EYE + "</button></span></label>";
  const combo = (id, v, ph, label, kind) => '<label class="fld">' + esc(label) + '<span class="pw"><input class="dbx-input" id="' + id + '" value="' + esc(v || "") + '" placeholder="' + esc(ph || "") + '" autocomplete="off" /><button type="button" class="eye" data-act="combo" data-for="' + id + '" data-kind="' + kind + '" title="从账号里选" aria-label="从账号里选">▾</button></span></label>';
  const logFields = (p, v, isDef) => '<div class="g2">' + inp(p + "-endpoint", v.endpoint, "us-west-1.log.aliyuncs.com", "Endpoint（不含 Project）") + combo(p + "-project", v.project, isDef ? "my-project，或 {service}" : "留空 = 用公共设置；可写 {service}", "Project", "project") + combo(p + "-logstore", v.logstore, isDef ? "app-log，或 {service}" : "留空 = 用公共设置；可写 {service}", "Logstore", "logstore") + '</div><div class="g2">' + inp(p + "-ak", v.accessKeyId, "LTAI…", "AccessKey ID") + pwf(p + "-sk", v.hasAccessKeySecret, "AccessKey Secret", "") + inp(p + "-query", v.query, "ERROR（可写 {service}，例如 level: ERROR and service: {service}）", "查询语句") + '</div><div class="g2">' + inp(p + "-win", v.windowMin, "60", "时间范围（分钟，默认 60）") + inp(p + "-max", v.maxLines, "200", "最多读取行数（默认 200）") + inp(p + "-sec", v.budgetSec, "75", "读日志总时限（秒，默认 75）") + '</div><div class="row"><span class="tres" id="' + p + '-lres"></span></div>';
  const testRow = which => '<div class="row"><button type="button" class="dbx-btn" data-act="test" data-w="' + which + '">测试连接</button><span class="tres" id="tr-' + which + '"></span></div>';
  function defaultsCard() {
    const d = S.defaults || { sw: {}, nacos: {}, log: {}, reportDir: "", defaultReportDir: "" };
    d.log = d.log || {};
    const ins = d.installed || {};
    // 已装插件里读到的连接：直接回填到下面的输入框（密码只提示「已读取」，不显示）。没改过的值保存时不复制，仍然跟着插件走
    const useIns = d.useInstalled !== false;
    const bfSw = useIns && !d.sw.url && ins.sw ? ins.sw : null;
    const bfNa = useIns && !d.nacos.url && ins.nacos ? ins.nacos : null;
    const instAttr = (bf, v) => (bf && v ? 'data-inst="' + esc(v) + '"' : "");
    const swUrl = d.sw.url || (bfSw ? bfSw.url : "");
    const swUser = d.sw.user || (bfSw ? bfSw.user : "");
    const naUrl = d.nacos.url || (bfNa ? bfNa.url : "");
    const naUser = d.nacos.user || (bfNa ? bfNa.user : "");
    const naNs = d.nacos.namespace || (bfNa ? bfNa.namespace : "");
    return '<div class="card form" id="dform"><h3>公共设置</h3>' +
      '<label class="fld chk"><input type="checkbox" id="d-inst"' + (d.useInstalled !== false ? " checked" : "") + " />自动使用已装的 SkyWalking / Nacos 插件里保存的连接</label>" +
      '<div class="sec"><h3>SkyWalking</h3><div class="g2">' + inp("d-sw-url", swUrl, "https://skywalking.example.com", "地址（网页根地址）", instAttr(bfSw, bfSw && bfSw.url)) + inp("d-sw-user", swUser, "网关 Basic 账号", "账号", instAttr(bfSw, bfSw && bfSw.user)) + '</div><div class="g2">' + pwf("d-sw-pw", d.sw.hasPassword || !!(bfSw && bfSw.hasPassword), "密码", "") + pwf("d-sw-token", d.sw.hasToken || !!(bfSw && bfSw.hasToken), "令牌（有就填，优先于账号）", "") + '</div><div class="row"><button type="button" class="dbx-btn" data-act="dtest" data-w="sw">测试连接</button><span class="tres" id="dtr-sw"></span></div></div>' +
      '<div class="sec"><h3>Nacos</h3><div class="g2">' + inp("d-nacos-url", naUrl, "http://10.0.0.5:8848", "地址", instAttr(bfNa, bfNa && bfNa.url)) + inp("d-nacos-ns", naNs, "留空 = public", "命名空间（ID 或名称）", instAttr(bfNa, bfNa && bfNa.namespace)) + inp("d-nacos-group", d.nacos.group, "DEFAULT_GROUP", "分组") + '</div><div class="g2">' + inp("d-nacos-user", naUser, "", "账号", instAttr(bfNa, bfNa && bfNa.user)) + pwf("d-nacos-pw", d.nacos.hasPassword || !!(bfNa && bfNa.hasPassword), "密码", "") + inp("d-nacos-ids", d.nacos.dataIds, "app.yml（逗号分隔；不填就按服务名找）", "要检查的配置 Data ID") + '</div><div class="row"><button type="button" class="dbx-btn" data-act="dtest" data-w="nacos">测试连接</button><span class="tres" id="dtr-nacos"></span></div></div>' +
      '<div class="sec"><h3>日志（阿里云 SLS）</h3>' + logFields("d-log", d.log, true) + '<div class="row"><button type="button" class="dbx-btn" data-act="dtest" data-w="log">测试连接</button><span class="tres" id="dtr-log"></span></div></div>' +
      '<div class="sec"><h3>检查报告保存目录</h3><div class="g2">' + inp("d-rdir", d.reportDir, d.defaultReportDir, "留空 = 插件数据目录里的 exports 文件夹") + '</div></div>' +
      '<div class="row"><button type="button" class="dbx-btn dbx-btn--primary" data-act="dsave">保存公共设置</button><span class="tres" id="dsave-st"></span></div></div>';
  }
  /** 公共设置：改完离开输入框（或勾选 / 选列表项）就自动保存，不用每次重新填。不重画页面，免得打断正在填的下一个框 */
  let autoTimer = null;
  let autoAfter = null;
  function autoSaveDefaults(after) {
    if (after) autoAfter = after;
    clearTimeout(autoTimer);
    autoTimer = setTimeout(async () => {
      const st = $("dsave-st");
      try {
        if (st) { st.className = "tres"; st.textContent = "保存中…"; }
        const r = await call("sh/saveDefaults", readDefaults());
        S.defaults = r;
        S.dtres = {};
        // 密码框：已存好，清空输入并改成「已保存」提示，避免下次重复提交
        for (const id of ["d-sw-pw", "d-sw-token", "d-nacos-pw", "d-log-sk"]) {
          const e = $(id);
          if (!e) continue;
          const sec = id.startsWith("d-sw") ? r.sw : id.startsWith("d-nacos") ? r.nacos : r.log;
          const has = id === "d-sw-pw" ? sec.hasPassword : id === "d-sw-token" ? sec.hasToken : id === "d-nacos-pw" ? sec.hasPassword : sec.hasAccessKeySecret;
          if (!e.value || (e.dataset.mask && e.value === MASK)) continue;
          if (has) { e.value = MASK; e.dataset.mask = "1"; }
        }
        const st2 = $("dsave-st");
        if (st2) { st2.className = "tres ok"; st2.textContent = "✓ 已自动保存"; }
        const fn = autoAfter; autoAfter = null;
        if (fn) fn();
      } catch (e) {
        const st2 = $("dsave-st");
        if (st2) { st2.className = "tres bad"; st2.textContent = "✗ 没保存：" + ((e && e.message) || e); }
      }
    }, 250);
  }
  /**
   * Project / Logstore 联动：填好 Endpoint 和 AccessKey 就自动读出账号下的 Project；
   * 选了 Project 就读出它的 Logstore，Logstore 只剩一个自动填上，原来的不在新 Project 里就清掉。
   */
  const LL = {};
  /** 左上角服务列表里所有的服务名（代码仓库 + SkyWalking + SLS + 已建目标） */
  function curServices() {
    const t = (S.targets || []).find(x => x.id === S.cur);
    return t ? [t.service, t.name].filter(Boolean) : [];
  }
  function knownServices() {
    const set = new Set();
    ((S.services && S.services.items) || []).forEach(i => set.add(i.service));
    (S.targets || []).forEach(t => { set.add(t.service); set.add(t.name); });
    ((S.remote && S.remote.items) || []).forEach(i => set.add(i.service));
    return [...set].filter(Boolean).slice(0, 400);
  }
  async function linkLogs(p, force, projectChanged) {
    const isDef = p === "d-log";
    if (!$(p + "-project")) return;
    const st = (LL[p] = LL[p] || {});
    if (st.busy) { st.again = { force: force, projectChanged: projectChanged }; return; }
    const ep = gv(p + "-endpoint"), ak = gv(p + "-ak"), sk = gv(p + "-sk");
    const hasSk = !!sk || !!(isDef && S.defaults && S.defaults.log && S.defaults.log.hasAccessKeySecret);
    const out = $(p + "-lres");
    if (isDef && !(ep && ak && hasSk)) return;
    const key = ep + "|" + ak + "|" + sk.length;
    const body = project => ({ target: isDef ? readDefaults() : readForm(), useDefaults: isDef, project: project, soft: true });
    st.busy = true; st.tried = true;
    let changed = false;
    try {
      if (force || st.key !== key || !st.projects) {
        if (out) { out.className = "tres"; out.textContent = "读取 Project…"; }
        const r = await call("sh/logList", body(""), 90000);
        if (r.error) throw new Error(r.error);
        st.key = key; st.projects = r.projects || []; st.stores = [];
        if (out) { out.className = "tres ok"; out.textContent = "✓ 账号下有 " + st.projects.length + " 个 Project"; }
      }
      let project = gv(p + "-project");
      const bad = !!project && !/\{service\}/.test(project) && st.projects.length > 0 && !st.projects.some(x => x.name === project);
      // Project 没填、或填的不是账号下的 Project：拿左上角的服务名去对每个 Project 里的 Logstore，自动找出装着这些服务的那个
      if (isDef && (!project || bad) && st.autoKey !== key + "|" + project) {
        st.autoKey = key + "|" + project;
        if (out) { out.className = "tres"; out.textContent = "按左上角的服务找 Project…"; }
        const fr = await call("sh/logFind", { target: readDefaults(), useDefaults: true, names: knownServices(), prefer: curServices(), soft: true }, 150000);
        if (fr.error) throw new Error(fr.error);
        if (fr.found.length) {
          const best = fr.found[0];
          $(p + "-project").value = best.project;
          const ls0 = $(p + "-logstore");
          if (ls0 && !ls0.value.trim()) ls0.value = "{service}";
          project = best.project;
          changed = true;
          if (out) { out.className = "tres ok"; out.textContent = "✓ 按左上角的服务自动找到 Project：" + best.project + "（匹配 " + best.matchedCount + " 个服务）"; }
        } else if (out) { out.className = "tres bad"; out.textContent = "✗ 没找到装着左上角这些服务的 Project（对照了 " + fr.scanned + " 个 Project 的 Logstore）"; }
      }
      if (project && !/\{service\}/.test(project) && st.projects.length && !st.projects.some(x => x.name === project)) {
        st.stores = [];
        if (out) { out.className = "tres bad"; out.textContent = "✗ 账号下没有叫「" + project + "」的 Project（Project 是装 Logstore 的上一层，点右边 ▾ 选）"; }
      } else if (project && !/\{service\}/.test(project)) {
        if (out) { out.className = "tres"; out.textContent = "读取 " + project + " 的 Logstore…"; }
        const r2 = await call("sh/logList", body(project), 90000);
        if (r2.error) throw new Error(r2.error);
        st.stores = r2.logstores || [];
        const ls = $(p + "-logstore");
        const cur = ls ? ls.value.trim() : "";
        if (ls && !cur && st.stores.length === 1) { ls.value = st.stores[0]; changed = true; }
        else if (ls && cur && !/\{service\}/.test(cur) && !st.stores.includes(cur) && projectChanged) { ls.value = ""; changed = true; }
        if (out) { out.className = "tres ok"; out.textContent = "✓ " + project + " 下有 " + st.stores.length + " 个 Logstore"; }
      } else st.stores = [];
    } catch (e) {
      if (out) { out.className = "tres bad"; out.textContent = "✗ " + ((e && e.message) || e); }
    }
    st.busy = false;
    if (changed && isDef) autoSaveDefaults(() => loadRemote(true));
    if ($("cpop")) { const b = $("cpop").parentNode.querySelector("[data-act=combo]"); if (b) openCombo(b); }
    const again = st.again; st.again = null;
    if (again) linkLogs(p, again.force, again.projectChanged);
  }
  function closeCombo() { const c = $("cpop"); if (c) c.remove(); }
  function openCombo(b) {
    closeCombo();
    const id = b.getAttribute("data-for"), kind = b.getAttribute("data-kind");
    const p = id.replace(/-(project|logstore)$/, "");
    const st = LL[p] || {};
    const items = kind === "project" ? (st.projects || []).map(x => ({ v: x.name, d: x.description })) : (st.stores || []).map(x => ({ v: x, d: "" }));
    const pop = document.createElement("div");
    pop.id = "cpop"; pop.className = "cpop";
    const one = it => '<button type="button" class="ci" data-act="cpick" data-for="' + esc(id) + '" data-v="' + esc(it.v) + '"><b>' + esc(it.v) + "</b>" + (it.d ? ' <span class="hint">' + esc(it.d) + "</span>" : "") + "</button>";
    pop.innerHTML = one({ v: "{service}", d: "按各服务的服务名" }) + (items.length ? items.map(one).join("") : '<div class="hint" style="padding:6px 8px">' + (st.busy ? "读取中…" : kind === "logstore" ? (gv(p + "-project") ? "没读到 Logstore：先把 Project 选对（见下方提示）" : "先选 Project") : "没读到 Project：先填好 Endpoint 和 AccessKey（失败原因见下方提示）") + "</div>");
    b.parentNode.appendChild(pop);
    if (!items.length && !st.busy && !st.tried) linkLogs(p, true, false);
  }
  function readDefaults() {
    // 回填自已装插件的值，没改就不当成自己填的（勾着「自动使用已装插件」时）；取消勾选后按自己填的保存
    const gvd = id => { const e = $(id); const v = e ? e.value.trim() : ""; return e && e.dataset.inst && v === e.dataset.inst && $("d-inst") && $("d-inst").checked ? "" : v; };
    const pwOf = id => { const e = $(id); return e && e.dataset.clear === "1"; };
    return {
      sw: { url: gvd("d-sw-url"), user: gvd("d-sw-user"), password: gv("d-sw-pw"), token: gv("d-sw-token"), clearPassword: pwOf("d-sw-pw"), clearToken: pwOf("d-sw-token") },
      nacos: { url: gvd("d-nacos-url"), user: gvd("d-nacos-user"), password: gv("d-nacos-pw"), namespace: gvd("d-nacos-ns"), group: gv("d-nacos-group"), dataIds: gv("d-nacos-ids"), clearPassword: pwOf("d-nacos-pw") },
      log: { endpoint: gv("d-log-endpoint"), project: gv("d-log-project"), logstore: gv("d-log-logstore"), accessKeyId: gv("d-log-ak"), accessKeySecret: gv("d-log-sk"), query: gv("d-log-query"), windowMin: gv("d-log-win"), maxLines: gv("d-log-max"), budgetSec: gv("d-log-sec"), clearAccessKeySecret: pwOf("d-log-sk") },
      reportDir: gv("d-rdir"),
      useInstalled: !!($("d-inst") && $("d-inst").checked),
    };
  }
  function viewTargets() {
    const tag = t => (t.repo ? '<span class="tagx" title="来自代码仓库">仓库 ' + esc(t.repo) + "</span>" : "") + (t.inherits && t.inherits.sw ? '<span class="tagx inh">SkyWalking 用' + (t.connFrom && t.connFrom.sw === "plugin" ? "已装插件的连接" : "公共设置") + "</span>" : "") + (t.inherits && t.inherits.nacos ? '<span class="tagx inh">Nacos 用' + (t.connFrom && t.connFrom.nacos === "plugin" ? "已装插件的连接" : "公共设置") + "</span>" : "") + (t.inherits && t.inherits.log ? '<span class="tagx inh">日志用公共设置</span>' : "");
    let h = defaultsCard() + '<h3 style="margin:14px 0 8px">检查目标（' + S.targets.length + '）</h3><div class="tg-list">' + (S.targets.length ? S.targets.map(t => '<div class="card tg"><span class="nm">' + esc(t.name) + '</span><span class="hint">' + esc(t.service) + "</span>" + tag(t) + '<span class="sp"></span><span class="hint">' + esc(srcNames(t.sources)) + '</span><button type="button" class="lnk" data-act="edit" data-id="' + esc(t.id) + '">编辑</button><button type="button" class="lnk bad" data-act="del" data-id="' + esc(t.id) + '">删除</button></div>').join("") : '<div class="empty"><b>还没有检查目标</b>左上角的服务列表会同步代码仓库、SkyWalking、SLS 里的服务，选一个就自动建立。</div>') + "</div>";
    if (!S.form) return h;
    const f = S.form;
    f.log = f.log || {};
    h += '<div class="card form" id="tform"><h3>' + (f.id ? "编辑目标：" + esc(f.name) : "添加检查目标") + '</h3><div class="g2">' + inp("f-name", f.name, "例如 ca-studio 生产", "显示名称") + inp("f-service", f.service, "和 SkyWalking / Nacos 里的服务名一致", "服务名") + "</div>" +
      '<div class="sec"><h3>① 服务健康端点 / Actuator <span class="hint">可用性、JVM、连接池、线程、磁盘</span></h3><div class="g2">' + inp("f-http-url", f.http.url, "http://10.0.0.1:8080", "服务地址") + inp("f-http-hp", f.http.healthPath, "/actuator/health", "健康路径") + inp("f-http-mp", f.http.metricsPath, "/actuator/metrics", "指标路径") + '</div><div class="g2">' + inp("f-http-user", f.http.user, "没有鉴权就留空", "账号") + pwf("f-http-pw", f.http.hasPassword, "密码", "") + "</div>" + testRow("http") + "</div>" +
      '<div class="sec"><h3>② SkyWalking <span class="hint">成功率、响应时间、慢端点、慢 SQL、N+1、下游</span></h3><div class="g2">' + inp("f-sw-url", f.sw.url, "https://skywalking.example.com", "地址（网页根地址，粘贴仪表盘地址也行）") + inp("f-sw-service", f.sw.service, "不填用上面的服务名", "SkyWalking 里的服务名") + '</div><div class="g2">' + inp("f-sw-user", f.sw.user, "网关 Basic 账号", "账号") + pwf("f-sw-pw", f.sw.hasPassword, "密码", "") + pwf("f-sw-token", f.sw.hasToken, "令牌（有就填，优先于账号）", "") + "</div>" + testRow("sw") + "</div>" +
      '<div class="sec"><h3>③ Nacos <span class="hint">实例健康、上下线、配置风险（1.x / 2.x）</span></h3><div class="g2">' + inp("f-nacos-url", f.nacos.url, "http://10.0.0.5:8848", "地址") + inp("f-nacos-service", f.nacos.service, "不填用上面的服务名", "Nacos 里的服务名") + '</div><div class="g2">' + inp("f-nacos-ns", f.nacos.namespace, "留空 = public", "命名空间（ID 或名称）") + inp("f-nacos-group", f.nacos.group, "DEFAULT_GROUP", "分组") + inp("f-nacos-ids", f.nacos.dataIds, "app.yml, db.properties（逗号分隔）", "要检查的配置 Data ID") + '</div><div class="g2">' + inp("f-nacos-user", f.nacos.user, "", "账号") + pwf("f-nacos-pw", f.nacos.hasPassword, "密码", "") + "</div>" + testRow("nacos") + "</div>" +
      '<div class="sec"><h3>④ 代码目录 <span class="hint">只读扫描，给出文件和行号；不改不传</span></h3><div class="g2">' + inp("f-code-dir", f.code.dir, "E:\\IDEA\\ca-studio", "项目目录") + '<label class="fld chk"><input type="checkbox" id="f-code-tests"' + (f.code.includeTests ? " checked" : "") + " />也扫描测试代码</label></div>" + testRow("code") + "</div>" +
      '<div class="sec"><h3>⑤ 日志（SLS）</h3>' + logFields("f-log", f.log, false) + testRow("log") + "</div>" +
      '<div class="row"><button type="button" class="dbx-btn dbx-btn--primary" data-act="save">保存</button>' + (f.id || S.form ? '<button type="button" class="dbx-btn" data-act="cancel">取消</button>' : "") + '</div></div>';
    return h;
  }
  const gv = id => { const e = $(id); const v = e ? e.value.trim() : ""; return e && e.dataset.mask && v === MASK ? "" : v; };
  function readForm() {
    const f = S.form || {};
    const sec = (name, fields) => Object.fromEntries(fields.map(([k, id]) => [k, gv(id)]));
    const pwOf = id => { const e = $(id); return e && e.dataset.clear === "1"; };
    return {
      id: f.id, name: gv("f-name"), service: gv("f-service"),
      http: { ...sec("http", [["url", "f-http-url"], ["healthPath", "f-http-hp"], ["metricsPath", "f-http-mp"], ["user", "f-http-user"], ["password", "f-http-pw"]]), clearPassword: pwOf("f-http-pw") },
      sw: { ...sec("sw", [["url", "f-sw-url"], ["service", "f-sw-service"], ["user", "f-sw-user"], ["password", "f-sw-pw"], ["token", "f-sw-token"]]), clearPassword: pwOf("f-sw-pw"), clearToken: pwOf("f-sw-token") },
      nacos: { ...sec("nacos", [["url", "f-nacos-url"], ["service", "f-nacos-service"], ["namespace", "f-nacos-ns"], ["group", "f-nacos-group"], ["dataIds", "f-nacos-ids"], ["user", "f-nacos-user"], ["password", "f-nacos-pw"]]), clearPassword: pwOf("f-nacos-pw") },
      code: { dir: gv("f-code-dir"), includeTests: !!($("f-code-tests") && $("f-code-tests").checked) },
      log: { endpoint: gv("f-log-endpoint"), project: gv("f-log-project"), logstore: gv("f-log-logstore"), accessKeyId: gv("f-log-ak"), accessKeySecret: gv("f-log-sk"), query: gv("f-log-query"), windowMin: gv("f-log-win"), maxLines: gv("f-log-max"), budgetSec: gv("f-log-sec"), clearAccessKeySecret: pwOf("f-log-sk") },
    };
  }

  // ───────── 事件 ─────────
  document.addEventListener("click", async ev => {
    const b = ev.target.closest("[data-act]");
    const tb = ev.target.closest("#tabs button");
    if (tb) {
      S.tab = tb.dataset.t;
      if (S.tab === "targets" && !S.form) S.form = null;
      if (S.tab === "report" && S.report && !S.html) await loadHtml();
      render();
      return;
    }
    const pit = ev.target.closest(".pit");
    if (pit) return choose(pit.dataset.kind, pit.dataset.id);
    if (!ev.target.closest("#svc")) closePop();
    if ($("cpop") && !(b && b.dataset.act === "combo")) closeCombo();
    if (!b) return;
    const act = b.dataset.act;
    if (act === "goto") { S.tab = "find"; S.f = { dim: "", sev: "", kind: "", q: "" }; S.open.add(b.dataset.id); render(); const e = $("fd-" + b.dataset.id); if (e) e.scrollIntoView({ block: "start" }); }
    else if (act === "dim") { S.tab = "find"; S.f = { dim: b.dataset.d, sev: "", kind: "", q: "" }; render(); }
    else if (act === "tog") { S.open.has(b.dataset.id) ? S.open.delete(b.dataset.id) : S.open.add(b.dataset.id); render(); }
    else if (act === "snip") { S.snip.has(b.dataset.k) ? S.snip.delete(b.dataset.k) : S.snip.add(b.dataset.k); render(); }
    else if (act === "fdim") { S.f.dim = b.dataset.v; render(); }
    else if (act === "fsev") { S.f.sev = b.dataset.v; render(); }
    else if (act === "fkind") { S.f.kind = b.dataset.v; render(); }
    else if (act === "expall") {
      const r = S.report; const F = S.f;
      const list = r.findings.filter(f => (!F.dim || f.dim === F.dim) && (!F.sev || f.sev === F.sev) && (!F.kind || f.kind === F.kind));
      const all = list.every(f => S.open.has(f.id));
      list.forEach(f => (all ? S.open.delete(f.id) : S.open.add(f.id)));
      render();
    }
    else if (act === "eye") { const i = $(b.dataset.for); i.type = i.type === "password" ? "text" : "password"; }
    else if (act === "clearpw") { const i = $(b.dataset.for); i.dataset.clear = "1"; i.placeholder = "保存后会清掉"; b.remove(); if (i.id.startsWith("d-")) autoSaveDefaults(); }
    else if (act === "edit") { S.form = JSON.parse(JSON.stringify(S.targets.find(t => t.id === b.dataset.id))); render(); const e = $("tform"); if (e) e.scrollIntoView(); }
    else if (act === "cancel") { S.form = null; render(); }
    else if (act === "del") {
      const t = S.targets.find(x => x.id === b.dataset.id);
      confirmBox("删除检查目标", "确定删除「" + esc(t.name) + "」吗？它的检查结果和趋势也会一起删除（不会动你的服务）。", "删除", async () => { await call("sh/delete", { id: t.id }); await loadTargets(); render(); toast("已删除"); });
    }
    else if (act === "save") {
      b.disabled = true;
      try {
        const r = await call("sh/save", { target: readForm() });
        S.form = null; S.cur = r.target.id;
        await loadTargets();
        render(); toast("已保存");
      } catch (e) { toast(e.message || String(e)); }
      b.disabled = false;
    }
    else if (act === "test" || act === "dtest") {
      const w = b.dataset.w; const out = $((act === "dtest" ? "dtr-" : "tr-") + w);
      out.className = "tres"; out.textContent = "测试中…"; b.disabled = true;
      try {
        const body = act === "dtest" ? { target: readDefaults(), which: w, useDefaults: true } : { target: readForm(), which: w };
        const r = await call("sh/test", body, 60000);
        if (act === "dtest") S.dtres[w] = r;
        out.className = "tres " + (r.ok ? "ok" : "bad"); out.textContent = (r.ok ? "✓ 连接成功：" : "✗ ") + r.message + "（" + r.ms + " ms）";
      } catch (e) { out.className = "tres bad"; out.textContent = "✗ " + (e.message || e); }
      b.disabled = false;
    }
    else if (act === "combo") {
      const had = $("cpop") && $("cpop").parentNode === b.parentNode;
      if (had) closeCombo(); else openCombo(b);
    }
    else if (act === "cpick") {
      const inp2 = $(b.dataset.for);
      if (inp2) { inp2.value = b.dataset.v; inp2.dispatchEvent(new Event("change", { bubbles: true })); }
    }
    else if (act === "dsave") {
      b.disabled = true;
      try {
        S.defaults = await call("sh/saveDefaults", readDefaults());
        S.dtres = {}; // 配置变了，测试结果作废，重新测
        await loadTargets(false);
        render(); toast("公共设置已保存");
      } catch (e) { toast(e.message || String(e)); }
      b.disabled = false;
    }
    else if (act === "totab") { S.tab = b.dataset.t; render(); }
    else if (act === "rcopy-md") copyReport();
    else if (act === "rdl") downloadHtml();
    else if (act === "rprint") printReport();
    else if (act === "rpath") copyText(b.dataset.p, "路径已复制");
    else if (act === "rlatest") { S.viewAt = null; await loadHtml(); render(); }
  });
  document.addEventListener("change", async ev => {
    const lm = /^(d|f)-log-(endpoint|ak|sk|project|logstore)$/.exec(ev.target.id || "");
    if (ev.target.closest && ev.target.closest("#dform") && S.tab === "targets") { autoSaveDefaults(lm && lm[2] !== "logstore" ? () => { linkLogs("d-log", false, lm[2] === "project"); loadRemote(true); } : null); return; }
    if (lm && lm[1] === "f" && lm[2] !== "logstore") { linkLogs("f-log", false, lm[2] === "project"); return; }
    if (ev.target.id === "rsel") { S.viewAt = ev.target.value === String((S.runs[0] || {}).at) ? null : ev.target.value; await loadHtml(); render(); }
  });
  document.addEventListener("focusin", ev => { const e = ev.target; if (e && e.dataset && e.dataset.mask && e.value === MASK) e.select(); });
  $("svcbtn").addEventListener("click", () => (S.pop ? closePop() : openPop()));
  $("svcref").addEventListener("click", async () => { await loadServices(true); renderSwitcher(); loadRemote(true).then(() => toast("已重新同步：代码仓库 + SkyWalking / SLS")); });
  $("svcq").addEventListener("input", e => { S.pq = e.target.value; S.hl = 0; renderSwitcher(); });
  $("svcq").addEventListener("keydown", e => {
    const n = popItems().all.length;
    if (e.key === "ArrowDown") { e.preventDefault(); S.hl = Math.min(n - 1, S.hl + 1); renderSwitcher(); }
    else if (e.key === "ArrowUp") { e.preventDefault(); S.hl = Math.max(0, S.hl - 1); renderSwitcher(); }
    else if (e.key === "Enter") { const it = popItems().all[S.hl]; if (it) choose(it.kind, it.id || it.key); }
    else if (e.key === "Escape") closePop();
  });
  document.addEventListener("input", ev => {
    if (ev.target.id === "fq") {
      S.f.q = ev.target.value;
      const pos = ev.target.selectionStart;
      render();
      const q = $("fq"); if (q) { q.focus(); q.setSelectionRange(pos, pos); }
    }
  });
  $("run").addEventListener("click", startRun);

  api.ready.then(boot);
})();

