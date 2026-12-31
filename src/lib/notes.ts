/**
 * Remnote notes -> Zotero child-note serialization.
 *
 * ONE-WAY, Remnote -> Zotero (like tags), and as close to 1:1 as Zotero's notes allow (mo, 2026-11-06 and
 * 2026-12-27): the first line is the citekey, hyperlinked to the page in RemNote; then all of the page in its own
 * outline, each bullet as RemNote draws it, with the pages inside it written out in their places; then what refers to
 * the page, under "Referenced by". See `collectBody`, `richTextToHtml` and `renderHtml`. Left out are the page's
 * properties, which Zotero has itself, Incremental Everything's rows wherever they stand, since their dates move with every
 * review (`Look.incremental`), and RemNote's hidden References portal (`isSearchPortal`), which is no content.
 *
 * CHANGE DETECTION: the note in Zotero is compared with the one that would be written now (`sameLook`), since Zotero's
 * web API gives a note back as it was sent, if it was sent as the server keeps it (`asKept`). Zotero's editor writes a
 * note anew when it saves it. For such a note there is the hash of the page's text (`hashedText`), in the note's last
 * line: it tells whether the text has changed since, and makes the note known as Remzot's (`readNoteMark`). Keeping it IN
 * the note means no new powerup slot (slots are permanent -- see the Gotchas in CLAUDE.md).
 */
import { PORTAL_TYPE, RNPlugin, RichTextInterface, RemType } from '@remnote/plugin-sdk';
import { ZOTERO_ITEM_POWERUP } from './consts';
import { texForZotero } from './tex';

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

/** The page a note was written from: the rem that its first line begins with a link to (`remnoteDeepLink`), '' when it doesn't. */
export const noteSourcePage = (noteHtml: string): string =>
  /^\s*<(?:p|h\d)\b[^>]*>(?:\s|<(?:strong|em|u|s|span)\b[^>]*>)*<a\b[^>]*\bhref="https:\/\/www\.remnote\.com\/w\/[^"/]+\/(?:[^"/]*-)?([^"/-]+)"/.exec(
    noteHtml || ''
  )?.[1] ?? '';

/** The mark, wherever it stands in a note. */
export const MARK_RE = /\bremzot:([0-9a-f]{8,32})\b/gi;

/** A note's outline, piece by piece: where a list or a quote begins and ends, and the lines. */
const OUTLINE = /<(\/?)(?:ul|ol|blockquote|table)\b[^>]*>|<(p|h\d)\b[^]*?<\/\2>/gi;

/**
 * The pages that lines outside every list and quote begin with a link to: one is the title's, unless the user took that out.
 * When the mark itself stands in a list or a quote, another note was put in there whole, so its title counts as well.
 */
const titlesIn = (html: string): string[] => {
  let depth = 0;
  let marked = 0;
  const lines: { page: string; depth: number }[] = [];
  for (const [line, end] of html.matchAll(OUTLINE)) {
    if (end !== undefined) depth += end ? -1 : 1;
    else lines.push({ page: noteSourcePage(line), depth });
    if (line.search(MARK_RE) >= 0) marked = depth;
  }
  return lines.flatMap((l) => (l.page && (!l.depth || l.depth === marked) ? [l.page] : []));
};

/** What says that Remzot wrote a note. */
export interface NoteMark {
  /** The hash of the text it was written from. */
  hash: string;
  /** The page it was written from, by its title's link; none if there is no such link, several if the user added lines like it. */
  pages: string[];
  /** Zotero's editor has saved it since: it was edited there, or opened with a picture in it. */
  resaved: boolean;
}

/**
 * Remzot's mark on a note; null when the note is not Remzot's.
 *
 * Zotero's editor puts a note into a frame of its own when it saves it, and the mark is no longer the last thing in it.
 * Until 2026-12-26 such a note passed for one of the user's, and its page got a second one (R-083). The editor saves when
 * the note is edited, and already when one with a picture is opened, since it takes the picture in; the two can't be told
 * apart. In the frame the user may have written anywhere, above the title and behind the mark too, or have taken the title
 * out. So there the mark alone says that the note is Remzot's, and a title, wherever it stands, whose it is; not the first
 * link to RemNote, which can be a reference in the text (HX-11). That takes in a note of the user's that quotes a whole
 * Remzot note; so a `resaved` note is never replaced unasked. Without the mark it is the user's.
 */
export const readNoteMark = (noteHtml: string): NoteMark | null => {
  const html = (noteHtml || '').trim();
  const hash = extractNoteHash(html);
  if (hash) return { hash, pages: [noteSourcePage(html)].filter(Boolean), resaved: false };
  const inside = /^<div\b[^>]*\bdata-schema-version=[^>]*>([\s\S]*)<\/div>$/i.exec(html)?.[1] ?? '';
  const mark = [...inside.matchAll(MARK_RE)].pop();
  return mark ? { hash: mark[1].toLowerCase(), pages: titlesIn(inside), resaved: true } : null;
};

/** The names that HTML writes with an & (those that `escapeHtml` and Zotero's editor write). */
const ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', '#39': "'", nbsp: ' ' };

/**
 * The line that is a note's title: the first one outside every list and quote that begins with a link to RemNote. As Remzot
 * writes a note, that is its first line, also when it has no link (the id of the knowledge base couldn't be told). In a note
 * that Zotero's editor has saved, the user may have taken the title out: what stands first there is theirs (JX-13), and a title
 * without a link counts as a line, too.
 */
const titleOf = (html: string): string => {
  let depth = 0;
  for (const [line, end] of html.matchAll(OUTLINE)) {
    if (end !== undefined) depth += end ? -1 : 1;
    else if (!depth && noteSourcePage(line)) return line;
  }
  return /^\s*<p>[^]*?<\/p>/.exec(html)?.[0] ?? '';
};

/**
 * What a note of Remzot's says, line by line, as plain text: without its title, its list of "Referenced by", its mark, and
 * RemNote's hidden References portal, which notes written before 2026-11-05 have (R-031). What the user wrote in Zotero
 * counts wherever else it stands, below that list and right behind the mark as well: there one who writes at the end of a note
 * writes. A picture counts like a word (JX-07).
 */
export const noteLines = (noteHtml: string): string[] => {
  const html = (noteHtml || '').replace(titleOf(noteHtml || ''), '');
  const at = html.lastIndexOf('<h2>Referenced by</h2>');
  // (Inside a list item it is a heading of the page's.)
  const links = at < 0 || /<li>\s*$/.test(html.slice(0, at)) ? '' : /^<h2>Referenced by<\/h2>\s*<ul>[\s\S]*?<\/ul>/.exec(html.slice(at))?.[0] ?? '';
  return (links ? html.slice(0, at) + html.slice(at + links.length) : html)
    .replace(/<img\b[^>]*>/gi, '[picture]')
    .replace(/<\/?(?:p|h\d|ul|ol|li|blockquote|pre|hr|div|table|tbody|thead|tr|td|th)\b[^>]*>/gi, '\n')
    .replace(/<[^>]+>/g, ' ')
    .replace(MARK_RE, ' ')
    .replace(/&(\w+|#39);/g, (whole, name) => ENTITIES[name] ?? whole)
    .split('\n')
    .map((line) => line.replace(/\s+/g, ' ').trim())
    .filter((line) => line && !line.startsWith('🔎 Query/portal:'));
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

/** What an address begins with, '' when it names nothing: "https", "javascript" … (A browser skips blanks and control characters in there.) */
const schemeOf = (url: string): string => /^([a-z][a-z0-9+.-]*):/i.exec(url.replace(/[\u0000-\u0020]+/g, ''))?.[1].toLowerCase() ?? '';

/**
 * Whether an address is one of the web. It comes from web pages, files and colleagues, so one that runs a script, or that
 * names a file on this computer, doesn't become a link (review S-10); one without a beginning ("www.…") may.
 */
export const isWebAddress = (url: string): boolean => ['', 'http', 'https'].includes(schemeOf(url));

/** In a note, those that open a program harmlessly are links as well. */
const mayLink = (url: string): boolean => isWebAddress(url) || ['mailto', 'zotero', 'remnote', 'obsidian'].includes(schemeOf(url));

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
  /** The address itself, as RemNote has stored web links since 2026 (the SDK's list lacks it), and long ago. */
  INLINE_LINK_URL: 'iUrl',
  DEPRECATED_LINK: 'url',
  /** What helps with a cloze, or with a card's front or back. */
  CLOZE_HINT: 'cloze-hint',
  FRONT_HINT: 'card-hint-front',
  BACK_HINT: 'card-hint-back',
};

/** What RemNote draws in place of a pinned highlight, and before a PDF's highlight that stands on the page. */
const PIN = '\u{1F4CC}';
/** The icon of a page inside the page. */
const PAGE = '\u{1F4C4}';

/** The arrows RemNote draws between a flashcard's front and back, and those to the lines of one with several. */
const ARROW = { forward: '→', backward: '←', both: '↔', none: '—' };
const LINES_ARROW: typeof ARROW = { forward: '↓', backward: '↑', both: '↕', none: '—' };

/**
 * RemNote's colour palette (light theme), read off its editor on 2026-11-06, the last three on 2026-12-27. A text run's
 * highlight (`h`) and text colour (`tc`) are 1–9; a rem's own highlight comes back by name.
 */
const RN_COLOUR_NAMES = ['red', 'orange', 'yellow', 'green', 'purple', 'blue', 'gray', 'brown', 'pink'];
const RN_HIGHLIGHT_CSS = ['#ffe5e9', '#ffe8dd', '#fff8d9', '#d1ffee', '#f6ebff', '#d4f0ff', '#f1f1ef', '#f4eeee', '#faf1f5'];
const RN_TEXT_CSS = ['#e6193f', '#ff8d1f', '#ffc002', '#00b16f', '#9b52ff', '#4b73ff', '#787891', '#a52a2a', '#ff0eb0'];
/** RemNote draws a rem's tags as grey chips beside it. */
const TAG_CHIP_CSS = '#eceef4';
const chip = (html: string): string => around(html, `<span style="background-color: ${TAG_CHIP_CSS}">`, '</span>');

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

/** Options for the HTML rendering. HTML is never hashed, so these lookups can't move a note's hash. */
export interface HtmlOptions {
  alias?: AliasResolver;
  /** A RemNote link to a rem (references, pins, tags, pages); undefined when the knowledge base is unknown. */
  remLink?: (remId: string, name?: string) => string | undefined;
  /** The web address behind an inline link: the URL of the Link rem it names. */
  linkUrl?: (remId: string) => Promise<string | undefined>;
  /**
   * How a referenced rem looks: its own highlight, in which RemNote shows a reference to it, and its text when
   * that is more than letters (a picture cut from a PDF, a formula).
   */
  target?: (remId: string) => Promise<{ highlight?: string; text?: RichTextInterface; secret?: boolean } | undefined>;
  /** As in `PlainOptions`. */
  gone?: (remId: string) => boolean;
  /** The text stands inside a link already. */
  noLinks?: boolean;
}

/** Options for `collectBody`: the HTML options, plus where to report what could not be read. */
export interface CollectOptions extends HtmlOptions {
  /** The name of a tag, '' for a powerup, which RemNote doesn't draw as one, and `PRIVATE` for one that it hides. */
  tagName?: (tag: AnyRem) => Promise<string>;
  /** Of a bullet that is nothing but a reference: the name of the powerup whose property it points at, '' for anything else. */
  ownerOf?: (reference: { _id: string }) => Promise<string>;
  /** Called once with the page's bullets, before they are drawn: time to look up what they refer to all at once. */
  prepare?: (bullets: AnyRem[]) => Promise<void>;
  /** Whether RemNote hides this rem as private: for the page itself, for what a portal shows, and for what stands under a property's row. (Of any other bullet on the page the walk knows.) */
  secret?: (rem: AnyRem) => Promise<boolean>;
  /** Called for the page of a paper that stands in this one. */
  paper?: (rem: AnyRem) => void;
  /** Called when a question about how a bullet looks failed, and was taken for a no. */
  unsure?: () => void;
  /**
   * Called for every part of the body that RemNote could not hand over: a bullet a rem lists as its
   * child that came back from no read, or the whole subtree when `getDescendants` fails. The lines
   * are then MISSING from the build, so the caller must not push it (R-034, R-062).
   */
  missing?: (remId: string) => void;
}

const isLink = (el: any): boolean => el?.i === 'q' && !!el._id;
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
 * Returns the rems it did hand over, and those it didn't: each of these leaves a hole in the text ("Phase " for "Phase ‹A›"),
 * except behind a reference marked as deleted, which has no text any more. And `links`: those in the text, and in the names
 * that they stand for, at whatever depth. Never throws.
 */
interface Loaded {
  missing: string[];
  there: Map<string, AnyRem>;
  links: any[];
}
async function loadReferences(plugin: RNPlugin, rt: RichTextInterface): Promise<Loaded> {
  const refs = (t: RichTextInterface | undefined): any[] => ((Array.isArray(t) ? t : []) as any[]).filter(isLink);
  const asked = new Set<string>();
  const there = new Map<string, AnyRem>();
  try {
    let ids = refs(rt).map((el) => el._id as string);
    while (ids.length) {
      ids.forEach((id) => asked.add(id));
      // (Refused: one by one, so that only what RemNote refuses is missing, not all that stands beside it.)
      const once = [...new Set(ids)];
      const found = ((await plugin.rem.findMany(once).catch(() => Promise.all(once.map((id) => swallow(plugin.rem.findOne(id), undefined))))) ?? []).filter(
        (r): r is AnyRem => !!r?._id
      );
      found.forEach((r) => there.set(r._id, r));
      ids = found.flatMap((r) => [...refs(r.text), ...refs(r.backText)]).map((el) => el._id as string).filter((id) => !asked.has(id));
    }
  } catch {
    /* what was not loaded counts as missing below */
  }
  const seen = new Set<string>();
  const missing: string[] = [];
  const links: any[] = [];
  const check = (t: RichTextInterface | undefined): void =>
    refs(t).forEach((el) => {
      links.push(el);
      if (seen.has(el._id)) return;
      seen.add(el._id);
      const rem = there.get(el._id);
      if (rem) check(rem.text);
      else if (deletedRefText(el) === undefined) missing.push(el._id);
    });
  check(rt);
  return { missing, there, links };
}

/** These rems, by their ids; those that don't come are asked for once more a moment later. Throws when RemNote refuses. */
export async function askTwice(plugin: RNPlugin, ids: string[]): Promise<Map<string, AnyRem>> {
  const there = new Map<string, AnyRem>();
  const left = (): string[] => ids.filter((id) => !there.has(id));
  const ask = async (): Promise<void> => {
    for (const rem of (await plugin.rem.findMany(left())) ?? []) if (rem) there.set(rem._id, rem);
  };
  if (ids.length) await ask();
  if (left().length && (await aMomentLater(plugin, left()))) await ask();
  return there;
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

type Hides = (rem: AnyRem) => Promise<boolean>;

/** The aliases of a rem that a link may show: with their ids the one it names, but RemNote 1.30.6 gives them without. */
const aliasesOf = async (el: any, rem: AnyRem): Promise<AnyRem[]> =>
  ((await rem.getAliases()) ?? []).filter((alias: AnyRem) => alias?.text && (!alias._id || alias._id === el.aliasId));
const holdsLink = (rem: AnyRem): boolean => rem.text.some(isLink);

/**
 * What a link with an alias shows in the place of the name, with a lock for what is private in it: an alias can hold links, too
 * (live, 2026-12-31). '' when that alias is there no more: RemNote writes the name then, with all that is private in it. Or when
 * it can't be told from another one that holds links. `above`: the names that the link stands in.
 */
export const readAlias = async (plugin: RNPlugin, el: any, rem: AnyRem, hides: Hides, above: string[] = []): Promise<string> => {
  const says = await hostText(plugin, [{ i: 'q', _id: el._id, aliasId: el.aliasId } as any]);
  if (!says.trim() || says === (await hostText(plugin, [{ i: 'q', _id: el._id } as any]))) return '';
  const aliases = await aliasesOf(el, rem);
  for (const alias of aliases)
    if (alias._id || (await hostText(plugin, alias.text)) === says)
      return holdsLink(alias) ? (await readRichText(plugin, alias.text, hides, [...above, el._id])).text : says;
  return aliases.some(holdsLink) ? '' : says;
};

/** So deep RemNote writes names into names: a name, one in it, and one in that. (Live and in its code, 2026-12-31; 1.30.6 has no end.) */
const NAMES_DEEP = 3;

/**
 * A text with a lock in the place of each link to a rem that is hidden (`hides`), also in the names that its links stand for, at
 * whatever depth: RemNote draws a name like that, but its `toString` writes all of it out (JX-01). Null when `toString` can be
 * left to it: nothing in it is hidden, all of it was given (what wasn't, RemNote may have in memory all the same, and write out:
 * MX-05), and no link shows more than a name, such as the back of a card. Else the names are put together here, as RemNote does
 * it: `NAMES_DEEP`, and with nothing in the place of a name inside itself, so that names which link to each other come to an end
 * (MX-01, MX-02). `within`: the names that the text itself stands in.
 */
const veiled = async (
  plugin: RNPlugin,
  rt: RichTextInterface,
  { there, links }: Loaded,
  hides: Hides,
  within: string[]
): Promise<string | null> => {
  const hidden = new Set<string>();
  let open = !within.length;
  await Promise.all(
    links.map(async (el) => {
      const rem = there.get(el._id);
      if (rem && (await hides(rem))) hidden.add(el._id);
      if (!rem || hidden.has(el._id) || el.content || el.showFullName || (isAliased(el) && (await aliasesOf(el, rem)).some(holdsLink))) open = false;
    })
  );
  if (open) return null;
  const write = async (text: RichTextInterface, above: string[]): Promise<string> =>
    (
      await Promise.all(
        (text as any[]).map(async (el) => {
          if (!isLink(el)) return typeof el === 'string' ? el : hostText(plugin, [el]);
          const rem = above.length < NAMES_DEEP && !above.includes(el._id) ? there.get(el._id) : undefined;
          if (!rem) return '';
          if (hidden.has(el._id)) return PRIVATE;
          return (isAliased(el) && (await readAlias(plugin, el, rem, hides, above))) || write(rem.text ?? [], [...above, el._id]);
        })
      )
    ).join('');
  return write(rt, within);
};

/**
 * The same, but what isn't there is asked for once more a moment later, and what still isn't is told. With `hides`, what is
 * hidden in it is a lock (`veiled`). Never throws, unless `hides` does, or RemNote refuses to give an alias then.
 */
export const readRichText = async (
  plugin: RNPlugin,
  rt: RichTextInterface | undefined,
  hides?: Hides,
  within: string[] = []
): Promise<TextRead> => {
  if (!rt || !Array.isArray(rt)) return { text: '', missing: [] };
  let read = await loadReferences(plugin, rt);
  if (read.missing.length && (await aMomentLater(plugin, read.missing))) read = await loadReferences(plugin, rt);
  const text = (hides && (await veiled(plugin, rt, read, hides, within))) ?? (await hostText(plugin, rt));
  return { text, missing: read.missing };
};

/**
 * A text to DECIDE or WRITE by: null when part of it can't be read, also not a moment later (review F2: "Phase"
 * for "Phase A" went into 300 notes and was cached for the run). Never throws.
 */
export const wholeRichText = async (plugin: RNPlugin, rt: RichTextInterface | undefined): Promise<string | null> => {
  const { text, missing } = await readRichText(plugin, rt);
  return missing.length ? null : text;
};

/** A text as HTML, with the line breaks, tabs and spaces that RemNote shows and HTML would swallow. */
const textToHtml = (s: string): string =>
  escapeHtml(s)
    .replace(/\t/g, '    ')
    .replace(/ {2}/g, ' \u00a0')
    .replace(/\n /g, '\n\u00a0')
    .replace(/\r?\n/g, '<br>');

/** A code block, whose first line may be empty: HTML drops a line break right behind the tag. */
const codeToHtml = (code: string): string => `<pre>${code.startsWith('\n') ? '\n' : ''}${escapeHtml(code)}</pre>`;

/** What can't stand inside a line's text: a block formula and a code block. */
const BLOCK = /(<pre[^>]*>[^]*?<\/pre>)/;

/** Put a tag around a line's HTML: around each stretch of it, when a block stands in between. */
const around = (html: string, open: string, close: string): string =>
  html
    .split(BLOCK)
    .map((part, i) => (i % 2 || !part.trim() ? part : `${open}${part}${close}`))
    .join('');

/** A text without references as RemNote's `richText.toString` reads it: a formula's LaTeX, a picture's address (live, 2026-12-31). */
export const asRead = (rt: RichTextInterface): string =>
  (rt as any[])
    .map((el) => (typeof el === 'string' ? el : el?.i === 'i' ? resolveRemnoteFileUrl(el.url ?? '') : el?.text ?? el?.title ?? el?.url ?? ''))
    .join('')
    .trim();

/** A formula or a stretch of text in the colours RemNote gives it. */
const coloured = (el: any, html: string): string => {
  const colour = remnoteColour(el[FMT.TEXT_COLOR], RN_TEXT_CSS);
  const ground = remnoteColour(el[FMT.HIGHLIGHT], RN_HIGHLIGHT_CSS);
  const text = colour ? `<span style="color: ${colour}">${html}</span>` : html;
  return ground ? `<span style="background-color: ${ground}">${text}</span>` : text;
};

/**
 * RichText -> HTML as RemNote draws it: bold/italic/underline/code/strikethrough, sub- and superscript,
 * highlight and text colours, clozes as `{{…}}`, hints, formulas, pictures in their size, line breaks, inline links,
 * references (linked back to RemNote, in the colour of a PDF highlight, a picture as the picture) and pins as a
 * linked 📌. Every mark used is in the Zotero note-editor schema (zotero/note-editor src/core/schema), so the editor
 * keeps them when it saves the note, but for a picture's link, and a colour or a link on inline code. All of it stands
 * inside a line but a block formula.
 */
export const richTextToHtml = async (
  rt: RichTextInterface | undefined,
  ref: RefResolver,
  opts: HtmlOptions = {}
): Promise<string> => {
  if (!rt || !Array.isArray(rt)) return '';
  const out: string[] = [];
  const cloze = clozeMarks(out);
  const linked = (html: string, href?: string): string =>
    href && !opts.noLinks && mayLink(href) ? around(html, `<a href="${escapeHtml(href)}">`, '</a>') : html;
  for (const el of rt as any[]) {
    cloze.at(el);
    if (typeof el === 'string') {
      out.push(textToHtml(el));
      continue;
    }
    if (!el || typeof el !== 'object') continue;
    if (el.i === 'q') {
      if (el.pin) {
        out.push(linked(PIN, opts.remLink?.(el._id)));
        continue;
      }
      const name = await refText(el, ref, opts.alias);
      const deleted = name ? undefined : deletedTarget(el, opts.gone);
      if (deleted !== undefined) {
        // As RemNote draws it — and with no link: the rem it would open is gone.
        out.push(`<em>${DELETED_BULLET}</em>:${deleted ? ` ${escapeHtml(deleted)}` : ''}`);
        continue;
      }
      const target = opts.gone?.(el._id) ? undefined : await opts.target?.(el._id);
      // An alias stands for the target; for one that is there no more RemNote draws, and reads, the target itself.
      const itself = target?.text && (!isAliased(el) || name === asRead(target.text)) ? target.text : undefined;
      const drawn = itself ? await richTextToHtml(itself, ref, { noLinks: true }) : textToHtml(name);
      const bg = remnoteColour(target?.highlight, RN_HIGHLIGHT_CSS);
      const piece = linked(drawn, opts.remLink?.(el._id, name));
      if (drawn) out.push(bg ? around(piece, `<span style="background-color: ${bg}">`, '</span>') : piece);
      continue;
    }
    if (el.i === 'x') {
      const tex = escapeHtml(texForZotero(el.text ?? '').trim());
      if (tex) out.push(el.block ? `<pre class="math">$$${tex}$$</pre>` : coloured(el, `<span class="math">$${tex}$</span>`));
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
      const size = ['width', 'height'].map((side) => (el[side] > 0 ? ` ${side}="${Math.round(el[side])}"` : '')).join('');
      out.push(`<img src="${escapeHtml(src)}" alt="${escapeHtml(el.title ?? '')}"${size}>`);
      continue;
    }
    if (el.i === 'u') {
      out.push(linked(escapeHtml(el.title || el.url || ''), el.url));
      continue;
    }
    if (el.i === 'a') {
      out.push(linked('[audio]', el.url && resolveRemnoteFileUrl(el.url)));
      continue;
    }
    if (el.i === 's') {
      out.push(ARROW.forward); // a flashcard's delimiter that is left in a text
      continue;
    }
    if (el.i !== 'm' && el.i !== 'n') continue;
    let piece = textToHtml(el.text ?? '');
    if (el[FMT.INLINE_CODE] || el[FMT.CODE]) piece = `<code>${piece}</code>`;
    if (el[FMT.BOLD]) piece = `<strong>${piece}</strong>`;
    if (el[FMT.ITALIC]) piece = `<em>${piece}</em>`;
    if (el[FMT.UNDERLINE]) piece = `<u>${piece}</u>`;
    if (el[FMT.STRIKETHROUGH]) piece = `<s>${piece}</s>`;
    if (el[FMT.SUBSCRIPT]) piece = `<sub>${piece}</sub>`;
    else if (el[FMT.SUPERSCRIPT]) piece = `<sup>${piece}</sup>`;
    // RemNote sets a hint apart from the sentence that it stands in: "catalyst(speeds up a reaction)".
    if (el[FMT.CLOZE_HINT]) piece = `<span style="color: ${remnoteColour('gray', RN_TEXT_CSS)}"><em>(${piece})</em></span>`;
    else if (el[FMT.FRONT_HINT] || el[FMT.BACK_HINT]) piece = ` ${chip(`<em>${el[FMT.FRONT_HINT] ? '?←' : '→?'} ${piece}</em>`)}`;
    piece = coloured(el, piece);
    // `qId` names a REM — for a web link, a Link rem holding the address. Until 2026-11-06 the id
    // itself went into href, so every such link was broken in Zotero.
    const linkId = el[FMT.INLINE_LINK];
    const url = el[FMT.INLINE_LINK_URL] || el[FMT.DEPRECATED_LINK];
    const href =
      typeof linkId === 'string' && linkId
        ? (opts.linkUrl && (await opts.linkUrl(linkId))) || opts.remLink?.(linkId)
        : typeof url === 'string' && url
        ? url
        : undefined;
    out.push(linked(piece, href));
  }
  cloze.end();
  return out.join('');
};

/* --------------------------------------------------------------------- the doc body -- */

/** One bullet of a note. */
export interface NoteLine {
  /** How deep it stands in the page. */
  depth: number;
  /** Its text, which is what the hash sees. */
  text: string;
  /**
   * The text as Remzot wrote it before 2026-11-06 (front only, every reference as its target's
   * name, no cloze marks) — only for the hashes older notes carry (`buildNoteForDoc`).
   */
  legacyText?: string;
  /** What RemNote draws for it, as HTML (see `richTextToHtml`): a line, and at most a block formula or code block in it. */
  html: string;
  /** It is numbered, not bulleted. */
  numbered?: boolean;
  /** The size of a heading, 1 to 6. */
  heading?: number;
  quote?: boolean;
  /** A line across the page. */
  divider?: boolean;
  /** A portal: the bullets it shows stand under it. */
  portal?: boolean;
  /** A bullet that a portal shows. It is another page's, so it is written but not hashed. */
  borrowed?: boolean;
  /** An empty row that a tag put on a bullet and RemNote doesn't show (`Look.unseen`): not written, but hashed, as it always was. */
  unseen?: boolean;
  /**
   * A row of Incremental Everything's (`Look.incremental`): neither written nor hashed. Collected only so the hash notes had
   * before these were left out (up to v0.10.0) can be reproduced.
   */
  incremental?: boolean;
  /**
   * The line belongs to RemNote's hidden References portal (or sits under it). Never written to
   * Zotero; collected only so the hash notes had before these were skipped can be reproduced.
   */
  hidden?: boolean;
}

/** An empty bullet: a gap in the page, or, with something under it, a bullet that keeps this in its place. */
export const isBlankLine = (l: NoteLine): boolean => !l.text && !l.html && !l.numbered && !l.divider && !l.portal;

/** Is there more to a line than a gap, a divider or an empty portal, and does the page show it? */
export const saysSomething = (l: NoteLine): boolean => !l.unseen && !!(l.text || l.html);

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

export const isPortal = (rem: AnyRem): boolean => rem?.type === RemType.PORTAL;

/**
 * Is this rem a SEARCH portal? RemNote keeps every document's References section — the
 * "N References · Hide" panel at the bottom — as one of these, stored INSIDE the document
 * (`query:<the doc>`, with portals under it), and makes it the first time a doc with backlinks is
 * shown. It never appears in the doc, but `getChildrenRem()` returns it, so the notes writer and the
 * Items scan must skip it (R-031; confirmed by experiment 2026-11-05). Only portals pay a host call.
 */
export const isSearchPortal = async (rem: AnyRem): Promise<boolean> => (await askSearchPortal(rem)) === true;

/** The same, but undefined when RemNote refuses the answer. */
export const askSearchPortal = async (rem: AnyRem): Promise<boolean | undefined> => {
  if (!isPortal(rem)) return false;
  try {
    return (await rem.getPortalType?.()) === PORTAL_TYPE.SEARCH_PORTAL;
  } catch {
    return undefined;
  }
};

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

/** What makes a bullet look other than a plain one. RemNote keeps each as a powerup of its own, and answers one question at a time. */
interface Look {
  numbered: boolean;
  /** A heading without a size of its own is drawn as plain text. */
  heading?: number;
  todo?: 'open' | 'done';
  /** A page inside the page. */
  page: boolean;
  quote: boolean;
  code: boolean;
  divider: boolean;
  /** Which way the bullet's own flashcard is asked, when it has a back. */
  way?: string;
  /** Those of RemNote's own marks that it shows as chips (`CHIPS`). */
  marks: string[];
  /** What is to be edited later: a text like any other, so it can hold links (live, 2026-12-31). */
  later?: RichTextInterface;
  highlight?: string;
  /** A highlight of a PDF: RemNote puts a pin before it, which opens the PDF there. */
  pinned: boolean;
  tags: AnyRem[];
  /** A property's row that RemNote doesn't show on the page (the day the bullet was tagged), and in which the user wrote nothing. */
  unseen: boolean;
  /** A row of Incremental Everything's: when the bullet above it comes back, its priority. */
  incremental: boolean;
  /** Marked private. */
  secret: boolean;
}

/** The codes of RemNote's own powerups that no question of the SDK's stands for. */
const POWERUP = { DIVIDER: 'dv', EDIT_LATER: 'e', MULTIPLE_CHOICE: 'mc', PDF_HIGHLIGHT: 'n' };
/** RemNote's mark for a private bullet. It hides the bullet, all under it, and every link to one of them (live, 2026-12-30). */
export const PRIVATE_POWERUP = 'k';
/** What RemNote shows in the place of such a bullet, and what a note says there: never its text (review S-08). */
export const PRIVATE = '🔒 Private';
/**
 * What Incremental Everything's properties belong to, by its name, in the original as in mo's fork: Next Rep Date, Priority, First
 * Added, Rotation. (By its code RemNote finds it only while that plugin runs; the rows are there all the same. Live, 2026-12-30.)
 */
const INCREMENTAL = 'Incremental';
/** Those that RemNote shows as a chip beside a bullet. (It has more, for decks and templates; each would be one more question.) */
const CHIPS = { x: 'Extra Card Detail', qx: 'Quiz Explanation', u: 'Disable Descendant Cards' };

/**
 * Collect a doc's body as flat, depth-tagged lines, each drawn as RemNote draws it (looked up in its editor on
 * 2026-11-06 and 2026-12-27): numbers, headings, to-dos, quotes, code, dividers, pages inside the page with what is in
 * them, the bullets that a portal shows, a flashcard's back or lines after its arrow, the letters of a multiple choice,
 * the bullet's own highlight, a PDF highlight's pin, and its tags. One thing RemNote doesn't tell a plugin: which choice is
 * the right one.
 *
 * Lines from RemNote's hidden References portal come back flagged `hidden`, their links resolved
 * through `refHidden` (default `ref`) so a caller can keep them out of its unreadable-link count.
 *
 * So do Incremental Everything's rows, flagged `incremental`, at whatever depth and in portals, too.
 *
 * `text` is what the hash sees, the same since 2026-11-06: a flashcard's back after a plain →, and nothing of the look.
 * `legacyText` is the line as older notes had it.
 *
 * Below the top level the walk follows `getDescendants()` — RemNote's complete answer, in document
 * order — and never a rem's own `children` list alone: RemNote fills that list only for rems it has
 * loaded this session, so in a fresh session it comes back EMPTY and every nested line was lost (all
 * 316 rewrites of mo's main account's first 0.6.2 preview, 2026-12-01; R-062). Anything a rem lists
 * that no read returned goes to `opts.missing`.
 */
export const collectBody = async (
  plugin: RNPlugin,
  doc: AnyRem,
  ref: RefResolver,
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
  const rows = await Promise.all(children.map(isPropertyRem));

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
  // The page's properties stay out, but not what the user put under the row of one, which RemNote shows in the place of its
  // value (live, 2026-12-30): that takes the row's place.
  const roots = children.flatMap((child, i) => (rows[i] ? kidsOf.get(child._id) ?? [] : [child]));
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
  // What the page names, or the row of a property on it (MX-06), and neither read returned: missing if it still stands here, and
  // also if RemNote doesn't give it at all, asked twice (K-4). Until then such a line went missing from the note without a word.
  // (One that was moved since the page was read is given with its new place; one that was deleted isn't named any more, live,
  // 2026-12-30.)
  const holders = [doc, ...children.filter((_, i) => rows[i]).map((row) => byId.get(row._id) ?? row)];
  const named = [...new Set(holders.flatMap((rem) => (rem.children as string[] | undefined) ?? []))].filter((id) => !childIds.has(id) && !byId.has(id));
  const given = await swallow(askTwice(plugin, named), new Map<string, AnyRem>());
  for (const id of named) {
    const r = given.get(id);
    if (!r || (holders.some((rem) => rem._id === r.parent) && !(await isPropertyRem(r)))) opts.missing?.(id);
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

  const ask = async <T,>(question: () => Promise<T> | undefined, no: T): Promise<T> => {
    try {
      return (await question()) ?? no;
    } catch {
      opts.unsure?.();
      return no;
    }
  };
  const wayOf = (rem: AnyRem) => ask<string | undefined>(() => rem.getPracticeDirection?.(), undefined);
  // Without an answer to this the note is held back, as for a bullet that didn't come: its text may be private.
  const isMarkedPrivate = async (rem: AnyRem): Promise<boolean> => {
    try {
      const told = await rem.hasPowerup(PRIVATE_POWERUP);
      if (told == null) throw new Error("RemNote didn't say");
      return !!told;
    } catch {
      opts.missing?.(rem._id);
      return true;
    }
  };
  const lookOf = async (rem: AnyRem): Promise<Look> => {
    const has = (code: string) => ask<boolean>(() => rem.hasPowerup?.(code), false);
    const row = soleReference(rem.text);
    const [numbered, size, status, page, quote, code, divider, marks, later, highlight, pinned, tags, place, owner, way, secret] = await Promise.all([
      ask<boolean>(() => rem.isListItem?.(), false),
      ask<string | undefined>(() => rem.getFontSize?.(), undefined),
      // Not isTodo(): that says no for a to-do without a status, which RemNote draws with its box (live, 2026-12-27).
      ask<string | undefined>(() => rem.getTodoStatus?.(), undefined),
      ask<boolean>(() => rem.isDocument?.(), false),
      ask<boolean>(() => rem.isQuote?.(), false),
      ask<boolean>(() => rem.isCode?.(), false),
      hasContent(rem.text) || hasContent(rem.backText) ? false : has(POWERUP.DIVIDER),
      Promise.all(Object.entries(CHIPS).map(async ([mark, label]) => ((await has(mark)) ? [label] : []))),
      ask<RichTextInterface | undefined>(() => rem.getPowerupPropertyAsRichText?.(POWERUP.EDIT_LATER, 'Message'), undefined),
      ask<string | undefined>(() => rem.getHighlightColor?.(), undefined),
      has(POWERUP.PDF_HIGHLIGHT),
      ask<AnyRem[]>(() => rem.getTagRems?.(), []),
      row ? ask<number>(() => rem.positionAmongstVisibleSiblings?.(), 0) : 0,
      row ? opts.ownerOf?.(row) : '',
      hasContent(rem.backText) ? wayOf(rem) : undefined,
      isMarkedPrivate(rem),
    ]);
    if (page && opts.paper && (await has(ZOTERO_ITEM_POWERUP))) opts.paper(rem);
    // RemNote also hides lines of the user's: a finished to-do while completed ones are collapsed, a bullet tagged with the
    // one above it. So it must be a property's row, too (HX-01).
    const ofProperty = async (): Promise<boolean> => {
      const property = await plugin.rem.findOne(row._id);
      return !!property && ((await property.isSlot()) || (await property.isPowerupSlot()));
    };
    const incremental = owner === INCREMENTAL;
    const unseen = !incremental && place < 0 && (await ask(ofProperty, false)) && (!hasContent(rem.backText) || (await isPropertyRem(rem)));
    const heading = Number(/^H([1-6])$/.exec(size ?? '')?.[1]) || undefined;
    const todo = status ? (status === 'Finished' ? 'done' : 'open') : undefined;
    return { numbered, heading, todo, page, quote, code, divider, marks: marks.flat(), later, highlight, pinned, tags, unseen, incremental, way, secret };
  };
  // The questions of a hundred bullets at once: RemNote answers thousands in the time that a few hundred take one by one.
  const looks = new Map<string, Look>();
  /** Those that are a line of the flashcard above them. A portal can be one, too. */
  const answers = new Set<string>();
  const lookAt = async (rems: AnyRem[]): Promise<void> => {
    for (let i = 0; i < rems.length; i += 100)
      await Promise.all(
        rems.slice(i, i + 100).flatMap((r) => [
          ask<boolean>(() => r.isCardItem?.(), false).then((yes) => yes && answers.add(r._id)),
          r.type !== RemType.PORTAL && lookOf(r).then((look) => looks.set(r._id, look)),
        ])
      );
  };
  const bullets = roots.filter((r) => r?._id).map((r) => byId.get(r._id) ?? r);
  for (const r of bullets) if (r.type !== RemType.PORTAL) bullets.push(...(kidsOf.get(r._id) ?? []));
  await Promise.all([lookAt(bullets), opts.prepare?.(bullets)]);

  const lines: NoteLine[] = [];
  /** An icon that opens the bullet in RemNote. */
  const iconOf = (rem: AnyRem, icon: string): string => {
    const href = opts.remLink?.(rem._id);
    return href ? `<a href="${escapeHtml(href)}">${icon}</a>` : icon;
  };

  /** What RemNote draws beside a bullet as grey chips: its tags, marks of its own, and what is to be edited later. */
  const chipsOf = async (look: Look): Promise<string[]> => {
    const chips: string[] = [];
    for (const t of look.tags) {
      const name = t?._id ? await opts.tagName?.(t) : undefined;
      if (!name) continue;
      const href = opts.remLink?.(t._id, name);
      const label = name === PRIVATE ? PRIVATE : `#${escapeHtml(name)}`;
      chips.push(chip(href ? `<a href="${escapeHtml(href)}">${label}</a>` : label));
    }
    chips.push(...look.marks.map(chip));
    const later = (await richTextToHtml(look.later, ref, opts)).trim();
    if (later) chips.push(chip(`✎ ${later}`));
    return chips;
  };

  /** A bullet as RemNote draws it. `kids` are the bullets under it, `letter` its own when it is one choice of several. */
  const draw = async (rem: AnyRem, look: Look, kids: AnyRem[], letter: string): Promise<string> => {
    let html = (await richTextToHtml(rem.text, ref, opts)).trim();
    if (look.code && html) html = codeToHtml(await richTextToPlain(rem.text, ref, { alias: opts.alias, gone: opts.gone }));
    // A concept is bold and a descriptor slanted; after it come its card's arrow and back, or the arrow to the lines under it.
    if (rem.type === RemType.CONCEPT) html = around(html, '<strong>', '</strong>');
    else if (rem.type === RemType.DESCRIPTOR) html = around(html, '<em>', '</em>');
    const back = (await richTextToHtml(rem.backText, ref, opts)).trim();
    if (back || kids.some((k) => answers.has(k._id))) {
      const way = back ? look.way : await wayOf(rem);
      const arrows = back ? ARROW : LINES_ARROW;
      html = `${html} ${arrows[way as keyof typeof ARROW] ?? arrows.forward} ${back}`.trim();
    }
    const colour = remnoteColour(look.highlight ?? (look.pinned ? 'gray' : undefined), RN_HIGHLIGHT_CSS);
    if (colour) html = around(html, `<span style="background-color: ${colour}">`, '</span>');
    const box = look.todo && (look.todo === 'done' ? '☑' : '☐');
    const page = look.page && !look.numbered && iconOf(rem, PAGE);
    const pin = look.pinned && iconOf(rem, PIN);
    return [letter && chip(letter), box, page, pin, html, ...(await chipsOf(look))].filter(Boolean).join(' ');
  };

  /** The letters of a multiple-choice question's choices, by their rems. */
  const lettersOf = async (rem: AnyRem, kids: AnyRem[]): Promise<Map<string, string>> => {
    const choices = kids.filter((k) => answers.has(k._id));
    const asked = choices.length > 0 && (await ask<boolean>(() => rem.hasPowerup?.(POWERUP.MULTIPLE_CHOICE), false));
    return new Map(asked ? choices.map((k, i) => [k._id, String.fromCharCode(65 + (i % 26))]) : []);
  };

  const seen = new Set<string>();
  /** `under` says what the bullet stands under: the hidden portal, a portal, which gives the children it shows (`shown`), a private bullet. */
  const walk = async (
    rem: AnyRem,
    depth: number,
    under: { hidden?: boolean; shown?: Map<string, AnyRem[]>; secret?: boolean },
    letter = ''
  ): Promise<void> => {
    const borrowed = !!under.shown;
    if (!rem?._id || (!borrowed && seen.has(rem._id))) return;
    if (!borrowed) seen.add(rem._id);

    // RemNote's hidden References portal — and any search portal — is still walked, flagged, never pushed,
    // so the hash a note carried before these were skipped can be reproduced (see `buildNoteForDoc`). A
    // portal whose kind can't be read might be one: the note is held rather than risk pushing it.
    const portal = rem.type === RemType.PORTAL;
    let hidden = !!under.hidden;
    if (!hidden && portal) {
      const kind = await portalKind(rem);
      if (kind === 'unknown') {
        opts.missing?.(rem._id);
        return;
      }
      hidden = kind === 'search';
    }
    const look = hidden || portal ? undefined : looks.get(rem._id) ?? (await lookOf(rem));
    // Incremental Everything's rows are no part of the page, wherever they stand (mo, 2026-12-30): the date moves with every review.
    // One is kept aside, for the hash that notes had before, and what the user put under it takes its place.
    const incremental = !!look?.incremental;
    const resolve = hidden || incremental ? refHidden : ref;
    const kids = under.shown?.get(rem._id) ?? (borrowed ? [] : await childrenOf(rem, hidden));
    const marked = portal && !hidden ? await isMarkedPrivate(rem) : !!look?.secret;
    const secret = !hidden && (!!under.secret || marked);
    // With something under it the row is written, and so it is in a portal, where RemNote shows it (live, 2026-12-27).
    const unseen = !!look?.unseen && !borrowed && !kids.length;
    if (secret && !incremental) {
      // Its text isn't read, let alone sent: RemNote shows a lock in its place, and one for each bullet under it.
      if (unseen || (portal && !marked)) return;
      lines.push({ depth, text: PRIVATE, legacyText: PRIVATE, html: PRIVATE, ...(borrowed ? { borrowed } : {}) });
      for (const kid of kids) await walk(kid, depth + 1, { shown: under.shown, secret });
      return;
    }
    // A line that is only a link to something deleted since is a line all the same: RemNote shows what it linked to, and
    // its card's back. The rows that a deleted template leaves behind look like that, too (review G-02; from 0.6.3 to
    // 0.10.0 they were left out, and with them the user's own quotes and cards).
    const plain: PlainOptions = { alias: opts.alias, gone: opts.gone };
    const front = (await richTextToPlain(rem.text, resolve, plain)).trim();
    const back = portal ? '' : (await richTextToPlain(rem.backText, resolve, plain)).trim();
    const text = back ? `${front} ${ARROW.forward} ${back}`.trim() : front;
    // Before 2026-11-06: the front only, with every reference as its target's name. Looked up through
    // `refHidden`, which never counts an unreadable link — this text is never pushed.
    const legacyText = (await richTextToPlain(rem.text, refHidden, { legacy: true })).trim();

    const html = look && !unseen && !incremental ? await draw(rem, look, kids, letter) : '';
    const told = { ...(hidden ? { hidden } : {}), ...(unseen ? { unseen } : {}), ...(incremental ? { incremental } : {}) };
    if (portal) lines.push({ depth, text, legacyText, html, portal, ...told });
    else
      lines.push({
        depth,
        text,
        legacyText,
        html,
        ...told,
        ...(look?.numbered ? { numbered: true } : {}),
        ...(look?.heading ? { heading: look.heading } : {}),
        ...(look?.quote ? { quote: true } : {}),
        ...(look?.divider ? { divider: true } : {}),
        ...(borrowed ? { borrowed } : {}),
      });
    if (portal && !hidden) await borrow(rem, depth + 1);
    const letters = look ? await lettersOf(rem, kids) : undefined;
    for (const kid of kids) await walk(kid, incremental ? depth : depth + 1, { hidden, shown: under.shown, secret }, letters?.get(kid._id));
  };

  /** What a portal shows: bullets of other pages, without those folded in it. */
  const borrow = async (portal: AnyRem, depth: number): Promise<void> => {
    let shown: AnyRem[];
    try {
      shown = ((await portal.allRemInDocumentOrPortal?.()) ?? []).filter((r: AnyRem) => r?._id && r.type !== RemType.PORTAL);
    } catch {
      opts.missing?.(portal._id);
      return;
    }
    await lookAt(shown);
    const ids = new Set(shown.map((r) => r._id));
    const under = new Map<string, AnyRem[]>();
    for (const r of shown) if (ids.has(r.parent)) under.set(r.parent, [...(under.get(r.parent) ?? []), r]);
    for (const r of shown) if (!ids.has(r.parent)) await walk(r, depth, { shown: under, secret: await opts.secret?.(r) });
  };

  // The top-level rems as getDescendants() returned them where it did: read after the whole subtree
  // was, their own `children` lists are the fullest.
  const secret = await opts.secret?.(doc);
  for (const root of roots) {
    const r = byId.get(root?._id) ?? root;
    // (What stands under the row of a property is private when that row is.)
    await walk(r, 0, { secret: secret || (r?.parent !== doc._id && (await opts.secret?.(r))) });
  }
  return lines;
};

/* ------------------------------------------------------------------------ rendering -- */

/**
 * What of a note is hashed: its title, the text of the page's own bullets in their places, and what refers to the page.
 * Nothing of the look is in it, and no link's address (a picture's is), since the links to RemNote need the id of the
 * knowledge base, which can't always be told. Its form has been the same since 2026-11-06, so that another version of
 * Remzot on another device reads the same hash in the note.
 */
export const hashedText = (src: NoteSource): string => {
  const out: string[] = [src.title, ''];
  for (const l of src.lines)
    if (!l.borrowed && (l.text || l.portal)) out.push(`${'  '.repeat(l.depth)}- ${l.portal ? '\u{1F50E} Query/portal: ' : ''}${l.text}`);
  if (src.referencedBy.length) out.push('', '## Referenced by', ...src.referencedBy.map((r) => `- ${r.name}`));
  return out.join('\n').trim();
};

/** A line and the lines under it. */
interface Row {
  line: NoteLine;
  kids: Row[];
}

/** The lines that are written, as a tree: what the page shows, without the gaps before the first of them and after the last. */
const rowsOf = (all: NoteLine[]): Row[] => {
  const lines = all.filter((l) => !l.hidden && !l.unseen);
  while (lines.length && isBlankLine(lines[lines.length - 1])) lines.pop();
  while (lines.length && isBlankLine(lines[0]) && !(lines[1]?.depth > lines[0].depth)) lines.shift();
  const top: Row[] = [];
  const open: Row[] = []; // the rows that the next line may stand under, outermost first
  for (const line of lines) {
    while (open.length && open[open.length - 1].line.depth >= line.depth) open.pop();
    const row: Row = { line, kids: [] };
    (open.length ? open[open.length - 1].kids : top).push(row);
    open.push(row);
  }
  return top;
};

/** What stands in a line's list item: its HTML as it is where that will do, else paragraphs and blocks. */
const contentOf = (l: NoteLine): string => {
  // Zotero's headings hold neither a formula nor a picture nor code: such a one is written in bold.
  const tag = l.heading && !/<pre|<span class="math">|<img /.test(l.html) ? `h${l.heading}` : '';
  if (tag) return l.quote ? `<blockquote><${tag}>${l.html}</${tag}></blockquote>` : `<${tag}>${l.html}</${tag}>`;
  const html = l.heading ? around(l.html, '<strong>', '</strong>') : l.html;
  if (!l.quote && !BLOCK.test(html)) return html;
  const blocks = html
    .split(BLOCK)
    .filter((part) => part.trim())
    .map((part) => (BLOCK.test(part) ? part : `<p>${part.trim()}</p>`))
    .join('');
  return l.quote ? `<blockquote>${blocks}</blockquote>` : blocks;
};

/**
 * Rows as lists. A numbered row and a bulleted one can't share a list, and a gap, a divider or a portal ends it: in RemNote,
 * too, the numbers begin anew then. Several empty bullets one after the other are one gap.
 */
const listsOf = (rows: Row[]): string[] => {
  const out: string[] = [];
  let open = '';
  const turnTo = (list: string): void => {
    if (list === open) return;
    if (open) out.push(`</${open}>`);
    if (list) out.push(`<${list}>`);
    open = list;
  };
  for (const { line, kids } of rows) {
    const under = listsOf(kids);
    if (line.portal) {
      turnTo('');
      if (under.length) out.push('<blockquote>', ...under, '</blockquote>');
    } else if (line.divider || (isBlankLine(line) && !kids.length)) {
      turnTo('');
      if (line.divider) out.push('<hr>', ...under);
      else if (out[out.length - 1] !== '<p></p>') out.push('<p></p>');
    } else {
      turnTo(line.numbered ? 'ol' : 'ul');
      const item = `<li>${contentOf(line)}`;
      if (under.length) out.push(item, ...under, '</li>');
      else out.push(`${item}</li>`);
    }
  }
  turnTo('');
  return out;
};

/**
 * A text as Zotero's server keeps it, of a note or a tag. It gives back all else as it was sent, but turns a control
 * character, such as PDFs leave in highlights, into a space; and for half an emoji it refuses the whole request, with
 * the 49 other notes or papers in it (live, 2026-12-27 and 28).
 */
export const asKept = (text: string): string =>
  text.replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, ' ').replace(/[\ud800-\udfff]/gu, '\ufffd');

/**
 * Zotero note HTML. Only what the note editor's schema knows is written (p, h1-h6, ul, ol, li, blockquote, pre, hr, a,
 * img, strong, em, u, s, sub, sup, code, formulas as `math`, and spans carrying a colour or background colour), so that the
 * editor keeps it when it saves the note (but see `richTextToHtml`).
 */
export const renderHtml = (src: NoteSource, hash: string): string => {
  const title = escapeHtml(src.title);
  const out: string[] = [
    src.docUrl ? `<p><a href="${escapeHtml(src.docUrl)}">${title}</a></p>` : `<p>${title}</p>`,
    ...listsOf(rowsOf(src.lines)),
  ];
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
  return asKept(out.join('\n'));
};

/**
 * Does the note that is `there` show what would be written `now`? The mark aside, and the links back to RemNote when
 * there are none `now`: a device that can't tell the id of the knowledge base writes none, and is no reason to take them
 * away. Zotero's web API gives a note back as Remzot sent it (live, 2026-09-01 and 2026-12-27); its editor writes it anew,
 * so a note that it has saved can't be compared like this (`NoteMark.resaved`).
 */
export const sameLook = (there: string, now: string): boolean => {
  const linked = !!noteSourcePage(now);
  const bare = (html: string): string => {
    // A line break between two parts of the note says nothing; one in a code block is its text.
    const text = html.trim().replace(NOTE_MARKER_RE, '').replace(/(<pre[^>]*>[^]*?<\/pre>)|\n/g, (_, block) => block ?? '');
    const note = text.normalize('NFC');
    return linked ? note : note.replace(/<a href="https:\/\/www\.remnote\.com\/w\/[^"]*">([^]*?)<\/a>/g, '$1');
  };
  return bare(there) === bare(now);
};

export interface BuiltNote {
  /** The text that was hashed. */
  text: string;
  html: string;
  hash: string;
  empty: boolean;
  tooLong: boolean;
  /** Bullets with a text of their own, for the preview row ("N lines"). */
  lineCount: number;
}

/** Serialize -> hash -> render. The hash covers the text only, never the look or the marker. */
export const buildNote = (src: NoteSource): BuiltNote => {
  const text = hashedText(src);
  const hash = hashNoteSource(text);
  const html = renderHtml(src, hash);
  const lineCount = src.lines.filter((l) => l.text && !l.unseen).length;
  return { text, hash, html, empty: !src.lines.some(saysSomething), tooLong: html.length > ZOTERO_NOTE_MAX_CHARS, lineCount };
};
