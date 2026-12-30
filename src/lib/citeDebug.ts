/**
 * "Remzot: Debug Citations Bar" (2026-11-24) — from mo's RemNote to-do "add a debug command for
 * checking if no citations/refs are rendered".
 *
 * The on-page menu's citations bar shows nothing, or zeros, in cases that look alike:
 *   - the menu read no DOI: the bar is hidden and the DOI-only links say "needs a DOI";
 *   - the item has no DOI at all, in RemNote or in Zotero;
 *   - a source failed (rate-limited, offline) or is still being asked;
 *   - a very widely cited paper's Citations list is cut short: OpenCitations sends every citation at
 *     once, which takes minutes, and the menu stops waiting after 45 s (R-047, 2026-11-25);
 *   - the sources really have nothing for the paper;
 *   - RemNote didn't give the whole library, so In Library misses papers (R-069, 2026-12-23).
 * For the page open in the focused pane, the popup (widgets/cite_debug.tsx) shows:
 *   - the page: is it a Zotero item, and its key;
 *   - the menu: registered once? What it last showed on this page — the menu writes
 *     that per page to session storage (`MenuState` under `menuStateKey`), and the popup reads it live;
 *   - the DOI now: as the menu reads it, what the property holds, and Zotero's;
 *   - the library now: how many papers, and how many of their DOIs RemNote gives;
 *   - the sources now: each asked afresh (`checkSources`), with its answer;
 * then a verdict (`verdictFor`) saying what to do. Refresh (`SESSION.citeRefresh`) makes that page's
 * menu read the page again and ask the sources again.
 */
import { WidgetLocation, type RNPlugin } from '@remnote/plugin-sdk';
import {
  CITE_DEBUG_WIDGET,
  ITEM_MENU_WIDGET,
  REMZOT_PLUGIN_ID,
  SESSION,
  SLOTS,
  ZOTERO_ITEM_POWERUP,
} from './consts';
import { type Library, normalizeDoi, paperDoi } from './library';
import { safeRichTextToString } from './notes';
import {
  type CitationsCut,
  ENRICH_TIME_LIMIT_MS,
  SOURCE_TIME_LIMIT_MS,
  type SourceCheck,
  type SourceName,
  sourceOutcome,
} from './semantic';
import { fetchItemByKey, itemDoi } from './zoteroApi';

export const DEBUG_COMMAND = 'Remzot: Debug Citations Bar';

/** How long one source may take, here and in the on-page menu's lookup (semantic.ts). */
export { SOURCE_TIME_LIMIT_MS };

/** How long the popup waits for Zotero's copy of the item. */
export const ZOTERO_TIME_LIMIT_MS = 20_000;

/** How long after a page change the menu has to report on the page it now shows. */
const MENU_REPORT_GRACE_MS = 5_000;

/** How long the menu's lookup may take before the popup calls it too long: a source may take 45 s,
 *  the reference fallback (asked when Crossref has no list) 45 s more, and the details 30 s. */
const LOADING_PATIENCE_MS = 150_000;

const errText = (e: unknown): string => (e instanceof Error ? e.message || e.name : String(e));

// ───────────────────────── What the menu shows (written by item_menu.tsx) ─────────────────────────

/** The bar's four tab counts. */
export interface ListCounts {
  references: number;
  inLibrary: number;
  citations: number;
  related: number;
}

/** What the on-page menu last showed on one page. */
export interface MenuState {
  /** Set when the menu showed nothing: RemNote returned nothing for the page ('page'), didn't report
   *  the Zotero Item tag on it ('not-item'), or a read of the page failed ('error' — see `error`). */
  missing?: 'page' | 'not-item' | 'error';
  error?: string;
  /** The DOI the menu read; '' → the bar is hidden. */
  doi?: string;
  bar?: 'hidden' | 'loading' | 'shown';
  /** While loading: when the lookup under way began (epoch ms). */
  askingSince?: number;
  counts?: ListCounts;
  /** When the sources behind `counts` were asked (epoch ms). */
  askedAt?: number;
  /** Sources that failed in that ask, in words. */
  failed?: string[];
  /** The library In Library was counted from; undefined while the menu is reading it. */
  library?: LibraryInfo;
  /** Set when the Citations list is cut short (semantic.ts `citationsCut`): how many works OpenAlex
   *  counts as citing the paper, why the list is cut in words, and whether OpenCitations ran out of time
   *  (common for a paper cited this widely; asked again it may answer in time — its speed varies a lot). */
  citationsCut?: { total?: number; note: string; ocTimedOut: boolean };
  /** The Refresh (its `at`) this state answers, if any. */
  refreshed?: number;
  /** The page change (SESSION.navTick) the menu drew this for — every page change makes it write again. */
  navAt?: number;
  /** When the menu wrote this (epoch ms). */
  at: number;
}

export const menuStateKey = (docId: string): string => `${SESSION.menuStatePrefix}${docId}`;

/** A source's answer in words: "answered", "doesn't have this paper (404)", "rate-limited (429)"… */
export function answerText(c: SourceCheck): string {
  if (!c.done) return 'asking…';
  const outcome = sourceOutcome(c);
  if (outcome === 'answered') return 'answered';
  if (outcome === 'not-found') return "doesn't have this paper (404)";
  if (c.error) {
    // Cut off by the time limit after the answer began: it was still coming in.
    if (c.timedOut && c.statuses.some((s) => s >= 200 && s < 300)) {
      return c.error.replace('no answer within', 'still sending after');
    }
    return c.error.startsWith('no answer') ? c.error : `no answer (${c.error})`;
  }
  const bad = c.statuses.find((s) => s < 200 || s >= 300) ?? 0;
  if (bad === 429) return 'rate-limited (429)';
  if (bad === 408) return 'timed out (408)';
  if (bad >= 500) return `server error (${bad})`;
  return `refused (${bad})`;
}

/** The failed sources among `checks`, e.g. "Semantic Scholar citations: rate-limited (429)". */
export function failedSources(checks: SourceCheck[]): string[] {
  return checks.filter((c) => c.done && sourceOutcome(c) === 'failed').map((c) => `${c.name}: ${answerText(c)}`);
}

export const clock = (ms?: number): string => (ms ? new Date(ms).toLocaleTimeString() : '?');

export function duration(ms: number): string {
  if (ms < 10_000) return `${(Math.max(0, ms) / 1000).toFixed(1)} s`;
  const s = Math.round(ms / 1000);
  if (s < 60) return `${s} s`;
  return s % 60 ? `${Math.floor(s / 60)} min ${s % 60} s` : `${s / 60} min`;
}

const n = (x: number): string => x.toLocaleString();

/** The Citations count as the bar shows it: "1,523 of 226,173" when the list is cut short and OpenAlex
 *  counts more works; "1,523+" when it is cut short otherwise; else "1,523". */
export function citationsCountText(shown: number, cut?: { total?: number } | null): string {
  if (!cut) return n(shown);
  return cut.total && cut.total > shown ? `${n(shown)} of ${n(cut.total)}` : `${n(shown)}+`;
}

/** How well the library was read (lib/library.ts), without its papers. */
export interface LibraryInfo {
  /** Whether RemNote gave Zotero › Items. */
  found: boolean;
  papers: number;
  dois: number;
  /** How many of the DOIs RemNote didn't give, and the names of the first of those papers. */
  unread: number;
  unreadNames: string[];
}

export const libraryInfo = (l: Library): LibraryInfo => ({
  found: !!l.items,
  papers: l.papers,
  dois: l.dois,
  unread: l.unread.length,
  unreadNames: l.unread.slice(0, 5).map((p) => p.name || '(no name)'),
});

/** The In Library count as the bar shows it: "…" while the library is being read, "?" when RemNote didn't
 *  give it, "12+" when it didn't give the DOIs of some papers. */
export function inLibraryText(shown: number, library?: LibraryInfo | null): string {
  if (!library) return '…';
  if (!library.found) return '?';
  return library.unread ? `${n(shown)}+` : n(shown);
}

/** The library in words; `flaw` is what keeps In Library from being right ('' when nothing does). */
export function libraryText(library: LibraryInfo): { text: string; flaw: string } {
  if (!library.found) return { text: "RemNote didn't give Zotero › Items", flaw: "RemNote didn't give Zotero › Items." };
  const text = `${n(library.papers)} papers under Zotero › Items, ${n(library.dois)} with a DOI`;
  if (!library.unread) return { text, flaw: '' };
  const missing = `${n(library.unread)} of the ${n(library.dois)} DOIs`;
  const more = library.unread - library.unreadNames.length;
  const which = `${library.unreadNames.join(', ')}${more > 0 ? ` and ${n(more)} more` : ''}`;
  return { text: `${text}; RemNote didn't give ${missing} (${which})`, flaw: `RemNote didn't give ${missing} in your library: ${which}.` };
}

export const countsText = (c: ListCounts, library?: LibraryInfo | null, cut?: { total?: number } | null): string =>
  `References ${n(c.references)} · In Library ${inLibraryText(c.inLibrary, library)} · Citations ${citationsCountText(c.citations, cut)} · Related ${n(c.related)}`;

const SOURCE_LABEL: Record<SourceName, string> = {
  Semantic: 'Semantic Scholar',
  Crossref: 'Crossref',
  OpenAlex: 'OpenAlex',
  OpenCitations: 'OpenCitations',
};

/** Why a Citations list is cut short, in words — the menu shows it above the list and on its tab.
 *  `total`: how many works cite the paper (OpenAlex's count; the menu may know it from elsewhere). */
export function citationsCutText(cut: CitationsCut, shown: number, total = cut.total): string {
  const head =
    total && total > shown
      ? `Showing ${n(shown)} of the ${n(total)} works that cite this paper (OpenAlex's count).`
      : `Showing ${n(shown)} works that cite this paper; there are more.`;
  const sent = cut.limited.map((l, i) => `${SOURCE_LABEL[l.source]} ${i === 0 ? 'sent its first' : 'its first'} ${n(l.count)}`);
  const sentText = sent.length > 1 ? `${sent.slice(0, -1).join(', ')} and ${sent[sent.length - 1]}` : sent[0] ?? '';
  const oc = cut.openCitations;
  const ocText = !oc
    ? ''
    : sourceOutcome(oc) === 'not-found'
    ? "OpenCitations, which sends them all, doesn't have this paper"
    : sourceOutcome(oc) === 'answered'
    ? `OpenCitations, which sends them all, has only ${n(oc.count)}`
    : `OpenCitations, which sends them all, gave none — ${answerText(oc)}`;
  const why = [sentText, ocText].filter(Boolean).join('; ');
  return why ? `${head} ${why}.` : head;
}

// ───────────────────────── The checks ─────────────────────────

export interface PageInfo {
  found: boolean;
  name: string;
  isItem: boolean;
  /** Its Zotero key ('' if none). */
  key: string;
  error: string;
}

/** The page: found? a Zotero item? its key. `error` with `found` set: the page is there, but a later
 *  read (tag, key) failed. */
export async function readPage(plugin: RNPlugin, docId: string): Promise<PageInfo> {
  let rem;
  try {
    rem = await plugin.rem.findOne(docId);
  } catch (e) {
    return { found: false, name: '', isItem: false, key: '', error: errText(e) };
  }
  if (!rem) return { found: false, name: '', isItem: false, key: '', error: '' };
  const page: PageInfo = { found: true, name: '', isItem: false, key: '', error: '' };
  try {
    page.name = (await safeRichTextToString(plugin, rem.text)).trim();
    page.isItem = await rem.hasPowerup(ZOTERO_ITEM_POWERUP);
    if (page.isItem) page.key = ((await rem.getPowerupProperty(ZOTERO_ITEM_POWERUP, SLOTS.key)) ?? '').trim();
  } catch (e) {
    page.error = errText(e);
  }
  return page;
}

/** How many times the menu is registered (WidgetLocation.DocumentBelowTitle) — once is right; -1 if
 *  RemNote didn't say. */
export async function countMenus(plugin: RNPlugin): Promise<number> {
  try {
    const ownId = plugin.id ?? REMZOT_PLUGIN_ID;
    const count = async (): Promise<number> =>
      ((await plugin.widget.getWidgetsAtLocation(WidgetLocation.DocumentBelowTitle)) ?? []).filter(
        (w) => w.pluginId === ownId && w.fileName === ITEM_MENU_WIDGET
      ).length;
    let found = await count();
    // menuOrder.ts takes the menu off the list for a moment to move it below Incremental Everything's
    // chip: ask again before saying it isn't registered.
    for (let i = 0; i < 3 && found === 0; i++) {
      await new Promise((r) => setTimeout(r, 400));
      found = await count();
    }
    return found;
  } catch {
    return -1;
  }
}

/** The page's DOI, three ways. */
export interface DoiInfo {
  /** As the on-page menu reads it now ('' if none, or if RemNote doesn't give it). */
  asMenu: string;
  asMenuError: string;
  /** What the property holds: a link rem (how Remzot writes it), plain text (older syncs), nothing,
   *  a link to a rem RemNote doesn't return, or a value that couldn't be read. */
  stored: 'link' | 'text' | 'empty' | 'missing-target' | 'unreadable';
  /** The DOI that value gives, as written there ('' if none) — normalized only to compare or ask. */
  storedDoi: string;
  /** The linked rem, for `missing-target`. */
  targetId: string;
  storedError: string;
  /** Zotero's DOI for the item: its DOI field, or a "DOI:" line in Extra. */
  zotero: 'found' | 'none' | 'not-in-zotero' | 'no-key' | 'error';
  /** As Zotero has it ('' if none). */
  zoteroDoi: string;
  zoteroError: string;
}

export async function readDoi(plugin: RNPlugin, docId: string, key: string): Promise<DoiInfo> {
  const d: DoiInfo = {
    asMenu: '',
    asMenuError: '',
    stored: 'unreadable',
    storedDoi: '',
    targetId: '',
    storedError: '',
    zotero: 'no-key',
    zoteroDoi: '',
    zoteroError: '',
  };
  const rem = await plugin.rem.findOne(docId).catch(() => undefined);
  if (rem) {
    try {
      d.asMenu = (await paperDoi(plugin, rem)) ?? '';
    } catch (e) {
      d.asMenuError = errText(e);
    }
    try {
      const rich = (await rem.getPowerupPropertyAsRichText(ZOTERO_ITEM_POWERUP, SLOTS.doi)) ?? [];
      const ref = rich.find((el) => typeof el === 'object' && el !== null && (el as { i?: unknown }).i === 'q') as
        | { _id?: string }
        | undefined;
      if (ref?._id) {
        d.targetId = ref._id;
        const target = await plugin.rem.findOne(ref._id);
        if (target) {
          d.stored = 'link';
          d.storedDoi = (await safeRichTextToString(plugin, target.text)).trim();
        } else {
          d.stored = 'missing-target';
        }
      } else {
        const text = (await safeRichTextToString(plugin, rich)).trim();
        d.stored = text ? 'text' : 'empty';
        d.storedDoi = text;
      }
    } catch (e) {
      d.stored = 'unreadable';
      d.storedError = errText(e);
    }
  } else {
    d.storedError = 'RemNote returned nothing for the page';
  }
  if (key) {
    const stop = new AbortController();
    const timer = setTimeout(() => stop.abort(), ZOTERO_TIME_LIMIT_MS);
    try {
      const item = await fetchItemByKey(plugin, key, undefined, stop.signal);
      if (!item) {
        d.zotero = 'not-in-zotero';
      } else {
        d.zoteroDoi = itemDoi(item.data);
        d.zotero = normalizeDoi(d.zoteroDoi) ? 'found' : 'none';
      }
    } catch (e) {
      d.zotero = 'error';
      d.zoteroError = stop.signal.aborted ? `no answer within ${Math.round(ZOTERO_TIME_LIMIT_MS / 1000)} s` : errText(e);
    } finally {
      clearTimeout(timer);
    }
  }
  return d;
}

/** The DOI to show for the sources' ask, as written: as the menu reads it, else what the property
 *  holds, else Zotero's. */
export const doiAsWritten = (d: DoiInfo): string => [d.asMenu, d.storedDoi, d.zoteroDoi].find((x) => normalizeDoi(x)) ?? '';

/** The DOI to ask the sources about (normalized). */
export const doiToAsk = (d: DoiInfo): string => normalizeDoi(doiAsWritten(d));

/** The sources, asked afresh by the popup. */
export interface SourcesInfo {
  /** The DOI asked about (normalized) and as written. */
  doi: string;
  shown: string;
  checks: SourceCheck[];
  /** The lists the bar would hold; null while asking. */
  counts: ListCounts | null;
  /** Set when the Citations list would be cut short (see semantic.ts `citationsCut`). */
  citationsCut?: CitationsCut;
  startedAt: number;
}

/** One run of the checks, filled in step by step. */
export interface CheckState {
  docId: string;
  ranAt: number;
  page?: PageInfo;
  menus?: number;
  doi?: DoiInfo;
  /** Undefined until asked — and when no DOI could be found anywhere. */
  sources?: SourcesInfo;
  /** The library as RemNote gives it now; undefined until read. */
  library?: LibraryInfo;
  /** Whether Remzot's "OpenAlex API Key" setting holds a key (R-050); undefined until read. */
  openAlexKey?: boolean;
  finished: boolean;
}

/** How OpenAlex was asked (R-050): with the key from Remzot's settings, or without one. */
export function openAlexKeyText(keySet: boolean | undefined): string {
  if (keySet === undefined) return '';
  return keySet
    ? "with the API key in Remzot's settings"
    : "without a key — one small free daily budget, shared with everyone on your network's IP address";
}

/**
 * What to do when OpenAlex refused requests (R-050): its answer to a bad key (401, or 403 for one not
 * yet activated), or to a used-up daily budget (429 — a refusal for going over its per-second limit is
 * asked again before it counts). '' when no OpenAlex source is among `failures` ("OpenAlex citations:
 * rate-limited (429)", …) for those reasons. verdictFor passes the popup's OWN answers only: the menu's
 * may be from before the key was fixed (the 2026-11-25 review).
 */
export function openAlexAdvice(failures: string[], keySet: boolean | undefined): string {
  const oa = failures.filter((f) => f.startsWith('OpenAlex '));
  if (oa.some((f) => /\((401|403)\)/.test(f))) {
    return keySet
      ? "OpenAlex refused the API key in Remzot's settings (OpenAlex API Key): check it at openalex.org/settings/api, or clear it to ask without one."
      : "OpenAlex refused the request though no key was sent: it may now ask for one. A free key, made at openalex.org/settings/api, goes in Remzot's settings (OpenAlex API Key).";
  }
  if (oa.some((f) => f.includes('(429)'))) {
    return keySet
      ? "Your OpenAlex key's daily budget may be used up; it starts again at midnight UTC."
      : "OpenAlex's free daily budget, shared with everyone on your network's IP address, may be used up; it starts again at midnight UTC. A free key in Remzot's settings (OpenAlex API Key) has a budget of its own.";
  }
  return '';
}

// ───────────────────────── The verdict ─────────────────────────

export type Level = 'ok' | 'info' | 'warn' | 'error';

export interface Verdict {
  level: Level;
  title: string;
  detail: string;
  /** What to do ('' when nothing). */
  todo: string;
  /** Whether Refresh is the thing to press. */
  refresh: boolean;
}

const verdict = (level: Level, title: string, detail = '', todo = '', refresh = false): Verdict => ({
  level,
  title,
  detail,
  todo,
  refresh,
});

/** Why the bar shows what it shows, from the checks so far and the menu's own report. `lastNavAt`: the
 *  latest page change (SESSION.navTick) — a report written before it is from an earlier visit. */
export function verdictFor(s: CheckState, menu: MenuState | null | undefined, now: number, lastNavAt = 0): Verdict {
  const p = s.page;
  if (!p) return verdict('info', 'Checking…');
  if (!p.found) {
    return p.error
      ? verdict('error', "RemNote couldn't be asked about this page.", p.error, 'Press Run again. If it keeps happening, reload RemNote.')
      : verdict(
          'error',
          'RemNote returned nothing for this page.',
          '',
          'Open the page again and run this again. If it keeps happening, reload RemNote.'
        );
  }
  if (p.error) {
    return verdict('warn', "Part of this page couldn't be read just now.", p.error, 'Press Run again. If it keeps happening, reload RemNote.');
  }
  if (!p.isItem) {
    return verdict(
      'info',
      "This page isn't a Zotero item.",
      'The on-page menu and its citations bar appear only on synced items under Zotero/Items.'
    );
  }
  if (s.menus === 0) {
    return verdict(
      'error',
      "The on-page menu isn't registered.",
      'So no item shows its menu.',
      'Toggle Remzot off and on in Settings → Plugins, or reload RemNote.'
    );
  }
  if (s.menus !== undefined && s.menus > 1) {
    return verdict('warn', `The on-page menu is registered ${s.menus} times, so it is drawn ${s.menus} times.`, '', 'Reload RemNote.');
  }
  if (!menu) {
    return verdict(
      'warn',
      "The menu hasn't reported on this page since RemNote started.",
      "It reports each time it draws. If this page shows no Remzot menu, it didn't load here.",
      'Press Refresh. If nothing changes, reload RemNote.',
      true
    );
  }
  if (lastNavAt > 0 && menu.at < lastNavAt && now - lastNavAt > MENU_REPORT_GRACE_MS) {
    return verdict(
      'warn',
      "The menu hasn't drawn this page since the last page change.",
      `Its report is from ${clock(menu.at)}, an earlier visit; the last page change was at ${clock(lastNavAt)}. ` +
        "If this page shows no Remzot menu, it didn't load here; if it shows one, the menu has stopped updating.",
      'Press Refresh. If nothing changes, reload RemNote.',
      true
    );
  }
  const when = clock(menu.at);
  if (menu.missing === 'error') {
    return verdict(
      'error',
      "The menu's last read of this page failed.",
      `When it last drew (${when}): ${menu.error || 'no reason given'} — so it showed nothing.`,
      'Press Refresh. If it keeps failing, reload RemNote.',
      true
    );
  }
  if (menu.missing === 'page') {
    return verdict(
      'error',
      "The menu couldn't read this page.",
      `When it last drew (${when}), RemNote returned nothing for the page, so the menu showed nothing.`,
      'Press Refresh.',
      true
    );
  }
  if (menu.missing === 'not-item') {
    return verdict(
      'error',
      "The menu didn't see that this page is a Zotero item.",
      `When it last drew (${when}), RemNote didn't report the Zotero Item tag, so the menu showed nothing.`,
      'Press Refresh.',
      true
    );
  }
  const d = s.doi;
  if (!d) return verdict('info', 'Checking…');
  const doiNow = normalizeDoi(d.asMenu) || normalizeDoi(d.storedDoi);
  const doiShown = d.asMenu || d.storedDoi;
  const goneFromZotero = (effect: string): Verdict =>
    verdict(
      'warn',
      "This item isn't in Zotero any more: deleted, or in its trash.",
      effect,
      "To keep it, restore it from Zotero's trash. If not, the next Remzot: Open Zotero Sync lists this page under Will delete."
    );

  if (!menu.doi) {
    if (doiNow) {
      return verdict(
        'error',
        'The menu read no DOI, but the page has one.',
        `The DOI property gives ${doiShown} now, but when the menu drew (${when}) RemNote gave it nothing. ` +
          'So the citations bar is hidden and the links that need a DOI say "needs a DOI".',
        'Press Refresh.',
        true
      );
    }
    if (d.stored === 'missing-target') {
      return verdict(
        'error',
        "The DOI property links to a rem RemNote doesn't return.",
        `The property holds a link to rem ${d.targetId}, which RemNote didn't return just now — so there is no DOI to read.`,
        "Press Refresh. If it stays, press Sync in the item's menu: it writes the DOI again.",
        true
      );
    }
    if (d.stored === 'unreadable') {
      return verdict(
        'warn',
        "The DOI property couldn't be read just now.",
        d.storedError ? `RemNote: ${d.storedError}.` : '',
        'Press Run again. If it keeps failing, reload RemNote.'
      );
    }
    if (normalizeDoi(d.zoteroDoi)) {
      return verdict(
        'warn',
        "This page's DOI property is empty, but Zotero has a DOI for the item.",
        `Zotero: ${d.zoteroDoi}.`,
        "Press Sync in the item's menu, or run a sync, to fill it in."
      );
    }
    if (d.zotero === 'not-in-zotero') return goneFromZotero('So there is no DOI to read, and the citations bar stays hidden.');
    if (d.zotero === 'error' || d.zotero === 'no-key') {
      return verdict(
        'info',
        'This page has no DOI, so the citations bar is hidden.',
        d.zotero === 'no-key' ? 'The page has no Zotero key, so Zotero was not asked.' : `Zotero couldn't be asked: ${d.zoteroError}`,
        d.zotero === 'no-key'
          ? 'Run Remzot: Open Zotero Sync. Listed under Will match, this page gets its key and DOI when you apply; ' +
              "listed under Will delete, its name isn't the citation key of a paper without a page — rename it to that key first, " +
              'or merge it into the page the paper has already, if its row says so.'
          : "Press Run again. If Zotero still can't be asked, check the Zotero User ID and API Key in Remzot's settings."
      );
    }
    return verdict(
      'info',
      'This item has no DOI, in RemNote or in Zotero.',
      'The citations bar needs a DOI, so it stays hidden. Books, theses and reports often have none.',
      'Nothing to fix. If the item does have a DOI, add it in Zotero and sync.'
    );
  }
  if (!doiNow) {
    const why =
      d.stored === 'unreadable'
        ? `the DOI property couldn't be read${d.storedError ? ` (${d.storedError})` : ''}`
        : d.stored === 'missing-target'
        ? `the DOI property links to rem ${d.targetId}, which RemNote didn't return`
        : 'the DOI property is empty';
    return verdict(
      'warn',
      `The menu read DOI ${menu.doi}, but the page gives none now.`,
      `When the menu drew (${when}) it had ${menu.doi}; now ${why}.`,
      'Press Run again. If it stays, press Refresh so the menu reads the page again.',
      true
    );
  }
  if (normalizeDoi(menu.doi) !== doiNow) {
    return verdict('warn', 'The menu shows an older DOI.', `The menu read ${menu.doi}; the page now gives ${doiShown}.`, 'Press Refresh.', true);
  }
  // The menu goes by the page, and the page by its last sync: whatever Zotero changed since comes first (review F34).
  if (d.zotero === 'not-in-zotero') return goneFromZotero(`The citations bar goes by the DOI on this page, ${doiShown}.`);
  if (d.zotero === 'found' && normalizeDoi(d.zoteroDoi) !== doiNow) {
    return verdict(
      'warn',
      'Zotero has another DOI for this item.',
      `The page, and so the citations bar, goes by ${doiShown}; Zotero has ${d.zoteroDoi}.`,
      "Press Sync in the item's menu: it takes Zotero's."
    );
  }
  if (d.zotero === 'none') {
    return verdict(
      'warn',
      'This page has a DOI, but Zotero has none for the item.',
      `The citations bar goes by the page's: ${doiShown}.`,
      "If it is right, add it in Zotero. If not, press Sync in the item's menu: it takes it off the page."
    );
  }

  const src = s.sources;
  const slow = (src?.checks ?? []).filter((c) => (!c.done && now - src!.startedAt > 15_000) || c.timedOut);
  if (menu.bar === 'loading') {
    // Since R-047 (2026-11-25) the menu's lookup is bounded: each source gets 45 s, the details 30 s.
    const waited = now - (menu.askingSince ?? menu.at);
    const bounds =
      `it gives each source at most ${Math.round(SOURCE_TIME_LIMIT_MS / 1000)} s, ` +
      `then the works' details ${Math.round(ENRICH_TIME_LIMIT_MS / 1000)} s more`;
    if (waited < LOADING_PATIENCE_MS) {
      return verdict(
        'info',
        "The menu is still loading this paper's lists.",
        `For ${duration(waited)} so far — ${bounds}.`,
        'Wait a moment — this updates by itself.'
      );
    }
    const slowHere = slow.length
      ? ` Slow here too: ${slow.map((c) => `${c.name} (${c.done ? answerText(c) : `asking for ${duration(now - src!.startedAt)}`})`).join('; ')}.`
      : '';
    return verdict(
      'warn',
      `The menu has been loading this paper's lists for ${duration(waited)}.`,
      `That is longer than it should take: ${bounds}. It may be stuck.${slowHere}`,
      'Wait a minute. If nothing changes, press Refresh.',
      true
    );
  }

  // The bar is shown.
  const c = menu.counts ?? { references: 0, inLibrary: 0, citations: 0, related: 0 };
  const menuTotal = c.references + c.citations + c.related;
  const failedThen = menu.failed ?? [];
  const cut = menu.citationsCut;
  // OpenCitations running out of time is what cuts a widely cited paper's Citations list short. It is
  // not a failure to fix — the menu says why the list is cut — unless it answers in time now (below).
  const failedToFix = cut?.ocTimedOut ? failedThen.filter((f) => !f.startsWith('OpenCitations citations:')) : failedThen;
  const unasked = d.zotero === 'error' ? ` Zotero couldn't be asked whether it still has this DOI (${d.zoteroError}).` : '';
  const fine = (): Verdict =>
    cut
      ? verdict(
          'ok',
          'The citations bar looks fine; its Citations list is cut short.',
          `${cut.note} The menu shows ${countsText(c, menu.library, cut)}.${unasked}`,
          'Nothing to fix. For every work that cites the paper, open it on OpenAlex — its link in the menu.'
        )
      : verdict('ok', 'The citations bar looks fine.', `The menu shows ${countsText(c, menu.library)}.${unasked}`);
  if (!src) return verdict('info', 'Checking…');
  if (!src.counts) {
    if (menuTotal > 0 && !failedToFix.length) return fine();
    return verdict('info', 'Asking the sources…', slow.length ? `Still waiting for ${slow.map((x) => x.name).join(', ')}.` : '');
  }
  const fresh = src.counts;
  const freshTotal = fresh.references + fresh.citations + fresh.related;
  const failedNow = src.checks.filter((x) => sourceOutcome(x) === 'failed');
  const allFailed = src.checks.length > 0 && failedNow.length === src.checks.length;
  // OpenAlex refusing THIS popup's requests just now — a bad key or a used-up daily budget — and what to do
  // (R-050). Only its own answers count: the menu's refusals may be from before the key was fixed, and then
  // Refresh is all it takes.
  const oaAdvice = openAlexAdvice(failedSources(src.checks), s.openAlexKey);
  const withOA = (todo: string): string => (oaAdvice ? `${todo} ${oaAdvice}` : todo);

  if (menuTotal === 0) {
    if (freshTotal > 0) {
      return verdict(
        'warn',
        'The menu shows an older, empty answer.',
        failedThen.length
          ? `When the menu asked (${clock(menu.askedAt)}), these failed: ${failedThen.join('; ')}. Asked again now, the sources answer.`
          : `The sources had nothing when the menu asked (${clock(menu.askedAt)}), but they answer now.`,
        withOA('Press Refresh.'),
        true
      );
    }
    if (allFailed) {
      return verdict(
        'error',
        'None of the sources could be reached.',
        failedSources(src.checks).join('; '),
        withOA('Check your connection, then press Run again in a minute.')
      );
    }
    if (failedNow.length) {
      return verdict(
        'warn',
        'Some sources failed, and the rest have nothing for this paper.',
        failedSources(src.checks).join('; '),
        withOA('Press Run again in a minute.')
      );
    }
    return verdict(
      'info',
      'The sources have nothing for this paper.',
      'Every source answered, without references, citations or related works — so the bar shows 0. Nothing is wrong with Remzot.'
    );
  }

  const emptied = (
    [
      ['References', c.references, fresh.references],
      ['Citations', c.citations, fresh.citations],
      ['Related', c.related, fresh.related],
    ] as const
  ).filter(([, shown, now2]) => shown === 0 && now2 > 0);
  if (emptied.length) {
    return verdict(
      'warn',
      `The menu shows no ${emptied.map(([name]) => name).join(' or ')}, but the sources give some now.`,
      emptied.map(([name, , now2]) => `${name}: ${n(now2)} now`).join('; ') +
        (failedThen.length ? `. When the menu asked, these failed: ${failedThen.join('; ')}.` : '.'),
      withOA('Press Refresh.'),
      true
    );
  }
  // OpenCitations ran out of time when the menu asked, but answers now. Its speed varies a lot: PBE's
  // 195,908 citations took 3.4 minutes once and 14 s another time. Until the 2026-11-25 review this said
  // "Nothing to fix" while the popup itself had the longer list.
  const ocNow = src.checks.find((x) => x.list === 'citations' && x.source === 'OpenCitations');
  if (cut?.ocTimedOut && ocNow && sourceOutcome(ocNow) === 'answered' && fresh.citations > c.citations) {
    return verdict(
      'info',
      'The menu cut its Citations list short, but OpenCitations sends the rest now.',
      `When the menu asked (${clock(menu.askedAt)}), OpenCitations ran out of time, so the menu shows ` +
        `${citationsCountText(c.citations, cut)} citations. Asked again now, it answered with ${n(ocNow.count)}: ` +
        `the bar would show ${citationsCountText(fresh.citations, src.citationsCut)}.`,
      'Press Refresh to load them.',
      true
    );
  }
  if (failedToFix.length) {
    return verdict(
      'info',
      'The bar shows works, but some sources failed when the menu asked.',
      `${failedToFix.join('; ')} — their share of the lists is missing.`,
      withOA('Press Refresh to ask again.'),
      true
    );
  }
  // The menu's lists came from an earlier answer, but OpenAlex refuses the popup now (a key just entered
  // wrong, or the budget just used up): its next lookups would lack OpenAlex's part.
  if (oaAdvice) {
    return verdict(
      'warn',
      "The bar's lists are fine, but OpenAlex refused this popup's requests just now.",
      `${failedSources(src.checks)
        .filter((f) => f.startsWith('OpenAlex '))
        .join('; ')}. The menu's lists came from an earlier answer; its next lookups will lack OpenAlex's part.`,
      oaAdvice
    );
  }
  // In Library and ＋Add go by the library as RemNote gives it (R-069): in full, or not.
  const flaw = s.library && libraryText(s.library).flaw;
  if (flaw) {
    return verdict(
      'warn',
      "The lists are fine, but In Library can't be trusted.",
      `${flaw} So In Library may miss papers you have.`,
      'Press Run again in a moment. If it stays, ' +
        // A DOI property that links to a rem deleted since never comes back; a sync writes it again.
        (s.library?.unread
          ? `open ${s.library.unread === 1 ? 'that paper' : 'each of those papers'} and press Sync in its menu: that writes the DOI again.`
          : 'reload RemNote.')
    );
  }
  if (fresh.inLibrary > c.inLibrary) {
    return verdict(
      'warn',
      'The menu misses papers that are in your library.',
      `In Library shows ${inLibraryText(c.inLibrary, menu.library)}, but ${n(fresh.inLibrary)} of the listed papers are in your library now.`,
      'Press Refresh.',
      true
    );
  }
  const menuFlaw = menu.library && libraryText(menu.library).flaw;
  if (menuFlaw) {
    return verdict(
      'warn',
      "The menu hasn't read your whole library.",
      `In Library shows ${inLibraryText(c.inLibrary, menu.library)}, because when the menu read the library ${menuFlaw} RemNote gives all of it now.`,
      'Press Refresh.',
      true
    );
  }
  return fine();
}

// ───────────────────────── The report, as text ─────────────────────────

const ICON: Record<Level, string> = { ok: '✅', info: 'ℹ️', warn: '⚠️', error: '❌' };

/** Whether any source was stopped by the time limit (its works then count as 0). */
export const ranOutOfTime = (checks: SourceCheck[]): boolean => checks.some((c) => c.timedOut);

/** How many times the menu is registered, in words. */
export function menusText(n: number): string {
  if (n < 0) return "RemNote didn't say";
  if (n === 0) return 'no — it is not registered';
  if (n === 1) return 'once';
  return `${n} times — it is drawn ${n} times`;
}

export function storedText(d: DoiInfo): string {
  switch (d.stored) {
    case 'link':
      return `a link to "${d.storedDoi || '(empty)'}"`;
    case 'text':
      return `plain text "${d.storedDoi}" (written before DOIs were links; a sync upgrades it)`;
    case 'empty':
      return 'nothing';
    case 'missing-target':
      return `a link to rem ${d.targetId}, which RemNote didn't return`;
    default:
      return `couldn't be read${d.storedError ? ` (${d.storedError})` : ''}`;
  }
}

export function zoteroText(d: DoiInfo): string {
  switch (d.zotero) {
    case 'found':
      return d.zoteroDoi;
    case 'none':
      return 'no DOI';
    case 'not-in-zotero':
      return "the item isn't in Zotero (or is in its trash)";
    case 'no-key':
      return 'not asked (the page has no Zotero key)';
    default:
      return `couldn't be asked (${d.zoteroError})`;
  }
}

export function menuText(menu: MenuState | null | undefined): string {
  if (!menu) return 'no report on this page since RemNote started';
  const when = `as of ${clock(menu.at)}`;
  if (menu.missing === 'page') return `${when}: RemNote returned nothing for the page, so it showed nothing`;
  if (menu.missing === 'not-item') return `${when}: it didn't see the Zotero Item tag, so it showed nothing`;
  if (menu.missing === 'error') return `${when}: its read of the page failed (${menu.error || 'no reason given'}), so it showed nothing`;
  if (!menu.doi) return `${when}: read no DOI, so the citations bar is hidden`;
  if (menu.bar === 'loading') return `${when}: DOI ${menu.doi}; loading the lists since ${clock(menu.askingSince ?? menu.at)}`;
  const counts = menu.counts ? countsText(menu.counts, menu.library, menu.citationsCut) : '';
  const failed = menu.failed?.length ? `; failed then: ${menu.failed.join('; ')}` : '';
  return `${when}: DOI ${menu.doi}; ${counts} (sources asked ${clock(menu.askedAt)}${failed})`;
}

/** The whole report as plain text — for "Copy report". */
export function reportText(s: CheckState, menu: MenuState | null | undefined, v: Verdict, version: string): string {
  const lines: string[] = [];
  lines.push(`Remzot ${version} — citations bar debug report, ${new Date(s.ranAt).toLocaleString()}`);
  lines.push(`Verdict: ${ICON[v.level]} ${v.title}${v.detail ? ` ${v.detail}` : ''}${v.todo ? ` What to do: ${v.todo}` : ''}`);
  lines.push('');
  const p = s.page;
  lines.push(
    `Page: ${s.docId}` +
      (p ? (p.found ? ` "${p.name}" — ${p.isItem ? `a Zotero item, key ${p.key || '(none)'}` : 'not a Zotero item'}` : ' — not found') : '')
  );
  if (s.menus !== undefined) {
    lines.push(`Menu registered: ${menusText(s.menus)}`);
  }
  lines.push(`Menu on this page: ${menuText(menu)}`);
  const d = s.doi;
  if (d) {
    lines.push(`DOI as the menu reads it: ${d.asMenu || '(none)'}${d.asMenuError ? ` — error: ${d.asMenuError}` : ''}`);
    lines.push(`DOI property holds: ${storedText(d)}`);
    lines.push(`DOI in Zotero: ${zoteroText(d)}`);
  }
  if (s.library) lines.push(`Your library: ${libraryText(s.library).text}`);
  const src = s.sources;
  if (src) {
    lines.push('');
    lines.push(`Sources, asked at ${clock(src.startedAt)} about ${src.shown || src.doi}:`);
    if (s.openAlexKey !== undefined) lines.push(`  (OpenAlex asked ${openAlexKeyText(s.openAlexKey)})`);
    for (const c of src.checks) {
      lines.push(
        `  ${c.name}: ${answerText(c)}${c.statuses.length ? ` [HTTP ${c.statuses.join(', ')}]` : ''} — ${n(c.count)} works, ${duration(c.ms)}`
      );
    }
    if (src.counts) {
      lines.push(
        `  The bar would show: ${countsText(src.counts, s.library, src.citationsCut)}` +
          (ranOutOfTime(src.checks) ? ' (a source that ran out of time counts as 0 here)' : '')
      );
    }
  } else if (s.finished) {
    lines.push('Sources: not asked (no DOI anywhere)');
  }
  return lines.join('\n');
}

// ───────────────────────── The command ─────────────────────────

/** "Remzot: Debug Citations Bar": opens the popup on the page open in the focused pane. */
export async function openCiteDebug(plugin: RNPlugin): Promise<void> {
  const pane = await plugin.window.getFocusedPaneId().catch(() => undefined);
  const docId = pane ? await plugin.window.getOpenPaneRemId(pane).catch(() => undefined) : undefined;
  if (!docId) {
    await plugin.app.toast(`Open a Zotero item's page, then run ${DEBUG_COMMAND} again.`);
    return;
  }
  await plugin.widget.openPopup(CITE_DEBUG_WIDGET, { docId });
}
