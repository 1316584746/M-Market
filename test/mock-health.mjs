// 「服务健康检查」用的假数据：一个假的服务（Actuator）和一个带数据的假 SkyWalking（不要登录）。
// 故意放进了各种问题（内存快满、Redis 挂了、成功率低、慢 SQL、N+1……），用来测试和做界面预览。
// 测试和 `node scripts/dev-ui.mjs service-health` 共用。
import http from "node:http";

const json = (res, code, body, headers = {}) => {
  res.writeHead(code, { "content-type": "application/json", ...headers });
  res.end(typeof body === "string" ? body : JSON.stringify(body));
};

/** 假服务：/actuator/health 和 /actuator/metrics/…；opts.mode = "ok" | "down"（健康检查直接 503）| "noMetrics" */
export async function startMockActuator(opts = {}) {
  let mode = opts.mode || "ok";
  const reqs = [];
  const M = {
    "jvm.memory.used|area:heap": 1.85e9,
    "jvm.memory.max|area:heap": 2e9,
    "jvm.memory.used|area:nonheap": 2.2e8,
    "jvm.gc.pause|COUNT": 300,
    "jvm.gc.pause|TOTAL_TIME": 40,
    "jvm.gc.pause|MAX": 1.4,
    "jvm.threads.live": 650,
    "jvm.threads.peak": 700,
    "process.cpu.usage": 0.55,
    "system.cpu.usage": 0.7,
    "system.cpu.count": 4,
    "system.load.average.1m": 3.1,
    "process.uptime": 3600,
    "hikaricp.connections.active": 19,
    "hikaricp.connections.max": 20,
    "hikaricp.connections.pending": 3,
    "hikaricp.connections.timeout": 2,
    "tomcat.threads.busy": 190,
    "tomcat.threads.config.max": 200,
    "process.files.open": 100,
    "process.files.max": 65536,
    "disk.free": 8e9,
    "disk.total": 1e11,
  };
  const server = http.createServer((req, res) => {
    const u = new URL(req.url, "http://127.0.0.1");
    reqs.push({ method: req.method, path: u.pathname, auth: req.headers.authorization || "" });
    if (u.pathname === "/__mode") {
      mode = u.searchParams.get("m") || "ok";
      return json(res, 204, "");
    }
    if (u.pathname === "/actuator/health") {
      if (mode === "down") return json(res, 503, { status: "DOWN" });
      return json(res, 200, {
        status: "DOWN",
        components: {
          db: { status: "UP", details: { database: "MySQL", validationQuery: "isValid()" } },
          redis: { status: "DOWN", details: { error: "io.lettuce.core.RedisConnectionException: Unable to connect to redis:6379", password: "should-not-show" } },
          diskSpace: { status: "UP", details: { total: 1e11, free: 8e9, threshold: 1e7 } },
        },
      });
    }
    const m = /^\/actuator\/metrics\/([\w.]+)$/.exec(u.pathname);
    if (m) {
      if (mode === "noMetrics") return json(res, 404, { error: "Not Found" });
      const tag = u.searchParams.get("tag") || "";
      const name = m[1];
      const one = M[name + "|" + tag] ?? M[name];
      if (one != null) return json(res, 200, { name, measurements: [{ statistic: "VALUE", value: one }] });
      const meas = ["COUNT", "TOTAL_TIME", "MAX"].filter(s => M[name + "|" + s] != null).map(s => ({ statistic: s, value: M[name + "|" + s] }));
      if (meas.length) return json(res, 200, { name, measurements: meas });
      return json(res, 404, { error: "Not Found" });
    }
    json(res, 404, { error: "Not Found" });
  });
  await new Promise(r => server.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${server.address().port}`;
  return { base, reqs, setMode: m => (mode = m), close: () => new Promise(r => (server.closeAllConnections?.(), server.close(r))) };
}

// ───────── SkyWalking（有数据） ─────────

const SPAN = (traceId, over) => ({ traceId, segmentId: "seg-" + traceId, refs: [], serviceCode: "ca-studio", serviceInstanceName: "ca-studio-1@10.0.0.1", type: "Local", peer: "", component: "", isError: false, layer: "GENERAL", tags: [], logs: [], ...over });
const DB = (traceId, id, start, ms, statement) => SPAN(traceId, { spanId: id, parentSpanId: 0, startTime: start, endTime: start + ms, endpointName: "Mysql/JDBC/PreparedStatement/execute", type: "Exit", peer: "mysql:3306", component: "mysql-connector-java", layer: "Database", tags: [{ key: "db.type", value: "Mysql" }, { key: "db.statement", value: statement }] });

function slowTrace() {
  const t = "slow-1";
  const T = 1_700_000_000_000;
  const spans = [SPAN(t, { spanId: 0, parentSpanId: -1, startTime: T, endTime: T + 1850, endpointName: "POST:/api/promote/run", type: "Entry", component: "SpringMVC" })];
  spans.push(DB(t, 1, T + 10, 1200, "select * from ca_student_record where student_id = ? and lesson_date >= ? order by create_time"));
  for (let i = 0; i < 12; i++) spans.push(DB(t, 2 + i, T + 1220 + i * 20, 20, "select * from ca_student where id = ?"));
  spans.push(SPAN(t, { spanId: 20, parentSpanId: 0, startTime: T + 1500, endTime: T + 1800, endpointName: "GET:/crm/student", type: "Exit", peer: "wk-crm:8080", component: "HttpClient", layer: "Http" }));
  return spans;
}
/** SkyWalking Agent 记在 span 日志 stack 字段里的异常堆栈（外层包装 + 根因，业务帧是 PromoteService.promote:22） */
export const STACK = [
  "java.lang.RuntimeException: push failed Read timed out",
  "\tat com.demo.PromoteService.promote(PromoteService.java:22)",
  "\tat com.demo.PromoteController.run(PromoteController.java:30)",
  "\tat sun.reflect.NativeMethodAccessorImpl.invoke0(Native Method)",
  "\tat org.springframework.web.servlet.FrameworkServlet.service(FrameworkServlet.java:883)",
  "Caused by: java.net.SocketTimeoutException: Read timed out",
  "\tat java.net.SocketInputStream.socketRead0(Native Method)",
  "\tat org.springframework.http.client.SimpleBufferingClientHttpRequest.executeInternal(SimpleBufferingClientHttpRequest.java:76)",
  "\tat com.demo.PromoteService.promote(PromoteService.java:22)",
  "\t... 3 more",
].join("\n");
function errTrace(id, endpoint, message, stack) {
  const T = 1_700_000_100_000;
  return [
    SPAN(id, { spanId: 0, parentSpanId: -1, startTime: T, endTime: T + 900, endpointName: endpoint, type: "Entry", component: "SpringMVC", isError: true }),
    SPAN(id, { spanId: 1, parentSpanId: 0, startTime: T + 20, endTime: T + 880, endpointName: "GET:/crm/student", type: "Exit", peer: "wk-crm:8080", component: "HttpClient", layer: "Http", isError: true, logs: [{ time: T + 870, data: [{ key: "event", value: "error" }, { key: "error.kind", value: "java.net.SocketTimeoutException" }, { key: "message", value: message }, ...(stack ? [{ key: "stack", value: stack }] : [])] }] }),
  ];
}
const TRACES = { "slow-1": slowTrace(), "err-1": errTrace("err-1", "POST:/api/promote/run", "Read timed out", STACK), "err-2": errTrace("err-2", "POST:/api/promote/run", "Read timed out", STACK), "err-3": errTrace("err-3", "GET:/api/student/list", "Connection refused") };
const BASIC = [
  { id: "slow-1", ep: "POST:/api/promote/run", d: 1850, err: false },
  { id: "err-1", ep: "POST:/api/promote/run", d: 900, err: true },
  { id: "err-2", ep: "POST:/api/promote/run", d: 900, err: true },
  { id: "err-3", ep: "GET:/api/student/list", d: 900, err: true },
];
const SERVICE = { id: Buffer.from("ca-studio").toString("base64") + ".1", name: "ca-studio", group: "", shortName: "ca-studio", normal: true, layers: ["GENERAL"] };

function startMs(s) {
  const m = /^(\d{4})-(\d{2})-(\d{2})(?: (\d{2})(\d{2})?)?$/.exec(s);
  return Date.UTC(+m[1], +m[2] - 1, +m[3], +(m[4] || 0), +(m[5] || 0)) - 8 * 3600000; // 假定 +0800
}

/** 假 SkyWalking OAP：当前 30 分钟比前 30 分钟更慢、成功率更低（用来测「变慢」检查）。opts.noService = 没有这个服务 */
export async function startMockHealthSw(opts = {}) {
  const queries = [];
  const server = http.createServer((req, res) => {
    const u = new URL(req.url, "http://127.0.0.1");
    if (u.pathname !== "/graphql" || req.method !== "POST") return json(res, 404, { message: "not found" });
    let raw = "";
    req.on("data", d => (raw += d));
    req.on("end", () => {
      const query = String(JSON.parse(raw || "{}").query || "");
      queries.push(query);
      const data = {};
      if (/\bversion\b/.test(query)) data.version = "10.1.0";
      if (/getTimeInfo/.test(query)) data.getTimeInfo = { timezone: "+0800" };
      if (/listServices/.test(query)) data.listServices = opts.noService ? [{ ...SERVICE, name: "other-svc", id: "x.1" }] : [SERVICE];
      const dm = /(?:duration|queryDuration): \{ start: "([^"]+)", end: "([^"]+)", step: (\w+) \}/.exec(query);
      // 老版本 OAP：链路查询带 needTotal 或用 MINUTE 粒度会回 400（用来测「换写法重试」）
      if (opts.legacyTraces && /queryBasicTraces/.test(query) && (/needTotal/.test(query) || /step: MINUTE/.test(query))) return json(res, 400, { errors: [{ message: "Validation error of type UnknownArgument: Unknown field argument needTotal" }], data: null });
      const sec = dm && dm[3] === "SECOND";
      const start = dm && !sec ? startMs(dm[1]) : 0;
      const n = dm && !sec ? Math.floor((startMs(dm[2]) - start) / 60000) + 1 : 0;
      const isPrev = dm && Date.now() - start > 45 * 60000 && n <= 32;
      const series = (cur, prev) => Array.from({ length: n }, () => ({ value: String(isPrev ? prev : cur), isEmptyValue: false }));
      if (/readMetricsValues/.test(query)) {
        const name = /name: "(\w+)"/.exec(query)[1];
        const v = {
          service_resp_time: series(900, 400), service_cpm: series(50, 48), service_sla: series(9650, 9990), service_apdex: series(6500, 9500),
          instance_jvm_cpu: series(7000, 7000), instance_jvm_memory_heap: series(1.8e9, 1.8e9), instance_jvm_memory_heap_max: series(2e9, 2e9), instance_jvm_thread_live_count: series(120, 120),
          instance_jvm_young_gc_time: series(800, 800), instance_jvm_old_gc_time: series(0, 0), instance_jvm_old_gc_count: series(0, 0),
        }[name] || [];
        data.readMetricsValues = { values: { values: v } };
      }
      if (/readLabeledMetricsValues/.test(query)) data.readLabeledMetricsValues = ["0", "1", "2", "3", "4"].map((label, k) => ({ label, values: { values: [{ value: String([120, 300, 800, 1500, 4200][k]) }] } }));
      if (/sortMetrics/.test(query)) {
        const name = /name: "(\w+)"/.exec(query)[1];
        data.sortMetrics = name === "endpoint_sla" ? [{ name: "POST:/api/promote/run", value: 9100 }, { name: "GET:/api/student/list", value: 9800 }] : name === "endpoint_cpm" ? [{ name: "GET:/api/student/list", value: 30 }, { name: "POST:/api/promote/run", value: 20 }] : [{ name: "POST:/api/promote/run", value: 1850 }, { name: "GET:/api/student/list", value: 620 }];
      }
      if (/listInstances/.test(query)) data.listInstances = [{ id: "i1", name: "ca-studio-1@10.0.0.1", language: "JAVA", attributes: [] }, { id: "i2", name: "ca-studio-2@10.0.0.2", language: "JAVA", attributes: [] }];
      if (/queryBasicTraces/.test(query)) {
        const err = /traceState: ERROR/.test(query);
        const list = BASIC.filter(b => (err ? b.err : true));
        if (!err) list.sort((a, b) => b.d - a.d);
        data.queryBasicTraces = { traces: list.map(b => ({ segmentId: "seg-" + b.id, endpointNames: [b.ep], duration: b.d, start: String(1_700_000_000_000), isError: b.err, traceIds: [b.id] })) };
      }
      const tm = /queryTrace\(traceId: "([^"]+)"/.exec(query);
      if (tm) data.queryTrace = { spans: TRACES[tm[1]] || [] };
      // 9.7：分页对象没有 needTotal，带上会校验失败（和真实服务器的报错一致）
      if (/getAlarm/.test(query) && /needTotal/.test(query)) return json(res, 200, { errors: [{ message: "Validation error (WrongType@[getAlarm]) : argument 'paging' with value 'ObjectValue{...needTotal...}' contains a field not in 'Pagination'" }], data: null });
      // 9.7：Alarms 类型上也没有 total 字段（真实服务器报 Field 'total' in type 'Alarms' is undefined）
      if (/getAlarm/.test(query) && /\)\s*\{\s*total\b/.test(query)) return json(res, 200, { errors: [{ message: "Validation error (FieldUndefined@[getAlarm/total]) : Field 'total' in type 'Alarms' is undefined" }], data: null });
      // 9.7：AlarmMessage 没有 name 字段（有 id）
      if (/getAlarm/.test(query) && /msgs\s*\{[^}]*\bname\b/.test(query)) return json(res, 200, { errors: [{ message: "Validation error (FieldUndefined@[getAlarm/msgs/name]) : Field 'name' in type 'AlarmMessage' is undefined" }], data: null });
      if (/getAlarm/.test(query)) data.getAlarm = { total: 2, msgs: [{ startTime: 1_700_000_000_000, scope: "Service", name: "ca-studio 响应时间过高", message: "Response time of service ca-studio is more than 1000ms in 2 minutes of last 10 minutes", tags: [] }, { startTime: 1_700_000_100_000, scope: "Service", name: "ca-studio 成功率过低", message: "Successful rate of service ca-studio is lower than 98% in 2 minutes", tags: [] }] };
      json(res, 200, { data });
    });
  });
  await new Promise(r => server.listen(0, "127.0.0.1", r));
  return { base: `http://127.0.0.1:${server.address().port}`, queries, close: () => new Promise(r => (server.closeAllConnections?.(), server.close(r))) };
}
