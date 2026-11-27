import assert from "node:assert/strict";
import { createRequire } from "node:module";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { launch } from "./helpers.mjs";
import { PASS, startMockGrafana, USER } from "./mock-grafana.mjs";

const require = createRequire(import.meta.url);
const P = require(path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "plugins", "grafana", "bin", "panels.cjs"));

describe("grafana panels.cjs（变量、布局、结果解析）", () => {
  const dash = {
    templating: {
      list: [
        { name: "env", type: "custom", current: { value: "prod", text: "prod" }, options: [] },
        { name: "job", type: "query", multi: true, includeAll: true, current: { value: ["$__all"], text: ["All"] }, options: [{ text: "All", value: "$__all" }, { text: "a.b", value: "a.b" }, { text: "web", value: "web" }] },
      ],
    },
  };

  it("变量按数据源类型展开：Prometheus 正则、SQL 引号、显式格式", () => {
    const vars = P.buildVars(dash, {});
    assert.equal(P.substitute('x{env="$env",job=~"$job"}', vars, "prometheus"), 'x{env="prod",job=~"(a\\.b|web)"}');
    assert.equal(P.substitute("job in ($job)", vars, "mysql"), "job in ('a.b','web')");
    assert.equal(P.substitute("${job:csv} [[env]]", vars, "mysql"), "a.b,web prod");
    assert.equal(P.substitute("rate($__interval) $unknown", vars, "prometheus"), "rate($__interval) $unknown");
  });

  it("用户改了变量就用新的；多值回退到全部", () => {
    const vars = P.buildVars(dash, { env: "test" });
    assert.equal(P.substitute("$env", vars, "prometheus"), "test");
  });

  it("brief 取出单位、阈值和位置；layoutOf 把折叠行里的面板也展开", () => {
    const d = {
      panels: [
        { id: 1, type: "stat", title: "a", gridPos: { x: 0, y: 0, w: 6, h: 4 }, targets: [{ refId: "A" }], fieldConfig: { defaults: { unit: "percent", thresholds: { steps: [{ color: "red", value: null }, { color: "green", value: 3 }] } } } },
        { id: 2, type: "row", title: "r", collapsed: true, gridPos: { x: 0, y: 4, w: 24, h: 1 }, panels: [{ id: 3, type: "timeseries", title: "c", gridPos: { x: 0, y: 5, w: 12, h: 6 } }] },
      ],
    };
    const rows = P.layoutOf(d, P.buildVars(d, {}));
    assert.equal(rows.length, 2);
    assert.equal(rows[0].panels[0].unit, "percent");
    assert.equal(rows[0].panels[0].thresholds.length, 2);
    assert.equal(rows[0].panels[0].gridPos.w, 6);
    assert.equal(rows[1].title, "r");
    assert.equal(rows[1].collapsed, true);
    assert.equal(rows[1].panels[0].id, 3);
  });

  it("parseResults：时间序列带标签和统计、表格、错误", () => {
    const r = P.parseResults(
      {
        A: { frames: [{ schema: { fields: [{ name: "Time", type: "time" }, { name: "Value", type: "number", labels: { job: "api" } }] }, data: { values: [[1000, 2000, 3000], [1, 5, 3]] } }] },
        B: { frames: [{ schema: { name: "t", fields: [{ name: "p", type: "string" }, { name: "n", type: "number" }] }, data: { values: [["x", "y"], [1, 2]] } }] },
        C: { error: "boom", status: 400 },
      },
      { A: { legendFormat: "{{job}}!" }, B: {}, C: {} }
    );
    assert.equal(r.series.length, 1);
    assert.equal(r.series[0].name, "api!");
    assert.equal(r.series[0].stats.max, 5);
    assert.equal(r.series[0].stats.last, 3);
    assert.equal(r.tables.length, 1);
    assert.deepEqual(r.tables[0].rows[1], ["y", 2]);
    assert.equal(r.errors.length, 1);
    assert.match(r.errors[0], /boom/);
  });
});

describe("grafana 仪表盘文件夹树与面板数据", { concurrency: 1 }, () => {
  let mock;
  let plug;
  before(async () => {
    mock = await startMockGrafana();
    plug = launch("grafana");
    await plug.init();
    await plug.call("gf/connect", { url: mock.base, username: USER, password: PASS });
  });
  after(() => {
    plug?.stop();
    mock?.close();
  });

  it("gf/tree 返回文件夹层级、标签和收藏", async () => {
    const t = await plug.call("gf/tree");
    assert.deepEqual(t.folders.map(f => f.title).sort(), ["AI 看板", "API监控", "子目录"].sort());
    assert.equal(t.folders.find(f => f.uid === "f3").parent, "f2");
    const d1 = t.dashboards.find(d => d.uid === "d1");
    assert.equal(d1.folder, "f2");
    assert.deepEqual(d1.tags, ["api", "app"]);
    assert.equal(t.dashboards.find(d => d.uid === "d3").starred, true);
    assert.equal(t.dashboards.find(d => d.uid === "d2").folder, "");
  });

  it("gf/dash/view 返回时间范围、变量和按行分组的面板", async () => {
    const v = await plug.call("gf/dash/view", { uid: "d1" });
    assert.equal(v.title, "APP首页API监控");
    assert.equal(v.time.from, "now-3h");
    assert.deepEqual(v.vars.map(x => x.name), ["env", "job"]);
    assert.equal(v.vars[0].value, "prod");
    assert.equal(v.rows.length, 2);
    assert.equal(v.rows[0].title, "概览");
    assert.ok(v.rows[0].panels.some(p => p.type === "timeseries" && p.gridPos.w === 18));
    assert.equal(v.rows[1].collapsed, true);
    assert.equal(v.rows[1].panels[0].id, 8);
    await assert.rejects(plug.call("gf/dash/view", { uid: "../x" }), /不合法/);
  });

  it("gf/panel 把变量代入查询后去 /api/ds/query 取数据", async () => {
    mock.calls.length = 0;
    const r = await plug.call("gf/panel", { uid: "d1", panelId: 2, from: "now-1h", to: "now", vars: { env: "test" } });
    assert.equal(r.series.length, 2);
    assert.deepEqual(r.series.map(s => s.name).sort(), ["api", "web"]);
    assert.ok(r.series[0].points.length > 10);
    const q = mock.calls[0].queries[0];
    assert.equal(q.expr, 'sum by (job) (rate(http_requests_total{env="test",job=~"(api|web)"}[5m]))');
    assert.equal(q.datasource.uid, "prom1");
    assert.equal(mock.calls[0].from, "now-1h");

    const t = await plug.call("gf/panel", { uid: "d1", panelId: 4, from: "now-3h", to: "now" });
    assert.equal(t.tables[0].rows.length, 3);
    assert.match(mock.calls.at(-1).queries[0].rawSql, /env = 'prod' and job in \('api','web'\)/);
    assert.equal(mock.calls.at(-1).queries[0].datasource.uid, "sql1");
  });

  it("折叠行里的面板能查；出错的面板返回错误而不是抛异常；时间范围会校验", async () => {
    const m = await plug.call("gf/panel", { uid: "d1", panelId: 8, from: "now-3h", to: "now" });
    assert.equal(m.series.length, 2);
    const bad = await plug.call("gf/panel", { uid: "d1", panelId: 7, from: "now-3h", to: "now" });
    assert.ok(bad.errors.length >= 1);
    assert.match(bad.errors[0], /parse error/);
    mock.calls.length = 0;
    await plug.call("gf/panel", { uid: "d1", panelId: 2, from: "yesterday", to: "now; drop" });
    assert.match(mock.calls[0].from, /^now/);
    assert.equal(mock.calls[0].to, "now");
    await assert.rejects(plug.call("gf/panel", { uid: "d1", panelId: 999, from: "now-3h", to: "now" }), /面板/);
  });
});
