import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { launch } from "./helpers.mjs";
import { PASS, startMockNacos, USER } from "./mock-nacos.mjs";

describe("nacos", { concurrency: 1 }, () => {
  let mock;
  const running = [];
  before(async () => {
    mock = await startMockNacos();
  });
  after(() => {
    running.forEach(p => p.stop());
    mock?.close();
  });
  async function start() {
    const p = launch("nacos");
    running.push(p);
    await p.init();
    return p;
  }
  /** 连上并（可选）关掉只读 */
  async function ready({ writable = false } = {}) {
    const p = await start();
    await p.call("nc/connect", { url: mock.base + "/nacos", username: USER, password: PASS, writable });
    return p;
  }
  const posts = () => mock.reqs.filter(r => r.method !== "GET");

  it("连接：参数检查、3.x 提示、密码错不保存且不泄露、拒绝重定向", async () => {
    const p = await start();
    const st = await p.call("nc/status");
    assert.equal(st.connected, false);
    assert.equal(st.saved, false);
    await assert.rejects(p.call("nc/namespaces"), /还没有连接/);
    await assert.rejects(p.call("nc/connect", { url: "http://example.com" }), /https/);
    await assert.rejects(p.call("nc/connect", { url: "http://u:p@127.0.0.1:9" }), /地址里/);
    await assert.rejects(p.call("nc/connect", { url: mock.base + "/nacos", username: USER, password: "wrong-pass" }), e => {
      assert.match(e.message, /不对/);
      assert.equal(e.message.includes("wrong-pass"), false);
      return true;
    });
    await assert.rejects(p.call("nc/connect", { url: mock.base + "/nacos" }), /开启了登录|账号/);
    assert.equal((await p.call("nc/status")).saved, false);
    await mock.setMode("v3");
    await assert.rejects(p.call("nc/connect", { url: mock.base + "/nacos", username: USER, password: PASS }), /3\.x/);
    await mock.setMode("redirect");
    await assert.rejects(p.call("nc/connect", { url: mock.base + "/nacos", username: USER, password: PASS }), /重定向/);
    await mock.setMode("ok");
    assert.equal((await p.call("nc/status")).saved, false);
  });

  it("粘贴浏览器里的控制台地址就能连上，并记下命名空间；只给主机端口也能找到 /nacos；密码不回传", async () => {
    const p = await start();
    const r = await p.call("nc/connect", { url: `${mock.base}/nacos/#/configurationManagement?dataId=&group=&appName=&namespace=dev-ns&pageSize=10&pageNo=1`, username: USER, password: PASS });
    assert.equal(r.connected, true);
    assert.equal(r.url, mock.base + "/nacos");
    assert.equal(r.version, "2.2.3");
    assert.equal(r.namespace, "dev-ns");
    assert.equal(r.readonly, true); // 默认只读
    assert.ok(!JSON.stringify(r).includes(PASS));
    const st = await p.call("nc/status");
    assert.equal(st.connected, true);
    assert.equal(st.username, USER);
    assert.ok(!JSON.stringify(st).includes(PASS));
    // 重新连接：密码留空沿用已保存的
    const again = await p.call("nc/connect", { url: mock.base, username: USER, password: "" });
    assert.equal(again.url, mock.base + "/nacos");
    // 断开
    await p.call("nc/disconnect");
    assert.equal((await p.call("nc/status")).saved, false);
  });

  it("没开鉴权的 Nacos 不用账号也能连；填了账号但服务端没有登录接口也行", async () => {
    const open = await startMockNacos({ auth: false });
    try {
      const p = await start();
      const r = await p.call("nc/connect", { url: open.base + "/nacos" });
      assert.equal(r.connected, true);
      assert.equal((await p.call("nc/namespaces")).items.length, 2);
      const q = await start();
      assert.equal((await q.call("nc/connect", { url: open.base + "/nacos", username: "x", password: "y" })).connected, true);
    } finally {
      await open.close();
    }
  });

  it("上下文路径为空的部署也能连", async () => {
    const root = await startMockNacos({ context: "" });
    try {
      const p = await start();
      const r = await p.call("nc/connect", { url: root.base, username: USER, password: PASS });
      assert.equal(r.url, root.base);
    } finally {
      await root.close();
    }
  });

  it("只读模式：所有写操作在后台就被拒绝，一个写请求都不会发出去", async () => {
    const p = await ready();
    const before = posts().length;
    const writes = [
      ["nc/configPublish", { dataId: "x", group: "g", content: "a: 1", isNew: true }],
      ["nc/configDelete", { dataId: "app.yml", group: "DEFAULT_GROUP" }],
      ["nc/configClone", { dataId: "app.yml", group: "DEFAULT_GROUP", toNs: "dev-ns" }],
      ["nc/nsCreate", { name: "n" }],
      ["nc/nsUpdate", { id: "dev-ns", name: "n" }],
      ["nc/nsDelete", { id: "dev-ns" }],
      ["nc/serviceSave", { name: "s", protectThreshold: 0 }],
      ["nc/serviceDelete", { name: "ca-studio" }],
      ["nc/instanceUpdate", { name: "ca-studio", ip: "10.0.0.1", port: 8080, weight: 2 }],
      ["nc/authCreate", { kind: "users", username: "u", password: "p" }],
      ["nc/authDelete", { kind: "users", username: "ops" }],
      ["nc/userPassword", { username: "ops", password: "p" }],
    ];
    for (const [m, a] of writes) await assert.rejects(p.call(m, a), /只读/, m);
    assert.equal(posts().length, before);
    assert.deepEqual(await p.call("nc/setReadonly", { readonly: false }), { readonly: false });
    assert.equal((await p.call("nc/status")).readonly, false);
  });

  it("命名空间：列表、当前选择、增删改", async () => {
    const p = await ready({ writable: true });
    const r = await p.call("nc/namespaces");
    assert.deepEqual(r.items.map(n => n.name), ["public", "开发环境"]);
    assert.equal(r.items[0].id, "");
    await p.call("nc/setNamespace", { namespace: "dev-ns" });
    assert.equal((await p.call("nc/namespaces")).current, "dev-ns");
    await p.call("nc/setNamespace", { namespace: "public" });
    assert.equal((await p.call("nc/namespaces")).current, "");
    await assert.rejects(p.call("nc/setNamespace", { namespace: "a b/c" }), /不合法/);

    const c = await p.call("nc/nsCreate", { name: "测试", id: "test-ns", desc: "d" });
    assert.equal(c.id, "test-ns");
    await assert.rejects(p.call("nc/nsCreate", { name: "测试", id: "test-ns" }), /已存在/);
    await p.call("nc/nsUpdate", { id: "test-ns", name: "测试2", desc: "d2" });
    assert.equal(mock.state.namespaces.find(n => n.namespace === "test-ns").namespaceShowName, "测试2");
    await assert.rejects(p.call("nc/nsUpdate", { id: "", name: "x" }), /public/);
    await p.call("nc/nsDelete", { id: "test-ns" });
    assert.equal(mock.state.namespaces.some(n => n.namespace === "test-ns"), false);
    await assert.rejects(p.call("nc/nsDelete", { id: "" }), /public/);
    // 不传 id 时自动生成
    const auto = await p.call("nc/nsCreate", { name: "自动" });
    assert.match(auto.id, /^[0-9a-f-]{36}$/);
    await p.call("nc/nsDelete", { id: auto.id });
  });

  it("配置：列表（模糊 / 精确 / 分组）、详情、不存在", async () => {
    const p = await ready();
    const all = await p.call("nc/configs", { ns: "" });
    assert.equal(all.total, 3);
    assert.ok(all.items.every(c => !("content" in c)));
    assert.ok(all.items.find(c => c.dataId === "app.yml").size > 10);
    assert.equal((await p.call("nc/configs", { ns: "", dataId: "app" })).total, 1);
    // 真实 Nacos 的模糊查询只认 *：输入 "ap"、"yml"、"limits" 这类片段也要能查到（网页会自动补 *）
    assert.equal((await p.call("nc/configs", { ns: "", dataId: "ap" })).items[0].dataId, "app.yml");
    assert.equal((await p.call("nc/configs", { ns: "", dataId: "yml" })).total, 1);
    assert.equal((await p.call("nc/configs", { ns: "", dataId: "limit", group: "PRO" })).total, 1);
    assert.equal((await p.call("nc/configs", { ns: "", dataId: "app*" })).total, 1); // 用户自己写了 * 就原样用
    assert.equal((await p.call("nc/configs", { ns: "", dataId: "zzz" })).total, 0);
    assert.equal((await p.call("nc/configs", { ns: "", dataId: "app", mode: "accurate" })).total, 0);
    assert.equal((await p.call("nc/configs", { ns: "", dataId: "app.yml", mode: "accurate" })).total, 1);
    assert.equal((await p.call("nc/configs", { ns: "", group: "PROD" })).items[0].dataId, "limits.json");
    assert.equal((await p.call("nc/configs", { ns: "dev-ns" })).items[0].dataId, "dev.yml");
    const q = mock.reqs.filter(r => r.path === "/v1/cs/configs" && r.method === "GET").at(-1).query;
    assert.equal(q.tenant, "dev-ns");

    const c = await p.call("nc/config", { ns: "", dataId: "app.yml", group: "DEFAULT_GROUP" });
    assert.equal(c.exists, true);
    assert.match(c.content, /spring\.datasource\.password: s3cret/); // 界面里给你看完整内容
    assert.equal(c.type, "yaml");
    assert.equal(c.appName, "ca-studio");
    assert.equal(c.desc, "主配置");
    assert.match(c.md5, /^[0-9a-f]{32}$/);
    assert.ok(c.modifyTime > 0);
    assert.equal((await p.call("nc/config", { ns: "", dataId: "none.yml", group: "DEFAULT_GROUP" })).exists, false);
    await assert.rejects(p.call("nc/config", { ns: "", dataId: "", group: "g" }), /Data ID/);
  });

  it("配置：新建、重名拒绝、带 md5 修改、被别人改过就不覆盖、删除", async () => {
    const p = await ready({ writable: true });
    await p.call("nc/configPublish", { ns: "", dataId: "new.yml", group: "DEFAULT_GROUP", content: "k: v\n", type: "yaml", desc: "新的", appName: "x", isNew: true });
    const form = posts().filter(r => r.path === "/v1/cs/configs").at(-1).form;
    assert.deepEqual({ dataId: form.dataId, group: form.group, tenant: form.tenant, type: form.type, desc: form.desc, appName: form.appName }, { dataId: "new.yml", group: "DEFAULT_GROUP", tenant: "", type: "yaml", desc: "新的", appName: "x" });
    assert.equal(form.casMd5, undefined);
    await assert.rejects(p.call("nc/configPublish", { ns: "", dataId: "new.yml", group: "DEFAULT_GROUP", content: "z", isNew: true }), /同名/);
    await assert.rejects(p.call("nc/configPublish", { ns: "", dataId: "n2", group: "g", content: "  " }), /不能为空/);
    await assert.rejects(p.call("nc/configPublish", { ns: "", dataId: "n2", group: "g", content: "a", type: "exe" }), /格式/);
    await assert.rejects(p.call("nc/configPublish", { ns: "", dataId: "n2", group: "g", content: "x".repeat(1024 * 1024 + 1) }), /1MB/);

    const cur = await p.call("nc/config", { ns: "", dataId: "new.yml", group: "DEFAULT_GROUP" });
    await p.call("nc/configPublish", { ns: "", dataId: "new.yml", group: "DEFAULT_GROUP", content: "k: v2\n", type: "yaml", casMd5: cur.md5 });
    assert.equal((await p.call("nc/config", { ns: "", dataId: "new.yml", group: "DEFAULT_GROUP" })).content, "k: v2\n");
    // 用旧的 md5 再改：别人已经改过了
    await assert.rejects(p.call("nc/configPublish", { ns: "", dataId: "new.yml", group: "DEFAULT_GROUP", content: "k: v3\n", type: "yaml", casMd5: cur.md5 }), /被别人改过/);
    assert.equal((await p.call("nc/config", { ns: "", dataId: "new.yml", group: "DEFAULT_GROUP" })).content, "k: v2\n");

    await p.call("nc/configDelete", { ns: "", dataId: "new.yml", group: "DEFAULT_GROUP" });
    assert.equal((await p.call("nc/config", { ns: "", dataId: "new.yml", group: "DEFAULT_GROUP" })).exists, false);
    await assert.rejects(p.call("nc/configDelete", { ns: "", dataId: "new.yml", group: "DEFAULT_GROUP" }), /不存在/);
  });

  it("配置：历史版本、看某个版本、回滚、监听查询、克隆到别的命名空间", async () => {
    const p = await ready({ writable: true });
    const h = await p.call("nc/history", { ns: "", dataId: "app.yml", group: "DEFAULT_GROUP" });
    assert.equal(h.total, 2);
    assert.deepEqual(h.items.map(x => x.op), ["更新", "新增"]); // 新的在前
    assert.ok(h.items[0].time > h.items[1].time);
    const old = await p.call("nc/historyItem", { ns: "", dataId: "app.yml", group: "DEFAULT_GROUP", nid: h.items[1].nid });
    assert.match(old.content, /8080/);
    await assert.rejects(p.call("nc/historyItem", { ns: "", dataId: "app.yml", group: "DEFAULT_GROUP", nid: "abc" }), /不合法/);
    // 回滚 = 把旧版本内容发布回去
    const cur = await p.call("nc/config", { ns: "", dataId: "app.yml", group: "DEFAULT_GROUP" });
    assert.match(cur.content, /8081/);
    await p.call("nc/configPublish", { ns: "", dataId: "app.yml", group: "DEFAULT_GROUP", content: old.content, type: cur.type, casMd5: cur.md5 });
    assert.match((await p.call("nc/config", { ns: "", dataId: "app.yml", group: "DEFAULT_GROUP" })).content, /8080/);
    assert.equal((await p.call("nc/history", { ns: "", dataId: "app.yml", group: "DEFAULT_GROUP" })).total, 3);

    const l = await p.call("nc/listeners", { ns: "", dataId: "app.yml", group: "DEFAULT_GROUP" });
    assert.deepEqual(l.items.map(x => x.ip), ["10.0.0.5", "10.0.0.6"]);
    assert.equal(l.items[0].md5, (await p.call("nc/config", { ns: "", dataId: "app.yml", group: "DEFAULT_GROUP" })).md5);

    await p.call("nc/configClone", { ns: "", dataId: "limits.json", group: "PROD", toNs: "dev-ns" });
    const c = await p.call("nc/config", { ns: "dev-ns", dataId: "limits.json", group: "PROD" });
    assert.equal(c.exists, true);
    assert.equal(c.type, "json");
    await assert.rejects(p.call("nc/configClone", { ns: "", dataId: "limits.json", group: "PROD", toNs: "dev-ns" }), /已经有同名/);
    await p.call("nc/configClone", { ns: "", dataId: "limits.json", group: "PROD", toNs: "dev-ns", overwrite: true });
    await assert.rejects(p.call("nc/configClone", { ns: "", dataId: "limits.json", group: "PROD", toNs: "" }), /一样/);
  });

  it("服务：列表、详情、实例、改权重 / 下线、新建 / 保存 / 删除", async () => {
    const p = await ready({ writable: true });
    const l = await p.call("nc/services", { ns: "" });
    assert.equal(l.total, 2);
    const ca = l.items.find(s => s.name === "ca-studio");
    assert.deepEqual({ group: ca.group, ip: ca.ipCount, healthy: ca.healthy }, { group: "DEFAULT_GROUP", ip: 2, healthy: 1 });
    assert.equal((await p.call("nc/services", { ns: "", name: "crm" })).total, 1);
    assert.equal((await p.call("nc/services", { ns: "dev-ns" })).total, 0);

    const d = await p.call("nc/service", { ns: "", name: "ca-studio", group: "DEFAULT_GROUP" });
    assert.equal(d.name, "ca-studio");
    assert.deepEqual(d.clusters.map(c => c.name), ["DEFAULT"]);
    await assert.rejects(p.call("nc/service", { ns: "", name: "nope", group: "DEFAULT_GROUP" }), /service not found/);

    const i = await p.call("nc/instances", { ns: "", name: "ca-studio", group: "DEFAULT_GROUP" });
    assert.equal(i.total, 2);
    assert.deepEqual(i.items.map(x => [x.ip, x.port, x.healthy, x.enabled]), [["10.0.0.1", 8080, true, true], ["10.0.0.2", 8080, false, true]]);
    assert.deepEqual(i.items[0].metadata, { version: "1.2" });

    await p.call("nc/instanceUpdate", { ns: "", name: "ca-studio", group: "DEFAULT_GROUP", ip: "10.0.0.1", port: 8080, weight: 0.5, enabled: false, metadata: { version: "1.3" }, cluster: "DEFAULT", ephemeral: true });
    const u = (await p.call("nc/instances", { ns: "", name: "ca-studio", group: "DEFAULT_GROUP" })).items[0];
    assert.deepEqual({ w: u.weight, e: u.enabled, m: u.metadata }, { w: 0.5, e: false, m: { version: "1.3" } });
    await assert.rejects(p.call("nc/instanceUpdate", { ns: "", name: "ca-studio", ip: "10.0.0.1", port: 8080, weight: 99999 }), /权重/);
    await assert.rejects(p.call("nc/instanceUpdate", { ns: "", name: "ca-studio", ip: "10.0.0.1", port: 0, weight: 1 }), /端口/);

    await p.call("nc/serviceSave", { ns: "", name: "tmp-svc", group: "DEFAULT_GROUP", protectThreshold: 0.3, metadata: { a: "1" }, isNew: true });
    assert.equal((await p.call("nc/service", { ns: "", name: "tmp-svc", group: "DEFAULT_GROUP" })).protectThreshold, 0.3);
    await assert.rejects(p.call("nc/serviceSave", { ns: "", name: "tmp-svc", group: "DEFAULT_GROUP", protectThreshold: 0.3, isNew: true }), /already exists/);
    await p.call("nc/serviceSave", { ns: "", name: "tmp-svc", group: "DEFAULT_GROUP", protectThreshold: 0.6, metadata: { b: "2" } });
    const t = await p.call("nc/service", { ns: "", name: "tmp-svc", group: "DEFAULT_GROUP" });
    assert.deepEqual({ th: t.protectThreshold, md: t.metadata }, { th: 0.6, md: { b: "2" } });
    await assert.rejects(p.call("nc/serviceSave", { ns: "", name: "tmp-svc", protectThreshold: 2 }), /0 到 1/);
    await p.call("nc/serviceDelete", { ns: "", name: "tmp-svc", group: "DEFAULT_GROUP" });
    await assert.rejects(p.call("nc/serviceDelete", { ns: "", name: "ca-studio", group: "DEFAULT_GROUP" }), /not empty/);
    assert.deepEqual(await p.call("nc/subscribers", { ns: "", name: "ca-studio", group: "DEFAULT_GROUP" }), { supported: false, items: [] });
  });

  it("集群节点；权限：用户 / 角色 / 权限的列表和增删（用户列表里没有密码哈希）", async () => {
    const p = await ready({ writable: true });
    const c = await p.call("nc/cluster");
    assert.deepEqual(c.items.map(n => [n.address, n.state]), [["10.0.1.1:8848", "UP"], ["10.0.1.2:8848", "SUSPICIOUS"]]);
    assert.equal(c.items[0].version, "2.2.3");

    const users = await p.call("nc/authList", { kind: "users" });
    assert.deepEqual(users.items.map(u => u.username), ["nacos", "ops"]);
    assert.ok(!JSON.stringify(users).includes("$2a$"));
    await p.call("nc/authCreate", { kind: "users", username: "newbie", password: "pw1" });
    assert.equal((await p.call("nc/authList", { kind: "users", search: "new" })).total, 1);
    await assert.rejects(p.call("nc/authCreate", { kind: "users", username: "newbie", password: "pw1" }), /already exist/);
    await p.call("nc/userPassword", { username: "newbie", password: "pw2" });
    assert.equal(posts().filter(r => r.method === "PUT" && r.path === "/v1/auth/users").at(-1).form.newPassword, "pw2");
    await p.call("nc/authDelete", { kind: "users", username: "newbie" });
    assert.equal((await p.call("nc/authList", { kind: "users", search: "new" })).total, 0);

    assert.equal((await p.call("nc/authList", { kind: "roles" })).items.length, 2);
    await p.call("nc/authCreate", { kind: "roles", role: "qa", username: "ops" });
    await p.call("nc/authDelete", { kind: "roles", role: "qa", username: "ops" });
    assert.equal((await p.call("nc/authList", { kind: "roles", search: "qa" })).total, 0);

    assert.deepEqual((await p.call("nc/authList", { kind: "permissions" })).items, [{ role: "dev", resource: "dev-ns:*:*", action: "rw" }]);
    await p.call("nc/authCreate", { kind: "permissions", role: "dev", resource: "public:*:*", action: "r" });
    await assert.rejects(p.call("nc/authCreate", { kind: "permissions", role: "dev", resource: "x", action: "x" }), /r、w 或 rw/);
    await p.call("nc/authDelete", { kind: "permissions", role: "dev", resource: "public:*:*", action: "r" });
    assert.equal((await p.call("nc/authList", { kind: "permissions" })).items.length, 1);
    await assert.rejects(p.call("nc/authList", { kind: "hack" }), /不认识/);
  });

  it("登录令牌过期后自动重新登录", async () => {
    const p = await ready();
    const before = mock.logins;
    await p.call("nc/namespaces");
    await mock.setMode("expire"); // 让服务端把所有令牌作废
    const r = await p.call("nc/namespaces");
    assert.equal(r.items.length, 2);
    assert.equal(mock.logins, before + 1);
  });

  it("AI 工具全部只读；配置里的密码、密钥会被打码；结果里没有密码和令牌", async () => {
    const p = await ready({ writable: true }); // 就算插件是可写的，AI 工具也还是只读
    const tools = (await p.call("mcp/tools")).tools;
    assert.deepEqual(tools.map(t => t.name).sort(), ["nacos_cluster", "nacos_config", "nacos_config_history", "nacos_configs", "nacos_namespaces", "nacos_service", "nacos_services", "nacos_status"]);
    assert.ok(tools.every(t => t.annotations.readOnlyHint === true));
    const before = posts().length;
    const texts = [];
    const run = async (n, a) => {
      const r = await p.tool(n, a);
      assert.equal(r.isError, false, n + "：" + r.text);
      texts.push(r.text);
      return r.text;
    };
    assert.match(await run("nacos_status"), /2\.2\.3[\s\S]*只读/);
    assert.match(await run("nacos_namespaces"), /开发环境[\s\S]*dev-ns/);
    assert.match(await run("nacos_configs", { data_id: "app" }), /app\.yml/);
    assert.doesNotMatch(await run("nacos_configs", {}), /s3cret/);

    const yml = await run("nacos_config", { data_id: "app.yml" });
    assert.match(yml, /server\.port: 808\d/);
    assert.match(yml, /spring\.datasource\.password: \*{6}/);
    assert.doesNotMatch(yml, /s3cret/);
    const props = await run("nacos_config", { data_id: "db.properties" });
    assert.match(props, /jdbc\.username=root/);
    assert.match(props, /jdbc\.password=\*{6}/);
    assert.doesNotMatch(props, /abc123|hunter2/);
    const json = await run("nacos_config", { data_id: "limits.json", group: "PROD" });
    assert.match(json, /"qps": 100/);
    assert.doesNotMatch(json, /k-123456/);
    assert.match(await run("nacos_config", { data_id: "dev.yml", namespace: "开发环境" }), /a: 1/); // 用名称选命名空间
    assert.match(await run("nacos_config", { data_id: "nope" }), /没有这条/);
    assert.match(await run("nacos_config_history", { data_id: "app.yml" }), /更新[\s\S]*新增/);
    assert.match(await run("nacos_services"), /ca-studio[\s\S]*1\/2|ca-studio.*实例 1\/2/);
    assert.match(await run("nacos_service", { name: "ca-studio" }), /10\.0\.0\.1:8080[\s\S]*10\.0\.0\.2:8080[\s\S]*不健康/);
    assert.match(await run("nacos_cluster"), /10\.0\.1\.1:8848\s+UP/);

    assert.equal(posts().length, before); // 没发过任何写请求
    const all = texts.join("\n");
    assert.ok(!all.includes(PASS));
    assert.ok(!/tok-\d/.test(all));
    assert.equal((await p.tool("nacos_config", { data_id: "" })).isError, true);
  });
});
