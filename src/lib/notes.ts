/**
 * Remnote notes -> Zotero child-note serialization.
 *
 * ONE-WAY, Remnote -> Zotero (like tags). The layout follows the Markdown mirror at
 * /Volumes/extSSD/Projects/Remnote-plugins/remnote-offline (READER_CONTRACT v7): first line is the
 * citekey hyperlinked to the doc's RemNote deep link, body bullets nested 2 spaces per level,
 * headings as #/##/###, todos as [ ]/[x], portals as "Query/portal:", and a trailing
 * "Referenced by" section. Per mo's decisions (2026-09-01): entire body verbatim (abstract
 * included), rendered to real HTML, `^remId` anchors DROPPED, Referenced by KEPT. The one thing
 * left out is RemNote's hidden References portal (see `isSearchPortal`) — it is not body content.
 * Each line reads as RemNote draws it (mo, 2026-11-06): an aliased reference as its alias, a pin as
 * 📌, clozes as {{…}}, a flashcard's back after its arrow, tags as chips, and RemNote's formatting
 * and colours — see `richTextToHtml` and `collectBody`.
 *
 * CHANGE DETECTION: we hash the SOURCE markdown and append the hash to the note as a visible
 * trailing marker. Zotero sanitizes and normalizes note HTML server-side ("the string you GET
 * back can differ from the string you POST"), so comparing rendered HTML would produce a
 * permanent phantom diff -- the same failure mode that bit the link/DOI/name fields three times.
 * Hashing the source sidesteps it, and keeping the hash IN the note means no new powerup slot
 * (slots are permanent -- see the Gotchas in CLAUDE.md).
 */
import { PORTAL_TYPE, RNPlugin, RichTextInterface, RemType } from '@remnote/plugin-sdk';

/** A Rem handle. The SDK exports the single-Rem type as PluginRem (the class is RemObject). */
type AnyRem = any;

/** Zotero's own limit is 500,000 chars of raw note HTML (Notes.inc.php $MAX_NOTE_LENGTH). */
export const ZOTERO_NOTE_MAX_CHARS = 500000;

/* ------------------------------------------------------------------ marker + hash -- */

/**
 * The trailing marker. A plain <p> on purpose: Zotero's note editor schema would drop an
 * unknown data-* attribute the moment the user edits the note, and the server sanitizer is a
 * closed-source service with no published whitelist -- but <p> is core schema and survives.
 */
// ANCHORED to the trailing paragraph on purpose. An unanchored scan would treat a hand-written
// Zotero note that merely QUOTES a marker (e.g. the user pasted one item's note under another as
// a cross-reference) as one of ours — and we would then overwrite it. Zotero's web API gives our
// HTML back byte for byte (live, 2026-09-01). Its editor doesn't: there `readNoteMark` goes by other rules.
export const NOTE_MARKER_RE = /<p>\s*remzot:([0-9a-f]{8,32})\s*<\/p>$/i;

export const extractNoteHash = (noteHtml: string): string | null => {
  const m = NOTE_MARKER_RE.exec((noteHtml || '').trim());
  return m ? m[1].toLowerCase() : null;
};

/** The rem that the first link to RemNote in a note's HTML opens, '' when there is none. */
const firstRemLinked = (html: string): string =>
  /\bhref="https:\/\/www\.remnote\.com\/w\/[^"/]+\/(?:[^"/]*-)?([^"/-]+)"/.exec(html)?.[1] ?? '';

/** The page a note was written from: the rem its first line links to (`remnoteDeepLink`), '' when that isn't a link. */
export const noteSourcePage = (noteHtml: string): string =>
  /^\s*<p>\s*<a href="https:\/\/www\.remnote\.com\//.test(noteHtml || '') ? firstRemLinked(noteHtml) : '';

/** The mark, wherever it stands in a note. */
export const MARK_RE = /\bremzot:([0-9a-f]{8,32})\b/gi;

/** What says that Remzot wrote a note. */
export interface NoteMark {
  /** The hash of the text it was written from. */
  hash: string;
  /** The page it was written from, by its title's link; '' if there is none. */
  page: string;
  /** Zotero's editor has saved it since: it was edited there, or opened with a picture in it. */
  resaved: boolean;
}

/**
 * Remzot's mark on a note; null when the note is not Remzot's.
 *
 * Zotero's editor puts a note into a frame of its own when it saves it, and the mark is no longer the last thing in it.
 * Until 2026-12-26 such a note passed for one of the user's, and its page got a second one (R-083). The editor saves when
 * the note is edited, and already when one with a picture is opened, since it takes the picture in; the two can't be told
 * apart. In the frame the user may have written anywhere, above the title and behind the mark too. So there the mark alone
 * says that the note is Remzot's, and the first link to RemNote, which is the title's, whose it is. That takes in a note of
 * the user's that quotes a whole Remzot note; so a `resaved` note is never replaced unasked. Without the mark it is the
 * user's.
 */
export const readNoteMark = (noteHtml: string): NoteMark | null => {
  const html = (noteHtml || '').trim();
  const hash = extractNoteHash(html);
  if (hash) return { hash, page: noteSourcePage(html), resaved: false };
  const inside = /^<div\b[^>]*\bdata-schema-version=[^>]*>([\s\S]*)<\/div>$/i.exec(html)?.[1] ?? '';
  const mark = [...inside.matchAll(MARK_RE)].pop();
  return mark ? { hash: mark[1].toLowerCase(), page: firstRemLinked(inside), resaved: true } : null;
};

/**
 * FNV-1a over 2x32 bits -> 16 hex chars. Synchronous (crypto.subtle is async and needs a secure
 * context), dependency-free, and collision-safe enough to decide "did this note change".
 */
export const hashNoteSource = (s: string): string => {
  let h1 = 0x811c9dc5;
  let h2 = 0x01000193;
  for (let i = 0; i < s.length; i += 1) {
    const c = s.charCodeAt(i);
    h1 ^= c;
    h1 = Math.imul(h1, 0x01000193) >>> 0;
    h2 = (h2 + c) >>> 0;
    h2 = Math.imul(h2, 0x85ebca6b) >>> 0;
    h2 ^= h2 >>> 13;
  }
  const hex = (n: number) => (n >>> 0).toString(16).padStart(8, '0');
  return hex(h1) + hex(h2);
};

/* ------------------------------------------------------------------------- helpers -- */

export const escapeHtml = (s: string): string =>
  s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');

/** RemNote's "Copy link" form: /w/<kb>/<name-slug>-<remId>. The slug is cosmetic; the id resolves. */
export const remnoteDeepLink = (kbId: string, remId: string, name: string): string => {
  const slug = (name || '')
    .replace(/[^A-Za-z0-9\s-]/g, '')
    .replace(/\s+/g, '-')
    .slice(0, 80)
    .replace(/-+$/, '');
  return `https://www.remnote.com/w/${kbId}/${slug ? `${slug}-${remId}` : remId}`;
};

/** RICH_TEXT_FORMATTING values, inlined so a missing SDK export can't break the build. */
const FMT = {
  BOLD: 'b',
  ITALIC: 'l',
  UNDERLINE: 'u',
  INLINE_CODE: 'q',
  CODE: 'code',
  STRIKETHROUGH: 'str',
  SUBSCRIPT: 'sub',
  SUPERSCRIPT: 'sup',
  HIGHLIGHT: 'h',
  TEXT_COLOR: 'tc',
  CLOZE: 'cId',
  /** A REM id, not a URL: for a web link, a Link rem whose address is its URL property. */
  INLINE_LINK: 'qId',
  DEPRECATED_LINK: 'url',
};

/** What RemNote draws in place of a pinned highlight. */
const PIN = '\u{1F4CC}';

/** The arrows RemNote draws between a flashcard's front and back. */
const ARROW = { forward: '→', backward: '←', both: '↔' };

/**
 * RemNote's colour palette (light theme), read off its editor on 2026-11-06. A text run's highlight
 * (`h`) and text colour (`tc`) are 1–6; a rem's own highlight comes back by name.
 */
const RN_COLOUR_NAMES = ['red', 'orange', 'yellow', 'green', 'purple', 'blue'];
const RN_HIGHLIGHT_CSS = ['#ffe5e9', '#ffe8dd', '#fff8d9', '#d1ffee', '#f6ebff', '#d4f0ff'];
const RN_TEXT_CSS = ['#e6193f', '#ff8d1f', '#ffc002', '#00b16f', '#9b52ff', '#4b73ff'];
/** RemNote draws a rem's tags as grey chips beside it. */
const TAG_CHIP_CSS = '#eceef4';

/** A RemNote colour — palette number, colour name or CSS colour — as CSS; undefined if there is none. */
export const remnoteColour = (v: unknown, palette: string[]): string | undefined => {
  if (typeof v === 'number') return palette[v - 1];
  if (typeof v !== 'string' || !v) return undefined;
  if (/^\d$/.test(v)) return palette[Number(v) - 1];
  const named = RN_COLOUR_NAMES.indexOf(v.toLowerCase());
  if (named >= 0) return palette[named];
  return /^(#[0-9a-f]{3,8}|rgba?\([\d\s.,%]+\))$/i.test(v) ? v : undefined;
};

/**
 * RemNote stores pasted/uploaded files as `%LOCAL_FILE%<id>`, which is meaningless outside RemNote.
 * The same id is the object key on RemNote's public S3 bucket, so a real URL is pure substitution.
 */
const REMNOTE_FILE_PREFIX = '%LOCAL_FILE%';
const REMNOTE_S3_BASE = 'https://remnote-user-data.s3.amazonaws.com/';

export const resolveRemnoteFileUrl = (url: string): string =>
  url.startsWith(REMNOTE_FILE_PREFIX)
    ? REMNOTE_S3_BASE + url.slice(REMNOTE_FILE_PREFIX.length)
    : url;

/**
 * Resolves a rem reference id to its display name. Async because it may hit the host. `el` is the
 * reference element itself, so a resolver can tell a DELETED target (`deletedRefText`) from one it
 * merely couldn't read.
 */
export type RefResolver = (remId: string, el?: any) => Promise<string>;

/**
 * What RemNote shows for a reference that carries an alias: the alias's text. `fallback` resolves
 * the target's own name, for when the alias can't be read.
 */
export type AliasResolver = (el: { _id: string; aliasId: string }, fallback: RefResolver) => Promise<string>;

/** Options for the plain-text rendering — the one the HASH sees. */
export interface PlainOptions {
  alias?: AliasResolver;
  /**
   * Render as Remzot did before 2026-11-06 — every reference as its target's name, pins and aliases
   * included, and no cloze marks — so `buildNoteForDoc` can reproduce the hashes of older notes.
   */
  legacy?: boolean;
  /** Whether a reference's target was not found this run (the resolver records it). See `deletedRefText`. */
  gone?: (remId: string) => boolean;
}

/** Options for the HTML rendering. HTML is never hashed, so these lookups can't move a note. */
export interface HtmlOptions {
  alias?: AliasResolver;
  /** A RemNote link to a rem (references, pins, tags); undefined when the knowledge base is unknown. */
  remLink?: (remId: string, name?: string) => string | undefined;
  /** The web address behind an inline link: the URL of the Link rem it names. Rich pass only. */
  linkUrl?: (remId: string) => Promise<string | undefined>;
  /** A referenced rem's own highlight — RemNote shows references to PDF highlights in it. Rich pass only. */
  refHighlight?: (remId: string) => Promise<string | undefined>;
  /** As in `PlainOptions`. */
  gone?: (remId: string) => boolean;
}

/** Options for `collectBody`: the HTML options, plus where to report what could not be read. */
export interface CollectOptions extends HtmlOptions {
  /**
   * Called for every part of the body that RemNote could not hand over: a bullet a rem lists as its
   * child that came back from no read, or the whole subtree when `getDescendants` fails. The lines
   * are then MISSING from the build, so the caller must not push it (R-034, R-062).
   */
  missing?: (remId: string) => void;
}

const isAliased = (el: any): boolean => typeof el.aliasId === 'string' && !!el.aliasId && el.aliasId !== el._id;

/** A reference as RemNote shows it: its alias when it carries one, else the target's name. */
const refText = (el: any, ref: RefResolver, alias?: AliasResolver): Promise<string> =>
  alias && isAliased(el) ? alias(el, ref) : ref(el._id, el);

/** What RemNote writes before the text of a reference whose rem was deleted. */
const DELETED_BULLET = 'Deleted Bullet';

/**
 * The text RemNote keeps on a reference whose rem was DELETED — `textOfDeletedRem`, the rem's text
 * after its ancestors' (" | "-joined) — or undefined when the element carries none. RemNote draws
 * such a reference as "*Deleted Bullet*: <that text>" once the rem can't be found (its reference
 * component); a missing rem WITHOUT this text is drawn as "Missing Bullet", and Remzot can't tell that
 * from a read that failed, so it stays unreadable (R-034). RemNote never clears the text when the rem
 * is restored, so it counts only when the target is really gone.
 */
export const deletedRefText = (el: any): string | undefined =>
  el && typeof el === 'object' && Array.isArray(el.textOfDeletedRem)
    ? plainNameText(el.textOfDeletedRem).trim()
    : undefined;

/** The deleted rem's text when `el` is a reference RemNote would draw as deleted, else undefined. */
const deletedTarget = (el: any, gone?: (remId: string) => boolean): string | undefined => {
  const t = deletedRefText(el);
  return t !== undefined && !!gone?.(el._id) ? t : undefined;
};

/** The reference element when a text is nothing but one reference (blank strings aside), else undefined. */
const soleReference = (rt: unknown): any | undefined => {
  if (!Array.isArray(rt)) return undefined;
  const parts = rt.filter((el) => !(typeof el === 'string' && !el.trim()));
  return parts.length === 1 && (parts[0] as any)?.i === 'q' && typeof (parts[0] as any)._id === 'string'
    ? parts[0]
    : undefined;
};

/** Does a rich text hold anything — a non-blank string or any element? */
const hasContent = (rt: unknown): boolean =>
  Array.isArray(rt) && rt.some((el) => (typeof el === 'string' ? !!el.trim() : !!el));

/**
 * Clozes in RemNote's own `{{…}}` syntax. One cloze can span several runs (a bold word inside it),
 * all carrying its `cId`, so the braces open and close where the id changes, not per element.
 */
const clozeMarks = (out: string[]) => {
  let open: string | null = null;
  return {
    at(el: any): void {
      const id = el && typeof el === 'object' && typeof el[FMT.CLOZE] === 'string' && el[FMT.CLOZE] ? el[FMT.CLOZE] : null;
      if (id === open) return;
      if (open) out.push('}}');
      if (id) out.push('{{');
      open = id;
    },
    end(): void {
      if (open) out.push('}}');
      open = null;
    },
  };
};

/**
 * RichText -> plain text. Purely local: RichTextInterface is plain JS objects already carried on
 * every RemObject, so this costs ZERO host round-trips (plugin.richText.toString would cost one
 * per rem). Rem references resolve through the caller's cache; an aliased one costs one call.
 */
export const richTextToPlain = async (
  rt: RichTextInterface | undefined,
  ref: RefResolver,
  opts: PlainOptions = {}
): Promise<string> => {
  if (!rt || !Array.isArray(rt)) return '';
  const out: string[] = [];
  const cloze = opts.legacy ? null : clozeMarks(out);
  for (const el of rt as any[]) {
    cloze?.at(el);
    if (typeof el === 'string') {
      out.push(el);
      continue;
    }
    if (!el || typeof el !== 'object') continue;
    switch (el.i) {
      case 'm':
        out.push(el.text ?? '');
        break;
      case 'q': {
        // Before 2026-11-06 every reference was its target's name — '' for one that can't be found.
        if (opts.legacy) {
          out.push(await ref(el._id, el));
          break;
        }
        // A pin is drawn as 📌 after the text it was copied from — not as that text a second time.
        if (el.pin) {
          out.push(PIN);
          break;
        }
        const name = await refText(el, ref, opts.alias);
        const deleted = name ? undefined : deletedTarget(el, opts.gone);
        out.push(deleted === undefined ? name : `${DELETED_BULLET}: ${deleted}`.trim());
        break;
      }
      case 'x':
        out.push(`$${el.text ?? ''}$`);
        break;
      case 'i':
        // The URL is part of the hashed text ON PURPOSE: swapping an image must re-push the note,
        // and it scopes the 2026-09-01 image change to the few docs that actually contain one.
        out.push(el.url ? `![${el.title ?? ''}](${resolveRemnoteFileUrl(el.url)})` : '[image]');
        break;
      case 'a':
        out.push('[audio]');
        break;
      case 'n':
        out.push(el.text ?? '');
        break;
      case 'u':
        // An old web link. Left out until 2026-12-25 (review F35), so the older format still leaves it out.
        if (!opts.legacy) out.push(el.title || el.url || '');
        break;
      default:
        break;
    }
  }
  cloze?.end();
  return out.join('');
};

/**
 * A text computed locally: strings, the text of formatted-text, LaTeX and annotation elements, and an old
 * web link's title. Images, audio and references add nothing.
 */
const plainNameText = (rt: RichTextInterface): string =>
  (rt as any[])
    .map((el) =>
      typeof el === 'string'
        ? el
        : el?.i === 'm' || el?.i === 'x' || el?.i === 'n'
        ? el.text ?? ''
        : el?.i === 'u'
        ? el.title ?? el.url ?? ''
        : ''
    )
    .join('');

/**
 * Have RemNote load the rems a text points at, and the ones THEIR texts point at. Its `richText.toString`
 * reads a reference from memory only: one to a rem not loaded this session adds nothing, which is how a star
 * rating — an option whose text is a reference to its page — read as empty (R-075). RemNote's own
 * `toStringAsync`, which plugins don't get, loads them first in the same way.
 *
 * Returns the rems it didn't hand over: each leaves a hole in the text ("Phase " for "Phase ‹A›"), except behind a
 * reference marked as deleted, which has no text any more. Never throws.
 */
async function loadReferences(plugin: RNPlugin, rt: RichTextInterface): Promise<string[]> {
  const refs = (t: RichTextInterface | undefined): any[] =>
    ((Array.isArray(t) ? t : []) as any[]).filter((el) => el?.i === 'q' && el._id);
  const asked = new Set<string>();
  const there = new Map<string, AnyRem>();
  try {
    let ids = refs(rt).map((el) => el._id as string);
    while (ids.length) {
      ids.forEach((id) => asked.add(id));
      const found = ((await plugin.rem.findMany([...new Set(ids)])) ?? []).filter((r) => r?._id);
      found.forEach((r) => there.set(r._id, r));
      ids = found.flatMap((r) => [...refs(r.text), ...refs(r.backText)]).map((el) => el._id as string).filter((id) => !asked.has(id));
    }
  } catch {
    /* what was not loaded counts as missing below */
  }
  const seen = new Set<string>();
  const missing: string[] = [];
  const check = (t: RichTextInterface | undefined): void =>
    refs(t).forEach((el) => {
      if (seen.has(el._id)) return;
      seen.add(el._id);
      const rem = there.get(el._id);
      if (rem) check(rem.text);
      else if (deletedRefText(el) === undefined) missing.push(el._id);
    });
  check(rt);
  return missing;
}

/** When these rems were last waited for (`aMomentLater`). */
const waitedFor = new WeakMap<RNPlugin, Map<string, number>>();

/**
 * Now and then RemNote answers nothing for a rem that is there, and gives it a moment later. So wait that moment
 * before asking for these again, and return true; or return false at once when each of them had its wait in the
 * last ten seconds: a Status or tag that 1,600 papers share must not cost 1,600 waits.
 */
export async function aMomentLater(plugin: RNPlugin, ids: string[]): Promise<boolean> {
  const known = waitedFor.get(plugin) ?? new Map<string, number>();
  waitedFor.set(plugin, known);
  if (ids.every((id) => Date.now() - (known.get(id) ?? 0) < 10_000)) return false;
  await new Promise<void>((r) => setTimeout(r, 200));
  ids.forEach((id) => known.set(id, Date.now()));
  return true;
}

/**
 * `plugin.richText.toString`, which REJECTS a whole text over one of RemNote's own elements — an image upload's
 * leftover `percent`, an image occlusion's `blocks`, an old web link (CLAUDE.md Gotchas, R-032, R-075). The
 * elements are then read one by one, and only the refused one goes through `plainNameText`.
 */
const hostText = async (plugin: RNPlugin, rt: RichTextInterface): Promise<string> => {
  try {
    return await plugin.richText.toString(rt);
  } catch {
    const parts = await Promise.all(
      rt.map(async (el) => {
        if (typeof el === 'string') return el;
        try {
          return await plugin.richText.toString([el]);
        } catch {
          return plainNameText([el]);
        }
      })
    );
    return parts.join('');
  }
};

/**
 * A text to SHOW, with the rems it points at loaded first; what can't be read is left out of it. Never throws:
 * every caller reads names in a loop, and one odd rem used to fail a whole note, library index or preview.
 */
export const safeRichTextToString = async (
  plugin: RNPlugin,
  rt: RichTextInterface | undefined
): Promise<string> => {
  if (!rt || !Array.isArray(rt)) return '';
  await loadReferences(plugin, rt);
  return hostText(plugin, rt);
};

/** A text as it reads now, and the rems RemNote didn't hand over: each leaves a hole in it. */
export interface TextRead {
  text: string;
  missing: string[];
}

/** The same, but what isn't there is asked for once more a moment later, and what still isn't is told. Never throws. */
export const readRichText = async (plugin: RNPlugin, rt: RichTextInterface | undefined): Promise<TextRead> => {
  if (!rt || !Array.isArray(rt)) return { text: '', missing: [] };
  let missing = await loadReferences(plugin, rt);
  if (missing.length && (await aMomentLater(plugin, missing))) missing = await loadReferences(plugin, rt);
  return { text: await hostText(plugin, rt), missing };
};

/**
 * A text to DECIDE or WRITE by: null when part of it can't be read, also not a moment later (review F2: "Phase"
 * for "Phase A" went into 300 notes and was cached for the run). Never throws.
 */
export const wholeRichText = async (plugin: RNPlugin, rt: RichTextInterface | undefined): Promise<string | null> => {
  const { text, missing } = await readRichText(plugin, rt);
  return missing.length ? null : text;
};

/**
 * RichText -> inline HTML as RemNote draws it: bold/italic/underline/code/strikethrough, sub- and
 * superscript, highlight and text colours, clozes as `{{…}}`, inline links, references (linked back
 * to RemNote, in the highlight colour of a PDF highlight) and pins as a linked 📌. Every mark used is
 * in the Zotero note-editor schema (zotero/note-editor src/core/schema/marks.js), so nothing is
 * dropped when the note is edited there.
 */
export const richTextToHtml = async (
  rt: RichTextInterface | undefined,
  ref: RefResolver,
  opts: HtmlOptions = {}
): Promise<string> => {
  if (!rt || !Array.isArray(rt)) return '';
  const out: string[] = [];
  const cloze = clozeMarks(out);
  for (const el of rt as any[]) {
    cloze.at(el);
    if (typeof el === 'string') {
      out.push(escapeHtml(el));
      continue;
    }
    if (!el || typeof el !== 'object') continue;
    if (el.i === 'q') {
      if (el.pin) {
        const pinHref = opts.remLink?.(el._id);
        out.push(pinHref ? `<a href="${escapeHtml(pinHref)}">${PIN}</a>` : PIN);
        continue;
      }
      const name = await refText(el, ref, opts.alias);
      const deleted = name ? undefined : deletedTarget(el, opts.gone);
      if (deleted !== undefined) {
        // As RemNote draws it — and with no link: the rem it would open is gone.
        out.push(`<em>${DELETED_BULLET}</em>:${deleted ? ` ${escapeHtml(deleted)}` : ''}`);
        continue;
      }
      let piece = escapeHtml(name);
      const href = name ? opts.remLink?.(el._id, name) : undefined;
      if (href) piece = `<a href="${escapeHtml(href)}">${piece}</a>`;
      const bg = opts.refHighlight ? remnoteColour(await opts.refHighlight(el._id), RN_HIGHLIGHT_CSS) : undefined;
      if (bg && name) piece = `<span style="background-color: ${bg}">${piece}</span>`;
      out.push(piece);
      continue;
    }
    if (el.i === 'x') {
      out.push(`<code>${escapeHtml(el.text ?? '')}</code>`);
      continue;
    }
    if (el.i === 'i') {
      // A real <img>, with RemNote's `%LOCAL_FILE%` rewritten to its public S3 URL.
      //
      // Verified 2026-09-01: the Zotero SERVER preserves <img src> byte-identically, but the
      // note-editor hard-blocks remote loading (`// Disable remote image loading` —
      // note-editor/src/core/node-views/image.js), so the WEB library shows only alt text. The
      // DESKTOP client, however, silently downloads the image on first opening the note and
      // converts it into an embedded_image attachment, after which it renders everywhere — at the
      // cost of the 300 MB file quota. mo chose that trade knowingly (2026-09-01); if storage ever
      // runs short, revert this branch to emitting a link.
      const src = resolveRemnoteFileUrl(el.url ?? '');
      if (!src) {
        out.push('[image]');
        continue;
      }
      out.push(`<img src="${escapeHtml(src)}" alt="${escapeHtml(el.title ?? '')}">`);
      continue;
    }
    if (el.i === 'u') {
      const label = escapeHtml(el.title || el.url || '');
      out.push(el.url ? `<a href="${escapeHtml(el.url)}">${label}</a>` : label);
      continue;
    }
    if (el.i === 'a') {
      out.push('[audio]');
      continue;
    }
    if (el.i !== 'm' && el.i !== 'n') continue;
    let piece = escapeHtml(el.text ?? '');
    if (el[FMT.INLINE_CODE] || el[FMT.CODE]) piece = `<code>${piece}</code>`;
    if (el[FMT.BOLD]) piece = `<strong>${piece}</strong>`;
    if (el[FMT.ITALIC]) piece = `<em>${piece}</em>`;
    if (el[FMT.UNDERLINE]) piece = `<u>${piece}</u>`;
    if (el[FMT.STRIKETHROUGH]) piece = `<s>${piece}</s>`;
    if (el[FMT.SUBSCRIPT]) piece = `<sub>${piece}</sub>`;
    else if (el[FMT.SUPERSCRIPT]) piece = `<sup>${piece}</sup>`;
    const colour = remnoteColour(el[FMT.TEXT_COLOR], RN_TEXT_CSS);
    if (colour) piece = `<span style="color: ${colour}">${piece}</span>`;
    const bg = remnoteColour(el[FMT.HIGHLIGHT], RN_HIGHLIGHT_CSS);
    if (bg) piece = `<span style="background-color: ${bg}">${piece}</span>`;
    // `qId` names a REM — for a web link, a Link rem holding the address. Until 2026-11-06 the id
    // itself went into href, so every such link was broken in Zotero.
    const linkId = el[FMT.INLINE_LINK];
    const oldUrl = el[FMT.DEPRECATED_LINK];
    const href =
      typeof linkId === 'string' && linkId
        ? (opts.linkUrl && (await opts.linkUrl(linkId))) || opts.remLink?.(linkId)
        : typeof oldUrl === 'string' && oldUrl
        ? oldUrl
        : undefined;
    if (href) piece = `<a href="${escapeHtml(href)}">${piece}</a>`;
    out.push(piece);
  }
  cloze.end();
  return out.join('');
};

/* --------------------------------------------------------------------- the doc body -- */

/** One rendered body line. `kind` drives both the Markdown and the HTML rendering. */
export interface NoteLine {
  depth: number;
  /** Plain text — this is what the Markdown rendering and therefore the HASH sees. */
  text: string;
  /**
   * The line as Remzot wrote it before 2026-11-06 (front only, every reference as its target's
   * name, no cloze marks) — only for the hashes older notes carry (`buildNoteForDoc`).
   */
  legacyText?: string;
  /** Inline HTML for the same content, as RemNote draws it (see `richTextToHtml`). */
  html: string;
  kind: 'bullet' | 'heading' | 'todo-done' | 'todo-open' | 'portal' | 'document';
  headingLevel?: 1 | 2 | 3;
  url?: string;
  /**
   * The line belongs to RemNote's hidden References portal (or sits under it). Never written to
   * Zotero; collected only so the hash notes had before these were skipped can be reproduced.
   */
  hidden?: boolean;
  /** The line belongs to a page inside this page (rich pass only). Its text is hashed, but it isn't written. */
  nested?: boolean;
}

/** An empty bullet. It is written when something lies under it, so that this keeps its place, but never hashed. */
export const isBlankLine = (l: NoteLine): boolean => !l.text && l.kind === 'bullet';

export interface NoteSource {
  /** Citekey / doc name -- the note's first line, and therefore its Zotero title. */
  title: string;
  /**
   * RemNote deep link for the first line. OPTIONAL: building it needs the knowledge-base id, and
   * if that can't be resolved the note must still be pushed -- the title just renders unlinked
   * rather than the whole feature going silent.
   */
  docUrl?: string;
  lines: NoteLine[];
  referencedBy: { name: string; url?: string }[];
}

const swallow = async <T,>(p: Promise<T>, fallback: T): Promise<T> => {
  try {
    return await p;
  } catch {
    return fallback;
  }
};

/**
 * Is this rem a SEARCH portal? RemNote keeps every document's References section — the
 * "N References · Hide" panel at the bottom — as one of these, stored INSIDE the document
 * (`query:<the doc>`, with portals under it), and makes it the first time a doc with backlinks is
 * shown. It never appears in the doc, but `getChildrenRem()` returns it, so the notes writer and the
 * Items scan must skip it (R-031; confirmed by experiment 2026-11-05). Only portals pay a host call.
 */
export const isSearchPortal = async (rem: AnyRem): Promise<boolean> =>
  rem?.type === RemType.PORTAL &&
  (await swallow(Promise.resolve(rem.getPortalType?.()), undefined)) === PORTAL_TYPE.SEARCH_PORTAL;

/**
 * Is this child one of RemNote's own powerup property rems rather than user content?
 * Only the doc's DIRECT children need this test -- anything under a genuine body bullet is body
 * content -- which keeps it to ~1 call per direct child instead of one per descendant.
 */
export const isPropertyRem = async (rem: AnyRem): Promise<boolean> => {
  const checks = ['isPowerupProperty', 'isPowerupSlot', 'isSlot', 'isPowerupEnum'];
  for (const name of checks) {
    if (typeof rem?.[name] !== 'function') continue;
    if (await swallow(Promise.resolve(rem[name]()), false)) return true;
  }
  return false;
};

/**
 * Collect a doc's body as flat, depth-tagged lines.
 *
 * `rich` = false is the CHEAP pass used for hashing: one getDescendants() call plus local
 * rich-text flattening, no per-rem property round-trips. `rich` = true additionally resolves
 * heading level / todo state / sub-document links, and is only worth paying for on the items
 * whose hash actually changed.
 *
 * Lines from RemNote's hidden References portal come back flagged `hidden`, their links resolved
 * through `refHidden` (default `ref`) so a caller can keep them out of its unreadable-link count.
 *
 * A line is drawn as RemNote draws it: a flashcard's back after its arrow, and — rich pass only, as
 * each costs a call per rem — the card's real direction, the rem's own highlight and its tags. The
 * hashed `text` takes the back with a plain → (direction, highlight and tags are HTML only, like
 * headings and todos). `legacyText` is the line as older notes had it. A line comes back if either
 * text is non-empty, or it is not a plain bullet; the caller picks per format.
 *
 * Below the top level the walk follows `getDescendants()` — RemNote's complete answer, in document
 * order — and never a rem's own `children` list alone: RemNote fills that list only for rems it has
 * loaded this session, so in a fresh session it comes back EMPTY and every nested line was lost (all
 * 316 rewrites of mo's main account's first 0.6.2 preview, 2026-12-01; R-062). Anything a rem lists
 * that no read returned goes to `opts.missing`. A top-level row holding nothing but a reference to a
 * deleted rem — a deleted property's row — is left out, as notes before 0.6.3 had it; what lies under
 * it is kept. An empty bullet comes back when it has something under it.
 *
 * Both passes give the same texts in the same order, so a caller can tell that one of them missed a line
 * (review F11). That is why the rich pass, too, reads the pages inside a page, as `nested` lines.
 */
export const collectBody = async (
  plugin: RNPlugin,
  doc: AnyRem,
  ref: RefResolver,
  rich: boolean,
  refHidden: RefResolver = ref,
  opts: CollectOptions = {}
): Promise<NoteLine[]> => {
  let children: AnyRem[];
  try {
    children = (await doc.getChildrenRem()) ?? [];
  } catch {
    // Nothing of the body can be known — and a body is never assumed empty.
    opts.missing?.(doc._id);
    return [];
  }
  const roots: AnyRem[] = [];
  for (const c of children) {
    if (!(await isPropertyRem(c))) roots.push(c);
  }

  // One host call gets the whole subtree, in document order (RemNote collects it child list by child
  // list, then reads each rem, leaving out any read that fails). Each RemObject carries its true `parent`,
  // which is what the walk follows.
  let all: AnyRem[] = [];
  let descendantsRead = true;
  try {
    all = (await doc.getDescendants()) ?? [];
  } catch {
    // Nothing below the top level can be known — and a body is never assumed flat.
    descendantsRead = false;
    opts.missing?.(doc._id);
  }
  const byId = new Map<string, AnyRem>();
  const kidsOf = new Map<string, AnyRem[]>();
  for (const r of all) {
    if (!r?._id) continue;
    byId.set(r._id, r);
    if (typeof r.parent === 'string') {
      const list = kidsOf.get(r.parent);
      if (list) list.push(r);
      else kidsOf.set(r.parent, [r]);
    }
  }
  // The reads must agree, since RemNote drops a rem whose read fails without a word. getDescendants() starts
  // from the same child list as getChildrenRem(): a top-level rem one returned and the other didn't — or one
  // the doc's own list names that neither did — means part of the body is missing. So does a rem whose
  // parent no read returned. (A missing bullet with nothing under it, in a session where RemNote hasn't
  // loaded the doc, leaves no trace: the mass-rewrite guard covers that.)
  const childIds = new Set(children.map((c) => c?._id));
  if (descendantsRead) {
    for (const r of roots) if (r?._id && !byId.has(r._id)) opts.missing?.(r._id);
    for (const r of kidsOf.get(doc._id) ?? []) if (!childIds.has(r._id) && !(await isPropertyRem(r))) opts.missing?.(r._id);
    for (const r of all)
      if (r?._id && typeof r.parent === 'string' && r.parent !== doc._id && !byId.has(r.parent)) opts.missing?.(r.parent);
  }
  for (const id of Array.isArray(doc.children) ? (doc.children as string[]) : []) {
    if (childIds.has(id) || byId.has(id)) continue;
    // Only a rem that is still the doc's child counts: the list is a cache, and may name one since moved.
    const r = await swallow(Promise.resolve(plugin.rem.findOne(id)), undefined as AnyRem);
    if (r?.parent === doc._id && !(await isPropertyRem(r))) opts.missing?.(id);
  }
  if (!roots.length) return [];

  /** A portal's kind, read once: RemNote's search portal, another portal, or unknown (the read failed). */
  const portalKinds = new Map<string, 'search' | 'other' | 'unknown'>();
  const portalKind = async (rem: AnyRem): Promise<'search' | 'other' | 'unknown'> => {
    let kind = portalKinds.get(rem._id);
    if (kind) return kind;
    try {
      kind = (await rem.getPortalType?.()) === PORTAL_TYPE.SEARCH_PORTAL ? 'search' : 'other';
    } catch {
      kind = 'unknown';
    }
    portalKinds.set(rem._id, kind);
    return kind;
  };

  /**
   * A rem's children in document order. Those `getDescendants()` returned under it, less the search
   * portals a rem's own `children` list never names (the walk never went into them); then anything that
   * list names which no read returned — reported missing, except inside a hidden portal (never pushed).
   */
  const childrenOf = async (rem: AnyRem, hidden: boolean): Promise<AnyRem[]> => {
    const listed: string[] = Array.isArray(rem.children) ? rem.children : [];
    const listedSet = new Set(listed);
    const found = kidsOf.get(rem._id) ?? [];
    const out: AnyRem[] = [];
    for (const k of found) {
      if (!listedSet.has(k._id) && k?.type === RemType.PORTAL && (await portalKind(k)) === 'search') continue;
      out.push(k);
    }
    const foundIds = new Set(found.map((k) => k._id));
    for (const id of listed) {
      if (foundIds.has(id)) continue;
      const k = byId.get(id);
      if (k) out.push(k);
      else if (!hidden) opts.missing?.(id);
    }
    return out;
  };

  const lines: NoteLine[] = [];
  const seen = new Set<string>();
  // The cheap pass makes no lookups beyond names and aliases; the rich pass may follow links and
  // read the highlight colour of what a reference points at.
  const htmlOpts: HtmlOptions = rich ? opts : { alias: opts.alias, remLink: opts.remLink, gone: opts.gone };
  const tagCache = new Map<string, string | null>(); // tag id → its chip label, or null for a powerup

  /** A rem's user tags as RemNote's grey chips. Powerups (Todo, Header, PDF Highlight…) never show as chips. */
  const tagChips = async (rem: AnyRem): Promise<string> => {
    const chips: string[] = [];
    for (const t of await swallow(Promise.resolve(rem.getTagRems?.()), [] as AnyRem[])) {
      if (!t?._id) continue;
      let label = tagCache.get(t._id);
      if (label === undefined) {
        const powerup = await swallow(Promise.resolve(t.isPowerup?.()), false);
        const name = powerup ? '' : (await safeRichTextToString(plugin, t.text)).trim();
        label = name ? `#${name}` : null;
        tagCache.set(t._id, label);
      }
      if (!label) continue;
      const href = opts.remLink?.(t._id, label.slice(1));
      const inner = href ? `<a href="${escapeHtml(href)}">${escapeHtml(label)}</a>` : escapeHtml(label);
      chips.push(`<span style="background-color: ${TAG_CHIP_CSS}">${inner}</span>`);
    }
    return chips.join(' ');
  };

  const walk = async (rem: AnyRem, depth: number, underHidden: boolean, isRoot: boolean, nested: boolean): Promise<void> => {
    if (!rem?._id || seen.has(rem._id)) return;
    seen.add(rem._id);

    // RemNote's hidden References portal — and any search portal — is still walked, flagged, never pushed,
    // so the hash a note carried before these were skipped can be reproduced (see `buildNoteForDoc`). A
    // portal whose kind can't be read might be one: the note is held rather than risk pushing it.
    let hidden = underHidden;
    if (!hidden && rem.type === RemType.PORTAL) {
      const kind = await portalKind(rem);
      if (kind === 'unknown') {
        opts.missing?.(rem._id);
        return;
      }
      hidden = kind === 'search';
    }
    const resolve = hidden ? refHidden : ref;
    // A row holding nothing but a reference to a rem that is gone is the row of a property that no longer
    // exists (R-062) when RemNote marked the reference as deleted (any depth: 9,229 top-level rows of a deleted
    // template in mo's paper docs, and 18 nested rows of two others) or, at the top level, when it has a
    // value (245 rows pointing at rems that never existed). It is left out, as every note before 0.6.3 had
    // it (its front read ''), its lookup not counted as unreadable; what lies under it is kept. A top-level
    // row of that shape whose target exists has no value in mo's library (1,604 rows, all references to
    // highlights), so a failed read of one is still held back.
    const soleRef = !hidden ? soleReference(rem.text) : undefined;
    let orphanRow = false;
    if (soleRef && isRoot && rem.type !== RemType.PORTAL && hasContent(rem.backText)) {
      // Decided on this lookup alone: `gone` follows the latest read of each target.
      await refHidden(soleRef._id, soleRef);
      orphanRow = !!opts.gone?.(soleRef._id);
    }
    const front = orphanRow
      ? ''
      : (await richTextToPlain(rem.text, resolve, { alias: opts.alias, gone: opts.gone })).trim();
    if (!orphanRow && soleRef && deletedTarget(soleRef, opts.gone) !== undefined) orphanRow = true;
    let html = orphanRow || nested ? '' : (await richTextToHtml(rem.text, resolve, htmlOpts)).trim();
    // A flashcard shows its back after an arrow; a concept's front in bold, a descriptor's in italic.
    const backRt =
      !orphanRow && rem.type !== RemType.PORTAL && Array.isArray(rem.backText) && rem.backText.length
        ? rem.backText
        : undefined;
    const back = backRt ? (await richTextToPlain(backRt, resolve, { alias: opts.alias, gone: opts.gone })).trim() : '';
    const text = orphanRow ? '' : back ? `${front} ${ARROW.forward} ${back}`.trim() : front;
    if (back && !nested) {
      if (rem.type === RemType.CONCEPT) html = `<strong>${html}</strong>`;
      else if (rem.type === RemType.DESCRIPTOR) html = `<em>${html}</em>`;
      const dir = rich ? await swallow(Promise.resolve(rem.getPracticeDirection?.()), undefined as any) : undefined;
      const arrow = dir === 'both' ? ARROW.both : dir === 'backward' ? ARROW.backward : ARROW.forward;
      html = `${html} ${arrow} ${(await richTextToHtml(backRt, resolve, htmlOpts)).trim()}`.trim();
    }
    // Before 2026-11-06: the front only, with every reference as its target's name. Looked up through
    // `refHidden`, which never counts an unreadable link — this text is never pushed.
    const legacyText = (await richTextToPlain(rem.text, refHidden, { legacy: true })).trim();
    if (rich && !hidden && html) {
      // A rem's own highlight colours its whole row in RemNote; its tags sit at the end.
      const hl = remnoteColour(await swallow(Promise.resolve(rem.getHighlightColor?.()), undefined as any), RN_HIGHLIGHT_CSS);
      if (hl) html = `<span style="background-color: ${hl}">${html}</span>`;
      const chips = await tagChips(rem);
      if (chips) html = `${html} ${chips}`;
    }
    let kind: NoteLine['kind'] = 'bullet';
    let headingLevel: NoteLine['headingLevel'];
    let url: string | undefined;

    if (rem.type === RemType.PORTAL) {
      kind = 'portal';
    } else if (rich && !hidden && !orphanRow && !nested) {
      if (await swallow(Promise.resolve(rem.isTodo?.()), false)) {
        const st = await swallow(Promise.resolve(rem.getTodoStatus?.()), undefined as any);
        kind = st === 'Finished' ? 'todo-done' : 'todo-open';
      } else if (await swallow(Promise.resolve(rem.isDocument?.()), false)) {
        kind = 'document';
      } else {
        const fs = await swallow(Promise.resolve(rem.getFontSize?.()), undefined as any);
        if (fs === 'H1' || fs === 'H2' || fs === 'H3') {
          kind = 'heading';
          headingLevel = fs === 'H1' ? 1 : fs === 'H2' ? 2 : 3;
        }
      }
    }

    const kids = await childrenOf(rem, hidden);
    if (text || legacyText || kind !== 'bullet' || kids.length)
      lines.push({ depth, text, legacyText, html, kind, headingLevel, url, ...(hidden ? { hidden } : {}), ...(nested ? { nested } : {}) });

    // A heading RESETS indentation: its children restart at depth 0 rather than nesting under
    // it. That is the mirror's behaviour (remnote_convert.py sets child_depth = 0 for headings),
    // and matching it keeps our hash stable against the reference format.
    const childDepth = kind === 'heading' ? 0 : depth + 1;
    // The lines of a page inside this one are read but not written (`nested`).
    for (const kid of kids) await walk(kid, childDepth, hidden, false, nested || kind === 'document');
  };

  // The top-level rems as getDescendants() returned them where it did: read after the whole subtree
  // was, their own `children` lists are the fullest.
  for (const r of roots) await walk(byId.get(r?._id) ?? r, 0, false, true, false);
  return lines;
};

/* ------------------------------------------------------------------------ rendering -- */

/**
 * Markdown in the mirror's shape.
 *
 * `forHash` emits a CANONICAL form that omits every URL. This matters: `docUrl` and the backlink
 * URLs are derived from the knowledge-base id, which is re-parsed from the address bar each run
 * and can legitimately be absent (e.g. the desktop app). If URLs were hashed, a run that failed to
 * resolve the kbId would change the hash of EVERY doc and re-push the entire library — then
 * re-push it again on switching back. The hash must depend only on the note's content.
 */
export const renderMarkdown = (src: NoteSource, forHash = false): string => {
  const linkTitle = !forHash && src.docUrl;
  const out: string[] = [linkTitle ? `[${src.title}](${src.docUrl})` : src.title, ''];
  for (const l of src.lines) {
    if (isBlankLine(l)) continue;
    const pad = '  '.repeat(l.depth);
    if (l.kind === 'heading') out.push(`${'#'.repeat(l.headingLevel ?? 1)} ${l.text}`);
    else if (l.kind === 'todo-done') out.push(`${pad}- [x] ${l.text}`);
    else if (l.kind === 'todo-open') out.push(`${pad}- [ ] ${l.text}`);
    else if (l.kind === 'portal') out.push(`${pad}- \u{1F50E} Query/portal: ${l.text}`);
    else out.push(`${pad}- ${l.text}`);
  }
  if (src.referencedBy.length) {
    out.push('', '## Referenced by');
    for (const r of src.referencedBy)
      out.push(!forHash && r.url ? `- [${r.name}](${r.url})` : `- ${r.name}`);
  }
  return out.join('\n').trim();
};

/**
 * Zotero note HTML. Only tags in the note-editor ProseMirror schema are emitted (p, h1-h3, ul, li,
 * a, strong, em, u, s, sub, sup, code, and spans carrying a colour or background colour) so nothing
 * is dropped when the note is edited.
 */
export const renderHtml = (src: NoteSource, hash: string): string => {
  const title = escapeHtml(src.title);
  const out: string[] = [
    src.docUrl ? `<p><a href="${escapeHtml(src.docUrl)}">${title}</a></p>` : `<p>${title}</p>`,
  ];
  // A <ul> must nest INSIDE the preceding <li>, never beside it: `ul` accepts only `li`, and the
  // note editor's ProseMirror schema re-parents a stray bulletList into a synthesized empty
  // listItem — which shows up as a blank bullet above every indented group and makes the saved
  // HTML differ from what we pushed.
  let open = 0; // number of open <ul>
  let liOpen = false; // the innermost <ul> has an unclosed <li>
  let liInline = false; // …and nothing (no nested <ul>) has been emitted since its opening line
  // Close the open <li>: on the SAME line as its text when it holds no nested list (`<li>x</li>`),
  // on its own line after the nested </ul> otherwise. Cosmetic only — the hash never sees HTML.
  const closeLi = () => {
    if (liInline) out[out.length - 1] += '</li>';
    else out.push('</li>');
    liOpen = false;
    liInline = false;
  };
  const closeTo = (depth: number) => {
    while (open > depth) {
      if (liOpen) closeLi();
      out.push('</ul>');
      open -= 1;
      liOpen = open > 0; // the <ul> just closed lived inside its parent's <li>
      liInline = false;
    }
  };
  for (const l of src.lines) {
    if (l.kind === 'heading') {
      closeTo(0);
      const lv = l.headingLevel ?? 1;
      out.push(`<h${lv}>${l.html || escapeHtml(l.text)}</h${lv}>`);
      continue;
    }
    // Clamp: we can only descend one level per line, and only into an open <li>. This handles a
    // depth jump greater than one and a first line at depth > 0.
    let depth = l.depth;
    if (depth + 1 > open) depth = liOpen ? open : Math.max(open - 1, 0);
    closeTo(depth + 1);
    while (open < depth + 1) {
      out.push('<ul>');
      open += 1;
      liOpen = false;
      liInline = false;
    }
    if (liOpen) closeLi();
    const body = l.html || escapeHtml(l.text);
    const prefix =
      l.kind === 'todo-done'
        ? '☑ '
        : l.kind === 'todo-open'
        ? '☐ '
        : l.kind === 'portal'
        ? '\u{1F50E} Query/portal: '
        : '';
    out.push(`<li>${prefix}${body}`);
    liOpen = true;
    liInline = true;
  }
  closeTo(0);
  if (src.referencedBy.length) {
    out.push('<h2>Referenced by</h2>', '<ul>');
    for (const r of src.referencedBy) {
      const n = escapeHtml(r.name);
      out.push(r.url ? `<li><a href="${escapeHtml(r.url)}">${n}</a></li>` : `<li>${n}</li>`);
    }
    out.push('</ul>');
  }
  // The marker goes LAST and is appended AFTER hashing, so it can never feed into its own hash.
  out.push(`<p>remzot:${hash}</p>`);
  return out.join('\n');
};

export interface BuiltNote {
  markdown: string;
  html: string;
  hash: string;
  empty: boolean;
  tooLong: boolean;
  /** Body lines, for the preview row ("N lines"). */
  lineCount: number;
}

/**
 * Serialize -> hash -> render. The hash covers the markdown only, never the marker.
 *
 * `hashOverride` exists because detection and rendering run at different fidelity: the hash is
 * computed from the CHEAP pass (~2 host calls per doc) while the pushed HTML comes from the RICH
 * pass (headings/todos/sub-documents, ~3 calls per rem). Stamping the cheap hash into the rich
 * note keeps the two consistent across runs. Trade-off: a formatting-only edit that changes no
 * text (ticking a todo, promoting a bullet to a heading) is not detected by the bulk sync -- the
 * per-item Sync button pushes unconditionally and is the escape hatch for that.
 */
export const buildNote = (src: NoteSource, hashOverride?: string): BuiltNote => {
  const markdown = renderMarkdown(src);
  // Hash the URL-free canonical rendering, never `markdown` itself.
  const hash = hashOverride ?? hashNoteSource(renderMarkdown(src, true));
  const html = renderHtml(src, hash);
  const lineCount = src.lines.filter((l) => !isBlankLine(l)).length;
  return {
    markdown,
    hash,
    html,
    empty: lineCount === 0,
    tooLong: html.length > ZOTERO_NOTE_MAX_CHARS,
    lineCount,
  };
};
