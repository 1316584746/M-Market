(function () {
  "use strict";
  const api = window.dbxPlugin;
  const $ = id => document.getElementById(id);
  const esc = s => String(s == null ? "" : s).replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  const call = (m, p, ms) => api.invoke(m, p || {}, { timeoutMs: ms || 60000 });
  const val = id => ($(id) ? $(id).value : "");
  const pad = n => (n < 10 ? "0" : "") + n;
  const full = t => { if (!t) return "—"; const d = new Date(t); return d.getFullYear() + "-" + pad(d.getMonth() + 1) + "-" + pad(d.getDate()) + " " + pad(d.getHours()) + ":" + pad(d.getMinutes()) + ":" + pad(d.getSeconds()); };
  const loading = () => '<span class="hint">加载中…</span>';
  const failBox = e => '<div class="warn">' + esc((e && e.message) || String(e)) + "</div>";
  const TYPES = ["text", "json", "xml", "yaml", "html", "properties", "toml"];
  const PAGE = 20;

  const S = {
    tab: "cfg", status: null, nss: null, ns: "", seq: 0, mode: "",
    cfg: { page: "list", q: { dataId: "", group: "", appName: "", mode: "blur" }, pageNo: 1, data: null, cur: null, hist: null, hpage: 1, hitem: null },
    svc: { page: "list", q: { name: "", group: "" }, pageNo: 1, data: null, cur: null, inst: null, cluster: "" },
    auth: { kind: "users", q: "", pageNo: 1, data: null },
  };
  const ro = () => !S.status || S.status.readonly !== false;
  const nsName = id => { const n = ((S.nss && S.nss.items) || []).find(x => x.id === id); return n ? n.name : id || "public"; };

  // ───────── 小工具 ─────────
  const EYE = '<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M1 12s4-7 11-7 11 7 11 7-4 7-11 7S1 12 1 12z"/><circle cx="12" cy="12" r="3"/></svg>';
  const EYE_OFF = '<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M17.94 17.94A10.07 10.07 0 0 1 12 19c-7 0-11-7-11-7a18.45 18.45 0 0 1 5.06-5.94"/><path d="M9.9 4.24A9.12 9.12 0 0 1 12 4c7 0 11 7 11 7a18.5 18.5 0 0 1-2.16 3.19"/><path d="M14.12 14.12a3 3 0 1 1-4.24-4.24"/><path d="M1 1l22 22"/></svg>';
  const pw = (id, ph) => '<span class="pw"><input class="dbx-input" id="' + id + '" type="password" placeholder="' + esc(ph) + '" autocomplete="off" /><button type="button" class="eye" data-act="eye" data-for="' + id + '" title="显示 / 隐藏" aria-label="显示 / 隐藏">' + EYE + "</button></span>";

  let toastTimer = 0;
  function toast(msg) {
    let t = $("toast");
    if (!t) { t = document.createElement("div"); t.id = "toast"; t.className = "toast"; document.body.appendChild(t); }
    t.textContent = msg; t.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => { t.hidden = true; }, 2600);
  }

  function closeModal() { const m = $("mask"); if (m) m.remove(); }
  /** 对话框：onOk 返回 Promise，出错时留在原地并显示错误 */
  function modal(o) {
    closeModal();
    const m = document.createElement("div");
    m.className = "mask"; m.id = "mask";
    m.innerHTML = '<div class="dlg' + (o.wide ? " wide" : "") + '" role="dialog"><h3>' + esc(o.title) + '</h3><div class="dbody">' + o.body + '</div><div class="derr warn" id="derr"></div><div class="dfoot">' +
      (o.onOk ? '<button type="button" class="dbx-btn ' + (o.danger ? "danger" : "dbx-btn--primary") + '" id="dok">' + esc(o.ok || "确定") + "</button>" : "") +
      '<button type="button" class="dbx-btn" id="dcancel">' + (o.onOk ? "取消" : "关闭") + "</button></div></div>";
    document.body.appendChild(m);
    $("dcancel").onclick = closeModal;
    m.addEventListener("mousedown", e => { if (e.target === m) closeModal(); });
    if (o.onOk) {
      $("dok").onclick = async () => {
        const b = $("dok"); b.disabled = true; $("derr").textContent = "";
        try { await o.onOk(); closeModal(); } catch (e) { $("derr").textContent = (e && e.message) || String(e); b.disabled = false; }
      };
    }
    const first = m.querySelector("input,textarea,select");
    if (first && o.focus !== false) first.focus();
  }
  const confirmBox = (title, text, ok, onOk, danger) => modal({ title, body: '<div>' + text + "</div>", ok, onOk, danger: danger !== false });
  const field = (label, inner) => '<label class="fld">' + esc(label) + inner + "</label>";
  const input = (id, v, ph, extra) => '<input class="dbx-input" id="' + id + '" value="' + esc(v) + '" placeholder="' + esc(ph || "") + '" ' + (extra || "") + " />";

  // ───────── 差异 ─────────
  function diffOps(a, b) {
    const A = a.split("\n"), B = b.split("\n");
    let s = 0;
    while (s < A.length && s < B.length && A[s] === B[s]) s++;
    let ea = A.length, eb = B.length;
    while (ea > s && eb > s && A[ea - 1] === B[eb - 1]) { ea--; eb--; }
    const am = A.slice(s, ea), bm = B.slice(s, eb);
    const ops = [];
    for (let i = 0; i < s; i++) ops.push([" ", A[i]]);
    const n = am.length, m = bm.length;
    if (n * m > 4e6) {
      am.forEach(x => ops.push(["-", x]));
      bm.forEach(x => ops.push(["+", x]));
    } else {
      const w = m + 1, dp = new Uint32Array((n + 1) * w);
      for (let i = n - 1; i >= 0; i--) for (let j = m - 1; j >= 0; j--) dp[i * w + j] = am[i] === bm[j] ? dp[(i + 1) * w + j + 1] + 1 : Math.max(dp[(i + 1) * w + j], dp[i * w + j + 1]);
      let i = 0, j = 0;
      while (i < n && j < m) {
        if (am[i] === bm[j]) { ops.push([" ", am[i]]); i++; j++; }
        else if (dp[(i + 1) * w + j] >= dp[i * w + j + 1]) { ops.push(["-", am[i]]); i++; }
        else { ops.push(["+", bm[j]]); j++; }
      }
      while (i < n) ops.push(["-", am[i++]]);
      while (j < m) ops.push(["+", bm[j++]]);
    }
    for (let i = ea; i < A.length; i++) ops.push([" ", A[i]]);
    return ops;
  }
  /** 只显示有改动的行和前后 3 行 */
  function diffHtml(a, b) {
    const ops = diffOps(a, b);
    const changed = ops.filter(o => o[0] !== " ").length;
    if (!changed) return { html: '<div class="empty">内容没有变化</div>', changed: 0 };
    const keep = new Array(ops.length).fill(false);
    ops.forEach((o, i) => { if (o[0] !== " ") for (let k = Math.max(0, i - 3); k <= Math.min(ops.length - 1, i + 3); k++) keep[k] = true; });
    let html = "", gap = 0, shown = 0;
    ops.forEach((o, i) => {
      if (!keep[i]) { gap++; return; }
      if (gap) { html += '<span class="l gap">… ' + gap + " 行没有变化 …</span>"; gap = 0; }
      if (++shown > 1500) return;
      html += '<span class="l ' + (o[0] === "+" ? "add" : o[0] === "-" ? "del" : "") + '"><b>' + (o[0] === " " ? "" : o[0]) + "</b>" + esc(o[1]) + "</span>";
    });
    if (gap) html += '<span class="l gap">… ' + gap + " 行没有变化 …</span>";
    return { html: '<div class="diff">' + html + "</div>", changed };
  }

  // ───────── 外壳 ─────────
  function paintChip() {
    const s = S.status, el = $("chip");
    if (!s || !s.saved) { el.textContent = "未连接"; el.className = "chip"; el.title = ""; return; }
    if (!s.connected) { el.textContent = "连接失败"; el.className = "chip"; el.title = s.error || ""; return; }
    let host = ""; try { host = new URL(s.url).host; } catch (e) { host = s.url; }
    el.textContent = host + (s.version ? " · " + s.version : "") + (s.readonly ? " · 只读" : " · 可写");
    el.className = "chip " + (s.readonly ? "ok" : "rw");
    el.title = s.url + (s.readonly ? "" : "（可以修改，小心操作）");
  }
  function paintTabs() { Array.prototype.forEach.call($("tabs").querySelectorAll("button"), b => b.classList.toggle("on", b.getAttribute("data-t") === S.tab)); }
  function paintNs() {
    const sel = $("nssel");
    const show = S.status && S.status.connected && S.nss && (S.tab === "cfg" || S.tab === "svc");
    sel.hidden = !show;
    if (!show) return;
    sel.innerHTML = S.nss.items.map(n => '<option value="' + esc(n.id) + '"' + (n.id === S.ns ? " selected" : "") + ">" + esc(n.name + (n.id ? "  (" + n.id.slice(0, 12) + ")" : "")) + "</option>").join("");
  }
  function needConn() {
    $("view").innerHTML = '<div class="empty">' + (S.status && S.status.saved && S.status.error ? '<div class="warn" style="margin-bottom:8px">' + esc(S.status.error) + "</div>" : "") + '还没有连上 Nacos。<button class="dbx-btn" data-act="goto-conn" type="button">去连接</button></div>';
  }
  function render() {
    S.seq++;
    paintChip(); paintTabs(); paintNs();
    if (S.tab !== "conn" && !(S.status && S.status.connected)) return needConn();
    ({ cfg: renderCfg, svc: renderSvc, ns: renderNsTab, cluster: renderCluster, auth: renderAuth, conn: renderConn })[S.tab]();
  }
  async function reload() {
    try {
      S.status = await call("nc/status", {}, 30000);
      if (S.status.connected) { const r = await call("nc/namespaces"); S.nss = r; S.ns = r.current || ""; }
      if (!S.status.saved) S.tab = "conn";
    } catch (e) { S.status = { connected: false, saved: false, error: e.message || String(e) }; }
    render();
  }
  /** 只读时的提示 */
  const roHint = () => (ro() ? '<span class="hint" title="到「连接」里关闭只读模式后才能修改">只读模式</span>' : "");

  // ───────── 连接 ─────────
  function renderConn() {
    const st = S.status || {}, saved = !!st.saved;
    $("view").innerHTML =
      "<h2>连接</h2>" +
      '<div class="form">' +
      '<label>Nacos 地址<input class="dbx-input" id="url" placeholder="http://主机:8848/nacos（也可以直接粘贴浏览器里的控制台页面地址）" value="' + esc(st.url || "") + '" /></label>' +
      '<label>账号<input class="dbx-input" id="username" placeholder="登录 Nacos 控制台的账号（没开鉴权可留空）" value="' + esc(st.username || "") + '" autocomplete="off" /></label>' +
      "<label>密码" + pw("password", saved && st.username ? "已保存。要更换就重新输入" : "登录密码") + "</label>" +
      '<label class="chk"><input type="checkbox" id="writable"' + (saved && !st.readonly ? " checked" : "") + ' />允许修改（发布 / 删除配置、实例上下线、改权限等）。不勾选就是只读，后台会拒绝所有写操作</label>' +
      '<div class="row"><button class="dbx-btn dbx-btn--primary" data-act="connect" type="button">连接</button>' +
      (saved ? '<button class="dbx-btn" data-act="disconnect" type="button">断开</button>' : "") +
      (saved && st.connected ? '<button class="dbx-btn" data-act="ro-toggle" type="button">' + (st.readonly ? "关闭只读（允许修改）" : "改回只读") + "</button>" : "") +
      '<span class="warn" id="connerr">' + esc(st.error || "") + "</span></div>" +
      '<p class="hint">支持 Nacos 1.x / 2.x（3.x 暂不支持）。默认只读，改之前先想清楚是不是生产环境。凭据明文存在本机插件数据目录，不会发回界面；公网地址请用 https，本机和局域网可以用 http。给 AI 用的工具永远只读，而且读到的配置里疑似密码 / 密钥的值会被打成 ******。</p>' +
      "</div>";
  }
  function doConnect() {
    const box = $("connerr"); box.textContent = "";
    call("nc/connect", { url: val("url"), username: val("username").trim(), password: val("password"), writable: $("writable").checked }, 40000).then(async s => {
      S.status = s; S.tab = "cfg"; S.cfg.page = "list"; S.svc.page = "list";
      S.nss = await call("nc/namespaces"); S.ns = S.nss.current || "";
      render();
    }).catch(e => { box.textContent = e.message || String(e); });
  }

  // ───────── 配置：列表 ─────────
  function renderCfg() {
    if (S.cfg.page === "edit") return renderCfgEdit();
    if (S.cfg.page === "hist") return renderHist();
    const q = S.cfg.q;
    $("view").innerHTML =
      '<div class="bar">' +
      '<input class="dbx-input" id="cq-data" placeholder="Data ID（可含 *）" value="' + esc(q.dataId) + '" />' +
      '<input class="dbx-input" id="cq-group" placeholder="Group" value="' + esc(q.group) + '" />' +
      '<input class="dbx-input" id="cq-app" placeholder="应用名" value="' + esc(q.appName) + '" />' +
      '<select id="cq-mode"><option value="blur"' + (q.mode === "blur" ? " selected" : "") + '>模糊匹配</option><option value="accurate"' + (q.mode === "accurate" ? " selected" : "") + ">精确匹配</option></select>" +
      '<button class="dbx-btn dbx-btn--primary" data-act="cfg-search" type="button">查询</button>' +
      '<button class="dbx-btn" data-act="cfg-reset" type="button">重置</button>' +
      '<span class="sp"></span>' + roHint() +
      '<button class="dbx-btn" data-act="cfg-new" type="button"' + (ro() ? ' disabled title="只读模式不能新建"' : "") + ">+ 新建配置</button></div>" +
      '<div id="cl">' + loading() + "</div>";
    loadCfgs();
  }
  async function loadCfgs() {
    const t = ++S.seq;
    try {
      const r = await call("nc/configs", { ns: S.ns, dataId: S.cfg.q.dataId, group: S.cfg.q.group, appName: S.cfg.q.appName, mode: S.cfg.q.mode, pageNo: S.cfg.pageNo, pageSize: PAGE });
      if (t !== S.seq) return;
      S.cfg.data = r;
      $("cl").innerHTML = r.items.length
        ? '<div class="tblw"><table class="tbl"><thead><tr><th>Data ID</th><th>Group</th><th>应用</th><th>格式</th><th>大小</th><th></th></tr></thead><tbody>' +
          r.items.map((c, i) => '<tr class="click" data-act="cfg-open" data-i="' + i + '"><td class="cut" title="' + esc(c.dataId) + '"><b>' + esc(c.dataId) + "</b></td><td>" + esc(c.group) + "</td><td>" + esc(c.appName) + "</td><td>" + esc(c.type) + '</td><td class="hint">' + fmtSize(c.size) + '</td><td class="acts"><button data-act="cfg-open" data-i="' + i + '">' + (ro() ? "查看" : "编辑") + '</button><button data-act="cfg-hist" data-i="' + i + '">历史</button>' + (ro() ? "" : '<button class="bad" data-act="cfg-del" data-i="' + i + '">删除</button>') + "</td></tr>").join("") +
          "</tbody></table></div>" + pager("cfg", r.total, S.cfg.pageNo, PAGE)
        : '<div class="empty">' + (r.total === 0 && (S.cfg.q.dataId || S.cfg.q.group || S.cfg.q.appName) ? "没有符合条件的配置。" : "这个命名空间下还没有配置。") + "</div>";
    } catch (e) { if (t === S.seq) $("cl").innerHTML = failBox(e); }
  }
  const fmtSize = n => (n >= 1024 ? (n / 1024).toFixed(1) + " KB" : n + " B");
  function pager(kind, total, no, size) {
    const pages = Math.max(1, Math.ceil(total / size));
    return '<div class="pager"><span>共 ' + total + " 条 · 第 " + no + " / " + pages + ' 页</span><button class="dbx-btn" data-act="pg" data-k="' + kind + '" data-d="-1" type="button"' + (no <= 1 ? " disabled" : "") + '>上一页</button><button class="dbx-btn" data-act="pg" data-k="' + kind + '" data-d="1" type="button"' + (no >= pages ? " disabled" : "") + ">下一页</button></div>";
  }
  function readCfgQuery() {
    S.cfg.q = { dataId: val("cq-data").trim(), group: val("cq-group").trim(), appName: val("cq-app").trim(), mode: val("cq-mode") || "blur" };
    S.cfg.pageNo = 1;
  }

  // ───────── 配置：编辑 / 查看 ─────────
  async function openCfg(dataId, group, isNew) {
    S.cfg.page = "edit";
    if (isNew) { S.cfg.cur = { isNew: true, dataId: "", group: "DEFAULT_GROUP", type: "text", content: "", desc: "", appName: "", tags: "", md5: "" }; return render(); }
    const t = ++S.seq;
    $("view").innerHTML = loading();
    try {
      const c = await call("nc/config", { ns: S.ns, dataId, group });
      if (t !== S.seq) return;
      if (!c.exists) { S.cfg.page = "list"; render(); return toast("这条配置已经不存在了"); }
      S.cfg.cur = c;
      render();
    } catch (e) { if (t === S.seq) { S.cfg.page = "list"; $("view").innerHTML = failBox(e); } }
  }
  function renderCfgEdit() {
    const c = S.cfg.cur, view = ro();
    $("view").innerHTML =
      '<div class="dtop"><button class="dbx-btn" data-act="cfg-back" type="button">← 返回列表</button><span class="title">' + (c.isNew ? "新建配置" : esc(c.dataId)) + "</span>" + (c.isNew ? "" : '<span class="badge">' + esc(c.group) + "</span>") + '<span class="badge">' + esc(nsName(S.ns)) + '</span><span class="sp"></span>' + roHint() +
      (c.isNew ? "" : '<button class="dbx-btn" data-act="cfg-hist-cur" type="button">历史版本</button><button class="dbx-btn" data-act="cfg-lis" type="button">监听查询</button>' + (view ? "" : '<button class="dbx-btn" data-act="cfg-clone" type="button">克隆</button><button class="dbx-btn danger" data-act="cfg-del-cur" type="button">删除</button>')) +
      (view ? "" : '<button class="dbx-btn dbx-btn--primary" data-act="cfg-save" type="button">发布</button>') + "</div>" +
      '<div class="card"><div class="grid2">' +
      field("Data ID", input("ce-data", c.dataId, "例如 application.yml", c.isNew ? "" : "readonly")) +
      field("Group", input("ce-group", c.group, "DEFAULT_GROUP", c.isNew ? "" : "readonly")) +
      field("格式", '<select id="ce-type"' + (view ? " disabled" : "") + ">" + TYPES.map(x => '<option value="' + x + '"' + (x === (c.type || "text") ? " selected" : "") + ">" + x + "</option>").join("") + "</select>") +
      field("归属应用", input("ce-app", c.appName, "可空", view ? "readonly" : "")) +
      "</div>" + field("描述", input("ce-desc", c.desc, "可空", view ? "readonly" : "")) + "</div>" +
      '<div class="edwrap' + (view ? " ro" : "") + '"><pre class="hl" id="ce-hl" aria-hidden="true"></pre><textarea class="dbx-input editor" id="ce-content" spellcheck="false" wrap="off"' + (view ? " readonly" : "") + "></textarea></div>" +
      (c.isNew ? "" : '<p class="hint">MD5 ' + esc(c.md5) + " · 修改时间 " + full(c.modifyTime) + (c.createUser ? " · 创建人 " + esc(c.createUser) : "") + (c.createIp ? " · 来源 " + esc(c.createIp) : "") + "</p>");
    $("ce-content").value = c.content || "";
    // 语法着色：key / 字符串 / 数字 / 注释 / ${占位符} 各一种颜色；改了格式或 Data ID 也跟着换
    const repaint = window.NacosHL.bind($("ce-content"), $("ce-hl"), () => val("ce-type"), () => (c.isNew ? val("ce-data") : c.dataId));
    for (const id of ["ce-type", "ce-data"]) { const e = $(id); if (e) { e.addEventListener("change", repaint); e.addEventListener("input", repaint); } }
  }
  function collectCfg() {
    const c = S.cfg.cur;
    return { ns: S.ns, dataId: (c.isNew ? val("ce-data") : c.dataId).trim(), group: (c.isNew ? val("ce-group") : c.group).trim(), content: val("ce-content"), type: val("ce-type"), desc: val("ce-desc").trim(), appName: val("ce-app").trim(), tags: c.tags || "" };
  }
  function saveCfg() {
    const c = S.cfg.cur, p = collectCfg();
    if (!p.dataId) return toast("Data ID 不能为空");
    if (!p.group) return toast("Group 不能为空");
    if (!p.content.trim()) return toast("配置内容不能为空");
    if (p.type === "json") { try { JSON.parse(p.content); } catch (e) { return toast("内容不是合法的 JSON：" + e.message); } }
    const d = diffHtml(c.isNew ? "" : c.content || "", p.content);
    const metaChanged = !c.isNew && (c.type !== p.type || (c.desc || "") !== p.desc || (c.appName || "") !== p.appName);
    if (!c.isNew && !d.changed && !metaChanged) return toast("没有任何改动");
    modal({
      title: (c.isNew ? "确认发布新配置 " : "确认发布 ") + p.dataId + "  [" + p.group + "]", wide: true, ok: "确认发布", focus: false,
      body: '<div class="hint">命名空间：' + esc(nsName(S.ns)) + (c.isNew ? "" : " · 红色是删掉的、绿色是新增的") + "</div>" + (d.changed ? d.html : '<div class="empty">内容没变，只改了格式 / 描述 / 应用</div>'),
      onOk: async () => {
        await call("nc/configPublish", { ...p, isNew: !!c.isNew, casMd5: c.isNew ? "" : c.md5 });
        toast("已发布");
        await openCfg(p.dataId, p.group);
      },
    });
  }
  function deleteCfg(dataId, group, after) {
    confirmBox("删除配置", "确定删除 <b>" + esc(dataId) + "</b> [" + esc(group) + "]（命名空间 " + esc(nsName(S.ns)) + "）吗？<br><span class='hint'>会留下一条「删除」历史，可以从历史里回滚恢复。</span>", "删除", async () => {
      await call("nc/configDelete", { ns: S.ns, dataId, group });
      toast("已删除");
      after();
    });
  }
  async function showListeners() {
    const c = S.cfg.cur;
    modal({ title: "监听查询：" + c.dataId, body: loading(), focus: false });
    try {
      const r = await call("nc/listeners", { ns: S.ns, dataId: c.dataId, group: c.group });
      const body = document.querySelector("#mask .dbody");
      if (!body) return;
      body.innerHTML = r.items.length
        ? '<div class="tblw"><table class="tbl"><thead><tr><th>客户端 IP</th><th>MD5</th><th>是不是最新</th></tr></thead><tbody>' + r.items.map(x => '<tr><td>' + esc(x.ip) + '</td><td class="mono">' + esc(x.md5) + "</td><td>" + (x.md5 === c.md5 ? '<span class="badge ok">最新</span>' : '<span class="badge warn">还没拿到最新</span>') + "</td></tr>").join("") + "</tbody></table></div>"
        : '<div class="empty">现在没有客户端在监听这条配置。</div>';
    } catch (e) { const body = document.querySelector("#mask .dbody"); if (body) body.innerHTML = failBox(e); }
  }
  function cloneCfg() {
    const c = S.cfg.cur, others = S.nss.items.filter(n => n.id !== S.ns);
    if (!others.length) return toast("没有别的命名空间可以克隆过去");
    modal({
      title: "克隆配置：" + c.dataId, ok: "克隆",
      body: field("目标命名空间", '<select id="cl-to">' + others.map(n => '<option value="' + esc(n.id) + '">' + esc(n.name) + "</option>").join("") + "</select>") + '<label class="fld chk"><input type="checkbox" id="cl-over" />目标里已有同名配置时覆盖它</label>',
      onOk: async () => { await call("nc/configClone", { ns: S.ns, dataId: c.dataId, group: c.group, toNs: val("cl-to"), overwrite: $("cl-over").checked }); toast("已克隆"); },
    });
  }

  // ───────── 配置：历史 ─────────
  function openHist(dataId, group, from) { S.cfg.from = from; S.cfg.page = "hist"; S.cfg.cur = { dataId, group, type: "text" }; S.cfg.hpage = 1; S.cfg.hitem = null; render(); }
  function renderHist() {
    const c = S.cfg.cur;
    $("view").innerHTML = '<div class="dtop"><button class="dbx-btn" data-act="hist-back" type="button">← 返回</button><span class="title">历史版本：' + esc(c.dataId) + '</span><span class="badge">' + esc(c.group) + '</span><span class="badge">' + esc(nsName(S.ns)) + '</span></div><div id="hl">' + loading() + '</div><div id="hd"></div>';
    loadHist();
  }
  async function loadHist() {
    const t = ++S.seq, c = S.cfg.cur;
    try {
      const r = await call("nc/history", { ns: S.ns, dataId: c.dataId, group: c.group, pageNo: S.cfg.hpage, pageSize: 10 });
      if (t !== S.seq) return;
      S.cfg.hist = r;
      $("hl").innerHTML = r.items.length
        ? '<div class="tblw"><table class="tbl"><thead><tr><th>时间</th><th>操作</th><th>操作人</th><th>来源 IP</th><th></th></tr></thead><tbody>' + r.items.map((h, i) => '<tr class="click" data-act="hist-open" data-i="' + i + '"><td>' + full(h.time) + '</td><td><span class="badge ' + (h.opType === "D" ? "bad" : h.opType === "I" ? "ok" : "") + '">' + esc(h.op) + "</span></td><td>" + esc(h.user) + "</td><td>" + esc(h.ip) + '</td><td class="acts"><button data-act="hist-open" data-i="' + i + '">查看</button></td></tr>').join("") + "</tbody></table></div>" + pager("hist", r.total, S.cfg.hpage, 10)
        : '<div class="empty">没有历史版本（Nacos 只保留最近一段时间的历史）。</div>';
    } catch (e) { if (t === S.seq) $("hl").innerHTML = failBox(e); }
  }
  async function openHistItem(i) {
    const h = S.cfg.hist.items[i], c = S.cfg.cur;
    $("hd").innerHTML = '<div class="card" style="margin-top:10px">' + loading() + "</div>";
    try {
      const d = await call("nc/historyItem", { ns: S.ns, dataId: c.dataId, group: c.group, nid: h.nid });
      S.cfg.hitem = d;
      $("hd").innerHTML = '<div class="card" style="margin-top:10px"><div class="row" style="margin-bottom:6px"><b>' + full(d.time) + "</b><span class=\"badge\">" + esc(d.op) + "</span><span class=\"hint\">" + esc(d.user) + " " + esc(d.ip) + '</span><span class="sp"></span><button class="dbx-btn" data-act="hist-diff" type="button">和现在的对比</button>' + (ro() ? "" : '<button class="dbx-btn dbx-btn--primary" data-act="hist-rollback" type="button">回滚到这个版本</button>') + '</div><pre class="view">' + window.NacosHL.html(d.content, S.cfg.cur.type, S.cfg.cur.dataId) + "</pre></div>";
    } catch (e) { $("hd").innerHTML = '<div class="card">' + failBox(e) + "</div>"; }
  }
  async function currentOf(c) { return call("nc/config", { ns: S.ns, dataId: c.dataId, group: c.group }); }
  async function histDiff() {
    const c = S.cfg.cur, d = S.cfg.hitem;
    try {
      const cur = await currentOf(c);
      const r = diffHtml(d.content, cur.exists ? cur.content : "");
      modal({ title: "此版本 → 现在", wide: true, body: '<div class="hint">红色：此版本有、现在没有；绿色：现在新增的</div>' + r.html, focus: false });
    } catch (e) { toast(e.message || String(e)); }
  }
  async function histRollback() {
    const c = S.cfg.cur, d = S.cfg.hitem;
    try {
      const cur = await currentOf(c);
      const r = diffHtml(cur.exists ? cur.content : "", d.content);
      if (cur.exists && !r.changed) return toast("这个版本和现在的内容一样，不用回滚");
      modal({
        title: "回滚到 " + full(d.time) + " 的版本", wide: true, ok: "确认回滚", focus: false,
        body: '<div class="hint">' + (cur.exists ? "回滚后的变化（红色删掉，绿色恢复）" : "这条配置现在已经被删除，回滚会重新创建它") + "</div>" + r.html,
        onOk: async () => {
          await call("nc/configPublish", { ns: S.ns, dataId: c.dataId, group: c.group, content: d.content, type: (cur.exists && cur.type) || d.type || "text", desc: cur.exists ? cur.desc : "", appName: cur.exists ? cur.appName : d.appName, tags: cur.exists ? cur.tags : "", casMd5: cur.exists ? cur.md5 : "" });
          toast("已回滚");
          S.cfg.hpage = 1; renderHist();
        },
      });
    } catch (e) { toast(e.message || String(e)); }
  }

  // ───────── 服务 ─────────
  function renderSvc() {
    if (S.svc.page === "detail") return renderSvcDetail();
    const q = S.svc.q;
    $("view").innerHTML =
      '<div class="bar"><input class="dbx-input" id="sq-name" placeholder="服务名" value="' + esc(q.name) + '" /><input class="dbx-input" id="sq-group" placeholder="分组名" value="' + esc(q.group) + '" />' +
      '<button class="dbx-btn dbx-btn--primary" data-act="svc-search" type="button">查询</button><button class="dbx-btn" data-act="svc-reset" type="button">重置</button><span class="sp"></span>' + roHint() +
      '<button class="dbx-btn" data-act="svc-new" type="button"' + (ro() ? ' disabled title="只读模式不能新建"' : "") + ">+ 新建服务</button></div><div id=\"sl\">" + loading() + "</div>";
    loadSvcs();
  }
  async function loadSvcs() {
    const t = ++S.seq;
    try {
      const r = await call("nc/services", { ns: S.ns, name: S.svc.q.name, group: S.svc.q.group, pageNo: S.svc.pageNo, pageSize: PAGE });
      if (t !== S.seq) return;
      S.svc.data = r;
      $("sl").innerHTML = r.items.length
        ? '<div class="tblw"><table class="tbl"><thead><tr><th>服务名</th><th>分组</th><th>集群数</th><th>实例数</th><th>健康实例</th><th></th></tr></thead><tbody>' + r.items.map((s, i) => '<tr class="click" data-act="svc-open" data-i="' + i + '"><td class="cut"><b>' + esc(s.name) + "</b></td><td>" + esc(s.group) + "</td><td>" + s.clusterCount + "</td><td>" + s.ipCount + '</td><td><span class="badge ' + (s.ipCount && s.healthy < s.ipCount ? "warn" : "ok") + '">' + s.healthy + " / " + s.ipCount + '</span></td><td class="acts"><button data-act="svc-open" data-i="' + i + '">详情</button>' + (ro() ? "" : '<button class="bad" data-act="svc-del" data-i="' + i + '">删除</button>') + "</td></tr>").join("") + "</tbody></table></div>" + pager("svc", r.total, S.svc.pageNo, PAGE)
        : '<div class="empty">没有服务。</div>';
    } catch (e) { if (t === S.seq) $("sl").innerHTML = failBox(e); }
  }
  function openSvc(name, group) { S.svc.page = "detail"; S.svc.cur = { name, group }; S.svc.cluster = ""; render(); }
  function renderSvcDetail() {
    const c = S.svc.cur;
    $("view").innerHTML = '<div class="dtop"><button class="dbx-btn" data-act="svc-back" type="button">← 返回列表</button><span class="title">' + esc(c.name) + '</span><span class="badge">' + esc(c.group) + '</span><span class="badge">' + esc(nsName(S.ns)) + '</span><span class="sp"></span>' + roHint() + '<button class="dbx-btn" data-act="svc-subs" type="button">订阅者</button>' + (ro() ? "" : '<button class="dbx-btn" data-act="svc-edit" type="button">编辑服务</button>') + '</div><div id="sd">' + loading() + "</div>";
    loadSvcDetail();
  }
  async function loadSvcDetail() {
    const t = ++S.seq, c = S.svc.cur;
    try {
      const [d, i] = await Promise.all([call("nc/service", { ns: S.ns, name: c.name, group: c.group }), call("nc/instances", { ns: S.ns, name: c.name, group: c.group, cluster: S.svc.cluster, pageSize: 200 })]);
      if (t !== S.seq) return;
      S.svc.detail = d; S.svc.inst = i;
      const md = Object.keys(d.metadata).map(k => "<span>" + esc(k + "=" + d.metadata[k]) + "</span>").join("");
      $("sd").innerHTML =
        '<div class="card"><div class="kv"><span class="k">保护阈值</span><span class="v">' + d.protectThreshold + '</span><span class="k">选择器</span><span class="v">' + esc(d.selector) + '</span><span class="k">元数据</span><span class="v"><span class="attrs">' + (md || '<span class="hint">无</span>') + '</span></span><span class="k">集群</span><span class="v">' + (d.clusters.map(x => esc(x.name) + (x.checker ? " · " + esc(x.checker) : "")).join("，") || "—") + "</span></div></div>" +
        '<div class="bar"><b>实例</b><span class="hint">' + i.total + ' 个</span><select id="icluster"><option value="">全部集群</option>' + d.clusters.map(x => '<option value="' + esc(x.name) + '"' + (x.name === S.svc.cluster ? " selected" : "") + ">" + esc(x.name) + "</option>").join("") + "</select></div>" +
        (i.items.length
          ? '<div class="tblw"><table class="tbl"><thead><tr><th>IP</th><th>端口</th><th>集群</th><th>临时</th><th>权重</th><th>健康</th><th>状态</th><th>元数据</th><th></th></tr></thead><tbody>' + i.items.map((x, k) => '<tr><td>' + esc(x.ip) + "</td><td>" + x.port + "</td><td>" + esc(x.cluster) + "</td><td>" + (x.ephemeral ? "是" : "否") + "</td><td>" + x.weight + '</td><td><span class="badge ' + (x.healthy ? "ok" : "bad") + '">' + (x.healthy ? "健康" : "不健康") + '</span></td><td><span class="badge ' + (x.enabled ? "ok" : "warn") + '">' + (x.enabled ? "已上线" : "已下线") + '</span></td><td class="cut" title="' + esc(JSON.stringify(x.metadata)) + '">' + esc(Object.keys(x.metadata).map(m => m + "=" + x.metadata[m]).join(", ")) + '</td><td class="acts">' + (ro() ? "" : '<button data-act="inst-edit" data-i="' + k + '">编辑</button><button class="' + (x.enabled ? "bad" : "") + '" data-act="inst-toggle" data-i="' + k + '">' + (x.enabled ? "下线" : "上线") + "</button>") + "</td></tr>").join("") + "</tbody></table></div>"
          : '<div class="empty">没有实例。</div>');
    } catch (e) { if (t === S.seq) $("sd").innerHTML = failBox(e); }
  }
  const mdText = o => JSON.stringify(o || {}, null, 2);
  function parseMd(s) {
    const t = String(s || "").trim();
    if (!t) return {};
    let o; try { o = JSON.parse(t); } catch (e) { throw new Error("元数据要写成 JSON，例如 {\"version\":\"1.0\"}"); }
    if (!o || typeof o !== "object" || Array.isArray(o)) throw new Error("元数据要是一个 JSON 对象");
    return o;
  }
  function instDialog(x) {
    const c = S.svc.cur;
    modal({
      title: "编辑实例 " + x.ip + ":" + x.port, ok: "保存",
      body: field("权重（0 ~ 10000）", input("ie-w", x.weight, "", 'type="number" min="0" max="10000" step="0.1"')) + '<label class="fld chk"><input type="checkbox" id="ie-en"' + (x.enabled ? " checked" : "") + " />上线（不勾选就是下线，不再接收流量）</label>" + field("元数据（JSON）", '<textarea class="dbx-input mono" id="ie-md" rows="5" spellcheck="false"></textarea>'),
      onOk: async () => {
        await call("nc/instanceUpdate", { ns: S.ns, name: c.name, group: c.group, ip: x.ip, port: x.port, cluster: x.cluster, ephemeral: x.ephemeral, weight: Number(val("ie-w")), enabled: $("ie-en").checked, metadata: parseMd(val("ie-md")) });
        toast("已保存"); loadSvcDetail();
      },
    });
    $("ie-md").value = mdText(x.metadata);
  }
  function svcDialog(d) {
    const isNew = !d;
    modal({
      title: isNew ? "新建服务" : "编辑服务 " + d.name, ok: "保存",
      body: field("服务名", input("se-name", isNew ? "" : d.name, "", isNew ? "" : "readonly")) + field("分组", input("se-group", isNew ? "DEFAULT_GROUP" : d.group, "", isNew ? "" : "readonly")) + field("保护阈值（0 ~ 1）", input("se-th", isNew ? 0 : d.protectThreshold, "", 'type="number" min="0" max="1" step="0.1"')) + field("元数据（JSON）", '<textarea class="dbx-input mono" id="se-md" rows="4" spellcheck="false"></textarea>') + field("选择器", '<select id="se-sel"><option value="none"' + (!isNew && d.selector === "label" ? "" : " selected") + '>none（不使用）</option><option value="label"' + (!isNew && d.selector === "label" ? " selected" : "") + ">label</option></select>") + '<div id="se-expwrap">' + field("label 表达式", input("se-exp", "", "例如 CONSUMER.label.A=PROVIDER.label.A")) + "</div>",
      onOk: async () => {
        const name = val("se-name").trim(), group = val("se-group").trim();
        await call("nc/serviceSave", { ns: S.ns, name, group, protectThreshold: Number(val("se-th")), metadata: parseMd(val("se-md")), selector: val("se-sel"), expression: val("se-exp"), isNew });
        toast("已保存");
        if (isNew) { S.svc.pageNo = 1; renderSvc(); } else loadSvcDetail();
      },
    });
    $("se-md").value = mdText(isNew ? {} : d.metadata);
  }
  async function showSubs() {
    const c = S.svc.cur;
    modal({ title: "订阅者：" + c.name, body: loading(), focus: false });
    try {
      const r = await call("nc/subscribers", { ns: S.ns, name: c.name, group: c.group });
      const body = document.querySelector("#mask .dbody");
      if (!body) return;
      body.innerHTML = !r.supported ? '<div class="empty">这个版本的 Nacos 不提供订阅者查询。</div>' : r.items.length ? '<div class="tblw"><table class="tbl"><thead><tr><th>地址</th><th>应用</th><th>客户端</th></tr></thead><tbody>' + r.items.map(x => "<tr><td>" + esc(x.addr) + "</td><td>" + esc(x.app) + "</td><td>" + esc(x.agent) + "</td></tr>").join("") + "</tbody></table></div>" : '<div class="empty">没有订阅者。</div>';
    } catch (e) { const body = document.querySelector("#mask .dbody"); if (body) body.innerHTML = failBox(e); }
  }

  // ───────── 命名空间 ─────────
  async function renderNsTab() {
    const t = ++S.seq;
    $("view").innerHTML = loading();
    try {
      const r = await call("nc/namespaces");
      if (t !== S.seq) return;
      S.nss = r; S.ns = r.current || "";
      $("view").innerHTML = '<div class="bar"><b>命名空间</b><span class="hint">' + r.items.length + ' 个</span><span class="sp"></span>' + roHint() + '<button class="dbx-btn" data-act="ns-new" type="button"' + (ro() ? " disabled" : "") + '>+ 新建命名空间</button></div><div class="tblw"><table class="tbl"><thead><tr><th>名称</th><th>ID</th><th>描述</th><th>配置数</th><th></th></tr></thead><tbody>' +
        r.items.map((n, i) => "<tr><td><b>" + esc(n.name) + "</b></td><td class=\"mono\">" + esc(n.id || "public（空）") + '</td><td class="cut">' + esc(n.desc) + "</td><td>" + n.configCount + (n.quota ? " / " + n.quota : "") + '</td><td class="acts"><button data-act="ns-use" data-i="' + i + '">去配置管理</button>' + (ro() || !n.id ? "" : '<button data-act="ns-edit" data-i="' + i + '">编辑</button><button class="bad" data-act="ns-del" data-i="' + i + '">删除</button>') + "</td></tr>").join("") + "</tbody></table></div>";
    } catch (e) { if (t === S.seq) $("view").innerHTML = failBox(e); }
  }
  function nsDialog(n) {
    const isNew = !n;
    modal({
      title: isNew ? "新建命名空间" : "编辑命名空间", ok: "保存",
      body: field("名称", input("ne-name", isNew ? "" : n.name)) + (isNew ? field("ID（可空，不填自动生成）", input("ne-id", "", "只能含字母、数字、_ - . :")) : field("ID", input("ne-id", n.id, "", "readonly"))) + field("描述", input("ne-desc", isNew ? "" : n.desc)),
      onOk: async () => {
        await call(isNew ? "nc/nsCreate" : "nc/nsUpdate", { id: val("ne-id").trim(), name: val("ne-name").trim(), desc: val("ne-desc").trim() });
        toast("已保存"); S.nss = await call("nc/namespaces"); renderNsTab();
      },
    });
  }

  // ───────── 集群 ─────────
  async function renderCluster() {
    const t = ++S.seq;
    $("view").innerHTML = loading();
    try {
      const r = await call("nc/cluster");
      if (t !== S.seq) return;
      $("view").innerHTML = r.items.length ? '<div class="tblw"><table class="tbl"><thead><tr><th>节点</th><th>状态</th><th>版本</th><th>最近刷新</th><th>失败次数</th></tr></thead><tbody>' + r.items.map(n => "<tr><td><b>" + esc(n.address) + '</b></td><td><span class="badge ' + (n.state === "UP" ? "ok" : "warn") + '">' + esc(n.state) + "</span></td><td>" + esc(n.version) + "</td><td>" + full(n.lastRefresh) + "</td><td>" + n.failCount + "</td></tr>").join("") + "</tbody></table></div>" : '<div class="empty">没有节点信息。</div>';
    } catch (e) { if (t === S.seq) $("view").innerHTML = failBox(e); }
  }

  // ───────── 权限 ─────────
  const AUTH_KINDS = [["users", "用户"], ["roles", "角色"], ["permissions", "权限"]];
  function renderAuth() {
    const a = S.auth;
    $("view").innerHTML = '<div class="bar"><div class="seg">' + AUTH_KINDS.map(k => '<button type="button" data-act="auth-kind" data-k="' + k[0] + '" class="' + (a.kind === k[0] ? "on" : "") + '">' + k[1] + "</button>").join("") + '</div><input class="dbx-input" id="aq" placeholder="' + (a.kind === "users" ? "按用户名搜索" : "按角色搜索") + '" value="' + esc(a.q) + '" /><button class="dbx-btn dbx-btn--primary" data-act="auth-search" type="button">查询</button><span class="sp"></span>' + roHint() + '<button class="dbx-btn" data-act="auth-new" type="button"' + (ro() ? " disabled" : "") + ">+ 新建</button></div><div id=\"al\">" + loading() + "</div>";
    loadAuth();
  }
  async function loadAuth() {
    const t = ++S.seq, a = S.auth;
    try {
      const r = await call("nc/authList", { kind: a.kind, search: a.q, pageNo: a.pageNo, pageSize: PAGE });
      if (t !== S.seq) return;
      a.data = r;
      const cols = a.kind === "users" ? ["用户名"] : a.kind === "roles" ? ["角色", "用户名"] : ["角色", "资源", "动作"];
      const cells = it => a.kind === "users" ? [it.username] : a.kind === "roles" ? [it.role, it.username] : [it.role, it.resource, it.action];
      $("al").innerHTML = r.items.length ? '<div class="tblw"><table class="tbl"><thead><tr>' + cols.map(c => "<th>" + c + "</th>").join("") + "<th></th></tr></thead><tbody>" + r.items.map((it, i) => "<tr>" + cells(it).map(c => "<td>" + esc(c) + "</td>").join("") + '<td class="acts">' + (ro() ? "" : (a.kind === "users" ? '<button data-act="auth-pw" data-i="' + i + '">改密码</button>' : "") + '<button class="bad" data-act="auth-del" data-i="' + i + '">删除</button>') + "</td></tr>").join("") + "</tbody></table></div>" + pager("auth", r.total, a.pageNo, PAGE) : '<div class="empty">没有数据。</div>';
    } catch (e) { if (t === S.seq) $("al").innerHTML = failBox(e); }
  }
  function authDialog() {
    const k = S.auth.kind;
    const body = k === "users" ? field("用户名", input("au-user", "")) + field("密码", pw("au-pass", "")) : k === "roles" ? field("角色", input("au-role", "", "例如 ROLE_ADMIN")) + field("绑定的用户名", input("au-user", "")) : field("角色", input("au-role", "")) + field("资源", input("au-res", "", "命名空间ID:Group:Data ID，例如 dev-ns:*:*")) + field("动作", '<select id="au-act"><option value="r">r（读）</option><option value="w">w（写）</option><option value="rw" selected>rw（读写）</option></select>');
    modal({
      title: "新建" + AUTH_KINDS.find(x => x[0] === k)[1], ok: "创建", body,
      onOk: async () => { await call("nc/authCreate", { kind: k, username: val("au-user").trim(), password: val("au-pass"), role: val("au-role").trim(), resource: val("au-res").trim(), action: val("au-act") }); toast("已创建"); loadAuth(); },
    });
  }

  // ───────── 事件 ─────────
  $("tabs").addEventListener("click", e => { const t = e.target.getAttribute && e.target.getAttribute("data-t"); if (!t) return; S.tab = t; render(); });
  $("refresh").addEventListener("click", () => reload());
  $("nssel").addEventListener("change", e => {
    S.ns = e.target.value;
    call("nc/setNamespace", { namespace: S.ns }).catch(() => {});
    S.cfg.page = "list"; S.cfg.pageNo = 1; S.svc.page = "list"; S.svc.pageNo = 1;
    render();
  });
  document.addEventListener("change", e => { if (e.target.id === "icluster") { S.svc.cluster = e.target.value; loadSvcDetail(); } });
  document.addEventListener("keydown", e => {
    if (e.key === "Escape") return closeModal();
    if (e.key === "Tab" && e.target.id === "ce-content" && !e.target.readOnly) {
      e.preventDefault();
      const el = e.target, s = el.selectionStart;
      el.value = el.value.slice(0, s) + "  " + el.value.slice(el.selectionEnd);
      el.selectionStart = el.selectionEnd = s + 2;
      el.dispatchEvent(new Event("input"));
      return;
    }
    if (e.key !== "Enter") return;
    const id = e.target.id;
    if (id === "cq-data" || id === "cq-group" || id === "cq-app") { readCfgQuery(); loadCfgs(); }
    else if (id === "sq-name" || id === "sq-group") { S.svc.q = { name: val("sq-name").trim(), group: val("sq-group").trim() }; S.svc.pageNo = 1; loadSvcs(); }
    else if (id === "aq") { S.auth.q = val("aq").trim(); S.auth.pageNo = 1; loadAuth(); }
    else if (S.tab === "conn" && (id === "url" || id === "username" || id === "password")) doConnect();
  });

  document.addEventListener("click", e => {
    const el = e.target.closest && e.target.closest("[data-act]");
    if (!el) return;
    const act = el.getAttribute("data-act"), i = Number(el.getAttribute("data-i"));
    const cfgItem = () => S.cfg.data.items[i];
    const svcItem = () => S.svc.data.items[i];
    if (act === "goto-conn") { S.tab = "conn"; render(); }
    else if (act === "connect") doConnect();
    else if (act === "disconnect") call("nc/disconnect").then(() => { S.status = { connected: false, saved: false, url: "", readonly: true }; S.nss = null; S.tab = "conn"; render(); }).catch(err => { $("connerr").textContent = err.message || String(err); });
    else if (act === "ro-toggle") call("nc/setReadonly", { readonly: !S.status.readonly }).then(r => { S.status.readonly = r.readonly; render(); toast(r.readonly ? "已改回只读" : "已允许修改，操作前请再确认一下环境"); }).catch(err => { $("connerr").textContent = err.message || String(err); });
    else if (act === "eye") { const inp = $(el.getAttribute("data-for")); if (inp) { const show = inp.type === "password"; inp.type = show ? "text" : "password"; el.innerHTML = show ? EYE_OFF : EYE; } }
    else if (act === "pg") {
      const k = el.getAttribute("data-k"), d = Number(el.getAttribute("data-d"));
      if (k === "cfg") { S.cfg.pageNo += d; loadCfgs(); } else if (k === "svc") { S.svc.pageNo += d; loadSvcs(); } else if (k === "hist") { S.cfg.hpage += d; $("hd").innerHTML = ""; loadHist(); } else if (k === "auth") { S.auth.pageNo += d; loadAuth(); }
    }
    // 配置
    else if (act === "cfg-search") { readCfgQuery(); loadCfgs(); }
    else if (act === "cfg-reset") { S.cfg.q = { dataId: "", group: "", appName: "", mode: "blur" }; S.cfg.pageNo = 1; renderCfg(); }
    else if (act === "cfg-new") openCfg("", "", true);
    else if (act === "cfg-open") { e.stopPropagation(); const c = cfgItem(); openCfg(c.dataId, c.group); }
    else if (act === "cfg-hist") { e.stopPropagation(); const c = cfgItem(); openHist(c.dataId, c.group, "list"); }
    else if (act === "cfg-del") { e.stopPropagation(); const c = cfgItem(); deleteCfg(c.dataId, c.group, loadCfgs); }
    else if (act === "cfg-back") { S.cfg.page = "list"; render(); }
    else if (act === "cfg-save") saveCfg();
    else if (act === "cfg-hist-cur") openHist(S.cfg.cur.dataId, S.cfg.cur.group, "edit");
    else if (act === "cfg-lis") showListeners();
    else if (act === "cfg-clone") cloneCfg();
    else if (act === "cfg-del-cur") deleteCfg(S.cfg.cur.dataId, S.cfg.cur.group, () => { S.cfg.page = "list"; render(); });
    else if (act === "hist-back") { if (S.cfg.from === "edit") openCfg(S.cfg.cur.dataId, S.cfg.cur.group); else { S.cfg.page = "list"; render(); } }
    else if (act === "hist-open") openHistItem(i);
    else if (act === "hist-diff") histDiff();
    else if (act === "hist-rollback") histRollback();
    // 服务
    else if (act === "svc-search") { S.svc.q = { name: val("sq-name").trim(), group: val("sq-group").trim() }; S.svc.pageNo = 1; loadSvcs(); }
    else if (act === "svc-reset") { S.svc.q = { name: "", group: "" }; S.svc.pageNo = 1; renderSvc(); }
    else if (act === "svc-new") svcDialog(null);
    else if (act === "svc-open") { e.stopPropagation(); const s = svcItem(); openSvc(s.name, s.group); }
    else if (act === "svc-del") { e.stopPropagation(); const s = svcItem(); confirmBox("删除服务", "确定删除服务 <b>" + esc(s.name) + "</b> [" + esc(s.group) + "] 吗？<br><span class='hint'>服务下还有实例时 Nacos 不允许删除。</span>", "删除", async () => { await call("nc/serviceDelete", { ns: S.ns, name: s.name, group: s.group }); toast("已删除"); loadSvcs(); }); }
    else if (act === "svc-back") { S.svc.page = "list"; render(); }
    else if (act === "svc-edit") svcDialog(S.svc.detail);
    else if (act === "svc-subs") showSubs();
    else if (act === "inst-edit") instDialog(S.svc.inst.items[i]);
    else if (act === "inst-toggle") {
      const x = S.svc.inst.items[i], c = S.svc.cur, to = !x.enabled;
      const run = async () => { await call("nc/instanceUpdate", { ns: S.ns, name: c.name, group: c.group, ip: x.ip, port: x.port, cluster: x.cluster, ephemeral: x.ephemeral, weight: x.weight, enabled: to, metadata: x.metadata }); toast(to ? "已上线" : "已下线"); loadSvcDetail(); };
      if (to) run().catch(err => toast(err.message || String(err)));
      else confirmBox("下线实例", "确定下线 <b>" + esc(x.ip + ":" + x.port) + "</b> 吗？下线后它不再接收新的请求。", "下线", run);
    }
    // 命名空间
    else if (act === "ns-new") nsDialog(null);
    else if (act === "ns-edit") nsDialog(S.nss.items[i]);
    else if (act === "ns-del") { const n = S.nss.items[i]; confirmBox("删除命名空间", "确定删除 <b>" + esc(n.name) + "</b>（" + esc(n.id) + "）吗？<br><span class='hint'>里面还有配置或服务时，请先处理掉。</span>", "删除", async () => { await call("nc/nsDelete", { id: n.id }); toast("已删除"); S.nss = await call("nc/namespaces"); S.ns = S.nss.current || ""; renderNsTab(); }); }
    else if (act === "ns-use") { S.ns = S.nss.items[i].id; call("nc/setNamespace", { namespace: S.ns }).catch(() => {}); S.tab = "cfg"; S.cfg.page = "list"; S.cfg.pageNo = 1; render(); }
    // 权限
    else if (act === "auth-kind") { S.auth.kind = el.getAttribute("data-k"); S.auth.q = ""; S.auth.pageNo = 1; renderAuth(); }
    else if (act === "auth-search") { S.auth.q = val("aq").trim(); S.auth.pageNo = 1; loadAuth(); }
    else if (act === "auth-new") authDialog();
    else if (act === "auth-pw") {
      const u = S.auth.data.items[i];
      modal({ title: "修改密码：" + u.username, ok: "保存", body: field("新密码", pw("au-pass", "")), onOk: async () => { await call("nc/userPassword", { username: u.username, password: val("au-pass") }); toast("已修改"); } });
    }
    else if (act === "auth-del") {
      const it = S.auth.data.items[i], k = S.auth.kind;
      confirmBox("删除", "确定删除 <b>" + esc(k === "users" ? it.username : k === "roles" ? it.role + " ← " + it.username : it.role + " · " + it.resource + " · " + it.action) + "</b> 吗？", "删除", async () => { await call("nc/authDelete", { kind: k, username: it.username, role: it.role, resource: it.resource, action: it.action }); toast("已删除"); loadAuth(); });
    }
  });

  api.ready.then(reload);
})();
