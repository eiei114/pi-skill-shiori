/**
 * Styled text as a plain rows object, for tool-result renderers.
 *
 * Pi and OMP both draw an object with render(width) that returns rows. Neither
 * host shares a component package with the other, so Shiori wraps its own rows
 * instead of importing one: an import a host cannot resolve would stop the
 * extension from loading at all.
 *
 * Rows must never be wider than the width the host asked for (Pi treats that
 * as an error, OMP cuts the row). Widths here are therefore an upper bound:
 * anything not known to take one column counts as two, so an unusual character
 * can wrap a row early but cannot overflow it.
 */
export interface TextRows {
  render(width: number): string[];
  /** Part of Pi's component contract; there is no cached state to drop. */
  invalidate(): void;
}

interface Cell {
  text: string;
  width: number;
  space: boolean;
}

const TOKEN_PATTERN = /\x1b\[[0-9;:]*m|[^\x1b]+|\x1b/g;
const CONTROL_PATTERN = /[\x00-\x1f\x7f-\x9f]/g;
const ZERO_WIDTH_PATTERN = /^[\p{Mn}\p{Me}\p{Cf}]$/u;
// Nonspacing marks that Pi still counts as one column.
const SPACING_MARK_PATTERN = /^[\u065f\u102b\u102c\u1031\u1033-\u1035\u1038\u103a-\u103e]$/u;
// ASCII, Latin, Greek, Cyrillic, general punctuation, box drawing and the check mark.
const NARROW_PATTERN = /^[\x20-\x7e\u00a0-\u024f\u0370-\u052f\u2010-\u2027\u2030-\u205e\u2500-\u259f\u2713]$/u;
// Closes foreground color and bold/dim only, so a background the host drew stays.
const STYLE_CLOSE = "\x1b[39m\x1b[22m";

const graphemes = new Intl.Segmenter(undefined, { granularity: "grapheme" });

export function createTextRows(text: string): TextRows {
  return {
    render(width) {
      return wrapStyledText(text, width);
    },
    invalidate() {},
  };
}

export function wrapStyledText(text: string, width: number): string[] {
  if (text.trim() === "") return [];
  const limit = Math.max(1, Math.floor(width) || 1);
  const rows: string[] = [];
  // Replaying every style seen so far restores the exact state on the next row.
  let styles = "";

  for (const line of text.replace(/\t/g, "   ").split(/\r?\n/)) {
    let row: Cell[] = [];
    let rowWidth = 0;
    let rowStyles = styles;

    const flush = (cells: Cell[]) => {
      const end = trimEnd(cells);
      const body = cells.slice(0, end).map((cell) => cell.text).join("");
      rows.push(rowStyles || body.includes("\x1b[") ? rowStyles + body + STYLE_CLOSE : body);
      rowStyles += cells.filter((cell) => cell.text.startsWith("\x1b[")).map((cell) => cell.text).join("");
    };

    for (const cell of toCells(line, limit)) {
      if (rowWidth + cell.width > limit && rowWidth > 0) {
        if (cell.space) {
          // The break replaces the space.
          flush(row);
          row = [];
          rowWidth = 0;
          continue;
        }
        const wordStart = endOfLast(row, (entry) => entry.space);
        const carried = wordStart > 0 && trimEnd(row.slice(0, wordStart)) > 0 ? row.slice(wordStart) : [];
        flush(carried.length > 0 ? row.slice(0, wordStart) : row);
        row = carried;
        rowWidth = carried.reduce((sum, entry) => sum + entry.width, 0);
        // A wide character may still not fit behind a carried word.
        if (rowWidth + cell.width > limit && rowWidth > 0) {
          flush(row);
          row = [];
          rowWidth = 0;
        }
      }
      row.push(cell);
      rowWidth += cell.width;
    }
    flush(row);
    styles = rowStyles;
  }
  return rows;
}

function toCells(line: string, limit: number): Cell[] {
  const cells: Cell[] = [];
  for (const [token] of line.matchAll(TOKEN_PATTERN)) {
    if (token.startsWith("\x1b[")) {
      cells.push({ text: token, width: 0, space: false });
      continue;
    }
    for (const { segment } of graphemes.segment(token.replace(CONTROL_PATTERN, ""))) {
      const width = maxCellWidth(segment);
      // A character wider than a whole row cannot be drawn at this width.
      if (width > limit) cells.push({ text: "…", width: 1, space: false });
      else cells.push({ text: segment, width, space: segment === " " });
    }
  }
  return cells;
}

/** Index after the last cell that is neither a space nor a style sequence. */
function trimEnd(cells: Cell[]): number {
  return endOfLast(cells, (cell) => !cell.space && cell.width > 0);
}

/** Index after the last matching cell, or 0 when none matches. */
function endOfLast(cells: Cell[], matches: (cell: Cell) => boolean): number {
  let end = cells.length;
  while (end > 0 && !matches(cells[end - 1])) end -= 1;
  return end;
}

function maxCellWidth(grapheme: string): number {
  // An emoji variation selector widens an otherwise narrow character.
  if (grapheme.includes("\ufe0f")) return 2 * [...grapheme].length;
  let width = 0;
  for (const char of grapheme) {
    if (ZERO_WIDTH_PATTERN.test(char) && !SPACING_MARK_PATTERN.test(char)) continue;
    width += NARROW_PATTERN.test(char) ? 1 : 2;
  }
  return width;
}
