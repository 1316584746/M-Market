(function () {
  "use strict";
  const api = window.dbxPlugin;
  const $ = id => document.getElementById(id);
  const esc = s => String(s == null ? "" : s).replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  // M-Harness 的「设置 → 连接 → Redis」里选了连接：上下文里带 connectionId，每次调后台都带上，由宿主把地址 / 账号 / 密码交给后台
  const ctxCid = c => (c && typeof c.connectionId === "string" ? c.connectionId : "");
  let cid = "";
  const call = (m, p, ms) => api.invoke(m, cid ? Object.assign({}, p || {}, { connectionId: cid }) : p || {}, { timeoutMs: ms || 60000 });
  const val = id => ($(id) ? $(id).value : "");
  const pad = n => (n < 10 ? "0" : "") + n;
  const full = t => { if (!t) return "—"; const d = new Date(t); return d.getFullYear() + "-" + pad(d.getMonth() + 1) + "-" + pad(d.getDate()) + " " + pad(d.getHours()) + ":" + pad(d.getMinutes()) + ":" + pad(d.getSeconds()); };
  const loading = () => '<span class="hint">加载中…</span>';
  const failBox = e => '<div class="warn">' + esc((e && e.message) || String(e)) + "</div>";
  const fmtTtl = ms => (ms == null ? "?" : ms === -1 ? "永不过期" : ms < 0 ? "不存在" : ms < 1000 ? ms + " 毫秒" : ms < 60000 ? (ms / 1000).toFixed(ms < 10000 ? 1 : 0) + " 秒" : ms < 3600000 ? Math.round(ms / 60000) + " 分钟" : ms < 86400000 ? (ms / 3600000).toFixed(1) + " 小时" : (ms / 86400000).toFixed(1) + " 天");
  const fmtB = n => { n = Number(n); if (!Number.isFinite(n)) return ""; const u = ["B", "KB", "MB", "GB"]; let i = 0; while (n >= 1024 && i < u.length - 1) { n /= 1024; i++; } return (i ? n.toFixed(n >= 100 ? 0 : 1) : n) + " " + u[i]; };
  const TYPES = ["string", "hash", "list", "set", "zset", "stream"];

  const S = {
    tab: "keys", status: null, db: 0, seq: 0,
    keys: { q: "", type: "", items: [], cursor: "0", done: true, loading: false, err: "", ran: false, scanned: 0 },
    cur: null, curKey: "", detail: null, derr: "", dloading: false,
  };
  const rdonly = () => !S.status || S.status.readonly !== false;

  // ───────── 小工具 ─────────
  const EYE = '<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M1 12s4-7 11-7 11 7 11 7-4 7-11 7S1 12 1 12z"/><circle cx="12" cy="12" r="3"/></svg>';
  const EYE_OFF = '<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M17.94 17.94A10.07 10.07 0 0 1 12 19c-7 0-11-7-11-7a18.45 18.45 0 0 1 5.06-5.94"/><path d="M9.9 4.24A9.12 9.12 0 0 1 12 4c7 0 11 7 11 7a18.5 18.5 0 0 1-2.16 3.19"/><path d="M14.12 14.12a3 3 0 1 1-4.24-4.24"/><path d="M1 1l22 22"/></svg>';
  const pw = (id, ph) => '<span class="pw"><input class="dbx-input" id="' + id + '" type="password" placeholder="' + esc(ph) + '" autocomplete="off" /><button type="button" class="eye" data-act="eye" data-for="' + id + '" title="显示 / 隐藏" aria-label="显示 / 隐藏">' + EYE + "</button></span>";
  const field = (label, inner) => '<label class="fld">' + esc(label) + inner + "</label>";
  const input = (id, v, ph, extra) => '<input class="dbx-input" id="' + id + '" value="' + esc(v) + '" placeholder="' + esc(ph || "") + '" ' + (extra || "") + " />";

  let toastTimer = 0;
  function toast(msg) {
    let t = $("toast");
    if (!t) { t = document.createElement("div"); t.id = "toast"; t.className = "toast"; document.body.appendChild(t); }
    t.textContent = msg; t.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => { t.hidden = true; }, 2600);
  }
  function closeModal() { const m = $("mask"); if (m) m.remove(); }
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
  const confirmBox = (title, text, ok, onOk) => modal({ title, body: "<div>" + text + "</div>", ok, onOk, danger: true });

  // ───────── 外壳 ─────────
  function paintChip() {
    const s = S.status, el = $("chip");
    if (!s || !s.saved) { el.textContent = "未连接"; el.className = "chip"; el.title = ""; return; }
    if (!s.connected) { el.textContent = "连接失败"; el.className = "chip"; el.title = s.error || ""; return; }
    el.textContent = (s.fromHost && s.connName ? s.connName + " · " : "") + s.url.replace(/^rediss?:\/\//, "") + " · " + s.version + (s.mode && s.mode !== "standalone" ? " · " + s.mode : "") + (s.readonly ? " · 只读" : " · 可写");
    el.className = "chip " + (s.readonly ? "ok" : "rw");
    el.title = s.url + (s.tls ? "（TLS）" : "") + (s.readonly ? "" : "（可以修改，小心操作）");
  }
  function paintDb() {
    const sel = $("dbsel"), s = S.status;
    if (!s || !s.connected) { sel.hidden = true; return; }
    const known = new Map((s.dbs || []).map(d => [d.db, d.keys]));
    const nums = Array.from(new Set([...known.keys(), S.db, 0])).sort((a, b) => a - b);
    sel.innerHTML = nums.map(n => '<option value="' + n + '"' + (n === S.db ? " selected" : "") + ">db" + n + (known.has(n) ? "（" + known.get(n) + " 个键）" : "（空）") + "</option>").join("");
    sel.hidden = s.mode === "cluster";
  }
  function paintTabs() { Array.prototype.forEach.call($("tabs").querySelectorAll("button"), b => b.classList.toggle("on", b.getAttribute("data-t") === S.tab)); }
  const needConn = () => '<div class="empty">' + (S.status && S.status.saved ? "连不上 Redis：" + esc(S.status.error || "") : "还没有连接 Redis") + '<br><br><button type="button" class="dbx-btn dbx-btn--primary" data-act="goto-conn">去「连接」</button></div>';

  function render() {
    paintChip(); paintDb(); paintTabs();
    const v = $("view");
    v.className = S.tab === "keys" && S.status && S.status.connected ? "split" : "";
    if (S.tab === "conn") return renderConn();
    if (!S.status || !S.status.connected) { v.innerHTML = needConn(); return; }
    if (S.tab === "keys") renderKeys();
    else if (S.tab === "over") loadOver();
    else if (S.tab === "slow") loadSlow();
    else if (S.tab === "clients") loadClients();
    else if (S.tab === "config") renderConfig();
  }

  async function reload() {
    try { S.status = await call("rd/status"); } catch (e) { S.status = { saved: false, connected: false, error: e.message }; }
    if (!S.inited && S.status.connected) {
      S.inited = true;
      // 默认库是空的、别的库有键：直接打开有键的那个库
      if (S.status.dbs && S.status.dbs.length && !S.status.dbs.some(d => d.db === S.db)) S.db = S.status.dbs[0].db;
    }
    if (!S.status.saved || !S.status.connected) S.tab = S.tab === "conn" ? "conn" : S.status.saved ? S.tab : "conn";
    S.keys.ran = false;
    render();
  }

  // ───────── 键 ─────────
  const wrapQ = q => { q = q.trim(); return !q ? "*" : /[*?[\]]/.test(q) ? q : "*" + q + "*"; };
  function keyListHtml() {
    const K = S.keys;
    const rows = K.items.map((it, i) => '<div class="ki' + (it.key === S.curKey ? " on" : "") + '" data-act="key-open" data-i="' + i + '" title="' + esc(it.key) + '"><span class="ty ' + esc(it.type) + '">' + esc(it.type || "?") + '</span><span class="kn">' + esc(it.key) + '</span><span class="kt">' + (it.ttl == null || it.ttl === -1 ? "" : esc(fmtTtl(it.ttl))) + "</span></div>").join("");
    return (K.err ? '<div class="warn" style="padding:8px">' + esc(K.err) + "</div>" : "") + (rows || (K.loading ? '<div class="hint" style="padding:12px">扫描中…</div>' : K.ran ? '<div class="hint" style="padding:12px">没有匹配的键</div>' : "")) +
      "";
  }
  function keyFootHtml() {
    const K = S.keys;
    return '<span>已列出 ' + K.items.length + " 个" + (K.done ? "，已扫完" : "，还没扫完") + "</span>" + (!K.done ? '<button type="button" class="lnk" data-act="keys-more">' + (K.loading ? "扫描中…" : "再加载一批") + "</button>" : "") + '<span class="sp"></span>' + (!rdonly() ? '<button type="button" class="lnk" data-act="key-new">+ 新建键</button>' : "");
  }
  function renderKeys() {
    const K = S.keys;
    $("view").innerHTML = '<div class="kl"><div class="bar"><input class="dbx-input" id="kq" placeholder="键名（含 * ? 就按通配符，否则按包含）" value="' + esc(K.q) + '" /><select id="kt" title="类型"><option value="">全部类型</option>' + TYPES.map(t => '<option value="' + t + '"' + (K.type === t ? " selected" : "") + ">" + t + "</option>").join("") + '</select><button type="button" class="dbx-btn dbx-btn--primary" data-act="keys-search">搜索</button></div><div class="list" id="klist">' + keyListHtml() + '</div><div class="foot" id="kfoot">' + keyFootHtml() + '</div></div><div class="kd" id="kd">' + detailHtml() + "</div>";
    if (!K.ran && !K.loading) loadKeys(true);
  }
  function paintKeyList() {
    if ($("klist")) $("klist").innerHTML = keyListHtml();
    if ($("kfoot")) $("kfoot").innerHTML = keyFootHtml();
  }
  async function loadKeys(reset) {
    const K = S.keys;
    if (K.loading) return;
    const my = ++S.seq;
    if (reset) { K.items = []; K.cursor = "0"; K.done = false; K.err = ""; }
    K.loading = true; K.ran = true;
    paintKeyList();
    try {
      const r = await call("rd/keys", { db: S.db, match: wrapQ(K.q), type: K.type, cursor: K.cursor, limit: 100 });
      if (my !== S.seq && reset) return;
      K.items = K.items.concat(r.items);
      K.cursor = r.cursor; K.done = r.done;
    } catch (e) { K.err = e.message || String(e); K.done = true; }
    K.loading = false;
    paintKeyList();
  }
  function detailHtml() {
    if (!S.curKey) return '<div class="empty">点左边的键查看内容</div>';
    if (S.dloading && !S.detail) return loading();
    if (S.derr) return failBox({ message: S.derr });
    const d = S.detail;
    if (!d) return "";
    if (!d.exists) return '<div class="dtop"><span class="title">' + esc(d.key) + '</span></div><div class="empty">这个键不存在（可能已经过期或被删除）</div>';
    const rw = !rdonly();
    const v = d.value || {};
    let h = '<div class="dtop"><span class="ty ' + esc(d.type) + '">' + esc(d.type) + '</span><span class="title" title="' + esc(d.key) + '">' + esc(d.key) + "</span></div>";
    h += '<div class="dtop"><span class="badge">db' + d.db + '</span><span class="badge' + (d.ttl >= 0 && d.ttl < 60000 ? " warn" : "") + '">过期：' + esc(fmtTtl(d.ttl)) + "</span>" +
      (d.size != null ? '<span class="badge">' + (d.type === "string" ? fmtB(d.size) : d.size + " 项") + "</span>" : "") + (d.memory != null ? '<span class="badge">内存 ' + esc(fmtB(d.memory)) + "</span>" : "") + (d.encoding ? '<span class="badge">' + esc(d.encoding) + "</span>" : "") +
      '<span class="sp"></span><button type="button" class="dbx-btn" data-act="key-copy">复制键名</button>' +
      (rw ? '<button type="button" class="dbx-btn" data-act="key-ttl">过期时间</button><button type="button" class="dbx-btn" data-act="key-rename">改名</button><button type="button" class="dbx-btn danger" data-act="key-del">删除</button>' : "") + "</div>";
    if (v.kind === "string") {
      const hasJson = !!v.json;
      h += '<div class="dtop">' + (hasJson ? '<span class="seg"><button type="button" data-act="str-mode" data-m="json" class="' + (S.strMode !== "raw" ? "on" : "") + '">JSON</button><button type="button" data-act="str-mode" data-m="raw" class="' + (S.strMode === "raw" ? "on" : "") + '">原文</button></span>' : "") + (v.bin ? '<span class="badge warn">二进制（十六进制预览）</span>' : "") + (v.cut ? '<span class="badge warn">内容很长，只显示了前面一部分</span>' : "") + '<span class="sp"></span>' + (rw && !v.bin && !v.cut ? '<button type="button" class="dbx-btn" data-act="str-edit">编辑</button>' : "") + "</div>";
      h += '<pre class="view">' + esc(hasJson && S.strMode !== "raw" ? v.json : v.text) + "</pre>";
    } else if (v.kind === "hash") {
      h += table(["字段", "值"], v.items.map((x, i) => [esc(x.field), cellV(x.value), rw ? '<button type="button" data-act="h-edit" data-i="' + i + '">编辑</button><button type="button" class="bad" data-act="h-del" data-i="' + i + '">删除</button>' : ""]), rw, rw ? '<button type="button" class="dbx-btn" data-act="h-add">+ 添加字段</button>' : "");
      if (v.next && v.next !== "0") h += '<div class="bar" style="margin-top:8px"><button type="button" class="dbx-btn" data-act="more-cur">加载更多</button><span class="hint">共 ' + d.size + " 个字段，已显示 " + v.items.length + "</span></div>";
    } else if (v.kind === "list") {
      h += table(["#", "值"], v.items.map((x, i) => [x.i, cellV(x.value), rw ? '<button type="button" data-act="l-edit" data-i="' + i + '">编辑</button><button type="button" class="bad" data-act="l-del" data-i="' + i + '">删除</button>' : ""]), rw, rw ? '<button type="button" class="dbx-btn" data-act="l-add">+ 追加到末尾</button>' : "");
      h += pageBar(d, v);
    } else if (v.kind === "set") {
      h += table(["成员"], v.items.map((x, i) => [cellV(x.value), rw ? '<button type="button" class="bad" data-act="s-del" data-i="' + i + '">删除</button>' : ""]), rw, rw ? '<button type="button" class="dbx-btn" data-act="s-add">+ 添加成员</button>' : "");
      if (v.next && v.next !== "0") h += '<div class="bar" style="margin-top:8px"><button type="button" class="dbx-btn" data-act="more-cur">加载更多</button><span class="hint">共 ' + d.size + " 个成员，已显示 " + v.items.length + "</span></div>";
    } else if (v.kind === "zset") {
      h += table(["成员", "分数"], v.items.map((x, i) => [cellV(x.member), esc(x.score), rw ? '<button type="button" data-act="z-edit" data-i="' + i + '">改分数</button><button type="button" class="bad" data-act="z-del" data-i="' + i + '">删除</button>' : ""]), rw, rw ? '<button type="button" class="dbx-btn" data-act="z-add">+ 添加成员</button>' : "");
      h += pageBar(d, v);
    } else if (v.kind === "stream") {
      h += table(["ID", "内容"], v.items.map(x => [esc(x.id), x.fields.map(f => "<b>" + esc(f[0]) + "</b> = " + esc(f[1])).join("<br>")]), false, "");
      if (v.more) h += '<div class="hint" style="margin-top:6px">共 ' + d.size + " 条，只显示了最早的 " + v.items.length + " 条</div>";
    } else h += '<div class="empty">这种类型暂时只能看到类型和过期时间</div>';
    return h;
  }
  const cellV = x => esc(x.t) + (x.bin ? ' <span class="badge warn">二进制</span>' : "") + (x.cut ? ' <span class="badge">已截断</span>' : "");
  function table(head, rows, rw, addBtn) {
    const cols = head.length;
    return (addBtn ? '<div class="bar">' + addBtn + "</div>" : "") + '<div class="tblw"><table class="tbl"><thead><tr>' + head.map(x => "<th>" + esc(x) + "</th>").join("") + (rw ? "<th></th>" : "") + "</tr></thead><tbody>" +
      (rows.length ? rows.map(r => "<tr>" + r.slice(0, cols).map((c, i) => '<td' + (i === cols - 1 ? ' class="v"' : "") + ">" + c + "</td>").join("") + (rw ? '<td class="acts">' + (r[cols] || "") + "</td>" : "") + "</tr>").join("") : '<tr><td colspan="' + (cols + (rw ? 1 : 0)) + '" class="hint">（空）</td></tr>') + "</tbody></table></div>";
  }
  const pageBar = (d, v) => (v.offset > 0 || v.next != null ? '<div class="bar" style="margin-top:8px">' + (v.offset > 0 ? '<button type="button" class="dbx-btn" data-act="page-cur" data-o="' + Math.max(0, v.offset - 100) + '">上一页</button>' : "") + (v.next != null ? '<button type="button" class="dbx-btn" data-act="page-cur" data-o="' + v.next + '">下一页</button>' : "") + '<span class="hint">共 ' + d.size + " 项，当前 " + (v.offset + 1) + "–" + (v.offset + v.items.length) + "</span></div>" : "");

  async function openKey(key, extra) {
    S.curKey = key; S.derr = ""; S.dloading = true;
    if (!extra) { S.detail = null; S.strMode = "json"; }
    if ($("kd")) $("kd").innerHTML = detailHtml();
    paintKeyList();
    const my = ++S.seq;
    try {
      const d = await call("rd/key", Object.assign({ key, db: S.db }, extra || {}));
      if (my !== S.seq) return;
      // 「加载更多」：hash / set 把新的一页接在后面
      if (extra && extra.cursor && S.detail && S.detail.value && d.value && (d.value.kind === "hash" || d.value.kind === "set")) { d.value.items = S.detail.value.items.concat(d.value.items); }
      S.detail = d;
    } catch (e) { if (my !== S.seq) return; S.derr = e.message || String(e); }
    S.dloading = false;
    if ($("kd")) $("kd").innerHTML = detailHtml();
  }
  const refreshCur = () => (S.curKey ? openKey(S.curKey, { _keep: 1 }) : Promise.resolve());
  const reloadAfterWrite = async () => { S.keys.ran = false; await reload2(); };
  async function reload2() {
    try { S.status = await call("rd/status"); } catch (e) {}
    paintChip(); paintDb();
    if (S.tab === "keys") { loadKeys(true); refreshCur(); }
  }
  const W = async p => { await call("rd/write", Object.assign({ db: S.db }, p)); };

  // ───────── 修改对话框 ─────────
  const val2 = s => String(s == null ? "" : s);
  function editString() {
    const d = S.detail;
    modal({ title: "编辑 " + d.key, wide: true, ok: "保存", body: field("值", '<textarea class="dbx-input" id="ev" spellcheck="false">' + esc(d.value.text) + "</textarea>") + field("过期时间（秒，留空 = 保持现状）", input("et", "", "比如 3600", 'inputmode="numeric"')),
      onOk: async () => { await W({ op: "set", key: d.key, value: val("ev"), ttl: val("et").trim() || undefined, keepTtl: !val("et").trim() }); toast("已保存"); refreshCur(); } });
  }
  function newKey() {
    modal({ title: "新建键", body: field("键名", input("nk", "", "比如 user:100")) + field("类型", '<select id="nt">' + ["string", "hash", "list", "set", "zset"].map(t => '<option value="' + t + '">' + t + "</option>").join("") + "</select>") + '<div id="nfs">' + newFields("string") + "</div>" + field("过期时间（秒，留空 = 永不过期）", input("nex", "", "")),
      ok: "创建", onOk: async () => {
        const key = val("nk").trim(), t = val("nt");
        if (!key) throw new Error("键名不能为空");
        const ex = await call("rd/key", { key, db: S.db });
        if (ex.exists) throw new Error("这个键已经存在，请直接打开它修改");
        if (t === "string") await W({ op: "set", key, value: val("nv"), ttl: val("nex").trim() || undefined });
        else {
          if (t === "hash") await W({ op: "hset", key, field: val("nf"), value: val("nv") });
          else if (t === "list") await W({ op: "rpush", key, value: val("nv") });
          else if (t === "set") await W({ op: "sadd", key, value: val("nv") });
          else await W({ op: "zadd", key, value: val("nv"), score: val("ns") });
          if (val("nex").trim()) await W({ op: "expire", key, ttl: val("nex").trim() });
        }
        toast("已创建"); S.keys.q = key; reloadAfterWrite().then(() => openKey(key));
      } });
    $("nt").onchange = () => { $("nfs").innerHTML = newFields($("nt").value); };
  }
  const newFields = t => (t === "hash" ? field("字段名", input("nf", "", "")) : "") + (t === "zset" ? field("分数", input("ns", "0", "", 'inputmode="decimal"')) : "") + field(t === "string" ? "值" : t === "hash" ? "字段值" : "成员 / 元素", '<textarea class="dbx-input" id="nv" spellcheck="false" style="min-height:70px"></textarea>');
  function ttlDialog() {
    const d = S.detail;
    modal({ title: "过期时间：" + d.key, body: '<div class="hint">现在：' + esc(fmtTtl(d.ttl)) + "</div>" + field("多少秒后过期（留空并点「设为永不过期」可以取消过期）", input("tt", "", "比如 3600", 'inputmode="numeric"')),
      ok: "设置过期", onOk: async () => { await W({ op: "expire", key: d.key, ttl: val("tt").trim() }); toast("已设置"); refreshCur(); } });
    const f = document.querySelector(".dfoot");
    const b = document.createElement("button");
    b.type = "button"; b.className = "dbx-btn"; b.textContent = "设为永不过期";
    b.onclick = async () => { try { await W({ op: "persist", key: d.key }); closeModal(); toast("已设为永不过期"); refreshCur(); } catch (e) { $("derr").textContent = e.message || String(e); } };
    f.insertBefore(b, f.firstChild);
  }
  function renameDialog() {
    const d = S.detail;
    modal({ title: "改名：" + d.key, body: field("新键名", input("rn", d.key, "")) + '<div class="hint">新键名已经存在时不会覆盖。</div>', ok: "改名", onOk: async () => { const to = val("rn").trim(); await W({ op: "rename", key: d.key, to }); toast("已改名"); S.keys.q = to; reloadAfterWrite().then(() => openKey(to)); } });
  }
  function delKey() {
    const d = S.detail;
    confirmBox("删除键", "确定删除 <b class='mono'>" + esc(d.key) + "</b>（" + esc(d.type) + (d.size != null && d.type !== "string" ? "，" + d.size + " 项" : "") + "）吗？<br><span class='hint'>删除后无法恢复。</span>", "删除", async () => { await W({ op: "del", key: d.key }); toast("已删除"); S.curKey = ""; S.detail = null; reloadAfterWrite(); });
  }
  // 二进制 / 被截断的值在界面里看到的不是原文，改或删都会弄错
  function oddItem(it) {
    const x = it.value || it.member;
    if ((x && (x.bin || x.cut)) || (it.value && it.value.nil)) { toast("这一项是二进制或内容太长（已截断），不能在这里改"); return true; }
    return false;
  }
  function itemEdit(kind, i) {
    const d = S.detail, it = d.value.items[i];
    if (oddItem(it)) return;
    if (kind === "h") modal({ title: "编辑字段 " + it.field, body: field("值", '<textarea class="dbx-input" id="ev" spellcheck="false" style="min-height:90px">' + esc(it.value.t) + "</textarea>"), ok: "保存", onOk: async () => { await W({ op: "hset", key: d.key, field: it.field, value: val("ev") }); toast("已保存"); refreshCur(); } });
    if (kind === "l") modal({ title: "编辑第 " + it.i + " 项", body: field("值", '<textarea class="dbx-input" id="ev" spellcheck="false" style="min-height:90px">' + esc(it.value.t) + "</textarea>"), ok: "保存", onOk: async () => { await W({ op: "lset", key: d.key, index: it.i, value: val("ev") }); toast("已保存"); refreshCur(); } });
    if (kind === "z") modal({ title: "改分数：" + it.member.t, body: field("分数", input("ez", it.score, "", 'inputmode="decimal"')), ok: "保存", onOk: async () => { await W({ op: "zadd", key: d.key, value: it.member.t, score: val("ez") }); toast("已保存"); refreshCur(); } });
  }
  function itemAdd(kind) {
    const d = S.detail;
    const mk = (title, body, fn) => modal({ title, body, ok: "添加", onOk: async () => { await fn(); toast("已添加"); refreshCur(); } });
    const ta = (id, label) => field(label, '<textarea class="dbx-input" id="' + id + '" spellcheck="false" style="min-height:80px"></textarea>');
    if (kind === "h") mk("添加字段", field("字段名", input("af", "", "")) + ta("av", "值"), () => W({ op: "hset", key: d.key, field: val("af"), value: val("av") }));
    if (kind === "l") mk("追加到列表末尾", ta("av", "值"), () => W({ op: "rpush", key: d.key, value: val("av") }));
    if (kind === "s") mk("添加成员", ta("av", "成员"), () => W({ op: "sadd", key: d.key, value: val("av") }));
    if (kind === "z") mk("添加成员", ta("av", "成员") + field("分数", input("az", "0", "", 'inputmode="decimal"')), () => W({ op: "zadd", key: d.key, value: val("av"), score: val("az") }));
  }
  function itemDel(kind, i) {
    const d = S.detail, it = d.value.items[i];
    if (oddItem(it)) return;
    const label = kind === "h" ? it.field : kind === "l" ? "第 " + it.i + " 项" : kind === "z" ? it.member.t : it.value.t;
    confirmBox("删除", "确定从 <b class='mono'>" + esc(d.key) + "</b> 里删除 <b>" + esc(label.length > 80 ? label.slice(0, 80) + "…" : label) + "</b> 吗？", "删除", async () => {
      if (kind === "h") await W({ op: "hdel", key: d.key, field: it.field });
      else if (kind === "l") await W({ op: "lrem", key: d.key, value: it.value.t });
      else if (kind === "s") await W({ op: "srem", key: d.key, value: it.value.t });
      else await W({ op: "zrem", key: d.key, value: it.member.t });
      toast("已删除"); refreshCur();
    });
  }

  // ───────── 概览 / 慢查询 / 客户端 / 配置 ─────────
  const card = (l, v, sub) => '<div class="c"><span>' + esc(l) + "</span><b>" + esc(v) + "</b>" + (sub ? "<small>" + esc(sub) + "</small>" : "") + "</div>";
  async function loadOver() {
    $("view").innerHTML = loading();
    const my = ++S.seq;
    try {
      const o = await call("rd/overview");
      if (my !== S.seq || S.tab !== "over") return;
      const c = o.cards;
      $("view").innerHTML = '<h2>服务器概览</h2><div class="cards">' +
        card("版本", c.version, c.mode + " · " + (c.role || "")) + card("已运行", c.uptimeDays + " 天") + card("内存", c.memory, "峰值 " + c.memoryPeak + " · 上限 " + c.maxmemory + (c.maxmemoryPolicy ? " · " + c.maxmemoryPolicy : "")) +
        card("客户端", c.clients, "阻塞 " + c.blocked + " · 被拒绝 " + c.rejected) + card("每秒操作", c.opsPerSec, "累计 " + c.commands) + card("命中率", c.hitRate == null ? "—" : c.hitRate + "%", "命中 " + c.hits + " · 未命中 " + c.misses) +
        card("淘汰 / 过期的键", c.evicted + " / " + c.expired) + card("持久化", "RDB " + (c.rdbStatus || "?"), "AOF " + (c.aof ? "开" : "关") + (c.rdbLastSave ? " · 上次保存 " + full(c.rdbLastSave) : "")) +
        card("主从", c.role || "—", c.slaves ? "从节点 " + c.slaves + " 个" : c.masterLink ? "主链路 " + c.masterLink : "") + card("网络", "入 " + c.netIn, "出 " + c.netOut) + card("碎片率", c.fragmentation || "—") + "</div>" +
        "<h3>各库</h3>" + table(["库", "键数", "有过期的", "平均剩余过期"], o.dbs.map(d => ["db" + d.db, d.keys, d.expires, d.avgTtl ? fmtTtl(d.avgTtl) : "—"]), false, "") +
        "<h3>全部 INFO 字段</h3>" + o.sections.map(s => '<details class="sec"><summary>' + esc(s.section) + ' <span class="hint">' + s.items.length + ' 项</span></summary><div class="kvs">' + s.items.map(([k, v]) => '<span class="k">' + esc(k) + '</span><span class="vv">' + esc(v) + "</span>").join("") + "</div></details>").join("");
    } catch (e) { if (S.tab === "over") $("view").innerHTML = failBox(e); }
  }
  async function loadSlow() {
    $("view").innerHTML = loading();
    try {
      const r = await call("rd/slowlog", { count: 100 });
      if (S.tab !== "slow") return;
      $("view").innerHTML = '<h2>慢查询</h2><div class="hint" style="margin-bottom:8px">共 ' + r.total + " 条" + (r.thresholdUs != null ? "；超过 " + r.thresholdUs / 1000 + " 毫秒的命令会被记录" : "") + "</div>" +
        (r.items.length ? table(["ID", "时间", "耗时", "命令", "来源"], r.items.map(i => [i.id, full(i.time), i.ms + " ms", esc(i.cmd), esc(i.client + (i.name ? " (" + i.name + ")" : ""))]), false, "") : '<div class="empty">慢查询日志是空的</div>');
    } catch (e) { if (S.tab === "slow") $("view").innerHTML = failBox(e); }
  }
  async function loadClients() {
    $("view").innerHTML = loading();
    try {
      const r = await call("rd/clients");
      if (S.tab !== "clients") return;
      $("view").innerHTML = '<h2>客户端连接（' + r.total + "）</h2>" + table(["ID", "地址", "名称", "账号", "已连接", "空闲", "库", "最后命令"], r.items.map(i => [esc(i.id), esc(i.addr), esc(i.name || "—"), esc(i.user || "—"), i.age + " 秒", i.idle + " 秒", esc(i.db), esc(i.cmd)]), false, "");
    } catch (e) { if (S.tab === "clients") $("view").innerHTML = failBox(e); }
  }
  function renderConfig() {
    $("view").innerHTML = '<h2>配置</h2><div class="bar"><input class="dbx-input" id="cq" placeholder="按名字过滤，比如 maxmemory" value="' + esc(S.cfgQ || "") + '" /><button type="button" class="dbx-btn dbx-btn--primary" data-act="cfg-go">查询</button><span class="hint">只读（CONFIG GET）；名字里带 pass / secret / token 的值会被隐藏</span></div><div id="cres">' + loading() + "</div>";
    loadConfig();
  }
  async function loadConfig() {
    const q = (S.cfgQ || "").trim();
    try {
      const r = await call("rd/config", { pattern: q ? (/[*?[]/.test(q) ? q : "*" + q + "*") : "*" });
      if ($("cres")) $("cres").innerHTML = r.items.length ? table(["名称", "值"], r.items.map(i => [esc(i.key), esc(i.value)]), false, "") : '<div class="empty">没有匹配的配置项</div>';
    } catch (e) { if ($("cres")) $("cres").innerHTML = failBox(e); }
  }

  // ───────── 连接 ─────────
  async function renderConn() {
    let c = {};
    try { c = await call("rd/connInfo"); } catch (e) { $("view").innerHTML = failBox(e); return; }
    const s = S.status || {};
    if (c.fromHost) {
      // 连接来自 M-Harness：地址 / 账号 / 密码都在「设置 → 连接 → Redis」里管，这里只看信息和切换只读
      $("view").innerHTML = '<h2>连接</h2><div class="form"><div class="card"><div class="row"><b>' + esc(c.connName || "Redis") + "</b>" + (c.env ? '<span class="badge' + (c.prod ? " bad" : "") + '">' + esc(c.env) + "</span>" : "") + '<span class="sp"></span>' + (s.connected ? '<span class="badge ok">已连接</span>' : '<span class="badge bad">未连上</span>') + '</div><div class="mono" style="margin-top:6px">' + esc(c.url) + (c.username ? " · 账号 " + esc(c.username) : "") + (c.tls ? " · TLS" : "") + "</div>" + (s.error ? '<div class="warn" style="margin-top:6px">' + esc(s.error) + "</div>" : "") +
        '<div class="hint" style="margin-top:8px">这个连接来自 M-Harness「设置 → 连接 → Redis」，地址、账号、密码在那里修改；切换连接用插件顶部的连接栏。</div></div>' +
        '<h3>只读保护</h3><div class="card"><div class="row"><span class="badge ' + (c.readonly ? "ok" : "warn") + '">' + (c.readonly ? "现在是只读" : "现在可以修改") + "</span>" + (c.prod ? '<span class="hint">「生产」环境的连接只能只读</span>' : '<button type="button" class="dbx-btn" data-act="ro-toggle">' + (c.readonly ? "允许修改" : "改回只读") + "</button>") + '</div><div class="hint" style="margin-top:6px">只读时，界面里没有任何修改入口，插件也不会向 Redis 发出写命令。给 AI 的工具永远只读。</div></div><div class="warn" id="connerr"></div></div>';
      return;
    }
    S.hostConns = c.hostConns || [];
    // 还没保存过连接、M-Harness 的「连接」页里有 Redis：先用它的地址 / 账号 / 库号（只有一个就直接选上）
    const pre = !c.saved && S.hostConns.length === 1 ? S.hostConns[0] : null;
    const hostUrl = h => (h.tls ? "rediss://" : "redis://") + h.host + ":" + h.port;
    const hostBox = S.hostConns.length ? '<div class="card"><b>M-Harness「连接」里已配置的 Redis</b><div class="hint" style="margin:2px 0 6px">点「使用」会自动填好地址、账号和库号。密码是 M-Harness 加密保存的，插件读不到，这里要输入一次，之后保存在本插件里。</div>' + S.hostConns.map((h, i) => '<div class="row" style="margin-top:4px"><span class="badge">' + esc(h.env || "—") + "</span><b>" + esc(h.name) + '</b><span class="hint mono">' + esc(hostUrl(h) + (h.username ? " · " + h.username : "") + " · db" + h.db) + '</span><span class="sp"></span><button type="button" class="dbx-btn" data-act="use-host" data-i="' + i + '">使用</button></div>').join("") + "</div>" : "";
    $("view").innerHTML = '<h2>连接</h2><div class="form">' + hostBox +
      field("地址", input("c-url", c.saved ? (c.tls ? "rediss://" : "redis://") + c.host + ":" + c.port : pre ? hostUrl(pre) : "", "redis://主机:6379（TLS 用 rediss://，也可以直接写 主机:6379）")) +
      '<div class="row"><div style="flex:1;min-width:160px">' + field("账号（Redis 6+ ACL，没有就留空）", input("c-user", c.saved ? c.username || "" : pre ? pre.username : "", "")) + '</div><div style="flex:1;min-width:160px">' + field("密码", pw("c-pass", c.hasPassword ? "已保存（留空 = 不改）" : "")) + "</div></div>" +
      '<div class="row"><div style="width:160px">' + field("默认库", input("c-db", c.saved ? c.db : pre ? pre.db : 0, "0", 'inputmode="numeric"')) + '</div><label class="fld chk"><input type="checkbox" id="c-tls"' + ((c.saved ? c.tls : pre && pre.tls) ? " checked" : "") + ' /> 使用 TLS</label><label class="fld chk"><input type="checkbox" id="c-insec"' + (c.tlsInsecure ? " checked" : "") + ' /> 不校验证书（自签名证书）</label></div>' +
      '<div class="hint">只支持单个 Redis 节点（集群请连其中一个节点）。地址里带密码也行：redis://用户:密码@主机:6379/库号。账号密码只保存在本机。</div>' +
      '<div class="row"><button type="button" class="dbx-btn" data-act="conn-test">测试连接</button><button type="button" class="dbx-btn dbx-btn--primary" data-act="conn-save">保存并连接</button>' + (c.saved ? '<button type="button" class="dbx-btn" data-act="disconnect">断开并清除</button>' : "") + '<span id="ctest" class="hint"></span></div><div class="warn" id="connerr"></div>' +
      (c.saved ? '<h3>只读保护</h3><div class="card"><div class="row"><span class="badge ' + (c.readonly ? "ok" : "warn") + '">' + (c.readonly ? "现在是只读" : "现在可以修改") + '</span><button type="button" class="dbx-btn" data-act="ro-toggle">' + (c.readonly ? "允许修改" : "改回只读") + '</button></div><div class="hint" style="margin-top:6px">只读时，界面里没有任何修改入口，插件也不会向 Redis 发出写命令。给 AI 的工具永远只读。</div></div>' : "") + "</div>";
  }
  const formConn = () => ({ url: val("c-url").trim(), username: val("c-user").trim(), password: val("c-pass"), db: val("c-db").trim(), tls: $("c-tls").checked, tlsInsecure: $("c-insec").checked });

  // ───────── 事件 ─────────
  $("tabs").addEventListener("click", e => {
    const b = e.target.closest("button");
    if (!b) return;
    S.tab = b.getAttribute("data-t");
    render();
  });
  $("refresh").onclick = () => { S.keys.ran = false; reload(); };
  $("dbsel").onchange = () => { S.db = Number($("dbsel").value); S.keys.ran = false; S.curKey = ""; S.detail = null; S.tab = "keys"; render(); };
  document.addEventListener("keydown", e => {
    if (e.key === "Enter" && e.target && e.target.id === "kq") { S.keys.q = e.target.value; S.keys.type = val("kt"); loadKeys(true); }
    if (e.key === "Enter" && e.target && e.target.id === "cq") { S.cfgQ = e.target.value; loadConfig(); }
  });
  document.addEventListener("change", e => { if (e.target && e.target.id === "kt") { S.keys.q = val("kq"); S.keys.type = e.target.value; loadKeys(true); } });

  document.addEventListener("click", e => {
    const el = e.target.closest && e.target.closest("[data-act]");
    if (!el) return;
    const act = el.getAttribute("data-act"), i = Number(el.getAttribute("data-i"));
    if (act === "goto-conn") { S.tab = "conn"; render(); }
    else if (act === "eye") { const inp = $(el.getAttribute("data-for")); if (inp) { const show = inp.type === "password"; inp.type = show ? "text" : "password"; el.innerHTML = show ? EYE_OFF : EYE; } }
    else if (act === "use-host") {
      const h = (S.hostConns || [])[i];
      if (!h) return;
      $("c-url").value = (h.tls ? "rediss://" : "redis://") + h.host + ":" + h.port;
      $("c-user").value = h.username || "";
      $("c-db").value = h.db;
      $("c-tls").checked = !!h.tls;
      if ($("c-pass")) { $("c-pass").value = ""; $("c-pass").focus(); }
      $("ctest").textContent = "已填好「" + h.name + "」的地址，输入密码后点「保存并连接」";
    }
    else if (act === "conn-test") {
      $("ctest").textContent = "测试中…"; $("connerr").textContent = "";
      call("rd/connTest", formConn()).then(r => { $("ctest").innerHTML = '<span style="color:#16a34a">✓ 连接成功：Redis ' + esc(r.version) + "，" + esc(r.mode) + "（" + r.ms + " 毫秒）</span>"; }).catch(err => { $("ctest").textContent = ""; $("connerr").textContent = err.message || String(err); });
    }
    else if (act === "conn-save") {
      $("connerr").textContent = ""; $("ctest").textContent = "连接中…";
      call("rd/connSave", formConn()).then(async () => { S.db = Number(val("c-db")) || 0; S.keys = { q: "", type: "", items: [], cursor: "0", done: true, loading: false, err: "", ran: false, scanned: 0 }; S.curKey = ""; S.detail = null; await reload(); if (S.status && S.status.connected) { S.tab = "keys"; render(); toast("已连接"); } else { S.tab = "conn"; render(); $("connerr").textContent = (S.status && S.status.error) || "连接失败"; } }).catch(err => { $("ctest").textContent = ""; $("connerr").textContent = err.message || String(err); });
    }
    else if (act === "disconnect") confirmBox("断开并清除", "会清除保存的地址、账号和密码。", "清除", async () => { await call("rd/disconnect"); S.status = { saved: false, connected: false }; S.tab = "conn"; S.curKey = ""; S.detail = null; render(); });
    else if (act === "ro-toggle") call("rd/setReadonly", { readonly: !(S.status && S.status.readonly) }).then(r => { if (S.status) S.status.readonly = r.readonly; renderConn(); paintChip(); toast(r.readonly ? "已改回只读" : "已允许修改，操作前请再确认一下环境"); }).catch(err => { $("connerr").textContent = err.message || String(err); });
    // 键
    else if (act === "keys-search") { S.keys.q = val("kq"); S.keys.type = val("kt"); loadKeys(true); }
    else if (act === "keys-more") loadKeys(false);
    else if (act === "key-open") openKey(S.keys.items[i].key);
    else if (act === "key-copy") { try { Promise.resolve(api && typeof api.copy === "function" ? api.copy(S.detail.key) : navigator.clipboard.writeText(S.detail.key)).then(() => toast("已复制"), () => toast("复制失败")); } catch (err) { toast("复制失败"); } }
    else if (act === "str-mode") { S.strMode = el.getAttribute("data-m"); $("kd").innerHTML = detailHtml(); }
    else if (act === "more-cur") openKey(S.curKey, { cursor: S.detail.value.next });
    else if (act === "page-cur") openKey(S.curKey, { offset: Number(el.getAttribute("data-o")) });
    else if (act === "key-new") newKey();
    else if (act === "str-edit") editString();
    else if (act === "key-ttl") ttlDialog();
    else if (act === "key-rename") renameDialog();
    else if (act === "key-del") delKey();
    else if (/^[hlsz]-edit$/.test(act)) itemEdit(act[0], i);
    else if (/^[hlsz]-add$/.test(act)) itemAdd(act[0]);
    else if (/^[hlsz]-del$/.test(act)) itemDel(act[0], i);
    else if (act === "cfg-go") { S.cfgQ = val("cq"); loadConfig(); }
  });

  function resetAll() {
    S.status = null; S.db = 0; S.inited = false; S.curKey = ""; S.detail = null; S.derr = ""; S.tab = "keys";
    S.keys = { q: "", type: "", items: [], cursor: "0", done: true, loading: false, err: "", ran: false, scanned: 0 };
    closeModal();
  }
  api.ready.then(() => {
    cid = ctxCid(api.context);
    // 在 M-Harness 里换了连接：整个界面按新连接重新加载
    if (typeof api.onContext === "function") api.onContext(c => { const n = ctxCid(c); if (n !== cid) { cid = n; resetAll(); reload(); } });
    return reload();
  });
})();
