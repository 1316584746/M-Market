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
    assert.deepEqual(Object.keys(o.metrics).sort(), ["apdex", "cpm", "percentile", "resp", "sla"]);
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
    assert.equal(t.spans[2].logs[0].data[0].value, "Read timed out");
    assert.equal(t.spans[1].offset, 20);
    assert.equal((await p.call("sw/trace", { traceId: "nope" })).spans.length, 0);
    await assert.rejects(p.call("sw/trace", { traceId: 't1") { x }' }), /不合法/);
  });

  it("告警；AI 工具的文字结果不含密码", async () => {
    const p = await start();
    await p.call("sw/connect", { url: DASH_URL(mock.base), mode: "basic", username: USER, password: PASS });
    const a = await p.call("sw/alarms", { keyword: "ca-studio" });
    assert.equal(a.total, 1);
    assert.equal(a.items[0].scope, "Service");
    assert.match(mock.queries.at(-1), /keyword: "ca-studio"/);
    const names = (await p.call("mcp/tools")).tools.map(t => t.name).sort();
    assert.deepEqual(names, ["skywalking_alarms", "skywalking_endpoints", "skywalking_service_metrics", "skywalking_services", "skywalking_status", "skywalking_trace", "skywalking_traces"]);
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
