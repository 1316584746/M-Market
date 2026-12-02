"use strict";
/**
 * 异常堆栈的解析和聚合：日志（SLS）和 SkyWalking 链路里的异常共用。
 *   parseStacks(text)       从一段文本里取出所有 Java 异常堆栈（含 Caused by）
 *   groupStacks(items)      按「根因异常类型 + 业务代码里的第一帧」聚合，给出次数、首次 / 最近出现、示例堆栈
 * 纯函数，不读文件、不联网。
 */

// 这些包里的帧不是业务代码：定位问题时跳过，找第一个业务帧
const FRAMEWORK = /^(java|javax|jakarta|jdk|sun|com\.sun|org\.springframework|org\.apache|org\.mybatis|org\.hibernate|org\.aspectj|org\.slf4j|ch\.qos|io\.netty|io\.undertow|reactor|com\.mysql|com\.zaxxer|com\.alibaba\.(druid|nacos|dubbo|csp|fastjson)|com\.baomidou|redis\.clients|io\.lettuce|feign|com\.netflix|okhttp3|okio|org\.apache\.skywalking|net\.bytebuddy|com\.fasterxml|org\.eclipse|org\.jboss|org\.xnio|io\.micrometer|org\.postgresql|oracle|com\.google|kotlin|scala|org\.codehaus|io\.ebean|org\.quartz|com\.xxl\.job|org\.yaml|ognl|org\.objectweb|io\.reactivex|org\.junit)\./;
const GENERATED = /\$\$|\$Proxy|GeneratedMethodAccessor|GeneratedConstructorAccessor|CGLIB|\$\$Lambda|\.lambda\$|<generated>/;

const TYPE = "((?:[A-Za-z_][\\w$]*\\.)+[A-Z][\\w$]*(?:Exception|Error|Throwable))";
const HEADER = new RegExp(TYPE + "(?::\\s*(.*))?$");
const CAUSE = new RegExp("^\\s*Caused by:\\s*" + TYPE + "(?::\\s*(.*))?$");
const FRAME = /^\s*at\s+([\w$.<>\/]+?)\.([\w$<>]+)\(([^()]*)\)\s*$/;
const MORE = /^\s*\.\.\.\s*\d+\s+(common frames omitted|more)\s*$/;

/** 日志平台常把换行存成字面的 \n、\t：还原成真正的换行 */
function unescape(text) {
  let s = String(text == null ? "" : text);
  if (!/\n/.test(s) && /\\n\s*(\\t|\s)*at\s/.test(s)) s = s.replace(/(?:\\r)?\\n/g, "\n").replace(/\\t/g, "\t");
  return s.replace(/\r\n?/g, "\n");
}

function parseFrame(line) {
  const m = FRAME.exec(line);
  if (!m) return null;
  const cls = m[1];
  const where = m[3];
  const fm = /^([\w$]+\.(?:java|kt|scala|groovy)):(\d+)$/.exec(where);
  return {
    cls,
    method: m[2],
    file: fm ? fm[1] : "",
    line: fm ? Number(fm[2]) : 0,
    app: !!fm && !FRAMEWORK.test(cls + ".") && !GENERATED.test(cls + "." + m[2]),
  };
}

/** 取出文本里所有异常：每个 { type, message, frames[], causes: [{type,message,frames}], raw } */
function parseStacks(text, { max = 50 } = {}) {
  const lines = unescape(text).split("\n");
  const out = [];
  let cur = null;
  let part = null;
  const flush = () => {
    if (cur && (cur.frames.length || cur.causes.some(c => c.frames.length))) out.push(cur);
    cur = null;
    part = null;
  };
  for (let i = 0; i < lines.length && out.length < max; i++) {
    const s = lines[i];
    const fr = parseFrame(s);
    if (fr) {
      if (part) part.frames.push(fr);
      continue;
    }
    if (cur && (MORE.test(s) || /^\s*Suppressed:/.test(s))) continue;
    const c = CAUSE.exec(s);
    if (c && cur) {
      part = { type: c[1], message: (c[2] || "").trim(), frames: [] };
      cur.causes.push(part);
      continue;
    }
    // 新的异常头：下一行必须是堆栈帧，免得把普通日志里提到 Exception 的句子当成堆栈
    const h = HEADER.exec(s.trim());
    if (h && lines.slice(i + 1, i + 3).some(x => FRAME.test(x))) {
      flush();
      cur = { type: h[1], message: (h[2] || "").trim(), frames: [], causes: [], raw: [] };
      part = cur;
      continue;
    }
    if (cur && s.trim() === "") flush();
    else if (cur && !/^\s/.test(s) && !part.frames.length) cur.message += (cur.message ? " " : "") + s.trim(); // 多行 message
    else if (cur && !/^\s*(at|\.\.\.|Caused by|Suppressed)\b/.test(s)) flush();
  }
  flush();
  for (const e of out) e.raw = renderStack(e);
  return out;
}

const frameText = f => "\tat " + f.cls + "." + f.method + "(" + (f.file ? f.file + ":" + f.line : "Unknown Source") + ")";
function renderStack(e, maxFrames = 14) {
  const lines = [e.type + (e.message ? ": " + e.message : "")];
  e.frames.slice(0, maxFrames).forEach(f => lines.push(frameText(f)));
  if (e.frames.length > maxFrames) lines.push("\t... 还有 " + (e.frames.length - maxFrames) + " 帧");
  for (const c of e.causes) {
    lines.push("Caused by: " + c.type + (c.message ? ": " + c.message : ""));
    c.frames.slice(0, maxFrames).forEach(f => lines.push(frameText(f)));
    if (c.frames.length > maxFrames) lines.push("\t... 还有 " + (c.frames.length - maxFrames) + " 帧");
  }
  return lines.join("\n");
}

/** 根因：最后一个 Caused by；没有就是异常本身 */
function rootOf(e) {
  return e.causes.length ? e.causes[e.causes.length - 1] : e;
}

/** 业务代码里的第一帧；根因里没有就退到外层异常，再退到最顶上的帧 */
function appFrame(e) {
  const parts = [rootOf(e), ...e.causes.slice(0, -1).reverse(), e];
  for (const p of parts) {
    const f = p.frames.find(x => x.app);
    if (f) return { ...f, inApp: true };
  }
  const top = (rootOf(e).frames[0] || e.frames[0]) || null;
  return top ? { ...top, inApp: false } : null;
}

/** 去掉消息里会变的部分（数字、id、引号里的值），同一类错误才能归到一起 */
function normMessage(m) {
  return String(m || "")
    .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi, "?")
    .replace(/\b\d{2,}\b/g, "?")
    .replace(/'[^']{1,80}'|"[^"]{1,80}"/g, "?")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 160);
}

const shortType = t => String(t || "").split(".").pop();

/**
 * 聚合。items: [{ text, time?, source?, ref? }]（text 里可以有多个堆栈）
 * 返回按次数从多到少的分组。
 */
function groupStacks(items, { top = 20, mask = x => x } = {}) {
  const groups = new Map();
  let total = 0;
  for (const it of items) {
    for (const e of parseStacks(it.text)) {
      total++;
      const root = rootOf(e);
      const f = appFrame(e);
      const key = root.type + "@" + (f ? f.cls + "." + f.method : "?");
      let g = groups.get(key);
      if (!g) {
        g = {
          key,
          type: root.type,
          shortType: shortType(root.type),
          outer: e.causes.length ? e.type : "",
          message: normMessage(root.message || e.message),
          rawMessage: String(root.message || e.message || "").slice(0, 300),
          count: 0,
          first: it.time || 0,
          last: it.time || 0,
          frame: f,
          stack: mask(e.raw).slice(0, 3000),
          sources: new Set(),
          refs: [],
        };
        groups.set(key, g);
      }
      g.count++;
      if (it.time) {
        if (!g.first || it.time < g.first) g.first = it.time;
        if (it.time > g.last) g.last = it.time;
      }
      if (it.source) g.sources.add(it.source);
      if (it.ref && g.refs.length < 3 && !g.refs.includes(it.ref)) g.refs.push(it.ref);
    }
  }
  const list = [...groups.values()].sort((a, b) => b.count - a.count || b.last - a.last).slice(0, top);
  return { total, kinds: groups.size, groups: list.map(g => ({ ...g, sources: [...g.sources] })) };
}

module.exports = { parseStacks, groupStacks, rootOf, appFrame, normMessage, shortType, renderStack };
