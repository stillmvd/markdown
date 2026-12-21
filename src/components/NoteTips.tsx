import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type RefObject } from "react";
import type { DiffFile } from "../lib/diff";
import { summaryParts, type PlacedNote } from "../lib/changes";
import type { FileDecor } from "./JournalDiff";
import Icon from "./Icon";

const OPEN_DELAY = 150;
const SWITCH_DELAY = 350;
const CLOSE_DELAY = 300;

const lineSpan = (file: DiffFile, p: PlacedNote) => {
  const name = file.path.slice(file.path.lastIndexOf("/") + 1);
  const [a, b] = [p.from, p.to];
  return `${name}:${a === b ? a : `${a}–${b}`}`;
};

export function useNoteTips({ placed, files, listRef, scrollRef }: {
  placed: PlacedNote[];
  files: DiffFile[];
  listRef: RefObject<HTMLDivElement | null>;
  scrollRef: RefObject<HTMLDivElement | null>;
}) {
  const [hot, setHot] = useState<string | null>(null);
  const [pinned, setPinned] = useState(false);
  const [codeOpen, setCodeOpen] = useState(false);
  const tipRef = useRef<HTMLDivElement>(null);
  const timer = useRef<number>(undefined);
  const openTimer = useRef<number>(undefined);
  const quiet = useRef(false);
  const rects = useRef<{ mark: DOMRect; tip: { left: number; top: number; right: number; bottom: number } } | null>(null);
  const moveRaf = useRef<number>(undefined);
  const pointer = useRef<{ x: number; y: number } | null>(null);
  const current = placed.find((p) => p.note.id === hot) ?? null;

  const close = useCallback(() => {
    clearTimeout(timer.current);
    clearTimeout(openTimer.current);
    setHot(null);
    setPinned(false);
    setCodeOpen(false);
  }, []);

  const openNote = (id: string, now = false) => {
    clearTimeout(openTimer.current);
    if (hot === id) return;
    if (pinned && !now) return;
    const go = () => {
      clearTimeout(timer.current);
      setPinned(false);
      setCodeOpen(false);
      setHot(id);
    };
    if (now) go();
    else openTimer.current = window.setTimeout(go, hot ? SWITCH_DELAY : OPEN_DELAY);
  };

  useEffect(() => () => {
    clearTimeout(timer.current);
    clearTimeout(openTimer.current);
  }, []);

  useEffect(() => {
    if (!hot || pinned) return;
    rects.current = null;
    // Координаты марки и тултипа кешируются (ставит placeTip) — на движение мыши
    // только арифметика по числам, без querySelector/getBoundingClientRect на каждый pointermove.
    const check = (x: number, y: number) => {
      let r = rects.current;
      if (!r) {
        const mark = listRef.current?.querySelector<HTMLElement>(`[data-ch-mark="${CSS.escape(hot)}"]`)?.getBoundingClientRect();
        const tip = tipRef.current?.getBoundingClientRect();
        if (!mark || !tip) return;
        r = rects.current = { mark, tip };
      }
      const { mark, tip } = r;
      const pad = 12;
      const inside = x >= Math.min(mark.left, tip.left) - pad && x <= Math.max(mark.right, tip.right) + pad
        && y >= Math.min(mark.top, tip.top) - pad && y <= Math.max(mark.bottom, tip.bottom) + pad;
      if (inside) {
        clearTimeout(timer.current);
        timer.current = undefined;
      } else if (timer.current === undefined) {
        timer.current = window.setTimeout(() => {
          timer.current = undefined;
          close();
        }, CLOSE_DELAY);
      }
    };
    const onMove = (e: PointerEvent) => {
      pointer.current = { x: e.clientX, y: e.clientY };
      if (moveRaf.current !== undefined) return;
      moveRaf.current = requestAnimationFrame(() => {
        moveRaf.current = undefined;
        const p = pointer.current;
        if (p) check(p.x, p.y);
      });
    };
    const onScroll = () => {
      rects.current = null;
    };
    window.addEventListener("pointermove", onMove, { passive: true });
    scrollRef.current?.addEventListener("scroll", onScroll, { passive: true });
    return () => {
      window.removeEventListener("pointermove", onMove);
      scrollRef.current?.removeEventListener("scroll", onScroll);
      if (moveRaf.current !== undefined) cancelAnimationFrame(moveRaf.current);
      moveRaf.current = undefined;
      clearTimeout(timer.current);
      timer.current = undefined;
    };
  }, [hot, pinned, close, listRef, scrollRef]);

  useEffect(() => {
    if (hot && !current) close();
  }, [hot, current, close]);

  useEffect(() => {
    if (!hot) return;
    const onDown = (e: PointerEvent) => {
      const t = e.target as Element;
      if (!tipRef.current?.contains(t) && !t.closest?.("[data-ch-mark]")) close();
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      e.stopPropagation();
      const mark = listRef.current?.querySelector<HTMLElement>(`[data-ch-mark="${CSS.escape(hot)}"]`);
      close();
      quiet.current = true;
      mark?.focus();
      quiet.current = false;
    };
    window.addEventListener("pointerdown", onDown);
    window.addEventListener("keydown", onKey, true);
    return () => {
      window.removeEventListener("pointerdown", onDown);
      window.removeEventListener("keydown", onKey, true);
    };
  }, [hot, close, listRef]);

  const placeTip = useCallback(() => {
    const tip = tipRef.current;
    const wrap = listRef.current;
    const scroller = scrollRef.current;
    if (!tip || !wrap || !scroller || !hot) return;
    const mark = wrap.querySelector<HTMLElement>(`[data-ch-mark="${CSS.escape(hot)}"]`);
    const end = wrap.querySelector<HTMLElement>(`[data-ch-end="${CSS.escape(hot)}"]`)?.parentElement;
    if (!mark) return;
    // Все чтения геометрии — до всех записей стилей: без чередования read/write нет forced reflow.
    const w = wrap.getBoundingClientRect();
    const port = scroller.getBoundingClientRect();
    const m = mark.getBoundingClientRect();
    const startRow = (mark.parentElement ?? mark).getBoundingClientRect();
    const endRow = end?.getBoundingClientRect() ?? startRow;
    const full = tip.scrollHeight;
    const width = tip.offsetWidth;
    const below = port.bottom - endRow.bottom - 16;
    const above = startRow.top - port.top - 16;
    const down = full <= below || (full > above && below >= above);
    const maxH = Math.max(160, Math.min(420, down ? below : above));
    const h = Math.min(full, maxH);
    const raw = down ? endRow.bottom + 8 : startRow.top - 8 - h;
    const top = Math.min(Math.max(raw, port.top + 8), port.bottom - 8 - h) - w.top;
    const left = Math.min(Math.max(8, m.right - w.left - width), w.width - width - 8);
    tip.style.maxHeight = `${maxH}px`;
    tip.style.top = `${top}px`;
    tip.style.left = `${left}px`;
    rects.current = {
      mark: m,
      tip: { left: w.left + left, top: w.top + top, right: w.left + left + width, bottom: w.top + top + h },
    };
  }, [hot, listRef, scrollRef]);

  useLayoutEffect(placeTip, [placeTip, codeOpen, placed, files]);

  useEffect(() => {
    if (!hot) return;
    window.addEventListener("resize", placeTip);
    return () => window.removeEventListener("resize", placeTip);
  }, [hot, placeTip]);

  const decorFor = (fileIndex: number): FileDecor | undefined => {
    const mine = placed.filter((p) => p.file === fileIndex);
    if (!mine.length) return undefined;
    const mark = (p: PlacedNote) => (
      <button
        key={p.note.id}
        type="button"
        data-ch-mark={p.note.id}
        aria-expanded={hot === p.note.id}
        aria-controls={hot === p.note.id ? "ch-tip" : undefined}
        onMouseEnter={() => openNote(p.note.id)}
        onMouseLeave={() => clearTimeout(openTimer.current)}
        onFocus={() => {
          if (!quiet.current) openNote(p.note.id, true);
        }}
        onClick={() => {
          if (pinned && hot === p.note.id) close();
          else {
            clearTimeout(timer.current);
            clearTimeout(openTimer.current);
            if (hot !== p.note.id) setCodeOpen(false);
            setHot(p.note.id);
            setPinned(true);
          }
        }}
        className={`ch-mk ${hot === p.note.id ? "is-hot" : ""}`}
      >
        <b>{p.no}</b>
        <span>{p.note.title}</span>
      </button>
    );
    const marks = (list: PlacedNote[], end: boolean) => {
      if (!list.length && !end) return null;
      return (
        <>
          {list.length > 0 && <span className="ch-mks">{list.map(mark)}</span>}
          {end && hot && <span data-ch-end={hot} hidden />}
        </>
      );
    };
    return {
      rowClass: (h, i) => {
        if (!current || current.file !== fileIndex) return "";
        if (current.hunk >= 0) return current.hunk === h && i >= current.first && i <= current.last ? "ch-hot" : "";
        const n = files[fileIndex]?.hunks[h]?.lines[i]?.new;
        return n !== undefined && n >= current.from && n <= current.to ? "ch-hot" : "";
      },
      extra: (h, i) => {
        const at = mine.filter((p) => p.hunk === h && p.start === i);
        const line = files[fileIndex]?.hunks[h]?.lines[i];
        const end = current && current.file === fileIndex
          && ((current.hunk === h && current.last === i) || (current.hunk < 0 && line?.new === current.to));
        return marks(at, !!end);
      },
      lineClass: (line) => (current && current.file === fileIndex && current.hunk < 0 && line.new !== undefined && line.new >= current.from && line.new <= current.to ? "ch-hot" : ""),
      lineExtra: (line) => {
        const at = mine.filter((p) => p.hunk < 0 && line.new !== undefined && p.from === line.new);
        const end = current && current.file === fileIndex && current.hunk < 0 && current.to === line.new;
        return marks(at, !!end);
      },
    };
  };

  const tipPlain = useMemo(() => (current ? summaryParts(current.note.plain) : null), [current]);
  const tipCode = useMemo(() => (current && codeOpen ? summaryParts(current.note.code) : null), [current, codeOpen]);

  const tip = current && files[current.file] ? (
    <div
      ref={tipRef}
      id="ch-tip"
      role="dialog"
      aria-label={current.note.title}
      onMouseEnter={() => clearTimeout(openTimer.current)}
      className="ch-tip"
    >
      <div className="ch-tiph">
        <i>{current.no}</i>
        <b>{current.note.title}</b>
        {current.stale && <span className="ch-stale">Устарело</span>}
      </div>
      <div className="ch-tips">
        {current.stale && <div className="ch-stline">Код изменился после пояснения</div>}
        {tipPlain?.body && <div className="ch-md" dangerouslySetInnerHTML={{ __html: tipPlain.body }} />}
        {tipPlain?.whyHtml && (
          <div className="ch-why">
            <b>Зачем?</b>
            <span dangerouslySetInnerHTML={{ __html: tipPlain.whyHtml }} />
          </div>
        )}
        {codeOpen && tipCode && (
          <div className="ch-mdc">
            {tipCode.body && <div className="ch-md" dangerouslySetInnerHTML={{ __html: tipCode.body }} />}
            {tipCode.whyHtml && (
              <div className="ch-why">
                <b>Зачем?</b>
                <span dangerouslySetInnerHTML={{ __html: tipCode.whyHtml }} />
              </div>
            )}
          </div>
        )}
      </div>
      <div className="ch-tipf">
        <button
          type="button"
          aria-expanded={codeOpen}
          onClick={() => {
            setCodeOpen((v) => !v);
            setPinned(true);
          }}
          className={`ch-btn ${codeOpen ? "is-on" : ""}`}
        >
          <Icon name="code" className="h-3.5 w-3.5 text-dim" />
          {codeOpen ? "Скрыть код" : "Код"}
          <Icon name="chevron" className={`h-3.5 w-3.5 text-dim ${codeOpen ? "-rotate-90" : "rotate-90"}`} />
        </button>
        <span className="ch-loc">{lineSpan(files[current.file], current)}</span>
      </div>
    </div>
  ) : null;

  return { decorFor, tip, close, openFile: current?.file ?? null };
}
