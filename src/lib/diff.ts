import hljs from "highlight.js/lib/common";

export interface DiffLine {
  kind: " " | "+" | "-";
  old?: number;
  new?: number;
  text: string;
}

export interface DiffHunk {
  oldStart: number;
  newStart: number;
  newLines: number;
  lines: DiffLine[];
}

export interface DiffFile {
  path: string;
  status: "added" | "deleted" | "renamed" | "modified";
  binary: boolean;
  add: number;
  del: number;
  hunks: DiffHunk[];
}

const HUNK = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,(\d+))? @@/;

export function parseCommit(raw: string): DiffFile[] {
  const patch = raw.slice(raw.indexOf("\0") + 1);
  const files: DiffFile[] = [];
  let file: DiffFile | null = null;
  let hunk: DiffHunk | null = null;
  let o = 0;
  let n = 0;
  for (const rawLine of patch.split("\n")) {
    const line = rawLine.replace(/\r$/, "");
    if (line.startsWith("diff --git ")) {
      file = { path: line.match(/ b\/(.*)$/)?.[1] ?? "", status: "modified", binary: false, add: 0, del: 0, hunks: [] };
      files.push(file);
      hunk = null;
      continue;
    }
    if (!file) continue;
    const head = line.match(HUNK);
    if (head) {
      o = +head[1];
      n = +head[2];
      hunk = { oldStart: o, newStart: n, newLines: head[3] === undefined ? 1 : +head[3], lines: [] };
      file.hunks.push(hunk);
      continue;
    }
    if (!hunk) {
      if (line.startsWith("new file mode")) file.status = "added";
      else if (line.startsWith("deleted file mode")) file.status = "deleted";
      else if (line.startsWith("rename from ")) file.status = "renamed";
      else if (line.startsWith("rename to ")) file.path = line.slice(10);
      else if (line.startsWith("Binary files")) file.binary = true;
      else if (line.startsWith("+++ b/")) file.path = line.slice(6).replace(/\t$/, "");
      else if (line.startsWith("--- a/") && file.status === "deleted") file.path = line.slice(6).replace(/\t$/, "");
      continue;
    }
    const kind = line[0];
    if (kind === "+") {
      hunk.lines.push({ kind, new: n++, text: line.slice(1) });
      file.add++;
    } else if (kind === "-") {
      hunk.lines.push({ kind, old: o++, text: line.slice(1) });
      file.del++;
    } else if (kind === " ") {
      hunk.lines.push({ kind, old: o++, new: n++, text: line.slice(1) });
    }
  }
  return files;
}

export function hiddenBefore(file: DiffFile, index: number) {
  const prev = file.hunks[index - 1];
  const start = prev ? prev.newStart + prev.newLines : 1;
  return { start, count: Math.max(0, file.hunks[index].newStart - start) };
}

const LANGS: Record<string, string> = {
  vue: "xml", html: "xml", svg: "xml", ts: "typescript", tsx: "typescript", mts: "typescript",
  js: "javascript", jsx: "javascript", mjs: "javascript", cjs: "javascript", rs: "rust", md: "markdown",
  py: "python", yml: "yaml", sh: "bash", ps1: "powershell",
};

export function languageOf(path: string) {
  const ext = path.slice(path.lastIndexOf(".") + 1).toLowerCase();
  const lang = LANGS[ext] ?? ext;
  return hljs.getLanguage(lang) ? lang : null;
}

const escapeHtml = (text: string) => text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

export const isSfc = (path: string) => path.toLowerCase().endsWith(".vue");

export const highlightLine = (text: string, lang: string | null) => {
  if (!lang) return escapeHtml(text);
  try {
    return hljs.highlight(text, { language: lang, ignoreIllegals: true }).value;
  } catch {
    return escapeHtml(text);
  }
};

const TAG = /<span[^>]*>|<\/span>/g;

export function highlightLines(lines: string[], lang: string | null): string[] {
  if (!lang) return lines.map(escapeHtml);
  let html: string;
  try {
    html = hljs.highlight(lines.join("\n"), { language: lang, ignoreIllegals: true }).value;
  } catch {
    return lines.map(escapeHtml);
  }
  const out: string[] = [];
  const open: string[] = [];
  for (const chunk of html.split("\n")) {
    let line = open.join("");
    let last = 0;
    for (const m of chunk.matchAll(TAG)) {
      line += chunk.slice(last, m.index) + m[0];
      last = m.index + m[0].length;
      if (m[0] === "</span>") open.pop();
      else open.push(m[0]);
    }
    out.push(line + chunk.slice(last) + "</span>".repeat(open.length));
  }
  return out;
}

const SFC_OPEN = /<(script|style|template)\b/i;

function attrLang(attrs: string, fallback: string): string {
  const m = attrs.match(/\blang\s*=\s*["']([^"']+)["']/i);
  if (!m) return fallback;
  const lang = LANGS[m[1].toLowerCase()] ?? m[1].toLowerCase();
  return hljs.getLanguage(lang) ? lang : fallback;
}

// Индекс '>' вне кавычек атрибутов, либо -1
function findTagEnd(s: string): number {
  let quote: string | null = null;
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (quote) {
      if (c === quote) quote = null;
    } else if (c === '"' || c === "'") quote = c;
    else if (c === ">") return i;
  }
  return -1;
}

// Карта секций Vue SFC по полному тексту файла: индекс = номер строки (1-based),
// значение — язык подсветки этой строки. Ханки подсвечиваются изолированно, поэтому
// без этой карты ханк из середины <script> подсвечивался бы как xml-текст (без цвета).
// Понимает многострочные открывающие теги (Prettier рвёт их по printWidth), '>' внутри
// кавычек атрибутов и html-комментарии <!-- --> верхнего уровня.
export function sfcSections(fileLines: string[]): (string | null)[] {
  const out: (string | null)[] = new Array(fileLines.length + 1).fill("xml");
  let section: string | null = null;
  let lang = "xml";
  let comment = false;
  let pending: { tag: string; attrs: string } | null = null;

  const openSection = (tag: string, attrs: string) => {
    section = tag;
    lang = tag === "script" ? attrLang(attrs, "javascript") : tag === "style" ? attrLang(attrs, "css") : "xml";
  };

  for (let i = 0; i < fileLines.length; i++) {
    const line = fileLines[i];
    if (section) {
      if (new RegExp(`</${section}\\s*>`, "i").test(line)) {
        section = null;
        lang = "xml";
      } else {
        out[i + 1] = lang;
      }
      continue;
    }
    // Выкидываем html-комментарии верхнего уровня (могут быть многострочными)
    let text = "";
    for (let p = 0; p < line.length; ) {
      if (comment) {
        const end = line.indexOf("-->", p);
        if (end < 0) break;
        comment = false;
        p = end + 3;
      } else {
        const start = line.indexOf("<!--", p);
        if (start < 0) {
          text += line.slice(p);
          break;
        }
        text += line.slice(p, start);
        comment = true;
        p = start + 4;
      }
    }
    if (pending) {
      const close = findTagEnd(text);
      if (close < 0) {
        pending.attrs += text;
        continue;
      }
      const { tag, attrs } = pending;
      pending = null;
      const full = attrs + text.slice(0, close);
      // '<' в накопленных атрибутах — признак обрыва тега (невалидный HTML), секцию не открываем
      if (!full.includes("<") && !/\/\s*$/.test(full) && !new RegExp(`</${tag}\\s*>`, "i").test(text.slice(close + 1))) openSection(tag, full);
      continue;
    }
    const m = text.match(SFC_OPEN);
    if (!m) continue;
    const tag = m[1].toLowerCase();
    const after = text.slice((m.index ?? 0) + m[0].length);
    const close = findTagEnd(after);
    if (close < 0) {
      pending = { tag, attrs: after };
      continue;
    }
    const attrs = after.slice(0, close);
    if (!/\/\s*$/.test(attrs) && !new RegExp(`</${tag}\\s*>`, "i").test(after.slice(close + 1))) openSection(tag, attrs);
  }
  return out;
}

// Язык каждой строки ханка: по карте секций (для vue), удалённые строки наследуют язык соседей.
function hunkLangs(
  lines: Pick<DiffLine, "new">[],
  lang: string | null,
  lineLang?: (newLine: number) => string | null,
): (string | null)[] {
  if (!lineLang) return lines.map(() => lang);
  const langs: (string | null)[] = lines.map((l) => (l.new !== undefined ? (lineLang(l.new) ?? lang) : null));
  for (let i = 0; i < langs.length; i++) if (langs[i] === null && i > 0) langs[i] = langs[i - 1];
  for (let i = langs.length - 1; i >= 0; i--) if (langs[i] === null) langs[i] = i + 1 < langs.length ? langs[i + 1] : lang;
  return langs.map((l) => l ?? lang);
}

// Группировка подряд идущих строк с одинаковым языком — каждая группа подсвечивается своей грамматикой.
function eachRun<T>(items: T[], langs: (string | null)[], fn: (items: T[], lang: string | null, to: number) => void) {
  let s = 0;
  while (s < items.length) {
    let e = s + 1;
    while (e < items.length && langs[e] === langs[s]) e++;
    fn(items.slice(s, e), langs[s], s);
    s = e;
  }
}

// Построчная подсветка раскрытого контекста («Показать N строк») с учётом секций vue.
export function highlightRows(
  rows: Pick<DiffLine, "new" | "text">[],
  lang: string | null,
  lineLang?: (newLine: number) => string | null,
): string[] {
  const langs = hunkLangs(rows, lang, lineLang);
  const out: string[] = new Array(rows.length);
  eachRun(rows, langs, (group, g, to) => {
    const html = highlightLines(group.map((r) => r.text), g);
    for (let k = 0; k < html.length; k++) out[to + k] = html[k];
  });
  return out;
}

// Подсветка одной группы строк ханка одним языком: отдельно «новую» и «старую» версии.
function highlightGroup(lines: Pick<DiffLine, "kind" | "text">[], lang: string | null): string[] {
  const after = lines.filter((l) => l.kind !== "-");
  const before = lines.filter((l) => l.kind !== "+");
  const a = highlightLines(after.map((l) => l.text), lang);
  const b = highlightLines(before.map((l) => l.text), lang);
  let i = 0;
  let j = 0;
  return lines.map((l) => {
    if (l.kind === "+") return a[i++];
    if (l.kind === "-") return b[j++];
    j++;
    return a[i++];
  });
}

export function highlightHunk(
  hunk: { lines: Pick<DiffLine, "kind" | "text" | "new">[] },
  lang: string | null,
  lineLang?: (newLine: number) => string | null,
): string[] {
  const langs = hunkLangs(hunk.lines, lang, lineLang);
  const out: string[] = new Array(hunk.lines.length);
  eachRun(hunk.lines, langs, (group, g, to) => {
    const html = highlightGroup(group, g);
    for (let k = 0; k < html.length; k++) out[to + k] = html[k];
  });
  return out;
}
