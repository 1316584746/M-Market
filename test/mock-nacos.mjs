// 假的 Nacos 2.x：只实现插件用到的 /nacos/v1 接口（内存里存数据），带登录（accessToken）。
// 测试和 `node scripts/dev-ui.mjs nacos` 共用。账号 nacos / 密码 pw。
import crypto from "node:crypto";
import http from "node:http";

export const USER = "nacos";
export const PASS = "pw";

const md5 = s => crypto.createHash("md5").update(String(s)).digest("hex");
const iso = t => new Date(t).toISOString().replace("Z", "+00:00");

/**
 * opts: { auth = true, context = "/nacos" }
 * 返回 { base, reqs, close, setMode, logins, state }
 *   reqs   收到的请求（不含 token）：{ method, path, query, form }
 *   setMode("ok" | "v3" | "expire" | "redirect")
 */
export async function startMockNacos(opts = {}) {
  const auth = opts.auth !== false;
  const ctx = opts.context ?? "/nacos";
  const reqs = [];
  const tokens = new Set();
  let logins = 0;
  let mode = "ok";
  let seq = 100;
  let now = Date.UTC(2026, 10, 30, 8, 0, 0);

  const namespaces = [
    { namespace: "", namespaceShowName: "public", quota: 200, configCount: 3, type: 0, namespaceDesc: "" },
    { namespace: "dev-ns", namespaceShowName: "开发环境", quota: 200, configCount: 1, type: 2, namespaceDesc: "dev" },
  ];
  const configs = new Map();
  const history = [];
  const ckey = (t, g, d) => [t || "", g, d].join("\u0001");
  const putConfig = (t, g, d, content, extra = {}, user = "nacos", ip = "10.0.0.9") => {
    const k = ckey(t, g, d);
    const prev = configs.get(k);
    const rec = { id: String(++seq), dataId: d, group: g, tenant: t || "", content, md5: md5(content), type: extra.type || prev?.type || "yaml", desc: extra.desc ?? prev?.desc ?? "", appName: extra.appName ?? prev?.appName ?? "", createTime: prev?.createTime || (now += 1000), modifyTime: (now += 1000), createUser: prev?.createUser || user, createIp: prev?.createIp || ip, configTags: extra.tags || "" };
    configs.set(k, rec);
    history.push({ id: String(++seq), dataId: d, group: g, tenant: t || "", content, md5: rec.md5, opType: prev ? "U" : "I", srcUser: user, srcIp: ip, lastModifiedTime: iso(now), createdTime: iso(now), appName: rec.appName, type: rec.type });
    return rec;
  };
  putConfig("", "DEFAULT_GROUP", "app.yml", "server.port: 8080\nspring.datasource.password: s3cret\nfeature.x: true\n", { desc: "主配置", appName: "ca-studio" });
  putConfig("", "DEFAULT_GROUP", "db.properties", "jdbc.url=jdbc:mysql://root:hunter2@db:3306/x\njdbc.username=root\njdbc.password=abc123\n", { type: "properties" });
  putConfig("", "PROD", "limits.json", '{"qps": 100, "apiKey": "k-123456", "name": "x"}', { type: "json" });
  putConfig("dev-ns", "DEFAULT_GROUP", "dev.yml", "a: 1\n", {});
  putConfig("", "DEFAULT_GROUP", "app.yml", "server.port: 8081\nspring.datasource.password: s3cret\nfeature.x: true\n", {}); // 第二个版本

  const skey = (n, g, s) => [n || "", g, s].join("\u0001");
  const services = new Map();
  const addSvc = (n, g, name, instances) => services.set(skey(n, g, name), { ns: n, group: g, name, protectThreshold: 0, metadata: {}, selector: { type: "none" }, instances });
  const inst = (ip, port, over = {}) => ({ ip, port, weight: 1, healthy: true, enabled: true, ephemeral: true, clusterName: "DEFAULT", metadata: { version: "1.2" }, instanceId: `${ip}#${port}#DEFAULT#DEFAULT_GROUP@@x`, ...over });
  addSvc("", "DEFAULT_GROUP", "ca-studio", [inst("10.0.0.1", 8080), inst("10.0.0.2", 8080, { healthy: false })]);
  addSvc("", "DEFAULT_GROUP", "wk-crm", [inst("10.0.0.3", 9090)]);

  const users = [{ username: "nacos", password: "$2a$10$hash" }, { username: "ops", password: "$2a$10$hash2" }];
  const roles = [{ role: "ROLE_ADMIN", username: "nacos" }, { role: "dev", username: "ops" }];
  const perms = [{ role: "dev", resource: "dev-ns:*:*", action: "rw" }];

  const server = http.createServer((req, res) => {
    const send = (code, body, headers = {}) => {
      const isText = typeof body === "string";
      res.writeHead(code, { "content-type": isText ? "text/plain;charset=UTF-8" : "application/json", ...headers });
      res.end(isText ? body : JSON.stringify(body));
    };
    const u = new URL(req.url, "http://127.0.0.1");
    if (u.pathname === "/__mode") {
      mode = u.searchParams.get("m") || "ok";
      if (mode === "expire") tokens.clear();
      return send(204, "");
    }
    let rawBody = "";
    req.on("data", d => (rawBody += d));
    req.on("end", () => {
      const form = Object.fromEntries(new URLSearchParams(rawBody));
      const q = Object.fromEntries(u.searchParams);
      const token = q.accessToken || req.headers.accesstoken || "";
      delete q.accessToken;
      if (ctx && !u.pathname.startsWith(ctx + "/")) {
        res.writeHead(404, { "content-type": "text/html" });
        return res.end("<html><head><title>404 Not Found</title></head></html>");
      }
      const p = u.pathname.slice(ctx.length);
      reqs.push({ method: req.method, path: p, query: q, form });
      const params = { ...q, ...form };
      const m = req.method;

      if (!/^\/v[13]\//.test(p)) {
        res.writeHead(404, { "content-type": "text/html" });
        return res.end("<html><head><title>404 Not Found</title></head></html>");
      }
      if (mode === "redirect") return send(302, "", { location: "http://127.0.0.1:9/steal" });
      if (mode === "v3") {
        if (p === "/v3/console/server/state") return send(200, { version: "3.0.1", standalone_mode: "standalone" });
        res.writeHead(404, { "content-type": "text/html" });
        return res.end("<html><head><title>404</title></head></html>");
      }
      if (p === "/v1/console/server/state") return send(200, { version: "2.2.3", standalone_mode: "standalone", function_mode: "All", auth_enabled: auth ? "true" : "false" });
      if (p === "/v1/auth/login" && m === "POST") {
        if (!auth) return send(404, { timestamp: 1, status: 404, error: "Not Found", path: p });
        if (params.username === USER && params.password === PASS) {
          logins++;
          const t = "tok-" + logins + "-" + crypto.randomBytes(4).toString("hex");
          tokens.add(t);
          return send(200, { accessToken: t, tokenTtl: 18000, globalAdmin: true, username: USER });
        }
        return send(403, "unknown user!");
      }
      if (auth && !tokens.has(token)) return send(403, "caused: unknown user!;");

      const ns = params.tenant ?? params.namespaceId ?? "";

      // ── 命名空间
      if (p === "/v1/console/namespaces") {
        if (m === "GET") return send(200, { code: 200, message: null, data: namespaces });
        if (m === "POST") {
          if (namespaces.some(n => n.namespace === params.customNamespaceId || n.namespaceShowName === params.namespaceName)) return send(200, "false");
          namespaces.push({ namespace: params.customNamespaceId, namespaceShowName: params.namespaceName, quota: 200, configCount: 0, type: 2, namespaceDesc: params.namespaceDesc });
          return send(200, "true");
        }
        if (m === "PUT") {
          const n = namespaces.find(x => x.namespace === params.namespace);
          if (!n) return send(200, "false");
          n.namespaceShowName = params.namespaceShowName;
          n.namespaceDesc = params.namespaceDesc;
          return send(200, "true");
        }
        if (m === "DELETE") {
          const i = namespaces.findIndex(x => x.namespace === params.namespaceId);
          if (i < 0) return send(200, "false");
          namespaces.splice(i, 1);
          return send(200, "true");
        }
      }

      // ── 配置
      if (p === "/v1/cs/configs") {
        if (m === "GET") {
          if (params.dataId && params.group && params.search === undefined) {
            const c = configs.get(ckey(ns, params.group, params.dataId));
            if (!c) return send(404, "config data not exist");
            if (params.show === "all") return send(200, c);
            return send(200, c.content);
          }
          const accurate = params.search === "accurate";
          // 和真正的 Nacos 一致：模糊查询只认 * 通配符（* → %），没有 * 就等于精确匹配
          const like = (val, pat) => new RegExp("^" + pat.split("*").map(x => x.replace(/[.+?^${}()|[\]\\]/g, "\\$&")).join(".*") + "$", "i").test(val);
          const match = (val, pat) => !pat || (accurate ? val === pat : pat.includes("*") ? like(val, pat) : val === pat);
          const all = [...configs.values()].filter(c => c.tenant === ns && match(c.dataId, params.dataId) && match(c.group, params.group) && (!params.appName || c.appName === params.appName));
          const size = Number(params.pageSize) || 20;
          const no = Number(params.pageNo) || 1;
          return send(200, { totalCount: all.length, pageNumber: no, pagesAvailable: Math.ceil(all.length / size) || 1, pageItems: all.slice((no - 1) * size, no * size) });
        }
        if (m === "POST") {
          const k = ckey(ns, params.group, params.dataId);
          const cur = configs.get(k);
          if (params.casMd5 && cur && cur.md5 !== params.casMd5) return send(200, "false");
          putConfig(ns, params.group, params.dataId, params.content, { type: params.type, desc: params.desc, appName: params.appName, tags: params.config_tags }, USER, "10.1.1.1");
          return send(200, "true");
        }
        if (m === "DELETE") {
          const k = ckey(ns, params.group, params.dataId);
          const cur = configs.get(k);
          if (!cur) return send(200, "false");
          configs.delete(k);
          history.push({ id: String(++seq), dataId: cur.dataId, group: cur.group, tenant: cur.tenant, content: cur.content, md5: cur.md5, opType: "D", srcUser: USER, srcIp: "10.1.1.1", lastModifiedTime: iso(now += 1000), createdTime: iso(now) });
          return send(200, "true");
        }
      }
      if (p === "/v1/cs/configs/listener" && m === "GET") {
        const c = configs.get(ckey(ns, params.group, params.dataId));
        return send(200, { collectStatus: 200, lisentersGroupkeyIpMap: c ? { "10.0.0.5": c.md5, "10.0.0.6": "old-md5" } : {} });
      }
      if (p === "/v1/cs/history" && m === "GET") {
        const mine = history.filter(h => h.tenant === (ns || "") && h.group === params.group && h.dataId === params.dataId);
        if (params.nid) {
          const h = mine.find(x => x.id === params.nid);
          return h ? send(200, h) : send(404, { message: "history not found" });
        }
        const sorted = [...mine].reverse().map(({ content, ...rest }) => rest);
        const size = Number(params.pageSize) || 10;
        const no = Number(params.pageNo) || 1;
        return send(200, { totalCount: sorted.length, pageNumber: no, pagesAvailable: Math.ceil(sorted.length / size) || 1, pageItems: sorted.slice((no - 1) * size, no * size) });
      }

      // ── 服务
      if (p === "/v1/ns/catalog/services" && m === "GET") {
        const list = [...services.values()].filter(s => s.ns === ns && (!params.serviceNameParam || s.name.includes(params.serviceNameParam)) && (!params.groupNameParam || s.group === params.groupNameParam));
        return send(200, { count: list.length, serviceList: list.map(s => ({ name: s.name, groupName: s.group, clusterCount: 1, ipCount: s.instances.length, healthyInstanceCount: s.instances.filter(i => i.healthy).length, triggerFlag: "false" })) });
      }
      if (p === "/v1/ns/catalog/service" && m === "GET") {
        const s = services.get(skey(ns, params.groupName, params.serviceName));
        if (!s) return send(500, { timestamp: 1, status: 500, error: "Internal Server Error", message: "service not found: " + params.serviceName });
        return send(200, { service: { name: s.name, groupName: s.group, protectThreshold: s.protectThreshold, metadata: s.metadata, selector: s.selector }, clusters: [{ name: "DEFAULT", healthChecker: { type: "TCP" }, defaultPort: 80, metadata: {} }] });
      }
      if (p === "/v1/ns/catalog/instances" && m === "GET") {
        const s = services.get(skey(ns, params.groupName, params.serviceName));
        if (!s) return send(200, { list: [], count: 0 });
        return send(200, { list: s.instances, count: s.instances.length });
      }
      if (p === "/v1/ns/service") {
        const k = skey(ns, params.groupName, params.serviceName);
        if (m === "POST") {
          if (services.has(k)) return send(500, { message: "specified service already exists" });
          addSvc(ns, params.groupName, params.serviceName, []);
        }
        const s = services.get(k);
        if (m === "DELETE") {
          if (!s) return send(500, { message: "service not found" });
          if (s.instances.length) return send(500, { message: "service " + params.serviceName + " is not empty!" });
          services.delete(k);
          return send(200, "ok");
        }
        if (m === "PUT" || m === "POST") {
          if (!s) return send(500, { message: "service not found" });
          s.protectThreshold = Number(params.protectThreshold) || 0;
          s.metadata = JSON.parse(params.metadata || "{}");
          s.selector = JSON.parse(params.selector || "{}");
          return send(200, "ok");
        }
      }
      if (p === "/v1/ns/instance" && m === "PUT") {
        const s = services.get(skey(ns, params.groupName, params.serviceName));
        const i = s && s.instances.find(x => x.ip === params.ip && String(x.port) === String(params.port));
        if (!i) return send(500, { message: "instance not found" });
        i.weight = Number(params.weight);
        i.enabled = params.enabled === "true";
        i.metadata = JSON.parse(params.metadata || "{}");
        return send(200, "ok");
      }
      if (p === "/v1/ns/service/subscribers") return send(404, "not found");

      // ── 集群
      if (p === "/v1/core/cluster/nodes") return send(200, { code: 0, message: null, data: [{ ip: "10.0.1.1", port: 8848, address: "10.0.1.1:8848", state: "UP", failAccessCnt: 0, extendInfo: { lastRefreshTime: now, version: "2.2.3" } }, { ip: "10.0.1.2", port: 8848, address: "10.0.1.2:8848", state: "SUSPICIOUS", failAccessCnt: 2, extendInfo: { lastRefreshTime: now } }] });

      // ── 权限
      const page = list => send(200, { totalCount: list.length, pageNumber: 1, pagesAvailable: 1, pageItems: list });
      if (p === "/v1/auth/users") {
        if (m === "GET") return page(users.filter(u2 => !params.username || u2.username.includes(params.username)));
        if (m === "POST") {
          if (users.some(x => x.username === params.username)) return send(400, { message: "user '" + params.username + "' already exist!" });
          users.push({ username: params.username, password: "$2a$hash" });
          return send(200, { code: 200, message: "create user ok!", data: null });
        }
        if (m === "PUT") return send(200, { code: 200, message: "update user ok!", data: null });
        if (m === "DELETE") {
          const i = users.findIndex(x => x.username === params.username);
          if (i >= 0) users.splice(i, 1);
          return send(200, { code: 200, message: "delete user ok!", data: null });
        }
      }
      if (p === "/v1/auth/roles") {
        if (m === "GET") return page(roles.filter(r => !params.role || r.role.includes(params.role)));
        if (m === "POST") {
          roles.push({ role: params.role, username: params.username });
          return send(200, { code: 200, message: "add role ok!", data: null });
        }
        if (m === "DELETE") {
          const i = roles.findIndex(x => x.role === params.role && x.username === params.username);
          if (i >= 0) roles.splice(i, 1);
          return send(200, { code: 200, message: "delete role of user ok!", data: null });
        }
      }
      if (p === "/v1/auth/permissions") {
        if (m === "GET") return page(perms.filter(r => !params.role || r.role.includes(params.role)));
        if (m === "POST") {
          perms.push({ role: params.role, resource: params.resource, action: params.action });
          return send(200, { code: 200, message: "add permission ok!", data: null });
        }
        if (m === "DELETE") {
          const i = perms.findIndex(x => x.role === params.role && x.resource === params.resource && x.action === params.action);
          if (i >= 0) perms.splice(i, 1);
          return send(200, { code: 200, message: "delete permission ok!", data: null });
        }
      }
      return send(404, { timestamp: 1, status: 404, error: "Not Found", path: p });
    });
  });
  await new Promise(r => server.listen(0, "127.0.0.1", r));
  const port = server.address().port;
  return {
    base: `http://127.0.0.1:${port}`,
    ctx,
    reqs,
    get logins() {
      return logins;
    },
    state: { configs, services, namespaces, users, roles, perms, history },
    setMode: async m => {
      await fetch(`http://127.0.0.1:${port}/__mode?m=${m}`);
    },
    close: () => new Promise(r => server.close(r)),
  };
}
