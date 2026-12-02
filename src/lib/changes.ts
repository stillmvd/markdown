import { invoke } from "@tauri-apps/api/core";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";
import type { DiffFile } from "./diff";
import { hiddenBefore, highlightLines, languageOf } from "./diff";

export type DiffMode = "uncommitted" | "branch";

export const gitWorktreeDiff = (repo: string, mode: DiffMode) => invoke<string>("git_worktree_diff", { repo, mode });

export const gitCurrentBranch = (repo: string) => invoke<string>("git_current_branch", { repo });

export const changesWatch = (repo: string, notesPath?: string) =>
  invoke<void>("changes_watch", { repo, notesPath: notesPath ?? null });

export const changesUnwatch = () => invoke<void>("changes_unwatch");

export const onChangesUpdated = (handler: () => void): Promise<UnlistenFn> => listen("changes-updated", handler);

export const readRepoFile = (repo: string, path: string) =>
  invoke<string>("read_file", { path: `${repo.replace(/[\\/]+$/, "")}/${path}` });

export interface Note {
  id: string;
  file: string;
  anchor: { lines: string[]; line: number };
  title: string;
  plain: string;
  code: string;
}

export interface NotesDoc {
  repo: string;
  branch: string;
  updated: string;
  files: Record<string, FileSummary>;
  notes: Note[];
}

export interface FileSummary {
  title: string;
  summary: string;
}

export interface NotesFile {
  slug: string;
  task: string;
  path: string;
  doc: NotesDoc | null;
}

export function parseNotes(text: string): NotesDoc | null {
  try {
    const raw = JSON.parse(text.replace(/^﻿/, ""));
    if (!raw || !Array.isArray(raw.notes)) return null;
    const notes = raw.notes.filter((n: Note) =>
      typeof n?.id === "string" && typeof n.file === "string" && typeof n.title === "string"
      && typeof n.plain === "string" && typeof n.code === "string"
      && Array.isArray(n.anchor?.lines) && n.anchor.lines.length > 0
      && n.anchor.lines.every((l) => typeof l === "string") && n.anchor.lines.some((l) => l.trim()));
    const files: Record<string, FileSummary> = {};
    if (raw.files && typeof raw.files === "object" && !Array.isArray(raw.files)) {
      for (const [path, value] of Object.entries(raw.files)) {
        const title = typeof (value as FileSummary)?.title === "string" ? (value as FileSummary).title.trim() : "";
        const summary = typeof (value as FileSummary)?.summary === "string" ? (value as FileSummary).summary.trim() : "";
        if (!title || !summary) continue;
        files[path.replace(/\\/g, "/").replace(/^\.?\//, "")] = { title, summary };
      }
    }
    return { repo: String(raw.repo ?? ""), branch: String(raw.branch ?? ""), updated: String(raw.updated ?? ""), files, notes };
  } catch {
    return null;
  }
}

export const loadNotes = () =>
  invoke<{ slug: string; task: string; path: string; text: string }[]>("changes_notes").then((list) =>
    list.map((f): NotesFile => ({ slug: f.slug, task: f.task, path: f.path, doc: parseNotes(f.text) })));

export const commitNotes = (slug: string, task: string, hash: string) =>
  invoke<string | null>("worklog_commit_notes", { slug, task, hash }).then((text) => (text ? parseNotes(text) : null));

const TICKET = /^([A-Z][A-Z0-9]+-\d+)/;

export const taskOf = (branch: string) => branch.match(TICKET)?.[1] ?? branch;

export interface PlacedNote {
  note: Note;
  no: number;
  file: number;
  hunk: number;
  first: number;
  start: number;
  last: number;
  from: number;
  to: number;
  stale: boolean;
}

const same = (a: string, b: string) => a.trimEnd() === b.trimEnd();

function findInHunks(file: DiffFile, need: string[], hint: number) {
  let best: { hunk: number; start: number; last: number; at: number } | null = null;
  for (const [h, hunk] of file.hunks.entries()) {
    const side = hunk.lines.map((line, i) => ({ line, i })).filter(({ line }) => line.kind !== "-");
    for (let s = 0; s + need.length <= side.length; s++) {
      if (!need.every((text, j) => same(side[s + j].line.text, text))) continue;
      const at = side[s].line.new ?? 0;
      if (!best || Math.abs(at - hint) < Math.abs(best.at - hint)) best = { hunk: h, start: side[s].i, last: side[s + need.length - 1].i, at };
    }
  }
  return best;
}

function findInText(lines: string[], need: string[], hint: number) {
  let best = -1;
  for (let i = 0; i + need.length <= lines.length; i++) {
    if (need.every((t, j) => same(lines[i + j], t)) && (best < 0 || Math.abs(i + 1 - hint) < Math.abs(best - hint))) best = i + 1;
  }
  return best;
}

function visibleRow(file: DiffFile, newLine: number) {
  for (const [h, hunk] of file.hunks.entries()) {
    for (const [i, line] of hunk.lines.entries()) {
      if (line.new === newLine) return { hunk: h, index: i };
    }
  }
  return null;
}

function gapAt(file: DiffFile, from: number) {
  for (let h = 0; h < file.hunks.length; h++) {
    const gap = hiddenBefore(file, h);
    if (gap.count > 0 && from >= gap.start && from < gap.start + gap.count) return h;
  }
  return null;
}

function hunkPlace(file: DiffFile, hunk: number, start: number, last: number, from: number, to: number, stale: boolean) {
  const lines = file.hunks[hunk].lines;
  let first = start;
  while (first > 0 && lines[first - 1].kind === "-") first--;
  return { hunk, first, start, last, from, to, stale };
}

export async function placeNotes(files: DiffFile[], notes: Note[], read: (path: string) => Promise<string>): Promise<PlacedNote[]> {
  const cache = new Map<string, Promise<string[] | null>>();
  const linesOf = (path: string) => {
    let text = cache.get(path);
    if (!text) {
      text = read(path).then(
        (value) => value.replace(/\r\n/g, "\n").split("\n"),
        () => null,
      );
      cache.set(path, text);
    }
    return text;
  };
  const placed: Omit<PlacedNote, "no">[] = [];
  for (const note of notes) {
    const f = files.findIndex((x) => x.path === note.file);
    if (f < 0 || files[f].hunks.length === 0) continue;
    const file = files[f];
    const need = note.anchor.lines;
    const hint = Number.isInteger(note.anchor.line) && note.anchor.line > 0 ? note.anchor.line : 1;
    try {
      const text = await linesOf(note.file);
      const at = text ? findInText(text, need, hint) : -1;
      if (at > 0) {
        const from = at;
        const to = at + need.length - 1;
        const row = visibleRow(file, from);
        if (row) {
          const end = visibleRow(file, to);
          const last = end && end.hunk === row.hunk ? end.index : row.index;
          placed.push({ note, file: f, ...hunkPlace(file, row.hunk, row.index, last, from, to, false) });
          continue;
        }
        if (gapAt(file, from) !== null) {
          placed.push({ note, file: f, hunk: -1, first: -1, start: -1, last: -1, from, to, stale: false });
          continue;
        }
        continue;
      }
      const row = text ? visibleRow(file, hint) : null;
      if (row) {
        placed.push({ note, file: f, ...hunkPlace(file, row.hunk, row.index, row.index, hint, hint, true) });
        continue;
      }
      if (!text) {
        const spot = findInHunks(file, need, hint);
        if (spot) {
          const from = file.hunks[spot.hunk].lines[spot.start].new ?? hint;
          const to = file.hunks[spot.hunk].lines[spot.last].new ?? from;
          placed.push({ note, file: f, ...hunkPlace(file, spot.hunk, spot.start, spot.last, from, to, true) });
        }
      }
    } catch {
      continue;
    }
  }
  placed.sort((a, b) => a.file - b.file || a.from - b.from || a.start - b.start);
  return placed.map((p, i) => ({ ...p, no: i + 1 }));
}

const escapeHtml = (text: string) => text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

const inline = (text: string) =>
  escapeHtml(text).replace(/`([^`]+)`/g, "<code>$1</code>").replace(/\*\*([^*]+)\*\*/g, "<b>$1</b>");

function richBlocks(text: string) {
  const out: string[] = [];
  let paragraph: string[] = [];
  let list: string[] = [];
  const flushParagraph = () => {
    if (!paragraph.length) return;
    out.push(`<p>${paragraph.map(inline).join("<br>")}</p>`);
    paragraph = [];
  };
  const flushList = () => {
    if (!list.length) return;
    out.push(`<ul>${list.map((item) => `<li>${inline(item)}</li>`).join("")}</ul>`);
    list = [];
  };
  for (const line of text.split("\n")) {
    if (!line.trim()) {
      flushParagraph();
      flushList();
    } else if (/^[-*]\s+/.test(line)) {
      flushParagraph();
      list.push(line.replace(/^[-*]\s+/, ""));
    } else {
      flushList();
      paragraph.push(line);
    }
  }
  flushParagraph();
  flushList();
  return out.join("");
}

export function noteHtml(markdown: string) {
  const text = markdown.replace(/\r\n/g, "\n");
  const fence = /^```(\w*)\n([\s\S]*?)\n?^```[ \t]*$/gm;
  let out = "";
  let last = 0;
  for (const m of text.matchAll(fence)) {
    out += richBlocks(text.slice(last, m.index));
    out += `<pre>${highlightLines(m[2].split("\n"), m[1] ? languageOf(`x.${m[1]}`) : null).join("\n")}</pre>`;
    last = m.index + m[0].length;
  }
  return out + richBlocks(text.slice(last));
}

export function summaryParts(markdown: string): { body: string; why: string | null; whyHtml: string | null } {
  const text = markdown.replace(/\r\n/g, "\n");
  const blocks = text.split(/\n{2,}/).map((block) => block.trim()).filter(Boolean);
  const index = blocks.findIndex((block) => /^(?:\*\*)?Зачем\?/.test(block));
  if (index < 0) return { body: noteHtml(text), why: null, whyHtml: null };
  const why = blocks[index].replace(/^(?:\*\*)?Зачем\?\*?\*?\s*/, "").trim();
  return {
    body: noteHtml(blocks.slice(0, index).join("\n\n")),
    why: why || null,
    whyHtml: why ? inline(why).replace(/\n/g, "<br>") : null,
  };
}
