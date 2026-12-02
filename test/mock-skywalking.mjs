// 假的 SkyWalking OAP：只实现插件用到的那几个 GraphQL 查询，前面带一层 HTTP Basic 网关（像 nginx 的 auth_basic）。
// 测试和 `node scripts/dev-ui.mjs skywalking` 共用。账号 admin / 密码 pw。
import http from "node:http";

export const USER = "admin";
export const PASS = "pw";

const SERVICES = [
  { id: Buffer.from("ca-studio").toString("base64") + ".1", name: "ca-studio", group: "", shortName: "ca-studio", normal: true, layers: ["GENERAL"] },
  { id: Buffer.from("wk-crm").toString("base64") + ".1", name: "wk-crm", group: "", shortName: "wk-crm", normal: true, layers: ["GENERAL"] },
  { id: Buffer.from("mysql:3306").toString("base64") + ".0", name: "mysql:3306", group: "", shortName: "mysql:3306", normal: false, layers: ["VIRTUAL_DATABASE"] },
];

/** 按步长数点数：和插件那边的 start / end 格式对得上（时区 +0800） */
function pointsFor(start, end, step) {
  const parse = s => {
    const m = /^(\d{4})-(\d{2})-(\d{2})(?: (\d{2})(\d{2})?)?$/.exec(s);
    return Date.UTC(+m[1], +m[2] - 1, +m[3], +(m[4] || 0), +(m[5] || 0)) - 8 * 3600000;
  };
  const size = step === "DAY" ? 86400000 : step === "HOUR" ? 3600000 : 60000;
  return Math.floor((parse(end) - parse(start)) / size) + 1;
}

const SPANS = [
  { traceId: "t1", segmentId: "seg-a", spanId: 0, parentSpanId: -1, refs: [], serviceCode: "ca-studio", serviceInstanceName: "ca-studio-1@10.0.0.1", startTime: 1000000, endTime: 1000480, endpointName: "POST:/api/promote/run", type: "Entry", peer: "", component: "SpringMVC", isError: false, layer: "GENERAL", tags: [{ key: "http.method", value: "POST" }, { key: "url", value: "http://x/api/promote/run" }], logs: [] },
  { traceId: "t1", segmentId: "seg-a", spanId: 1, parentSpanId: 0, refs: [], serviceCode: "ca-studio", serviceInstanceName: "ca-studio-1@10.0.0.1", startTime: 1000020, endTime: 1000300, endpointName: "Mysql/JDBC/PreparedStatement/execute", type: "Exit", peer: "mysql:3306", component: "mysql-connector-java", isError: false, layer: "Database", tags: [{ key: "db.type", value: "Mysql" }, { key: "db.statement", value: "select * from t where id=?" }], logs: [] },
  { traceId: "t1", segmentId: "seg-a", spanId: 2, parentSpanId: 0, refs: [], serviceCode: "ca-studio", serviceInstanceName: "ca-studio-1@10.0.0.1", startTime: 1000310, endTime: 1000470, endpointName: "GET:/crm/student", type: "Exit", peer: "wk-crm:8080", component: "HttpClient", isError: true, layer: "Http", tags: [{ key: "http.status_code", value: "500" }], logs: [{ time: 1000460, data: [{ key: "event", value: "error" }, { key: "error.kind", value: "java.net.SocketTimeoutException" }, { key: "message", value: "Read timed out" }, { key: "stack", value: "java.net.SocketTimeoutException: Read timed out\n\tat java.net.SocketInputStream.socketRead0(Native Method)\n\tat com.demo.CrmClient.fetch(CrmClient.java:42)" }] }] },
  { traceId: "t1", segmentId: "seg-b", spanId: 0, parentSpanId: -1, refs: [{ type: "CROSS_PROCESS", parentSegmentId: "seg-a", parentSpanId: 2 }], serviceCode: "wk-crm", serviceInstanceName: "wk-crm-1@10.0.0.2", startTime: 1000320, endTime: 1000440, endpointName: "GET:/crm/student", type: "Entry", peer: "", component: "SpringMVC", isError: true, layer: "GENERAL", tags: [], logs: [] },
];

// 网页看板的仪表盘模板：形状和 SkyWalking 9.7 的 General-Service 一致（Tab → 页面 → 组件，24 栅格）
const W = (i, x, y, w, h, title, graph, expressions, metricConfig, extra = {}) => ({ x, y, w, h, i: String(i), type: "Widget", widget: { title, tips: title + " 的说明" }, graph, expressions, metricConfig, ...extra });
const GENERAL_SERVICE = [
  {
    name: "General-Service",
    layer: "GENERAL",
    entity: "Service",
    isRoot: false,
    isDefault: true,
    children: [
      {
        x: 0, y: 0, w: 24, h: 52, i: "100", type: "Tab",
        children: [
          {
            name: "Overview",
            children: [
              W(0, 0, 0, 3, 6, "Service Apdex", { type: "Card", fontSize: 14 }, ["latest(service_apdex/10000)"], [{ label: "Apdex", calculation: "apdex" }]),
              W(1, 3, 0, 3, 6, "Success Rate", { type: "Card" }, ["latest(service_sla/100)"], [{ unit: "%", label: "Success Rate" }]),
              W(2, 6, 0, 6, 12, "Service Avg Response Time", { type: "Line" }, ["service_resp_time"], [{ unit: "ms", label: "Avg Response Time" }]),
              W(3, 12, 0, 6, 12, "Service Load (calls / min)", { type: "Line" }, ["service_cpm"], [{ unit: "calls / min", label: "Calls" }]),
              W(4, 18, 0, 6, 12, "Service Response Time Percentile", { type: "Line" }, ["view_as_seq(service_percentile{p='50,75,90,95,99'})"], [{ unit: "ms", label: "P50, P75, P90, P95, P99" }]),
              W(5, 0, 12, 12, 12, "Slow Endpoints (ms)", { type: "TopList" }, ["top_n(endpoint_resp_time,10,des)"], [{ unit: "ms" }]),
              W(6, 12, 12, 12, 12, "Broken Metric", { type: "Line" }, ["bad_metric"], [{ unit: "" }]),
              { x: 0, y: 24, w: 24, h: 6, i: "7", type: "Text", graph: { content: "说明文字组件", fontSize: 14 } },
            ],
          },
          {
            name: "Instance",
            children: [W(0, 0, 0, 24, 20, "Service Instances", { type: "InstanceList" }, ["latest(service_instance_cpm)", "latest(service_instance_sla/100)"], [{ unit: "calls / min", label: "Load" }, { unit: "%", label: "Success Rate" }])],
          },
          {
            name: "Endpoint",
            children: [W(0, 0, 0, 24, 20, "Service Endpoints", { type: "EndpointList" }, ["latest(endpoint_cpm)"], [{ unit: "calls / min", label: "Load" }])],
          },
          { name: "Trace", children: [{ x: 0, y: 0, w: 24, h: 30, i: "0", type: "Trace", graph: { type: "Trace" } }] },
        ],
      },
    ],
  },
];
const TEMPLATES = [
  { id: "GENERAL-Service-id", name: "General-Service", type: "DASHBOARD", activated: true, disabled: false, configuration: JSON.stringify(GENERAL_SERVICE) },
  { id: "GENERAL-Root-id", name: "General-Root", type: "DASHBOARD", activated: true, disabled: false, configuration: JSON.stringify([{ name: "General-Root", layer: "GENERAL", entity: "All", isRoot: true, children: [] }]) },
  { id: "DB-Service-id", name: "Virtual-Database-Service", type: "DASHBOARD", activated: true, disabled: false, configuration: JSON.stringify([{ name: "Virtual-Database-Service", layer: "VIRTUAL_DATABASE", entity: "Service", isRoot: false, children: [{ type: "Tab", x: 0, y: 0, w: 24, h: 10, i: "0", children: [{ name: "Overview", children: [W(0, 0, 0, 12, 10, "DB Load", { type: "Line" }, ["database_access_cpm"], [{ unit: "calls / min" }])] }] }] }]) },
];

export async function startMockSkywalking() {
  const queries = [];
  let mode = "ok";
  const server = http.createServer((req, res) => {
    const send = (code, body, headers = {}) => {
      res.writeHead(code, { "content-type": "application/json", ...headers });
      res.end(typeof body === "string" ? body : JSON.stringify(body));
    };
    const u = new URL(req.url, "http://127.0.0.1");
    if (u.pathname === "/__mode") {
      mode = u.searchParams.get("m") || "ok";
      return send(204, "");
    }
    const prefix = u.pathname.startsWith("/sw/") ? "/sw" : "";
    const p = u.pathname.slice(prefix.length);
    const ok = `Basic ${Buffer.from(`${USER}:${PASS}`).toString("base64")}`;
    if (req.headers.authorization !== ok) return send(401, "<html><head><title>401 Authorization Required</title></head></html>", { "content-type": "text/html", "www-authenticate": 'Basic realm="Please input password"', server: "openresty" });
    if (mode === "redirect") return send(302, "", { location: "http://127.0.0.1:9/steal" });
    if (p !== "/graphql" || req.method !== "POST") return send(404, { message: "not found" });
    let raw = "";
    req.on("data", d => (raw += d));
    req.on("end", () => {
      const query = String(JSON.parse(raw || "{}").query || "");
      queries.push(query);
      const data = {};
      const errors = [];
      if (/\bversion\b/.test(query)) data.version = "10.1.0";
      if (/getTimeInfo/.test(query)) data.getTimeInfo = { timezone: "+0800" };
      if (/listServices/.test(query)) data.listServices = SERVICES;
      const dm = /duration: \{ start: "([^"]+)", end: "([^"]+)", step: (\w+) \}/.exec(query) || /queryDuration: \{ start: "([^"]+)", end: "([^"]+)", step: (\w+) \}/.exec(query);
      const n = dm && dm[3] !== "SECOND" ? pointsFor(dm[1], dm[2], dm[3]) : 0;
      // 老版本 OAP：链路查询带 needTotal 或用分钟粒度会回 400，只认「秒粒度 + 不带 needTotal」
      if (mode === "legacy-traces" && /queryBasicTraces/.test(query) && (/needTotal/.test(query) || /step: MINUTE/.test(query))) return send(400, { errors: [{ message: "Validation error of type UnknownArgument: Unknown field argument needTotal" }], data: null });
      // 老版本的 Span 没有 layer 字段
      if (mode === "legacy-traces" && /queryTrace\(/.test(query) && /\blayer\b/.test(query)) return send(400, { errors: [{ message: "Validation error of type FieldUndefined: Field 'layer' in type 'Span' is undefined" }], data: null });
      if (/readMetricsValues/.test(query)) {
        const name = /name: "([^"]+)"/.exec(query)[1];
        if (name === "service_apdex" && mode === "apdex-fail") errors.push({ message: "Metric service_apdex not found" });
        if (mode === "no-isEmpty" && /isEmptyValue/.test(query)) errors.push({ message: "Validation error: Field 'isEmptyValue' in type 'KVInt' is undefined" });
        const base = { service_resp_time: 120, service_cpm: 300, service_sla: 9900, service_apdex: 9500 }[name] ?? 1;
        const values = Array.from({ length: n }, (_, i) => (i === 2 ? { value: 0, isEmptyValue: true } : { value: Math.round(name === "service_sla" || name === "service_apdex" ? base - (i % 5) * (base / 500) : base + (i % 5) * (base / 20)), isEmptyValue: false }));
        if (!errors.length) data.readMetricsValues = { values: { values } };
      }
      if (/getServiceTopology|getServicesTopology|getGlobalTopology/.test(query)) {
        if (mode === "global-topo-only" && /getServiceTopology|getServicesTopology/.test(query)) return send(400, { errors: [{ message: "Validation error of type FieldUndefined: Field 'getServiceTopology' in type 'Query' is undefined" }], data: null });
        const [a, b, d] = SERVICES;
        data.topo = {
          nodes: [
            { id: a.id, name: a.name, type: "Tomcat", isReal: true },
            { id: b.id, name: b.name, type: "Tomcat", isReal: true },
            { id: d.id, name: d.name, type: "Mysql", isReal: false },
            { id: "VXNlcg==.0", name: "User", type: "USER", isReal: false },
            { id: "other.1", name: "far-away", type: "Tomcat", isReal: true },
            { id: "other2.1", name: "far-away-2", type: "Tomcat", isReal: true },
          ],
          calls: [
            { id: "u-a", source: "VXNlcg==.0", target: a.id, detectPoints: ["SERVER"] },
            { id: "a-b", source: a.id, target: b.id, detectPoints: ["CLIENT", "SERVER"] },
            { id: "a-d", source: a.id, target: d.id, detectPoints: ["CLIENT"] },
            { id: "a-d", source: a.id, target: d.id, detectPoints: ["CLIENT"] },
            { id: "x-y", source: "other.1", target: "other2.1", detectPoints: ["SERVER"] },
          ],
        };
        // 全局图里才有这对「无关」服务；服务视角的接口不会返回它们
        if (/getServiceTopology|getServicesTopology/.test(query)) {
          data.topo.nodes = data.topo.nodes.filter(x => !x.id.startsWith("other"));
          data.topo.calls = data.topo.calls.filter(x => x.id !== "x-y");
        }
      }
      if (/readLabeledMetricsValues/.test(query)) {
        data.readLabeledMetricsValues = ["0", "1", "2", "3", "4"].map((label, k) => ({ label, values: { values: Array.from({ length: n }, (_, i) => ({ value: 100 * (k + 1) + i })) } }));
      }
      if (/sortMetrics/.test(query)) {
        const name = /name: "([^"]+)"/.exec(query)[1];
        data.sortMetrics = name === "endpoint_sla" ? [{ name: "POST:/api/promote/run", value: 9100 }, { name: "GET:/health", value: 10000 }] : name === "endpoint_cpm" ? [{ name: "GET:/health", value: 600 }, { name: "POST:/api/promote/run", value: 12 }] : [{ name: "POST:/api/promote/run", value: 480 }, { name: "GET:/health", value: 3 }];
      }
      if (/listInstances/.test(query)) data.listInstances = [{ id: "i1", name: "ca-studio-1@10.0.0.1", language: "JAVA", instanceUUID: "u1", attributes: [{ name: "OS Name", value: "Linux" }, { name: "ipv4s", value: "10.0.0.1" }, { name: "JVM Name", value: "17.0.2" }] }];
      if (/queryBasicTraces/.test(query)) {
        const err = /traceState: ERROR/.test(query);
        const all = [{ segmentId: "seg-a", endpointNames: ["POST:/api/promote/run"], duration: 480, start: "1000000", isError: true, traceIds: ["t1"] }, { segmentId: "seg-z", endpointNames: ["GET:/health"], duration: 3, start: "1000900", isError: false, traceIds: ["t2"] }];
        data.queryBasicTraces = { traces: err ? all.filter(t => t.isError) : all };
      }
      if (/queryTrace\(/.test(query)) data.queryTrace = { spans: /"t1"/.test(query) ? SPANS : [] };
      // 9.7：分页对象没有 needTotal，带上会校验失败（和真实服务器的报错一致）
      if (/getAlarm/.test(query) && /needTotal/.test(query) && mode !== "ok-alarm-total") return send(200, { errors: [{ message: "Validation error (WrongType@[getAlarm]) : argument 'paging' with value 'ObjectValue{objectFields=[ObjectField{name='pageNum', value=IntValue{value=1}}, ObjectField{name='needTotal', value=BooleanValue{value=true}}]}' contains a field not in 'Pagination'" }], data: null });
      if (/getAlarm/.test(query)) data.getAlarm = { total: 1, msgs: [{ startTime: 1000000, scope: "Service", name: "ca-studio 响应时间过高", message: "Response time of service ca-studio is more than 1000ms in 2 minutes of last 10 minutes", tags: [{ key: "level", value: "WARNING" }] }] };
      // 网页看板：仪表盘模板（和真实 OAP 一样，configuration 是 JSON 字符串）+ MQE 表达式
      if (/getAllTemplates/.test(query)) {
        if (mode === "no-templates") return send(200, { errors: [{ message: "Validation error (FieldUndefined@[getAllTemplates]) : Field 'getAllTemplates' in type 'Query' is undefined" }], data: null });
        data.getAllTemplates = TEMPLATES;
      }
      if (/execExpression/.test(query)) {
        if (mode === "no-mqe") return send(200, { errors: [{ message: "Validation error (FieldUndefined@[execExpression]) : Field 'execExpression' in type 'Query' is undefined" }], data: null });
        if (mode === "no-owner" && /owner/.test(query)) return send(200, { errors: [{ message: "Validation error (FieldUndefined@[execExpression/results/values/owner]) : Field 'owner' in type 'KVInt' is undefined" }], data: null });
        const expr = JSON.parse(/expression: ("(?:[^"\\]|\\.)*")/.exec(query)[1]);
        if (/bad_metric/.test(expr)) return send(200, { data: { execExpression: { type: "UNKNOWN", error: "Metric bad_metric not found", results: [] } } });
        const inst = /serviceInstanceName: "([^"]+)"/.exec(query);
        const ep = /endpointName: "([^"]+)"/.exec(query);
        const seed = inst ? 3 : ep ? 5 : 1;
        if (/^top_n\(/.test(expr)) {
          const rows = /endpoint/.test(expr) ? ["POST:/api/promote/run", "GET:/health"] : ["ca-studio-1@10.0.0.1"];
          return send(200, { data: { execExpression: { type: "SORTED_LIST", error: null, results: [{ metric: { labels: [] }, values: rows.map((r, i) => ({ id: "x" + i, value: String(500 - i * 100), owner: /owner/.test(query) ? { scope: "Endpoint", serviceName: "ca-studio", serviceInstanceName: /endpoint/.test(expr) ? null : r, endpointName: /endpoint/.test(expr) ? r : null } : undefined })) }] } } });
        }
        if (/^(avg|latest|max|sum)\(/.test(expr)) return send(200, { data: { execExpression: { type: "SINGLE_VALUE", error: null, results: [{ metric: { labels: [] }, values: [{ id: "x", value: String(100 * seed) }] }] } } });
        const labeled = /percentile/.test(expr) ? ["50", "75", "90", "95", "99"] : [null];
        return send(200, { data: { execExpression: { type: "TIME_SERIES_VALUES", error: null, results: labeled.map((l, k) => ({ metric: { labels: l ? [{ key: "p", value: l }] : [] }, values: Array.from({ length: n }, (_, i) => (i === 2 ? { id: "t" + i, value: null } : { id: "t" + i, value: String((k + 1) * 100 * seed + i * 10) })) })) } } });
      }
      if (/findEndpoint/.test(query)) data.findEndpoint = [{ id: "e1", name: "POST:/api/promote/run" }, { id: "e2", name: "GET:/health" }];
      if (errors.length) return send(200, { errors, data: null });
      send(200, { data });
    });
  });
  await new Promise(r => server.listen(0, "127.0.0.1", r));
  return { base: `http://127.0.0.1:${server.address().port}`, queries, close: () => server.close(), setMode: m => (mode = m) };
}
