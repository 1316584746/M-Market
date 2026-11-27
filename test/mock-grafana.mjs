// 假的 Grafana：文件夹（含嵌套）、带变量和各类面板的仪表盘、/api/ds/query 的数据帧。
// 测试和 `node scripts/dev-ui.mjs grafana` 共用。账号 admin / 密码 pw。
import http from "node:http";

export const USER = "admin";
export const PASS = "pw";

const panel = (id, type, title, x, y, w, h, extra = {}) => ({ id, type, title, gridPos: { x, y, w, h }, datasource: { type: "prometheus", uid: "prom1" }, ...extra });

export const DASH = {
  uid: "d1",
  title: "APP首页API监控",
  time: { from: "now-3h", to: "now" },
  templating: {
    list: [
      { name: "env", label: "环境", type: "custom", current: { text: "prod", value: "prod" }, options: [{ text: "prod", value: "prod", selected: true }, { text: "test", value: "test" }] },
      { name: "job", type: "query", multi: true, includeAll: true, current: { text: ["All"], value: ["$__all"] }, options: [{ text: "All", value: "$__all" }, { text: "api", value: "api" }, { text: "web", value: "web" }] },
    ],
  },
  panels: [
    { id: 10, type: "row", title: "概览", collapsed: false, gridPos: { x: 0, y: 0, w: 24, h: 1 }, panels: [] },
    panel(1, "stat", "在线实例 [$env]", 0, 1, 6, 4, { targets: [{ refId: "A", expr: 'sum(up{env="$env"})' }], fieldConfig: { defaults: { unit: "none", thresholds: { mode: "absolute", steps: [{ color: "red", value: null }, { color: "green", value: 3 }] } } } }),
    panel(2, "timeseries", "API请求量", 6, 1, 18, 8, { targets: [{ refId: "A", expr: 'sum by (job) (rate(http_requests_total{env="$env",job=~"$job"}[5m]))', legendFormat: "{{job}}" }], fieldConfig: { defaults: { unit: "reqps", custom: { drawStyle: "line", fillOpacity: 20 } } } }),
    panel(3, "gauge", "CPU", 0, 5, 6, 4, { targets: [{ refId: "A", expr: "cpu" }], fieldConfig: { defaults: { unit: "percent", min: 0, max: 100, thresholds: { mode: "absolute", steps: [{ color: "green", value: null }, { color: "orange", value: 60 }, { color: "red", value: 80 }] } } } }),
    panel(4, "table", "慢接口", 0, 9, 12, 7, { datasource: { type: "mysql", uid: "sql1" }, targets: [{ refId: "A", rawSql: "select path, ms from slow where env = '$env' and job in ($job)", format: "table" }] }),
    panel(5, "piechart", "状态码占比", 12, 9, 6, 7, { targets: [{ refId: "A", expr: "codes", legendFormat: "{{code}}" }] }),
    panel(6, "text", "说明", 18, 9, 6, 7, { targets: [], options: { mode: "markdown", content: "# 看板说明\n这是 **假数据**，用来预览界面。" } }),
    panel(7, "timeseries", "出错的面板", 0, 16, 12, 6, { targets: [{ refId: "A", expr: "FAIL" }] }),
    { id: 11, type: "row", title: "折叠的行", collapsed: true, gridPos: { x: 0, y: 22, w: 24, h: 1 }, panels: [panel(8, "bargauge", "内存", 0, 23, 12, 5, { targets: [{ refId: "A", expr: "mem", legendFormat: "{{host}}" }], fieldConfig: { defaults: { unit: "bytes", min: 0, max: 8e9 } } })] },
  ],
};

const SEARCH = [
  { type: "dash-folder", uid: "f1", title: "AI 看板", url: "/dashboards/f/f1" },
  { type: "dash-folder", uid: "f2", title: "API监控", url: "/dashboards/f/f2" },
  { type: "dash-folder", uid: "f3", title: "子目录", folderUid: "f2", folderTitle: "API监控", url: "/dashboards/f/f3" },
  { type: "dash-db", uid: "d1", title: "APP首页API监控", folderUid: "f2", folderTitle: "API监控", tags: ["api", "app"], url: "/d/d1/app" },
  { type: "dash-db", uid: "d3", title: "CRM总览", folderUid: "f3", folderTitle: "子目录", tags: [], isStarred: true, url: "/d/d3/crm" },
  { type: "dash-db", uid: "d2", title: "test", tags: [], url: "/d/d2/test" },
];

const f = (name, type, labels, unit) => ({ name, type, labels, config: unit ? { unit } : {} });
function series(from, n, fn) {
  const t = [];
  const v = [];
  for (let i = 0; i < n; i++) { t.push(from + i * 180000); v.push(fn(i)); }
  return [t, v];
}

export async function startMockGrafana() {
  const calls = [];
  const now = Date.now();
  const server = http.createServer((req, res) => {
    const u = new URL(req.url, "http://127.0.0.1");
    const send = (code, body) => { res.writeHead(code, { "content-type": "application/json" }); res.end(JSON.stringify(body)); };
    const ok = [`Basic ${Buffer.from(`${USER}:${PASS}`).toString("base64")}`];
    if (!ok.includes(req.headers.authorization || "")) return send(401, { message: "Unauthorized" });
    let raw = "";
    req.on("data", d => (raw += d));
    req.on("end", () => {
      const p = u.pathname;
      if (p === "/api/org") return send(200, { id: 1, name: "Main Org" });
      if (p === "/api/health") return send(200, { database: "ok", version: "11.2.0" });
      if (p === "/api/frontend/settings") return send(200, { defaultDatasource: "Prom", datasources: { Prom: { uid: "prom1", name: "Prom", type: "prometheus", meta: { id: "prometheus" }, isDefault: true }, MySQL: { uid: "sql1", name: "MySQL", type: "mysql", meta: { id: "mysql" } } } });
      if (p === "/api/search") return send(200, SEARCH);
      if (p === "/api/dashboards/uid/d1") return send(200, { dashboard: DASH, meta: { folderTitle: "API监控", folderUid: "f2", url: "/d/d1/app" } });
      if (p === "/api/ds/query" && req.method === "POST") {
        const body = JSON.parse(raw || "{}");
        calls.push(body);
        const results = {};
        for (const q of body.queries) {
          const dsType = q.datasource && q.datasource.type;
          if (String(q.expr || "").includes("FAIL")) { results[q.refId] = { status: 400, error: "bad_data: parse error", frames: [] }; continue; }
          if (dsType === "mysql") {
            results[q.refId] = { status: 200, frames: [{ schema: { name: "slow", fields: [{ name: "path", type: "string" }, { name: "ms", type: "number", config: { unit: "ms" } }] }, data: { values: [["/home", "/feed", "/me"], [1200, 800, 2500]] } }] };
          } else if (q.expr === "cpu") {
            const [t, v] = series(now - 9e6, 50, i => 40 + (i % 10));
            results[q.refId] = { status: 200, frames: [{ schema: { fields: [f("Time", "time"), f("Value", "number", {})] }, data: { values: [t, v] } }] };
          } else if (q.expr === "codes") {
            results[q.refId] = { status: 200, frames: [200, 404, 500].map((c, i) => ({ schema: { fields: [f("Time", "time"), f("Value", "number", { code: String(c) })] }, data: { values: [[now - 1000, now], [10 * (3 - i), 12 * (3 - i)]] } })) };
          } else if (q.expr === "mem") {
            results[q.refId] = { status: 200, frames: ["a", "b"].map((h, i) => ({ schema: { fields: [f("Time", "time"), f("Value", "number", { host: h })] }, data: { values: [[now - 1000, now], [(2 + i) * 1e9, (3 + i) * 1e9]] } })) };
          } else if (String(q.expr).startsWith("sum(up")) {
            results[q.refId] = { status: 200, frames: [{ schema: { fields: [f("Time", "time"), f("Value", "number", {})] }, data: { values: [[now - 60000, now], [4, 5]] } }] };
          } else {
            const jobs = ["api", "web"];
            results[q.refId] = { status: 200, frames: jobs.map((job, k) => { const [t, v] = series(now - 9e6, 50, i => 20 + k * 15 + 10 * Math.sin(i / 4 + k)); return { schema: { fields: [f("Time", "time"), f("Value", "number", { job })] }, data: { values: [t, v] } }; }) };
          }
        }
        return send(200, { results });
      }
      send(404, { message: "not found" });
    });
  });
  await new Promise(r => server.listen(0, "127.0.0.1", r));
  return { base: `http://127.0.0.1:${server.address().port}`, calls, close: () => server.close() };
}
