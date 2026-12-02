// 假的阿里云 SLS：只实现 GetLogs（GET /logstores/{logstore}?type=log...）。
// 按 SLS v1 规则独立验一遍签名（不复用插件里的代码），签名不对回 401 SignatureNotMatch。
// 测试和预览共用；AK = test-ak，SK = test-sk-very-secret。
import crypto from "node:crypto";
import http from "node:http";
import { STACK } from "./mock-health.mjs";

export const AK = "test-ak";
export const SK = "test-sk-very-secret";

const NPE = ["java.lang.NullPointerException: Cannot invoke \"com.demo.Student.getName()\" because \"s\" is null", "\tat com.demo.PromoteService.find(PromoteService.java:35)", "\tat com.demo.PromoteController.get(PromoteController.java:41)", "\tat org.springframework.web.servlet.FrameworkServlet.service(FrameworkServlet.java:883)"].join("\n");

function rows(now) {
  const t = Math.floor(now / 1000);
  const line = (ago, content) => ({ __time__: String(t - ago), __source__: "10.0.0.1", level: "ERROR", content });
  return [
    line(60, "2026-12-01 10:00:01 ERROR c.d.PromoteService - promote failed\n" + STACK),
    line(120, "2026-12-01 09:59:01 ERROR c.d.PromoteService - promote failed\n" + STACK),
    // 日志平台把换行存成了字面的 \n：也要能解析
    line(180, "ERROR promote failed " + STACK.replace(/\n/g, "\\n").replace(/\t/g, "\\t")),
    line(240, "ERROR get student failed\n" + NPE),
    line(300, "ERROR 推送失败 studentId=12345"),
  ];
}

export async function startMockSls() {
  const requests = [];
  const seen = new Set();
  const server = http.createServer((req, res) => {
    const send = (code, body) => {
      res.writeHead(code, { "content-type": "application/json", "x-log-progress": "Complete" });
      res.end(JSON.stringify(body));
    };
    const u = new URL(req.url, "http://127.0.0.1");
    const m = /^\/logstores\/([\w.-]+)$/.exec(u.pathname);
    const q = Object.fromEntries(u.searchParams.entries());
    // 独立验签
    const h = req.headers;
    const canon = Object.keys(h)
      .filter(k => /^x-(log|acs)-/.test(k))
      .sort()
      .map(k => k + ":" + String(h[k]).trim())
      .join("\n");
    const qs = Object.keys(q)
      .sort()
      .map(k => k + "=" + q[k])
      .join("&");
    const toSign = ["GET", "", h["content-type"] || "", h.date, canon, u.pathname + (qs ? "?" + qs : "")].join("\n");
    const want = "LOG " + AK + ":" + crypto.createHmac("sha1", SK).update(toSign).digest("base64");
    requests.push({ path: u.pathname, query: q.query, from: q.from, to: q.to, offset: q.offset, line: q.line, auth: h.authorization });
    if (h.authorization !== want) return send(401, { errorCode: "SignatureNotMatch", errorMessage: "signature mismatch, secret " + SK });
    // ListProject / ListLogStores
    if (u.pathname === "/") return send(200, { total: 2, count: 2, projects: [{ projectName: "proj-b", description: "b", region: "mock" }, { projectName: "proj-a", description: "a", region: "mock" }] });
    if (u.pathname === "/logstores") return send(200, { total: 3, count: 3, logstores: ["svc-b", "svc-a", "moved-once"] });
    if (!m) return send(404, { errorCode: "LogStoreNotExist", errorMessage: "logstore " + u.pathname + " does not exist" });
    // 服务的 Logstore 在别的 Project 里：配置的 Project 第一次读报「没有这个 Logstore」，换 Project 再读就有
    if (m[1] === "moved-once" && !seen.has("moved-once")) { seen.add("moved-once"); return send(404, { errorCode: "LogStoreNotExist", errorMessage: "logstore moved-once does not exist" }); }
    if (m[1] === "missing") return send(404, { errorCode: "LogStoreNotExist", errorMessage: "logstore missing does not exist" });
    if (/syntax-error/.test(q.query)) return send(400, { errorCode: "ParameterInvalid", errorMessage: "query syntax error" });
    const all = rows(Date.now());
    const off = Number(q.offset) || 0;
    const n = Number(q.line) || 100;
    send(200, all.slice(off, off + n));
  });
  await new Promise(r => server.listen(0, "127.0.0.1", r));
  return { endpoint: `http://127.0.0.1:${server.address().port}`, requests, close: () => new Promise(r => (server.closeAllConnections?.(), server.close(r))) };
}
