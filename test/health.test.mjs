import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { after, before, describe, it } from "node:test";
import { launch, tmpdir } from "./helpers.mjs";
import { startMockActuator, startMockHealthSw } from "./mock-health.mjs";
import { AK, SK, startMockSls } from "./mock-sls.mjs";
import { createRequire } from "node:module";
import { PASS, startMockNacos, USER } from "./mock-nacos.mjs";

const SAMPLE = path.join(path.dirname(fileURLToPath(import.meta.url)), "fixtures", "health-sample");

describe("service-health", { concurrency: 1 }, () => {
  let act, sw, nacos, sls;
  const running = [];
  before(async () => {
    act = await startMockActuator();
    sw = await startMockHealthSw();
    nacos = await startMockNacos();
    sls = await startMockSls();
  });
  after(() => {
    running.forEach(p => p.stop());
    act?.close();
    sw?.close();
    nacos?.close();
    sls?.close();
  });
  async function start() {
    const p = launch("service-health");
    running.push(p);
    await p.init();
    return p;
  }
  const full = (over = {}) => ({
    name: "ca-studio",
    service: "ca-studio",
    http: { url: act.base },
    sw: { url: sw.base },
    nacos: { url: nacos.base, user: USER, password: PASS, dataIds: "app.yml" },
    code: { dir: SAMPLE },
    ...over,
  });
  async function runAndWait(p, id) {
    const { jobId } = await p.call("sh/run", { id });
    for (let i = 0; i < 200; i++) {
      const j = await p.call("sh/job", { jobId });
      if (j.state === "done") return j;
      if (j.state === "error") throw new Error(j.error);
      await new Promise(r => setTimeout(r, 150));
    }
    throw new Error("检查超时");
  }

  it("目标管理：校验输入；密码不回传；不填密码保持原来的", async () => {
    const p = await start();
    await assert.rejects(p.call("sh/save", { target: { name: "x" } }), /至少接入一个数据源/);
    await assert.rejects(p.call("sh/save", { target: { name: "x", http: { url: "http://example.com" } } }), /https/);
    await assert.rejects(p.call("sh/save", { target: { name: "x", http: { url: "http://u:p@127.0.0.1:9" } } }), /账号密码/);
    await assert.rejects(p.call("sh/save", { target: { name: "x", sw: { url: sw.base } } }), /服务名/);
    await assert.rejects(p.call("sh/save", { target: { name: "x", code: { dir: path.join(SAMPLE, "不存在") } } }), /不存在/);
    const r = await p.call("sh/save", { target: full() });
    const id = r.target.id;
    assert.equal(r.target.nacos.hasPassword, true);
    assert.equal(r.target.nacos.password, undefined);
    assert.ok(!JSON.stringify(r).includes(PASS));
    assert.deepEqual(r.target.sources, { http: true, sw: true, nacos: true, code: true, log: false });
    // 不填密码 = 保持
    await p.call("sh/save", { target: { ...full(), id, name: "改了名", nacos: { url: nacos.base, user: USER, dataIds: "app.yml" } } });
    const l = await p.call("sh/targets");
    assert.equal(l.targets.length, 1);
    assert.equal(l.targets[0].name, "改了名");
    assert.equal(l.targets[0].nacos.hasPassword, true);
    const t = await p.call("sh/test", { target: { id, name: "x", nacos: { url: nacos.base, user: USER, service: "ca-studio" } }, which: "nacos" });
    assert.equal(t.ok, true, t.message);
    // 清掉密码
    await p.call("sh/save", { target: { ...full(), id, nacos: { url: nacos.base, user: USER, clearPassword: true } } });
    assert.equal((await p.call("sh/targets")).targets[0].nacos.hasPassword, false);
    await p.call("sh/delete", { id });
    assert.equal((await p.call("sh/targets")).targets.length, 0);
  });

  it("测试连接：地址不对说人话", async () => {
    const p = await start();
    const bad = await p.call("sh/test", { target: { http: { url: "http://127.0.0.1:9" } }, which: "http" });
    assert.equal(bad.ok, false);
    assert.match(bad.message, /拒绝|连不上|超时/);
    const ok = await p.call("sh/test", { target: { http: { url: act.base } }, which: "http" });
    assert.equal(ok.ok, true);
    const s = await p.call("sh/test", { target: { sw: { url: sw.base } }, which: "sw" });
    assert.equal(s.ok, true);
    assert.match(s.message, /10\.1\.0/);
    const c = await p.call("sh/test", { target: { code: { dir: SAMPLE } }, which: "code" });
    assert.equal(c.ok, true);
  });

  it("完整体检：8 个维度都有结论，问题带位置、证据、步骤、收益", async () => {
    const p = await start();
    const { target } = await p.call("sh/save", { target: full() });
    const j = await runAndWait(p, target.id);
    const rep = j.report;
    assert.ok(rep.score >= 0 && rep.score <= 74, "有严重问题时总分封顶：" + rep.score);
    assert.equal(rep.capped, true);
    assert.equal(rep.dims.length, 8);
    for (const d of rep.dims) assert.notEqual(d.score, null, d.key + " 应该有分数");
    for (const k of ["http", "sw", "nacos", "code"]) assert.equal(rep.sources[k].state, "ok", k + " " + rep.sources[k].note);
    for (const f of rep.findings) {
      assert.ok(f.title && f.why && f.steps.length, f.id + " 缺字段");
      assert.ok(f.benefit.summary && f.benefit.basis, f.id + " 缺收益");
      assert.ok(f.where.length, f.id + " 缺位置");
    }
    const ids = rep.findings.map(f => f.id);
    for (const want of ["avail-status", "avail-comp", "avail-unhealthy-instances", "err-sla", "err-endpoint", "perf-slow-endpoint", "perf-regress", "dep-slow-sql", "dep-n-plus-one", "dep-downstream-error", "res-heap", "res-gc", "res-hikari", "res-tomcat", "res-threads", "res-disk"]) assert.ok(ids.includes(want), "缺少 " + want + "；有 " + ids.join(","));
    // 来自代码和配置的
    for (const want of ["rule-empty-catch", "rule-n-plus-one", "rule-redis-keys", "rule-hardcoded-secret", "rule-job-loop-no-try", "rule-mybatis-dollar", "rule-cfg-ddl-auto", "rule-cfg-plain-password", "rule-throw-lose-cause", "rule-catch-throwable", "rule-catch-return-default", "rule-log-exception-tostring"]) assert.ok(ids.includes(want), "缺少 " + want);
    // 证据链：错误端点 → 控制器位置
    const ep = rep.findings.find(f => f.id === "err-endpoint");
    assert.ok(ep.where.some(w => w.type === "code" && /PromoteController\.java:\d+/.test(w.label)), JSON.stringify(ep.where));
    // 慢 SQL → Mapper XML 位置 + 索引建议
    const sql = rep.findings.find(f => f.id === "dep-slow-sql");
    assert.ok(sql.where.some(w => w.type === "code" && /StudentRecordMapper\.xml:\d+/.test(w.label)), JSON.stringify(sql.where));
    assert.match(sql.code.after, /CREATE INDEX idx_ca_student_record_student_id_lesson_date ON ca_student_record/);
    assert.match(sql.benefit.summary, /预计/);
    // N+1 带次数
    assert.match(rep.findings.find(f => f.id === "dep-n-plus-one").title, /12 次/);
    // 收益写明依据
    assert.match(rep.findings.find(f => f.id === "err-endpoint").benefit.basis, /\d+\/\d+/);
    // 趋势
    assert.equal(j.history.length, 1);
    const last = await p.call("sh/last", { id: target.id });
    assert.equal(last.report.score, rep.score);
    const md = await p.call("sh/markdown", { id: target.id });
    assert.match(md.text, /# 服务健康检查报告：ca-studio/);
    assert.match(md.text, /怎么改/);
    assert.match(md.text, /预期收益/);
  });

  it("报告里没有任何密码、令牌和代码里的密钥原文", async () => {
    const p = await start();
    const { target } = await p.call("sh/save", { target: full({ http: { url: act.base, user: "u", password: "http-secret-pw" } }) });
    const j = await runAndWait(p, target.id);
    const all = JSON.stringify(j) + (await p.call("sh/markdown", { id: target.id })).text;
    for (const s of ["http-secret-pw", PASS, "pk_live_9f8e7d6c5b4a", "demo-db-password-123", "should-not-show", "s3cret"]) assert.equal(all.includes(s), false, "泄露了 " + s);
    assert.match(all, /\*{6}/);
  });

  it("数据源失败不拖垮整个检查，并写明原因", async () => {
    const p = await start();
    const { target } = await p.call("sh/save", { target: full({ nacos: { url: nacos.base, user: USER, password: "wrong" }, sw: { url: "http://127.0.0.1:9" } }) });
    const j = await runAndWait(p, target.id);
    assert.equal(j.report.sources.nacos.state, "fail");
    assert.match(j.report.sources.nacos.note, /不对/);
    assert.equal(j.report.sources.sw.state, "fail");
    assert.equal(j.report.sources.http.state, "ok");
    const ids = j.report.findings.map(f => f.id);
    assert.ok(ids.includes("obs-source-failed"));
    assert.ok(ids.includes("res-heap"), "健康端点的指标仍然要分析");
    assert.equal(j.report.dims.find(d => d.key === "errors").score, null);
  });

  it("只接代码目录也能用；服务名在 SkyWalking 里找不到会提示相近的", async () => {
    const p = await start();
    const a = await p.call("sh/save", { target: { name: "only-code", code: { dir: SAMPLE } } });
    const r = (await runAndWait(p, a.target.id)).report;
    assert.equal(r.dims.find(d => d.key === "code").score != null, true);
    assert.equal(r.dims.find(d => d.key === "availability").score, null);
    // 只有静态扫描时要明说，不能让人以为是完整体检
    assert.equal(r.partial.staticOnly, true);
    assert.equal(r.partial.scored, 3);
    assert.match(r.partial.note, /只做了静态扫描.*不代表服务整体健康.*可用性/);
    assert.match(r.summary.verdict, /仅静态扫描/);
    assert.match((await p.call("sh/html", { id: a.target.id })).html, /本次只做了静态扫描/);
    const s2 = await startMockHealthSw({ noService: true });
    try {
      const b = await p.call("sh/save", { target: { name: "wrong-name", service: "other", sw: { url: s2.base, service: "ca-studio-x" } } });
      const rr = (await runAndWait(p, b.target.id)).report;
      assert.ok(rr.findings.some(f => f.id === "obs-sw-service-missing"));
    } finally {
      s2.close();
    }
  });

  it("服务挂了：健康端点 503、连不上都按严重处理", async () => {
    const p = await start();
    act.setMode("down");
    try {
      const { target } = await p.call("sh/save", { target: { name: "down", http: { url: act.base } } });
      const r = (await runAndWait(p, target.id)).report;
      assert.equal(r.facts.status, "DOWN");
      assert.ok(r.findings.some(f => f.id === "avail-status" && f.sev === "critical"));
    } finally {
      act.setMode("ok");
    }
    const { target: t2 } = await p.call("sh/save", { target: { name: "gone", http: { url: "http://127.0.0.1:9" } } });
    const r2 = (await runAndWait(p, t2.id)).report;
    assert.equal(r2.facts.status, "UNREACHABLE");
    const f = r2.findings.find(x => x.id === "avail-unreachable");
    assert.equal(f.sev, "critical");
    assert.ok(f.steps.length >= 4);
  });

  it("AI 工具：只读，列目标 / 体检 / 看上次", async () => {
    const p = await start();
    const tools = (await p.call("mcp/tools")).tools;
    assert.deepEqual(tools.map(t => t.name).sort(), ["service_health_last", "service_health_run", "service_health_services", "service_health_targets"]);
    assert.ok(tools.every(t => t.annotations.readOnlyHint));
    assert.match((await p.tool("service_health_targets", {})).text, /还没有配置/);
    await p.call("sh/save", { target: full() });
    assert.match((await p.tool("service_health_targets", {})).text, /ca-studio.*健康端点、SkyWalking、Nacos、代码目录.*还没检查过/);
    const r = await p.tool("service_health_run", { max_findings: 5 });
    assert.ok(!r.isError, r.text);
    assert.match(r.text, /综合评分/);
    assert.match(r.text, /怎么改/);
    assert.ok(!r.text.includes(PASS));
    const l = await p.tool("service_health_last", {});
    assert.match(l.text, /分数趋势/);
    assert.match((await p.tool("service_health_run", { target: "不存在" })).text, /没有叫/);
    assert.match(r.text, /完整报告文件.*\.html/);
  });

  // ───────── 代码仓库里的服务 + 公共数据源 + 检查报告 ─────────

  const MULTI = path.join(path.dirname(fileURLToPath(import.meta.url)), "fixtures", "health-multi");
  function startWithRepos() {
    const home = tmpdir("health-home");
    fs.writeFileSync(path.join(home, "harness.config.json"), JSON.stringify({ repos: { demo: { path: SAMPLE }, multi: { path: MULTI }, gone: { path: path.join(MULTI, "不存在") }, scripts: { path: SAMPLE, scriptRepo: true }, off: { path: SAMPLE, enabled: false } } }));
    const p = launch("service-health", { home });
    running.push(p);
    return p.init().then(() => p);
  }

  it("切换服务：从登记的代码仓库里按 spring.application.name 找服务，多模块有多个，停用 / 脚本仓 / 不存在的跳过", async () => {
    const p = await startWithRepos();
    const r = await p.call("sh/services");
    const by = Object.fromEntries(r.items.map(i => [i.service, i]));
    assert.deepEqual(Object.keys(by).sort(), ["ca-studio", "svc-a", "svc-b"]);
    assert.equal(by["ca-studio"].repo, "demo");
    assert.equal(by["ca-studio"].detected, true);
    assert.equal(by["svc-a"].dir, path.join(MULTI, "svc-a"));
    assert.equal(by["svc-b"].dir, path.join(MULTI, "svc-b"));
    assert.deepEqual(r.skipped.map(s => s.repo).sort(), ["gone", "off", "scripts"]);
    assert.ok(r.items.every(i => !i.targetId));
    // 选一个 = 自动建目标（代码目录是该服务所在模块）；重复选不会重复建
    const a = await p.call("sh/adopt", { key: by["svc-a"].key });
    assert.equal(a.created, true);
    assert.equal(a.target.service, "svc-a");
    assert.equal(a.target.code.dir, path.join(MULTI, "svc-a"));
    assert.equal(a.target.sources.code, true);
    assert.equal((await p.call("sh/adopt", { key: by["svc-a"].key })).created, false);
    assert.equal((await p.call("sh/targets")).targets.length, 1);
    assert.equal((await p.call("sh/services")).items.find(i => i.service === "svc-a").targetId, a.target.id);
    await assert.rejects(p.call("sh/adopt", { key: "x::不存在" }), /没有这个服务/);
    // AI 工具
    const l = await p.tool("service_health_services", { keyword: "svc" });
    assert.match(l.text, /svc-a.*仓库 multi/);
    assert.ok(!/ca-studio/.test(l.text));
  });

  it("公共数据源：服务自己没填就用公共的（密码不回传），检查后生成报告文件，能回看和导出", async () => {
    const p = await startWithRepos();
    const outDir = tmpdir("health-out");
    const d = await p.call("sh/saveDefaults", { sw: { url: sw.base }, nacos: { url: nacos.base, user: USER, password: PASS, dataIds: "app.yml" }, reportDir: outDir });
    assert.equal(d.nacos.hasPassword, true);
    assert.equal(d.nacos.password, undefined);
    assert.ok(!JSON.stringify(d).includes(PASS));
    // 不填密码再保存 = 保持
    await p.call("sh/saveDefaults", { sw: { url: sw.base }, nacos: { url: nacos.base, user: USER, dataIds: "app.yml" }, reportDir: outDir });
    assert.equal((await p.call("sh/defaults")).nacos.hasPassword, true);
    const items = (await p.call("sh/services")).items;
    const { target } = await p.call("sh/adopt", { key: items.find(i => i.service === "ca-studio").key });
    assert.deepEqual(target.inherits, { sw: true, nacos: true, log: false });
    assert.deepEqual(target.sources, { http: false, sw: true, nacos: true, code: true, log: false });
    const j = await runAndWait(p, target.id);
    for (const k of ["sw", "nacos", "code"]) assert.equal(j.report.sources[k].state, "ok", k + " " + j.report.sources[k].note);
    assert.equal(j.report.sources.http.state, "skip");
    assert.ok(j.report.findings.some(f => f.id === "dep-slow-sql"));
    assert.ok(j.report.summary.priorities.length >= 3);
    assert.match(j.report.summary.headline, /综合评分/);
    // 报告文件
    const f = j.report.files;
    assert.ok(f.html.startsWith(outDir), JSON.stringify(f));
    const html = fs.readFileSync(f.html, "utf8");
    assert.match(html, /<title>服务健康检查报告 · ca-studio/);
    assert.match(html, /1\. 结论/);
    assert.match(html, /怎么改（按顺序）/);
    assert.match(html, /CREATE INDEX idx_ca_student_record/);
    assert.match(fs.readFileSync(f.md, "utf8"), /^# 服务健康检查报告：ca-studio/);
    for (const s of [PASS, "pk_live_9f8e7d6c5b4a", "demo-db-password-123"]) assert.equal(html.includes(s), false, "HTML 报告泄露了 " + s);
    // 界面取报告 / 回看 / 导出
    const h = await p.call("sh/html", { id: target.id });
    assert.equal(h.html, html);
    assert.match(h.filename, /^ca-studio-\d{8}-\d{6}\.html$/);
    await runAndWait(p, target.id);
    const runs = (await p.call("sh/runs", { id: target.id })).runs;
    assert.equal(runs.length, 2);
    assert.ok(runs.every(r => r.viewable));
    const old = await p.call("sh/html", { id: target.id, at: runs[1].at, withReport: true });
    assert.equal(old.report.at, runs[1].at);
    assert.match((await p.call("sh/markdown", { id: target.id, at: runs[1].at })).text, /检查项明细/);
    await assert.rejects(p.call("sh/html", { id: target.id, at: "1" }), /编号不对/);
    // 报告目录写不进去：检查照常完成，只是提示
    await assert.rejects(p.call("sh/saveDefaults", { reportDir: path.parse(outDir).root }), /磁盘根目录/);
  });

  it("直接用已装的 SkyWalking / Nacos 插件里保存的连接，不用再填；可以关掉；密码不回传", async () => {
    const home = tmpdir("health-home2");
    for (const [id, s] of [["skywalking", { url: sw.base, user: "", password: "", token: "" }], ["nacos", { url: nacos.base, user: USER, password: PASS, namespace: "" }]]) {
      fs.mkdirSync(path.join(home, "plugin-data", id), { recursive: true });
      fs.writeFileSync(path.join(home, "plugin-data", id, "settings.json"), JSON.stringify(s));
    }
    const p = launch("service-health", { home });
    running.push(p);
    await p.init();
    const d = await p.call("sh/defaults");
    assert.equal(d.useInstalled, true);
    assert.equal(d.installed.sw.url, sw.base);
    assert.equal(d.installed.nacos.user, USER);
    assert.equal(d.installed.nacos.hasPassword, true);
    assert.ok(!JSON.stringify(d).includes(PASS));
    const { target } = await p.call("sh/save", { target: { name: "ca-studio", service: "ca-studio", code: { dir: SAMPLE } } });
    assert.deepEqual(target.connFrom, { sw: "plugin", nacos: "plugin", log: "" });
    assert.deepEqual(target.sources, { http: false, sw: true, nacos: true, code: true, log: false });
    const j = await runAndWait(p, target.id);
    for (const k of ["sw", "nacos", "code"]) assert.equal(j.report.sources[k].state, "ok", k + " " + j.report.sources[k].note);
    assert.ok(!(JSON.stringify(j) + (await p.call("sh/html", { id: target.id })).html).includes(PASS));
    // 公共设置里填了就优先用公共设置；关掉「使用已装插件」就不再用
    // 公共设置里只存了和已装插件相同的地址 / 账号（没有密码）：密码仍用已装插件里的，测试连接要能过；换个地址就不补
    const sd = await p.call("sh/saveDefaults", { nacos: { url: nacos.base, user: USER } });
    assert.equal(sd.nacos.hasPassword, true);
    assert.equal((await p.call("sh/test", { target: {}, which: "nacos", useDefaults: true })).ok, true);
    const other = await p.call("sh/test", { target: { nacos: { url: nacos.base.replace("127.0.0.1", "localhost"), user: USER } }, which: "nacos", useDefaults: true });
    assert.equal(other.ok, false);
    assert.match(other.message, /不对/);
    await p.call("sh/saveDefaults", { useInstalled: false });
    const t2 = (await p.call("sh/targets")).targets[0];
    assert.deepEqual(t2.sources, { http: false, sw: false, nacos: false, code: true, log: false });
    const w = await p.call("sh/test", { target: {}, which: "sw", useDefaults: true });
    assert.equal(w.ok, false);
  });

  it("工具里直接用服务名检查（自动建目标并生成报告）", async () => {
    const p = await startWithRepos();
    const r = await p.tool("service_health_run", { target: "svc-b", max_findings: 3 });
    assert.ok(!r.isError, r.text);
    assert.match(r.text, /综合评分/);
    assert.match(r.text, /完整报告文件/);
    assert.equal((await p.call("sh/targets")).targets.some(t => t.service === "svc-b" && t.auto), true);
  });

  // ───────── 异常堆栈：解析、日志（SLS）、链路、旧版 OAP 的 400 ─────────

  const requireCjs = createRequire(import.meta.url);
  const logCfg = (over = {}) => ({ endpoint: sls.endpoint, project: "ca-studio", logstore: "app-log", accessKeyId: AK, accessKeySecret: SK, query: "ERROR and service:{service}", ...over });

  it("堆栈解析：外层包装 + 根因、业务第一帧、字面 \\n、普通日志里提到 Exception 不算", () => {
    const { parseStacks, groupStacks } = requireCjs("../plugins/service-health/bin/stacks.cjs");
    const text = ["2026 ERROR x - failed", "java.lang.RuntimeException: wrap 12345", "\tat org.springframework.aop.Foo.bar(Foo.java:1)", "\tat com.demo.A.run(A.java:10)", "Caused by: java.lang.IllegalStateException: boom", "\tat java.util.Objects.check(Objects.java:5)", "\tat com.demo.B.go(B.java:20)", "\t... 5 more", "", "just a sentence mentioning java.lang.NullPointerException: not a stack"].join("\n");
    const r = parseStacks(text);
    assert.equal(r.length, 1);
    assert.equal(r[0].causes.length, 1);
    const g = groupStacks([{ text, time: 1000 }, { text: text.replace("12345", "99999"), time: 3000 }, { text: text.replace(/\n/g, "\\n").replace(/\t/g, "\\t"), time: 2000 }]);
    assert.equal(g.total, 3);
    assert.equal(g.kinds, 1, "同一根因 + 同一业务帧归成一类（消息里的数字不影响）");
    const x = g.groups[0];
    assert.equal(x.count, 3);
    assert.equal(x.shortType, "IllegalStateException");
    assert.equal(x.outer, "java.lang.RuntimeException");
    assert.deepEqual([x.frame.cls, x.frame.method, x.frame.line, x.frame.inApp], ["com.demo.B", "go", 20, true]);
    assert.equal(x.first, 1000);
    assert.equal(x.last, 3000);
  });

  it("SLS：签名正确、分页读取、结果里没有 AccessKey；认证失败 / Logstore 不存在 / 查询错误都说人话", async () => {
    const p = await start();
    const ok = await p.call("sh/test", { target: { name: "x", service: "ca-studio", log: logCfg() }, which: "log" });
    assert.equal(ok.ok, true, ok.message);
    assert.match(ok.message, /5 行/);
    const q = sls.requests.at(-1);
    assert.equal(q.query, "ERROR and service:ca-studio", "{service} 要换成服务名");
    assert.equal(q.line, "50");
    const bad = await p.call("sh/test", { target: { name: "x", service: "s", log: logCfg({ accessKeySecret: "wrong-secret-xyz" }) }, which: "log" });
    assert.equal(bad.ok, false);
    assert.match(bad.message, /AccessKey 不对/);
    assert.ok(!bad.message.includes("wrong-secret-xyz") && !bad.message.includes(SK));
    const miss = await p.call("sh/test", { target: { name: "x", service: "s", log: logCfg({ logstore: "missing" }) }, which: "log" });
    assert.match(miss.message, /没有这个 Logstore|账号下找不到叫「missing」的 Logstore/);
    const syn = await p.call("sh/test", { target: { name: "x", service: "s", log: logCfg({ query: "syntax-error" }) }, which: "log" });
    assert.match(syn.message, /查询语句有问题/);
    await assert.rejects(p.call("sh/save", { target: { name: "x", log: { endpoint: "http://example.com" } } }), /https/);
    await assert.rejects(p.call("sh/save", { target: { name: "x", service: "s", log: { endpoint: sls.endpoint, project: "p1" } } }), /要填全/);
  });

  it("日志里的异常堆栈：按根因聚合、定位到源码行、给出次数和修改步骤；AccessKey 不进报告", async () => {
    const p = await start();
    const saved = await p.call("sh/save", { target: full({ log: logCfg() }) });
    assert.equal(saved.target.log.hasAccessKeySecret, true);
    assert.equal(saved.target.log.accessKeySecret, undefined);
    assert.ok(!JSON.stringify(saved).includes(SK));
    const j = await runAndWait(p, saved.target.id);
    const rep = j.report;
    assert.equal(rep.sources.log.state, "ok", rep.sources.log.note);
    const ex = rep.findings.filter(f => f.id.startsWith("err-exception"));
    assert.ok(ex.length >= 2, "至少两类：超时（日志 3 次 + 链路）和 NPE；有 " + ex.map(f => f.title).join(" | "));
    const to = ex.find(f => /SocketTimeoutException/.test(f.title));
    assert.match(to.title, /外层 RuntimeException/);
    assert.match(to.title, /PromoteService\.promote/);
    assert.ok(to.where.some(w => w.type === "code" && /PromoteService\.java:22$/.test(w.label)), JSON.stringify(to.where));
    assert.ok(to.where[0].snippet.some(s => s.hit && /getForObject/.test(s.t)), "代码片段要命中抛出那一行");
    assert.match(to.evidence.join("\n"), /共 [3-9] 次/);
    assert.match(to.evidence.join("\n"), /首次出现/);
    assert.match(to.evidence.join("\n"), /示例链路：err-/);
    assert.match(to.stack, /Caused by: java\.net\.SocketTimeoutException/);
    assert.ok(to.steps.length >= 4 && to.benefit.basis);
    const npe = ex.find(f => /NullPointerException/.test(f.title));
    assert.ok(npe.where.some(w => /PromoteService\.java:35$/.test(w.label)), JSON.stringify(npe.where));
    assert.match(npe.why, /null/);
    // 没带堆栈的 ERROR 行不会被当成堆栈；维度里有检查项
    const errDim = rep.dims.find(d => d.key === "errors");
    assert.ok(errDim.checks.some(c => /异常堆栈/.test(c.name)));
    assert.ok(errDim.checks.some(c => /ERROR 日志/.test(c.name) && /5 行/.test(c.detail)));
    // 密钥
    const all = JSON.stringify(j) + (await p.call("sh/markdown", { id: saved.target.id })).text + (await p.call("sh/html", { id: saved.target.id })).html;
    assert.equal(all.includes(SK), false, "泄露了 AccessKey Secret");
    assert.match(all, /示例堆栈/);
  });

  it("只接日志（不接 SkyWalking）也能给出错误维度；公共设置里填 SLS，服务不用再填", async () => {
    const p = await start();
    const d = await p.call("sh/saveDefaults", { log: logCfg() });
    assert.equal(d.log.hasAccessKeySecret, true);
    assert.equal(d.log.accessKeySecret, undefined);
    const a = await p.call("sh/save", { target: { name: "only-log", service: "ca-studio", code: { dir: SAMPLE } } });
    assert.equal(a.target.inherits.log, true);
    assert.equal(a.target.sources.log, true);
    const rep = (await runAndWait(p, a.target.id)).report;
    assert.equal(rep.sources.log.state, "ok", rep.sources.log.note);
    const errDim = rep.dims.find(d2 => d2.key === "errors");
    assert.notEqual(errDim.score, null, "有日志就能判断错误维度");
    assert.ok(rep.findings.some(f => f.id.startsWith("err-exception") && f.where.some(w => w.type === "code")));
    assert.equal(rep.dims.find(d2 => d2.key === "performance").score, null);
  });

  it("SLS 全部可配置：Project / Logstore 可写 {service}、时间范围 / 行数 / 时限、服务自己的覆盖公共设置、列表下拉", async () => {
    const p = await start();
    await p.call("sh/saveDefaults", { log: logCfg({ project: "p-def", logstore: "{service}", windowMin: "20", maxLines: "30", budgetSec: "40" }) });
    // 服务没填任何日志字段：Logstore 用服务名，时间范围用公共设置
    const a = await p.call("sh/save", { target: { name: "svc-a", service: "ca-studio", code: { dir: SAMPLE } } });
    await runAndWait(p, a.target.id);
    let q = sls.requests.at(-1);
    assert.equal(q.path, "/logstores/ca-studio");
    assert.equal(Number(q.to) - Number(q.from), 20 * 60);
    // 服务自己填了 Logstore / 时间范围：只覆盖这几项，连接信息仍用公共设置
    const b = await p.call("sh/save", { target: { name: "svc-b", service: "wk-crm", code: { dir: SAMPLE }, log: { logstore: "own-store", windowMin: "90" } } });
    assert.equal(b.target.sources.log, true);
    await runAndWait(p, b.target.id);
    q = sls.requests.at(-1);
    assert.equal(q.path, "/logstores/own-store");
    assert.equal(Number(q.to) - Number(q.from), 90 * 60);
    // 数值不合法：保存时就拒绝
    await assert.rejects(p.call("sh/saveDefaults", { log: logCfg({ windowMin: "abc" }) }), /时间范围/);
    await assert.rejects(p.call("sh/saveDefaults", { log: logCfg({ maxLines: "99999" }) }), /最多读取行数/);
    // 服务名当不了 Project：测试连接时说清楚
    const bad = await p.call("sh/test", { target: { name: "x", service: "Bad_Name", log: logCfg({ project: "{service}" }) }, which: "log" });
    assert.equal(bad.ok, false);
    assert.match(bad.message, /Project 名不合法/);
    // 列表：给界面做 Project / Logstore 下拉；密钥错说人话、不泄露
    const l1 = await p.call("sh/logList", { target: { log: logCfg() } });
    assert.deepEqual(l1.projects.map(x => x.name), ["proj-a", "proj-b"]);
    const l2 = await p.call("sh/logList", { target: { log: logCfg() }, project: "proj-a" });
    assert.deepEqual(l2.logstores, ["moved-once", "svc-a", "svc-b"]);
    await assert.rejects(p.call("sh/logList", { target: { log: logCfg({ accessKeySecret: "wrong-secret-xyz" }) } }), e => /AccessKey 不对/.test(e.message) && !e.message.includes("wrong-secret-xyz") && !e.message.includes(SK));
    await assert.rejects(p.call("sh/logList", { target: { log: { endpoint: sls.endpoint } } }), /AccessKey ID/);
  });

  it("配置的命名空间里找不到服务：自动到别的命名空间找（比如填了 public，其实在 dev-ns）", async () => {
    const p = await start();
    nacos.state.services.set(["dev-ns", "DEFAULT_GROUP", "moved-svc"].join("\u0001"), { ns: "dev-ns", group: "DEFAULT_GROUP", name: "moved-svc", protectThreshold: 0, metadata: {}, selector: { type: "none" }, instances: [{ ip: "10.0.0.7", port: 80, weight: 1, healthy: true, enabled: true, ephemeral: true, clusterName: "DEFAULT", metadata: {} }] });
    const t = await p.call("sh/test", { target: { name: "x", nacos: { url: nacos.base, user: USER, password: PASS, namespace: "", service: "moved-svc" } }, which: "nacos" });
    assert.equal(t.ok, true, t.message);
    assert.match(t.message, /1 个实例/);
    const no = await p.call("sh/test", { target: { name: "x", nacos: { url: nacos.base, user: USER, password: PASS, namespace: "", service: "nobody-here" } }, which: "nacos" });
    assert.match(no.message, /0 个实例|没找到这个服务/);
  });

  it("Nacos 找不到服务：分组不同自动换分组；真没有时报告里写清查了什么、Nacos 怎么回、命名空间里有什么", async () => {
    const p = await start();
    nacos.state.services.set(["dev-ns", "OTHER_GROUP", "grp-svc"].join("\u0001"), { ns: "dev-ns", group: "OTHER_GROUP", name: "grp-svc", protectThreshold: 0, metadata: {}, selector: { type: "none" }, instances: [{ ip: "10.0.0.8", port: 80, weight: 1, healthy: true, enabled: true, ephemeral: true, clusterName: "DEFAULT", metadata: {} }] });
    const t = await p.call("sh/test", { target: { name: "x", nacos: { url: nacos.base, user: USER, password: PASS, namespace: "dev-ns", service: "grp-svc" } }, which: "nacos" });
    assert.match(t.message, /1 个实例/, t.message);
    const { target } = await p.call("sh/save", { target: { name: "nobody", service: "nobody-here", nacos: { url: nacos.base, user: USER, password: PASS, namespace: "dev-ns", service: "nobody-here" } } });
    const j = await runAndWait(p, target.id);
    const txt = JSON.stringify(j.report);
    assert.match(txt, /服务列表一共有/);
    assert.match(txt, /这个命名空间里注册的服务有：.*grp-svc/);
    assert.match(txt, /其它命名空间里也找了：public/);
    assert.match(txt, /不等于服务已注册|不代表服务注册了/);
    assert.ok(!txt.includes(PASS));
  });
  it("服务注册在 A 命名空间、配置在 B 命名空间：检查 B 时指出服务在 A（不再只说找不到）", async () => {
    const p = await start();
    // dev-ns 里有 ca-studio 的配置，但服务注册在 public（mock 里 public 有 ca-studio 的 2 个实例）
    nacos.state.configs.set(["dev-ns", "DEFAULT_GROUP", "ca-studio.properties"].join("\u0001"), { id: "9001", dataId: "ca-studio.properties", group: "DEFAULT_GROUP", tenant: "dev-ns", content: "a=1\n", md5: "x", type: "properties", desc: "", appName: "", createTime: 1, modifyTime: 1, createUser: "nacos", createIp: "1.1.1.1", configTags: "" });
    const { target } = await p.call("sh/save", { target: { name: "elsewhere", service: "ca-studio", nacos: { url: nacos.base, user: USER, password: PASS, namespace: "dev-ns", service: "ca-studio" } } });
    const j = await runAndWait(p, target.id);
    const txt = JSON.stringify(j.report);
    assert.match(txt, /同名服务在命名空间/, "要指出服务在别的命名空间 " + JSON.stringify(j.report.notes) + " " + JSON.stringify(j.report.findings.filter(x => x.source === "nacos").map(x => [x.id, x.sev, x.evidence])));
    assert.match(txt, /2 个实例/);
  });
  it("服务的 Logstore 不在配置的 Project 里：自动到账号下别的 Project 找同名 Logstore 再读", async () => {
    const p = await start();
    const r = await p.call("sh/test", { target: { name: "x", service: "moved-once", log: logCfg({ project: "proj-zzz", logstore: "{service}", query: "ERROR" }) }, which: "log" });
    assert.equal(r.ok, true, r.message);
    assert.match(r.message, /SLS proj-[ab]\/moved-once/, "改用了账号下有这个 Logstore 的 Project");
    const none = await p.call("sh/test", { target: { name: "x", service: "missing", log: logCfg({ project: "proj-zzz", logstore: "{service}" }) }, which: "log" });
    assert.equal(none.ok, false);
    assert.match(none.message, /账号下找不到叫「missing」的 Logstore/);
    assert.ok(!none.message.includes(SK));
  });

  it("按左上角的服务名自动找 Project；soft 模式出错当结果返回，不抛", async () => {
    const p = await start();
    const r = await p.call("sh/logFind", { target: { log: logCfg() }, names: ["svc-a", "SVC-B", "not-a-logstore"] });
    assert.equal(r.found.length, 2, "两个 Project 里都有这些 Logstore");
    assert.deepEqual(r.found[0].matched.sort(), ["svc-a", "svc-b"]);
    assert.equal(r.found[0].matchedCount, 2);
    assert.ok(r.scanned >= 2);
    const none = await p.call("sh/logFind", { target: { log: logCfg() }, names: ["nothing-here"] });
    assert.deepEqual(none.found, []);
    // soft：没有服务名 / 密钥错都只返回 error，不抛（界面自动联动时不弹红条）
    const e1 = await p.call("sh/logFind", { target: { log: logCfg() }, names: [], soft: true });
    assert.match(e1.error, /没有可对照的服务名/);
    const e2 = await p.call("sh/logList", { target: { log: logCfg({ accessKeySecret: "wrong-secret-xyz" }) }, soft: true });
    assert.match(e2.error, /AccessKey 不对/);
    assert.ok(!e2.error.includes("wrong-secret-xyz") && !e2.error.includes(SK));
    await assert.rejects(p.call("sh/logFind", { target: { log: logCfg() }, names: [] }), /没有可对照的服务名/);
  });

  it("SkyWalking 9.7 的告警查询：分页里带 needTotal 会被拒，去掉后重试，告警照样读到", async () => {
    const p = await start();
    const saved = await p.call("sh/save", { target: full() });
    const rep = (await runAndWait(p, saved.target.id)).report;
    assert.equal(rep.sources.sw.state, "ok", rep.sources.sw.note);
    assert.ok(rep.findings.some(f => f.id === "err-alarms"), "应该读到告警：" + rep.findings.map(f => f.id).join());
    assert.ok(sw.queries.some(x => /getAlarm/.test(x) && !/needTotal/.test(x)), "要有不带 needTotal 的重试");
    assert.ok(sw.queries.some(x => /getAlarm/.test(x) && !/needTotal/.test(x) && !/\)\s*\{\s*total\b/.test(x)), "重试的查询里也不能选 total 字段（9.7 的 Alarms 没有它）");
    assert.ok(sw.queries.some(x => /getAlarm/.test(x) && !/msgs\s*\{[^}]*\bname\b/.test(x)), "最后要用不选 name 的写法（9.7 的 AlarmMessage 没有 name）");
    assert.ok(!rep.notes.some(n => /告警/.test(n)), "告警读到了，不该再有「告警没取到」的提示：" + rep.notes.join("；"));
  });

  it("同步：SkyWalking 里的服务 + SLS 默认 Project 的 Logstore 列在服务下拉里，选一个自动建目标", async () => {
    const p = await start();
    // 什么都没配：不报错，说明没法同步
    const none = await p.call("sh/remote", {});
    assert.deepEqual(none.items, []);
    assert.deepEqual(none.sources, { sw: false, log: false });
    await p.call("sh/saveDefaults", { useInstalled: false, sw: { url: sw.base }, log: logCfg({ project: "p-def", logstore: "{service}" }) });
    const r = await p.call("sh/remote", { refresh: true });
    assert.deepEqual(r.sources, { sw: true, log: true });
    assert.deepEqual(r.items.map(i => i.service), ["ca-studio", "moved-once", "svc-a", "svc-b"]);
    assert.deepEqual(r.items[0].from, ["sw"]);
    assert.deepEqual(r.items[1].from, ["log"]);
    assert.equal(r.errors.length, 0);
    // 选一个：自动建目标，SkyWalking / 日志走公共设置；重复选不会重复建
    const a = await p.call("sh/adoptRemote", { service: "svc-a" });
    assert.equal(a.created, true);
    assert.equal(a.target.service, "svc-a");
    assert.equal(a.target.inherits.log, true);
    assert.equal(a.target.sources.log, true);
    assert.equal((await p.call("sh/adoptRemote", { service: "svc-a" })).created, false);
    assert.equal((await p.call("sh/remote", {})).items.find(i => i.service === "svc-a").targetId, a.target.id);
    await assert.rejects(p.call("sh/adoptRemote", { service: 'bad"name' }), /不合法/);
    // 建出来的目标能直接检查（只有日志 + SkyWalking 公共设置）
    const rep = (await runAndWait(p, a.target.id)).report;
    assert.equal(rep.sources.log.state, "ok", rep.sources.log.note);
    // 某一路失败只记在 errors 里，另一路照常；错误里没有密钥
    await p.call("sh/saveDefaults", { sw: { url: sw.base }, log: logCfg({ project: "p-def", logstore: "{service}", accessKeySecret: "wrong-secret-xyz" }) });
    const part = await p.call("sh/remote", { refresh: true });
    assert.ok(part.items.some(i => i.service === "ca-studio"));
    assert.equal(part.errors.length, 1);
    assert.equal(part.errors[0].src, "log");
    assert.ok(!JSON.stringify(part).includes("wrong-secret-xyz") && !JSON.stringify(part).includes(SK));
  });

  it("注册中心里没看到服务：配置中心里有它的配置时只算「待确认」，不标严重", async () => {
    const { analyze } = requireCjs("../plugins/service-health/bin/analyze.cjs");
    const src = { http: { state: "skip", note: "" }, sw: { state: "skip", note: "" }, nacos: { state: "ok", note: "" }, code: { state: "skip", note: "" }, log: { state: "skip", note: "" } };
    const nacos = n => ({ base: "x", version: "2", ns: "test", group: "DEFAULT_GROUP", service: "ca-studio", serviceFound: false, instances: [], nodes: [], configs: [], configHits: [], notes: [], probe: { status: 500, reason: "not found", total: 2, similar: [], names: ["a [G]", "b [G]"] }, scanned: [], ...n });
    const run = n => analyze({ target: { http: {}, sw: {}, nacos: {}, code: {}, log: {} }, http: null, sw: null, nacos: nacos(n), code: null, logs: null, src }).findings.find(x => x.id === "avail-not-registered");
    const a = run({ configCount: 2 });
    assert.equal(a.sev, "warn");
    assert.match(a.title, /待确认/);
    assert.match(a.evidence.join("\n"), /这个命名空间里注册的服务有：a \[G\]、b \[G\]/);
    const b = run({ configCount: 0 });
    assert.equal(b.sev, "critical");
    // 每条结论都带「把握程度」：没查到 → 推断；读到的 → 已核实；抽样链路 → 样本有限
    assert.equal(a.conf.level, "infer");
    assert.match(a.conf.label, /推断/);
  });

  it("数据源配了但没连上：报告写明「没连上、分数不完整、不能和之前比」；瞬间的连接重置会自动重试", async () => {
    const { analyze } = requireCjs("../plugins/service-health/bin/analyze.cjs");
    const { request } = requireCjs("../plugins/service-health/bin/sources.cjs");
    const src = { http: { state: "skip", note: "没有配置健康检查地址" }, sw: { state: "fail", note: "连不上 SkyWalking：连接被重置" }, nacos: { state: "fail", note: "连不上 Nacos：连接被重置" }, code: { state: "ok", note: "" }, log: { state: "skip", note: "没配" } };
    const r = analyze({ target: { http: {}, sw: {}, nacos: {}, code: {}, log: {} }, http: null, sw: null, nacos: null, code: { stats: { files: 1, lines: 1 }, byRule: {}, index: { controllers: [], sqls: [], entities: [], files: new Map(), registry: [] } }, logs: null, src });
    assert.deepEqual(r.partial.failed.map(f => f.label), ["SkyWalking", "Nacos"]);
    assert.match(r.partial.note, /已配置但这次没连上：SkyWalking（连接被重置）、Nacos（连接被重置）/);
    assert.match(r.partial.note, /不能和之前含运行数据的检查结果比/);
    assert.match(r.partial.note, /没配置：健康端点、日志（SLS）/);
    assert.match(r.summary.verdict, /数据源没连上，分数不完整/);
    // 没连上的数据源不算「补充接入」
    assert.ok(!r.partial.missing.includes("SkyWalking"));
    // 第一次连接被对端直接断开，第二次正常：request 自动重试后拿到结果
    const http = await import("node:http");
    let n = 0;
    const srv = http.createServer((req, res) => { res.end("ok"); });
    srv.on("connection", s => { if (++n === 1) s.destroy(); });
    await new Promise(ok => srv.listen(0, "127.0.0.1", ok));
    try {
      const got = await request("http://127.0.0.1:" + srv.address().port + "/x", { timeout: 3000 });
      assert.equal(got.status, 200, JSON.stringify(got));
      assert.ok(n >= 2);
    } finally { srv.close(); }
  });

  it("报告 HTML 自带锚点脚本：点「建议先处理」里的标题只滚动不导航（srcdoc 里不会变空白页）", async () => {
    const p = await start();
    const { target } = await p.call("sh/save", { target: full() });
    await runAndWait(p, target.id);
    const html = (await p.call("sh/html", { id: target.id })).html;
    const links = [...html.matchAll(/<a href="#(f\d+)">/g)].map(m => m[1]);
    assert.ok(links.length > 0, "结论里有跳转链接");
    for (const id of links) assert.ok(html.includes('id="' + id + '"'), "锚点目标存在：" + id);
    const js = /<script>([\s\S]*?)<\/script>/.exec(html);
    assert.ok(js, "报告里有锚点脚本");
    // 用假的 document 跑一遍：点击 #f0 链接时要 preventDefault，并滚到 f0
    let handler;
    const scrolled = [];
    const doc = { addEventListener: (t, fn) => { if (t === "click") handler = fn; }, getElementById: id => (id === links[0] ? { scrollIntoView: o => scrolled.push([id, o.block]) } : null) };
    new Function("document", js[1])(doc);
    let prevented = false;
    const a = { getAttribute: () => "#" + links[0] };
    handler({ target: { closest: sel => (/a\[href/.test(sel) ? a : null) }, preventDefault: () => { prevented = true; } });
    assert.equal(prevented, true);
    assert.deepEqual(scrolled, [[links[0], "start"]]);
  });

  it("代码里把 Nacos 注册关了（register-enabled: false）：服务列表里没有它是预期的，不报「找不到服务」", async () => {
    const { analyze } = requireCjs("../plugins/service-health/bin/analyze.cjs");
    const { scan } = requireCjs("../plugins/service-health/bin/code.cjs");
    const mk = files => {
      const dir = tmpdir();
      for (const [rel, text] of Object.entries(files)) {
        fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
        fs.writeFileSync(path.join(dir, rel), text);
      }
      return dir;
    };
    const src = { http: { state: "skip", note: "" }, sw: { state: "skip", note: "" }, nacos: { state: "ok", note: "" }, code: { state: "ok", note: "" }, log: { state: "skip", note: "" } };
    const nacos = { base: "x", version: "2", ns: "test", group: "DEFAULT_GROUP", service: "ca-studio", serviceFound: false, instances: [], nodes: [], configs: [{ dataId: "ca-studio-proxy.yml", group: "DEFAULT_GROUP" }, { dataId: "ca-studio.properties", group: "DEFAULT_GROUP" }], configHits: [], notes: [], configCount: 2, probe: { status: 500, total: 1, similar: [], names: ["a [G]"] }, scanned: [] };
    const run = async files => {
      const code = await scan(mk(files));
      const r = analyze({ target: { http: {}, sw: {}, nacos: {}, code: {}, log: {} }, http: null, sw: null, nacos, code, logs: null, src });
      return { r, code };
    };
    // yml：spring.cloud.nacos.discovery.register-enabled: false（和 ca-studio 的 bootstrap.yml 一样）；测试目录里写的不算
    const yml = "spring:\n  application:\n    name: ca-studio\n  cloud:\n    nacos:\n      config:\n        server-addr: x:8848\n      discovery:\n        server-addr: x:8848\n        register-enabled: false\n";
    const a = await run({ "src/main/resources/bootstrap.yml": yml, "src/test/resources/bootstrap.properties": "spring.cloud.nacos.discovery.register-enabled=true\n" });
    assert.equal(a.code.index.registry.length, 1);
    assert.equal(a.code.index.registry[0].file, "src/main/resources/bootstrap.yml");
    assert.ok(!a.r.findings.some(f => f.id.startsWith("avail-not-registered")), "不该再报没注册");
    const ck = a.r.dims.find(d => d.key === "availability").checks.find(c => c.name === "服务已在 Nacos 注册");
    assert.equal(ck.status, "ok");
    assert.match(ck.detail, /bootstrap\.yml:10.*register-enabled/);
    assert.match(ck.detail, /配置中心/);
    const cfgCk = a.r.dims.find(d => d.key === "config").checks.find(c => /Nacos 配置中心里的配置/.test(c.name));
    assert.ok(cfgCk && /ca-studio-proxy\.yml \[DEFAULT_GROUP\]、ca-studio\.properties \[DEFAULT_GROUP\]/.test(cfgCk.detail), "报告里要写出读到了哪些 Nacos 配置");
    // properties 写法
    const b = await run({ "src/main/resources/application.properties": "spring.application.name=ca-studio\nspring.cloud.nacos.discovery.register-enabled=false\n" });
    assert.ok(!b.r.findings.some(f => f.id.startsWith("avail-not-registered")));
    // 没关注册：照常报
    const c = await run({ "src/main/resources/bootstrap.yml": yml.replace("register-enabled: false", "namespace: test") });
    assert.ok(c.r.findings.some(f => f.id === "avail-not-registered"));
    // 某个环境又把注册打开了（profile 里 register-enabled: true）：不能当作「本来就不注册」
    const d = await run({ "src/main/resources/bootstrap.yml": yml, "src/main/resources/application-prod.yml": yml.replace("register-enabled: false", "register-enabled: true") });
    assert.ok(d.r.findings.some(f => f.id === "avail-not-registered"));
    // 没配代码目录：照常报
    const e = analyze({ target: { http: {}, sw: {}, nacos: {}, code: {}, log: {} }, http: null, sw: null, nacos, code: null, logs: null, src });
    assert.ok(e.findings.some(f => f.id === "avail-not-registered"));
  });

  it("每条结论都标了把握程度：规则命中是已核实、慢 SQL 是样本有限；报告里能看到", async () => {
    const p = await start();
    const { target } = await p.call("sh/save", { target: full() });
    const j = await runAndWait(p, target.id);
    const fs2 = j.report.findings;
    assert.ok(fs2.length > 0);
    for (const f of fs2) assert.ok(f.conf && f.conf.level && f.conf.label && f.conf.note, f.id);
    const rule = fs2.find(f => f.id.startsWith("rule-"));
    if (rule) assert.equal(rule.conf.level, "fact");
    const sql = fs2.find(f => f.id.startsWith("dep-slow-sql"));
    if (sql) assert.equal(sql.conf.level, "sample");
    const html = (await p.call("sh/html", { id: target.id })).html;
    assert.match(html, /把握：/);
    assert.match(String((j.steps.find(s => s.key === "code") || {}).info), /\d+ 个文件，\d+ 行/, "进度里写明扫了多少文件");
    assert.match(String((j.steps.find(s => s.key === "code") || {}).info), /\d+ 个文件，\d+ 行/, "进度里写明扫了多少文件");  });
  it("ERROR 日志都没带堆栈时，明确指出出了错没法定位", async () => {
    const { analyze } = requireCjs("../plugins/service-health/bin/analyze.cjs");
    const src = { http: { state: "skip", note: "" }, sw: { state: "skip", note: "" }, nacos: { state: "skip", note: "" }, code: { state: "skip", note: "" }, log: { state: "ok", note: "" } };
    const logs = { project: "ca-studio", logstore: "app-log", query: "ERROR", windowMin: 60, lines: 2, truncated: false, items: [{ time: 1, text: "ERROR 推送失败 studentId=1" }, { time: 2, text: "ERROR 推送失败 studentId=2" }], notes: [] };
    const r = analyze({ target: { http: {}, sw: {}, nacos: {}, code: {}, log: {} }, http: null, sw: null, nacos: null, code: null, logs, src });
    const f = r.findings.find(x => x.id === "err-log-no-stack");
    assert.ok(f, r.findings.map(x => x.id).join());
    assert.match(f.title, /没带异常堆栈/);
    assert.match(f.steps.join("\n"), /log\.error/);
  });

  it("SkyWalking 错误链路带上 span 里的异常堆栈（不接日志也行）", async () => {
    const p = await start();
    const { target } = await p.call("sh/save", { target: full() });
    const rep = (await runAndWait(p, target.id)).report;
    const ex = rep.findings.find(f => f.id.startsWith("err-exception"));
    assert.ok(ex, "链路里的堆栈要被分析：" + rep.findings.map(f => f.id).join());
    assert.equal(ex.source, "sw");
    assert.match(ex.evidence.join("\n"), /共 2 次.*链路/);
    assert.ok(ex.where.some(w => w.type === "code" && /PromoteService\.java:22$/.test(w.label)));
  });

  it("老版本 OAP 对链路查询回 400：换写法重试，不再整段失败", async () => {
    const legacy = await startMockHealthSw({ legacyTraces: true });
    try {
      const p = await start();
      const { target } = await p.call("sh/save", { target: full({ sw: { url: legacy.base } }) });
      const rep = (await runAndWait(p, target.id)).report;
      assert.equal(rep.sources.sw.state, "ok");
      assert.ok(!(rep.notes || []).some(n => /错误链路|慢链路/.test(n)), "不应该有链路取不到的提示：" + (rep.notes || []).join("；"));
      assert.ok(rep.findings.some(f => f.id === "err-endpoint"));
      assert.ok(legacy.queries.some(q => /queryBasicTraces/.test(q) && /step: SECOND/.test(q) && !/needTotal/.test(q)), "最后用了不带 needTotal 的 SECOND 写法");
    } finally {
      legacy.close();
    }
  });
});
