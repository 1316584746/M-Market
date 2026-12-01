import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { after, before, describe, it } from "node:test";
import { launch, tmpdir } from "./helpers.mjs";
import { startMockActuator, startMockHealthSw } from "./mock-health.mjs";
import { PASS, startMockNacos, USER } from "./mock-nacos.mjs";

const SAMPLE = path.join(path.dirname(fileURLToPath(import.meta.url)), "fixtures", "health-sample");

describe("service-health", { concurrency: 1 }, () => {
  let act, sw, nacos;
  const running = [];
  before(async () => {
    act = await startMockActuator();
    sw = await startMockHealthSw();
    nacos = await startMockNacos();
  });
  after(() => {
    running.forEach(p => p.stop());
    act?.close();
    sw?.close();
    nacos?.close();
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
    assert.deepEqual(r.target.sources, { http: true, sw: true, nacos: true, code: true });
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
    for (const want of ["rule-empty-catch", "rule-n-plus-one", "rule-redis-keys", "rule-hardcoded-secret", "rule-job-loop-no-try", "rule-mybatis-dollar", "rule-cfg-ddl-auto", "rule-cfg-plain-password"]) assert.ok(ids.includes(want), "缺少 " + want);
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
    assert.deepEqual(target.inherits, { sw: true, nacos: true });
    assert.deepEqual(target.sources, { http: false, sw: true, nacos: true, code: true });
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

  it("工具里直接用服务名检查（自动建目标并生成报告）", async () => {
    const p = await startWithRepos();
    const r = await p.tool("service_health_run", { target: "svc-b", max_findings: 3 });
    assert.ok(!r.isError, r.text);
    assert.match(r.text, /综合评分/);
    assert.match(r.text, /完整报告文件/);
    assert.equal((await p.call("sh/targets")).targets.some(t => t.service === "svc-b" && t.auto), true);
  });
});
