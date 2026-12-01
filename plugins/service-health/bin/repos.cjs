"use strict";
/**
 * 从 M-Harness 已登记的代码仓库（harness.config.json 的 repos）里找出「服务」：
 *   - 每个仓库里按 spring.application.name 找服务名（application*.yml / .properties、bootstrap*）；多模块仓库会有多个服务。
 *   - 找不到就用仓库名当服务名。
 * 只读文件；不碰 .git、构建产物和依赖目录。
 */
const fs = require("node:fs");
const path = require("node:path");
const { harnessConfig, harnessHome } = require("./rpc.cjs");

const SKIP = new Set(["node_modules", ".git", ".idea", ".vscode", "target", "build", "dist", "out", ".gradle", "__pycache__", ".svn", "logs", "vendor"]);
const CFG_RE = /^(application|bootstrap)([-_.][\w.-]+)?\.(ya?ml|properties)$/i;

/** 取 spring.application.name；${APP:default} 取默认值，纯占位符返回空 */
function appNameOf(file, text) {
  const clean = v => {
    let s = String(v || "").trim().replace(/\s+#.*$/, "").replace(/^["']|["']$/g, "").trim();
    const m = /^\$\{[^:}]+:([^}]+)\}$/.exec(s);
    if (m) s = m[1].trim();
    if (!s || /\$\{/.test(s)) return "";
    return /^[\w.\-]{1,80}$/.test(s) ? s : "";
  };
  if (/\.properties$/i.test(file)) {
    const m = /^\s*spring\.application\.name\s*[=:]\s*(.+)$/m.exec(text);
    return m ? clean(m[1]) : "";
  }
  const stack = [];
  for (const raw of text.split(/\r?\n/)) {
    if (/^\s*(#|$)/.test(raw) || /^---/.test(raw)) { if (/^---/.test(raw)) stack.length = 0; continue; }
    const m = /^(\s*)([\w.\-]+)\s*:\s*(.*)$/.exec(raw);
    if (!m) continue;
    const indent = m[1].length;
    while (stack.length && stack[stack.length - 1].indent >= indent) stack.pop();
    stack.push({ indent, key: m[2] });
    if (m[3].trim() && !m[3].trim().startsWith("#")) {
      const p = stack.map(s => s.key).join(".");
      if (p === "spring.application.name") return clean(m[3]);
    }
  }
  return "";
}

function findServices(root) {
  const out = new Map(); // name -> dir
  let visited = 0;
  const walk = (dir, depth) => {
    if (depth > 6 || visited > 4000) return;
    let ents;
    try {
      ents = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    visited++;
    for (const e of ents) {
      if (e.isFile() && CFG_RE.test(e.name)) {
        try {
          const f = path.join(dir, e.name);
          if (fs.statSync(f).size > 256 * 1024) continue;
          const name = appNameOf(e.name, fs.readFileSync(f, "utf8"));
          if (name && !out.has(name)) {
            // 模块根目录：往上找到 src/main/resources 之前的那一层
            const norm = dir.split(path.sep);
            const i = norm.lastIndexOf("src");
            out.set(name, i > 0 ? norm.slice(0, i).join(path.sep) || root : dir);
          }
        } catch {}
      }
    }
    for (const e of ents) if (e.isDirectory() && !SKIP.has(e.name) && !e.name.startsWith(".")) walk(path.join(dir, e.name), depth + 1);
  };
  walk(root, 0);
  return out;
}

let cache = null;
/** 返回 { items:[{key, service, repo, dir, detected}], skipped:[{repo, why}], source } */
function listRepoServices(force) {
  if (!force && cache && Date.now() - cache.at < 60000) return cache.value;
  const home = harnessHome();
  const cfg = harnessConfig(home);
  const repos = cfg.repos && typeof cfg.repos === "object" ? cfg.repos : {};
  const items = [];
  const skipped = [];
  for (const [name, r] of Object.entries(repos)) {
    if (!r || typeof r !== "object" || !r.path) continue;
    if (r.enabled === false || r.disabled === true) { skipped.push({ repo: name, why: "已停用" }); continue; }
    if (r.scriptRepo) { skipped.push({ repo: name, why: "脚本仓，不是业务服务" }); continue; }
    const dir = path.resolve(home || ".", String(r.path));
    let ok = false;
    try {
      ok = fs.statSync(dir).isDirectory();
    } catch {}
    if (!ok) { skipped.push({ repo: name, why: "目录不存在：" + dir }); continue; }
    const found = findServices(dir);
    if (!found.size) items.push({ key: name + "::" + name, service: name, repo: name, dir, detected: false });
    else for (const [svc, d] of found) items.push({ key: name + "::" + svc, service: svc, repo: name, dir: d, detected: true });
  }
  const value = { items, skipped, repoCount: Object.keys(repos).length, source: home ? path.join(home, "harness.config.json") : "" };
  cache = { at: Date.now(), value };
  return value;
}

module.exports = { listRepoServices, appNameOf, findServices };
