"use strict";
/**
 * 代码和配置的静态检查（只读源码目录，不改任何文件）。
 * 都是「按行 + 简单括号配对」的规则，不是完整的语法分析：命中的是「疑似问题」，每一条都带文件:行号、
 * 周围几行代码、原因、修改步骤、改前改后对比和预期收益，方便你直接去核对和修改。
 * 另外提供两个定位器：把 SkyWalking 里的端点（POST:/api/x）和慢 SQL 对到具体的源码位置。
 */
const fs = require("node:fs");
const path = require("node:path");

const SKIP_DIRS = new Set(["target", "build", "out", "dist", "node_modules", ".git", ".idea", ".svn", ".gradle", ".mvn", "logs", "log", "tmp", "temp", "coverage", ".vscode"]);
const MAX_FILES = 8000;
const MAX_FILE_SIZE = 1024 * 1024;
const KEEP_HITS = 12;

// ───────── 打码 ─────────

const SECRET_KEY = "pass(?:word|wd)?|pwd|secret|token|access[-_.]?key|private[-_.]?key|credential|api[-_.]?key|auth[-_.]?key|sign[-_.]?key";
const SECRET_LINE = new RegExp('^(\\s*[-#]?\\s*"?[\\w.\\-\\[\\]]*(?:' + SECRET_KEY + ')[\\w.\\-\\[\\]]*"?\\s*[:=]\\s*)(.*?)(\\s*[,;]?\\s*)$', "i");
const SECRET_INLINE = new RegExp('("[\\w.\\-]*(?:' + SECRET_KEY + ')[\\w.\\-]*"\\s*:\\s*)("(?:[^"\\\\]|\\\\.)*"|[^,}\\s]+)', "gi");
const URL_CRED = /(\b[a-z][a-z0-9+.-]*:\/\/[^\s:/@]+:)([^\s@/]+)(@)/gi;
/** 一行文字里疑似密码 / 密钥 / 令牌的值打成 ******（报告里不会出现真正的密钥） */
const STR = '"(?:[^"\\\\]|\\\\.)*"';
// Java 里的写法：String PAY_SECRET = "xxx"; setPassword("xxx"); map.put("password", "xxx")
const JAVA_ASSIGN = new RegExp("(\\b\\w*(?:" + SECRET_KEY + ")\\w*\\s*=\\s*)" + STR, "gi");
const JAVA_SETTER = new RegExp("(\\b\\w*(?:" + SECRET_KEY + ")\\w*\\s*\\(\\s*)" + STR, "gi");
const JAVA_PUT = new RegExp('("[\\w.\\-]*(?:' + SECRET_KEY + ')[\\w.\\-]*"\\s*,\\s*)' + STR, "gi");
function maskLine(line) {
  let l = String(line).replace(URL_CRED, "$1******$3").replace(SECRET_INLINE, '$1"******"');
  l = l.replace(JAVA_ASSIGN, '$1"******"').replace(JAVA_SETTER, '$1"******"').replace(JAVA_PUT, '$1"******"');
  const m = SECRET_LINE.exec(l);
  if (m && m[2] && !/^["']?\*{6}["']?$/.test(m[2])) l = m[1] + (/^["']/.test(m[2]) ? '"******"' : "******") + m[3];
  return l;
}

// ───────── 文件上下文 ─────────

function makeFile(rel, text) {
  const ext = path.extname(rel).toLowerCase();
  const f = { rel, ext, text, lines: text.split(/\r?\n/), name: path.basename(rel), _loops: null };
  f.isJava = ext === ".java";
  f.isXml = ext === ".xml";
  f.isCfg = ext === ".yml" || ext === ".yaml" || ext === ".properties";
  f.isTest = /(^|\/)(src\/test|test)\//i.test(rel) || /Tests?\.java$/.test(rel);
  return f;
}

/**
 * 配置里把「注册到 Nacos」关掉的写法（这个服务只把 Nacos 当配置中心用，本来就不会出现在服务列表里）：
 *   properties：spring.cloud.nacos.discovery.register-enabled=false / spring.cloud.nacos.discovery.enabled=false
 *   yml：nacos → discovery → register-enabled: false（或 enabled: false），按缩进往上找到父级键
 * 返回所有命中（行 0 基、键、true / false）；明确写 true 的注册开关说明某个环境又打开了注册。
 */
function registryOff(f) {
  const out = [];
  if (!f.isCfg) return out;
  const lines = f.lines;
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i];
    if (/^\s*[#!]/.test(l)) continue;
    if (f.ext === ".properties") {
      const m = /^\s*((?:spring\.cloud\.)?nacos\.discovery\.(register-enabled|registerEnabled|enabled)|spring\.cloud\.(?:nacos\.)?discovery\.(enabled)|spring\.cloud\.service-registry\.auto-registration\.(enabled))\s*[=:]\s*(true|false)\s*$/i.exec(l);
      if (m) out.push({ line: i, key: m[1], reg: /register/i.test(m[1]) || /auto-registration/i.test(m[1]), value: m[5].toLowerCase() });
      continue;
    }
    const m = /^(\s*)(register-enabled|registerEnabled|enabled)\s*:\s*['"]?(true|false)['"]?\s*(#.*)?$/i.exec(l);
    if (!m) continue;
    // 往上按缩进找父级键，必须在 nacos / cloud 的 discovery（或 service-registry.auto-registration）下面
    const parents = [];
    let indent = m[1].length;
    for (let k = i - 1; k >= 0 && indent > 0; k--) {
      const p = /^(\s*)([\w.-]+)\s*:\s*(#.*)?$/.exec(lines[k]);
      if (p && p[1].length < indent) {
        parents.unshift(p[2].toLowerCase());
        indent = p[1].length;
      }
    }
    const under = parents.join(".");
    const value = m[3].toLowerCase();
    const isReg = /register/i.test(m[2]);
    if (/(^|\.)discovery$/.test(under) && /nacos|cloud/.test(under)) out.push({ line: i, key: under + "." + m[2], reg: isReg, value });
    else if (/service-registry\.auto-registration$/.test(under) && !isReg) out.push({ line: i, key: under + "." + m[2], reg: true, value });
  }
  return out;
}

/** 去掉字符串和注释之后数花括号，返回从 start 行开始的第一个 { 配对的 } 所在行（0 基）；找不到返回 -1 */
function blockEnd(lines, start) {
  let depth = 0;
  let seen = false;
  let inBlock = false;
  for (let i = start; i < lines.length && i < start + 2000; i++) {
    const s = lines[i];
    let inStr = "";
    for (let k = 0; k < s.length; k++) {
      const c = s[k];
      const n = s[k + 1];
      if (inBlock) {
        if (c === "*" && n === "/") { inBlock = false; k++; }
        continue;
      }
      if (inStr) {
        if (c === "\\") k++;
        else if (c === inStr) inStr = "";
        continue;
      }
      if (c === "/" && n === "/") break;
      if (c === "/" && n === "*") { inBlock = true; k++; continue; }
      if (c === '"' || c === "'") { inStr = c; continue; }
      if (c === "{") { depth++; seen = true; }
      else if (c === "}") {
        depth--;
        if (seen && depth === 0) return i;
      }
    }
  }
  return -1;
}

/** 循环体的范围：for / while（花括号块或单语句）和 .forEach( 的 lambda */
function loops(f) {
  if (f._loops) return f._loops;
  const out = [];
  f.lines.forEach((s, i) => {
    if (/^\s*(\/\/|\*)/.test(s)) return;
    if (/\b(for|while)\s*\(/.test(s) && !/^\s*}\s*while\s*\(.*\)\s*;/.test(s)) {
      const end = blockEnd(f.lines, i);
      if (end >= i) out.push({ start: i, end });
      else out.push({ start: i, end: Math.min(f.lines.length - 1, i + 1) });
    } else if (/\.forEach\s*\(/.test(s)) {
      let end = blockEnd(f.lines, i);
      if (end < i) end = i;
      out.push({ start: i, end });
    }
  });
  f._loops = out;
  return out;
}
const inLoop = (f, i) => loops(f).find(l => i > l.start && i <= l.end);

const isComment = s => /^\s*(\/\/|\*|\/\*|<!--)/.test(s);
const lineHits = (f, re, { skipComment = true } = {}) => {
  const out = [];
  f.lines.forEach((s, i) => {
    if (skipComment && isComment(s)) return;
    if (re.test(s)) out.push(i);
  });
  return out;
};

// ───────── 规则 ─────────
// find(f) → 命中的行号（0 基）数组，或 [{ line, note }]；其余字段都是给人看的说明。
// dim：code（代码）| config（配置）；kind：issue（问题）| optimize（优化点）；sev：critical | warn | info

const RULES = [
  {
    id: "empty-catch", dim: "code", kind: "issue", sev: "warn", cat: "稳定性",
    title: "异常被吞掉（空的 catch 块）",
    applies: f => f.isJava && !f.isTest,
    find(f) {
      const out = [];
      f.lines.forEach((s, i) => {
        if (!/\bcatch\s*\([^)]*\)\s*\{\s*(\}\s*)?$/.test(s) || isComment(s)) return;
        if (/\b(ignored?|expected|swallow(ed)?)\s*\)/i.test(s)) return; // 变量名已经表明是有意忽略
        if (/\}\s*$/.test(s) && /\{\s*\}/.test(s)) return out.push(i);
        const next = f.lines.slice(i + 1, i + 4).map(x => x.trim()).filter(x => x && !/^(\/\/|\/\*|\*)/.test(x));
        if (next[0] === "}") out.push(i);
      });
      return out;
    },
    why: "异常被静默吞掉后，业务看起来「成功了」，数据却可能没写进去；出了问题日志里也找不到任何线索，排查只能靠猜。",
    steps: [
      "打开命中的位置，先判断这个异常「能不能忽略」：只有明确知道忽略也安全的（比如关闭资源失败）才可以不处理。",
      "不能忽略的：至少用日志把异常和上下文打出来（要带异常对象本身，才有堆栈）：log.error(\"处理订单失败 orderId={}\", orderId, e);",
      "需要让调用方知道失败的：把异常往上抛（throw new BizException(\"…\", e)），不要返回 null 或默认值掩盖。",
      "确实可以忽略的：写一行注释说明为什么，并用 log.debug / log.warn 留个痕迹。",
    ],
    before: "try {\n    pushToCrm(student);\n} catch (Exception e) {\n}",
    after: "try {\n    pushToCrm(student);\n} catch (Exception e) {\n    log.error(\"推送 CRM 失败 studentId={}\", student.getId(), e);\n    throw new BizException(\"推送 CRM 失败\", e);\n}",
    benefit: "出问题时能从日志直接定位到原因和数据，平均排查时间从「靠猜」降到「看一眼日志」；同时避免数据悄悄丢失。",
    basis: "定性收益，无法从运行数据量化。",
  },
  {
    id: "job-loop-no-try", dim: "code", kind: "issue", sev: "warn", cat: "稳定性",
    title: "定时任务里循环处理数据，但单条出错会中断整批",
    applies: f => f.isJava && !f.isTest,
    find(f) {
      const out = [];
      f.lines.forEach((s, i) => {
        if (!/@(XxlJob|Scheduled)\b/.test(s) || isComment(s)) return;
        // 找到注解后面的方法体
        let m = i + 1;
        while (m < f.lines.length && !/\)\s*(throws [\w.,\s]+)?\{?\s*$/.test(f.lines[m]) && m < i + 6) m++;
        const end = blockEnd(f.lines, m);
        if (end < 0) return;
        for (const l of loops(f)) {
          if (l.start <= m || l.end > end) continue;
          const body = f.lines.slice(l.start, l.end + 1).join("\n");
          if (!/\btry\s*\{/.test(body) && body.split("\n").length > 3) {
            out.push({ line: l.start, note: "任务方法 " + (/(\w+)\s*\(/.exec(f.lines[m]) || [])[1] });
            break;
          }
        }
      });
      return out;
    },
    why: "循环里没有 try/catch：只要其中一条数据处理抛异常，整个循环就停了，后面的数据本轮全部不会被处理，而且任务通常只会记一条失败日志，容易被忽略（排查「为什么只处理了前 N 条」很费时间）。",
    steps: [
      "把循环体里「处理一条数据」的逻辑抽成一个方法，例如 processOne(record)。",
      "在循环里对 processOne 单独 try/catch：失败的那条记日志（带主键）、计数，然后 continue 处理下一条。",
      "循环结束后汇总：成功 N 条、失败 M 条；失败比例超过阈值（比如 10%）再让任务整体失败/告警。",
      "失败的数据要能被重试：记录到失败表，或下一轮按「未处理」条件自然再捞一次（注意要幂等）。",
    ],
    before: "for (Record r : records) {\n    service.process(r);   // 任何一条抛异常，后面全部不处理\n}",
    after: "int ok = 0, fail = 0;\nfor (Record r : records) {\n    try {\n        service.process(r);\n        ok++;\n    } catch (Exception e) {\n        fail++;\n        log.error(\"处理失败 id={}\", r.getId(), e);\n    }\n}\nlog.info(\"任务结束 成功={} 失败={}\", ok, fail);",
    benefit: "一条脏数据不再拖垮整批：本轮能处理完的数据从「出错位置之前的那些」变成「除失败那几条以外的全部」；并且失败条数可统计、可告警。",
    basis: "定性收益；影响面取决于单批数据量和出错位置。",
  },
  {
    id: "resttemplate-no-timeout", dim: "code", kind: "issue", sev: "warn", cat: "稳定性",
    title: "HTTP 客户端没有设置超时",
    applies: f => f.isJava && !f.isTest,
    find(f) {
      const t = f.text;
      const out = [];
      const hasTimeout = /setConnectTimeout|setReadTimeout|setSocketTimeout|connectTimeout\(|readTimeout\(|callTimeout\(|ConnectTimeout|RequestConfig|responseTimeout|HttpComponentsClientHttpRequestFactory|SimpleClientHttpRequestFactory|RestTemplateBuilder|setConnectionRequestTimeout/.test(t);
      if (hasTimeout) return out;
      f.lines.forEach((s, i) => {
        if (isComment(s)) return;
        if (/new\s+RestTemplate\s*\(\s*\)/.test(s) || /HttpClients\.createDefault\s*\(\)/.test(s) || /HttpClientBuilder\.create\s*\(\)/.test(s) || /\.openConnection\s*\(\)/.test(s)) out.push(i);
      });
      return out;
    },
    why: "没有超时的 HTTP 调用，对方一旦变慢或卡住，调用线程会一直等下去（JDK 默认是无限等待）。请求线程被占满之后，整个服务就「假死」，健康检查也会跟着超时。这是最常见的级联故障源头。",
    steps: [
      "给 HTTP 客户端统一设置连接超时和读超时，建议连接 1~3 秒、读取 3~10 秒（按下游接口的 P99 再留余量）。",
      "RestTemplate：用 RestTemplateBuilder 或 SimpleClientHttpRequestFactory 设置，并做成全局 Bean，不要在业务里随手 new。",
      "给重试加上限（最多 2~3 次，指数退避），且只对幂等请求重试。",
      "再配合熔断/降级（Resilience4j、Sentinel），下游持续失败时快速失败。",
    ],
    before: "RestTemplate restTemplate = new RestTemplate();   // 没有超时，对方卡住就一直等",
    after: "@Bean\npublic RestTemplate restTemplate(RestTemplateBuilder builder) {\n    return builder\n        .setConnectTimeout(Duration.ofSeconds(2))\n        .setReadTimeout(Duration.ofSeconds(5))\n        .build();\n}",
    benefit: "下游卡死时，调用最多等待 连接+读取 超时（例如 7 秒）就失败返回，不再无限占用线程；避免整个服务被一个慢下游拖到不可用。",
    basis: "定性收益；最坏等待时间由原来的「无限」变为你设置的超时总和。",
  },
  {
    id: "executors-factory", dim: "code", kind: "issue", sev: "warn", cat: "稳定性",
    title: "用 Executors 工厂方法创建线程池（队列或线程数没有上限）",
    applies: f => f.isJava && !f.isTest,
    find: f => lineHits(f, /Executors\.new(FixedThreadPool|CachedThreadPool|SingleThreadExecutor|ScheduledThreadPool|WorkStealingPool)\s*\(/),
    why: "newFixedThreadPool / newSingleThreadExecutor 的任务队列是无界的，任务堆积会把内存撑爆（OOM）；newCachedThreadPool 的线程数无上限，突发流量会创建成千上万个线程。两种情况都会让整个服务不可用。",
    steps: [
      "改用 ThreadPoolExecutor 手动指定：核心线程数、最大线程数、有界队列（如 ArrayBlockingQueue(200)）、拒绝策略。",
      "线程池要有名字（自定义 ThreadFactory），方便线程 dump 里一眼看出是谁的线程。",
      "拒绝策略选 CallerRunsPolicy（让调用方变慢形成背压）或自定义（记日志 + 降级），不要用默认的直接抛异常。",
      "线程池做成 Spring Bean 复用，不要在方法里每次 new；应用关闭时 shutdown。",
      "参数估算：CPU 密集型 ≈ 核数+1；IO 密集型 ≈ 核数 × (1 + 等待时间/计算时间)。",
    ],
    before: "ExecutorService pool = Executors.newFixedThreadPool(10);   // 队列无界",
    after: "ExecutorService pool = new ThreadPoolExecutor(\n    8, 16, 60, TimeUnit.SECONDS,\n    new ArrayBlockingQueue<>(200),\n    new ThreadFactoryBuilder().setNameFormat(\"order-pool-%d\").build(),\n    new ThreadPoolExecutor.CallerRunsPolicy());",
    benefit: "任务堆积时内存占用有上限，不再 OOM；线程数有上限，突发流量下不会线程爆炸；线程 dump 里能直接定位线程归属。",
    basis: "定性收益；防止的是最坏情况（OOM / 线程耗尽）。",
  },
  {
    id: "threadlocal-no-remove", dim: "code", kind: "issue", sev: "warn", cat: "稳定性",
    title: "ThreadLocal 用完没有 remove()",
    applies: f => f.isJava && !f.isTest,
    find(f) {
      if (/\.remove\s*\(\s*\)/.test(f.text)) return [];
      return lineHits(f, /\bThreadLocal\s*<[^;]*=\s*(new\s+ThreadLocal|ThreadLocal\.withInitial)/);
    },
    why: "Web 容器和线程池的线程是复用的：ThreadLocal 里的数据如果不清理，会残留到下一个请求（串用户数据、串租户），长期还会造成内存泄漏。",
    steps: [
      "找到所有 set 的地方，在对应的 finally 里调用 remove()；或在拦截器 afterCompletion / Filter 的 finally 里统一清理。",
      "尽量用 try { … } finally { threadLocal.remove(); } 的结构，别依赖「下次会覆盖」。",
      "使用线程池传递上下文时，改用 TransmittableThreadLocal 并包装 Runnable，同样要清理。",
    ],
    before: "private static final ThreadLocal<User> CURRENT = new ThreadLocal<>();\nCURRENT.set(user);",
    after: "try {\n    CURRENT.set(user);\n    chain.doFilter(req, resp);\n} finally {\n    CURRENT.remove();\n}",
    benefit: "避免用户数据串到别的请求（安全问题）和线程长期持有大对象导致的内存缓慢上涨。",
    basis: "定性收益。",
  },
  {
    id: "simpledateformat-static", dim: "code", kind: "issue", sev: "warn", cat: "稳定性",
    title: "SimpleDateFormat 被定义成 static / 共享字段（线程不安全）",
    applies: f => f.isJava && !f.isTest,
    find: f => lineHits(f, /\bstatic\b[^;(]*\bSimpleDateFormat\b[^;(]*=/),
    why: "SimpleDateFormat 不是线程安全的，多线程同时 format/parse 会得到错误的日期，甚至抛出莫名其妙的 NumberFormatException，并且是「偶发」问题，很难复现。",
    steps: [
      "改用线程安全的 java.time.format.DateTimeFormatter（可以放心定义成 static final）。",
      "老代码用 Date 的，可以 DateTimeFormatter + LocalDateTime/Instant 转换后再用。",
      "暂时不能改的：每次使用时 new 一个，或用 ThreadLocal<SimpleDateFormat>（记得 remove）。",
    ],
    before: "private static final SimpleDateFormat FMT = new SimpleDateFormat(\"yyyy-MM-dd HH:mm:ss\");",
    after: "private static final DateTimeFormatter FMT = DateTimeFormatter.ofPattern(\"yyyy-MM-dd HH:mm:ss\");\nString s = LocalDateTime.now().format(FMT);",
    benefit: "消除偶发的日期错乱 / 解析异常，这类问题通常只在高并发时出现，线上很难复现。",
    basis: "定性收益。",
  },
  {
    id: "log-error-no-stack", dim: "code", kind: "issue", sev: "info", cat: "可观测性",
    title: "log.error 只打了 getMessage()，没有异常堆栈",
    applies: f => f.isJava && !f.isTest,
    find(f) {
      const out = [];
      f.lines.forEach((s, i) => {
        if (isComment(s)) return;
        if (/\b(log|logger|LOG|LOGGER)\s*\.\s*error\s*\(/.test(s) && /getMessage\s*\(\s*\)/.test(s) && !/,\s*(e|ex|exception|t|throwable|err|error)\s*\)\s*;/.test(s)) out.push(i);
      });
      return out;
    },
    why: "只打 e.getMessage() 经常是 null 或一句没用的话（比如 NullPointerException 的 message 就是 null），而且没有堆栈，根本不知道是哪一行出的错。",
    steps: [
      "把异常对象作为最后一个参数传给 log.error，日志框架会自动打印完整堆栈。",
      "占位符里放业务上下文（订单号、用户 id 等），方便按 id 检索。",
    ],
    before: "log.error(\"同步失败：\" + e.getMessage());",
    after: "log.error(\"同步失败 studentId={}\", studentId, e);",
    benefit: "线上排查时能直接看到「哪个类哪一行」出的错，不用再加日志重新发版去复现。",
    basis: "定性收益。",
  },
  {
    id: "throw-lose-cause", dim: "code", kind: "issue", sev: "warn", cat: "可观测性",
    title: "重新抛异常时丢了原始异常（堆栈断了）",
    applies: f => f.isJava && !f.isTest,
    find(f) {
      const out = [];
      f.lines.forEach((s, i) => {
        if (isComment(s)) return;
        if (!/\bthrow\s+new\s+\w+(Exception|Error)\s*\(/.test(s) || !/\b(e|ex|exception|t|err|throwable)\.(getMessage|toString)\s*\(\s*\)/.test(s)) return;
        if (/,\s*(e|ex|exception|t|err|throwable)\s*\)\s*;/.test(s)) return; // 已经把原异常当 cause 传了
        out.push(i);
      });
      return out;
    },
    why: "new XxxException(e.getMessage()) 只带走了一句话，原始异常的类型和堆栈都丢了。线上日志里只能看到「包装后的异常从哪一行抛的」，看不到真正出错的那一行，排查要靠猜。",
    steps: [
      "把原始异常作为 cause 传进去：new BizException(\"说明\", e)（构造方法没有这个参数就加一个）。",
      "不要同时「打日志又抛出」，选一处：在最外层统一打日志，里面只包装并抛出。",
      "全局异常处理器（@ControllerAdvice）里用 log.error(\"...\", e) 打完整堆栈。",
    ],
    before: "} catch (Exception e) {\n    throw new BizException(\"推送失败：\" + e.getMessage());\n}",
    after: "} catch (Exception e) {\n    throw new BizException(\"推送 CRM 失败 studentId=\" + studentId, e);   // cause 保留，堆栈完整\n}",
    benefit: "日志里能看到「Caused by: 真正出错的异常和它的行号」，定位时间从「加日志重现」缩短到「看一眼堆栈」。",
    basis: "定性收益。",
  },
  {
    id: "catch-throwable", dim: "code", kind: "issue", sev: "warn", cat: "稳定性",
    title: "catch (Throwable / Error) 把 OOM、栈溢出等严重错误也吞了",
    applies: f => f.isJava && !f.isTest,
    find: f => lineHits(f, /\bcatch\s*\(\s*(final\s+)?(Throwable|Error|OutOfMemoryError|StackOverflowError)\s+\w+\s*\)/),
    why: "Throwable 包含 OutOfMemoryError、StackOverflowError 这类 JVM 已经不健康的错误。捕获后继续运行，进程会处于「半死不活」的状态（线程没了、内存不足），表现为越来越慢直到整体卡死，而且日志里往往没有线索。",
    steps: [
      "把 catch (Throwable t) 改成 catch (Exception e)，只处理业务能处理的异常。",
      "确实要兜底（比如线程池任务不能因为异常退出）：打完整堆栈并上报告警，对 OutOfMemoryError 这类不要吞，直接再抛出。",
      "JVM 参数加 -XX:+HeapDumpOnOutOfMemoryError -XX:HeapDumpPath=…，OOM 时自动留现场。",
    ],
    before: "try {\n    run();\n} catch (Throwable t) {\n    log.warn(\"ignore\");\n}",
    after: "try {\n    run();\n} catch (Exception e) {\n    log.error(\"任务执行失败 id={}\", id, e);\n}   // Error 不吞，交给 JVM / 监控处理",
    benefit: "严重错误不再被悄悄吞掉，故障能被监控及时发现，而不是拖成「慢慢变卡」。",
    basis: "定性收益。",
  },
  {
    id: "catch-return-default", dim: "code", kind: "issue", sev: "warn", cat: "稳定性",
    title: "catch 里只返回默认值（null / false / 0），异常和堆栈都没留下",
    applies: f => f.isJava && !f.isTest,
    find(f) {
      const out = [];
      f.lines.forEach((s, i) => {
        if (isComment(s) || !/\bcatch\s*\([^)]*\)\s*\{\s*$/.test(s)) return;
        let end = -1; // catch 块很短：往下找第一个以 } 开头的行
        for (let k = i + 1; k < f.lines.length && k <= i + 7; k++) if (/^\s*\}/.test(f.lines[k])) { end = k; break; }
        if (end < 0) return;
        const body = f.lines.slice(i + 1, end).join("\n");
        if (/\breturn\s+(null|false|true|0|-1|Collections\.empty\w*\(\)|new\s+\w+(<[^>]*>)?\(\))\s*;/.test(body) && !/\b(log|logger|LOG)\s*\.|throw\b|printStackTrace|Sentry|report/i.test(body)) out.push(i);
      });
      return out;
    },
    why: "出错后悄悄返回 null/false/空集合，调用方把它当成「正常的空结果」继续往下走：数据查不到、状态判断错误，却没有任何日志。问题一般是用户反馈数据不对之后才被发现，而且完全没有堆栈可查。",
    steps: [
      "在 catch 里先打日志并带上异常对象：log.error(\"查询学员失败 id={}\", id, e);",
      "判断返回默认值是否真的合理：查询类失败应该抛出业务异常让调用方知道，而不是返回空。",
      "必须返回默认值（降级）时，用 log.warn 记录「降级了」，并加监控计数，方便发现降级在持续发生。",
    ],
    before: "} catch (Exception e) {\n    return null;\n}",
    after: "} catch (Exception e) {\n    log.error(\"查询失败 id={}\", id, e);\n    throw new BizException(\"查询失败\", e);\n}",
    benefit: "错误不再变成「静默的空数据」，出问题时日志里有完整堆栈和业务 id，排查从猜测变成按线索查。",
    basis: "定性收益。",
  },
  {
    id: "log-exception-tostring", dim: "code", kind: "issue", sev: "warn", cat: "可观测性",
    title: "日志里把异常拼成字符串（e.toString() / \"\" + e），堆栈打不出来",
    applies: f => f.isJava && !f.isTest,
    find(f) {
      const out = [];
      f.lines.forEach((s, i) => {
        if (isComment(s)) return;
        if (!/\b(log|logger|LOG|LOGGER)\s*\.\s*(error|warn|info)\s*\(/.test(s)) return;
        if (/\b(e|ex|exception|t|err|throwable)\.toString\s*\(\s*\)|["']\s*\+\s*(e|ex|exception|t|err|throwable)\s*\)/.test(s) && !/,\s*(e|ex|exception|t|err|throwable)\s*\)\s*;/.test(s)) out.push(i);
      });
      return out;
    },
    why: "把异常拼进字符串，日志框架拿到的只是一段普通文字，不会打印堆栈，只有「类名: 消息」一行，看不出出错的代码位置。",
    steps: [
      "异常对象作为最后一个参数传入：log.error(\"处理失败 id={}\", id, e);（前面的占位符数量要和参数对上，最后一个多出来的异常会被当成堆栈打印）。",
      "不要再用字符串拼接异常，也不要为了排版调用 e.toString()。",
    ],
    before: "log.error(\"处理失败：\" + e.toString());",
    after: "log.error(\"处理失败 id={}\", id, e);",
    benefit: "线上日志里直接有完整堆栈（含 Caused by 链和行号），不再需要补日志重新发版。",
    basis: "定性收益。",
  },
  {
    id: "system-out", dim: "code", kind: "optimize", sev: "info", cat: "可观测性",
    title: "使用 System.out.println / printStackTrace 输出",
    applies: f => f.isJava && !f.isTest,
    find: f => lineHits(f, /\bSystem\.(out|err)\.print(ln)?\s*\(|\.printStackTrace\s*\(\s*\)/),
    why: "System.out 不走日志框架：没有级别、没有时间和线程信息、不会进入日志文件和日志平台（ELK/SLS），还是同步写，高并发时会拖慢请求。",
    steps: [
      "类上加 @Slf4j（Lombok）或 private static final Logger log = LoggerFactory.getLogger(X.class)。",
      "把 System.out.println 换成 log.info / log.debug；printStackTrace() 换成 log.error(\"说明\", e)。",
    ],
    before: "e.printStackTrace();",
    after: "log.error(\"调用支付接口失败 orderId={}\", orderId, e);",
    benefit: "日志统一进入日志平台，可检索、可告警；去掉同步控制台输出的额外开销。",
    basis: "定性收益。",
  },
  {
    id: "n-plus-one", dim: "code", kind: "optimize", sev: "warn", cat: "性能",
    title: "循环里逐条查询数据库（疑似 N+1）",
    applies: f => f.isJava && !f.isTest,
    find(f) {
      const out = [];
      const re = /\b\w*(mapper|dao|repository|repo)\w*\s*\.\s*(select|find|get|query|count|list|load|fetch)\w*\s*\(|\bDB\.find\s*\(|\.(findOne|findList|findCount|findSet|findIds)\s*\(/i;
      f.lines.forEach((s, i) => {
        if (isComment(s) || !re.test(s)) return;
        if (inLoop(f, i)) out.push(i);
      });
      return out;
    },
    why: "循环里每次迭代都查一次库：N 条数据就是 N 次数据库往返（外加 1 次主查询）。数据量一大，接口耗时就和数据量成正比，数据库连接也会被长时间占住。",
    steps: [
      "把循环里要查的 id 先收集起来：List<Long> ids = records.stream().map(Record::getUserId).collect(toList());",
      "用一次 IN 查询批量取回，再转成 Map，循环里直接从 Map 取：Map<Long, User> users = userMapper.selectByIds(ids)…toMap();",
      "ORM（Ebean/JPA/MyBatis-Plus）可以用 fetch / join / @BatchSize 一次把关联数据带出来。",
      "IN 的数量过大（>1000）时分批（每批 500）。",
      "热点且变化少的数据，加本地缓存 / Redis 缓存。",
    ],
    before: "for (Record r : records) {\n    User u = userMapper.selectById(r.getUserId());   // 每条一次查询\n    ...\n}",
    after: "Set<Long> ids = records.stream().map(Record::getUserId).collect(toSet());\nMap<Long, User> users = userMapper.selectBatchIds(ids).stream()\n    .collect(toMap(User::getId, u -> u));\nfor (Record r : records) {\n    User u = users.get(r.getUserId());\n    ...\n}",
    benefit: "数据库往返次数从 N+1 降到 2：按内网每次往返 1~5ms 估算，处理 500 条数据可以省下约 0.5~2.5 秒；数据量越大收益越大，同时减少连接占用。",
    basis: "预估：每次数据库往返按 1~5ms（内网常见值）估算，实际请以链路耗时为准。",
  },
  {
    id: "select-star", dim: "code", kind: "optimize", sev: "info", cat: "性能",
    title: "SQL 使用 select *",
    applies: f => (f.isJava || f.isXml) && !f.isTest,
    find: f => lineHits(f, /\bselect\s+\*\s+from\b/i, { skipComment: true }),
    why: "select * 会把所有列（包括大文本、不需要的列）都读出来：多占网络和内存，还让覆盖索引失效，表结构一加字段所有查询都变慢。",
    steps: [
      "把 * 换成实际需要的列名清单（MyBatis 可以用 <sql id=\"cols\"> + <include> 复用）。",
      "确认查询条件的列有索引；只查索引包含的列时可命中覆盖索引，不用回表。",
      "有大字段（text/blob）的表，列表查询绝对不要带上大字段。",
    ],
    before: "select * from student where status = #{status}",
    after: "select id, name, phone, status from student where status = #{status}",
    benefit: "减少网络传输和内存占用；宽表（几十列或含大字段）上通常能把查询耗时降低 30%~80%，并让覆盖索引有机会生效。",
    basis: "预估：收益与表宽度、是否含大字段强相关，宽表收益大，窄表收益小。",
  },
  {
    id: "like-leading-wildcard", dim: "code", kind: "optimize", sev: "warn", cat: "性能",
    title: "LIKE 以 % 开头（索引失效，全表扫描）",
    applies: f => (f.isJava || f.isXml) && !f.isTest,
    find: f => lineHits(f, /\blike\s+(concat\s*\(\s*)?['"]%|\blike\s+['"]?%\s*#\{|\blike\s+['"]?%\s*\$\{/i),
    why: "LIKE '%xxx' 无法使用 B+ 树索引，只能全表扫描。表一大（几十万行以上）这条 SQL 就会成为慢 SQL，并占住数据库 CPU。",
    steps: [
      "能改成前缀匹配的改成 LIKE 'xxx%'（可以走索引）。",
      "必须模糊匹配的：用全文索引（MySQL FULLTEXT / ngram）或交给 Elasticsearch。",
      "加上其他能走索引的过滤条件（时间范围、状态、租户），先缩小范围再做模糊匹配。",
      "限制返回条数（分页 / limit），不要一次拉全。",
    ],
    before: "where name like concat('%', #{keyword}, '%')",
    after: "-- 方案1：前缀匹配\nwhere name like concat(#{keyword}, '%')\n-- 方案2：先用时间/状态缩小范围\nwhere create_time >= #{from} and status = 1 and name like concat('%', #{keyword}, '%')",
    benefit: "走索引后，扫描行数从全表降到索引范围：百万级表上通常能从秒级降到毫秒级，同时显著降低数据库 CPU。",
    basis: "预估：量级取决于表大小；请用 EXPLAIN 对比 rows 来确认。",
  },
  {
    id: "findall-no-limit", dim: "code", kind: "optimize", sev: "warn", cat: "性能",
    title: "不带条件 / 不分页的全量查询",
    applies: f => f.isJava && !f.isTest,
    find: f => lineHits(f, /\.findAll\s*\(\s*\)|\.selectList\s*\(\s*(null|new\s+(Query|Lambda\w*)Wrapper\s*<[^>]*>\s*\(\s*\))\s*\)|\bDB\.find\s*\(\s*\w+\.class\s*\)\s*\.findList\s*\(\s*\)/),
    why: "整张表一次性读进内存：数据量增长后会变慢，严重时直接 OOM，还会长时间占用数据库连接，拖慢其他请求。",
    steps: [
      "加上业务过滤条件（状态、时间范围、租户），只查需要的数据。",
      "需要遍历大量数据的，用分页（每页 500~2000，按主键 id 游标：where id > ? order by id limit ?）循环处理。",
      "确实需要全量且变化少的（字典、配置），改成启动时加载 + 缓存，并设置刷新机制。",
    ],
    before: "List<Student> all = studentMapper.selectList(null);",
    after: "long lastId = 0;\nwhile (true) {\n    List<Student> page = studentMapper.selectAfterId(lastId, 1000);   // where id > ? order by id limit ?\n    if (page.isEmpty()) break;\n    page.forEach(this::handle);\n    lastId = page.get(page.size() - 1).getId();\n}",
    benefit: "内存占用从「整张表」降到「一页」，OOM 风险消除；数据库单次查询耗时稳定，不会随数据增长而线性变慢。",
    basis: "定性收益；表数据量越大越明显。",
  },
  {
    id: "redis-keys", dim: "code", kind: "issue", sev: "critical", cat: "稳定性",
    title: "在 Redis 上使用 KEYS 命令",
    applies: f => f.isJava && !f.isTest,
    find(f) {
      const out = [];
      f.lines.forEach((s, i) => {
        if (isComment(s)) return;
        if (/redis|jedis|lettuce|stringRedisTemplate|opsFor/i.test(s) && /\.keys\s*\(/.test(s)) out.push(i);
        else if (/["']KEYS["']|\.sendCommand\(\s*\w*\.?KEYS/i.test(s)) out.push(i);
      });
      return out;
    },
    why: "KEYS 会遍历整个 Redis 的所有 key，而 Redis 是单线程的：key 越多阻塞越久（百万 key 可能阻塞几百毫秒到数秒），期间所有请求都在排队，表现为整个系统突然卡顿甚至超时。",
    steps: [
      "把 keys(pattern) 换成 SCAN 游标迭代（每次取一小批，不会长时间阻塞）：redisTemplate.scan(ScanOptions.scanOptions().match(\"user:*\").count(500).build())。",
      "更好的做法是不用模式匹配：维护一个 Set / ZSet 记录相关 key，直接读这个集合。",
      "批量删除用 SCAN + UNLINK（异步删除），不要 KEYS + DEL。",
      "运维侧可以用 rename-command 禁用线上的 KEYS / FLUSHALL。",
    ],
    before: "Set<String> keys = redisTemplate.keys(\"user:*\");",
    after: "try (Cursor<String> c = redisTemplate.scan(\n        ScanOptions.scanOptions().match(\"user:*\").count(500).build())) {\n    while (c.hasNext()) { handle(c.next()); }\n}",
    benefit: "消除 Redis 的长时间阻塞：单次最长阻塞从「与 key 总数成正比（百万 key 可达秒级）」降到每批毫秒级，避免全站抖动。",
    basis: "预估：阻塞时长与 key 数量近似线性，请用 SLOWLOG 核对。",
  },
  {
    id: "redis-no-ttl", dim: "code", kind: "optimize", sev: "info", cat: "性能",
    title: "写 Redis 缓存没有设置过期时间",
    applies: f => f.isJava && !f.isTest,
    find: f => lineHits(f, /opsForValue\s*\(\s*\)\s*\.set\s*\(\s*[^,()]+(\([^()]*\))?[^,()]*,\s*[^,()]+(\([^()]*\))?[^,()]*\)\s*;/),
    why: "没有 TTL 的 key 永远不会过期：缓存只增不减，Redis 内存会一直涨，直到触发淘汰或 OOM；缓存里的旧数据也不会自动刷新。",
    steps: [
      "写入时带上过期时间：opsForValue().set(key, value, 30, TimeUnit.MINUTES)。",
      "同一批 key 的 TTL 加一点随机抖动（比如 ±10%），避免同一时刻集中过期造成缓存雪崩。",
      "对长期存在的数据，确认是不是真的需要放在 Redis；用 SCAN + TTL 命令排查已有的无 TTL key。",
    ],
    before: "redisTemplate.opsForValue().set(\"student:\" + id, json);",
    after: "long ttl = 1800 + ThreadLocalRandom.current().nextInt(300);   // 30 分钟 + 随机抖动\nredisTemplate.opsForValue().set(\"student:\" + id, json, ttl, TimeUnit.SECONDS);",
    benefit: "Redis 内存使用有上界，不再无限增长；缓存数据自动刷新，减少脏数据。",
    basis: "定性收益。",
  },
  {
    id: "mybatis-dollar", dim: "code", kind: "issue", sev: "warn", cat: "安全",
    title: "MyBatis 使用 ${} 拼接 SQL（有 SQL 注入风险）",
    applies: f => f.isXml && !f.isTest && /<mapper\b/.test(f.text),
    find: f => lineHits(f, /\$\{[^}]+\}/, { skipComment: true }).filter(i => !/<include\b|<property\b/.test(f.lines[i])),
    why: "${} 是字符串直接拼进 SQL，不是预编译参数。只要这个值有一部分来自用户输入，就可能被注入，导致数据泄露或被篡改。",
    steps: [
      "值（where 条件、插入的值）一律改成 #{}，由 JDBC 预编译绑定。",
      "确实要动态表名 / 列名 / order by 的，在 Java 里用白名单校验（只允许预先定义的几个值）后再传给 ${}。",
      "in 查询用 <foreach> + #{item}，不要自己拼字符串。",
    ],
    before: "select id, name from student where name = '${name}' order by ${orderBy}",
    after: "select id, name from student where name = #{name}\n<!-- orderBy 在 Java 里先校验：只允许 \"id\" / \"create_time\" -->\norder by ${orderBy}",
    benefit: "消除 SQL 注入面；也让数据库可以复用执行计划缓存，减少解析开销。",
    basis: "定性收益（安全）。请先确认该参数是否可能来自用户输入。",
  },
  {
    id: "hardcoded-secret", dim: "code", kind: "issue", sev: "warn", cat: "安全",
    title: "代码里写死了密码 / 密钥",
    applies: f => f.isJava && !f.isTest,
    find: f => lineHits(f, new RegExp('\\b\\w*(?:' + SECRET_KEY + ')\\w*\\s*=\\s*"[^"$#{}\\s]{6,}"', "i")).filter(i => {
      const s = f.lines[i];
      if (/@Value|getProperty|getenv|System\.get|""\s*\)/.test(s)) return false;
      const m = /\b(\w+)\s*=\s*"([^"]+)"/.exec(s);
      if (!m) return false;
      if (/^[A-Z][A-Z0-9_]*$/.test(m[1]) && /_(KEY|KEYS|NAME|PREFIX|HEADER|FIELD|LOCK|PARAM|TYPE)$/.test(m[1])) return false; // 只是 key 的名字
      return !/^[A-Z0-9_:.\-]+$/.test(m[2]); // 全大写的值多半是常量名，不是密钥
    }),
    why: "密钥写在源码里，会随着代码仓库被所有有读权限的人看到，且改密码必须发版。一旦代码泄露，密钥就跟着泄露。",
    steps: [
      "把密钥挪到配置中心（Nacos）或环境变量 / 密钥管理服务，代码里用 @Value(\"${xxx.secret}\") 读取。",
      "配置中心里的敏感值用加密存储（Jasypt ENC(...) 或 KMS）。",
      "已经提交过的密钥视为已泄露：立刻轮换（改密码 / 重新签发）；git 历史里的记录也要清理或作废。",
    ],
    before: "private static final String SECRET = \"******\";",
    after: "@Value(\"${pay.secret}\")\nprivate String secret;",
    benefit: "密钥可随时轮换且不用发版；代码泄露不再等于密钥泄露。",
    basis: "定性收益（安全）。报告里的密钥值已打码。",
  },
  {
    id: "static-collection", dim: "code", kind: "optimize", sev: "info", cat: "稳定性",
    title: "static 集合当缓存用，可能只增不减",
    applies: f => f.isJava && !f.isTest,
    find: f => lineHits(f, /\bstatic\s+(final\s+)?(Concurrent)?(Hash)?(Map|List|Set|ArrayList|LinkedList)\s*<[^;]*=\s*new\s/),
    why: "static 集合的生命周期和应用一样长。如果只 put/add 不清理，长期运行内存会缓慢上涨，最终频繁 Full GC 甚至 OOM（这类问题往往要跑几天才暴露）。",
    steps: [
      "确认这个集合有没有清理机制（remove / clear / 过期）。没有的话，改用带上限和过期的缓存：Caffeine.newBuilder().maximumSize(10_000).expireAfterWrite(10, MINUTES).build()。",
      "纯常量（启动后不再修改）的集合，用 Collections.unmodifiableMap / Map.of / ImmutableMap 声明，表明不会增长。",
    ],
    before: "private static final Map<String, Object> CACHE = new HashMap<>();",
    after: "private static final Cache<String, Object> CACHE = Caffeine.newBuilder()\n    .maximumSize(10_000)\n    .expireAfterWrite(10, TimeUnit.MINUTES)\n    .build();",
    benefit: "内存占用有上界，长期运行不再缓慢上涨；Full GC 次数下降。",
    basis: "定性收益；请先确认该集合是否真的会增长。",
  },
  {
    id: "raw-thread", dim: "code", kind: "optimize", sev: "info", cat: "稳定性",
    title: "直接 new Thread() 创建线程",
    applies: f => f.isJava && !f.isTest,
    find: f => lineHits(f, /\bnew\s+Thread\s*\(/),
    why: "裸线程没有数量限制、没有名字、异常不会被统一处理；在请求路径里创建会让线程数随请求量暴涨。",
    steps: [
      "改成提交到共享的线程池（见「用 Executors 工厂方法创建线程池」那条的写法）。",
      "需要异步的业务，优先用 Spring 的 @Async（配置好线程池）或消息队列。",
    ],
    before: "new Thread(() -> sync(student)).start();",
    after: "@Async(\"syncPool\")\npublic void sync(Student student) { ... }",
    benefit: "线程数可控，异常有统一处理，线程 dump 里可识别。",
    basis: "定性收益。",
  },
  // ───── 配置（application.yml / .properties 和 Nacos 里的配置）─────
  {
    id: "cfg-show-sql", dim: "config", kind: "optimize", sev: "info", cat: "性能",
    title: "开启了 SQL 控制台输出（show-sql / StdOutImpl）",
    applies: f => f.isCfg,
    find: f => lineHits(f, /show[-_]?sql\s*[:=]\s*true|log[-_]?impl\s*[:=].*StdOutImpl/i, { skipComment: true }).filter(i => !/^\s*#/.test(f.lines[i])),
    why: "每条 SQL 都同步写到标准输出，高并发下会明显拖慢请求，还会把日志盘写满；线上不需要。",
    steps: ["把 show-sql 改为 false（或删掉这一行），MyBatis 的 log-impl 改成 Slf4jImpl 并把日志级别设为 INFO。", "需要排查 SQL 时，用 SkyWalking 链路里的 db.statement，或临时只对某个包开 DEBUG。"],
    before: "spring.jpa.show-sql=true",
    after: "spring.jpa.show-sql=false",
    benefit: "去掉每条 SQL 的同步 IO，高并发下可降低接口耗时并减少日志磁盘占用。",
    basis: "定性收益；影响随 QPS 上升而变大。",
  },
  {
    id: "cfg-ddl-auto", dim: "config", kind: "issue", sev: "warn", cat: "稳定性",
    title: "ddl-auto 设置为 update / create（启动时会改表结构）",
    applies: f => f.isCfg,
    find: f => lineHits(f, /ddl[-_]?auto\s*[:=]\s*(update|create|create-drop)\b/i, { skipComment: true }).filter(i => !/^\s*#/.test(f.lines[i])),
    why: "应用启动时会自动改动数据库表结构：多实例同时启动、版本回滚、误连生产库都可能造成表被改坏甚至数据丢失（create 会直接删表重建）。",
    steps: ["线上改为 none 或 validate。", "表结构变更改用 Flyway / Liquibase 脚本，随发布流程受控执行并可回滚。"],
    before: "spring.jpa.hibernate.ddl-auto=update",
    after: "spring.jpa.hibernate.ddl-auto=validate",
    benefit: "杜绝启动时误改表结构，变更可审计、可回滚。",
    basis: "定性收益（防事故）。",
  },
  {
    id: "cfg-actuator-all", dim: "config", kind: "issue", sev: "warn", cat: "安全",
    title: "Actuator 暴露了全部端点（include: *）",
    applies: f => f.isCfg,
    find: f => lineHits(f, /exposure\.include\s*[:=]\s*['"]?\*|^\s*include\s*:\s*['"]?\*['"]?\s*$/i, { skipComment: true }).filter(i => !/^\s*#/.test(f.lines[i])),
    why: "heapdump、env、configprops、threaddump 等端点会暴露堆内存快照和配置（可能含密码）。端口如果能被外部访问，等于把服务内部直接送出去。",
    steps: ["只暴露需要的端点：management.endpoints.web.exposure.include=health,info,metrics,prometheus。", "管理端口单独设置（management.server.port）并只允许内网 / 监控系统访问；或加 Spring Security 鉴权。"],
    before: "management.endpoints.web.exposure.include=*",
    after: "management.endpoints.web.exposure.include=health,info,metrics,prometheus\nmanagement.server.port=18080",
    benefit: "关闭堆转储和配置泄露面，同时保留健康检查和指标采集能力。",
    basis: "定性收益（安全）。",
  },
  {
    id: "cfg-log-debug", dim: "config", kind: "optimize", sev: "warn", cat: "性能",
    title: "根日志级别是 DEBUG / TRACE",
    applies: f => f.isCfg,
    find: f => lineHits(f, /logging\.level\.root\s*[:=]\s*(debug|trace)\b|^\s*root\s*:\s*(debug|trace)\s*$/i, { skipComment: true }).filter(i => !/^\s*#/.test(f.lines[i])),
    why: "DEBUG/TRACE 会产生数量级更多的日志：磁盘 IO 变重、日志盘容易写满、日志平台费用上升，还可能把敏感数据打进日志。",
    steps: ["线上根级别改成 INFO（或 WARN）；只对需要排查的包临时设为 DEBUG（logging.level.com.xxx.service=DEBUG）。", "Nacos 配置可以热更新日志级别，排查完及时改回。"],
    before: "logging.level.root=DEBUG",
    after: "logging.level.root=INFO\nlogging.level.com.xxx.service=DEBUG   # 只在排查时临时开",
    benefit: "日志量通常能降低一个数量级，减少磁盘 IO 和日志存储成本，并降低敏感信息泄露风险。",
    basis: "预估：不同服务差异很大，请以日志平台的日志量对比为准。",
  },
  {
    id: "cfg-plain-password", dim: "config", kind: "issue", sev: "warn", cat: "安全",
    title: "配置里是明文密码",
    applies: f => f.isCfg,
    find: f => lineHits(f, new RegExp('^\\s*[\\w.\\-\\[\\]]*(?:pass(?:word|wd)?|pwd|secret|access[-_.]?key|secret[-_.]?key)[\\w.\\-\\[\\]]*\\s*[:=]\\s*(?![\'"]?(?:\\$|ENC\\(|\\{cipher\\}|\\*{3,}|#\\{|\\s*$))[^\\s#]{3,}', "i"), { skipComment: true }).filter(i => !/^\s*#/.test(f.lines[i])),
    why: "配置文件（尤其是进了代码仓库或 Nacos 的）里的明文密码，谁能读到配置谁就拿到了数据库 / 中间件的访问权限。",
    steps: ["用 Jasypt（ENC(...)）或云厂商 KMS 加密敏感配置，密钥通过环境变量注入，不放进配置文件。", "把密码从仓库里的 application.yml 挪走，只留 ${DB_PASSWORD} 这样的占位符，由启动环境提供。", "已经暴露过的密码视为泄露：尽快轮换。"],
    before: "spring.datasource.password=******",
    after: "spring.datasource.password=${DB_PASSWORD}",
    benefit: "配置泄露不再等于账号泄露；密码轮换不需要改代码。",
    basis: "定性收益（安全）。报告里的值已打码。",
  },
  {
    id: "cfg-hikari-default", dim: "config", kind: "optimize", sev: "info", cat: "性能",
    title: "数据源没有配置连接池大小和超时（使用默认值）",
    applies: f => f.isCfg,
    find(f) {
      if (!/datasource|hikari/i.test(f.text)) return [];
      if (/maximum[-_]?pool[-_]?size|maximumPoolSize/i.test(f.text) && /connection[-_]?timeout|connectionTimeout/i.test(f.text)) return [];
      const i = f.lines.findIndex(s => /datasource\.(url|jdbc-url)|^\s*url\s*:\s*jdbc:|^\s*datasource\s*:/i.test(s));
      return i >= 0 ? [{ line: i, note: "没有 maximum-pool-size / connection-timeout" }] : [];
    },
    why: "HikariCP 默认最大连接数是 10、获取连接超时 30 秒：并发稍高时请求会排队等连接，等满 30 秒才报错；超时太长又会让线程长时间被占住。",
    steps: [
      "显式配置：maximum-pool-size（经验值：CPU 核数 × 2 + 磁盘数，通常 10~30；不要盲目调大）、minimum-idle、connection-timeout（建议 3000ms）、max-lifetime（小于数据库的 wait_timeout，比如 25 分钟）。",
      "确保「所有实例的最大连接数之和」小于数据库 max_connections。",
      "同时打开连接池监控指标（hikaricp.connections.*），观察 active / pending。",
    ],
    before: "spring.datasource.url=jdbc:mysql://...",
    after: "spring.datasource.hikari.maximum-pool-size=20\nspring.datasource.hikari.minimum-idle=5\nspring.datasource.hikari.connection-timeout=3000\nspring.datasource.hikari.max-lifetime=1500000",
    benefit: "池满时 3 秒就快速失败（而不是等 30 秒占住线程），并且池大小与数据库容量匹配，避免连接被打满。",
    basis: "定性收益；具体数值请结合实例数和数据库上限调整。",
  },
];

const RULE_BY_ID = Object.fromEntries(RULES.map(r => [r.id, r]));

// ───────── 扫描 ─────────

function walk(dir, out, state, rel = "") {
  let ents;
  try {
    ents = fs.readdirSync(path.join(dir, rel), { withFileTypes: true });
  } catch {
    return;
  }
  for (const e of ents) {
    if (state.count >= MAX_FILES) { state.truncated = true; return; }
    const r = rel ? rel + "/" + e.name : e.name;
    if (e.isDirectory()) {
      if (SKIP_DIRS.has(e.name) || e.name.startsWith(".")) continue;
      walk(dir, out, state, r);
    } else if (/\.(java|xml|yml|yaml|properties)$/i.test(e.name)) {
      if (/(^|\/)(pom\.xml)$/i.test(r) || /\.iml$/i.test(r)) continue;
      state.count++;
      out.push(r);
    }
  }
}

function snippet(f, i) {
  const from = Math.max(0, i - 2);
  const to = Math.min(f.lines.length - 1, i + 2);
  const out = [];
  for (let k = from; k <= to; k++) out.push({ n: k + 1, t: maskLine(f.lines[k]).slice(0, 220), hit: k === i });
  return out;
}

/** 扫描目录；opts.includeTests 为 true 时连测试代码一起扫 */
async function scan(dir, opts = {}) {
  const t0 = Date.now();
  const root = path.resolve(String(dir));
  let st;
  try {
    st = fs.statSync(root);
  } catch {
    throw new Error("代码目录不存在：" + root);
  }
  if (!st.isDirectory()) throw new Error("代码目录不是文件夹：" + root);
  const rels = [];
  const state = { count: 0, truncated: false };
  walk(root, rels, state);
  const byRule = {};
  const index = { controllers: [], sqls: [], entities: [], files: new Map(), registry: [] };
  const stats = { files: 0, java: 0, xml: 0, config: 0, lines: 0, skippedBig: 0, truncated: state.truncated, root };
  let tick = 0;
  for (const rel of rels) {
    if (++tick % 40 === 0) await new Promise(r => setImmediate(r)); // 让出事件循环，界面轮询进度时不会被卡住
    let text;
    try {
      const fp = path.join(root, rel);
      if (fs.statSync(fp).size > MAX_FILE_SIZE) { stats.skippedBig++; continue; }
      text = fs.readFileSync(fp, "utf8");
    } catch {
      continue;
    }
    const f = makeFile(rel, text);
    if (f.isTest && !opts.includeTests) continue;
    if (f.isXml && !/<mapper\b/.test(text) && !f.isCfg) continue;
    stats.files++;
    stats.lines += f.lines.length;
    if (f.isJava) stats.java++;
    else if (f.isXml) stats.xml++;
    else stats.config++;
    indexFile(f, index);
    for (const off of registryOff(f)) if (index.registry.length < 12) index.registry.push({ file: rel, line: off.line + 1, key: off.key, reg: off.reg, value: off.value, snippet: snippet(f, off.line) });
    for (const r of RULES) {
      if (!r.applies(f)) continue;
      let hits;
      try {
        hits = r.find(f);
      } catch {
        continue;
      }
      for (const h of hits) {
        const line = typeof h === "number" ? h : h.line;
        const slot = (byRule[r.id] = byRule[r.id] || { count: 0, files: new Set(), items: [] });
        slot.count++;
        slot.files.add(rel);
        if (slot.items.length < KEEP_HITS) slot.items.push({ file: rel, line: line + 1, note: typeof h === "number" ? "" : h.note || "", snippet: snippet(f, line) });
      }
    }
  }
  for (const k of Object.keys(byRule)) byRule[k].files = byRule[k].files.size;
  stats.ms = Date.now() - t0;
  return { stats, byRule, index };
}

/** 对一段文本（比如 Nacos 里的配置）只跑配置类规则 */
function scanText(label, text) {
  const f = makeFile(label.replace(/[\\/:]/g, "_") + (/\.(ya?ml|properties)$/i.test(label) ? "" : ".properties"), String(text));
  const out = [];
  for (const r of RULES) {
    if (r.dim !== "config" || !r.applies(f)) continue;
    let hits = [];
    try {
      hits = r.find(f);
    } catch {
      hits = [];
    }
    for (const h of hits.slice(0, 5)) {
      const line = typeof h === "number" ? h : h.line;
      out.push({ rule: r.id, line: line + 1, note: typeof h === "number" ? "" : h.note || "", snippet: snippet(f, line) });
    }
  }
  return out;
}

// ───────── 定位器：端点、SQL ─────────

const MAPPING_RE = /@(Get|Post|Put|Delete|Patch|Request)Mapping\b\s*(\(([^)]*)\))?/;
function pathsOf(args) {
  if (!args) return [""];
  const m = /(?:value|path)\s*=\s*(\{[^}]*\}|"[^"]*")|^\s*(\{[^}]*\}|"[^"]*")/.exec(args);
  if (!m) return [""];
  const raw = m[1] || m[2];
  const out = [...raw.matchAll(/"([^"]*)"/g)].map(x => x[1]);
  return out.length ? out : [""];
}
const methodOf = (kind, args) => {
  if (kind !== "Request") return kind.toUpperCase();
  const m = /RequestMethod\.(\w+)/.exec(args || "");
  return m ? m[1] : "ANY";
};
const joinPath = (a, b) => ("/" + (a || "") + "/" + (b || "")).replace(/\/+/g, "/").replace(/\/$/, "") || "/";

function indexFile(f, index) {
  if (f.isJava) {
    if (/@(Rest)?Controller\b/.test(f.text)) {
      let classPaths = [""];
      for (let i = 0; i < f.lines.length; i++) {
        const s = f.lines[i];
        if (/\bclass\s+\w+/.test(s)) break;
        const m = MAPPING_RE.exec(s);
        if (m && m[1] === "Request") classPaths = pathsOf(m[3]);
      }
      let seenClass = false;
      f.lines.forEach((s, i) => {
        if (/\bclass\s+\w+/.test(s)) seenClass = true;
        if (!seenClass) return;
        const m = MAPPING_RE.exec(s);
        if (!m) return;
        // 方法名：往下找第一个方法声明
        let name = "";
        for (let k = i; k < Math.min(f.lines.length, i + 8); k++) {
          const mm = /\b(\w+)\s*\([^)]*\)?\s*(throws [\w.,\s]+)?\{?\s*$/.exec(f.lines[k]);
          if (mm && !/^@/.test(f.lines[k].trim())) { name = mm[1]; break; }
        }
        for (const cp of classPaths) for (const mp of pathsOf(m[3])) index.controllers.push({ method: methodOf(m[1], m[3]), path: joinPath(cp, mp), file: f.rel, line: i + 1, name });
      });
    }
    const em = /@Table\s*\(\s*name\s*=\s*"([^"]+)"/.exec(f.text);
    if (em) {
      const cm = /\bclass\s+(\w+)/.exec(f.text);
      if (cm) index.entities.push({ table: em[1].toLowerCase(), cls: cm[1], file: f.rel, line: f.lines.findIndex(x => /\bclass\s+\w+/.test(x)) + 1 });
    }
    f.lines.forEach((s, i) => {
      const m = /"\s*((select|update|delete\s+from|insert\s+into)\b[^"]{12,})/i.exec(s);
      if (m && !isComment(s)) index.sqls.push({ file: f.rel, line: i + 1, text: m[1].toLowerCase(), id: "" });
    });
  } else if (f.isXml && /<mapper\b/.test(f.text)) {
    const ns = (/<mapper[^>]*namespace\s*=\s*"([^"]+)"/.exec(f.text) || [])[1] || "";
    f.lines.forEach((s, i) => {
      const m = /<(select|insert|update|delete)\b[^>]*\bid\s*=\s*"([^"]+)"/i.exec(s);
      if (!m) return;
      let j = i;
      const end = new RegExp("</" + m[1] + ">", "i");
      while (j < f.lines.length - 1 && j < i + 120 && !end.test(f.lines[j])) j++;
      index.sqls.push({ file: f.rel, line: i + 1, text: f.lines.slice(i, j + 1).join(" ").replace(/<[^>]+>/g, " ").toLowerCase(), id: ns ? ns.split(".").pop() + "." + m[2] : m[2] });
    });
  }
  index.files.set(f.rel, f);
}

/** SkyWalking 端点名 → 控制器里的位置。端点名形如 "POST:/api/x" 或 "{POST}/api/x" */
function locateEndpoint(index, name) {
  const m = /^\{?(GET|POST|PUT|DELETE|PATCH|HEAD|OPTIONS)\}?\s*:?\s*(\/[^?\s]*)/i.exec(String(name || "").trim());
  const method = m ? m[1].toUpperCase() : "";
  const p = (m ? m[2] : String(name || "")).replace(/\/$/, "") || "/";
  if (!p.startsWith("/")) return null;
  let best = null;
  for (const c of index.controllers) {
    if (method && c.method !== "ANY" && c.method !== method) continue;
    const re = new RegExp("^(?:/[^/]+)*?" + c.path.replace(/[.*+?^${}()|[\]\\]/g, "\\$&").replace(/\\\{[^/]*?\\\}/g, "[^/]+").replace(/\/$/, "") + "$");
    if (c.path !== "/" && re.test(p) && (!best || c.path.length > best.path.length)) best = c;
  }
  return best;
}

const norm = s => String(s || "").toLowerCase().replace(/\s+/g, " ").trim();
/** 链路里的 SQL（Ebean/MyBatis 生成的）→ 源码里最像的位置：MyBatis XML / Java 里的 SQL 字符串；ORM 就找实体类 */
function locateSql(index, statement) {
  const s = norm(statement);
  const tables = [...s.matchAll(/\b(?:from|join|into|update)\s+`?([a-z_][\w.]*)`?(?:\s+(?:as\s+)?[a-z_]\w*)?/g)].map(x => x[1].split(".").pop());
  if (!tables.length) return [];
  const cols = new Set([...s.matchAll(/\b(?:[a-z]\w*\.)?([a-z_]\w*)\s*(?:=|<>|!=|>=|<=|>|<|like|in\b|is\b)/g)].map(x => x[1]).filter(c => !["and", "or", "where", "set", "on"].includes(c)));
  const scored = [];
  for (const q of index.sqls) {
    let sc = 0;
    for (const t of tables) if (new RegExp("\\b" + t + "\\b").test(q.text)) sc += 3;
    if (sc < 3) continue;
    for (const c of cols) if (q.text.includes(c)) sc += 1;
    scored.push({ ...q, score: sc });
  }
  scored.sort((a, b) => b.score - a.score);
  const out = scored.slice(0, 2).map(q => ({ kind: "sql", file: q.file, line: q.line, label: q.id || "SQL 语句", score: q.score }));
  if (out.length) return out;
  // ORM：Ebean / JPA 的 SQL 是运行时生成的，找对应实体类和它的使用处
  const ent = index.entities.find(e => tables.includes(e.table));
  if (!ent) return [];
  const uses = [];
  for (const [rel, f] of index.files) {
    if (!f.isJava || rel === ent.file) continue;
    const re = new RegExp("\\b" + ent.cls + "\\.class\\b");
    for (let i = 0; i < f.lines.length && uses.length < 4; i++) if (re.test(f.lines[i]) && /find|query|update|where|delete/i.test(f.lines[i])) uses.push({ kind: "orm", file: rel, line: i + 1, label: ent.cls + " 的查询" });
  }
  return [{ kind: "entity", file: ent.file, line: ent.line, label: "实体 " + ent.cls + "（表 " + ent.table + "）" }, ...uses];
}

/** 堆栈里的一帧（类名 + 文件名 + 行号）→ 源码里的位置。包名对得上的优先，行号超出文件就退回到方法声明处 */
function locateFrame(index, frame) {
  if (!index || !frame || !frame.file) return null;
  const pkgPath = String(frame.cls || "").split(".").slice(0, -1).join("/").replace(/\$.*$/, "");
  const cands = [];
  for (const [rel, f] of index.files) {
    if (!f.isJava && !/\.(kt|scala|groovy)$/.test(rel)) continue;
    if (rel === frame.file || rel.endsWith("/" + frame.file)) cands.push([rel, f]);
  }
  if (!cands.length) return null;
  cands.sort((a, b) => Number(pkgPath && b[0].includes(pkgPath + "/")) - Number(pkgPath && a[0].includes(pkgPath + "/")));
  const [rel, f] = cands[0];
  let line = frame.line - 1;
  let note = "";
  if (line < 0 || line >= f.lines.length) {
    const m = f.lines.findIndex(s => new RegExp("\\b" + String(frame.method).replace(/[^\w]/g, "") + "\\s*\\(").test(s) && !isComment(s));
    if (m < 0) return null;
    line = m;
    note = "行号对不上（代码可能已经改过），定位到方法 " + frame.method + "()";
  }
  return { file: rel, line: line + 1, note, snippet: snippet(f, line), exact: !note, ambiguous: cands.length > 1 };
}

module.exports = { RULES, RULE_BY_ID, scan, scanText, locateEndpoint, locateSql, locateFrame, maskLine };
