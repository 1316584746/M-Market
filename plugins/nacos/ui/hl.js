/* 配置内容的语法着色：YAML / Properties / JSON / XML(HTML) / TOML。不依赖外部库，纯前端，只改显示、不改内容。 */
(function () {
  "use strict";
  const esc = s => String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
  const sp = (c, s) => (s === "" ? "" : '<span class="t-' + c + '">' + esc(s) + "</span>");
  const MAX = 400000; // 太大的内容不着色，免得卡

  /** 实际按哪种格式着色：先看「格式」下拉，是 text / 空就按 Data ID 后缀，再不行看内容长什么样 */
  function kindOf(text, type, dataId) {
    const t = String(type || "").toLowerCase();
    if (t === "json" || t === "yaml" || t === "properties" || t === "toml") return t;
    if (t === "xml" || t === "html") return "xml";
    const m = /\.([a-z0-9]+)$/i.exec(String(dataId || ""));
    const ext = m ? m[1].toLowerCase() : "";
    if (ext === "yml" || ext === "yaml") return "yaml";
    if (ext === "json") return "json";
    if (ext === "properties" || ext === "props" || ext === "conf" || ext === "ini" || ext === "env") return "properties";
    if (ext === "xml" || ext === "html" || ext === "htm") return "xml";
    if (ext === "toml") return "toml";
    const s = String(text || "").trimStart();
    if (/^[{[]/.test(s)) return "json";
    if (/^<[?!a-z]/i.test(s)) return "xml";
    const lines = s.split("\n", 40).filter(l => l.trim() && !/^\s*[#!;]/.test(l));
    if (!lines.length) return "none";
    const yamlish = lines.filter(l => /^\s*(?:-\s+)*[^\s:=#][^:=]*:(\s|$)/.test(l)).length;
    const propish = lines.filter(l => /^\s*[^\s:=#][^=]*=/.test(l)).length;
    if (propish > yamlish) return "properties";
    return yamlish ? "yaml" : "none";
  }

  // 值：${占位符}、引号字符串、数字、true/false/null，其余当普通字符串
  const TOK = /(\$\{[^}]*\})|("(?:[^"\\]|\\.)*"|'[^']*')|((?<![\w.:/-])-?\d+(?:\.\d+)?(?![\w.:/-]))|(\b(?:true|false|null)\b|~)/g;
  function scalar(v) {
    if (/^\s*[|>][+-]?\d*\s*$/.test(v)) return sp("kw", v);
    let out = "", last = 0, m;
    TOK.lastIndex = 0;
    while ((m = TOK.exec(v))) {
      if (m.index > last) out += sp("str", v.slice(last, m.index));
      out += sp(m[1] ? "var" : m[2] ? "str" : m[3] ? "num" : "kw", m[0]);
      last = m.index + m[0].length;
    }
    return out + sp("str", v.slice(last));
  }
  /** 把行尾的 # 注释切出来（引号里的 # 不算） */
  function splitComment(s) {
    let q = "";
    for (let i = 0; i < s.length; i++) {
      const c = s[i];
      if (q) { if (c === "\\" && q === '"') i++; else if (c === q) q = ""; }
      else if (c === '"' || c === "'") { if (i === 0 || /[\s:\[{,-]/.test(s[i - 1])) q = c; }
      else if (c === "#" && (i === 0 || /\s/.test(s[i - 1]))) return [s.slice(0, i), s.slice(i)];
    }
    return [s, ""];
  }

  const YKEY = /^(\s*(?:-\s+)*)("[^"]*"|'[^']*'|[^\s:#'"-][^:#]*?|-[^\s:#][^:#]*?)(\s*:)(\s+|$)(.*)$/;
  function yamlLine(line) {
    if (/^\s*#/.test(line)) return sp("cm", line);
    if (/^(---|\.\.\.)\s*$/.test(line)) return sp("pn", line);
    const [body, cm] = splitComment(line);
    let m = YKEY.exec(body);
    if (m) return sp("pn", m[1]) + sp("key", m[2]) + sp("pn", m[3]) + m[4] + scalar(m[5]) + sp("cm", cm);
    m = /^(\s*(?:-\s+)+)(.*)$/.exec(body);
    if (m) return sp("pn", m[1]) + scalar(m[2]) + sp("cm", cm);
    return scalar(body) + sp("cm", cm);
  }
  function propLine(line, toml) {
    if (/^\s*[#!;]/.test(line)) return sp("cm", line);
    if (toml || /^\s*\[/.test(line)) { if (/^\s*\[[^\]]*\]\s*(#.*)?$/.test(line)) { const [b, c] = splitComment(line); return sp("sec", b) + sp("cm", c); } }
    const m = /^(\s*)((?:\\.|[^=:\s\\])+)(\s*[=:]\s*)(.*)$/.exec(line);
    if (!m) return scalar(line);
    if (toml) { const [b, c] = splitComment(m[4]); return m[1] + sp("key", m[2]) + sp("pn", m[3]) + scalar(b) + sp("cm", c); }
    return m[1] + sp("key", m[2]) + sp("pn", m[3]) + scalar(m[4]);
  }
  function lines(text, fn) { return text.split("\n").map(fn).join("\n"); }

  function json(text) {
    const R = /("(?:[^"\\\n]|\\.)*")(\s*:)?|(-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?)|\b(true|false|null)\b|([{}[\],])|(\/\/[^\n]*|\/\*[\s\S]*?\*\/)/g;
    let out = "", last = 0, m;
    while ((m = R.exec(text))) {
      if (m.index > last) out += esc(text.slice(last, m.index));
      if (m[1] != null) out += m[2] ? sp("key", m[1]) + sp("pn", m[2]) : sp("str", m[1]);
      else if (m[3] != null) out += sp("num", m[3]);
      else if (m[4] != null) out += sp("kw", m[4]);
      else if (m[5] != null) out += sp("pn", m[5]);
      else out += sp("cm", m[6]);
      last = m.index + m[0].length;
    }
    return out + esc(text.slice(last));
  }
  function xml(text) {
    const R = /(<!--[\s\S]*?-->)|(<!\[CDATA\[[\s\S]*?\]\]>)|(<\?[\s\S]*?\?>)|(<\/?)([\w:.-]+)((?:\s+[\w:.-]+(?:\s*=\s*(?:"[^"]*"|'[^']*'))?)*)(\s*\/?>)/g;
    let out = "", last = 0, m;
    while ((m = R.exec(text))) {
      if (m.index > last) out += plainXml(text.slice(last, m.index));
      if (m[1]) out += sp("cm", m[1]);
      else if (m[2]) out += sp("str", m[2]);
      else if (m[3]) out += sp("kw", m[3]);
      else {
        out += sp("pn", m[4]) + sp("tag", m[5]);
        let al = 0, a;
        const A = /(\s+)([\w:.-]+)(?:(\s*=\s*)("[^"]*"|'[^']*'))?/g;
        while ((a = A.exec(m[6]))) {
          out += esc(a[1]) + sp("attr", a[2]) + (a[3] ? sp("pn", a[3]) + sp("str", a[4]) : "");
          al = A.lastIndex;
        }
        out += esc(m[6].slice(al)) + sp("pn", m[7]);
      }
      last = m.index + m[0].length;
    }
    return out + plainXml(text.slice(last));
  }
  function plainXml(s) {
    let out = "", last = 0, m;
    const R = /\$\{[^}]*\}/g;
    while ((m = R.exec(s))) { out += esc(s.slice(last, m.index)) + sp("var", m[0]); last = m.index + m[0].length; }
    return out + esc(s.slice(last));
  }

  /** 内容 → 着色后的 HTML（保留换行，放进 <pre> 里用） */
  function html(text, type, dataId) {
    text = String(text == null ? "" : text).replace(/\r\n/g, "\n");
    if (text.length > MAX) return esc(text);
    try {
      const k = kindOf(text, type, dataId);
      if (k === "yaml") return lines(text, yamlLine);
      if (k === "properties") return lines(text, l => propLine(l, false));
      if (k === "toml") return lines(text, l => propLine(l, true));
      if (k === "json") return json(text);
      if (k === "xml") return xml(text);
    } catch {}
    return esc(text);
  }

  /** 深色 / 浅色主题用不同的配色：看页面背景的亮度 */
  function theme() {
    try {
      const m = /rgba?\((\d+)[ ,]+(\d+)[ ,]+(\d+)/.exec(getComputedStyle(document.body).backgroundColor);
      if (m) document.documentElement.classList.toggle("hl-light", (0.299 * m[1] + 0.587 * m[2] + 0.114 * m[3]) / 255 > 0.55);
    } catch {}
  }

  /** 把文本框叠在着色层上：文本框负责输入（文字透明），着色层负责显示颜色，两边滚动同步 */
  function bind(ta, layer, getType, getDataId) {
    const paint = () => {
      theme();
      layer.innerHTML = html(ta.value, getType && getType(), getDataId && getDataId()) + "\n";
      sync();
    };
    const sync = () => { layer.scrollTop = ta.scrollTop; layer.scrollLeft = ta.scrollLeft; };
    ta.addEventListener("input", paint);
    ta.addEventListener("scroll", sync);
    paint();
    return paint;
  }

  window.NacosHL = { html, bind, kindOf };
})();
