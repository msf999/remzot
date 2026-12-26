/**
 * Inline citation numbers → citekeys (2026-11-05): the pure half of "Remzot: Convert Inline
 * Citations". No host calls, so every rule here can be unit-tested off RemNote.
 *
 *   - `findCitationGroups` — the "[2]", "[2,3]", "[34–37]" groups in a run of text.
 *   - `numberReferences`   — each Crossref reference's citation number, read from its deposit `key`.
 *   - `scanRichText`       — where the groups sit in a rem's rich text.
 *   - `rewriteRichText`    — turns a group into `\cite{‹ref›, ‹ref›}`, the form Rem2Tex's citekeys use.
 *
 * The engine that reads rems, fetches the reference list and writes the result is `citeConvert.ts`.
 */
import type { RichTextInterface } from '@remnote/plugin-sdk';

/** One bracketed group of citation numbers found in a run of text. */
export interface CitationGroup {
  /** Offset of the `[` in the text, and the offset just past the `]`. */
  start: number;
  end: number;
  /** The group exactly as written, e.g. "[10–12]". */
  raw: string;
  /** The numbers cited, in written order, ranges expanded, duplicates dropped. */
  numbers: number[];
  /** Why this may not be a citation at all (its numbers then start unticked), or undefined. */
  doubt?: string;
}

/** A widest range we expand: "[3–7]" is five citations; "[1–100]" is a range of values, not citations. */
export const MAX_RANGE = 50;

// "[" + item ("12" or "12-15", any dash) + more items after "," or ";" + "]". Four digits at most.
const GROUP_RE = /\[\s*(\d{1,4}(?:\s*[-–—]\s*\d{1,4})?(?:\s*[,;]\s*\d{1,4}(?:\s*[-–—]\s*\d{1,4})?)*)\s*\]/g;
// A crystal direction is the usual non-citation in a materials paper: "along the [110] direction".
const DIRECTION_AFTER = /^\s*-?\s*(?:directions?|ax[ie]s|orient\w*|planes?|zones?|surfaces?|facets?|azimuth|edges?)\b/i;
// A bracket right after a LaTeX command is that command's optional argument: \cite[12]{x}, \item[3].
const LATEX_COMMAND_BEFORE = /\\[A-Za-z]+\*?\s*(?:\[[^\]]*\]\s*)?$/;

/** Find every citation group in a run of plain text. */
export function findCitationGroups(text: string): CitationGroup[] {
  const out: CitationGroup[] = [];
  const re = new RegExp(GROUP_RE.source, 'g');
  let m: RegExpExecArray | null;
  while ((m = re.exec(text))) {
    const start = m.index;
    const end = start + m[0].length;
    // An optional LaTeX argument — before a "{" or after a command — is never a citation number.
    if (text[end] === '{' || LATEX_COMMAND_BEFORE.test(text.slice(Math.max(0, start - 60), start))) continue;

    const numbers: number[] = [];
    let leadingZero = false;
    let ok = true;
    for (const item of m[1].split(/[,;]/)) {
      const [a, b] = item.split(/[-–—]/).map((s) => s.trim());
      if (/^0\d/.test(a) || (b !== undefined && /^0\d/.test(b))) leadingZero = true;
      const from = Number(a);
      const to = b === undefined ? from : Number(b);
      // "[5–3]", "[10–10]" (a hexagonal direction) and "[1–100]" are not citation ranges.
      if (b !== undefined && (to <= from || to - from + 1 > MAX_RANGE)) {
        ok = false;
        break;
      }
      for (let n = from; n <= to; n++) if (!numbers.includes(n)) numbers.push(n);
    }
    if (!ok || !numbers.length) continue;

    let doubt: string | undefined;
    if (leadingZero) doubt = 'it has a leading zero, like a crystal direction';
    else if (numbers.includes(0)) doubt = 'no reference has the number 0';
    else if (DIRECTION_AFTER.test(text.slice(end, end + 30))) doubt = 'a word like "direction" follows it';
    out.push({ start, end, raw: m[0], numbers, ...(doubt ? { doubt } : {}) });
  }
  return mergeBracketRanges(text, out);
}

/** IEEE writes a range across brackets: "[3]–[5]" is 3, 4 and 5. Merge such pairs into one group. */
function mergeBracketRanges(text: string, groups: CitationGroup[]): CitationGroup[] {
  const out: CitationGroup[] = [];
  for (const g of groups) {
    const prev = out[out.length - 1];
    const single = (x: CitationGroup): boolean => x.numbers.length === 1 && !/[-–—,;]/.test(x.raw);
    if (prev && single(prev) && single(g) && /^\s*[-–—]\s*$/.test(text.slice(prev.end, g.start))) {
      const from = prev.numbers[0];
      const to = g.numbers[0];
      if (to > from && to - from + 1 <= MAX_RANGE) {
        const numbers: number[] = [];
        for (let n = from; n <= to; n++) numbers.push(n);
        const doubt = prev.doubt ?? g.doubt;
        out[out.length - 1] = { start: prev.start, end: g.end, raw: text.slice(prev.start, g.end), numbers, ...(doubt ? { doubt } : {}) };
        continue;
      }
    }
    out.push(g);
  }
  return out;
}

/** A reference's place in the paper's list: its citation number, and its order under that number. */
export interface RefNumber {
  n: number;
  /** Several works can share one number ("[5] (a) …; (b) …"); `part` orders them. 0 if unknown. */
  part: number;
}

/** The share of a list's keys that must agree before their numbers are believed. */
const MOST = 0.8;

/** The digit groups of a key, each with the text before it. */
const digitGroups = (key: string): { before: string; digits: string }[] =>
  [...key.matchAll(/\d+/g)].map((m) => ({ before: key.slice(0, m.index), digits: m[0] }));

/** The value most of `values` share, and how many do. */
function mostCommon<T>(values: T[]): { value: T; count: number } {
  const counts = new Map<T, number>();
  for (const v of values) counts.set(v, (counts.get(v) ?? 0) + 1);
  const [value, count] = [...counts].reduce((a, b) => (b[1] > a[1] ? b : a));
  return { value, count };
}

/** How many of `values` stand in ascending order (equal ones too) once the others are left out. */
function ascending(values: number[]): number {
  const tails: number[] = []; // the smallest last value of an ascending run of each length
  for (const v of values) {
    const at = tails.findIndex((t) => t > v);
    tails[at < 0 ? tails.length : at] = v;
  }
  return tails.length;
}

/** Each value's place in the sorted list of distinct values, from 1; null when they don't follow each other in
 *  steps of one size. */
function places(values: number[]): number[] | null {
  const sorted = [...new Set(values)].sort((a, b) => a - b);
  const step = sorted[1] - sorted[0];
  if (sorted.some((v, i) => i && v - sorted[i - 1] !== step)) return null;
  return values.map((v) => sorted.indexOf(v) + 1);
}

/**
 * The numbers of a list whose keys are ids: each id's place among them. In the deposit's order when that is the
 * paper's (nearly all ids ascend), where one key more or less just takes, or leaves, a place; else in the ids' own
 * order, if they follow each other in equal steps; else null. Works under one number share an id.
 */
function idPlaces(ids: number[], keys: string[]): number[] | null {
  if (ascending(ids.filter((id) => !Number.isNaN(id))) < MOST * ids.length) return places(ids);
  const seen = new Map<string | number, number>();
  return ids.map((id, i) => {
    const own = Number.isNaN(id) ? keys[i] : id;
    if (!seen.has(own)) seen.set(own, seen.size + 1);
    return seen.get(own) as number;
  });
}

/** Whether numbers go in steps of 5 or 10, as only ids do: (nearly) all of them are multiples of 5. */
const byFives = (numbers: number[]): boolean => {
  const distinct = [...new Set(numbers)];
  const fives = distinct.filter((n) => n % 5 === 0);
  return fives.length > 2 && fives.length >= MOST * distinct.length;
};

/** No number has this many works under it (18 was the most in 2,600 papers): one that does is a chapter's, or a list's. */
const WORKS_MAX = 40;

/**
 * The citation number of each reference, worked out from the `key`s Crossref deposits carry. Publishers write
 * them differently, so this goes by the forms seen in random papers (review F26, FX-03):
 *   - A number after the same text in (nearly) every key: `ref12`, `…_CR12`, `…_bib12`, `CIT0012`,
 *     `PhysRevB…Cc12R1` (APS: R2 is a second work under [12]), `ref12/cit14` (ACS), `(cit12)/*[position()=1]` (RSC).
 *     It is taken as written — also when the list has gaps or doesn't begin at 1: works without a deposit are
 *     missing from it. One digit group further is the work's `part`.
 *   - Counted from 0 (`ref0`): one more than written. `e_1_2_11_13_1` (Wiley and others), whose 2 is the first
 *     reference: one less.
 *   - `…_bib0060`, `…_b0060` (Elsevier): ids, not numbers — in steps of 5, 10 or 1, with gaps where a reference was
 *     taken out and odd ones where one was put in. The number is the reference's place in the list, and a key that looks
 *     different takes a place as well; works under one number share an id (`sbref0195a`). In lists with `…_h0060` it
 *     isn't: those are works under some number, which the key doesn't tell, and they take a place in the list each.
 *   - `…_br000005`, `…_b0005_1`, `bib10` … (Elsevier too): under whatever letters, a list with three different numbers
 *     or more that are (nearly) all multiples of 5 holds ids of that kind (FX-03: 10 of 1,350 Elsevier papers were
 *     numbered [5], [10], [15]). A paper of which only every fifth reference was deposited would be read wrongly; none
 *     was seen (GX-09).
 *   - `427720`, `427721` … (journal software): ids too, in the paper's order.
 * Checked on 2026-12-25 on 3,400 random papers, and against the numbers that nine open ones of Elsevier's print.
 *
 * Returns null when the keys can't number the list: author-year keys, keys with no digits, two lists in one deposit where
 * that can be told (Wiley's keys, or more than WORKS_MAX works under one number).
 * Among numbers taken as written, a key that doesn't look like the others ("supp1" among "ref1", "ref2") gets 0.
 */
export function numberReferences(keys: (string | null | undefined)[]): RefNumber[] | null {
  const clean = keys.map((k) => (k ?? '').replace(/^#cr-split#-/, ''));
  const groups = clean.map(digitGroups);
  if (!groups.some((g) => g.length)) return null;
  if (keys.length === 1) return [{ n: 1, part: 0 }];
  const enough = MOST * keys.length;

  // Elsevier's ids.
  const ids = clean.map((k) => /(?:^|_)(h|b[a-z]{0,2}|sbref)(\d{4})([a-z]?)(?:\.(\d+))?$/i.exec(k));
  if (ids.filter(Boolean).length >= enough) {
    const under = (m: RegExpExecArray | null): boolean => m?.[1].toLowerCase() === 'h';
    const values = ids.map((m) => (m ? Number(m[2]) : NaN));
    let numbers: number[] | null;
    if (ids.some(under)) {
      // Those that aren't under another go in steps of 5. (No list with other steps was seen: it gets no numbers.)
      const own = values.filter((v, i) => ids[i] && !under(ids[i]));
      const five = own.filter((v) => v % 5 === 0);
      if (five.length < MOST * own.length || (own.length > 2 && five.every((v) => v % 10 === 0))) return null;
      numbers = ids.map((m, i) => (m && !under(m) && values[i] % 5 === 0 ? values[i] / 5 : 0));
      if (!numbers.some(Boolean)) return null;
    } else numbers = idPlaces(values, clean);
    return numbers && numbers.map((n, i) => ({ n, part: Number(ids[i]?.[4] ?? 0) || (ids[i]?.[3] ? parseInt(ids[i]?.[3] as string, 36) - 9 : 0) }));
  }

  // The first digit group that differs from key to key after the same text.
  for (let pos = 0; groups.some((g) => g.length > pos); pos++) {
    const { value: before, count } = mostCommon(groups.map((g) => g[pos]?.before));
    const alike = groups.map((g) => (before !== undefined && g[pos]?.before === before ? g : null));
    const numbers = alike.flatMap((g) => (g ? [Number(g[pos].digits)] : []));
    if (count < enough) return null;
    if (mostCommon(numbers).count >= enough) continue;

    // With two lists in one deposit, each has a [5]: this is the lists' own number then. (Wiley: `e_1_2_<list>_<number>_1`.)
    if (mostCommon(numbers).count > WORKS_MAX) return null;
    if (/^e_1_\d+_$/.test(before as string) && groups.filter((g) => g.length > pos + 2).length >= enough) return null;

    // The next group that differs orders the works under one number.
    let next = pos + 1;
    while (groups.some((g) => g.length > next) && new Set(alike.flatMap((g) => g?.[next]?.digits ?? [])).size < 2) next++;
    const parts = alike.map((g) => Number(g?.[next]?.digits ?? 0));

    const first = Math.min(...numbers);
    // Ids: Elsevier's, or those of the journal's software — unless they may be years.
    if (byFives(numbers) || (first > 100 && !numbers.every((n) => n > 1700 && n < 2100))) {
      const placed = idPlaces(alike.map((g) => (g ? Number(g[pos].digits) : NaN)), clean);
      return placed && placed.map((n, i) => ({ n, part: parts[i] }));
    }
    let toNumber = (n: number): number => n;
    if (first === 0) toNumber = (n) => n + 1;
    else if (first > 1 && /^e_1_(?:\d+_)+$/.test(before as string)) toNumber = (n) => n - 1;
    else if (first > (before ? 100 : 1)) return null;
    return alike.map((g, i) => (g ? { n: toNumber(Number(g[pos].digits)), part: parts[i] } : { n: 0, part: 0 }));
  }
  return null;
}

/** A citation group's place in a rem's rich text. */
export interface FoundGroup {
  /** Index of the rich-text element holding the group; the group's offsets are within its text. */
  elIndex: number;
  group: CitationGroup;
  /** The whole element is the group: a LaTeX element holding just "[31,32]". */
  wholeElement?: boolean;
}

// Formatting a citation may carry and still be rewritten: bold, italic, underline, highlight colour,
// text colour. Clozes, links, code and comments are left alone.
const PLAIN_FORMAT_KEYS = new Set(['i', 'text', 'b', 'l', 'u', 'h', 'tc']);

/** Every citation group in a rem's rich text that may be rewritten. */
export function scanRichText(rt: RichTextInterface | undefined | null): FoundGroup[] {
  if (!Array.isArray(rt)) return [];
  const out: FoundGroup[] = [];
  (rt as unknown[]).forEach((el, elIndex) => {
    if (typeof el === 'string') {
      for (const group of findCitationGroups(el)) out.push({ elIndex, group });
      return;
    }
    if (!el || typeof el !== 'object') return;
    const e = el as Record<string, unknown>;
    if (e.i === 'm' && typeof e.text === 'string' && Object.keys(e).every((k) => PLAIN_FORMAT_KEYS.has(k))) {
      for (const group of findCitationGroups(e.text)) out.push({ elIndex, group });
      return;
    }
    // Some PDF copies come out with the citation as a LaTeX element of its own ("$[31,32]$").
    if (e.i === 'x' && typeof e.text === 'string' && !e.block && !e.cId) {
      const text = e.text.trim();
      const found = findCitationGroups(text);
      if (found.length === 1 && found[0].start === 0 && found[0].end === text.length) {
        out.push({ elIndex, group: { ...found[0], start: 0, end: e.text.length }, wholeElement: true });
      }
    }
  });
  return out;
}

/** One group to rewrite. */
export interface GroupEdit {
  elIndex: number;
  start: number;
  end: number;
  /** The papers' docs to cite, in order. */
  remIds: string[];
  /** Numbers in the group that were NOT converted; they stay behind as "[n, m]". */
  leftover: number[];
}

/**
 * The rich text with each edited group replaced by `\cite{‹ref›, ‹ref›}` (references to the papers'
 * docs) followed by any numbers left behind. The text around a group keeps its formatting; elements
 * without an edit are untouched. Neighbouring plain strings are joined.
 */
export function rewriteRichText(rt: RichTextInterface, edits: GroupEdit[]): RichTextInterface {
  const byElement = new Map<number, GroupEdit[]>();
  for (const e of edits) {
    const list = byElement.get(e.elIndex) ?? [];
    list.push(e);
    byElement.set(e.elIndex, list);
  }
  const out: unknown[] = [];
  (rt as unknown[]).forEach((el, i) => {
    const list = byElement.get(i)?.slice().sort((a, b) => a.start - b.start);
    if (!list?.length) {
      out.push(el);
      return;
    }
    const formatted = typeof el === 'object' && el !== null && (el as { i?: string }).i === 'm';
    const text: string = typeof el === 'string' ? el : String((el as { text?: string }).text ?? '');
    const keep = (s: string): void => {
      if (s) out.push(formatted ? { ...(el as object), text: s } : s);
    };
    let pos = 0;
    for (const e of list) {
      keep(text.slice(pos, e.start));
      if (e.remIds.length) {
        out.push('\\cite{');
        e.remIds.forEach((id, k) => {
          if (k) out.push(', ');
          out.push({ i: 'q', _id: id });
        });
        out.push('}');
      }
      if (e.leftover.length) keep(`[${e.leftover.join(', ')}]`);
      pos = e.end;
    }
    keep(text.slice(pos));
  });
  const merged: unknown[] = [];
  for (const el of out) {
    const last = merged.length - 1;
    if (typeof el === 'string' && typeof merged[last] === 'string') merged[last] = (merged[last] as string) + el;
    else merged.push(el);
  }
  return merged as RichTextInterface;
}

/** The text around a group, for showing where it sits: up to `width` characters each side. */
export function contextOf(text: string, start: number, end: number, width = 70): { before: string; match: string; after: string } {
  const from = Math.max(0, start - width);
  const to = Math.min(text.length, end + width);
  return {
    before: (from > 0 ? '…' : '') + text.slice(from, start),
    match: text.slice(start, end),
    after: text.slice(end, to) + (to < text.length ? '…' : ''),
  };
}
