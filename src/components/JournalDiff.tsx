import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { invoke } from "@tauri-apps/api/core";
import type { WorklogEntry, WorklogProject } from "../lib/worklog";
import { entryKind, gitShow } from "../lib/worklog";
import type { DiffFile, DiffLine } from "../lib/diff";
import { hiddenBefore, highlightHunk, highlightLine, highlightRows, isSfc, languageOf, parseCommit, sfcSections } from "../lib/diff";
import { DIFF_THEMES, themeVars, type DiffTheme } from "../lib/diffThemes";
import { commitNotes, placeNotes, summaryParts, type FileSummary, type PlacedNote } from "../lib/changes";
import { useNoteTips } from "./NoteTips";
import { plural } from "../lib/plural";
import { useMenu } from "../hooks/useMenu";
import Icon from "./Icon";
import { SidePanelEmpty } from "./SidePanel";

export interface DiffTarget {
  file?: string;
  from?: number;
  to?: number;
}

export interface FileDecor {
  rowClass?: (hunk: number, line: number) => string;
  extra?: (hunk: number, line: number) => ReactNode;
  lineClass?: (line: DiffLine) => string;
  lineExtra?: (line: DiffLine) => ReactNode;
}

const MINUS = "−";
const NO_FILES: DiffFile[] = [];
export const count = (f: { add: number; del: number }) => `+${f.add} ${MINUS}${f.del}`;
const splitPath = (path: string) => {
  const i = path.lastIndexOf("/");
  return [path.slice(0, i + 1), path.slice(i + 1)];
};
export const nFiles = (n: number) => `${n} ${plural(n, ["файл", "файла", "файлов"])}`;

function findFile(files: DiffFile[], name: string) {
  const clean = name.replace(/\\/g, "/").replace(/^\.?\//, "");
  const exact = files.findIndex((f) => f.path === clean);
  return exact >= 0 ? exact : files.findIndex((f) => f.path.endsWith(`/${clean}`));
}

function Bar({ file }: { file: DiffFile }) {
  const total = file.add + file.del;
  let a = total ? Math.round((5 * file.add) / total) : 0;
  if (file.del > 0 && a === 5) a = 4;
  if (file.add > 0 && a === 0) a = 1;
  const d = file.del > 0 ? Math.min(5 - a, Math.max(1, Math.round((5 * file.del) / total))) : 0;
  return (
    <span className="flex shrink-0 gap-0.5">
      {[0, 1, 2, 3, 4].map((i) => (
        <i key={i} className={`block h-2 w-2 rounded-sm ${i < a ? "bg-accent" : i < a + d ? "df-cell-d" : "df-cell"}`} />
      ))}
    </span>
  );
}

const Row = memo(function Row({ line, html, flash, cls, extra }: { line: DiffLine; html: string; flash: boolean; cls?: string; extra?: ReactNode }) {
  return (
    <div
      className={`df-r ${line.kind === "+" ? "df-ad" : line.kind === "-" ? "df-dl" : ""} ${flash ? "df-flash" : ""} ${cls ?? ""}`}
      data-jump={flash || undefined}
    >
      <span className="df-n">{line.old}</span>
      <span className="df-n">{line.new}</span>
      <span className="df-sg">{line.kind === "+" ? "+" : line.kind === "-" ? MINUS : ""}</span>
      <span className="df-t" dangerouslySetInnerHTML={{ __html: html }} />
      {extra}
    </div>
  );
});

export function FileCard({ file, load, target, folded, onToggle, cardRef, decor, summary }: {
  file: DiffFile;
  load: () => Promise<string>;
  target: DiffTarget | null;
  folded: boolean;
  onToggle: () => void;
  cardRef: (el: HTMLElement | null) => void;
  decor?: FileDecor;
  summary?: FileSummary;
}) {
  const [shown, setShown] = useState<Record<number, { lines: DiffLine[]; html: string[] }>>({});
  const [failed, setFailed] = useState(false);
  const [body, setBody] = useState<"idle" | "grow" | null>(folded ? null : "idle");
  const [tipOpen, setTipOpen] = useState(false);
  const headRef = useRef<HTMLButtonElement>(null);
  const tipRef = useRef<HTMLDivElement>(null);
  const openTimer = useRef<number>(undefined);
  const closeTimer = useRef<number>(undefined);
  if (!folded && !body) setBody("grow");
  const contentRef = useRef<Promise<string[]> | null>(null);
  const lang = useMemo(() => languageOf(file.path), [file.path]);
  const sfc = useMemo(() => isSfc(file.path), [file.path]);
  const [sfcMap, setSfcMap] = useState<(string | null)[] | null>(null);
  const parts = useMemo(() => (summary ? summaryParts(summary.summary) : null), [summary]);

  const closeTip = useCallback(() => {
    clearTimeout(openTimer.current);
    clearTimeout(closeTimer.current);
    openTimer.current = undefined;
    closeTimer.current = undefined;
    setTipOpen(false);
  }, []);

  const scheduleOpen = () => {
    if (!parts) return;
    clearTimeout(closeTimer.current);
    if (tipOpen) return;
    clearTimeout(openTimer.current);
    openTimer.current = window.setTimeout(() => setTipOpen(true), 220);
  };

  const scheduleClose = () => {
    clearTimeout(openTimer.current);
    openTimer.current = undefined;
    clearTimeout(closeTimer.current);
    closeTimer.current = window.setTimeout(() => setTipOpen(false), 180);
  };

  useEffect(() => () => {
    clearTimeout(openTimer.current);
    clearTimeout(closeTimer.current);
  }, []);

  useEffect(() => {
    if (folded || !summary) closeTip();
  }, [folded, summary, closeTip]);

  const placeTip = useCallback(() => {
    const head = headRef.current;
    const card = tipRef.current;
    if (!head || !card) return;
    const rect = head.getBoundingClientRect();
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    const width = Math.min(510, vw - 32);
    card.style.width = `${width}px`;
    card.style.maxHeight = "none";
    const full = card.scrollHeight;
    const below = vh - rect.bottom - 16;
    const above = rect.top - 16;
    const down = full <= below || (full > above && below >= above);
    const maxH = Math.max(160, Math.min(430, down ? below : above));
    const h = Math.min(full, maxH);
    const rawTop = down ? rect.bottom + 8 : rect.top - 8 - h;
    const top = Math.min(Math.max(8, rawTop), vh - 8 - h);
    const left = Math.min(Math.max(8, rect.left), vw - width - 8);
    card.style.maxHeight = `${maxH}px`;
    card.style.top = `${top}px`;
    card.style.left = `${left}px`;
  }, []);

  useLayoutEffect(() => {
    if (tipOpen) placeTip();
  }, [tipOpen, placeTip, parts]);

  useEffect(() => {
    if (!tipOpen) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") closeTip();
    };
    const onDown = (event: PointerEvent) => {
      const target = event.target as Node;
      if (tipRef.current?.contains(target) || headRef.current?.contains(target)) return;
      closeTip();
    };
    const scroller = headRef.current?.closest(".welcome-sheet");
    const onScroll = () => closeTip();
    window.addEventListener("keydown", onKey, true);
    window.addEventListener("pointerdown", onDown);
    window.addEventListener("resize", placeTip);
    scroller?.addEventListener("scroll", onScroll, { passive: true });
    return () => {
      window.removeEventListener("keydown", onKey, true);
      window.removeEventListener("pointerdown", onDown);
      window.removeEventListener("resize", placeTip);
      scroller?.removeEventListener("scroll", onScroll);
    };
  }, [tipOpen, closeTip, placeTip]);

  // Для vue-файлов заранее строим карту секций (<template>/<script>/<style>) по полному тексту,
  // иначе ханки из середины <script> подсвечивались бы как xml и оставались серыми.
  useEffect(() => {
    if (!sfc || !body || sfcMap) return;
    let alive = true;
    contentRef.current ??= load().then((text) => text.split("\n"));
    contentRef.current.then(
      (lines) => alive && setSfcMap((prev) => prev ?? sfcSections(lines)),
      () => {},
    );
    return () => {
      alive = false;
    };
  }, [sfc, body, sfcMap, load]);

  const lineLang = useMemo(() => (sfcMap ? (n: number) => sfcMap[n] ?? null : undefined), [sfcMap]);
  const hunkHtml = useMemo(() => file.hunks.map((hunk) => highlightHunk(hunk, lang, lineLang)), [file, lang, lineLang]);
  const [dir, name] = splitPath(file.path);
  const inRange = (n?: number) => !!target && n !== undefined && n >= (target.from ?? 0) && n <= (target.to ?? target.from ?? 0);

  const expand = (index: number) => {
    const { start, count: n } = hiddenBefore(file, index);
    const offset = file.hunks[index].oldStart - file.hunks[index].newStart;
    contentRef.current ??= load().then((text) => text.split("\n"));
    contentRef.current
      .then((lines) => {
        const rows = lines.slice(start - 1, start - 1 + n).map((text, i): DiffLine => ({
          kind: " ",
          old: start + i + offset,
          new: start + i,
          text: text.replace(/\r$/, ""),
        }));
        const map = sfc ? sfcSections(lines) : null;
        if (map) setSfcMap((prev) => prev ?? map);
        const ll = map ? (n: number) => map[n] ?? null : lineLang;
        setFailed(false);
        setShown((prev) => ({ ...prev, [index]: { lines: rows, html: highlightRows(rows, lang, ll) } }));
      })
      .catch(() => {
        contentRef.current = null;
        setFailed(true);
      });
  };

  return (
    <>
    <section ref={cardRef} className="df-card flex min-w-0 scroll-mt-2 flex-col rounded-[20px]">
      <div className="df-stick sticky top-0 z-[2]">
        <button
          ref={headRef}
          type="button"
          onClick={() => {
            closeTip();
            onToggle();
          }}
          aria-expanded={!folded}
          data-shut={(folded && !body) || undefined}
          title={summary ? undefined : file.path}
          className={`df-fh flex min-h-11 w-full min-w-0 items-center gap-3 px-4 text-left
            focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-accent
            ${folded && !body ? "rounded-[19px]" : "rounded-t-[19px]"}`}
        >
          <Icon name="chevron" className={`df-muted -ml-1 h-3.5 w-3.5 shrink-0 transition-transform duration-200 ease-trail ${folded ? "" : "rotate-90"}`} />
          <span className="flex min-w-0 flex-1 font-mono text-[13px]">
            <span className="df-muted min-w-0 truncate">{dir}</span>
            <b
              className={`shrink-0 font-bold${summary ? " df-name-sum" : ""}`}
              onPointerEnter={summary ? scheduleOpen : undefined}
              onPointerLeave={summary ? scheduleClose : undefined}
            >
              {name}
            </b>
          </span>
          <span className="df-muted shrink-0 whitespace-nowrap font-mono text-xs">{count(file)}</span>
          <Bar file={file} />
        </button>
      </div>
      {body && (
      <div
        data-folded={folded || undefined}
        data-grow={body === "grow" || undefined}
        onTransitionEnd={(e) => {
          if (folded && e.target === e.currentTarget) setBody(null);
        }}
        className="df-body grid"
      >
      <div inert={folded} className="min-h-0 overflow-hidden">
      {file.binary || file.hunks.length === 0 ? (
        <div className="df-muted px-4 py-3 text-[13px]">
          {file.binary
            ? "Двоичный файл — изменения не показываются"
            : file.status === "renamed" ? "Файл переименован без правок" : "Строки не менялись"}
        </div>
      ) : (
        <div className="df-scroll overflow-x-auto rounded-b-[19px]">
          <div className="w-max min-w-full py-1.5">
            {file.hunks.map((hunk, i) => {
              const hidden = hiddenBefore(file, i).count;
              return (
                <div key={i}>
                  {shown[i]
                    ? shown[i].lines.map((line, k) => (
                      <Row
                        key={`x${k}`}
                        line={line}
                        html={shown[i].html[k]}
                        flash={false}
                        cls={decor?.lineClass?.(line)}
                        extra={decor?.lineExtra?.(line)}
                      />
                    ))
                    : hidden > 0 && (
                      <div className="flex h-11 items-center pl-[60px] pr-4">
                        <button
                          type="button"
                          onClick={() => expand(i)}
                          className="df-ex inline-flex h-7 items-center gap-1.5 whitespace-nowrap rounded-full pl-2.5 pr-3
                            text-[12.5px] font-medium transition duration-200 ease-trail active:scale-[.96] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
                        >
                          <Icon name="chevron" className="h-3.5 w-3.5 -rotate-90" />
                          {failed ? "Файл не прочитан — повторить" : `Показать ${hidden} ${plural(hidden, ["строку", "строки", "строк"])}`}
                        </button>
                      </div>
                    )}
                  {hunk.lines.map((line, k) => (
                    <Row
                      key={k}
                      line={line}
                      html={hunkHtml[i][k]}
                      flash={line.kind !== "-" && inRange(line.new)}
                      cls={decor?.rowClass?.(i, k)}
                      extra={decor?.extra?.(i, k)}
                    />
                  ))}
                </div>
              );
            })}
          </div>
        </div>
      )}
      </div>
      </div>
      )}
    </section>
    {tipOpen && parts && summary && createPortal(
      <div
        ref={tipRef}
        className="ch-fs"
        role="dialog"
        aria-label={summary.title}
        onPointerEnter={() => clearTimeout(closeTimer.current)}
        onPointerLeave={scheduleClose}
      >
        <div className="ch-fs-kick"><i />Общее описание файла</div>
        <div className="ch-fs-title">{summary.title}</div>
        <div className="ch-fs-path">
          {file.path}
          <span className="ch-fs-stat">+{file.add} {MINUS}{file.del}</span>
        </div>
        <div className="ch-fs-rule" />
        <div className="ch-fs-md" dangerouslySetInnerHTML={{ __html: parts.body }} />
        {parts.whyHtml && (
          <div className="ch-fs-why">
            <b>Зачем?</b>
            <span dangerouslySetInnerHTML={{ __html: parts.whyHtml }} />
          </div>
        )}
      </div>,
      document.body,
    )}
    </>
  );
}

export function FoldAll({ all, onClick }: { all: boolean; onClick: () => void }) {
  return (
    <button
      type="button"
      onClick={onClick}
      className="inline-flex h-7 shrink-0 items-center gap-1.5 whitespace-nowrap rounded-full bg-raised pl-2.5 pr-3 text-[12.5px] font-medium
        transition duration-200 ease-trail hover:bg-hover-strong active:scale-[.96]
        focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
    >
      <Icon name={all ? "unfoldAll" : "foldAll"} className="h-3.5 w-3.5 text-dim" />
      {all ? "Развернуть все" : "Свернуть все"}
    </button>
  );
}

export function FilesMenu({ files, onPick }: { files: DiffFile[]; onPick: (index: number) => void }) {
  const { open, setOpen, ref, buttonRef, run } = useMenu();
  const label = nFiles(files.length);
  if (files.length < 2) {
    return <span className="inline-flex h-7 shrink-0 items-center rounded-full bg-raised px-3 text-[12.5px] font-medium tabular-nums">{label}</span>;
  }
  return (
    <div ref={ref} className="relative shrink-0">
      <button
        ref={buttonRef}
        type="button"
        onClick={() => setOpen((prev) => !prev)}
        aria-haspopup="menu"
        aria-expanded={open}
        className={`inline-flex h-7 items-center gap-1.5 whitespace-nowrap rounded-full pl-3 pr-2.5 text-[12.5px] font-medium tabular-nums
          transition duration-200 ease-trail hover:bg-hover-strong active:scale-[.96]
          focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent ${open ? "bg-hover-strong" : "bg-raised"}`}
      >
        {label}
        <Icon name="chevron" className="h-3.5 w-3.5 rotate-90 text-dim" />
      </button>
      {open && (
        <div role="menu" className="menu-card wl-menu absolute right-0 top-[calc(100%+6px)] z-10 min-w-[300px] max-w-[min(480px,70vw)]">
          {files.map((file, i) => (
            <button key={file.path} type="button" role="menuitem" className="menu-row" title={file.path} onClick={run(() => onPick(i))}>
              <Icon name="file" className="h-4 w-4 shrink-0 text-dim" />
              <span className="min-w-0 flex-1 truncate">{splitPath(file.path)[1]}</span>
              <span className="shrink-0 font-mono text-xs text-dim">{count(file)}</span>
            </button>
          ))}
        </div>
      )}
    </div>
  );
}

const SAMPLE = [
  highlightLine('<q-btn flat label="OK" />', "xml"),
  highlightLine("const port = ref<Port>(0)", "typescript"),
  highlightLine('import { api } from "src"', "typescript"),
  highlightLine("// порт сессии", "typescript"),
];

function ThemeColumn({ current, onPick }: { current: DiffTheme; onPick: (id: string) => void }) {
  return (
    <div className="flex w-[min(300px,38%)] shrink-0 flex-col gap-1.5 overflow-y-auto px-0.5 pb-5" role="group" aria-label="Тема кода">
      <span className="h-6 shrink-0 pl-0.5 text-xs font-medium leading-6 text-dim">Тема кода</span>
      {DIFF_THEMES.map((t) => {
        const on = t.id === current.id;
        return (
          <button
            key={t.id}
            type="button"
            aria-pressed={on}
            aria-label={t.name}
            onClick={() => onPick(t.id)}
            style={themeVars(t)}
            className={`dt group relative flex min-w-0 shrink-0 flex-col overflow-hidden rounded-2xl text-left transition-shadow duration-200 ease-trail
              focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent
              ${on ? "shadow-[0_0_0_2px_var(--accent)]" : "shadow-[0_0_0_1px_var(--line)] hover:shadow-[0_0_0_1px_var(--fg)]"}`}
          >
            <span className="block h-[72px] overflow-hidden whitespace-pre bg-[var(--dt-bg)] px-2.5 py-2 font-mono text-[11px] leading-[14px] text-[var(--dt-fg)]">
              {SAMPLE.map((html, i) => <span key={i} className="block h-3.5 overflow-hidden" dangerouslySetInnerHTML={{ __html: html }} />)}
            </span>
            {t.vscode && (
              <span className="absolute right-1.5 top-1.5 inline-flex h-[18px] items-center whitespace-nowrap rounded-full bg-fg px-[7px] text-[10.5px] font-bold text-ground">
                Как в VS Code
              </span>
            )}
            <span className="flex h-[30px] items-center bg-raised px-2.5 text-[12.5px] font-medium text-fg transition-colors duration-200 ease-trail group-hover:bg-hover-strong">
              <span className="truncate">{t.name}</span>
            </span>
          </button>
        );
      })}
      <div className="flex min-h-[102px] shrink-0 flex-col items-center justify-center gap-[3px] rounded-2xl border-[1.5px] border-dashed
        border-[color-mix(in_srgb,var(--dim)_65%,transparent)] p-2.5 text-center text-[11px] font-medium leading-[1.3] text-dim">
        <span className="grid h-6 w-6 place-items-center rounded-full bg-raised">
          <Icon name="plus" className="h-3.5 w-3.5" />
        </span>
        <b className="text-[12.5px] font-medium text-fg">Добавить тему</b>
        <span>Свои темы из VS Code — скоро</span>
      </div>
    </div>
  );
}

export default function JournalDiff({ project, taskId, entry, hash, target, theme, picker, onPick }: {
  project: WorklogProject;
  taskId: string;
  entry: WorklogEntry;
  hash: string;
  target: DiffTarget;
  theme: DiffTheme;
  picker: boolean;
  onPick: (id: string) => void;
}) {
  const [files, setFiles] = useState<DiffFile[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [placed, setPlaced] = useState<PlacedNote[]>([]);
  const [summaries, setSummaries] = useState<Record<string, FileSummary>>({});
  const cards = useRef<(HTMLElement | null)[]>([]);
  const listRef = useRef<HTMLDivElement>(null);
  const scrollRef = useRef<HTMLDivElement>(null);
  const { decorFor, tip, close, openFile } = useNoteTips({ placed, files: files ?? NO_FILES, listRef, scrollRef });
  const [folded, setFolded] = useState<Set<string>>(() => new Set());
  const [foldTarget, setFoldTarget] = useState(target);
  if (foldTarget !== target) {
    setFoldTarget(target);
    setFolded(new Set());
  }
  const allFolded = !!files && files.length > 0 && files.every((f) => folded.has(f.path));

  const toggle = (path: string) =>
    setFolded((prev) => {
      const next = new Set(prev);
      if (!next.delete(path)) next.add(path);
      return next;
    });

  const pick = (index: number) => {
    const path = files?.[index]?.path;
    if (path && folded.has(path)) toggle(path);
    requestAnimationFrame(() => cards.current[index]?.scrollIntoView({ block: "start" }));
  };

  useEffect(() => {
    let alive = true;
    setFiles(null);
    setError(null);
    setPlaced([]);
    setSummaries({});
    gitShow(project.repo, hash).then(
      (raw) => {
        if (!alive) return;
        const parsed = parseCommit(raw);
        setFiles(parsed);
        commitNotes(project.slug, taskId, hash)
          .then((doc) => {
            if (alive) setSummaries(doc?.files ?? {});
            return doc ? placeNotes(parsed, doc.notes, (path) => invoke<string>("git_file", { repo: project.repo, hash, path })) : [];
          })
          .then((list) => alive && setPlaced(list), () => {});
      },
      (e) => alive && setError(String(e)),
    );
    return () => {
      alive = false;
    };
  }, [project.repo, project.slug, taskId, hash]);

  const targetIndex = files && target.file ? findFile(files, target.file) : -1;

  useLayoutEffect(() => {
    if (!files) return;
    const card = cards.current[targetIndex];
    const line = card?.querySelector<HTMLElement>("[data-jump]");
    if (line) line.scrollIntoView({ block: "center" });
    else card?.scrollIntoView({ block: "start" });
  }, [files, targetIndex, target]);

  const total = files?.reduce((sum, f) => ({ add: sum.add + f.add, del: sum.del + f.del }), { add: 0, del: 0 });

  return (
    <div className="dt flex min-h-0 flex-1 gap-4 px-5" style={themeVars(theme)}>
      <div className="flex min-h-0 min-w-0 flex-1 flex-col gap-3">
        <div className="flex min-h-8 shrink-0 items-center gap-2.5">
          <span className={`inline-flex h-[22px] shrink-0 items-center whitespace-nowrap rounded-full bg-hover-strong px-[9px] text-xs font-medium
            ${entry.type === "phase" ? "text-fg" : "text-dim"}`}>
            {entryKind(entry).split(" · ")[0]}
          </span>
          <span className="inline-flex h-[22px] shrink-0 items-center rounded-full bg-hover-strong px-2 font-mono text-xs font-medium" title={hash}>
            {hash.slice(0, 7)}
          </span>
          <span className="min-w-0 flex-1 truncate text-sm font-bold">{entry.title || entry.message}</span>
          {total && <span className="shrink-0 whitespace-nowrap font-mono text-xs text-dim">{count(total)}</span>}
          {files && files.length > 1 && (
            <FoldAll all={allFolded} onClick={() => setFolded(allFolded ? new Set() : new Set(files.map((f) => f.path)))} />
          )}
          {files && <FilesMenu files={files} onPick={pick} />}
        </div>
        <div ref={scrollRef} className="welcome-sheet min-h-0 flex-1 overflow-y-auto pb-5">
          {error ? (
            <SidePanelEmpty icon="alert" title="Дифф не открыт" text={error} />
          ) : files === null ? null : files.length === 0 ? (
            <SidePanelEmpty icon="code" title="Изменений нет" text="В этом коммите нет изменённых файлов" />
          ) : (
            <div ref={listRef} className="relative flex flex-col gap-4">
              {files.map((file, i) => (
                <FileCard
                  key={file.path}
                  file={file}
                  load={() => invoke<string>("git_file", { repo: project.repo, hash, path: file.path })}
                  target={i === targetIndex && target.from !== undefined ? target : null}
                  folded={folded.has(file.path)}
                  onToggle={() => {
                    if (openFile === i && !folded.has(file.path)) close();
                    toggle(file.path);
                  }}
                  cardRef={(el) => {
                    cards.current[i] = el;
                  }}
                  decor={decorFor(i)}
                  summary={summaries[file.path]}
                />
              ))}
              {tip}
            </div>
          )}
        </div>
      </div>
      {picker && <ThemeColumn current={theme} onPick={onPick} />}
    </div>
  );
}
