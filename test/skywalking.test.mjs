import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { launch } from "./helpers.mjs";
import { PASS, startMockSkywalking, USER } from "./mock-skywalking.mjs";

// ca-studio 的 base64 是 Y2Etc3R1ZGlv
const DASH_URL = (base) => `${base}/dashboard/GENERAL/Service/Y2Etc3R1ZGlv.1/General-Service`;

describe("skywalking", { concurrency: 1 }, () => {
  let mock;
  const running = [];
  before(async () => {
    mock = await startMockSkywalking();
  });
  after(() => {
    running.forEach(p => p.stop());
    mock?.close();
  });
  async function start() {
    const p = launch("skywalking");
    running.push(p);
    await p.init();
    return p;
  }

  it("没连接时说清楚；网关 401 提示选账号密码；密码错不保存且报错不带密码", async () => {
    const p = await start();
    const st = await p.call("sw/status");
    assert.equal(st.connected, false);
    assert.equal(st.saved, false);
    await assert.rejects(p.call("sw/services"), /还没有连接/);
    await assert.rejects(p.call("sw/connect", { url: "http://example.com", mode: "none" }), /https/);
    await assert.rejects(p.call("sw/connect", { url: "http://u:p@127.0.0.1:9", mode: "none" }), /地址里/);
    await assert.rejects(p.call("sw/connect", { url: mock.base, mode: "none" }), /网关要求登录/);
    await assert.rejects(p.call("sw/connect", { url: mock.base, mode: "basic", username: USER, password: "wrong-pass" }), e => {
      assert.match(e.message, /不对/);
      assert.equal(e.message.includes("wrong-pass"), false);
      return true;
    });
    assert.equal((await p.call("sw/status")).saved, false);
    mock.setMode("redirect");
    await assert.rejects(p.call("sw/connect", { url: mock.base, mode: "basic", username: USER, password: PASS }), /重定向/);
    mock.setMode("ok");
    assert.equal((await p.call("sw/status")).saved, false);
  });

  it("粘贴仪表盘地址就能连上，并把地址里的服务记成默认服务；密码不回传", async () => {
    const p = await start();
    const r = await p.call("sw/connect", { url: DASH_URL(mock.base), mode: "basic", username: USER, password: PASS });
    assert.equal(r.connected, true);
    assert.equal(r.url, mock.base);
    assert.equal(r.version, "10.1.0");
    assert.equal(r.service, "ca-studio");
    assert.equal(r.layer, "GENERAL");
    assert.ok(!JSON.stringify(r).includes(PASS));
    const st = await p.call("sw/status");
    assert.equal(st.connected, true);
    assert.equal(st.authMode, "basic");
    assert.equal(st.username, USER);
    assert.ok(!JSON.stringify(st).includes(PASS));
    // 账号没变、密码留空：沿用已保存的
    const again = await p.call("sw/connect", { url: mock.base, mode: "basic", username: USER, password: "" });
    assert.equal(again.connected, true);
    assert.equal(again.service, "ca-studio");
    const list = await p.call("sw/services");
    assert.deepEqual(list.items.map(s => s.name), ["ca-studio", "mysql:3306", "wk-crm"]);
    assert.equal(list.defaultService, "ca-studio");
    assert.equal(list.items.find(s => s.name === "mysql:3306").normal, false);
    await p.call("sw/default", { service: "wk-crm", layer: "GENERAL" });
    assert.equal((await p.call("sw/status")).service, "wk-crm");
    const off = await p.call("sw/disconnect");
    assert.equal(off.connected, false);
    await assert.rejects(p.call("sw/services"), /还没有连接/);
  });

  it("子路径、仪表盘页面地址：保留子路径、砍掉页面路径", async () => {
    const p = await start();
    const r = await p.call("sw/connect", { url: `${mock.base}/sw/dashboard/GENERAL/Service/Y2Etc3R1ZGlv.1/General-Service?x=1#top`, mode: "basic", username: USER, password: PASS });
    assert.equal(r.url, mock.base + "/sw");
    assert.equal(r.service, "ca-studio");
    assert.equal((await p.call("sw/services")).items.length, 3);
  });

  it("服务概览：响应时间 / 吞吐 / 成功率（百分数）/ Apdex / 百分位，空值是 null，时间戳按步长递增", async () => {
    const p = await start();
    await p.call("sw/connect", { url: mock.base, mode: "basic", username: USER, password: PASS });
    mock.queries.length = 0;
    const o = await p.call("sw/overview", { service: "ca-studio", range: "30m" });
    assert.equal(o.step, "MINUTE");
    assert.deepEqual(Object.keys(o.metrics).sort(), ["apdex", "cpm", "errs", "percentile", "resp", "sla"]);
    // 失败请求数 = 吞吐 × (1 - 成功率)，空值对空值
    assert.equal(o.metrics.errs.derived, true);
    assert.equal(o.metrics.errs.points.length, o.metrics.cpm.points.length);
    assert.ok(o.metrics.errs.last > 0 && o.metrics.errs.last < o.metrics.cpm.last);
    const resp = o.metrics.resp;
    assert.ok(resp.points.length >= 30 && resp.points.length <= 32);
    assert.equal(resp.points[2][1], null);
    assert.equal(resp.points[1][0] - resp.points[0][0], 60000);
    assert.ok(resp.last >= 120);
    assert.ok(o.metrics.sla.last > 98 && o.metrics.sla.last <= 100); // 9900 / 100
    assert.ok(o.metrics.apdex.last > 0.9 && o.metrics.apdex.last <= 1); // 9500 / 10000
    assert.deepEqual(o.metrics.percentile.map(x => x.label), ["P50", "P75", "P90", "P95", "P99"]);
    assert.equal(o.errors.length, 0);
    // 查询里是服务名、普通服务，没有 mutation
    const sql = mock.queries.find(x => /service_resp_time/.test(x));
    assert.match(sql, /serviceName: "ca-studio", normal: true/);
    assert.ok(mock.queries.every(x => !/mutation/i.test(x)));
    // 时间格式：分钟 yyyy-MM-dd HHmm（OAP 时区 +0800）
    assert.match(sql, /start: "\d{4}-\d{2}-\d{2} \d{4}", end: "\d{4}-\d{2}-\d{2} \d{4}", step: MINUTE/);
    const week = await p.call("sw/overview", { service: "ca-studio", range: "7d" });
    assert.equal(week.step, "HOUR");
    assert.match(mock.queries.at(-1), /start: "\d{4}-\d{2}-\d{2} \d{2}", end: "\d{4}-\d{2}-\d{2} \d{2}", step: HOUR/);
    const month = await p.call("sw/overview", { service: "ca-studio", range: "30d" });
    assert.equal(month.step, "DAY");
    const bad = await p.call("sw/overview", { service: "ca-studio", range: "100y" });
    assert.equal(bad.range, "30m");
    await assert.rejects(p.call("sw/overview", { service: "" }), /选择服务/);
  });

  it("某条指标出错只在 errors 里说，不影响其它；老版本没有 isEmptyValue 会去掉重试", async () => {
    const p = await start();
    await p.call("sw/connect", { url: mock.base, mode: "basic", username: USER, password: PASS });
    mock.setMode("apdex-fail");
    const o = await p.call("sw/overview", { service: "ca-studio", range: "15m" });
    assert.equal(o.metrics.apdex, undefined);
    assert.ok(o.metrics.resp.points.length > 5);
    assert.match(o.errors.join(";"), /Apdex.*not found/);
    mock.setMode("no-isEmpty");
    const old = await p.call("sw/overview", { service: "ca-studio", range: "15m" });
    assert.ok(old.metrics.resp.points.length > 5);
    assert.equal(old.errors.length, 0);
    mock.setMode("ok");
  });

  it("端点排行、实例", async () => {
    const p = await start();
    await p.call("sw/connect", { url: mock.base, mode: "basic", username: USER, password: PASS });
    const e = await p.call("sw/endpoints", { service: "ca-studio", range: "1h", top: 5 });
    assert.equal(e.slow[0].name, "POST:/api/promote/run");
    assert.equal(e.slow[0].value, 480);
    assert.equal(e.load[0].name, "GET:/health");
    assert.equal(e.lowSla[0].value, 91); // 9100 / 100
    assert.match(mock.queries.find(x => /endpoint_sla/.test(x)), /order: ASC/);
    assert.match(mock.queries.find(x => /endpoint_resp_time/.test(x)), /parentService: "ca-studio"/);
    const i = await p.call("sw/instances", { service: "ca-studio", range: "30m" });
    assert.equal(i.items[0].name, "ca-studio-1@10.0.0.1");
    assert.equal(i.items[0].attributes.find(a => a.name === "OS Name").value, "Linux");
    // 实例查询用的是服务 id（名字的 base64 + .1）
    assert.match(mock.queries.find(x => /listInstances/.test(x)), /serviceId: "Y2Etc3R1ZGlv.1"/);
  });

  it("看板：服务列表指标、拓扑（节点 + 调用线指标、去重、虚拟节点）、实例 JVM、端点下钻", async () => {
    const p = await start();
    await p.call("sw/connect", { url: mock.base, mode: "basic", username: USER, password: PASS });
    const st = await p.call("sw/serviceStats", { names: ["ca-studio", "wk-crm"], range: "1h" });
    assert.ok(st.items["ca-studio"].sla.last > 98);
    assert.ok(st.items["wk-crm"].resp.last >= 120);
    // 拓扑：当前服务及上下游
    const t = await p.call("sw/topology", { service: "ca-studio", range: "30m" });
    assert.equal(t.scope, "service");
    assert.deepEqual(t.nodes.map(x => x.name).sort(), ["User", "ca-studio", "mysql:3306", "wk-crm"]);
    assert.equal(t.calls.length, 3, "重复的调用线只留一条");
    assert.equal(t.nodes.find(x => x.name === "mysql:3306").real, false);
    assert.equal(t.nodes.find(x => x.name === "mysql:3306").stats, undefined, "虚拟节点不查服务指标");
    assert.ok(t.nodes.find(x => x.name === "ca-studio").stats.sla > 98);
    const rel = t.calls.find(c => c.id === "a-b");
    assert.ok(rel.stats.cpm > 0 && rel.stats.sla > 0);
    assert.ok(mock.queries.some(x => /scope: ServiceRelation, serviceName: "ca-studio", destServiceName: "wk-crm"/.test(x)));
    assert.ok(mock.queries.some(x => /destServiceName: "mysql:3306", normal: true, destNormal: false/.test(x)));
    // 全局
    const g = await p.call("sw/topology", { scope: "global" });
    assert.equal(g.scope, "global");
    assert.equal(g.nodes.length, 6);
    // 老版本没有服务视角的接口：退回全局图，本地裁成上下游
    mock.setMode("global-topo-only");
    try {
      const f = await p.call("sw/topology", { service: "ca-studio" });
      assert.deepEqual(f.nodes.map(x => x.name).sort(), ["User", "ca-studio", "mysql:3306", "wk-crm"]);
      assert.equal(f.calls.length, 3);
    } finally {
      mock.setMode("ok");
    }
    await p.call("sw/topology", { service: 'x" } mutation { drop' }).catch(() => {}); // 服务名只会被当成字符串，注入不出新语句
    assert.ok(mock.queries.every(x => !/\} mutation \{/.test(x)));
    // 实例 JVM
    const im = await p.call("sw/instanceMetrics", { service: "ca-studio", instance: "ca-studio-1@10.0.0.1", range: "30m" });
    assert.deepEqual(Object.keys(im.metrics).sort(), ["cpu", "cpm", "daemon", "heap", "heapMax", "nonheap", "oldGc", "oldGcN", "resp", "sla", "threads", "youngGc", "youngGcN"].sort());
    assert.equal(im.metrics.heap.unit, "bytes");
    assert.ok(mock.queries.some(x => /scope: ServiceInstance, serviceName: "ca-studio", serviceInstanceName: "ca-studio-1@10.0.0.1"/.test(x)));
    // 端点下钻
    const em = await p.call("sw/endpointMetrics", { service: "ca-studio", endpoint: "POST:/api/promote/run", range: "30m" });
    assert.deepEqual(Object.keys(em.metrics).sort(), ["cpm", "percentile", "resp", "sla"]);
    assert.equal(em.metrics.percentile.length, 5);
    assert.ok(mock.queries.some(x => /scope: Endpoint, serviceName: "ca-studio", endpointName: "POST:\/api\/promote\/run"/.test(x)));
    assert.ok(mock.queries.every(x => !/mutation/i.test(x)));
    // AI 工具
    assert.match((await p.tool("skywalking_topology", {})).text, /ca-studio → wk-crm/);
    assert.match((await p.tool("skywalking_instances", { service: "ca-studio" })).text, /ca-studio-1@10\.0\.0\.1/);
    assert.match((await p.tool("skywalking_instances", { service: "ca-studio", instance: "ca-studio-1@10.0.0.1" })).text, /堆内存已用/);
  });

  it("链路列表（可只看出错）、调用树按跨进程接起来、参数会校验", async () => {
    const p = await start();
    await p.call("sw/connect", { url: mock.base, mode: "basic", username: USER, password: PASS });
    const all = await p.call("sw/traces", { service: "ca-studio", range: "1h" });
    assert.deepEqual(all.items.map(t => t.traceId), ["t1", "t2"]);
    assert.equal(all.items[0].error, true);
    assert.equal(all.items[0].duration, 480);
    const err = await p.call("sw/traces", { service: "ca-studio", range: "1h", state: "ERROR", order: "BY_DURATION", minDuration: 100 });
    assert.deepEqual(err.items.map(t => t.traceId), ["t1"]);
    const sql = mock.queries.filter(x => /queryBasicTraces/.test(x)).at(-1);
    assert.match(sql, /traceState: ERROR/);
    assert.match(sql, /queryOrder: BY_DURATION/);
    assert.match(sql, /minTraceDuration: 100/);
    const evil = await p.call("sw/traces", { service: 'x" } mutation { drop', range: "1h", state: "ALL) { x }" });
    assert.ok(Array.isArray(evil.items)); // 服务名被当成字符串转义，state 回落到 ALL
    // 服务名只会以 base64 的 id 进查询，不会拼进语句里
    assert.ok(mock.queries.at(-1).includes(`serviceId: ${JSON.stringify(Buffer.from('x" } mutation { drop').toString("base64") + ".1")}`));
    assert.ok(!/mutation/.test(mock.queries.at(-1)));
    assert.match(mock.queries.at(-1), /traceState: ALL,/);

    const t = await p.call("sw/trace", { traceId: "t1" });
    assert.equal(t.total, 4);
    assert.equal(t.durationMs, 480);
    assert.deepEqual(t.spans.map(s => [s.depth, s.service, s.endpoint]), [
      [0, "ca-studio", "POST:/api/promote/run"],
      [1, "ca-studio", "Mysql/JDBC/PreparedStatement/execute"],
      [1, "ca-studio", "GET:/crm/student"],
      [2, "wk-crm", "GET:/crm/student"],
    ]);
    assert.equal(t.spans[2].error, true);
    assert.equal(t.spans[2].logs[0].data.find(d => d.key === "message").value, "Read timed out");
    assert.equal(t.spans[1].offset, 20);
    assert.equal((await p.call("sw/trace", { traceId: "nope" })).spans.length, 0);
    await assert.rejects(p.call("sw/trace", { traceId: 't1") { x }' }), /不合法/);
  });

  it("链路里的异常：类型、信息、堆栈单独列出；老版本 OAP 回 400 时换写法重试", async () => {
    const p = await start();
    await p.call("sw/connect", { url: mock.base, mode: "basic", username: USER, password: PASS });
    const t = await p.call("sw/trace", { traceId: "t1" });
    assert.equal(t.exceptions.length, 1);
    assert.equal(t.exceptions[0].kind, "java.net.SocketTimeoutException");
    assert.equal(t.exceptions[0].message, "Read timed out");
    assert.match(t.exceptions[0].stack, /CrmClient\.fetch\(CrmClient\.java:42\)/);
    assert.equal(t.exceptions[0].service, "ca-studio");
    assert.equal(t.spans[2].exception.kind, "java.net.SocketTimeoutException");
    assert.equal(t.spans[0].exception, null);
    assert.match((await p.tool("skywalking_trace", { trace_id: "t1" })).text, /异常 \[ca-studio\].*SocketTimeoutException[\s\S]*CrmClient\.java:42/);
    // 老版本：needTotal / 分钟粒度 / layer 字段都不认，回 400
    mock.setMode("legacy-traces");
    try {
      const all = await p.call("sw/traces", { service: "ca-studio", range: "1h" });
      assert.deepEqual(all.items.map(x => x.traceId), ["t1", "t2"]);
      const err = await p.call("sw/traces", { service: "ca-studio", range: "1h", state: "ERROR", minDuration: 100 });
      assert.deepEqual(err.items.map(x => x.traceId), ["t1"]);
      const last = mock.queries.filter(x => /queryBasicTraces/.test(x)).at(-1);
      assert.match(last, /step: SECOND/);
      assert.ok(!/needTotal/.test(last));
      const t2 = await p.call("sw/trace", { traceId: "t1" });
      assert.equal(t2.total, 4, "没有 layer 字段也能取到调用树");
    } finally {
      mock.setMode("ok");
    }
  });

  it("网页看板：读 OAP 里的仪表盘模板，按它的布局和表达式取数；单个组件出错不影响其它", async () => {
    const p = await start();
    await p.call("sw/connect", { url: DASH_URL(mock.base), mode: "basic", username: USER, password: PASS });
    const d = await p.call("sw/dashboard", { service: "ca-studio", range: "15m" });
    assert.equal(d.template.name, "General-Service");
    assert.deepEqual(d.tabs.map(t => t.name), ["Overview", "Instance", "Endpoint", "Trace"]);
    assert.ok(d.templates.some(t => t.name === "Virtual-Database-Service"));
    assert.ok(!d.templates.some(t => t.name === "General-Root"), "根页面模板不是服务看板");
    const by = t => d.widgets.find(w => w.title === t);
    const apdex = by("Service Apdex");
    assert.equal(apdex.kind, "card");
    assert.equal(apdex.items[0].unit, "apdex");
    assert.equal(by("Success Rate").items[0].unit, "%");
    const resp = by("Service Avg Response Time");
    assert.equal(resp.kind, "series");
    assert.equal(resp.unit, "ms");
    assert.equal(resp.series[0].name, "Avg Response Time");
    assert.ok(resp.series[0].points.length >= 14);
    assert.equal(resp.series[0].points[2][1], null, "没有数据的点是空的，不是 0");
    const pct = by("Service Response Time Percentile");
    assert.deepEqual(pct.series.map(s => s.name), ["P50", "P75", "P90", "P95", "P99"]);
    const top = by("Slow Endpoints (ms)");
    assert.equal(top.kind, "toplist");
    assert.equal(top.items[0].name, "POST:/api/promote/run");
    assert.equal(by("Broken Metric").kind, "error");
    assert.match(by("Broken Metric").error, /bad_metric/);
    assert.equal(d.widgets.find(w => w.kind === "text").text, "说明文字组件");
    // 布局原样带回来（24 栅格）
    assert.deepEqual([resp.x, resp.y, resp.w, resp.h], [6, 0, 6, 12]);

    const inst = await p.call("sw/dashboard", { service: "ca-studio", range: "15m", tab: 1 });
    const il = inst.widgets[0];
    assert.equal(il.kind, "table");
    assert.deepEqual(il.columns.map(c => c.label), ["Load", "Success Rate"]);
    assert.equal(il.rows[0].name, "ca-studio-1@10.0.0.1");
    assert.equal(il.rows[0].values[0], 300);
    assert.ok(mock.queries.some(x => /serviceInstanceName: "ca-studio-1@10.0.0.1"/.test(x) && /execExpression/.test(x)));
    const ep = await p.call("sw/dashboard", { service: "ca-studio", range: "15m", tab: 2 });
    assert.equal(ep.widgets[0].rows.length, 2);
    const tr = await p.call("sw/dashboard", { service: "ca-studio", range: "15m", tab: 3 });
    assert.equal(tr.widgets[0].kind, "link");
    assert.equal(tr.widgets[0].to, "traces");
    // 指定模板；数据库服务用数据库模板
    const db = await p.call("sw/dashboard", { service: "mysql:3306", range: "15m" });
    assert.equal(db.template.name, "Virtual-Database-Service");
    assert.ok(mock.queries.every(x => !/mutation/i.test(x)));

    // 老版本 OAP 没有 owner 字段：去掉后重试，仍然能出榜单
    mock.setMode("no-owner");
    try {
      const d2 = await p.call("sw/dashboard", { service: "ca-studio", range: "15m" });
      assert.equal(d2.widgets.find(w => w.title === "Slow Endpoints (ms)").kind, "toplist");
    } finally {
      mock.setMode("ok");
    }
    // 没有表达式查询（9.5 以前）：每个组件各自报原因，不是整页崩
    mock.setMode("no-mqe");
    try {
      const d3 = await p.call("sw/dashboard", { service: "ca-studio", range: "15m" });
      assert.ok(d3.widgets.filter(w => w.kind === "error").length >= 5);
    } finally {
      mock.setMode("ok");
    }
    mock.setMode("no-templates");
    try {
      await assert.rejects(p.call("sw/dashboard", { service: "ca-studio", range: "15m", refresh: true }), /getAllTemplates/);
    } finally {
      mock.setMode("ok");
    }
  });

  it("告警；AI 工具的文字结果不含密码", async () => {
    const p = await start();
    await p.call("sw/connect", { url: DASH_URL(mock.base), mode: "basic", username: USER, password: PASS });
    const a = await p.call("sw/alarms", { keyword: "ca-studio" });
    assert.equal(a.total, 1);
    assert.equal(a.items[0].scope, "Service");
    assert.match(mock.queries.at(-1), /keyword: "ca-studio"/);
    assert.ok(!/needTotal/.test(mock.queries.at(-1)), "9.7 不认 needTotal，要去掉重试");
    mock.setMode("ok-alarm-total"); // 老版本认 needTotal：第一种写法就成功
    try {
      assert.equal((await p.call("sw/alarms", { keyword: "ca-studio" })).total, 1);
      assert.match(mock.queries.at(-1), /needTotal: true/);
    } finally {
      mock.setMode("ok");
    }
    const names = (await p.call("mcp/tools")).tools.map(t => t.name).sort();
    assert.deepEqual(names, ["skywalking_alarms", "skywalking_endpoints", "skywalking_instances", "skywalking_service_metrics", "skywalking_services", "skywalking_status", "skywalking_topology", "skywalking_trace", "skywalking_traces"]);
    const all = [];
    all.push(await p.tool("skywalking_status", {}));
    all.push(await p.tool("skywalking_services", {}));
    all.push(await p.tool("skywalking_service_metrics", { range: "15m" })); // 省略服务名 → 默认服务 ca-studio
    all.push(await p.tool("skywalking_endpoints", {}));
    all.push(await p.tool("skywalking_traces", { only_error: true }));
    all.push(await p.tool("skywalking_trace", { trace_id: "t1" }));
    all.push(await p.tool("skywalking_alarms", {}));
    assert.ok(all.every(x => !x.isError), JSON.stringify(all.filter(x => x.isError)));
    const text = all.map(x => x.text).join("\n");
    assert.match(text, /ca-studio（最近 15m）/);
    assert.match(text, /POST:\/api\/promote\/run/);
    assert.match(text, /\[出错\]/);
    assert.match(text, /wk-crm/);
    assert.equal(text.includes(PASS), false);
    assert.equal(text.includes(Buffer.from(`${USER}:${PASS}`).toString("base64")), false);
  });
});
