import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import { launch, tmpdir } from "./helpers.mjs";
import { PASS, startMockRedis, USER, USER_PASS } from "./mock-redis.mjs";

describe("redis", { concurrency: 1 }, () => {
  let mock;
  const running = [];
  before(async () => {
    mock = await startMockRedis();
  });
  after(() => {
    running.forEach(p => p.stop());
    mock?.close();
  });
  async function start(home) {
    const p = launch("redis", home ? { home } : {});
    running.push(p);
    await p.init();
    return p;
  }
  async function ready({ writable = false, ...extra } = {}) {
    const p = await start();
    await p.call("rd/connSave", { url: mock.url, password: PASS, ...extra });
    if (writable) await p.call("rd/setReadonly", { readonly: false });
    return p;
  }
  const writes = () => mock.log.filter(l => /^(SET|DEL|EXPIRE|PERSIST|RENAMENX|HSET|HDEL|SADD|SREM|ZADD|ZREM|RPUSH|LSET|LREM|FLUSH)/.test(l));

  it("连接：地址检查、密码错 / 缺密码说人话且不泄露、连不上、连接串里的密码和库号", async () => {
    const p = await start();
    assert.equal((await p.call("rd/status")).saved, false);
    await assert.rejects(p.call("rd/keys", {}), /还没有连接/);
    await assert.rejects(p.call("rd/connTest", { url: "http://example.com" }), /redis:\/\//);
    await assert.rejects(p.call("rd/connTest", { url: "" }), /请填/);
    await assert.rejects(p.call("rd/connTest", { url: mock.url, password: "wrong-pass-xyz" }), e => {
      assert.match(e.message, /账号或密码不对/);
      assert.ok(!e.message.includes("wrong-pass-xyz"));
      return true;
    });
    await assert.rejects(p.call("rd/connTest", { url: mock.url }), /需要密码/);
    await assert.rejects(p.call("rd/connTest", { url: "redis://127.0.0.1:9", password: "x" }), /连不上|拒绝|超时/);
    const t = await p.call("rd/connTest", { url: `redis://:${PASS}@127.0.0.1:${mock.port}/0` }); // 连接串里带密码
    assert.equal(t.ok, true);
    assert.equal(t.version, "7.2.4");
    await assert.rejects(p.call("rd/connTest", { url: mock.url, password: PASS, db: 99 }), /0~255|范围/);
    // 账号（ACL）登录
    const a = await p.call("rd/connTest", { url: mock.url, username: USER, password: USER_PASS });
    assert.equal(a.ok, true);
    assert.equal((await p.call("rd/status")).saved, false, "测试连接不保存");
  });

  it("M-Harness「连接」里配好的 Redis：自动列出地址 / 账号 / 库号，不读加密的密码，只列 redis 且已启用的", async () => {
    const home = tmpdir("redis-host");
    fs.writeFileSync(path.join(home, "connections.json"), JSON.stringify({ connections: [
      { id: "r1", kind: "redis", name: "悟空", env: "测试", enabled: true, fields: { host: "10.1.2.3", port: "6380", db: "2", username: "app" } },
      { id: "r2", kind: "redis", name: "停用的", enabled: false, fields: { host: "10.9.9.9", port: "6379" } },
      { id: "x1", kind: "xxljob", name: "别的", enabled: true, fields: { url: "http://a" } },
      { id: "d1", kind: "database", name: "库", enabled: true, fields: { host: "pg", port: "1921" } },
    ] }));
    fs.writeFileSync(path.join(home, "connection-secrets.json"), JSON.stringify({ r1: { password: "enc:djE-FAKE-ENCRYPTED" } }));
    const p = await start(home);
    const info = await p.call("rd/connInfo");
    assert.equal(info.saved, false);
    assert.equal(info.hostConns.length, 1);
    assert.deepEqual({ ...info.hostConns[0] }, { id: "r1", name: "悟空", env: "测试", host: "10.1.2.3", port: 6380, db: 2, username: "app", tls: false, hasPassword: true });
    assert.ok(!JSON.stringify(info).includes("FAKE-ENCRYPTED"), "加密串不出现在结果里");
    assert.equal((await p.call("rd/hostConns")).items.length, 1);
    // 没有 connections.json 也不报错
    const q = await start();
    assert.deepEqual((await q.call("rd/hostConns")).items, []);
  });

  it("M-Harness 连接类插件：宿主 connection/connect 交来连接，界面 / AI 带着 connectionId 就直接用，不用再填", async () => {
    const p = await start();
    const conn = (over = {}) => ({ id: "h1", connectionId: "h1", name: "悟空", display_name: "悟空", host: "127.0.0.1", port: mock.port, username: "", password: PASS, db: 0, tls: false, config: { db: 0, tls: false, environment: "测试", is_production: false }, ...over });
    // 还没交连接：带 connectionId 调用，要给出宿主认得的「尚未建立」，它会重连后再试
    await assert.rejects(p.call("rd/status", { connectionId: "h1" }), /连接尚未建立或已经断开/);
    assert.deepEqual(await p.call("connection/connect", { connection: conn() }), { ok: true });
    const st = await p.call("rd/status", { connectionId: "h1" });
    assert.equal(st.connected, true);
    assert.equal(st.fromHost, true);
    assert.equal(st.connName, "悟空");
    assert.equal(st.version, "7.2.4");
    assert.ok(!JSON.stringify(st).includes(PASS), "密码不回传");
    const ks = await p.call("rd/keys", { connectionId: "h1", match: "user:*" });
    assert.deepEqual(ks.items.map(i => i.key).sort(), ["user:1", "user:2"]);
    // 不带 connectionId = 插件自己保存的那个（这里没有）
    assert.equal((await p.call("rd/status")).saved, false);
    await assert.rejects(p.call("rd/keys", {}), /还没有连接/);
    // 宿主的连接不能在插件里改 / 清掉
    await assert.rejects(p.call("rd/connSave", { connectionId: "h1", url: mock.url }), /设置 → 连接/);
    await assert.rejects(p.call("rd/disconnect", { connectionId: "h1" }), /设置 → 连接/);
    // 默认只读；放开后可写
    await assert.rejects(p.call("rd/write", { connectionId: "h1", op: "set", key: "k-host", value: "1" }), /只读/);
    await p.call("rd/setReadonly", { connectionId: "h1", readonly: false });
    await p.call("rd/write", { connectionId: "h1", op: "set", key: "k-host", value: "1" });
    assert.equal((await p.call("rd/key", { connectionId: "h1", key: "k-host" })).value.text, "1");
    await p.call("rd/write", { connectionId: "h1", op: "del", key: "k-host" }); // 不留数据给别的测试
    // AI 工具：宿主把连接放在 lifecycle.connection 里
    const r = await p.call("mcp/call", { tool: "redis_status", arguments: {}, lifecycle: { connection: conn() } });
    assert.match(r.content[0].text, /7\.2\.4/);
    assert.ok(!r.isError);
    assert.ok(!JSON.stringify(r).includes(PASS));
    // 断开后用不了
    await p.call("connection/disconnect", { connectionId: "h1", id: "h1" });
    await assert.rejects(p.call("rd/status", { connectionId: "h1" }), /连接尚未建立或已经断开/);
  });

  it("M-Harness 连接：「生产」环境永远只读；密码错 / 缺密码说人话且不泄露；同时有多个连接互不串", async () => {
    const p = await start();
    const mk = (id, over = {}, cfgOver = {}) => ({ id, name: id, host: "127.0.0.1", port: mock.port, username: "", password: PASS, config: { environment: "测试", is_production: false, ...cfgOver }, ...over });
    await p.call("connection/connect", { connection: mk("prod", {}, { environment: "生产", is_production: true }) });
    await p.call("connection/connect", { connection: mk("dev") });
    await assert.rejects(p.call("rd/setReadonly", { connectionId: "prod", readonly: false }), /生产/);
    await p.call("rd/setReadonly", { connectionId: "dev", readonly: false });
    // dev 放开了只读，prod 仍然不能写
    await assert.rejects(p.call("rd/write", { connectionId: "prod", op: "set", key: "k-prod", value: "1" }), /只读/);
    await p.call("rd/write", { connectionId: "dev", op: "set", key: "k-dev", value: "1" });
    await p.call("rd/write", { connectionId: "dev", op: "del", key: "k-dev" }); // 不留数据给别的测试
    assert.equal((await p.call("rd/status", { connectionId: "prod" })).prod, true);
    assert.equal((await p.call("rd/status", { connectionId: "dev" })).prod, false);
    // 密码错 / 缺
    await p.call("connection/connect", { connection: mk("bad", { password: "wrong-pass-xyz" }) });
    await assert.rejects(p.call("rd/keys", { connectionId: "bad" }), e => {
      assert.match(e.message, /账号或密码不对/);
      assert.ok(!e.message.includes("wrong-pass-xyz"));
      return true;
    });
    await p.call("connection/connect", { connection: mk("nopw", { password: "" }) });
    await assert.rejects(p.call("rd/keys", { connectionId: "nopw" }), /需要密码/);
    // 配置不合法：主机为空 / 端口不对
    await assert.rejects(p.call("connection/connect", { connection: mk("x", { host: " " }) }), /主机/);
    await assert.rejects(p.call("connection/connect", { connection: mk("y", { port: 70000 }) }), /端口/);
    // 宿主改了密码重新交一次：下一次调用用新的
    await p.call("connection/connect", { connection: mk("bad", { password: PASS }) });
    assert.equal((await p.call("rd/status", { connectionId: "bad" })).connected, true);
  });

  it("保存后：状态、密码不回传、重启后还在、默认只读、断开会清掉账号密码", async () => {
    const home = tmpdir("redis-home");
    const p = await start(home);
    const s = await p.call("rd/connSave", { url: mock.url, password: PASS });
    assert.equal(s.saved, true);
    assert.equal(s.hasPassword, true);
    assert.equal(s.readonly, true);
    assert.ok(!JSON.stringify(s).includes(PASS));
    const st = await p.call("rd/status");
    assert.equal(st.connected, true);
    assert.equal(st.version, "7.2.4");
    assert.deepEqual(st.dbs.map(d => d.db), [0, 1]);
    assert.ok(!JSON.stringify(st).includes(PASS));
    // 再保存一次不填密码：沿用
    await p.call("rd/connSave", { url: mock.url });
    assert.equal((await p.call("rd/status")).connected, true);
    p.stop();
    const q = await start(home);
    const st2 = await q.call("rd/status");
    assert.equal(st2.connected, true, "重启后仍连得上");
    assert.equal(st2.readonly, true);
    await q.call("rd/disconnect");
    const d = await q.call("rd/connInfo");
    assert.equal(d.saved, false);
    const saved = JSON.parse(fs.readFileSync(path.join(home, "plugin-data", "redis", "settings.json"), "utf8"));
    assert.equal(saved.password, "");
  });

  it("浏览键：SCAN 分页、模式匹配、按类型过滤、类型和过期时间、切库；不发 KEYS", async () => {
    const p = await ready();
    mock.log.length = 0;
    const all = [];
    let cursor = "0";
    let pages = 0;
    do {
      const r = await p.call("rd/keys", { match: "*", limit: 100, cursor });
      all.push(...r.items);
      cursor = r.cursor;
      pages++;
    } while (cursor !== "0" && pages < 20);
    assert.equal(all.length, 250 + 10, "db0 里共 260 个键：" + all.length);
    assert.ok(pages >= 2, "要分页");
    assert.ok(new Set(all.map(i => i.key)).size === all.length, "没有重复");
    assert.ok(!mock.log.some(l => l.startsWith("KEYS")), "不能用 KEYS");
    const u = await p.call("rd/keys", { match: "user:*" });
    assert.deepEqual(u.items.map(i => i.key).sort(), ["user:1", "user:2"]);
    assert.equal(u.items[0].type, "hash");
    const s = await p.call("rd/keys", { match: "session:*" });
    assert.equal(s.items[0].type, "string");
    assert.ok(s.items[0].ttl > 3_000_000 && s.items[0].ttl <= 3_600_000, "毫秒级剩余时间");
    assert.equal((await p.call("rd/keys", { match: "counter" })).items[0].ttl, -1);
    const z = await p.call("rd/keys", { match: "*", type: "zset" });
    assert.deepEqual(z.items.map(i => i.key), ["rank"]);
    const d1 = await p.call("rd/keys", { match: "*", db: 1 });
    assert.deepEqual(d1.items.map(i => i.key), ["other-db-key"]);
    assert.equal((await p.call("rd/keys", { match: "nope-*" })).items.length, 0);
  });

  it("看一个键：各种类型的内容、过期时间、编码；JSON 美化；二进制给十六进制；不存在", async () => {
    const p = await ready();
    const str = await p.call("rd/key", { key: "counter" });
    assert.equal(str.type, "string");
    assert.equal(str.value.text, "42");
    assert.equal(str.ttl, -1);
    assert.equal(str.encoding, "embstr");
    const js = await p.call("rd/key", { key: "session:abc" });
    assert.ok(js.value.json && /"uid": 1/.test(js.value.json), "JSON 缩进展示");
    assert.ok(js.ttl > 0);
    const h = await p.call("rd/key", { key: "user:1" });
    assert.equal(h.type, "hash");
    assert.equal(h.size, 3);
    assert.deepEqual(h.value.items.map(i => i.field).sort(), ["age", "name", "password"]);
    assert.equal(h.value.items.find(i => i.field === "name").value.t, "张三");
    const l = await p.call("rd/key", { key: "queue:jobs" });
    assert.deepEqual(l.value.items.map(i => i.value.t), ["job-1", "job-2", "job-3"]);
    assert.equal((await p.call("rd/key", { key: "tags" })).value.items.length, 3);
    const zs = await p.call("rd/key", { key: "rank" });
    assert.deepEqual(zs.value.items.map(i => i.member.t + ":" + i.score), ["carol:70", "bob:80", "alice:90"]);
    const xs = await p.call("rd/key", { key: "events" });
    assert.equal(xs.value.items.length, 2);
    assert.deepEqual(xs.value.items[0].fields[0], ["type", "login"]);
    const bin = await p.call("rd/key", { key: "bin:key" });
    assert.equal(bin.value.bin, true);
    assert.match(bin.value.text, /00 01 02 ff fe 41 42/);
    const no = await p.call("rd/key", { key: "no-such-key" });
    assert.equal(no.exists, false);
    assert.equal((await p.call("rd/key", { key: "other-db-key", db: 1 })).value.text, "hello from db1");
  });

  it("概览、慢查询、客户端、配置：配置里的密码被隐藏", async () => {
    const p = await ready();
    const o = await p.call("rd/overview");
    assert.equal(o.cards.version, "7.2.4");
    assert.equal(o.cards.hitRate, 90);
    assert.equal(o.cards.maxmemory, "不限制");
    assert.equal(o.cards.memory, "1.0 MB");
    assert.deepEqual(o.dbs.map(d => d.db), [0, 1]);
    assert.ok(o.sections.some(s => s.section === "Memory"));
    const sl = await p.call("rd/slowlog", {});
    assert.equal(sl.total, 2);
    assert.equal(sl.items[0].ms, 15.23);
    assert.equal(sl.items[0].cmd, "KEYS *");
    assert.equal(sl.thresholdUs, 10000);
    const cl = await p.call("rd/clients");
    assert.ok(cl.total >= 1);
    const cf = await p.call("rd/config", { pattern: "*" });
    const rp = cf.items.find(i => i.key === "requirepass");
    assert.match(rp.value, /已隐藏/);
    assert.ok(!JSON.stringify(cf).includes('"pw"') && !JSON.stringify(cf).includes(PASS + '"'), "不泄露 requirepass");
    assert.equal(cf.items.find(i => i.key === "databases").value, "16");
  });

  it("默认只读：写操作被拒绝，而且一条写命令都没发给服务器", async () => {
    const p = await ready();
    mock.log.length = 0;
    for (const op of [{ op: "set", key: "x", value: "1" }, { op: "del", key: "counter" }, { op: "expire", key: "counter", ttl: 10 }, { op: "hset", key: "user:1", field: "a", value: "b" }]) {
      await assert.rejects(p.call("rd/write", op), /只读/);
    }
    assert.deepEqual(writes(), []);
    assert.equal((await p.call("rd/key", { key: "counter" })).value.text, "42");
    // 读操作里也没有夹带写命令
    await p.call("rd/keys", { match: "*", limit: 50 });
    await p.call("rd/overview");
    await p.call("rd/key", { key: "user:1" });
    assert.deepEqual(writes(), []);
  });

  it("关闭只读后可以改：字符串（带过期）、过期时间、hash / set / zset / list、改名、删除；报错说人话", async () => {
    const p = await ready({ writable: true });
    assert.equal((await p.call("rd/status")).readonly, false);
    await p.call("rd/write", { op: "set", key: "w:str", value: "hello 世界", ttl: 120 });
    const a = await p.call("rd/key", { key: "w:str" });
    assert.equal(a.value.text, "hello 世界");
    assert.ok(a.ttl > 100_000 && a.ttl <= 120_000);
    await p.call("rd/write", { op: "persist", key: "w:str" });
    assert.equal((await p.call("rd/key", { key: "w:str" })).ttl, -1);
    await p.call("rd/write", { op: "expire", key: "w:str", ttl: 60 });
    assert.ok((await p.call("rd/key", { key: "w:str" })).ttl > 0);
    await assert.rejects(p.call("rd/write", { op: "expire", key: "w:str", ttl: 0 }), /正整数/);
    await p.call("rd/write", { op: "hset", key: "user:2", field: "city", value: "北京" });
    assert.equal((await p.call("rd/key", { key: "user:2" })).value.items.find(i => i.field === "city").value.t, "北京");
    await p.call("rd/write", { op: "hdel", key: "user:2", field: "city" });
    await p.call("rd/write", { op: "sadd", key: "tags", value: "z" });
    assert.equal((await p.call("rd/key", { key: "tags" })).size, 4);
    await p.call("rd/write", { op: "srem", key: "tags", value: "z" });
    await p.call("rd/write", { op: "zadd", key: "rank", member: "x", value: "dave", score: 95 });
    await assert.rejects(p.call("rd/write", { op: "zadd", key: "rank", value: "dave", score: "abc" }), /数字/);
    await p.call("rd/write", { op: "rpush", key: "queue:jobs", value: "job-4" });
    await p.call("rd/write", { op: "lset", key: "queue:jobs", index: 0, value: "job-0" });
    assert.equal((await p.call("rd/key", { key: "queue:jobs" })).value.items[0].value.t, "job-0");
    await p.call("rd/write", { op: "rename", key: "w:str", to: "w:renamed" });
    await assert.rejects(p.call("rd/write", { op: "rename", key: "w:renamed", to: "counter" }), /已经存在/);
    await p.call("rd/write", { op: "del", key: "w:renamed" });
    assert.equal((await p.call("rd/key", { key: "w:renamed" })).exists, false);
    await assert.rejects(p.call("rd/write", { op: "del", key: "w:renamed" }), /不存在/);
    await assert.rejects(p.call("rd/write", { op: "flushall", key: "x" }), /不认识/);
    await p.call("rd/setReadonly", { readonly: true });
    await assert.rejects(p.call("rd/write", { op: "set", key: "x", value: "1" }), /只读/);
  });

  it("只读账号（ACL）：写操作被服务器拒绝，错误说人话", async () => {
    const p = await start();
    await p.call("rd/connSave", { url: mock.url, username: USER, password: USER_PASS });
    await p.call("rd/setReadonly", { readonly: false });
    assert.equal((await p.call("rd/key", { key: "counter" })).value.text, "42");
    await assert.rejects(p.call("rd/write", { op: "set", key: "acl:x", value: "1" }), /没有权限/);
  });

  it("给 AI 的工具：全部只读、能用、隐藏密码和密钥", async () => {
    const p = await ready({ writable: true }); // 即使界面里关了只读，工具也只读
    const tools = (await p.call("mcp/tools")).tools;
    assert.deepEqual(tools.map(t => t.name).sort(), ["redis_info", "redis_key", "redis_keys", "redis_slowlog", "redis_status"]);
    assert.ok(tools.every(t => t.annotations.readOnlyHint === true));
    const run = async (n, a = {}) => {
      const r = await p.tool(n, a);
      assert.ok(!r.isError, r.text);
      return r.text;
    };
    assert.match(await run("redis_status"), /7\.2\.4[\s\S]*db0=/);
    const ks = await run("redis_keys", { match: "user:*" });
    assert.match(ks, /user:1  \[hash\]/);
    const hash = await run("redis_key", { key: "user:1" });
    assert.match(hash, /name = 张三/);
    assert.ok(!hash.includes("s3cret-pass"), "hash 里的 password 字段被隐藏");
    const sess = await run("redis_key", { key: "session:abc" });
    assert.ok(!sess.includes("tok-abcdef"), "JSON 里的 token 被隐藏");
    assert.match(sess, /"uid": 1/);
    const conf = await run("redis_key", { key: "config:app" });
    assert.ok(!conf.includes("hunter2"), "properties 里的密码被隐藏");
    assert.match(conf, /port=8080/);
    assert.match(await run("redis_info"), /命中率 90%/);
    assert.match(await run("redis_info", { section: "memory" }), /used_memory:1048576/);
    assert.match(await run("redis_slowlog"), /15\.23 ms  KEYS \*/);
    mock.log.length = 0;
    await run("redis_keys", { match: "*", limit: 20 });
    await run("redis_key", { key: "counter" });
    assert.deepEqual(writes(), []);
    const none = await p.tool("redis_key", { key: "nope" });
    assert.match(none.text, /不存在/);
  });

  it("没连接时工具说明白怎么办；连不上时给出原因", async () => {
    const p = await start();
    assert.match((await p.tool("redis_status")).text, /还没有连接/);
    const r = await p.tool("redis_keys", {});
    assert.equal(r.isError, true);
    assert.match(r.text, /还没有连接/);
    await p.call("rd/connSave", { url: "redis://127.0.0.1:9", password: "x" });
    const s = await p.call("rd/status");
    assert.equal(s.connected, false);
    assert.match(s.error, /连不上|拒绝|超时/);
  });

  it("TLS 地址（rediss://）连普通端口会失败并给出提示，不会卡死", async () => {
    const p = await start();
    const t0 = Date.now();
    await assert.rejects(p.call("rd/connTest", { url: `rediss://127.0.0.1:${mock.port}`, password: PASS }), /TLS|重置|关闭|证书|超时|连/);
    assert.ok(Date.now() - t0 < 15000);
  });
});
