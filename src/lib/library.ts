/**
 * The library as RemNote has it: the papers under Zotero/Items, by DOI and by Zotero key (R-069,
 * 2026-12-23). The on-page menu and Convert Inline Citations ask it which of the listed papers you have,
 * sync.ts's `addRelatedItem` (＋Add, Bulk add, Convert) whether it may make a page, and Debug Citations Bar
 * how much of it RemNote gives.
 *
 * A paper's DOI property holds a LINK to a rem, not text. RemNote's `getPowerupProperty` turns that link
 * into text only when it has already loaded the linked rem, and answers '' otherwise: in a fresh session it
 * gave 5 of 1,268 DOIs, so In Library read nearly nothing and ＋Add made second pages. `paperDoi` looks the
 * linked rem up, which loads it. Read a DOI only through it.
 */
import type { PluginRem, RNPlugin, RichTextInterface } from '@remnote/plugin-sdk';
import { HIERARCHY, SLOTS, ZOTERO_ITEM_POWERUP } from './consts';
import { safeRichTextToString } from './notes';

/** Normalize a DOI for matching: lowercase, without the ways it is written around it ("https://doi.org/…",
 *  "doi.org/…", "doi: …") and without slashes or full stops at its end. */
export function normalizeDoi(raw: string | undefined | null): string {
  if (!raw) return '';
  return raw
    .trim()
    .toLowerCase()
    .replace(/^doi:\s*/, '')
    .replace(/^(https?:\/\/)?((www|dx)\.)?doi\.org\//, '')
    .replace(/[/.]+$/, '');
}

/** Find the existing `Items` Rem without creating anything; undefined if absent — or not found yet: in the
 *  first seconds after RemNote starts, `findByName` finds nothing. */
export async function findItemsParent(plugin: RNPlugin): Promise<PluginRem | undefined> {
  const root = await plugin.rem.findByName([HIERARCHY.root], null);
  if (!root) return undefined;
  return (await plugin.rem.findByName([HIERARCHY.items], root._id)) ?? undefined;
}

/** Rich text as plain text; asks RemNote only when there is more in it than plain strings. */
export const textOf = async (plugin: RNPlugin, rt: RichTextInterface | undefined): Promise<string> =>
  (rt ?? []).every((el) => typeof el === 'string') ? (rt ?? []).join('') : safeRichTextToString(plugin, rt);

/** A paper's DOI as its page has it: '' when it has none, null when the property links to a rem RemNote
 *  doesn't give. (Asking again at once is no use: RemNote 1.30.6 looks for a rem on the disk only once, so a
 *  later try finds it only if it has arrived since.) */
export async function paperDoi(plugin: RNPlugin, page: PluginRem): Promise<string | null> {
  const value = (await page.getPowerupPropertyAsRichText(ZOTERO_ITEM_POWERUP, SLOTS.doi)) ?? [];
  const link = value.map((el) => (typeof el === 'object' && el.i === 'q' ? el._id : '')).find(Boolean);
  if (!link) return (await textOf(plugin, value)).trim(); // none, or an older sync's plain text
  const target = await plugin.rem.findOne(link);
  return (target && (await textOf(plugin, target.text)).trim()) || null;
}

export interface Library {
  /** The papers' pages (rem ids) by DOI (normalized) and by Zotero key. Of two pages with one DOI or key,
   *  the older: the sync keeps that one too. */
  byDoi: Map<string, string>;
  byKey: Map<string, string>;
  /** Zotero › Items; undefined when RemNote didn't give it, or when there is none yet. */
  items?: PluginRem;
  /** How many papers there are, and how many of them have a DOI (`unread` ones included). */
  papers: number;
  dois: number;
  /** The papers whose DOI RemNote didn't give: they are missing from `byDoi`. `key` is '' when it didn't
   *  give that either (or the page has none), so there is no telling which paper it is. */
  unread: { id: string; key: string; name: string }[];
}

/** Whether the library was read in full, so that a paper missing from it is really not there. */
export const isComplete = (l: Library): boolean => !!l.items && !l.unread.length;

/** Pages read at once. */
const BATCH = 20;
/** For how long what a page said is kept: a sync may have corrected its DOI since. */
const KEEP_MS = 10 * 60_000;

/** What each paper's page said. `doi` is null when RemNote has never given it. `readAt` 0: read it again on
 *  the next call. */
const pages = new Map<string, { key: string; doi: string | null; readAt: number }>();
/** The page ＋Add or Convert made for a listed paper, by the DOI the list has: the page's own may differ. */
const made = new Map<string, string>();
let reading: Promise<Library> | null = null;

/**
 * The library now: lists Items' pages on each call, and reads those it hasn't read yet (the first time all of
 * them: 1–6 s for 1,500 that RemNote hasn't loaded) or that said too little (~40 ms for 230). Never throws:
 * `items` is undefined when RemNote doesn't give Zotero › Items.
 */
export function readLibrary(plugin: RNPlugin): Promise<Library> {
  if (!reading) {
    const run: Promise<Library> = read(plugin).finally(() => {
      if (reading === run) reading = null;
    });
    reading = run;
  }
  return reading;
}

/** Makes the next `readLibrary` read every page again (Debug Citations Bar's Refresh). */
export function forgetLibrary(): void {
  pages.clear();
  reading = null;
}

/** A page was just made for the paper with this DOI: the next `readLibrary` has it. */
export function noteAdded(doi: string, remId: string): void {
  made.set(normalizeDoi(doi), remId);
  reading = null; // one under way may have listed Items before the page was made
}

async function read(plugin: RNPlugin): Promise<Library> {
  const library: Library = { byDoi: new Map(), byKey: new Map(), papers: 0, dois: 0, unread: [] };
  let listed: PluginRem[];
  try {
    const items = await findItemsParent(plugin);
    if (!items) return library;
    listed = [...(await items.getChildrenRem())].sort((a, b) => a.createdAt - b.createdAt);
    library.items = items;
  } catch {
    return library;
  }

  const since = Date.now() - KEEP_MS;
  const toRead = listed.filter((page) => (pages.get(page._id)?.readAt ?? 0) < since);
  for (let i = 0; i < toRead.length; i += BATCH) {
    await Promise.all(toRead.slice(i, i + BATCH).map((page) => readPage(plugin, page)));
  }

  for (const { _id: id, text } of listed) {
    const paper = pages.get(id);
    if (!paper) continue;
    library.papers++;
    if (paper.key && !library.byKey.has(paper.key)) library.byKey.set(paper.key, id);
    if (paper.doi === '') continue;
    library.dois++;
    if (paper.doi === null) library.unread.push({ id, key: paper.key, name: (await textOf(plugin, text)).trim() });
    else if (!library.byDoi.has(paper.doi)) library.byDoi.set(paper.doi, id);
  }
  const ids = new Set(listed.map((page) => page._id));
  for (const [doi, id] of made) if (ids.has(id) && !library.byDoi.has(doi)) library.byDoi.set(doi, id);
  return library;
}

/** Reads one of Items' pages into `pages` — or leaves it out: not a paper (one of RemNote's own rems, say). */
async function readPage(plugin: RNPlugin, page: PluginRem): Promise<void> {
  const before = pages.get(page._id);
  try {
    if (!(await page.hasPowerup(ZOTERO_ITEM_POWERUP))) {
      pages.delete(page._id);
      return;
    }
    const [key, doi] = await Promise.all([
      page.getPowerupProperty(ZOTERO_ITEM_POWERUP, SLOTS.key),
      paperDoi(plugin, page).catch(() => null),
    ]);
    pages.set(page._id, {
      key: (key ?? '').trim(),
      // A DOI RemNote doesn't give this time is still the one it gave before.
      doi: doi === null ? before?.doi || null : normalizeDoi(doi),
      // Without a key or a DOI the page may be one still being made, by a sync in the popup say.
      readAt: key && doi ? Date.now() : 0,
    });
  } catch {
    pages.set(page._id, { key: before?.key ?? '', doi: before?.doi || null, readAt: 0 });
  }
}
