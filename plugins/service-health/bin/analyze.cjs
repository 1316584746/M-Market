"use strict";
/**
 * 把采集到的数据变成「检查项 + 问题清单 + 分数」。
 * 每个问题都带：位置（文件:行 / 端点 / 配置 / SQL）、证据、原因、修改步骤、代码对比、预期收益（和推算依据）。
 * 收益只用实测数据推算（并写明依据），推算不出来的就如实写「定性收益」，不编数字。
 */
const { RULES, RULE_BY_ID, locateEndpoint, locateSql, locateFrame, maskLine } = require("./code.cjs");
const { groupStacks, shortType } = require("./stacks.cjs");

const DIMS = [
  { key: "availability", label: "可用性", weight: 20, hint: "服务能不能访问、实例是否健康、依赖组件是否正常" },
  { key: "errors", label: "错误", weight: 15, hint: "成功率、错误链路、告警" },
  { key: "performance", label: "性能", weight: 15, hint: "响应时间、长尾、慢端点、较前一段的变化" },
  { key: "resources", label: "资源", weight: 15, hint: "堆内存、GC、线程、CPU、连接池、磁盘" },
  { key: "dependencies", label: "依赖", weight: 10, hint: "慢 SQL、N+1、下游调用的耗时和错误" },
  { key: "config", label: "配置", weight: 5, hint: "配置文件和 Nacos 配置里的风险项" },
  { key: "code", label: "代码", weight: 15, hint: "源码里的稳定性、性能、安全隐患" },
  { key: "observability", label: "可观测性", weight: 5, hint: "指标、健康详情、链路、数据源覆盖度" },
];
const SEV_ORDER = { critical: 0, warn: 1, info: 2 };
const PENALTY = { critical: 25, warn: 10, info: 3 };

const fmtMs = v => (v == null || !Number.isFinite(v) ? "—" : v >= 1000 ? (v / 1000).toFixed(v >= 10000 ? 0 : 1) + " 秒" : Math.round(v) + " ms");
const fmtPct = (v, d = 1) => (v == null || !Number.isFinite(v) ? "—" : v.toFixed(d) + "%");
const fmtBytes = b => (b >= 1073741824 ? (b / 1073741824).toFixed(1) + " GB" : b >= 1048576 ? Math.round(b / 1048576) + " MB" : Math.round(b / 1024) + " KB");
const r1 = v => Math.round(v * 10) / 10;
const median = a => {
  const v = a.filter(x => x != null).sort((x, y) => x - y);
  return v.length ? v[Math.floor((v.length - 1) / 2)] : null;
};
const short = (s, n = 140) => (String(s).length > n ? String(s).slice(0, n) + "…" : String(s));

/**
 * 每条结论的「把握程度」：让人一眼知道哪条是读到的事实，哪条是推断、哪条样本有限。
 *   fact   已核实：直接读到的内容（接口返回 / 日志 / 配置 / 代码），不是推测
 *   metric 指标判断：按指标和通用阈值判断，阈值是经验值
 *   sample 样本有限：只基于抽样的链路 / 日志行
 *   infer  推断：根据「没查到」下的结论，不能确定
 */
const CONF = {
  fact: { label: "已核实", note: "直接读到的内容（接口返回 / 日志 / 配置 / 代码），不是推测。" },
  metric: { label: "指标判断", note: "按指标和通用阈值判断，阈值是经验值，是否算问题请结合业务。" },
  sample: { label: "样本有限", note: "只基于抽样的链路 / 日志行；没发现或次数多少，都不代表全貌。" },
  infer: { label: "推断待确认", note: "根据「没查到」推断，不能确定；先按证据和步骤核实，再决定要不要处理。" },
};
function confOf(f) {
  const id = String(f.id || "");
  let level = "metric";
  if (/^rule-/.test(id) || /^(avail-(status|comp|unreachable|unhealthy-instances|disabled-instances|zero-weight|single-instance)|obs-(health-details|source-failed|coverage)|err-alarms)/.test(id)) level = "fact";
  else if (/^(avail-(not-registered|no-instance|instance-mismatch)|obs-(no-traces|no-metrics|sw-service-missing))/.test(id)) level = "infer";
  else if (/^(dep-|err-(exception|endpoint|log-no-stack))/.test(id)) level = "sample";
  return { level, ...CONF[level] };
}
/** 「Nacos 里找不到服务」的证据：查了什么、Nacos 怎么回的、命名空间里有什么，让人能自己对一遍 */
function nacosMissEvidence(n) {
  const p = n.probe || {};
  const out = ["查询：服务名 " + n.service + " / 命名空间 " + (n.ns || "public") + " / 分组 " + n.group + (p.status ? "；Nacos 回复 HTTP " + p.status + (p.reason ? "（" + p.reason + "）" : "") : "")];
  if (p.total != null) out.push("这个命名空间的服务列表一共有 " + p.total + " 个服务" + (p.similar && p.similar.length ? "，名字里含「" + n.service + "」的有：" + p.similar.slice(0, 8).map(x => x.name + " [" + x.group + "] " + x.ips + " 个实例").join("、") : "，没有名字里含「" + n.service + "」的"));
  if (p.names && p.names.length) out.push("这个命名空间里注册的服务有：" + p.names.join("、"));
  if (n.scanned && n.scanned.length) out.push("其它命名空间里也找了：" + n.scanned.map(x => x.name + "（" + (x.total != null ? "共 " + x.total + " 个服务" : "服务列表没读到") + (x.similar.length ? "，含「" + n.service + "」的：" + x.similar.join("、") : "，没有含「" + n.service + "」的") + "）").join("；"));
  if (n.elsewhere) out.push("同名服务在命名空间「" + n.elsewhere.name + "」里有 " + n.elsewhere.count + " 个实例：命名空间可能填错了");
  if (n.configCount) out.push("该命名空间里有 " + n.configCount + " 个 " + n.service + " 的配置（配置存在，不等于服务已注册）");
  return out;
}
/**
 * 代码 / 配置里是否把「注册到 Nacos」关掉了（只扫主代码，不含测试）。
 * 只要有任何一个文件明确写了 register-enabled: true（比如某个环境的 profile 又打开了），就不当作「本来就不注册」。
 * 返回第一条 false 的命中 { file, line, key }；没有返回 null。
 */
function registryDisabled(code) {
  const list = (code && code.index && code.index.registry) || [];
  if (list.some(x => x.reg && x.value === "true")) return null;
  return list.find(x => x.value === "false") || null;
}
function analyze({ target, http, sw, nacos, code, logs, src }) {
  const findings = [];
  const checks = Object.fromEntries(DIMS.map(d => [d.key, []]));
  const seen = new Map();
  const check = (dim, name, status, detail) => checks[dim].push({ name, status, detail: detail || "" });
  const add = f => {
    const n = (seen.get(f.id) || 0) + 1;
    seen.set(f.id, n);
    findings.push({ kind: "issue", where: [], evidence: [], steps: [], code: null, benefit: { summary: "", basis: "" }, ...f, conf: f.conf || confOf(f), id: n > 1 ? f.id + "-" + n : f.id });
  };
  const idx = code && code.index;
  const epWhere = name => {
    const out = [{ type: "endpoint", label: name }];
    const loc = idx && locateEndpoint(idx, name);
    if (loc) out.push({ type: "code", label: loc.file + ":" + loc.line, file: loc.file, line: loc.line, note: "控制器方法 " + (loc.name || "") + "()" });
    return out;
  };
  const skipAll = (dim, why) => check(dim, "数据来源", "skip", why);

  // ═════════ 可用性 ═════════
  if (!http) skipAll("availability", src.http.note || "没有配置健康检查地址");
  else {
    const h = http.health;
    if (!h.reachable) {
      check("availability", "健康端点可访问", "bad", h.error || "没有响应");
      add({
        id: "avail-unreachable", dim: "availability", sev: "critical", source: "http", title: "健康检查端点连不上，服务可能已经不可用",
        where: [{ type: "endpoint", label: http.base + (target.http.healthPath || "/actuator/health") }],
        evidence: ["连续 3 次请求都失败：" + (h.error || "没有响应")],
        why: "健康端点连续无响应，说明进程没起来、端口没监听、被防火墙拦住，或者线程已经被占满无法处理请求。此时用户请求大概率也在失败。",
        steps: [
          "先确认进程还在：登录机器 `ps -ef | grep java` 或看容器/Pod 状态（`kubectl get pod`、`docker ps`）。",
          "确认端口在监听：`netstat -lntp | grep <端口>`；从你的电脑 `telnet <主机> <端口>` 测试网络是否通（安全组/防火墙/VPN）。",
          "进程在但不响应：用 `jstack <pid> > t1.txt` 抓线程栈，看请求线程是不是都卡在同一个地方（数据库、下游 HTTP、锁）。",
          "进程不在：查看最近日志和 `dmesg | grep -i kill`（是否被 OOM Killer 杀掉）、`GC 日志`（是否 OOM）。",
          "恢复后复盘：根因记录下来，并给健康检查加上告警，避免下次靠用户反馈才发现。",
        ],
        benefit: { summary: "尽早发现不可用并定位到「进程 / 网络 / 线程耗尽」中的哪一类，恢复时间从「等用户反馈」缩短到分钟级。", basis: "定性收益。" },
      });
    } else {
      const up = h.status === "UP";
      check("availability", "健康端点可访问", "ok", "HTTP " + h.httpStatus + "，耗时 " + h.samples.filter(x => x != null).map(x => x + "ms").join(" / "));
      check("availability", "整体健康状态", up ? "ok" : "bad", h.status || "未知");
      if (!up) {
        add({
          id: "avail-status", dim: "availability", sev: "critical", source: "http", title: "健康状态是 " + (h.status || "未知") + "（不是 UP）",
          where: [{ type: "endpoint", label: http.base + (target.http.healthPath || "/actuator/health") }],
          evidence: ["整体状态 " + (h.status || "未知") + "，HTTP " + h.httpStatus, h.components.filter(c => c.status !== "UP").map(c => c.name + "=" + c.status).join("，") || "没有返回组件明细（看下面「可观测性」的建议）"],
          why: "整体状态由所有依赖组件汇总而来，任何一个关键组件 DOWN，整体就是 DOWN，负载均衡 / 注册中心通常会据此把这个实例摘掉。",
          steps: ["看下面标出的具体 DOWN 组件，按它的处理步骤逐个排查。", "没有返回组件明细时：临时把 management.endpoint.health.show-details 设为 always（仅内网），重新检查。"],
          benefit: { summary: "组件恢复后实例重新被判定为健康，流量恢复。", basis: "定性收益。" },
        });
      }
      const med = median(h.samples);
      if (med != null) {
        const st = med > 2000 ? "bad" : med > 500 ? "warn" : "ok";
        check("availability", "健康端点响应速度", st, "中位数 " + med + " ms（3 次：" + h.samples.map(x => (x == null ? "失败" : x + "ms")).join(" / ") + "）");
        if (st !== "ok") {
          add({
            id: "avail-health-slow", dim: "availability", sev: st === "bad" ? "warn" : "info", source: "http", title: "健康检查本身很慢（" + med + " ms）",
            where: [{ type: "endpoint", label: http.base + (target.http.healthPath || "/actuator/health") }],
            evidence: ["3 次耗时：" + h.samples.map(x => (x == null ? "失败" : x + "ms")).join(" / ")],
            why: "健康检查只做轻量探测，正常应该几十毫秒。它变慢通常说明某个依赖组件（数据库、Redis、磁盘）响应慢，或者请求线程已经紧张。",
            steps: ["打开 /actuator/health 的组件明细，看哪个组件探测最慢（db、redis 最常见）。", "同时看「资源」维度里连接池、线程、GC 是否有告警。", "健康探针的超时 / 重试阈值要比正常耗时大几倍，避免因抖动被误摘除。"],
            benefit: { summary: "找到拖慢探测的组件并修复后，健康检查耗时恢复到毫秒级，减少被负载均衡误摘除的概率。", basis: "定性收益。" },
          });
        }
      }
      // 组件
      const bad = h.components.filter(c => !["UP", "UNKNOWN"].includes(c.status));
      if (h.components.length) check("availability", "依赖组件（" + h.components.length + " 个）", bad.length ? "bad" : "ok", bad.length ? "异常：" + bad.map(c => c.name + "=" + c.status).join("，") : h.components.map(c => c.name).join("、") + " 都是 UP");
      for (const c of bad) add(componentFinding(c, http));
    }
  }
  if (!nacos) {
    check("availability", "注册中心里的实例", "skip", src.nacos.note || "没有配置 Nacos");
  } else if (!nacos.serviceFound && registryDisabled(code)) {
    // 代码配置里就把注册关了（register-enabled: false）：只把 Nacos 当配置中心用，服务列表里没有它是预期的，不算问题
    const r = registryDisabled(code);
    check("availability", "服务已在 Nacos 注册", "ok", "不适用：代码里关了注册（" + r.file + ":" + r.line + " " + r.key + "=false），这个服务只把 Nacos 当配置中心，服务列表里没有它是预期的" + (nacos.configCount ? "；配置中心里读到了 " + nacos.configCount + " 个它的配置" : ""));
  } else if (!nacos.serviceFound) {
    check("availability", "服务已在 Nacos 注册", "bad", "没有找到服务 " + nacos.service + "（分组 " + nacos.group + "）");
    add({
      id: "avail-not-registered", dim: "availability", sev: nacos.configCount ? "warn" : "critical", source: "nacos", title: nacos.configCount ? "Nacos 注册中心里没看到这个服务（" + nacos.service + "），但配置中心里有它的配置，待确认" : "Nacos 里找不到这个服务（" + nacos.service + "）",
      where: [{ type: "metric", label: "Nacos 命名空间 " + (nacos.ns || "public") + " / 分组 " + nacos.group }],
      evidence: nacosMissEvidence(nacos),
      why: "注册中心（服务管理 → 服务列表）里没有这个服务的实例。注意：配置管理里有 " + nacos.service + " 的配置，不代表服务注册了——两边是分开的。可能是没启动、注册失败、命名空间 / 分组填错，或注册的服务名和这里填的不一致。",
      steps: ["先在 Nacos 控制台打开「服务管理 → 服务列表」，选命名空间 " + (nacos.ns || "public") + "，搜 " + nacos.service + "：如果能搜到，看它的服务名和分组，改到目标设置里；搜不到才是真没注册。", "在目标设置里核对 Nacos 的「服务名 / 命名空间 / 分组」是否和服务的 spring.application.name、spring.cloud.nacos.discovery.namespace/group 一致。", "去服务机器看启动日志里有没有 `nacos registry, ... register finished` 或注册失败的报错。", "检查服务能否访问 Nacos（网络、账号权限）。"],
      benefit: { summary: "注册正常后，其他服务才能发现并调用它。", basis: "定性收益。" },
    });
  } else {
    const ins = nacos.instances;
    const healthy = ins.filter(i => i.healthy && i.enabled);
    check("availability", "注册的实例数", ins.length === 0 ? "bad" : ins.length === 1 ? "warn" : "ok", ins.length + " 个实例，" + healthy.length + " 个可用");
    if (ins.length === 0) {
      add({ id: "avail-no-instance", dim: "availability", sev: "critical", source: "nacos", title: "服务在 Nacos 里没有任何实例", where: [{ type: "metric", label: nacos.service + " [" + nacos.group + "]" }], evidence: nacosMissEvidence(nacos), why: "注册中心里没有这个服务的实例，调用方拿不到地址，请求会直接失败。注意：配置管理里有这个服务的配置，不代表服务注册了——两边是分开的。", steps: ["确认服务进程是否在运行，启动日志里是否注册成功。", "临时实例（ephemeral）靠心跳续约，网络抖动或进程 Full GC 过长会被摘除，检查心跳是否正常。"], benefit: { summary: "实例恢复注册后，调用方可以重新路由。", basis: "定性收益。" } });
    } else {
      const unhealthy = ins.filter(i => !i.healthy);
      const disabled = ins.filter(i => !i.enabled);
      const zero = ins.filter(i => i.weight === 0);
      if (unhealthy.length) {
        add({
          id: "avail-unhealthy-instances", dim: "availability", sev: unhealthy.length === ins.length ? "critical" : "warn", source: "nacos", title: unhealthy.length + " / " + ins.length + " 个实例被 Nacos 判定为不健康",
          where: unhealthy.map(i => ({ type: "instance", label: i.ip + ":" + i.port + "（" + i.cluster + "）" })),
          evidence: unhealthy.map(i => i.ip + ":" + i.port + " healthy=false"),
          why: "不健康的实例不会收到流量：剩下的实例要承担全部请求，负载上升；全部不健康时服务整体不可用。临时实例不健康通常是心跳超时，持久实例是健康检查（TCP/HTTP）失败。",
          steps: ["登录这些实例所在机器，确认进程和端口是否正常（`curl localhost:<端口>/actuator/health`）。", "查看该实例日志里最近有没有长时间 Full GC、线程卡死或网络问题（心跳线程被阻塞）。", "持久实例检查 Nacos 里配置的健康检查方式与端口是否匹配。", "恢复后在 Nacos「服务详情」里确认状态变为健康。"],
          benefit: { summary: "恢复后可用实例从 " + healthy.length + " 个回到 " + ins.length + " 个，单实例承担的请求量约降到当前的 " + Math.round((healthy.length / ins.length) * 100) + "%。", basis: "按实例数等比推算（假设流量均匀分配）。" },
        });
      }
      if (disabled.length) add({ id: "avail-disabled-instances", dim: "availability", sev: "info", source: "nacos", title: disabled.length + " 个实例处于「下线」状态", where: disabled.map(i => ({ type: "instance", label: i.ip + ":" + i.port })), evidence: disabled.map(i => i.ip + ":" + i.port + " enabled=false"), why: "下线的实例不接收流量。如果是发布过程中临时下线，忘了上线就会一直少一个实例，剩余实例压力变大。", steps: ["确认是不是有意下线（发布 / 灰度 / 排障）。", "不再需要的实例直接停掉进程，让它从注册中心自然消失；需要恢复的，在 Nacos 里把它上线。"], benefit: { summary: "避免忘记上线造成的容量缩水。", basis: "定性收益。" } });
      if (zero.length) add({ id: "avail-zero-weight", dim: "availability", sev: "info", source: "nacos", title: zero.length + " 个实例权重是 0（不会收到流量）", where: zero.map(i => ({ type: "instance", label: i.ip + ":" + i.port })), evidence: zero.map(i => i.ip + ":" + i.port + " weight=0"), why: "权重 0 等同于摘流，常见于灰度或预热后忘记调回。", steps: ["确认是不是有意摘流；是预热的话，验证完成后把权重调回正常值（比如 1）。"], benefit: { summary: "避免容量被悄悄吃掉。", basis: "定性收益。" } });
      if (ins.length === 1) {
        add({
          id: "avail-single-instance", dim: "availability", sev: "warn", source: "nacos", title: "只有 1 个实例（单点）",
          where: [{ type: "instance", label: ins[0].ip + ":" + ins[0].port }],
          evidence: ["注册的实例数是 1"],
          why: "单实例没有冗余：发布重启、机器故障、Full GC、OOM 任何一个都会造成服务完全中断。",
          steps: ["至少部署 2 个实例，分散在不同机器 / 可用区。", "确认服务是无状态的：会话放 Redis，定时任务用分布式锁或 XXL-Job 单点调度，避免多实例重复执行。", "滚动发布：先起新实例并健康后再下旧实例，配合 preStop / 优雅停机（server.shutdown=graceful）。"],
          benefit: { summary: "可用性从「单点故障即中断」变为「允许挂掉 1 个实例」；发布期间不再中断。", basis: "定性收益。" },
        });
      }
      if (sw && sw.instanceCount && sw.instanceCount !== ins.length) add({ id: "avail-instance-mismatch", dim: "availability", sev: "info", source: "nacos", title: "Nacos 里有 " + ins.length + " 个实例，SkyWalking 只看到 " + sw.instanceCount + " 个", where: [{ type: "metric", label: "Nacos " + ins.length + " vs SkyWalking " + sw.instanceCount }], evidence: ["两边实例数不一致"], why: "有实例没有接入 SkyWalking Agent（或最近没有流量），这些实例出了问题在链路里看不到。", steps: ["核对每个实例的启动参数是否都带了 -javaagent:skywalking-agent.jar 且服务名一致。", "确认没有已经下线但还残留在 Nacos 里的僵尸实例。"], benefit: { summary: "所有实例都可观测，问题实例不会漏在监控之外。", basis: "定性收益。" } });
    }
    if (nacos.nodes.length) {
      const down = nacos.nodes.filter(n => n.state !== "UP");
      check("availability", "Nacos 集群节点", down.length ? "warn" : "ok", nacos.nodes.length + " 个节点" + (down.length ? "，异常：" + down.map(n => n.address + "=" + n.state).join("，") : "，都正常"));
    }
  }

  // ═════════ 错误 ═════════
  if (!sw || sw.serviceFound === false) {
    if (!logs) skipAll("errors", sw && sw.serviceFound === false ? "SkyWalking 里没有叫 " + sw.service + " 的服务" + (sw.similar && sw.similar.length ? "，相近的有：" + sw.similar.join("、") : "") : src.sw.note || "没有配置 SkyWalking");
  } else {
    const c = sw.cur;
    const slaNow = c.sla;
    const totalErrTr = sw.errTraces.length;
    const byEp = new Map();
    for (const t of sw.errTraces) byEp.set(t.endpoint, (byEp.get(t.endpoint) || 0) + 1);
    const epRank = [...byEp.entries()].sort((a, b) => b[1] - a[1]);
    if (slaNow == null) check("errors", "接口成功率", "skip", "最近 30 分钟没有流量数据");
    else {
      const st = slaNow < 95 ? "bad" : slaNow < 99 ? "warn" : "ok";
      check("errors", "接口成功率", st, fmtPct(slaNow, 2) + "（前一段 " + fmtPct(sw.prev.sla, 2) + "），吞吐 " + r1(c.cpm || 0) + " 次/分");
      if (st !== "ok") {
        const errPerMin = (c.cpm || 0) * (1 - slaNow / 100);
        add({
          id: "err-sla", dim: "errors", sev: st === "bad" ? "critical" : "warn", source: "sw", title: "成功率偏低：" + fmtPct(slaNow, 2),
          where: [{ type: "metric", label: "SkyWalking · " + sw.service + " · service_sla（最近 30 分钟）" }],
          evidence: ["最近 30 分钟成功率 " + fmtPct(slaNow, 2) + "，前 30 分钟 " + fmtPct(sw.prev.sla, 2), "吞吐约 " + r1(c.cpm || 0) + " 次/分，估计每分钟约 " + r1(errPerMin) + " 次失败", epRank.length ? "错误链路主要集中在：" + epRank.slice(0, 3).map(([e, n]) => e + "（" + n + "）").join("；") : "抽样没有取到错误链路"],
          why: "成功率直接对应用户感受到的失败比例。低于 99% 就值得处理，低于 95% 通常意味着有一类请求几乎必然失败。",
          steps: ["先看下面逐个端点的错误分析（按错误数排序），从最多的那个开始。", "到 SkyWalking 的「链路」里筛选「出错」，点开链路看第一个标红的 span：是代码异常、数据库错误、还是下游超时。", "用 traceId 去日志平台（ELK / SLS）搜同一条请求的完整日志。", "和前一段对比：如果是突然下降，查最近一次发布、Nacos 配置变更（Nacos 的「历史版本」）和下游服务状态。"],
          benefit: { summary: "每分钟约 " + r1(errPerMin) + " 次失败请求是可以被消除的；修复主要来源后成功率可回到 99% 以上。", basis: "按 吞吐 × (1 − 成功率) 推算；实际取决于错误是否可修复。" },
        });
      }
    }
    epRank.slice(0, 3).forEach(([ep, n]) => {
      const td = sw.traces.find(t => t.kind === "error" && t.endpoint === ep) || sw.traces.find(t => t.errors.length && t.endpoint === ep);
      const e0 = td && td.errors[0];
      const share = totalErrTr ? n / totalErrTr : 0;
      const peerErr = td && td.downstream.find(d => d.errors > 0);
      const ev = ["最近 1 小时抽样的 " + totalErrTr + " 条错误链路里，有 " + n + " 条（" + Math.round(share * 100) + "%）出在这个端点"];
      if (td) ev.push("示例链路 " + td.traceId + "：耗时 " + fmtMs(td.durationMs) + "，" + td.spans + " 个 span");
      if (e0) ev.push("出错位置：服务 " + e0.service + " · " + e0.endpoint + (e0.peer ? " → " + e0.peer : "") + (e0.message ? "；信息：" + short(e0.message, 160) : ""));
      const where = epWhere(ep);
      if (td) where.push({ type: "trace", label: td.traceId });
      const newSla = slaNow != null ? Math.min(100, slaNow + (100 - slaNow) * share) : null;
      add({
        id: "err-endpoint", dim: "errors", kind: slaNow != null && slaNow >= 99 ? "optimize" : "issue", sev: slaNow != null && slaNow < 95 ? "critical" : slaNow != null && slaNow >= 99 ? "info" : "warn", source: "sw", title: "端点 " + ep + " 出错最多" + (slaNow != null && slaNow >= 99 ? "（整体成功率 " + fmtPct(slaNow, 2) + "，属于可优化项，不算故障）" : ""),
        where, evidence: ev,
        why: peerErr ? "这个端点的错误来自下游调用 " + peerErr.peer + "（" + peerErr.errors + " 次失败）。下游失败没有被兜住，直接变成了本接口的失败。" : "这个端点占了抽样错误里的大头，修好它对整体成功率改善最明显。",
        steps: [
          "在 SkyWalking 里打开链路 " + (td ? td.traceId : "（错误链路列表里的任意一条）") + "，找到标红的 span，确认是哪一层出错。",
          where.find(w => w.type === "code") ? "打开 " + where.find(w => w.type === "code").label + " 的 " + (where.find(w => w.type === "code").note || "控制器方法") + "，顺着调用往下看出错那一步的代码。" : "在代码里按路径搜索该接口的 Controller 方法（配置了「代码目录」后这里会直接给出文件和行号）。",
          peerErr ? "下游 " + peerErr.peer + " 失败：先确认它自己是否健康；调用处加超时、有限次重试和降级（返回缓存 / 默认值 / 友好提示），不要让异常直接冒到用户。" : "异常如果是预期内的（参数不合法、数据不存在），应返回明确的业务错误码而不是 500；如果是 bug，写一个能复现的用例再修。",
          "用 traceId 去日志平台搜完整日志，确认异常堆栈的具体行号。",
          "修复后给这个端点单独加成功率告警，下次出现立刻知道。",
        ],
        benefit: { summary: newSla != null ? "修复后整体成功率预计从 " + fmtPct(slaNow, 2) + " 提升到约 " + fmtPct(newSla, 2) + "。" : "修复后这一类失败请求会消失。", basis: "按该端点占抽样错误链路的 " + n + "/" + totalErrTr + " 推算，假设错误全部可修复。" },
      });
    });
    const lowEp = sw.lowSla.filter(x => x.value < 99 && (x.cpm == null || x.cpm >= 1));
    if (lowEp.length && !epRank.length) {
      add({ id: "err-low-sla-endpoints", dim: "errors", sev: "warn", source: "sw", title: lowEp.length + " 个端点成功率低于 99%", where: lowEp.map(x => ({ type: "endpoint", label: x.name })), evidence: lowEp.map(x => x.name + "：" + fmtPct(x.value, 2)), why: "这些端点的失败比例明显高于整体。", steps: ["在 SkyWalking 里按端点筛选错误链路，逐个看出错位置。"], benefit: { summary: "修复后整体成功率上升。", basis: "定性收益。" } });
    }
    const al = sw.alarms;
    check("errors", "最近 24 小时告警", al.total > 0 ? "warn" : "ok", al.total > 0 ? al.total + " 条：" + al.items.slice(0, 2).map(a => short(a.name || a.message, 40)).join("；") : "没有告警");
    if (al.total > 0) {
      add({
        id: "err-alarms", dim: "errors", sev: "warn", source: "sw", title: "最近 24 小时触发了 " + al.total + " 条告警",
        where: [{ type: "metric", label: "SkyWalking 告警（关键词 " + sw.service + "）" }],
        evidence: al.items.slice(0, 5).map(a => new Date(a.time).toISOString().slice(0, 16).replace("T", " ") + "  " + (a.name ? a.name + "：" : "") + short(a.message, 120)),
        why: "告警是系统自己判断「不正常」的记录，需要有人确认是真实问题还是阈值不合理。",
        steps: ["逐条看告警内容，对应到上面「性能 / 错误 / 资源」里的具体问题处理。", "误报的调整告警规则阈值（config/alarm-settings.yml），避免告警疲劳；真实问题处理后在记录里写清根因。"],
        benefit: { summary: "告警被消化后，告警数量下降，真正的异常不会被淹没。", basis: "定性收益。" },
      });
    }
  }

  // ═════════ 异常堆栈（日志 + 链路）═════════
  exceptionSection({ logs, sw, idx, add, check });

  // ═════════ 性能 ═════════
  if (!sw || sw.serviceFound === false) skipAll("performance", "需要 SkyWalking 数据");
  else {
    const c = sw.cur;
    const p = c.pct || {};
    if (c.resp == null) check("performance", "平均响应时间", "skip", "最近 30 分钟没有流量");
    else {
      const st = c.resp > 1000 ? "bad" : c.resp > 500 ? "warn" : "ok";
      check("performance", "平均响应时间", st, fmtMs(c.resp) + "（前一段 " + fmtMs(sw.prev.resp) + "）");
      if (st !== "ok") add({ id: "perf-slow-avg", dim: "performance", sev: st === "bad" ? "critical" : "warn", source: "sw", title: "平均响应时间偏高：" + fmtMs(c.resp), where: [{ type: "metric", label: "SkyWalking · service_resp_time" }], evidence: ["最近 30 分钟加权平均 " + fmtMs(c.resp) + "，最大 " + fmtMs(c.respMax)], why: "平均响应超过 500ms 用户就有明显感知；超过 1 秒通常已经在排队。", steps: ["看下面「最慢端点」逐个分析，通常 1~2 个端点贡献了大部分耗时。", "再看「依赖」里的慢 SQL / 下游慢调用，那里是最常见的瓶颈。"], benefit: { summary: "平均响应时间降到 500ms 内，用户感知明显改善。", basis: "定性收益。" } });
    }
    if (p.P99 != null) {
      const st = p.P99 > 8000 ? "bad" : p.P99 > 3000 ? "warn" : "ok";
      check("performance", "P99 响应时间", st, "P50 " + fmtMs(p.P50) + " / P95 " + fmtMs(p.P95) + " / P99 " + fmtMs(p.P99));
      if (st !== "ok") add({ id: "perf-p99", dim: "performance", sev: st === "bad" ? "critical" : "warn", source: "sw", title: "P99 响应时间过高：" + fmtMs(p.P99), where: [{ type: "metric", label: "SkyWalking · service_percentile" }], evidence: ["P50 " + fmtMs(p.P50) + "，P90 " + fmtMs(p.P90) + "，P95 " + fmtMs(p.P95) + "，P99 " + fmtMs(p.P99)], why: "1% 的请求要等好几秒，这部分用户体验很差，也常常是超时和重试放大的源头。", steps: ["看「慢链路」里最慢的几条，找共同点（同一个 SQL、同一个下游、Full GC 期间）。", "给所有外部调用加超时，避免个别请求被拖到几十秒。"], benefit: { summary: "P99 降到 3 秒内，长尾请求显著减少。", basis: "定性收益。" } });
      if (p.P50 && p.P99 / p.P50 > 10 && p.P99 > 1000) add({ id: "perf-tail", dim: "performance", kind: "optimize", sev: "info", source: "sw", title: "响应时间长尾明显（P99 是 P50 的 " + Math.round(p.P99 / p.P50) + " 倍）", where: [{ type: "metric", label: "SkyWalking · service_percentile" }], evidence: ["P50 " + fmtMs(p.P50) + "，P99 " + fmtMs(p.P99)], why: "大多数请求很快，少数请求特别慢，说明存在「偶发」瓶颈：锁竞争、Full GC 停顿、冷缓存、个别慢 SQL 或下游抖动。", steps: ["在 SkyWalking 里按「耗时降序」取最慢的 10 条链路，对比它们和普通链路的差别。", "对照 GC 日志 / 资源维度，看慢请求是否集中在 Full GC 时间点。", "给慢的外部调用设置超时 + 降级；热点数据加缓存并做预热。"], benefit: { summary: "把 P99 压到 P50 的 5 倍以内，最慢那部分用户的等待时间可缩短约一半。", basis: "预估：以长尾缩小到当前的一半为目标。" } });
    }
    if (c.apdex != null) {
      const st = c.apdex < 0.5 ? "bad" : c.apdex < 0.7 ? "warn" : "ok";
      check("performance", "Apdex（用户满意度）", st, c.apdex.toFixed(2));
      if (st !== "ok") add({ id: "perf-apdex", dim: "performance", sev: st === "bad" ? "critical" : "warn", source: "sw", title: "Apdex 偏低：" + c.apdex.toFixed(2), where: [{ type: "metric", label: "SkyWalking · service_apdex" }], evidence: ["Apdex " + c.apdex.toFixed(2) + "（1 满分；低于 0.7 说明相当一部分请求偏慢或失败）"], why: "Apdex 把「满意 / 可容忍 / 不满意」的请求比例折成一个数，越低说明慢请求和失败越多。", steps: ["同时处理上面的慢端点和成功率问题，这个指标会跟着提升。"], benefit: { summary: "处理慢端点和错误后 Apdex 会同步回升。", basis: "定性收益。" } });
    }
    const pr = sw.prev;
    if (c.resp != null && pr.resp != null && pr.points >= 5) {
      const up = c.resp - pr.resp;
      const reg = up >= 50 && c.resp / pr.resp >= 1.3;
      check("performance", "与前 30 分钟对比", reg ? "warn" : "ok", "响应时间 " + fmtMs(pr.resp) + " → " + fmtMs(c.resp) + "，吞吐 " + r1(pr.cpm || 0) + " → " + r1(c.cpm || 0) + " 次/分");
      if (reg) {
        const trafficUp = c.cpm && pr.cpm && c.cpm / pr.cpm >= 1.3;
        add({
          id: "perf-regress", dim: "performance", sev: "warn", source: "sw", title: "响应时间比前 30 分钟变慢了 " + Math.round((c.resp / pr.resp - 1) * 100) + "%",
          where: [{ type: "metric", label: "SkyWalking · 最近 30 分钟 对比 前 30 分钟" }],
          evidence: ["平均响应 " + fmtMs(pr.resp) + " → " + fmtMs(c.resp), "吞吐 " + r1(pr.cpm || 0) + " → " + r1(c.cpm || 0) + " 次/分" + (trafficUp ? "（流量也在上涨，可能是容量问题）" : "（流量没有明显变化，更像是代码 / 配置 / 依赖变化）")],
          why: trafficUp ? "流量上涨的同时变慢，通常是容量或资源（连接池、线程、数据库）开始吃紧。" : "流量没变却变慢了，常见原因：刚发布了新版本、改了 Nacos 配置、数据库执行计划变化、下游变慢。",
          steps: ["对照时间点：最近有没有发布？去 Nacos「配置管理 → 历史版本」看这个时间点前后有没有配置变更。", "看下面的慢端点和依赖分析，哪个端点 / SQL 是新增的瓶颈。", "确认数据库有没有新的慢 SQL（表数据量突增、索引失效、统计信息过期）。", "怀疑是新版本的，用灰度 / 回滚验证。"],
          benefit: { summary: "定位到变化来源并恢复后，平均响应时间可回到约 " + fmtMs(pr.resp) + "（比现在快约 " + Math.round((1 - pr.resp / c.resp) * 100) + "%）。", basis: "以前一时间段的实测值为恢复目标。" },
        });
      }
    }
    // 慢端点
    sw.slow.filter(x => x.value >= 300).slice(0, 3).forEach(ep => {
      const td = sw.traces.find(t => t.endpoint === ep.name && t.kind === "slow") || sw.traces.find(t => t.endpoint === ep.name);
      const ev = ["最近 30 分钟平均 " + fmtMs(ep.value) + (sw.load.find(x => x.name === ep.name) ? "，约 " + r1(sw.load.find(x => x.name === ep.name).value) + " 次/分" : "")];
      let dbShare = null;
      let advice = "";
      if (td) {
        dbShare = td.durationMs ? td.dbTotalMs / td.durationMs : null;
        const peer = td.downstream[0];
        ev.push("示例慢链路 " + td.traceId + "：总耗时 " + fmtMs(td.durationMs) + "；数据库 " + fmtMs(td.dbTotalMs) + (dbShare != null ? "（" + Math.round(dbShare * 100) + "%）" : "") + (peer ? "；下游 " + peer.peer + " " + fmtMs(peer.totalMs) : ""));
        advice = dbShare >= 0.5 ? "这条链路里数据库占了一半以上，优先看「依赖」里的慢 SQL / N+1。" : peer && peer.totalMs / td.durationMs >= 0.4 ? "耗时主要花在下游 " + peer.peer + "，优先看「依赖」里的下游慢调用。" : "数据库和下游都不是主要耗时，多半是本服务自己的计算 / 锁 / GC：对该时间点抓线程栈（jstack）或用 Arthas 的 trace / profiler 命令看热点方法。";
      }
      const where = epWhere(ep.name);
      if (td) where.push({ type: "trace", label: td.traceId });
      const target = 300;
      const cpmEp = (sw.load.find(x => x.name === ep.name) || {}).value;
      let benefit;
      if (dbShare != null && dbShare >= 0.3) {
        const saved = td.dbTotalMs * 0.8;
        benefit = { summary: "如果把数据库部分降到原来的 1/5，单次请求预计节省约 " + fmtMs(saved) + "，平均响应从 " + fmtMs(ep.value) + " 降到约 " + fmtMs(Math.max(20, ep.value - saved * (ep.value / Math.max(td.durationMs, 1)))) + "。", basis: "按示例链路 " + td.traceId.slice(0, 12) + " 的数据库占比推算，仅供参考。" };
      } else {
        benefit = { summary: "优化到 " + fmtMs(target) + " 内后，每次请求节省约 " + fmtMs(ep.value - target) + (cpmEp ? "，按每分钟 " + r1(cpmEp) + " 次计，每分钟可少占用约 " + fmtMs((ep.value - target) * cpmEp) + " 的线程时间" : "") + "。", basis: "以 300ms 为优化目标做的推算。" };
      }
      add({
        id: "perf-slow-endpoint", dim: "performance", kind: "optimize", sev: ep.value >= 1000 ? "warn" : "info", source: "sw", title: "慢端点 " + ep.name + "（平均 " + fmtMs(ep.value) + "）",
        where, evidence: ev,
        why: "这是该服务平均耗时最高的端点之一。慢请求会长时间占用 Tomcat 线程和数据库连接，是拖慢整个服务、引发连锁超时的常见源头。",
        steps: [
          td ? "在 SkyWalking 打开链路 " + td.traceId + "，按「耗时」展开调用树，找到最长的那个 span。" : "在 SkyWalking 里按该端点筛选耗时最长的链路，展开调用树找最长的 span。",
          advice || "对照链路里的数据库 / 下游 / 本地计算三类耗时，找占比最大的一类。",
          where.find(w => w.type === "code") ? "打开 " + where.find(w => w.type === "code").label + "，从这个方法往下读，重点看循环里的查询、重复查询、同步等待的外部调用。" : "在代码里找到这个接口的实现，重点看循环里的查询、重复查询、同步等待的外部调用。",
          "能并行的互不依赖的调用用 CompletableFuture 并行；能缓存的结果加缓存；不需要同步返回的逻辑改异步（消息队列 / @Async）。",
          "优化后用同一个端点重新观察 30 分钟，对比平均耗时和 P99。",
        ],
        benefit,
      });
    });
  }

  // ═════════ 依赖 ═════════
  const dbComp = http && http.health.components.find(c => /^(db|datasource|jdbc|dataSource)/i.test(c.name));
  const redisComp = http && http.health.components.find(c => /redis/i.test(c.name));
  if (dbComp) check("dependencies", "数据库连接（健康组件）", dbComp.status === "UP" ? "ok" : "bad", dbComp.name + "=" + dbComp.status);
  if (redisComp) check("dependencies", "Redis 连接（健康组件）", redisComp.status === "UP" ? "ok" : "bad", redisComp.name + "=" + redisComp.status);
  if (!sw || sw.serviceFound === false) {
    if (!dbComp && !redisComp) skipAll("dependencies", "需要 SkyWalking 链路数据（或健康端点里的组件明细）");
  } else if (!sw.traces.length) {
    {
    const listed = (sw.slowTraces || []).length + (sw.errTraces || []).length;
    const why = (sw.notes || []).filter(x => /链路/.test(x)).slice(0, 2).join("；");
    check("dependencies", "链路依赖分析", "skip", listed ? "取到了 " + listed + " 条链路，但读不到链路详情（" + (why || "链路详情接口没有返回 span") + "），所以没法看 SQL 和下游调用" : "最近 1 小时没有取到链路（链路列表为空）：可能没开链路存储、采样很低，或这个版本的查询方式不一样");
  }
  } else {
    const allDb = [];
    sw.traces.forEach(t => t.db.forEach(d => allDb.push({ ...d, trace: t })));
    const slowSql = allDb.filter(d => d.maxMs >= 200 || (d.totalMs >= 300 && d.count < 5)).sort((a, b) => b.totalMs - a.totalMs);
    const seenSql = new Set();
    const nplus = allDb.filter(d => d.count >= 5).sort((a, b) => b.totalMs - a.totalMs);
    check("dependencies", "慢 SQL（单条 ≥ 200ms）", slowSql.length ? "warn" : "ok", slowSql.length ? slowSql.length + " 条：" + short(slowSql[0].statement, 60) : "只分析了 " + sw.traces.length + " 条抽样链路（最近 1 小时里最慢的几条 + 出错的几条），没发现；这不等于没有慢 SQL");
    check("dependencies", "N+1 查询（同一条 SQL 在一次请求里 ≥ 5 次）", nplus.length ? "warn" : "ok", nplus.length ? nplus.length + " 处：" + short(nplus[0].statement, 60) + " × " + nplus[0].count : "只分析了 " + sw.traces.length + " 条抽样链路，没发现");
    for (const d of slowSql) {
      if (seenSql.has(d.statement) || seenSql.size >= 3) continue;
      seenSql.add(d.statement);
      const t = d.trace;
      const loc = idx ? locateSql(idx, d.statement) : [];
      const hints = sqlHints(d.statement);
      const where = [{ type: "sql", label: short(d.statement, 200) }];
      loc.forEach(l => where.push({ type: "code", label: l.file + ":" + l.line, file: l.file, line: l.line, note: l.label }));
      where.push(...epWhere(t.endpoint).filter(w => !where.some(x => x.label === w.label)));
      const avg = d.totalMs / d.count;
      const target = 20;
      const saved = Math.max(0, d.totalMs - target * d.count);
      add({
        id: "dep-slow-sql", dim: "dependencies", kind: "optimize", sev: d.maxMs >= 1000 ? "warn" : "info", source: "sw", title: "慢 SQL（单次最长 " + fmtMs(d.maxMs) + "）" + (hints.table ? "：表 " + hints.table : ""),
        where, evidence: ["语句：" + short(d.statement, 300), "在链路 " + t.traceId + "（" + t.endpoint + "）里执行了 " + d.count + " 次，合计 " + fmtMs(d.totalMs) + "，平均 " + fmtMs(avg) + "，最慢一次 " + fmtMs(d.maxMs) + "，占该链路耗时 " + Math.round((d.totalMs / Math.max(1, t.durationMs)) * 100) + "%"],
        why: "这条 SQL 是该请求里最耗时的部分。数据库慢会同时占住应用线程和连接池连接，请求一多就会把整个服务拖慢。常见原因：where / join 的列没有索引、对列做了函数运算导致索引失效、一次取回的数据太多、锁等待。",
        steps: [
          "把这条 SQL 带上真实参数，在数据库上执行 `EXPLAIN`（PostgreSQL 用 `EXPLAIN (ANALYZE, BUFFERS)`），看是否「全表扫描 / Seq Scan」、扫描行数是否远大于返回行数。",
          hints.index ? "为过滤条件建立合适的索引（先确认该表现有索引，避免重复）：`" + hints.index + "`" : "查看 where / join / order by 用到的列有没有索引，没有就按「等值列在前、范围列在后」建复合索引。",
          "检查条件里是否对列做了函数 / 类型转换（`date(create_time)`、`lower(name)`、字符串和数字比较），这会让索引失效，改成对参数做转换。",
          hints.selectStar ? "SQL 里是 select 全部列：只取需要的列，能显著减少 IO。" : "确认只取需要的列；列表接口加分页（limit），不要一次取全表。",
          loc.length ? "对应源码位置见上面的「位置」，改完后在测试库用同样的数据量验证 EXPLAIN 的 rows 和耗时。" : "找到这条 SQL 对应的 Mapper / 查询代码（配置「代码目录」后会自动给出文件和行号），改完在测试库验证。",
          "上线后观察 SkyWalking 里这个端点的平均耗时和该 SQL 的耗时是否下降。",
        ],
        code: hints.index ? { lang: "sql", before: "-- 现状：没有合适的索引时，这条 SQL 会扫描整张表\n" + short(d.statement, 400), after: hints.index } : null,
        benefit: { summary: "命中索引后这条 SQL 预计从平均 " + fmtMs(avg) + " 降到约 " + target + " ms；这条链路总耗时约 " + fmtMs(t.durationMs) + " → " + fmtMs(Math.max(0, t.durationMs - saved)) + "（约减少 " + Math.round((saved / Math.max(1, t.durationMs)) * 100) + "%），同时减少连接占用。", basis: "预估：按「优化后单次约 " + target + "ms」推算，示例链路 " + t.traceId.slice(0, 12) + "；实际以 EXPLAIN 和上线后观察为准。" },
      });
    }
    const seenNp = new Set();
    for (const d of nplus) {
      if (seenNp.has(d.statement) || seenNp.size >= 2) continue;
      seenNp.add(d.statement);
      const t = d.trace;
      const loc = idx ? locateSql(idx, d.statement) : [];
      const hints = sqlHints(d.statement);
      const where = [{ type: "sql", label: short(d.statement, 200) }];
      loc.forEach(l => where.push({ type: "code", label: l.file + ":" + l.line, file: l.file, line: l.line, note: l.label }));
      where.push(...epWhere(t.endpoint).filter(w => !where.some(x => x.label === w.label)));
      const avg = d.totalMs / d.count;
      const saved = d.totalMs - Math.max(avg, 5);
      const cpmEp = (sw.load.find(x => x.name === t.endpoint) || {}).value;
      add({
        id: "dep-n-plus-one", dim: "dependencies", kind: "optimize", sev: "warn", source: "sw", title: "疑似 N+1：同一条 SQL 在一次请求里执行了 " + d.count + " 次",
        where,
        evidence: ["语句：" + short(d.statement, 300), "链路 " + t.traceId + "（" + t.endpoint + "）里重复 " + d.count + " 次，合计 " + fmtMs(d.totalMs) + "（平均每次 " + fmtMs(avg) + "），占链路耗时 " + Math.round((d.totalMs / Math.max(1, t.durationMs)) * 100) + "%"],
        why: "一次请求里反复执行结构相同的 SQL，通常是在循环里逐条查询：数据量越大耗时线性增长，还会反复占用连接。",
        steps: [
          loc.length ? "打开上面「位置」里的代码，找到调用它的循环（for / forEach / stream.map）。" : "在代码里搜索这条 SQL 对应的查询方法，找到调用它的循环（配置「代码目录」后这里会直接给出位置）。",
          "把循环里要查的条件值先收集成一个集合（ids），一次 `where " + (hints.firstCol || "id") + " in (…)` 批量查回来，再转成 Map，循环里直接取。",
          "ORM 可以用 fetch / join / 批量加载（Ebean 的 fetch、JPA 的 @EntityGraph / @BatchSize、MyBatis 的 <foreach>）一次把关联数据带出来。",
          "批量的数量大于 1000 时分批（每批 500），避免 IN 太长。",
          "改完对比 SkyWalking 里这条链路的 span 数量，应从 " + d.count + " 次降到 1~2 次。",
        ],
        code: { lang: "java", before: "for (Record r : records) {\n    Student s = DB.find(Student.class, r.getStudentId());   // 每条一次查询 → " + d.count + " 次\n    handle(r, s);\n}", after: "Set<Long> ids = records.stream().map(Record::getStudentId).collect(toSet());\nMap<Long, Student> map = DB.find(Student.class).where().idIn(ids).findList()\n    .stream().collect(toMap(Student::getId, s -> s));        // 1 次批量查询\nfor (Record r : records) {\n    handle(r, map.get(r.getStudentId()));\n}" },
        benefit: { summary: "数据库往返从 " + d.count + " 次降到约 1 次：这条链路约节省 " + fmtMs(saved) + "（" + Math.round((saved / Math.max(1, t.durationMs)) * 100) + "% 的耗时）" + (cpmEp ? "；按该端点每分钟 " + r1(cpmEp) + " 次计，每分钟少 " + Math.round(cpmEp * (d.count - 1)) + " 次数据库调用" : "") + "。", basis: "按示例链路 " + t.traceId.slice(0, 12) + " 的实测耗时推算：合计耗时 − 1 次查询耗时。" },
      });
    }
    // 下游
    const peers = new Map();
    sw.traces.forEach(t => t.downstream.forEach(p => {
      const o = peers.get(p.peer) || { peer: p.peer, count: 0, totalMs: 0, maxMs: 0, errors: 0, trace: t };
      o.count += p.count; o.totalMs += p.totalMs; o.maxMs = Math.max(o.maxMs, p.maxMs); o.errors += p.errors;
      peers.set(p.peer, o);
    }));
    const slowPeers = [...peers.values()].filter(p => p.maxMs >= 500 || (p.totalMs >= 500 && p.trace.durationMs && p.totalMs / p.trace.durationMs >= 0.4));
    check("dependencies", "下游调用耗时", slowPeers.length ? "warn" : "ok", slowPeers.length ? slowPeers.map(p => p.peer + " 最慢 " + fmtMs(p.maxMs)).join("；") : peers.size ? "抽样的 " + peers.size + " 个下游都在正常范围" : "抽样链路里没有下游调用");
    slowPeers.slice(0, 2).forEach(p => add({
      id: "dep-downstream-slow", dim: "dependencies", sev: p.maxMs >= 3000 ? "warn" : "info", source: "sw", title: "下游 " + p.peer + " 响应慢（最慢 " + fmtMs(p.maxMs) + "）",
      where: [{ type: "metric", label: "下游 " + p.peer }, ...epWhere(p.trace.endpoint).slice(0, 2), { type: "trace", label: p.trace.traceId }],
      evidence: ["抽样链路里调用 " + p.peer + " 共 " + p.count + " 次，合计 " + fmtMs(p.totalMs) + "，最慢 " + fmtMs(p.maxMs), "示例链路 " + p.trace.traceId + " 总耗时 " + fmtMs(p.trace.durationMs)],
      why: "同步调用慢下游，本服务的线程会一直等；下游一抖动，本服务的响应时间和线程占用都会被放大。",
      steps: ["先确认下游自己为什么慢（看它在 SkyWalking 里的端点耗时和它的数据库）。", "调用处设置合理的超时（连接 1~3 秒、读取按下游 P99 留余量），并配熔断 / 降级。", "不需要实时结果的调用改成异步（消息队列）；多个互不依赖的下游调用并行执行。", "高频且变化少的下游结果，在本地加缓存（Caffeine，带过期）。"],
      benefit: { summary: "加超时 + 并行 / 缓存后，该调用最坏等待时间被限制在超时值内；示例链路里它占了 " + fmtMs(p.totalMs) + "。", basis: "按示例链路实测耗时；具体收益取决于选用的优化手段。" },
    }));
    const errPeers = [...peers.values()].filter(p => p.errors > 0);
    check("dependencies", "下游调用错误", errPeers.length ? "bad" : "ok", errPeers.length ? errPeers.map(p => p.peer + " 失败 " + p.errors + " 次").join("；") : "抽样链路里下游调用没有报错");
    errPeers.slice(0, 2).forEach(p => add({
      id: "dep-downstream-error", dim: "dependencies", sev: "warn", source: "sw", title: "下游 " + p.peer + " 调用失败（" + p.errors + " 次）",
      where: [{ type: "metric", label: "下游 " + p.peer }, ...epWhere(p.trace.endpoint).slice(0, 2), { type: "trace", label: p.trace.traceId }],
      evidence: ["抽样链路里调用 " + p.peer + " " + p.count + " 次，失败 " + p.errors + " 次", "示例链路 " + p.trace.traceId],
      why: "下游失败如果没有兜底，会直接变成本服务接口的失败，影响成功率。",
      steps: ["先确认下游是否健康、是不是在发布 / 重启。", "调用处加有限次重试（只对幂等请求，指数退避）、熔断和降级（返回缓存 / 默认值）。", "区分「下游不可用」和「参数错误」：后者不要重试。"],
      benefit: { summary: "有降级兜底后，下游短暂故障不再直接变成本服务的失败。", basis: "定性收益。" },
    }));
  }

  // ═════════ 资源 ═════════
  const m = (http && http.metrics) || {};
  const hasHttpMetrics = Object.keys(m).length > 0;
  const swInst = sw && sw.instances && sw.instances.find(i => Object.keys(i.jvm).length);
  const jv = swInst ? swInst.jvm : null;
  if (!hasHttpMetrics && !jv) {
    skipAll("resources", http ? (http.metricsNote || "没有取到指标") : "需要 Actuator 指标或 SkyWalking 的 JVM 数据");
  } else {
    const src2 = hasHttpMetrics ? "Actuator" : "SkyWalking（" + swInst.name + "）";
    // 堆
    const heapUsed = hasHttpMetrics ? m.heapUsed : jv && jv.heap && jv.heap.avg;
    const heapMax = hasHttpMetrics ? (m.heapMax > 0 ? m.heapMax : null) : jv && jv.heapMax && jv.heapMax.avg;
    if (heapUsed != null && heapMax) {
      const ratio = heapUsed / heapMax;
      const st = ratio >= 0.92 ? "bad" : ratio >= 0.85 ? "warn" : "ok";
      check("resources", "堆内存使用率", st, Math.round(ratio * 100) + "%（" + fmtBytes(heapUsed) + " / " + fmtBytes(heapMax) + "，来源 " + src2 + "）");
      if (st !== "ok") add({
        id: "res-heap", dim: "resources", sev: st === "bad" ? "critical" : "warn", source: hasHttpMetrics ? "http" : "sw", title: "堆内存使用率 " + Math.round(ratio * 100) + "%（上限 " + fmtBytes(heapMax) + "）",
        where: [{ type: "metric", label: "jvm.memory.used / max（area=heap）" }],
        evidence: ["已用 " + fmtBytes(heapUsed) + "，最大 " + fmtBytes(heapMax) + "，使用率 " + Math.round(ratio * 100) + "%"],
        why: "堆长期接近上限时，JVM 会频繁做 Full GC 回收，每次停顿都会让请求变慢；回收不下来就是内存泄漏，最终 OOM。",
        steps: [
          "先判断是「堆太小」还是「泄漏」：看使用率曲线——Full GC 之后能降下来是容量问题，降不下来（越来越高）是泄漏。",
          "抓堆直方图：`jmap -histo:live <pid> | head -30`，看占用最多的类，是否有异常多的对象（缓存、集合、ThreadLocal）。",
          "怀疑泄漏时导出堆转储 `jmap -dump:live,format=b,file=heap.hprof <pid>`，用 MAT 打开看 Dominator Tree 和泄漏嫌疑报告（导出会短暂暂停进程，先摘流量）。",
          "容量问题：适当调大 -Xmx（不要超过机器内存的 70%），G1 下用 -XX:MaxGCPauseMillis=200 控制停顿。",
          "同时开启 GC 日志（-Xlog:gc*:file=gc.log）方便后续分析；并在代码扫描结果里看有没有「static 集合 / ThreadLocal」类的问题。",
        ],
        benefit: { summary: "使用率降到 70% 以下后，Full GC 频率和停顿显著下降，P99 长尾会明显收敛；也消除 OOM 风险。", basis: "预估：收益取决于根因（泄漏 / 容量），请以优化后 GC 日志对比为准。" },
      });
    } else check("resources", "堆内存使用率", "skip", "没有取到堆指标");
    // GC
    if (hasHttpMetrics && m.gcTotal != null && m.uptime > 60) {
      const ratio = m.gcTotal / m.uptime;
      const st = ratio >= 0.1 ? "bad" : ratio >= 0.05 || (m.gcMax || 0) >= 1 ? "warn" : "ok";
      check("resources", "GC 开销", st, "累计 GC 暂停 " + r1(m.gcTotal) + " 秒 / 运行 " + Math.round(m.uptime / 60) + " 分钟（占 " + (ratio * 100).toFixed(1) + "%），最长一次 " + Math.round((m.gcMax || 0) * 1000) + " ms，共 " + (m.gcCount || 0) + " 次");
      if (st !== "ok") add({
        id: "res-gc", dim: "resources", sev: st === "bad" ? "critical" : "warn", source: "http", title: "GC 开销偏大（占运行时间 " + (ratio * 100).toFixed(1) + "%，最长暂停 " + Math.round((m.gcMax || 0) * 1000) + " ms）",
        where: [{ type: "metric", label: "jvm.gc.pause" }],
        evidence: ["累计暂停 " + r1(m.gcTotal) + " 秒，占运行时间 " + (ratio * 100).toFixed(1) + "%", "最长一次暂停 " + Math.round((m.gcMax || 0) * 1000) + " ms"],
        why: "GC 暂停期间所有请求都在等，占比超过 5% 就会明显拉高 P99；单次暂停超过 1 秒会触发调用方超时、注册中心摘除实例。",
        steps: ["开启 GC 日志，确认是 Young GC 太频繁（对象分配过快 / 年轻代太小）还是 Full GC（老年代不足 / 泄漏）。", "频繁 Young GC：减少大对象和临时对象（循环里拼接字符串、大集合复制），适当加大年轻代。", "Full GC：参考「堆内存」那条排查泄漏；大堆建议用 G1 或 ZGC，并设置 -XX:MaxGCPauseMillis。", "检查有没有代码主动调用 System.gc()，以及 Metaspace 是否不足。"],
        benefit: { summary: "GC 占比降到 1% 以内后，有效处理时间增加约 " + Math.max(0, Math.round(ratio * 100 - 1)) + "%，长尾延迟同步下降。", basis: "按累计 GC 暂停占比推算（自启动以来的平均值）。" },
      });
    } else if (!hasHttpMetrics && jv && (jv.oldGcCount || jv.youngGcMs)) {
      const oldN = jv.oldGcCount ? jv.oldGcCount.avg : 0;
      const youngMs = jv.youngGcMs ? jv.youngGcMs.avg : 0;
      const st = oldN >= 1 || youngMs > 3000 ? "warn" : "ok";
      check("resources", "GC 开销（SkyWalking）", st, "Young GC 约 " + Math.round(youngMs) + " ms/分钟，Old GC 约 " + r1(oldN) + " 次/分钟");
      if (st !== "ok") add({ id: "res-gc-sw", dim: "resources", sev: "warn", source: "sw", title: "GC 偏频繁（Old GC 约 " + r1(oldN) + " 次/分钟，Young GC 约 " + Math.round(youngMs) + " ms/分钟）", where: [{ type: "instance", label: swInst.name }], evidence: ["来自 SkyWalking 的 JVM 指标（最近 30 分钟平均）"], why: "Old GC（Full GC）频繁说明老年代被占满，每次都会长时间暂停所有请求。", steps: ["参考「堆内存」那条排查泄漏或加大堆。", "开启 GC 日志确认触发原因。"], benefit: { summary: "减少 Full GC 后，长尾延迟明显下降。", basis: "定性收益。" } });
    }
    // 线程
    const threads = hasHttpMetrics ? m.threads : jv && jv.threads && jv.threads.max;
    if (threads != null) {
      const st = threads >= 800 ? "bad" : threads >= 400 ? "warn" : "ok";
      check("resources", "JVM 线程数", st, Math.round(threads) + (m.threadsPeak ? "（峰值 " + Math.round(m.threadsPeak) + "）" : ""));
      if (st !== "ok") add({
        id: "res-threads", dim: "resources", kind: "issue", sev: st === "bad" ? "warn" : "info", source: hasHttpMetrics ? "http" : "sw", title: "JVM 线程数偏多（" + Math.round(threads) + "）",
        where: [{ type: "metric", label: "jvm.threads.live" }], evidence: ["当前线程 " + Math.round(threads) + (m.threadsPeak ? "，历史峰值 " + Math.round(m.threadsPeak) : "")],
        why: "线程过多会增加上下文切换和内存占用（每个线程默认约 1MB 栈），也常常意味着有线程池没设上限或有大量线程在等待外部资源。",
        steps: ["抓线程栈：`jstack <pid> | grep 'java.lang.Thread.State' | sort | uniq -c`，看 WAITING / BLOCKED 的数量。", "按线程名前缀统计（`jstack <pid> | grep '^\"' | cut -d'-' -f1-2 | sort | uniq -c | sort -rn | head`），找到数量异常的线程池。", "对应到代码里的 Executors.newCachedThreadPool / 裸 new Thread（代码扫描里会列出位置），改成有上限的 ThreadPoolExecutor。", "Tomcat 工作线程（server.tomcat.threads.max）按需调整，不要盲目调大。"],
        benefit: { summary: "线程数收敛后，内存占用和上下文切换开销下降，每减少 100 个线程约省 100MB 栈内存。", basis: "预估：按每线程约 1MB 栈空间估算（可用 -Xss 查看实际值）。" },
      });
    }
    // CPU
    const cpu = hasHttpMetrics ? m.cpuProcess : jv && jv.cpu ? Math.min(1, jv.cpu.avg / 10000) : null; // SkyWalking 的百分比是 ×100 存的（4500 = 45%）
    if (cpu != null) {
      const st = cpu >= 0.95 ? "bad" : cpu >= 0.8 ? "warn" : "ok";
      check("resources", "进程 CPU 使用率", st, Math.round(cpu * 100) + "%" + (m.cpuCount ? "（" + m.cpuCount + " 核）" : "") + (m.load1 != null ? "，1 分钟负载 " + r1(m.load1) : ""));
      if (st !== "ok") add({ id: "res-cpu", dim: "resources", sev: st === "bad" ? "critical" : "warn", source: hasHttpMetrics ? "http" : "sw", title: "CPU 使用率偏高（" + Math.round(cpu * 100) + "%）", where: [{ type: "metric", label: "process.cpu.usage" }], evidence: ["进程 CPU " + Math.round(cpu * 100) + "%" + (m.cpuSystem != null ? "，系统整体 " + Math.round(m.cpuSystem * 100) + "%" : "")], why: "CPU 长期接近满载，请求只能排队，响应时间随负载陡增；通常是死循环、热点方法、频繁 GC 或序列化 / 正则等计算量大的代码。", steps: ["定位耗 CPU 的线程：`top -H -p <pid>` 找到最高的线程 id，转十六进制，在 `jstack <pid>` 里搜 nid=0x… 看它在执行什么。", "更省事：用 Arthas 的 `thread -n 3` 直接列出最忙的 3 个线程及堆栈，或 `profiler start` 采样火焰图。", "如果是 GC 线程占了大头，转去处理「GC 开销」那条。", "确认是热点代码后优化算法 / 加缓存；是流量问题则水平扩容。"], benefit: { summary: "降到 60% 以下后，请求不再因为抢 CPU 排队，高峰期响应时间更平稳；同时为突发流量留出余量。", basis: "定性收益。" } });
    }
    // 连接池
    if (m.hikariMax > 0) {
      const ratio = m.hikariActive / m.hikariMax;
      const st = ratio >= 0.95 || m.hikariPending >= 5 ? "bad" : ratio >= 0.8 || m.hikariPending > 0 || m.hikariTimeout > 0 ? "warn" : "ok";
      check("resources", "数据库连接池", st, "活跃 " + m.hikariActive + " / 最大 " + m.hikariMax + "，排队 " + (m.hikariPending || 0) + "，累计获取超时 " + (m.hikariTimeout || 0));
      if (st !== "ok") add({
        id: "res-hikari", dim: "resources", sev: st === "bad" ? "critical" : "warn", source: "http", title: "数据库连接池吃紧（活跃 " + m.hikariActive + "/" + m.hikariMax + "，排队 " + (m.hikariPending || 0) + "）",
        where: [{ type: "metric", label: "hikaricp.connections.*" }], evidence: ["活跃 " + m.hikariActive + " / 最大 " + m.hikariMax + "（" + Math.round(ratio * 100) + "%）", "正在排队等连接的线程 " + (m.hikariPending || 0), "累计获取连接超时 " + (m.hikariTimeout || 0) + " 次"],
        why: "连接用满后，新请求要排队等连接，等满超时（默认 30 秒）就报错。大多数时候不是「池太小」，而是有 SQL 太慢或事务太长把连接占住了。",
        steps: ["先别急着调大连接池：到「依赖」里看有没有慢 SQL / N+1，把连接占用时间降下来。", "排查长事务：@Transactional 方法里有没有 HTTP 调用、文件 IO、sleep 等慢操作，把这些挪到事务外。", "数据库侧查正在执行的长查询：PostgreSQL `select * from pg_stat_activity where state <> 'idle' order by query_start`；MySQL `show full processlist`。", "确认池大小合理：maximum-pool-size 通常 10~30；多实例的总和要小于数据库 max_connections。", "把 connection-timeout 调到 3000ms，池满时快速失败，不要让线程等 30 秒。"],
        benefit: { summary: "降低连接占用时间后，排队消失，请求不再因等连接而变慢或超时；比盲目加大连接池更安全（不会把数据库压垮）。", basis: "定性收益。" },
      });
    }
    // Tomcat
    if (m.tomcatMax > 0 && m.tomcatBusy != null) {
      const ratio = m.tomcatBusy / m.tomcatMax;
      const st = ratio >= 0.9 ? "bad" : ratio >= 0.7 ? "warn" : "ok";
      check("resources", "Tomcat 工作线程", st, "忙 " + m.tomcatBusy + " / 上限 " + m.tomcatMax);
      if (st !== "ok") add({ id: "res-tomcat", dim: "resources", sev: st === "bad" ? "critical" : "warn", source: "http", title: "Tomcat 工作线程快用满了（" + m.tomcatBusy + "/" + m.tomcatMax + "）", where: [{ type: "metric", label: "tomcat.threads.busy / config.max" }], evidence: ["忙线程 " + m.tomcatBusy + "，上限 " + m.tomcatMax + "（" + Math.round(ratio * 100) + "%）"], why: "工作线程用满后，新请求进入队列等待（默认还有 100 的 accept 队列），之后直接拒绝连接，表现为接口大面积超时。线程被占满的根因通常是请求在等数据库或下游。", steps: ["用 `jstack` 看忙的线程都卡在哪里：数据库、下游 HTTP 还是锁。", "给下游调用和 SQL 设置超时，释放被卡住的线程。", "确实是流量增长：水平扩容；不要只调大 server.tomcat.threads.max（线程变多但卡点没解决，只会更慢）。"], benefit: { summary: "卡点解决后忙线程回落，能接住的并发量上升；避免出现整体拒绝服务。", basis: "定性收益。" } });
    }
    if (m.fdMax > 0 && m.fdOpen != null) {
      const ratio = m.fdOpen / m.fdMax;
      const st = ratio >= 0.9 ? "bad" : ratio >= 0.7 ? "warn" : "ok";
      check("resources", "文件句柄", st, m.fdOpen + " / " + m.fdMax + "（" + Math.round(ratio * 100) + "%）");
      if (st !== "ok") add({ id: "res-fd", dim: "resources", sev: st === "bad" ? "critical" : "warn", source: "http", title: "文件句柄使用率 " + Math.round(ratio * 100) + "%", where: [{ type: "metric", label: "process.files.open / max" }], evidence: [m.fdOpen + " / " + m.fdMax], why: "句柄用尽后，无法再建立新的连接或打开文件，报 Too many open files。常见原因是连接 / 流没有关闭（泄漏）。", steps: ["`ls /proc/<pid>/fd | wc -l` 复查；`lsof -p <pid> | awk '{print $5}' | sort | uniq -c` 按类型统计（socket / 文件）。", "socket 很多：检查 HTTP 客户端、数据库连接是否没有关闭或复用；文件很多：检查 try-with-resources。", "临时缓解：调大 ulimit -n（比如 65535），但根因还是要修。"], benefit: { summary: "修复泄漏后句柄数稳定，不再出现 Too many open files。", basis: "定性收益。" } });
    }
    if (m.diskTotal > 0 && m.diskFree != null) {
      const free = m.diskFree / m.diskTotal;
      const st = free < 0.05 ? "bad" : free < 0.15 ? "warn" : "ok";
      check("resources", "磁盘剩余空间", st, "剩余 " + Math.round(free * 100) + "%（" + fmtBytes(m.diskFree) + " / " + fmtBytes(m.diskTotal) + "）");
      if (st !== "ok") add({ id: "res-disk", dim: "resources", sev: st === "bad" ? "critical" : "warn", source: "http", title: "磁盘剩余只有 " + Math.round(free * 100) + "%（" + fmtBytes(m.diskFree) + "）", where: [{ type: "metric", label: "disk.free / disk.total" }], evidence: ["剩余 " + fmtBytes(m.diskFree) + " / 总共 " + fmtBytes(m.diskTotal)], why: "磁盘写满后日志写不进去、临时文件失败、数据库无法落盘，服务可能直接异常退出。", steps: ["`du -sh /* 2>/dev/null | sort -rh | head` 找最大的目录，通常是日志。", "配置日志滚动和保留天数（logback 的 maxHistory / totalSizeCap），并清理历史日志。", "应用的临时文件、上传文件定期清理，或挂到独立的数据盘。", "给磁盘使用率配置 80% 告警。"], benefit: { summary: "释放空间并加上日志保留策略后，磁盘占用稳定，不再因写满导致故障。", basis: "定性收益。" } });
    }
    if (m.uptime != null) {
      check("resources", "运行时长", m.uptime < 300 ? "warn" : "ok", Math.round(m.uptime / 60) + " 分钟" + (m.uptime < 300 ? "（刚刚重启过）" : ""));
      if (m.uptime < 300) add({ id: "res-restarted", dim: "resources", sev: "info", source: "http", title: "服务刚刚重启过（运行 " + Math.round(m.uptime / 60) + " 分钟）", where: [{ type: "metric", label: "process.uptime" }], evidence: ["运行时长 " + Math.round(m.uptime) + " 秒"], why: "如果不是计划内发布，说明进程崩溃（OOM / 被 Kill）后被拉起。重启后的缓存是冷的，短时间内性能会偏差，指标也不能代表稳态。", steps: ["确认是不是刚发布。不是的话查日志里是否有 OutOfMemoryError，`dmesg | grep -i kill` 看是否被系统杀掉。", "反复重启（CrashLoop）的话，先看启动日志里的报错。"], benefit: { summary: "找到重启原因后可以消除非计划内的重启。", basis: "定性收益。" } });
    }
  }

  // ═════════ 配置 + 代码 ═════════
  const grouped = new Map();
  // 明确写出从 Nacos 读到了哪些配置（命名空间、Data ID、分组），能和 Nacos 控制台「配置管理」逐个对上
  if (nacos && nacos.configs.length) check("config", "Nacos 配置中心里的配置（已读取并扫描）", "ok", "命名空间 " + (nacos.ns || "public") + "：" + nacos.configs.map(c => c.dataId + " [" + c.group + "]").join("、"));
  if (nacos) for (const h of nacos.configHits) {
    const k = h.rule;
    if (!grouped.has(k)) grouped.set(k, { rule: RULE_BY_ID[k], items: [], total: 0 });
    const g = grouped.get(k);
    g.total++;
    g.items.push({ file: "Nacos · " + h.dataId + " [" + h.group + "]", line: h.line, note: h.note, snippet: h.snippet, nacos: true });
  }
  const repoCfgChecked = code ? code.stats.config : 0;
  if (code) for (const [rid, v] of Object.entries(code.byRule)) {
    const rule = RULE_BY_ID[rid];
    if (!rule) continue;
    if (!grouped.has(rid)) grouped.set(rid, { rule, items: [], total: 0 });
    const g = grouped.get(rid);
    g.total += v.count;
    g.files = (g.files || 0) + v.files;
    g.items.push(...v.items);
  }
  const ruleDims = { config: RULES.filter(r => r.dim === "config"), code: RULES.filter(r => r.dim === "code") };
  for (const dim of ["config", "code"]) {
    const has = dim === "config" ? !!nacos || !!code : !!code;
    if (!has) {
      skipAll(dim, dim === "config" ? "需要配置 Nacos 或代码目录" : src.code.note || "没有配置代码目录");
      continue;
    }
    for (const r of ruleDims[dim]) {
      const g = grouped.get(r.id);
      if (!g) { check(dim, r.title, "ok", "没有发现"); continue; }
      check(dim, r.title, r.sev === "critical" ? "bad" : r.sev === "warn" ? "warn" : "info", "共 " + g.total + " 处" + (g.files ? "，分布在 " + g.files + " 个文件" : ""));
      const top = g.items.slice(0, 8);
      add({
        id: "rule-" + r.id, dim, kind: r.kind, sev: r.sev, source: "code", cat: r.cat, title: r.title + "（" + g.total + " 处）",
        where: top.map(it => ({ type: it.nacos ? "config" : "code", label: it.file + ":" + it.line, file: it.file, line: it.line, note: it.note || "", snippet: it.snippet })),
        evidence: ["共命中 " + g.total + " 处" + (g.total > g.items.length ? "（下面列出前 " + top.length + " 处）" : ""), ...top.slice(0, 3).map(it => it.file + ":" + it.line + "  " + (it.snippet.find(s => s.hit) || { t: "" }).t.trim().slice(0, 120))],
        why: r.why, steps: r.steps, code: { lang: dim === "config" ? "properties" : /SELECT|select|like|where/.test(r.before) && !/\bnew\b|for \(/.test(r.before) ? "sql" : "java", before: r.before, after: r.after }, benefit: { summary: r.benefit, basis: r.basis },
      });
    }
  }
  if (code) {
    const t = code.stats;
    check("code", "扫描范围", "info", t.files + " 个文件，" + t.lines.toLocaleString("en-US") + " 行（Java " + t.java + "，Mapper " + t.xml + "，配置 " + t.config + "），用时 " + (t.ms / 1000).toFixed(1) + " 秒" + (t.truncated ? "（文件太多，只扫了前 8000 个）" : ""));
  }

  // ═════════ 可观测性 ═════════
  if (http && http.health.reachable) {
    const has = http.health.components.length > 0;
    check("observability", "健康端点返回组件明细", has ? "ok" : "warn", has ? http.health.components.length + " 个组件" : "只返回了整体状态");
    if (!has) add({ id: "obs-health-details", dim: "observability", kind: "optimize", sev: "info", source: "http", title: "健康端点没有返回组件明细", where: [{ type: "endpoint", label: http.base + (target.http.healthPath || "/actuator/health") }], evidence: ["返回内容里没有 components（数据库 / Redis / 磁盘等组件的状态）"], why: "只有一个 UP/DOWN，出问题时不知道是哪个依赖挂了，也无法做细致的健康检查。", steps: ["配置 management.endpoint.health.show-details=always（或 when-authorized）和 management.endpoint.health.show-components=always。", "管理端口只对内网开放（management.server.port），避免暴露内部信息。"], code: { lang: "properties", before: "management.endpoint.health.show-details=never", after: "management.endpoint.health.show-details=always\nmanagement.server.port=18080" }, benefit: { summary: "出问题时能直接看到是 db / redis / 磁盘中的哪一个异常，定位时间缩短，并且本检查可以覆盖更多维度。", basis: "定性收益。" } });
    const has2 = hasHttpMetrics;
    check("observability", "Actuator 指标可用", has2 ? "ok" : "warn", has2 ? Object.keys(m).length + " 项指标可读" : http.metricsNote || "没有取到指标");
    if (!has2) add({ id: "obs-no-metrics", dim: "observability", kind: "optimize", sev: "info", source: "http", title: "没有暴露 Actuator 指标（看不到 JVM / 连接池 / 线程）", where: [{ type: "endpoint", label: http.base + (target.http.metricsPath || "/actuator/metrics") }], evidence: [http.metricsNote || "指标端点没有数据"], why: "没有指标就无法判断堆、GC、线程、连接池是否健康，「资源」维度只能靠 SkyWalking 的粗略数据。", steps: ["引入 spring-boot-starter-actuator 和 micrometer（Boot 2.x 默认带）。", "配置 management.endpoints.web.exposure.include=health,info,metrics,prometheus。", "有 Prometheus / Grafana 的，接入 /actuator/prometheus，做历史趋势和告警。"], code: { lang: "properties", before: "management.endpoints.web.exposure.include=health", after: "management.endpoints.web.exposure.include=health,info,metrics,prometheus" }, benefit: { summary: "本检查的「资源」维度可以用精确数据判断堆 / GC / 连接池 / 线程，提前发现容量问题。", basis: "定性收益。" } });
  }
  if (sw && sw.serviceFound !== false) {
    const noTrace = sw.cur.cpm > 30 && !sw.errTraces.length && !sw.slowTraces.length;
    check("observability", "链路采样", noTrace ? "warn" : "ok", noTrace ? "有流量（约 " + r1(sw.cur.cpm) + " 次/分）但没有取到任何链路" : "已采集（" + sw.slowTraces.length + " 条慢链路样本）");
    if (noTrace) add({ id: "obs-no-traces", dim: "observability", sev: "warn", source: "sw", title: "有流量但取不到链路（可能采样率过低或链路没存下来）", where: [{ type: "metric", label: "SkyWalking · queryBasicTraces" }], evidence: ["吞吐约 " + r1(sw.cur.cpm) + " 次/分，最近 1 小时没有任何链路"], why: "没有链路，出了慢请求和错误就没法定位到具体调用。", steps: ["检查 Agent 的 agent.sample_n_per_3_secs 是否设成了很小的值（-1 表示全采，建议至少保证错误链路全采）。", "确认 OAP 的链路存储（ES / 数据库）正常、没有写满或写入失败。"], benefit: { summary: "恢复链路后，本检查可以给出具体的慢 SQL / 慢调用定位。", basis: "定性收益。" } });
  }
  const srcLabel = { http: "健康端点", sw: "SkyWalking", nacos: "Nacos", code: "代码目录", log: "日志（SLS）" };
  for (const k of Object.keys(srcLabel)) {
    if (src[k] && src[k].state === "fail") {
      add({ id: "obs-source-failed", dim: "observability", sev: "warn", source: "meta", title: srcLabel[k] + " 这次没取到数据：" + src[k].note, where: [{ type: "metric", label: srcLabel[k] }], evidence: [src[k].note], why: "这个数据源出错了，所以它负责的那部分检查（见各维度里标「未检查」的项）这次没有做，评分只基于其他数据源。", steps: ["到「目标管理」里点该数据源的「测试连接」，按提示修正地址 / 账号 / 权限。", "修好后重新检查。"], benefit: { summary: "恢复后这个数据源负责的检查会补上，评分更完整。", basis: "定性收益。" } });
      check("observability", srcLabel[k] + " 数据获取", "bad", src[k].note);
    }
  }
  if (sw && sw.serviceFound === false) {
    add({ id: "obs-sw-service-missing", dim: "observability", sev: "warn", source: "sw", title: "SkyWalking 里没有叫 " + sw.service + " 的服务", where: [{ type: "metric", label: "SkyWalking · " + sw.service }], evidence: [sw.similar && sw.similar.length ? "名字相近的有：" + sw.similar.join("、") : "服务列表里没有相近的名字"], why: "服务名对不上，或者这个服务没有接入 SkyWalking Agent（或最近没有流量），导致错误 / 性能 / 依赖分析都做不了。", steps: ["在 SkyWalking 页面确认这个服务的准确名称（agent.service_name），在「目标管理」里改成一致。", "没有接入的：给服务加上 -javaagent:skywalking-agent.jar，并设置 SW_AGENT_NAME。"], benefit: { summary: "接入后可以做错误、性能、慢 SQL、下游调用的细致分析。", basis: "定性收益。" } });
  }
  const covered = [["健康端点", !!http], ["SkyWalking", !!sw && sw.serviceFound !== false], ["Nacos", !!nacos], ["代码目录", !!code], ["日志（SLS）", !!logs]];
  const miss = covered.filter(x => !x[1]).map(x => x[0]);
  check("observability", "检查数据源覆盖度", miss.length >= 2 ? "warn" : "ok", covered.map(x => x[0] + (x[1] ? " ✓" : " ✗")).join("，"));
  if (miss.length >= 2) {
    const adds = { "日志（SLS）": "最近的 ERROR 异常堆栈：按异常类型聚合，给出次数、首次出现时间和对应的代码位置（错误维度）", 健康端点: "组件健康、JVM 内存 / GC / 线程 / 连接池（资源维度）", SkyWalking: "成功率、响应时间、慢端点、慢 SQL、N+1、下游调用（性能 / 错误 / 依赖维度）", Nacos: "实例健康、上下线、权重和配置风险（可用性 / 配置维度）", 代码目录: "代码和配置里的隐患，直接给出文件和行号（代码维度）" };
    add({ id: "obs-coverage", dim: "observability", kind: "optimize", sev: "info", source: "meta", title: "还有 " + miss.length + " 个数据源没有接入：" + miss.join("、"), where: miss.map(x => ({ type: "metric", label: x })), evidence: miss.map(x => x + " 能提供：" + adds[x]), why: "数据源越全，检查越细：很多结论（比如慢 SQL 对应的代码位置）需要几个数据源互相印证。", steps: ["到「目标设置」里补充对应的地址 / 目录，保存后重新检查。"], benefit: { summary: "每接入一个数据源，就多覆盖 1~3 个检查维度。", basis: "定性收益。" } });
  }

  // ═════════ 汇总 ═════════
  const dims = DIMS.map(d => {
    const list = checks[d.key];
    const real = list.filter(c => c.status !== "skip");
    const own = findings.filter(f => f.dim === d.key);
    let score = null;
    if (real.length) {
      const pen = own.reduce((a, f) => a + PENALTY[f.sev] * (f.kind === "optimize" ? 0.5 : 1), 0);
      score = Math.round(100 * Math.exp(-pen / 100)); // 问题越多扣得越慢，不会一堆问题直接掉到 0
    }
    const worst = own.slice().sort((a, b) => SEV_ORDER[a.sev] - SEV_ORDER[b.sev])[0];
    const status = score == null ? "skip" : own.some(f => f.sev === "critical") ? "bad" : score >= 90 ? "ok" : score >= 70 ? "warn" : "bad";
    const skipNote = list.find(c => c.status === "skip");
    return { key: d.key, label: d.label, weight: d.weight, hint: d.hint, score, status, checks: list, counts: { critical: own.filter(f => f.sev === "critical").length, warn: own.filter(f => f.sev === "warn").length, info: own.filter(f => f.sev === "info").length }, summary: score == null ? (skipNote ? skipNote.detail : "没有数据") : worst ? worst.title : "没有发现问题" };
  });
  let wsum = 0;
  let sum = 0;
  for (const d of dims) if (d.score != null) { wsum += d.weight; sum += d.score * d.weight; }
  let score = wsum ? Math.round(sum / wsum) : null;
  const crit = findings.filter(f => f.sev === "critical").length;
  if (score != null && crit >= 3) score = Math.min(score, 59);
  else if (score != null && crit >= 1) score = Math.min(score, 74);
  const grade = score == null ? "无数据" : score >= 90 ? "健康" : score >= 75 ? "良好" : score >= 60 ? "需关注" : "不健康";
  findings.sort((a, b) => SEV_ORDER[a.sev] - SEV_ORDER[b.sev] || (a.kind === b.kind ? 0 : a.kind === "issue" ? -1 : 1));
  const all = Object.values(checks).flat();
  const c = sw && sw.cur;
  const summary = summarize({ score, grade, dims, findings, crit, capped: score != null && crit >= 1 });
  // 只接了部分数据源时要明说：评分只基于有数据的维度，别让人以为是完整体检
  const unscored = dims.filter(d => d.score == null);
  const lackKeys = Object.keys(srcLabel).filter(k => !src[k] || src[k].state !== "ok");
  // 已经配了、但这次没连上的（网络 / VPN 抖动等）和压根没配的分开说：前者的分数不能和以前含运行数据的结果比
  const failedSrc = lackKeys.filter(k => src[k] && src[k].state === "fail").map(k => ({ key: k, label: srcLabel[k], why: String(src[k].note || "").replace(/^连不上[^：]*：?/, "") || "连不上" }));
  const lacking = lackKeys.filter(k => !(src[k] && src[k].state === "fail")).map(k => srcLabel[k]);
  const runtimeDims = ["availability", "errors", "performance", "resources", "dependencies"];
  const noRuntime = runtimeDims.every(k => dims.find(d => d.key === k).score == null);
  const partial = unscored.length
    ? {
        scored: dims.length - unscored.length,
        total: dims.length,
        unchecked: unscored.map(d => d.label),
        missing: lacking,
        failed: failedSrc,
        staticOnly: noRuntime,
        note: (noRuntime ? "本次只做了静态扫描（代码和配置），没有检查服务的运行状态。" : "本次只检查了 " + (dims.length - unscored.length) + " / " + dims.length + " 个维度。") + "评分只基于有数据的维度，不代表服务整体健康。未检查：" + unscored.map(d => d.label).join("、") +
          (failedSrc.length ? "。已配置但这次没连上：" + failedSrc.map(f => f.label + "（" + f.why + "）").join("、") + "，所以这次的分数" + (noRuntime ? "只剩代码一个维度" : "缺了这几路数据") + "，不能和之前含运行数据的检查结果比（之前高、这次低，是缺了数据，不是服务变差了）；网络 / VPN 恢复后重新检查" : "") +
          (lacking.length ? (failedSrc.length ? "；没配置：" : "；补充接入 ") + lacking.join("、") + (failedSrc.length ? "。" : " 后可以检查更多。") : "。"),
      }
    : null;
  if (partial) summary.verdict = (partial.failed.length ? "（数据源没连上，分数不完整）" : partial.staticOnly ? "（仅静态扫描）" : "（部分维度）") + summary.verdict;
  return {
    score, grade, capped: score != null && crit >= 1,
    partial,
    summary,
    dims, findings,
    counts: { critical: crit, warn: findings.filter(f => f.sev === "warn").length, info: findings.filter(f => f.sev === "info").length, optimize: findings.filter(f => f.kind === "optimize").length, passed: all.filter(x => x.status === "ok").length, checks: all.filter(x => x.status !== "skip").length, skipped: all.filter(x => x.status === "skip").length },
    facts: {
      status: http ? (http.health.reachable ? http.health.status || "UNKNOWN" : "UNREACHABLE") : null,
      healthMs: http ? median(http.health.samples) : null,
      resp: c ? c.resp : null, p99: c && c.pct ? c.pct.P99 : null, cpm: c ? c.cpm : null, sla: c ? c.sla : null,
      heapPct: hasHttpMetrics && m.heapMax > 0 && m.heapUsed != null ? Math.round((m.heapUsed / m.heapMax) * 100) : null,
      cpu: hasHttpMetrics && m.cpuProcess != null ? Math.round(m.cpuProcess * 100) : null,
      instances: nacos && nacos.serviceFound ? { total: nacos.instances.length, healthy: nacos.instances.filter(i => i.healthy && i.enabled).length } : null,
    },
  };
}

// 常见异常：为什么会这样、先查什么。没有命中的用通用说明
const EXC_HINTS = [
  [/NullPointerException/, "对象是 null 时调用了它的方法或字段。通常是上游没传、查询没查到数据、或者 Map / 配置里取不到值，代码没有判空。", ["看堆栈指向的那一行，找出哪个变量是 null（Java 14+ 的异常消息里会直接写 \"because xxx is null\"）。", "从源头确认这个值为什么会是 null：入参没传、数据库没查到、下游返回了空。", "按业务含义处理：不该为空的在入口校验并返回明确错误；可以为空的用 Optional / 默认值。"]],
  [/SQLException|DataAccessException|BadSqlGrammar|SQLSyntaxError|MyBatisSystemException|PersistenceException/, "数据库操作失败：SQL 写错、表字段对不上、连接断了或超时。", ["把堆栈里的 SQL 和报错信息（Unknown column / Table doesn't exist / Deadlock）一起看，先判断是语法 / 结构问题还是连接 / 锁问题。", "结构问题：对照最近的发布，看表结构变更有没有同步到这个环境。", "连接 / 锁问题：看慢 SQL、连接池是否耗尽、有没有长事务。"]],
  [/DuplicateKey|DataIntegrityViolation|ConstraintViolation/, "违反唯一约束或数据完整性：重复提交、并发写入同一条数据，或者字段超长 / 缺失。", ["确认冲突的唯一键是哪个字段，是业务重复提交还是并发。", "重复提交：接口做幂等（唯一请求号 / 先查后写加唯一索引兜底），捕获该异常后按「已存在」处理。", "字段超长 / 为空：入口校验，并核对表结构和实体是否一致。"]],
  [/SocketTimeout|ConnectTimeout|ReadTimeout|TimeoutException|ResourceAccessException|ConnectException|NoRouteToHost|UnknownHost|FeignException|HttpHostConnect|SocketException|ConnectionPoolTimeout/, "调用下游（HTTP / RPC / Redis / 数据库）超时或连不上。常见原因：下游变慢或不可用、没设超时、网络或域名问题、连接池耗尽。", ["先看下游自己是否健康（它的健康检查、SkyWalking 链路）。", "调用处补上连接 / 读取超时和有限次重试，并准备降级（缓存、默认值、友好提示）。", "超时集中在某个时间点的，对照发布、Nacos 配置变更和下游发布。"]],
  [/OutOfMemoryError/, "JVM 内存不够：堆太小、有对象泄漏、或一次性加载了太多数据。", ["看 GC 日志和堆使用趋势，判断是缓慢增长（泄漏）还是瞬间飙高（大查询 / 大文件）。", "加 -XX:+HeapDumpOnOutOfMemoryError，下次出现时用 MAT 分析占用最大的对象。", "查询和导出一律分页 / 流式处理，不要一次性 findAll。"]],
  [/StackOverflowError/, "方法递归太深或循环调用，栈被耗尽。", ["看堆栈里重复出现的方法，找出递归没有终止或互相调用的地方。", "加终止条件，或改成循环；检查 toString / equals / JSON 序列化是否有对象循环引用。"]],
  [/NoClassDefFoundError|ClassNotFoundException|NoSuchMethodError|LinkageError|AbstractMethodError/, "类找不到或版本不一致：依赖缺失、版本冲突、或者部署包不完整。", ["用 mvn dependency:tree 找出同一个依赖的多个版本，统一版本。", "确认部署的包和打包的是同一份，没有只更新了一部分 jar。"]],
  [/ClassCastException/, "类型转换失败：多半是泛型擦除后拿到了别的类型，或者 JSON / Map 反序列化后直接强转。", ["看堆栈指向的强转语句，打印实际类型。", "用明确的 DTO 反序列化，不要依赖 Object / Map 强转；必要时先 instanceof 判断。"]],
  [/IndexOutOfBounds|ArrayIndexOutOfBounds|StringIndexOutOfBounds|NoSuchElement/, "下标越界或集合为空时取元素。", ["取元素前先判断大小 / isEmpty；确认空集合是正常情况还是上游出了问题。"]],
  [/ConcurrentModificationException/, "遍历集合的同时在修改它（或多线程共用了非线程安全的集合）。", ["遍历时不要增删元素，改用 Iterator.remove / removeIf，或先复制再遍历。", "多线程共享的集合换成 ConcurrentHashMap / CopyOnWriteArrayList，或加锁。"]],
  [/HttpMessageNotReadable|JsonParseException|JsonMappingException|MismatchedInput|InvalidFormatException|NumberFormatException|DateTimeParseException/, "请求参数或 JSON 格式不对（多半是调用方传错了）。", ["看消息里的字段名和值，确认是调用方传错还是接口定义变了。", "入口做参数校验并返回 400 和明确提示，而不是抛 500。"]],
  [/Redis|Lettuce|JedisConnection|RedisCommandTimeout|RedisSystemException/, "Redis 连接或命令失败：超时、连接数满、主从切换或大 key 阻塞。", ["看 Redis 自身的监控（连接数、慢日志、内存）。", "客户端设置命令超时和连接池上限，缓存失败时降级读库而不是直接报错。"]],
  [/AccessDenied|AuthenticationException|UnauthorizedException|InvalidToken|JwtException|ExpiredJwt/, "鉴权失败：令牌过期、权限不足或配置不一致。", ["确认是正常的未登录 / 过期（应返回 401 / 403 而不是堆栈），还是密钥配置不一致。", "这类预期内的异常不要用 ERROR 级别记堆栈，避免淹没真正的问题。"]],
  [/IllegalArgumentException|IllegalStateException|BizException|BusinessException|ServiceException/, "业务校验或状态检查没通过。", ["确认这是预期内的业务错误还是 bug；预期内的返回明确错误码并只记 WARN，不要打完整堆栈。", "bug 则写一个能复现的用例再修。"]],
];

const CRITICAL_EXC = /OutOfMemoryError|StackOverflowError|NoClassDefFoundError|LinkageError|NoSuchMethodError/;
const ago = ms => (ms ? new Date(ms).toISOString().slice(0, 19).replace("T", " ") + "Z" : "");

/** 异常堆栈：日志里的 ERROR 堆栈和 SkyWalking 错误链路 span 里的堆栈，按根因异常 + 业务代码第一帧聚合，并定位到源码 */
function exceptionSection({ logs, sw, idx, add, check }) {
  const swOk = sw && sw.serviceFound !== false;
  const items = [];
  if (logs) for (const it of logs.items) items.push({ text: it.text, time: it.time, source: "log" });
  let traceStacks = 0;
  if (swOk) for (const t of sw.traces) for (const e of t.errors) if (e.stack) { traceStacks++; items.push({ text: e.stack, time: 0, source: "trace", ref: t.traceId }); }
  if (logs) check("errors", "最近 " + logs.windowMin + " 分钟的 ERROR 日志", logs.lines ? "warn" : "ok", logs.lines ? logs.lines + " 行" + (logs.truncated ? "（只读了最新的一部分）" : "") : "没有 ERROR 日志（查询：" + short(logs.query, 60) + "）");
  if (!logs && !traceStacks) {
    if (swOk && sw.traces.some(t => t.errors.length)) check("errors", "异常堆栈", "info", "SkyWalking 的错误链路里没有带堆栈（Agent 没记录或被截断）；接入日志（SLS）后可以做完整的堆栈分析");
    else if (swOk) check("errors", "异常堆栈", "skip", "没有接入日志，链路里也没有错误堆栈");
    return;
  }
  const mask = s => String(s).split("\n").map(maskLine).join("\n");
  const g = groupStacks(items, { top: 12, mask });
  if (logs && logs.lines > 0 && g.total === 0) {
    check("errors", "ERROR 日志里的堆栈", "warn", logs.lines + " 行 ERROR 日志里没有解析出异常堆栈");
    add({
      id: "err-log-no-stack", dim: "errors", sev: "warn", source: "log", title: "ERROR 日志都没带异常堆栈（" + logs.lines + " 行），出了错没法定位到代码",
      where: [{ type: "metric", label: "日志 · " + logs.project + "/" + logs.logstore }],
      evidence: ["最近 " + logs.windowMin + " 分钟读到 " + logs.lines + " 行 ERROR 日志，一个堆栈也没解析出来", "示例：" + short(String((logs.items[0] || {}).text || "").replace(/\s+/g, " "), 200)],
      why: "日志里只有一句话没有堆栈，看不出是哪一行代码抛的、根因是什么。常见写法是 log.error(e.getMessage()) 或 log.error(\"失败\" + e)，异常对象没有作为最后一个参数传进去。",
      steps: ["在「代码」维度里看「log.error 没有带堆栈」的命中位置，逐个改成 log.error(\"说明 {}\", id, e)。", "确认日志框架没有关闭堆栈输出（logback 的 %ex / %throwable 没被去掉，也没有用 %m%n 之外的自定义截断）。", "如果日志在采集时被拆成多行，在 Logtail 里配置多行日志的首行正则，让一个异常堆栈保持在同一条日志里。"],
      code: { lang: "java", before: "log.error(\"推送失败 \" + e.getMessage());", after: "log.error(\"推送失败 studentId={}\", studentId, e);" },
      benefit: { summary: "有堆栈后每个错误都能直接定位到代码行，排查从「猜」变成「看」；本检查也能自动聚合并给出修改建议。", basis: "定性收益。" },
    });
    return;
  }
  if (!g.total) {
    if (traceStacks) check("errors", "异常堆栈", "ok", "没有解析出异常");
    return;
  }
  const worst = g.groups[0];
  const crit = g.groups.some(x => CRITICAL_EXC.test(x.type));
  check("errors", "异常堆栈（" + g.kinds + " 类，共 " + g.total + " 次）", crit || worst.count >= 20 ? "bad" : "warn", g.groups.slice(0, 3).map(x => x.shortType + " ×" + x.count + (x.frame ? " @ " + x.frame.cls.split(".").pop() + "." + x.frame.method + (x.frame.line ? ":" + x.frame.line : "") : "")).join("；"));
  const from = [logs ? "日志" : "", traceStacks ? "链路" : ""].filter(Boolean).join(" + ");
  for (const x of g.groups.slice(0, 6)) {
    const f = x.frame;
    const loc = idx && f && f.inApp ? locateFrame(idx, f) : null;
    const where = [];
    if (loc) where.push({ type: "code", label: loc.file + ":" + loc.line, file: loc.file, line: loc.line, note: (loc.note || "抛出位置（堆栈里业务代码的第一帧）") + (loc.ambiguous ? "；有同名文件，已选包名最接近的" : ""), snippet: loc.snippet });
    else if (f) where.push({ type: "metric", label: f.cls + "." + f.method + (f.line ? ":" + f.line : ""), note: idx ? (f.inApp ? "在代码目录里没找到这个类（可能在别的模块）" : "堆栈里没有业务代码，是框架内部抛出的") : "配置「代码目录」后会直接定位到文件和行号" });
    else where.push({ type: "metric", label: x.type });
    const hint = EXC_HINTS.find(h => h[0].test(x.type) || h[0].test(x.outer || ""));
    const sev = CRITICAL_EXC.test(x.type) ? "critical" : x.count >= 3 || loc ? "warn" : "info";
    const ev = [
      "共 " + x.count + " 次（占本次读到的 " + g.total + " 个堆栈的 " + Math.round((x.count / g.total) * 100) + "%），来源：" + (x.sources.map(s => (s === "log" ? "日志" : "链路")).join("、") || from),
      x.first ? "首次出现 " + ago(x.first) + (x.last && x.last !== x.first ? "，最近一次 " + ago(x.last) : "") : "",
      x.outer ? "外层包装的是 " + shortType(x.outer) + "，真正的根因是 " + x.shortType : "",
      x.rawMessage ? "信息：" + short(x.rawMessage, 200) : "",
      f ? "业务代码第一帧：" + f.cls + "." + f.method + (f.file ? "(" + f.file + ":" + f.line + ")" : "") : "",
      x.refs.length ? "示例链路：" + x.refs.join("、") : "",
    ].filter(Boolean);
    const steps = [
      loc ? "打开 " + loc.file + ":" + loc.line + "，这是堆栈里业务代码的第一帧，异常是从这一行（或这一行调用的方法）抛出的。" : "在代码里搜索 " + (f ? f.cls.split(".").pop() + "." + f.method : x.shortType) + "，找到抛出位置。",
      ...(hint ? hint[2] : ["看示例堆栈最下面的 Caused by（根因），不要只看最外层的包装异常。", "确认这是预期内的业务错误还是 bug：预期内的返回明确的错误码并只记 WARN；bug 则写一个能复现的用例再修。"]),
      "修复后在日志平台给这个异常类型建一条告警（出现次数 > 0 或突增），再次出现时能第一时间知道。",
    ];
    add({
      id: "err-exception", dim: "errors", sev, source: x.sources.includes("log") ? "log" : "sw", cat: "异常堆栈",
      title: "异常 " + x.shortType + (x.outer ? "（外层 " + shortType(x.outer) + "）" : "") + " 出现 " + x.count + " 次" + (f ? "，位于 " + f.cls.split(".").pop() + "." + f.method : ""),
      where, evidence: ev,
      why: hint ? hint[1] : "这个异常反复出现，说明有一类请求稳定地走到了同一处失败的代码。把它修掉，错误日志和失败请求会一起减少。",
      steps,
      stack: x.stack,
      benefit: { summary: "这类异常共 " + x.count + " 次，约占读到的堆栈的 " + Math.round((x.count / g.total) * 100) + "%；修复后对应的失败请求和 ERROR 日志会消失。", basis: "按「读到的堆栈」里的占比推算（" + from + "，共 " + g.total + " 个堆栈）；假设该异常可以被修复。" },
    });
  }
  if (g.kinds > 6) check("errors", "更多异常类型", "info", "还有 " + (g.kinds - 6) + " 类异常没有逐个展开，先处理上面的几类");
}

/** 报告开头的「结论」：一句话判断、最弱的维度、最该先做的几件事、改动小收益大的优化 */
function summarize({ score, grade, dims, findings, crit, capped }) {
  const n = s => findings.filter(f => f.sev === s).length;
  const verdict = score == null ? "没有取到足够的数据，无法给出评分。" : grade === "健康" ? "整体状况良好，没有发现需要紧急处理的问题；下面的建议可以按需安排。" : grade === "良好" ? "整体可用，有几处需要在近期安排处理的问题。" : grade === "需关注" ? "存在需要尽快处理的问题，建议本周内排期。" : "存在影响可用性或稳定性的严重问题，建议立即处理。";
  const scored = dims.filter(d => d.score != null).sort((a, b) => a.score - b.score);
  const pick = f => ({ id: f.id, title: f.title, sev: f.sev, dim: f.dim, kind: f.kind, first: f.steps[0] || "", benefit: f.benefit.summary });
  const priorities = findings.filter(f => f.sev !== "info" || f.kind === "issue").slice(0, 6).map(pick);
  const quick = findings.filter(f => f.kind === "optimize" && f.sev !== "critical" && f.benefit.basis && !/^定性/.test(f.benefit.basis)).slice(0, 4).map(pick);
  return {
    headline: score == null ? "无评分" : "综合评分 " + score + "（" + grade + "）：严重 " + n("critical") + " 个、警告 " + n("warn") + " 个、建议 " + n("info") + " 个",
    verdict, capped,
    weakest: scored.slice(0, 2).map(d => ({ key: d.key, label: d.label, score: d.score })),
    priorities, quick,
  };
}

function componentFinding(c, http) {
  const n = c.name.toLowerCase();
  const adv = /db|datasource|jdbc/.test(n)
    ? { why: "数据库组件探测失败：服务连不上库（库挂了、连接池耗尽、账号密码错、网络不通），所有依赖数据库的接口都会失败。", steps: ["看组件明细里的报错；从服务所在机器直接 `telnet <库地址> <端口>` 测网络，再用客户端用同样的账号密码登录。", "查连接池是否耗尽：看「资源」里 hikaricp 的活跃数 / 排队数；数据库侧看 max_connections 是否被占满。", "确认数据库没有主从切换 / 重启，账号没有过期、IP 白名单没有变化。", "连接池配置 validation-timeout / connection-test-query，让坏连接能被剔除。"], benefit: "数据库恢复后依赖它的接口全部恢复；连接池配置合理可避免短暂抖动被放大。" }
    : /redis/.test(n)
      ? { why: "Redis 探测失败：缓存、分布式锁、会话相关的功能会失败或退化为直接查库，数据库压力会骤增。", steps: ["从服务机器 `redis-cli -h <host> -p <port> ping` 测连通和密码。", "看 Redis 是否在做主从切换、内存是否打满（`info memory`）、是否有慢命令阻塞（`slowlog get 10`，注意 KEYS）。", "客户端设置合理的连接 / 读超时和重试，Redis 故障时要有降级（直接查库 + 限流），避免缓存雪崩。"], benefit: "Redis 恢复后缓存命中率回升，数据库压力下降。" }
      : /disk/.test(n)
        ? { why: "磁盘空间低于阈值：写日志、临时文件、数据库落盘都可能失败，服务可能异常退出。", steps: ["`df -h` 找出是哪块盘；`du -sh /* | sort -rh | head` 找最大的目录（通常是日志）。", "配置日志滚动和保留（logback maxHistory / totalSizeCap），清理历史日志和过期的临时文件。", "必要时扩容磁盘，并设置 80% 的使用率告警。"], benefit: "释放空间后服务恢复正常写入，避免写满导致的故障。" }
        : /mongo|elastic|rabbit|kafka|mail|ldap|cassandra|neo4j|influx|jms/.test(n)
          ? { why: "组件 " + c.name + " 探测失败：依赖它的功能会失败或超时。", steps: ["看组件明细里的具体错误信息。", "从服务机器测试到该组件的网络连通性和账号权限。", "确认该组件本身（服务端）是否健康、有没有重启或变更。", "给调用加超时和降级，避免该组件故障拖垮整个服务。"], benefit: "组件恢复后相关功能恢复，加降级后故障影响面缩小。" }
          : { why: "自定义健康组件 " + c.name + " 报告异常。", steps: ["查看组件明细里的 details / error 字段。", "找到该组件的 HealthIndicator 实现，看它探测的是什么，从服务机器手工复现一次探测。"], benefit: "问题解决后整体健康状态恢复为 UP。" };
  const det = Object.entries(c.details || {}).map(([k, v]) => k + "=" + v).join("，");
  return { id: "avail-comp", dim: "availability", sev: "critical", source: "http", title: "依赖组件 " + c.name + " 状态是 " + c.status, where: [{ type: "endpoint", label: http.base + "/actuator/health → " + c.name }], evidence: ["状态 " + c.status, det || "组件没有返回详情"], why: adv.why, steps: adv.steps, benefit: { summary: adv.benefit, basis: "定性收益。" } };
}

/** 从 SQL 里粗略取出表名、where 列，给出索引建议 */
function sqlHints(statement) {
  const s = String(statement || "").replace(/\s+/g, " ");
  const table = (/\bfrom\s+`?"?([a-z_][\w.]*)/i.exec(s) || /\bupdate\s+`?"?([a-z_][\w.]*)/i.exec(s) || [])[1] || "";
  const wm = /\bwhere\b(.*?)(\bgroup by\b|\border by\b|\blimit\b|$)/i.exec(s);
  const eq = [];
  const range = [];
  if (wm) {
    for (const m of wm[1].matchAll(/(?:\b\w+\.)?([a-z_]\w*)\s*(=|<>|!=|>=|<=|>|<|\blike\b|\bin\b|\bis\b|\bbetween\b)/gi)) {
      const col = m[1].toLowerCase();
      if (["and", "or", "not", "null", "true", "false"].includes(col)) continue;
      const op = m[2].toLowerCase();
      const list = op === "=" || op === "in" || op === "is" ? eq : range;
      if (!eq.includes(col) && !range.includes(col)) list.push(col);
    }
  }
  const cols = [...eq, ...range].slice(0, 3);
  const t = table.split(".").pop();
  return {
    table: t,
    firstCol: cols[0] || "",
    selectStar: /\bselect\s+(\w+\.)?\*/i.test(s),
    index: t && cols.length ? "CREATE INDEX idx_" + t + "_" + cols.join("_") + " ON " + t + " (" + cols.join(", ") + ");" : "",
  };
}

function toMarkdown(rep) {
  const L = [];
  const sevName = { critical: "严重", warn: "警告", info: "建议" };
  L.push("# 服务健康检查报告：" + rep.name, "", "- 时间：" + new Date(rep.at).toISOString().replace("T", " ").slice(0, 19) + "Z", "- 综合评分：**" + (rep.score == null ? "—" : rep.score) + "（" + rep.grade + "）**" + (rep.capped ? "（存在严重问题，总分已封顶）" : ""), "- 问题：严重 " + rep.counts.critical + " · 警告 " + rep.counts.warn + " · 建议 " + rep.counts.info + "；优化点 " + rep.counts.optimize + "；通过 " + rep.counts.passed + " 项", "");
  if (rep.partial) L.push("> **注意：** " + rep.partial.note, "");
  if (rep.summary) {
    L.push("## 结论", "", rep.summary.headline + "。" + rep.summary.verdict, "");
    if (rep.summary.weakest.length) L.push("最弱的维度：" + rep.summary.weakest.map(w => w.label + " " + w.score).join("、"), "");
    if (rep.summary.priorities.length) L.push("**建议先处理**", ...rep.summary.priorities.map((p, i) => i + 1 + ". [" + sevName[p.sev] + "] " + p.title), "");
    if (rep.summary.quick.length) L.push("**改动小、收益明确的优化**", ...rep.summary.quick.map(p => "- " + p.title + "：" + p.benefit), "");
  }
  L.push("## 各维度", "", "| 维度 | 评分 | 说明 |", "|---|---|---|");
  for (const d of rep.dims) L.push("| " + d.label + " | " + (d.score == null ? "—" : d.score) + " | " + String(d.summary).replace(/\|/g, "/") + " |");
  L.push("");
  const issues = rep.findings.filter(f => f.kind === "issue");
  const opts = rep.findings.filter(f => f.kind === "optimize");
  const one = f => {
    L.push("### [" + sevName[f.sev] + "] " + f.title, "");
    if (f.conf) L.push("**把握**：" + f.conf.label + "——" + f.conf.note, "");
    if (f.where.length) L.push("**位置**", ...f.where.slice(0, 8).map(w => "- " + w.label + (w.note ? "（" + w.note + "）" : "")), "");
    if (f.evidence.length) L.push("**证据**", ...f.evidence.map(e => "- " + String(e).split("\n").join(" ")), "");
    L.push("**原因**：" + f.why, "");
    if (f.steps.length) L.push("**怎么改**", ...f.steps.map((s, i) => i + 1 + ". " + s.split("\n").join("\n   ")), "");
    if (f.stack) L.push("**示例堆栈**", "```", f.stack, "```", "");
    if (f.code) L.push("**改前**", "```" + (f.code.lang || ""), f.code.before, "```", "**改后**", "```" + (f.code.lang || ""), f.code.after, "```", "");
    L.push("**预期收益**：" + f.benefit.summary, f.benefit.basis ? "（依据：" + f.benefit.basis + "）" : "", "");
  };
  if (issues.length) { L.push("## 问题（" + issues.length + "）", ""); issues.forEach(one); }
  if (opts.length) { L.push("## 优化点（" + opts.length + "）", ""); opts.forEach(one); }
  L.push("## 检查项明细", "");
  const ckName = { ok: "通过", warn: "注意", bad: "异常", skip: "未检查", info: "信息" };
  for (const d of rep.dims) L.push("**" + d.label + "（" + (d.score == null ? "—" : d.score) + "）**", "", ...d.checks.map(c => "- [" + ckName[c.status] + "] " + c.name + (c.detail ? "：" + c.detail : "")), "");
  L.push("## 数据来源", "", ...Object.entries(rep.sources).map(([k, v]) => "- " + SRC_LABEL[k] + "：" + ({ ok: "已检查", fail: "失败", skip: "未配置" }[v.state] || v.state) + (v.info ? "（" + v.info + "）" : v.note ? "（" + v.note + "）" : "")), "");
  L.push("## 说明", "", ...NOTES.map(n => "- " + n), "");
  return L.join("\n");
}

const SRC_LABEL = { http: "健康端点 / Actuator", sw: "SkyWalking", nacos: "Nacos", code: "代码目录", log: "日志（SLS）" };
const NOTES = [
  "代码和配置检查是按行匹配的静态规则，结果是「疑似问题」，需要结合上下文判断，可能有误报，也可能漏掉不符合规则的写法。",
  "SkyWalking 数据窗口：当前对比使用最近 30 分钟与前 30 分钟；慢 / 错误链路取最近 1 小时的抽样；告警取最近 24 小时。",
  "预期收益里标「预估」的数字是按实测数据和文中写明的假设推算的，不是承诺；标「定性收益」的无法量化。",
  "本检查全程只读：只发 GET / 查询请求，只读代码目录；报告里的密码、密钥、令牌已打码。",
  "综合评分 = 各维度分数按权重加权（没有数据的维度不参与）；有严重问题时总分封顶（1 个严重最高 74 分，3 个及以上最高 59 分）。",
];

module.exports = { analyze, registryDisabled, toMarkdown, DIMS, sqlHints, maskLine, SRC_LABEL, NOTES, fmtMs, fmtPct };
