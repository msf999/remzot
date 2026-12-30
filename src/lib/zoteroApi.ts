/** Minimal Zotero Web API client built on the browser `fetch` API.
 *
 * We hit the public REST API directly. Zotero responds with
 * `Access-Control-Allow-Origin: *`, so no client library or CORS proxy is needed
 * (unlike the heavier reference connector which depends on `zotero-api-client`).
 */
import type { RNPlugin } from '@remnote/plugin-sdk';
import { SETTINGS } from './consts';
import type { SyncLog } from './log';
import { bareDoi, normalizeDoi } from './library';

/** A Zotero creator (author/editor/translator/…). People have first/last; institutions have `name`. */
export interface ZoteroCreator {
  creatorType: string;
  firstName?: string;
  lastName?: string;
  name?: string;
}

/** A top-level Zotero item with the fields we read for metadata. */
export interface ZoteroItem {
  key: string;
  version: number;
  data: {
    itemType: string;
    title?: string;
    shortTitle?: string;
    /** Native Zotero / Better BibTeX citation key, when present. */
    citationKey?: string;
    creators?: ZoteroCreator[];
    publicationTitle?: string;
    publisher?: string;
    /** Container-title fields for non-journal item types (used as the "Publication" fallback). */
    bookTitle?: string;
    proceedingsTitle?: string;
    conferenceName?: string;
    university?: string;
    institution?: string;
    repository?: string;
    websiteTitle?: string;
    blogTitle?: string;
    encyclopediaTitle?: string;
    dictionaryTitle?: string;
    date?: string;
    /** When the item was added to Zotero, in UTC: `2024-05-03T14:20:00Z`. */
    dateAdded?: string;
    url?: string;
    DOI?: string;
    /** Free-text "extra" field; books/reports/theses/preprints often put `DOI: 10.x` here. */
    extra?: string;
    abstractNote?: string;
    /** Keys of the collections this item is DIRECTLY in. */
    collections?: string[];
    tags?: { tag: string }[];
    /** Set to 1 while the item is in the Zotero trash — the single-item GET still returns it
     *  (HTTP 200) until it's purged, unlike `/items/top` which excludes trashed items. */
    deleted?: number;
  };
  meta?: {
    /** ISO-ish date string Zotero parsed from `data.date`; '' if unparseable. */
    parsedDate?: string;
    creatorSummary?: string;
  };
}

/** A Zotero collection, normalized (parentCollection:false → null). */
export interface ZoteroCollection {
  key: string;
  name: string;
  parentKey: string | null;
  /** In Zotero's trash: the list still names it, but nothing should be filed there. */
  trashed: boolean;
}

const ZOTERO_API_BASE = 'https://api.zotero.org';
const PAGE_LIMIT = 100;
/** Zotero accepts at most 50 objects per create/update request (413 beyond that). */
export const ZOTERO_WRITE_BATCH = 50;
/** …and at most 50 keys in one `itemKey=` or `collectionKey=`. */
const KEYS_PER_REQUEST = 50;

/**
 * Shared flow-control state for every api.zotero.org request in this session.
 *
 * Zotero publishes two headers: `Backoff: <seconds>` on a SUCCESSFUL response ("keep going, but
 * slow down") and `Retry-After: <seconds>` alongside 429/503 ("this request was rejected"). Both
 * are library-wide, so the pause has to be shared across every call site rather than per-function.
 */
let zoteroPauseUntil = 0;
let zoteroRetryCount = 0;

/** True for an abort (the popup closed mid-fetch) — from `fetch` itself or from `sleep`. */
export function isAbortError(e: unknown): boolean {
  return !!e && typeof e === 'object' && (e as { name?: string }).name === 'AbortError';
}

const abortError = (): Error => {
  const e = new Error('Fetch cancelled');
  e.name = 'AbortError';
  return e;
};

/**
 * Sleep `ms`, rejecting at once with an AbortError if `signal` aborts first — so a throttle wait of
 * up to a minute cannot outlive the popup that asked for it.
 */
const sleep = (ms: number, signal?: AbortSignal): Promise<void> =>
  new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(abortError());
    const onAbort = () => {
      clearTimeout(timer);
      reject(abortError());
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });

/** Retries + waits observed since the last report — surfaced in the sync log. */
export function zoteroThrottleReport(): { retries: number; pausedMs: number } {
  const r = { retries: zoteroRetryCount, pausedMs: Math.max(0, zoteroPauseUntil - Date.now()) };
  zoteroRetryCount = 0;
  return r;
}

/** One Zotero request gets this long, its answer's body included (a page of 100 papers takes 3–9 s). */
const REQUEST_LIMIT_MS = 120_000;
/** Citoid asks the publisher's page in turn, which can take a while. */
const CITOID_LIMIT_MS = 60_000;

/** `fetch` with a time limit (R-016). It holds for reading the answer too: after it, `res.json()` fails with
 *  the same words. An abort by the caller's own signal stays an abort. */
async function fetchWithin(ms: number, who: string, url: string, init: RequestInit = {}): Promise<Response> {
  const own = new AbortController();
  const outer = init.signal;
  if (outer?.aborted) throw abortError();
  outer?.addEventListener('abort', () => own.abort(abortError()), { once: true });
  // Left running once the headers are there: aborting a request that is over does nothing.
  setTimeout(() => own.abort(new Error(`${who} didn't answer within ${Math.round(ms / 1000)} seconds`)), ms);
  return fetch(url, { ...init, signal: own.signal });
}

/**
 * `fetch` for the Zotero API that honours the documented flow control, so a large run (e.g. one
 * note per library item) cannot hammer the service into throttling us out.
 */
async function zoteroFetch(url: string, init?: RequestInit): Promise<Response> {
  const MAX_ATTEMPTS = 6;
  for (let attempt = 0; ; attempt += 1) {
    // In steps, since a request under way meanwhile can lengthen the pause.
    for (let wait = zoteroPauseUntil - Date.now(); wait > 0; wait = zoteroPauseUntil - Date.now())
      await sleep(Math.min(wait, 60_000), init?.signal ?? undefined);

    const res = await fetchWithin(REQUEST_LIMIT_MS, 'Zotero', url, init);

    // A `Backoff` on any response means "slow down" — respect it for subsequent requests.
    const backoff = Number(res.headers.get('Backoff'));
    if (Number.isFinite(backoff) && backoff > 0) {
      zoteroPauseUntil = Math.max(zoteroPauseUntil, Date.now() + backoff * 1000);
    }

    if ((res.status === 429 || res.status === 503) && attempt < MAX_ATTEMPTS - 1) {
      const retryAfter = Number(res.headers.get('Retry-After'));
      const delay =
        Number.isFinite(retryAfter) && retryAfter > 0
          ? retryAfter * 1000
          : Math.min(2 ** attempt * 1000, 32_000); // exponential fallback when the header is absent
      zoteroPauseUntil = Math.max(zoteroPauseUntil, Date.now() + delay);
      zoteroRetryCount += 1;
      // eslint-disable-next-line no-console
      console.warn(
        `Remzot: Zotero returned ${res.status}; waiting ${Math.round(delay / 1000)}s then retrying ` +
          `(attempt ${attempt + 2}/${MAX_ATTEMPTS}).`
      );
      await sleep(delay, init?.signal ?? undefined);
      continue;
    }
    return res;
  }
}


/**
 * Build an Error that's ALREADY been surfaced to the user via `plugin.app.toast`. Callers that
 * wrap these in their own try/catch (e.g. the on-page menu's Sync handler) can check `.toasted`
 * to avoid showing a second, duplicate toast. The main sync ignores the flag (no behavior change).
 */
function toastedError(msg: string): Error {
  const e = new Error(msg) as Error & { toasted?: boolean };
  e.toasted = true;
  return e;
}

/**
 * Name used for the item's Remnote document. Prefers the REAL citation key when Zotero exposes one
 * (`data.citationKey` — Better BibTeX / native), so the doc tracks BBT (and a global sync renames the
 * doc when BBT or the user later changes it). When there's no real citekey yet (e.g. a Citoid-created
 * item just added via the menu) it falls back to a GENERATED BBT-style key, then the title, then the
 * Zotero key.
 */
export function displayName(item: ZoteroItem): string {
  const data = item.data ?? ({} as ZoteroItem['data']);
  return data.citationKey || generateCitekey(item) || data.title || data.shortTitle || item.key;
}

/** Better BibTeX's DEFAULT `skipWords` list (verbatim from its `preferences.yaml`), the words dropped
 *  from a title when building a short title. Faithful to BBT so generated keys match the user's
 *  (default-config) ones \u2014 note it includes short function words like `ab`, `is`, `al`, `et`, `von`. */
const CITEKEY_SKIP_WORDS = new Set(
  ('a,ab,aboard,about,above,across,after,against,al,along,amid,among,an,and,anti,around,as,at,before,' +
    'behind,below,beneath,beside,besides,between,beyond,but,by,d,da,das,de,del,dell,dello,dei,degli,' +
    'della,dell,delle,dem,den,der,des,despite,die,do,down,du,during,ein,eine,einem,einen,einer,eines,' +
    'el,en,et,except,for,from,gli,i,il,in,inside,into,is,l,la,las,le,les,like,lo,los,near,nor,of,off,' +
    'on,onto,or,over,past,per,plus,round,save,since,so,some,sur,than,the,through,to,toward,towards,un,' +
    'una,unas,under,underneath,une,unlike,uno,unos,until,up,upon,versus,via,von,while,with,within,' +
    'without,yet,zu,zum').split(',')
);

/** Better BibTeX's `citekeyUnsafeChars` (default `\"#%'(),={}~`) plus whitespace and the unknown-char
 *  marker U+FFFD \u2014 removed from the assembled key. Hyphens, `$`, `+`, `.` are NOT unsafe and survive. */
const CITEKEY_UNSAFE = /[\\"#%'(),={}~\s\ufffd]/g;

/** Unicode punctuation BBT's `nopunct` strips from a title word (open/close/initial/final/other
 *  punctuation). `:` and `/` are handled separately (replaced by spaces) before this runs. */
const CITEKEY_PUNCT = /[\p{Pe}\p{Pf}\p{Pi}\p{Po}\p{Ps}]/gu;
/** Dash characters BBT's `nopunct` collapses (here to '', so `Alkali-Ion` -> `AlkaliIon`). */
const CITEKEY_DASH = /[\p{Pd}\u2500\uff0d\u2015]/gu;

/** Fold a string to ASCII the way BBT's `citekeyFold` (default ON) does: transliterate the special
 *  Latin letters, normalize the Unicode hyphens BBT's fold maps to ASCII `-` (so `Guan\u2010ewang` keeps
 *  one hyphen), then NFKD-decompose and drop combining diacritics (\u00e9->e, \u00f1->n, \u00fc->u, ...). */
function foldAscii(s: string): string {
  return transliterateLatin(s).replace(/[\u2010\u2011]/g, '-').normalize('NFKD').replace(/[\u0300-\u036f]/g, '');
}

/** Transliterate the non-decomposable Latin letters that NFKD leaves intact (so they aren't dropped
 *  by the ASCII strip), matching Better BibTeX's defaults: \u00df\u2192ss, \u00f8\u2192o, \u0142\u2192l, \u0111\u2192d, \u00fe\u2192th, \u00e6\u2192ae, \u0153\u2192oe. */
function transliterateLatin(s: string): string {
  return s
    .replace(/\u00df/g, 'ss')
    .replace(/\u00f8/g, 'o')
    .replace(/\u00d8/g, 'O')
    .replace(/\u0142/g, 'l')
    .replace(/\u0141/g, 'L')
    .replace(/\u0111/g, 'd')
    .replace(/\u0110/g, 'D')
    .replace(/\u00fe/g, 'th')
    .replace(/\u00de/g, 'Th')
    .replace(/\u00e6/g, 'ae')
    .replace(/\u00c6/g, 'Ae')
    .replace(/\u0153/g, 'oe')
    .replace(/\u0152/g, 'Oe');
}

/** BBT `nopunct(word, '')`: drop dashes then Unicode punctuation, leaving letters/digits and the
 *  symbols BBT keeps (`$`, `+`, ...). */
function nopunct(word: string): string {
  return word.replace(CITEKEY_DASH, '').replace(CITEKEY_PUNCT, '');
}

/** BBT's `titleWords`: the significant words of the title, in order. BBT delegates tokenization to the
 *  `compromise` NLP lib (`nlp(title).json()`); since it isn't vendored, its observable boundary rules
 *  are encoded as the pre-split `replace`s below. Each resulting word is then nopunct'd + ASCII-folded,
 *  and skip-words / single non-digit letters are dropped. */
function titleWords(title: string): string[] {
  return title
    // BBT strips ALL HTML from the title upstream (Li<sub>2</sub>O -> Li2O).
    .replace(/<[^>]+>/g, '')
    // compromise strips the possessive `'s` (Zemansky's -> Zemansky).
    .replace(/['’]s\b/g, '')
    // A parenthetical containing a comma is a list (Cu(In,Ga)Se2) -> compromise splits it into its
    // members; a comma-less one (Cu(InGa)Se) stays joined. Drop only the list parens (commas split next).
    .replace(/\(([^()]*,[^()]*)\)/g, ' $1 ')
    // Word boundaries in compromise's tokenizer: `/` and `:` (the only two BBT spells out), commas, and
    // the U+2212 chemistry MINUS (La1−x, Semiconductor−Liquid).
    .replace(/[/:,−]/g, ' ')
    // Only the ASCII hyphen `-` contracts a compound into one word (Alkali-Ion -> AlkaliIon); en/em/other
    // dashes are word SEPARATORS (Grimm–Sommerfeld -> Grimm + Sommerfeld, Mn–Ge–N -> Mn + Ge).
    .replace(/[\p{Pd}─－―]/gu, (m) => (m === '-' ? '-' : ' '))
    .split(/\s+/)
    .map((w) => foldAscii(nopunct(w)))
    .filter(
      (w) =>
        w.length > 0 &&
        !([...w].length === 1 && !/^\d+$/.test(w)) &&
        !CITEKEY_SKIP_WORDS.has(w.toLowerCase())
    );
}

/** BBT's `$shorttitle(n, n)`: the first `n` significant title words, each with its first letter
 *  capitalized (internal capitals preserved), concatenated. */
function shortTitle(words: string[], n = 3): string {
  return words
    .slice(0, n)
    .map((w) => w.charAt(0).toUpperCase() + w.slice(1))
    .join('');
}

/**
 * Generate a Better-BibTeX-style citation key in BBT's classic DEFAULT format
 * `auth.lower + shorttitle(3,3) + year`, faithfully reimplemented from BBT's `formatter.ts`:
 *   - auth.lower = first author's (else editor/translator/collaborator) last name, ASCII-folded +
 *     lowercased, hyphens kept (`burgos-caminal`), spaces/unsafe chars dropped (`van der Ven` ->
 *     `vanderven`);
 *   - shorttitle(3,3) = the first 3 significant title words — HTML stripped, `/` and `:` -> spaces,
 *     skip-words dropped, single non-digit letters dropped, punctuation/dashes removed, ASCII-folded
 *     — each with its first letter capitalized (internal capitals preserved), concatenated;
 *   - year = the 4-digit publication year.
 * Best-effort: the REAL `data.citationKey` always wins in `displayName`, and a global sync renames
 * the doc to it when BBT (or the user) assigns/changes/pins the key. It cannot reproduce library-wide
 * collision suffixes (`...a`/`...b`) or pinned keys. Returns '' if it can't build at least a letter.
 */
export function generateCitekey(item: ZoteroItem): string {
  const data = item.data ?? ({} as ZoteroItem['data']);
  // auth.lower: BBT's `*` creator precedence is author -> editor -> translator -> collaborator; take
  // the FIRST creator of the first non-empty kind.
  const creators = data.creators ?? [];
  const first =
    creators.find((c) => c.creatorType === 'author') ??
    creators.find((c) => c.creatorType === 'editor') ??
    creators.find((c) => c.creatorType === 'translator') ??
    creators[0];
  // Author name is folded + lowercased but NOT punctuation-stripped (only the final unsafe-char pass
  // touches it) — so `Burgos-Caminal` keeps its hyphen and `O'Brien` loses only the apostrophe.
  const auth = first ? foldAscii(first.lastName || first.name || '').toLowerCase() : '';

  // shorttitle(3,3): first 3 significant title words, each first-letter-capitalized (tokenization +
  // skip-word/single-char filtering live in titleWords; capitalization+join in shortTitle).
  const shorttitle = shortTitle(titleWords(data.title || data.shortTitle || ''));

  // Require at least one LETTER — else a numeric/symbol-only title (datasets, standards) would yield
  // a digit-soup key; returning '' lets displayName fall back to the readable title.
  if (!/[A-Za-z]/.test(auth + shorttitle)) return '';
  const year = parseYear(item.meta?.parsedDate) || (data.date?.match(/\d{4}/)?.[0] ?? '');
  // BBT removes its unsafe chars + whitespace from the assembled key (so `van der ven` -> `vanderven`).
  return `${auth}${shorttitle}${year}`.replace(CITEKEY_UNSAFE, '');
}

/** Reports fetch progress to the UI: items kept so far + the library total (0 if unknown). */
export type FetchProgressFn = (fetched: number, total: number) => void;

/**
 * What is wrong with a `format=versions` answer, if anything. The key of every entry there is, in one answer: what it
 * doesn't name counts as gone, so it must be whole. Without its notes, say, every paper would get a second one. It
 * comes with its own count.
 */
const notWhole = (keys: unknown, total: number): string | undefined => {
  const listed = Array.isArray(keys) ? 0 : Object.keys((keys as object) ?? {}).length;
  return listed < total ? `its list of keys is not complete (${listed} of ${total})` : undefined;
};

/** A Zotero list to read whole. */
interface ZoteroList {
  /** Its address below the library: `/items/top`, `/collections`, `/items`, `/items/<key>/children`. */
  path: string;
  /** What else to ask for, e.g. `itemType=note`. */
  query?: string;
  /** How its error message begins; the status follows. */
  failed: string;
  /** The log tag. */
  section: string;
  /** False when the caller reports the error itself. */
  toast?: boolean;
}

/** An entry of a list, as far as reading it goes. */
interface ListEntry {
  key: string;
  version?: number;
}

/** A list as Zotero had it at one moment. */
interface WholeList<T> {
  entries: T[];
  /** The library's version at that moment, 0 when Zotero doesn't say. */
  version: number;
  /** The keys of entries Zotero lists but didn't hand over; normally none. */
  missing: string[];
}

/** Keys for a message: the first ten. */
const someKeys = (keys: string[]): string => keys.slice(0, 10).join(', ') + (keys.length > 10 ? ', …' : '');

/**
 * Read a whole Zotero list, as it was at ONE moment.
 *
 * Zotero pages by position. When the library changes between two pages, an entry comes twice, or is skipped
 * without a word: trash a paper of page 1, and the first one of page 2 moves up into the page already read. Get
 * from Zotero then offered to delete the page of a paper that was still there (review F7). So a list that takes
 * more than one page is compared, at the end, with `format=versions`: there Zotero names every entry with its
 * version in ONE answer (1,500 of them in 0.6 s). What is missing or older is asked for by key; what is no longer
 * listed is dropped. The library may change all the while: every annotation and every page turned counts as a
 * change in Zotero, so waiting for a quiet minute would fail whenever it is in use.
 */
async function readList<T extends ListEntry>(
  plugin: RNPlugin,
  list: ZoteroList,
  log?: SyncLog,
  onProgress?: FetchProgressFn,
  signal?: AbortSignal
): Promise<WholeList<T>> {
  const { userId, headers } = await readZoteroCreds(plugin, log);
  const library = `${ZOTERO_API_BASE}/users/${encodeURIComponent(userId)}`;
  const fail = async (why: string): Promise<never> => {
    const msg = `${list.failed}: ${why}`;
    log?.log(list.section, `ERROR: ${msg}`);
    if (list.toast === false) throw new Error(msg);
    await plugin.app.toast(msg);
    throw toastedError(msg);
  };
  const ask = async <B>(path: string, query: string): Promise<{ body: B; total: number; version: number }> => {
    const res = await zoteroFetch(`${library}${path}?${query}`, { headers, signal });
    if (!res.ok) await fail(`HTTP ${res.status} ${res.statusText}`);
    return {
      body: (await res.json()) as B,
      total: Number(res.headers.get('Total-Results')) || 0,
      version: Number(res.headers.get('Last-Modified-Version')) || 0,
    };
  };
  const listQuery = list.query ? `${list.query}&` : '';
  const entries = new Map<string, T>();
  const keep = (page: T[]) => page.forEach((e) => entries.set(e.key, e)); // the last one read wins

  log?.log(list.section, `Endpoint: GET ${library}${list.path} (${PAGE_LIMIT} a page).`);
  let version = 0;
  let pages = 0;
  let total = 0;
  for (let start = 0; ; start += PAGE_LIMIT) {
    const page = await ask<T[]>(list.path, `${listQuery}limit=${PAGE_LIMIT}&start=${start}`);
    keep(page.body);
    pages += 1;
    ({ total, version } = page);
    log?.log(list.section, `Page ${pages}: ${page.body.length} returned; ${entries.size} so far${total ? ` of ${total}` : ''}.`);
    onProgress?.(entries.size, total);
    // A page with fewer than it can hold is the last one, unless Zotero counts more.
    if (total ? start + PAGE_LIMIT >= total : page.body.length < PAGE_LIMIT) break;
  }
  if (pages === 1 && entries.size >= total) return { entries: [...entries.values()], version, missing: [] };

  const all = await ask<Record<string, number>>(list.path, `${listQuery}format=versions`);
  const wrong = notWhole(all.body, all.total || 1);
  if (wrong) await fail(wrong);
  let gone = 0;
  for (const key of [...entries.keys()])
    if (!(key in all.body)) {
      entries.delete(key);
      gone += 1;
    }
  const want = Object.keys(all.body).filter((key) => (entries.get(key)?.version ?? -1) < all.body[key]);
  const [path, byKey] = list.path === '/collections' ? ['/collections', 'collectionKey'] : ['/items', 'itemKey'];
  for (let i = 0; i < want.length; i += KEYS_PER_REQUEST)
    keep((await ask<T[]>(path, `${byKey}=${want.slice(i, i + KEYS_PER_REQUEST).join(',')}&limit=${KEYS_PER_REQUEST}`)).body);
  const missing = want.filter((key) => !entries.has(key));
  log?.log(
    list.section,
    `Compared with Zotero's list of all ${Object.keys(all.body).length} keys (library version ${all.version})` +
      (gone || want.length
        ? `: it changed while it was being read — ${want.length} fetched again, ${gone} no longer there.`
        : ': complete.') +
      (missing.length ? ` ${missing.length} of them Zotero did not hand over: ${someKeys(missing)}.` : '')
  );
  return { entries: [...entries.values()], version: all.version, missing };
}

/**
 * Fetch every top-level item from the user's personal Zotero library.
 * Uses the `/items/top` endpoint (excludes child notes/attachments), 100 items at a time (`readList`).
 * Throws (after a toast) if credentials are missing or a request fails.
 * Calls `onProgress` after each page (total comes from the `Total-Results` header), and once at the end with the
 * papers read and the papers there are: fewer read than there are means that the download is incomplete.
 */
export async function fetchTopItems(
  plugin: RNPlugin,
  log?: SyncLog,
  onProgress?: FetchProgressFn,
  signal?: AbortSignal
): Promise<ZoteroItem[]> {
  const userId = (await plugin.settings.getSetting<string>(SETTINGS.userId))?.trim();
  const apiKey = (await plugin.settings.getSetting<string>(SETTINGS.apiKey))?.trim();

  log?.section('Connect to Zotero');
  log?.log('fetch', `User ID setting: ${userId ? 'present' : '(missing)'}`);
  // Never log the key itself — only whether it's set and how long it is.
  log?.log('fetch', `API Key setting: ${apiKey ? `present (${apiKey.length} chars)` : '(missing)'}`);

  const read = await readList<ZoteroItem>(
    plugin,
    { path: '/items/top', failed: 'Zotero API request failed', section: 'fetch' },
    log,
    onProgress,
    signal
  );
  // `/top` lists notes and files that hang under no paper as well.
  const items = read.entries.filter((it) => it.data?.itemType !== 'attachment' && it.data?.itemType !== 'note');
  const dropped = read.entries.length - items.length;
  onProgress?.(items.length, items.length + read.missing.length);
  const byType = new Map<string, number>();
  for (const it of items) {
    const t = it.data?.itemType ?? '(unknown)';
    byType.set(t, (byType.get(t) ?? 0) + 1);
  }
  const typeSummary = [...byType.entries()]
    .sort((a, b) => b[1] - a[1])
    .map(([t, n]) => `${t}=${n}`)
    .join(', ');
  log?.log(
    'fetch',
    `Fetched ${items.length} top-level item(s); ${dropped} attachment/note dropped.`
  );
  if (typeSummary) log?.log('fetch', `By item type: ${typeSummary}.`);

  return items;
}

/**
 * Fetch ONE top-level item by its Zotero key (for the on-page menu's per-item Sync).
 * Returns null on HTTP 404 (the item was deleted from Zotero); throws (after a toast) on
 * missing credentials or any other non-OK status. The single-item endpoint returns the item
 * object directly (same shape as a page element), including its current `version` + `tags`.
 */
export async function fetchItemByKey(
  plugin: RNPlugin,
  itemKey: string,
  log?: SyncLog,
  signal?: AbortSignal
): Promise<ZoteroItem | null> {
  const { userId, headers } = await readZoteroCreds(plugin, log);
  const url = `${ZOTERO_API_BASE}/users/${encodeURIComponent(userId)}/items/${encodeURIComponent(
    itemKey
  )}`;
  log?.log('fetch', `Endpoint: GET ${url} (single item).`);
  // `signal` (the debug popup's time limit) also cuts short zoteroFetch's waits between retries.
  const res = await zoteroFetch(url, { headers, signal });
  if (res.status === 404) {
    log?.log('fetch', `Item ${itemKey} not found in Zotero (HTTP 404).`);
    return null;
  }
  if (!res.ok) {
    const msg = `Zotero item fetch failed for ${itemKey}: HTTP ${res.status} ${res.statusText}`;
    log?.log('fetch', `ERROR: ${msg}`);
    await plugin.app.toast(msg);
    throw toastedError(msg);
  }
  const item = (await res.json()) as ZoteroItem;
  // A trashed-but-not-purged item still returns HTTP 200 here (with data.deleted=1), but the main
  // sync's /items/top excludes it. Treat it as not-found so we neither pull it nor push tags back
  // to a trashed item — matching the documented "removed from Zotero" behavior.
  if (item.data?.deleted) {
    log?.log('fetch', `Item ${itemKey} is in the Zotero trash (data.deleted=${item.data.deleted}) — treating as not-found.`);
    return null;
  }
  return item;
}

/** Read + validate Zotero credentials, returning the auth headers. Throws (after a toast) if missing. */
export async function readZoteroCreds(
  plugin: RNPlugin,
  log?: SyncLog
): Promise<{ userId: string; headers: Record<string, string> }> {
  const userId = (await plugin.settings.getSetting<string>(SETTINGS.userId))?.trim();
  const apiKey = (await plugin.settings.getSetting<string>(SETTINGS.apiKey))?.trim();
  if (!userId || !apiKey) {
    const msg = 'Set your Zotero User ID and API Key in the plugin settings first.';
    log?.log('fetch', `ERROR: ${msg}`);
    await plugin.app.toast(msg);
    throw toastedError(msg);
  }
  return { userId, headers: { 'Zotero-API-Key': apiKey, 'Zotero-API-Version': '3' } };
}

/** Fetch every collection in the personal library, normalized for tree-building. */
export async function fetchCollections(
  plugin: RNPlugin,
  log?: SyncLog,
  signal?: AbortSignal
): Promise<ZoteroCollection[]> {
  const read = await readList<ListEntry & { data?: { name?: string; parentCollection?: string | false; deleted?: boolean | number } }>(
    plugin,
    { path: '/collections', failed: 'Zotero collections request failed', section: 'fetch' },
    log,
    undefined,
    signal
  );
  const out = read.entries.map((c) => ({
    key: c.key,
    name: (c.data?.name ?? '').trim() || '(unnamed collection)',
    parentKey: c.data?.parentCollection || null,
    trashed: !!c.data?.deleted,
  }));
  log?.log('fetch', `Fetched ${out.length} collection(s).`);
  return out;
}

/**
 * Whether the key in the settings may see the user's notes; undefined when Zotero doesn't say. A key without that right of
 * its own ("Allow notes access") gets its lists without the notes, and without a word (zotero/dataserver,
 * model/Items.inc.php, read 2026-12-30). So every sync would take it that no paper has a note, and make another one (review S-04).
 */
export async function mayReadNotes(plugin: RNPlugin, log?: SyncLog, signal?: AbortSignal): Promise<boolean | undefined> {
  try {
    const { headers } = await readZoteroCreds(plugin, log);
    const res = await zoteroFetch(`${ZOTERO_API_BASE}/keys/current`, { headers, signal });
    const user = res.ok ? ((await res.json()) as { access?: { user?: { notes?: boolean } } }).access?.user : undefined;
    return user ? !!user.notes : undefined;
  } catch (err) {
    if (isAbortError(err)) throw err;
    return undefined;
  }
}

/** The key of every paper in Zotero now, its trash left out: one answer. Throws if it doesn't come. */
export async function topItemKeys(plugin: RNPlugin, log?: SyncLog): Promise<Set<string>> {
  const { userId, headers } = await readZoteroCreds(plugin, log);
  const res = await zoteroFetch(`${ZOTERO_API_BASE}/users/${encodeURIComponent(userId)}/items/top?format=versions`, { headers });
  if (!res.ok) throw new Error(`Zotero's list of papers: HTTP ${res.status}`);
  const keys = (await res.json()) as Record<string, number>;
  const wrong = notWhole(keys, Number(res.headers.get('Total-Results')) || 0);
  if (wrong) throw new Error(`Zotero's list of papers: ${wrong}`);
  return new Set(Object.keys(keys));
}

/** Built-in fallback item-type → English label map (used if /itemTypes can't be fetched). */
const FALLBACK_TYPE_LABELS: Record<string, string> = {
  artwork: 'Artwork', audioRecording: 'Audio Recording', bill: 'Bill', blogPost: 'Blog Post',
  book: 'Book', bookSection: 'Book Section', case: 'Case', computerProgram: 'Software',
  conferencePaper: 'Conference Paper', dictionaryEntry: 'Dictionary Entry', document: 'Document',
  email: 'E-mail', encyclopediaArticle: 'Encyclopedia Article', film: 'Film', forumPost: 'Forum Post',
  hearing: 'Hearing', instantMessage: 'Instant Message', interview: 'Interview',
  journalArticle: 'Journal Article', letter: 'Letter', magazineArticle: 'Magazine Article',
  manuscript: 'Manuscript', map: 'Map', newspaperArticle: 'Newspaper Article', patent: 'Patent',
  podcast: 'Podcast', preprint: 'Preprint', presentation: 'Presentation',
  radioBroadcast: 'Radio Broadcast', report: 'Report', statute: 'Statute', thesis: 'Thesis',
  tvBroadcast: 'TV Broadcast', videoRecording: 'Video Recording', webpage: 'Web Page',
};

/**
 * Build an itemType → human label map. Seeds the built-in fallback, then overlays the official
 * localized labels from Zotero's public `/itemTypes` endpoint (no auth needed). Never throws.
 */
export async function fetchItemTypeLabels(
  plugin: RNPlugin,
  log?: SyncLog,
  signal?: AbortSignal
): Promise<Map<string, string>> {
  const map = new Map<string, string>(Object.entries(FALLBACK_TYPE_LABELS));
  try {
    const res = await zoteroFetch(`${ZOTERO_API_BASE}/itemTypes?locale=en-US`, { signal });
    if (res.ok) {
      const rows = (await res.json()) as { itemType: string; localized: string }[];
      for (const r of rows) if (r.itemType && r.localized) map.set(r.itemType, r.localized);
      log?.log('fetch', `Item-type labels: loaded ${rows.length} from Zotero /itemTypes.`);
    } else {
      log?.log('fetch', `Item-type labels: /itemTypes HTTP ${res.status}; using built-in fallback.`);
    }
  } catch (err) {
    const m = err instanceof Error ? err.message : String(err);
    log?.log('fetch', `Item-type labels: fetch failed (${m}); using built-in fallback.`);
  }
  return map;
}

/**
 * Overwrite a Zotero item's **entire** tag set (replace-exactly). Sends a PATCH with the new tags
 * and the item's known `version` in `If-Unmodified-Since-Version`, so a server-side change since
 * fetch yields HTTP 412 (we surface it rather than clobber). Requires an API key with write access.
 * Returns the item's new version (from the `Last-Modified-Version` response header).
 */
export async function pushItemTags(
  plugin: RNPlugin,
  itemKey: string,
  itemVersion: number,
  tags: string[],
  log?: SyncLog
): Promise<number> {
  const { userId, headers } = await readZoteroCreds(plugin, log);
  const url = `${ZOTERO_API_BASE}/users/${encodeURIComponent(userId)}/items/${encodeURIComponent(
    itemKey
  )}`;
  const body = JSON.stringify({ tags: tags.map((tag) => ({ tag })) });
  const res = await zoteroFetch(url, {
    method: 'PATCH',
    headers: {
      ...headers,
      'Content-Type': 'application/json',
      'If-Unmodified-Since-Version': String(itemVersion),
    },
    body,
  });
  if (res.status === 412) {
    const msg = `Item ${itemKey} changed on Zotero since the last fetch (HTTP 412). Re-fetch before pushing.`;
    log?.log('apply', `ERROR: ${msg}`);
    throw new Error(msg);
  }
  if (!res.ok) {
    const msg = `Zotero tag write failed for ${itemKey}: HTTP ${res.status} ${res.statusText}.`;
    log?.log('apply', `ERROR: ${msg}`);
    throw new Error(msg);
  }
  const parsed = Number(res.headers.get('Last-Modified-Version'));
  const newVersion = Number.isFinite(parsed) && parsed > 0 ? parsed : itemVersion;
  log?.log(
    'apply',
    `  pushed ${tags.length} tag(s) to Zotero item ${itemKey} (v${itemVersion}→v${newVersion}): [${tags.join(
      ', '
    )}]`
  );
  return newVersion;
}

// ───────────────────────── Child notes (Remnote → Zotero, one-way) ─────────────────────────

/**
 * A Zotero child note. `note` is HTML; `parentItem` is the owning item's key.
 *
 * VERIFIED against the live API (2026-09-01 probe): Zotero's sanitizer round-tripped our note
 * HTML BYTE-IDENTICALLY — p / h1-h3 / ul / li / strong / em / code / s / a all survived, as did
 * `zotero://` links, emoji and the trailing `remzot:<hash>` marker.
 */
export interface ZoteroNote {
  key: string;
  version: number;
  parentItem?: string;
  note: string;
  /** When it was made, by Zotero's clock. */
  dateAdded?: string;
}

/** A note as Zotero's lists give it. */
type RawNote = ListEntry & { data?: { key?: string; version?: number; parentItem?: string; note?: string; dateAdded?: string; deleted?: unknown } };

/** Zotero leaves the trash out of its lists; this guards it anyway, so a note Remzot moved to the trash is never
 *  offered again or written to (R-031). */
const toNotes = (raw: RawNote[]): ZoteroNote[] =>
  raw
    .filter((r) => !r.data?.deleted)
    .map((r) => ({
      key: r.data?.key ?? r.key,
      version: r.data?.version ?? r.version ?? 0,
      parentItem: r.data?.parentItem,
      note: r.data?.note ?? '',
      dateAdded: r.data?.dateAdded,
    }));

/**
 * Every note item in the personal library, in ONE paginated sweep, with the library's version at that moment.
 *
 * Deliberately not `/items/<key>/children` per item — that would be one request per library
 * item (~1500). `?itemType=note` over `/items` returns child notes too (unlike `/items/top`,
 * which excludes them), each carrying its own `parentItem`, `key` and `version`.
 *
 * `missing`: the notes Zotero names but didn't hand over. The sweep goes on without them, or one such note would stop
 * every sync; the caller must then not count on a paper having none (FX-07).
 *
 * `since`: only the notes made or changed after that library version. An Apply asks it before it makes notes, for
 * those that arrived after the preview (review F13). There one that isn't handed over is an error: it may be the very
 * note that is about to be made.
 */
export async function fetchAllNotes(
  plugin: RNPlugin,
  log?: SyncLog,
  onProgress?: FetchProgressFn,
  signal?: AbortSignal,
  since?: number
): Promise<{ notes: ZoteroNote[]; version: number; missing: string[] }> {
  if (since === undefined) log?.section('Fetch Zotero notes');
  const read = await readList<RawNote>(
    plugin,
    {
      path: '/items',
      query: `itemType=note${since === undefined ? '' : `&since=${since}`}`,
      failed: 'Zotero note fetch failed',
      section: 'notes',
      toast: since === undefined,
    },
    log,
    onProgress,
    signal
  );
  if (since !== undefined && read.missing.length)
    throw new Error(`Zotero didn't give ${read.missing.length} of the notes added since the preview (${someKeys(read.missing)})`);
  const notes = toNotes(read.entries);
  log?.log('notes', `Fetched ${notes.length} note item(s) from Zotero.`);
  return { notes, version: read.version, missing: read.missing };
}

/**
 * The child notes of ONE item — used by the per-item Sync, where a full sweep would be waste.
 *
 * NEVER an empty list when a request failed: that means "this item has no notes", and the caller would make a
 * SECOND copy of a note that exists. It throws, and syncSingleItem reports that the notes weren't sent.
 */
export async function fetchItemChildNotes(
  plugin: RNPlugin,
  itemKey: string,
  log?: SyncLog
): Promise<ZoteroNote[]> {
  const read = await readList<RawNote>(
    plugin,
    {
      path: `/items/${encodeURIComponent(itemKey)}/children`,
      query: 'itemType=note',
      failed: `Zotero child-note fetch failed for ${itemKey}`,
      section: 'notes',
      toast: false,
    },
    log
  );
  if (read.missing.length) throw new Error(`Zotero didn't give ${read.missing.length} of its notes (${someKeys(read.missing)})`);
  return toNotes(read.entries);
}

/**
 * Replace a child note's body. PATCH, never PUT.
 *
 * TWO DOCUMENTED TRAPS, both of which silently DETACH the note into a top-level item:
 *   1. A PUT that omits `parentItem` converts the child to top-level (Zotero has a test for it).
 *   2. A PATCH carrying a non-empty `collections` array is read as an implicit `parentItem: false`.
 * Sending only `{ note }` avoids both.
 */
export async function pushNoteHtml(
  plugin: RNPlugin,
  noteKey: string,
  noteVersion: number,
  html: string,
  log?: SyncLog
): Promise<number> {
  const { userId, headers } = await readZoteroCreds(plugin, log);
  const url = `${ZOTERO_API_BASE}/users/${encodeURIComponent(userId)}/items/${encodeURIComponent(
    noteKey
  )}`;
  const res = await zoteroFetch(url, {
    method: 'PATCH',
    headers: {
      ...headers,
      'Content-Type': 'application/json',
      'If-Unmodified-Since-Version': String(noteVersion),
    },
    body: JSON.stringify({ note: html }),
  });
  if (res.status === 412) {
    const msg = `Note ${noteKey} changed on Zotero since the last fetch (HTTP 412). Re-fetch before pushing.`;
    log?.log('apply', `ERROR: ${msg}`);
    throw new Error(msg);
  }
  if (res.status === 413) {
    const msg = `Note ${noteKey} is too long for Zotero (HTTP 413; the server caps notes at 500,000 characters).`;
    log?.log('apply', `ERROR: ${msg}`);
    throw new Error(msg);
  }
  if (!res.ok) {
    const msg = `Zotero note write failed for ${noteKey}: HTTP ${res.status} ${res.statusText}.`;
    log?.log('apply', `ERROR: ${msg}`);
    throw new Error(msg);
  }
  const parsed = Number(res.headers.get('Last-Modified-Version'));
  const newVersion = Number.isFinite(parsed) && parsed > 0 ? parsed : noteVersion;
  log?.log('apply', `  updated note ${noteKey} (v${noteVersion}→v${newVersion}), ${html.length} chars.`);
  return newVersion;
}

/**
 * Move ONE item — here, a Remzot-written child note — to Zotero's trash: a PATCH of
 * `{ deleted: 1 }`, recoverable from the trash, never the API's permanent DELETE. Guarded by
 * `If-Unmodified-Since-Version`, so a note changed in Zotero since the fetch is left alone (412).
 * A 404 means it is already gone, which counts as done. Returns the new version.
 */
export async function trashZoteroItem(
  plugin: RNPlugin,
  itemKey: string,
  itemVersion: number,
  log?: SyncLog
): Promise<number> {
  const { userId, headers } = await readZoteroCreds(plugin, log);
  const url = `${ZOTERO_API_BASE}/users/${encodeURIComponent(userId)}/items/${encodeURIComponent(itemKey)}`;
  const res = await zoteroFetch(url, {
    method: 'PATCH',
    headers: {
      ...headers,
      'Content-Type': 'application/json',
      'If-Unmodified-Since-Version': String(itemVersion),
    },
    body: JSON.stringify({ deleted: 1 }),
  });
  if (res.status === 404) {
    log?.log('apply', `  note ${itemKey} is already gone from Zotero — nothing to trash.`);
    return itemVersion;
  }
  if (res.status === 412) {
    const msg = `Note ${itemKey} changed on Zotero since the last fetch (HTTP 412), so it was left alone.`;
    log?.log('apply', `ERROR: ${msg}`);
    throw new Error(msg);
  }
  if (!res.ok) {
    const msg = `Moving note ${itemKey} to the Zotero trash failed: HTTP ${res.status} ${res.statusText}.`;
    log?.log('apply', `ERROR: ${msg}`);
    throw new Error(msg);
  }
  const parsed = Number(res.headers.get('Last-Modified-Version'));
  log?.log('apply', `  moved note ${itemKey} to the Zotero trash.`);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : itemVersion;
}

/** One note to create, as a parent-item key plus its rendered HTML. */
export interface NoteCreateSpec {
  parentItem: string;
  note: string;
}

/** A new text for a note that is there, whose version must still be this one. */
export interface NoteUpdateSpec {
  key: string;
  version: number;
  note: string;
}

/** What became of one note or paper that was written with others, in the order they were given. */
export interface WriteResult {
  ok: boolean;
  key?: string;
  version?: number;
  error?: string;
}

/**
 * Create MANY child notes, batched at Zotero's documented limit of 50 objects per request.
 *
 * This is what keeps a first full-library run sane: one note per item would be ~1,500 sequential
 * POSTs, which is exactly the pattern that gets a client throttled. Batched, it is ~30 requests,
 * each of them flow-controlled by `zoteroFetch`. Results stay index-aligned so the caller can
 * still report per-item success in the UI.
 */
export const createChildNotes = (plugin: RNPlugin, specs: NoteCreateSpec[], log?: SyncLog): Promise<WriteResult[]> =>
  // NO `collections` — child items cannot be in collections, and sending it detaches them.
  writeItems(plugin, specs.map((c) => ({ itemType: 'note', parentItem: c.parentItem, note: c.note, tags: [] })), 'note', 'created', log);

/**
 * Write MANY notes anew, 50 a request as well: one by one, the 650 that got their page's look in December 2026 would have
 * taken eight minutes. An object with a `key` changes only what it names (Zotero's server does the same as for a PATCH;
 * tried live, 2026-12-27): the note keeps its item, its tags and its dates. One that was edited in Zotero since `version`
 * is refused by itself, and the others go through.
 */
export const updateChildNotes = (plugin: RNPlugin, specs: NoteUpdateSpec[], log?: SyncLog): Promise<WriteResult[]> =>
  writeItems(plugin, specs.map(({ key, version, note }) => ({ key, version, note })), 'note', 'updated', log);

/** The tags a paper is to have in Zotero, whose version there must still be this one. */
export interface TagUpdateSpec {
  key: string;
  version: number;
  tags: string[];
}

/**
 * `pushItemTags` for MANY papers, 50 a request like the notes: a tag that gets a new name in RemNote changes hundreds of
 * papers at once. All else about them stays as it is (tried live, 2026-12-28).
 */
export const updateItemTags = (plugin: RNPlugin, specs: TagUpdateSpec[], log?: SyncLog): Promise<WriteResult[]> =>
  writeItems(plugin, specs.map(({ key, version, tags }) => ({ key, version, tags: tags.map((tag) => ({ tag })) })), 'tag', 'updated', log);

/** POST objects to /items, 50 a request, and tell what became of each. `what` names them in the log. */
async function writeItems(
  plugin: RNPlugin,
  objects: Record<string, unknown>[],
  what: 'note' | 'tag',
  done: 'created' | 'updated',
  log?: SyncLog
): Promise<WriteResult[]> {
  const out: WriteResult[] = objects.map(() => ({ ok: false, error: 'not attempted' }));
  if (!objects.length) return out;
  const { userId, headers } = await readZoteroCreds(plugin, log);
  const url = `${ZOTERO_API_BASE}/users/${encodeURIComponent(userId)}/items`;

  for (let start = 0; start < objects.length; start += ZOTERO_WRITE_BATCH) {
    const chunk = objects.slice(start, start + ZOTERO_WRITE_BATCH);
    let res: Response;
    try {
      res = await zoteroFetch(url, {
        method: 'POST',
        headers: {
          ...headers,
          'Content-Type': 'application/json',
          ...(done === 'created' ? { 'Zotero-Write-Token': makeWriteToken() } : {}), // a version guards an update
        },
        body: JSON.stringify(chunk),
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      for (let j = 0; j < chunk.length; j += 1) out[start + j] = { ok: false, error: msg };
      log?.log('apply', `  ${what} batch ${start}-${start + chunk.length - 1} failed: ${msg}`);
      continue;
    }
    if (!res.ok) {
      const why = (await res.text().catch(() => '')).trim().slice(0, 200) || res.statusText;
      const msg = `HTTP ${res.status} ${why}`;
      for (let j = 0; j < chunk.length; j += 1) out[start + j] = { ok: false, error: msg };
      log?.log('apply', `  ${what} batch ${start}-${start + chunk.length - 1} failed: ${msg}`);
      continue;
    }
    let body: {
      successful?: Record<string, { key?: string; version?: number; data?: { key?: string; version?: number } }>;
      unchanged?: Record<string, unknown>;
      failed?: Record<string, { code?: number; message?: string }>;
    };
    try {
      body = (await res.json()) ?? {};
    } catch (err) {
      // Zotero took the batch, but its answer can't be read: it is probably written. The next Get finds it.
      const msg = `Zotero's answer could not be read (${err instanceof Error ? err.message : String(err)}); it may be written all the same`;
      for (let j = 0; j < chunk.length; j += 1) out[start + j] = { ok: false, error: msg };
      log?.log('apply', `  ${what} batch ${start}-${start + chunk.length - 1}: ${msg}.`);
      continue;
    }
    for (let j = 0; j < chunk.length; j += 1) {
      const idx = String(j);
      const good = body.successful?.[idx];
      if (good) {
        out[start + j] = {
          ok: true,
          key: good.data?.key ?? good.key,
          version: good.data?.version ?? good.version,
        };
      } else if (body.unchanged && idx in body.unchanged) {
        out[start + j] = { ok: true };
      } else {
        const f = body.failed?.[idx];
        out[start + j] = {
          ok: false,
          error:
            f?.code === 412
              ? 'Zotero has a newer version of it than the preview saw: it was edited there since, or this Apply has just written it and the answer was lost — run "Get from Zotero" again'
              : f
              ? `${f.code ?? ''} ${f.message ?? ''}`.trim()
              : 'no result returned',
        };
      }
    }
    log?.log(
      'apply',
      `  ${what} batch ${start}-${start + chunk.length - 1}: ${
        chunk.filter((_, j) => out[start + j].ok).length
      }/${chunk.length} ${done}.`
    );
  }
  return out;
}

/**
 * Create a child note on an existing item. POSTs to /items with `parentItem` — the v3 path.
 * (POSTing to /items/<key>/children is the obsolete v1 form and is rejected with 405 in v3.)
 */
export async function createChildNote(
  plugin: RNPlugin,
  parentItemKey: string,
  html: string,
  log?: SyncLog
): Promise<{ key: string; version: number }> {
  const { userId, headers } = await readZoteroCreds(plugin, log);
  const url = `${ZOTERO_API_BASE}/users/${encodeURIComponent(userId)}/items`;
  const res = await zoteroFetch(url, {
    method: 'POST',
    headers: {
      ...headers,
      'Content-Type': 'application/json',
      'Zotero-Write-Token': makeWriteToken(),
    },
    // A child note has NO `collections` property — child items cannot live in collections.
    body: JSON.stringify([{ itemType: 'note', parentItem: parentItemKey, note: html, tags: [] }]),
  });
  if (!res.ok) {
    const msg = `Zotero note create failed for item ${parentItemKey}: HTTP ${res.status} ${res.statusText}.`;
    log?.log('apply', `ERROR: ${msg}`);
    throw new Error(msg);
  }
  const body = (await res.json()) as {
    successful?: Record<string, { key?: string; version?: number; data?: { key?: string; version?: number } }>;
    success?: Record<string, string>;
    failed?: Record<string, { code?: number; message?: string }>;
  };
  const fail = body.failed?.['0'];
  if (fail) {
    const msg = `Zotero rejected the note for ${parentItemKey}: ${fail.code ?? '?'} ${fail.message ?? ''}`.trim();
    log?.log('apply', `ERROR: ${msg}`);
    throw new Error(msg);
  }
  // The docs show both `successful` (full object) and `success` (bare key); prefer the former.
  const ok = body.successful?.['0'];
  const key = ok?.data?.key ?? ok?.key ?? body.success?.['0'];
  const version = ok?.data?.version ?? ok?.version ?? 0;
  if (!key) {
    const msg = `Zotero note create for ${parentItemKey} returned no key.`;
    log?.log('apply', `ERROR: ${msg}`);
    throw new Error(msg);
  }
  log?.log('apply', `  created note ${key} on item ${parentItemKey}, ${html.length} chars.`);
  return { key, version };
}

// ───────────────────────── Add-to-Zotero (Citoid → create items) ─────────────────────────

/** A Zotero-format item-data object (already in Zotero shape — POST-ready after stripping). */
export type CitoidItem = Record<string, unknown> & {
  itemType: string;
  creators?: ZoteroCreator[];
  tags?: { tag: string; type?: number }[];
  collections?: string[];
};

/** Thrown when Citoid can't resolve a DOI (HTTP 404 / empty result). `.notFound` lets callers show
 *  a specific "couldn't find metadata" message instead of a generic error. */
export class CitoidNotFound extends Error {
  notFound = true;
  doi: string;
  constructor(doi: string) {
    super(`Citoid couldn't resolve DOI ${doi}.`);
    this.doi = doi;
  }
}

/**
 * Resolve a DOI to a ready-to-write Zotero item via Wikipedia's Citoid service
 * (`GET …/api/rest_v1/data/citation/zotero/<DOI>`). Returns the FIRST item with the fields that
 * don't belong in a create payload stripped, and without the publisher's keywords: RemNote is the master of
 * the tags, so the next sync would only offer to take them out again. No auth. The DOI is percent-encoded (raw "/" 404s
 * here, unlike the Zotero/citation-graph path APIs). Throws `CitoidNotFound` on 404 / empty.
 */
export async function fetchCitoidItem(doi: string, log?: SyncLog): Promise<CitoidItem> {
  const clean = normalizeDoi(doi);
  if (!clean) throw new CitoidNotFound(doi || '(empty)');
  const url = `https://en.wikipedia.org/api/rest_v1/data/citation/zotero/${encodeURIComponent(clean)}`;
  log?.log('apply', `Citoid: GET ${url}`);
  const res = await fetchWithin(CITOID_LIMIT_MS, 'Citoid', url, { headers: { Accept: 'application/json; charset=utf-8' } });
  if (res.status === 404) {
    log?.log('apply', `Citoid 404 for ${clean}.`);
    throw new CitoidNotFound(clean);
  }
  if (!res.ok) throw new Error(`Citoid request failed for ${clean}: HTTP ${res.status} ${res.statusText}.`);
  const arr = (await res.json()) as CitoidItem[];
  if (!Array.isArray(arr) || arr.length === 0) throw new CitoidNotFound(clean);

  const item: CitoidItem = { ...arr[0] };
  // Strip fields that mustn't be in a create payload (Citoid emits a placeholder key + version 0;
  // accessDate/libraryCatalog/relations are server-managed). Keep ISSN/volume/issue/date/etc.
  for (const f of ['key', 'version', 'dateAdded', 'dateModified', 'accessDate', 'libraryCatalog', 'relations']) {
    delete (item as Record<string, unknown>)[f];
  }
  (item as Record<string, unknown>).DOI = clean; // normalize to the bare DOI
  item.tags = [];
  return item;
}

/** Result of creating one Zotero item (index-aligned with the input array). */
export interface ZoteroCreateResult {
  ok: boolean;
  key?: string;
  version?: number;
  error?: string;
}

/**
 * Create Zotero items: `POST /users/{id}/items` with a JSON array (max 50) and a fresh
 * `Zotero-Write-Token` (random; reusing one → 412). Returns one result per input index, mapping the
 * API's `successful`/`failed` maps (keyed by array index) back to positions. Requires write scope.
 */
export async function createZoteroItems(
  plugin: RNPlugin,
  datas: CitoidItem[],
  log?: SyncLog
): Promise<ZoteroCreateResult[]> {
  if (datas.length === 0) return [];
  if (datas.length > 50) throw new Error('createZoteroItems: max 50 items per request.');
  const { userId, headers } = await readZoteroCreds(plugin, log);
  const url = `${ZOTERO_API_BASE}/users/${encodeURIComponent(userId)}/items`;
  const writeToken = makeWriteToken();
  const res = await zoteroFetch(url, {
    method: 'POST',
    headers: { ...headers, 'Content-Type': 'application/json', 'Zotero-Write-Token': writeToken },
    body: JSON.stringify(datas),
  });
  if (res.status === 412) throw new Error('Zotero create failed: HTTP 412 (write token / version conflict).');
  if (!res.ok) throw new Error(`Zotero create failed: HTTP ${res.status} ${res.statusText}.`);
  const body = (await res.json()) as {
    successful?: Record<string, { key: string; version: number }>;
    failed?: Record<string, { key?: string; code: number; message: string }>;
  };
  const out: ZoteroCreateResult[] = datas.map(() => ({ ok: false, error: 'no response entry' }));
  for (const [idx, obj] of Object.entries(body.successful ?? {})) {
    out[Number(idx)] = { ok: true, key: obj.key, version: obj.version };
  }
  for (const [idx, f] of Object.entries(body.failed ?? {})) {
    out[Number(idx)] = { ok: false, error: `HTTP ${f.code}: ${f.message}` };
  }
  log?.log(
    'apply',
    `Zotero create: ${Object.keys(body.successful ?? {}).length} ok, ${Object.keys(body.failed ?? {}).length} failed.`
  );
  return out;
}

// Short words every title has; they narrow a quick search by nothing.
const TITLE_STOPWORDS = new Set(['with', 'from', 'that', 'this', 'their', 'into', 'than', 'they', 'were', 'have', 'which', 'when', 'over', 'under']);

/**
 * Distinctive title words for a Zotero quick search: letters only, four or more long, stopwords left
 * out. Zotero ANDs the words in any order (verified 2026-11-05), and LaTeX, formulas ("ZnSnN2",
 * "$p$-type") and punctuation are written differently in Crossref and in Zotero, so only plain words
 * are used. A title without a word that long ("The ABC of DFT") is searched by the words it has.
 */
export function titleSearchWords(title: string, max = 6): string {
  const words = title.normalize('NFC').match(/\p{L}{2,}/gu) ?? [];
  const long = words.filter((w) => w.length >= 4 && !TITLE_STOPWORDS.has(w.toLowerCase()));
  return (long.length ? long : words).slice(0, max).join(' ');
}

/** A quick search is read up to this many hits; more than that means its words are too common to find a paper by. */
const SEARCH_HITS_MAX = 500;
/** With more papers in Zotero than this without a page, an Add doesn't look at each of them (six requests). */
const WITHOUT_PAGE_MAX = 300;

/** What else to look for a paper by, besides its title and its DOI. */
interface AlsoLookBy {
  /** The first author's last name and the year: "Perdew 1996". */
  authorYear?: string;
  /** Items to look at whatever their title: the pages whose DOI RemNote didn't give (R-069). */
  keys?: string[];
  /** Whether a Zotero key has a page. Zotero's papers that have none are then looked at too, whatever their title. */
  hasPage?: (key: string) => boolean;
}

/**
 * Authoritative "is this DOI already in my Zotero library?" check, confirmed by an exact normalized
 * DOI match (`itemDoi`; trashed items ignored). Used to avoid creating a DUPLICATE Zotero item when adding a
 * paper: the RemNote-side gates only see the docs Zotero/Items has.
 *
 * Zotero's quick search never looks in the DOI field — not even with qmode=everything, which adds
 * only attachments' full text (verified 2026-11-05: an item's exact DOI found nothing). So it goes two ways:
 *  - by words: the title's (six, then three), author and year, and the DOI for items whose PDF's indexed text
 *    carries it. All of a search's hits are looked at, not only the first page (review F19);
 *  - by key: `keys`, and with `hasPage` every paper of the library that has no page yet. Those with a page are
 *    known by the page's DOI, so together that is the whole library, however a title is written.
 *
 * Null means Zotero answered and has no such item. THROWS when a request failed and the others didn't find
 * it: the paper may be there all the same (until 2026-12-23 that counted as "not in Zotero").
 */
export async function findZoteroItemByDoi(
  plugin: RNPlugin,
  doi: string,
  log?: SyncLog,
  title?: string,
  also: AlsoLookBy = {}
): Promise<ZoteroItem | null> {
  const clean = normalizeDoi(doi);
  if (!clean) return null;
  const { userId, headers } = await readZoteroCreds(plugin, log);
  const base = `${ZOTERO_API_BASE}/users/${encodeURIComponent(userId)}/items`;
  const isIt = (it: ZoteroItem) => !it.data?.deleted && normalizeDoi(itemDoi(it.data)) === clean;
  let failure = '';
  const ask = async <B>(query: string): Promise<B | undefined> => {
    try {
      const res = await zoteroFetch(`${base}${query}`, { headers });
      if (res.ok) return (await res.json()) as B;
      failure = `Zotero answered HTTP ${res.status}`;
    } catch (err) {
      failure = `Zotero didn't answer: ${err instanceof Error ? err.message : String(err)}`;
    }
    return undefined;
  };

  const byWords = async (): Promise<ZoteroItem | undefined> => {
    const words = [titleSearchWords(title ?? '', 6), titleSearchWords(title ?? '', 3), also.authorYear ?? ''];
    const searches = [...new Set(words)].filter(Boolean).map((w) => `q=${encodeURIComponent(w)}`);
    for (const search of [...searches, `q=${encodeURIComponent(clean)}&qmode=everything`]) {
      for (let start = 0; start < SEARCH_HITS_MAX; start += PAGE_LIMIT) {
        const hits = await ask<ZoteroItem[]>(`?${search}&limit=${PAGE_LIMIT}&start=${start}`);
        const found = hits?.find(isIt);
        if (found) return found;
        if (!hits || hits.length < PAGE_LIMIT) break;
      }
    }
    return undefined;
  };
  const byKeys = async (): Promise<ZoteroItem | undefined> => {
    const keys = new Set((also.keys ?? []).filter(Boolean));
    if (also.hasPage) {
      const all = Object.keys((await ask<Record<string, number>>('/top?format=versions')) ?? {});
      const without = all.filter((key) => !also.hasPage?.(key));
      if (without.length <= WITHOUT_PAGE_MAX) without.forEach((key) => keys.add(key));
      else log?.log('apply', `${without.length} Zotero papers have no page yet: looked for by title and author only.`);
    }
    for (let i = 0; i < keys.size; i += KEYS_PER_REQUEST) {
      const some = [...keys].slice(i, i + KEYS_PER_REQUEST).join(',');
      const found = (await ask<ZoteroItem[]>(`?itemKey=${some}&limit=${KEYS_PER_REQUEST}`))?.find(isIt);
      if (found) return found;
    }
    return undefined;
  };
  const [named, listed] = await Promise.all([byWords(), byKeys()]);
  const found = named ?? listed;
  if (found) return found;
  if (!failure) return null;
  log?.log('apply', `Looking for DOI ${clean} in Zotero failed: ${failure}.`);
  throw new Error(failure);
}

/** A 32-char alphanumeric write token (random, never reused — reuse within 12h → 412). */
function makeWriteToken(): string {
  const uuid =
    typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
      ? crypto.randomUUID()
      : `${Date.now()}-${Math.random()}-${Math.random()}`;
  return uuid.replace(/[^a-z0-9]/gi, '').slice(0, 32);
}

/**
 * Set a Zotero item's collections (replace-exactly with the given keys). PATCH with the item's
 * known `version` in `If-Unmodified-Since-Version` (412 if it changed server-side). Used to file an
 * already-existing item into a picked collection. Returns the item's new version.
 */
export async function pushItemCollections(
  plugin: RNPlugin,
  itemKey: string,
  itemVersion: number,
  collections: string[],
  log?: SyncLog
): Promise<number> {
  const { userId, headers } = await readZoteroCreds(plugin, log);
  const url = `${ZOTERO_API_BASE}/users/${encodeURIComponent(userId)}/items/${encodeURIComponent(itemKey)}`;
  const res = await zoteroFetch(url, {
    method: 'PATCH',
    headers: { ...headers, 'Content-Type': 'application/json', 'If-Unmodified-Since-Version': String(itemVersion) },
    body: JSON.stringify({ collections }),
  });
  if (res.status === 412) throw new Error(`Item ${itemKey} changed on Zotero since the last fetch (HTTP 412).`);
  if (!res.ok) throw new Error(`Zotero collection write failed for ${itemKey}: HTTP ${res.status} ${res.statusText}.`);
  const parsed = Number(res.headers.get('Last-Modified-Version'));
  const newVersion = Number.isFinite(parsed) && parsed > 0 ? parsed : itemVersion;
  log?.log('apply', `  filed item ${itemKey} into ${collections.length} collection(s) (v${itemVersion}→v${newVersion}).`);
  return newVersion;
}

/** Context passed to the pure metadata extractor (keeps it free of async/plugin calls). */
export interface MetaContext {
  /** itemType → human label. */
  typeLabel: (itemType: string) => string;
  /** The keys of the collections that are in Zotero's trash, or in one that is. */
  trashed?: ReadonlySet<string>;
}

/** The collections a paper is in, but for those in Zotero's trash. */
export const collectionsOf = (item: Pick<ZoteroItem, 'data'>, ctx: Pick<MetaContext, 'trashed'>): string[] =>
  (item.data?.collections ?? []).filter((key) => !ctx.trashed?.has(key));

/** One creator, reduced to the display name + role ('' for plain authors). */
export interface NormalizedAuthor {
  name: string;
  role: string;
}

/** An item's Zotero metadata, normalized — the single source of truth for create AND diff. */
export interface NormalizedMeta {
  title: string;
  typeLabel: string;
  authors: NormalizedAuthor[];
  publication: string;
  link: string;
  /** Bare DOI (e.g. `10.1088/1361-6641/ae6942`), '' if none. */
  doi: string;
  /** Date parts: [year] | [year, month] | [year, month, day], from Zotero's normalized
   *  `meta.parsedDate` (ISO, zero-padded). Rendered as the nested Zotero/Dates Published path. [] if none. */
  dateParts: string[];
  /** When the item was added to Zotero (UTC), '' if unknown. Its `dayParts` are the Zotero/Dates Added path. */
  dateAdded: string;
  collectionKeys: string[];
  /** Zotero abstractNote, '' if none. Written to the doc BODY once on create/adopt (not a slot). */
  abstract: string;
}

/** Extract a 4-digit year from Zotero's parsedDate (ISO-ish), '' if none. */
function parseYear(parsedDate?: string): string {
  const m = parsedDate?.match(/\d{4}/);
  return m ? m[0] : '';
}

/**
 * Split a date into reference-path parts: [year] | [year, month] | [year, month, day].
 *
 * Reads Zotero's `meta.parsedDate` — its OWN normalized parse of the freeform `data.date`, which is
 * ALWAYS ISO ("YYYY" / "YYYY-MM" / "YYYY-MM-DD", zero-padded, truncated — never "00" placeholders)
 * no matter how the user typed it ("2016/5/30"→"2016-05-30", "03-04-2012"→"2012-03-04", "2007/12"→
 * "2007-12", "Spring 2013"→"2013", "Thu, 10 Oct 2019…"→"2019-10-10"; verified live against the API).
 * So we never re-parse the messy raw string ourselves. When parsedDate is null (genuinely
 * unparseable, e.g. "n.d." / "2021b"), fall back to a bare 4-digit year salvaged from the raw `date`.
 * No usable date → [].
 */
export function parseDateParts(parsedDate?: string, rawDate?: string): string[] {
  const iso = (parsedDate ?? '').trim().match(/^(\d{4})(?:-(\d{2}))?(?:-(\d{2}))?/);
  if (iso) {
    const parts = [iso[1]];
    if (iso[2] && iso[2] !== '00') {
      parts.push(iso[2]);
      if (iso[3] && iso[3] !== '00') parts.push(iso[3]);
    }
    return parts;
  }
  const y = (rawDate ?? '').match(/\d{4}/);
  return y ? [y[0]] : [];
}

/** The day of a timestamp on this device's clock, as the Zotero app shows it: [year, month, day]; [] for none. */
export function dayParts(timestamp: string): string[] {
  const t = new Date(timestamp);
  if (Number.isNaN(t.getTime())) return [];
  return [t.getFullYear(), t.getMonth() + 1, t.getDate()].map((n) => String(n).padStart(2, '0'));
}

/**
 * Whether `day` ("2024-05-03") is the timestamp's day SOMEWHERE on Earth (UTC−12 to UTC+14, at most three
 * days). A Date Added written in one time zone stays right in the next, instead of the whole library being
 * offered for a rewrite when the user travels; a date that really changed (Zotero gives merged duplicates the
 * earliest one) does not pass.
 */
export function isDayOf(day: string, timestamp: string): boolean {
  const t = Date.parse(timestamp);
  return !Number.isNaN(t) && [-12, 0, 14].some((h) => new Date(t + h * 3_600_000).toISOString().slice(0, 10) === day);
}

/**
 * "Publication" for ANY item type: prefer the most specific container title, fall back to publisher.
 * journalArticle keeps publicationTitle and book keeps publisher (no earlier field matches), while
 * bookSection→bookTitle, conferencePaper→proceedingsTitle/conferenceName, thesis→university,
 * report→institution, preprint→repository, webpage→websiteTitle, etc. now resolve instead of blank.
 */
function containerTitle(data: ZoteroItem['data']): string {
  const candidates = [
    data.publicationTitle,
    data.bookTitle,
    data.proceedingsTitle,
    data.conferenceName,
    data.university,
    data.institution,
    data.repository,
    data.websiteTitle,
    data.blogTitle,
    data.encyclopediaTitle,
    data.dictionaryTitle,
    data.publisher,
  ];
  for (const c of candidates) {
    const v = (c ?? '').trim();
    if (v) return v;
  }
  return '';
}

/**
 * Many item types (book/report/thesis/dataset/preprint) store their DOI in the free-text `extra`
 * field as a `DOI: 10.x/…` line rather than in `data.DOI`. Pull it out so those items still get a
 * clickable DOI + the citations/related/scite pipeline.
 */
function parseDoiFromExtra(extra?: string): string {
  if (!extra) return '';
  const m = extra.match(/^\s*DOI:\s*(\S+)/im);
  return m ? bareDoi(m[1].replace(/[.,;]+$/, '')) : '';
}

/**
 * An item's DOI, '' if none: its DOI field, whose value some write as an address ("https://doi.org/10.…"), or, only
 * when that is empty, the "DOI:" line in Extra. One rule everywhere, so that a paper whose Extra names ANOTHER
 * paper's DOI is never taken for that one (review F21).
 */
export const itemDoi = (data?: { DOI?: string; extra?: string }): string => bareDoi(data?.DOI) || parseDoiFromExtra(data?.extra);

/** Pure: map a Zotero item to its normalized metadata. No awaits, no plugin access. */
export function extractMetadata(item: ZoteroItem, ctx: MetaContext): NormalizedMeta {
  const data = item.data ?? ({} as ZoteroItem['data']);
  const authors: NormalizedAuthor[] = (data.creators ?? [])
    .map((c): NormalizedAuthor => {
      const role = c.creatorType === 'author' ? '' : c.creatorType ?? '';
      if (c.name) return { name: c.name.trim(), role };
      const last = (c.lastName ?? '').trim();
      const first = (c.firstName ?? '').trim();
      return { name: last && first ? `${last}, ${first}` : last || first, role };
    })
    .filter((a) => a.name.length > 0);
  const doi = itemDoi(data);
  const url = data.url?.trim() ?? '';
  // Leave Link(s) EMPTY when the URL is just the DOI's own doi.org link. Two reasons, both about
  // the DOI slot: (1) it already renders that exact clickable link, so a Link(s) duplicate is
  // redundant; (2) RemNote de-dupes link rems BY URL, so the Link(s) and DOI slots would share ONE
  // rem whose display text the DOI feature overrides to the BARE DOI — then the link diff compares
  // that bare-DOI text against the full doi.org URL and mismatches FOREVER (a phantom "link"
  // update). (Extends the 2026-06-12 "no doi.org fallback" fix — which only covered items with NO
  // URL — to items whose actual Zotero URL IS the doi.org link.)
  const urlIsDoiLink = !!doi && bareDoi(url) !== url && normalizeDoi(url) === normalizeDoi(doi);
  return {
    title: (data.title ?? '').trim(),
    typeLabel: ctx.typeLabel(data.itemType),
    authors,
    publication: containerTitle(data),
    link: urlIsDoiLink ? '' : url,
    doi,
    dateParts: parseDateParts(item.meta?.parsedDate, data.date),
    dateAdded: (data.dateAdded ?? '').trim(),
    collectionKeys: collectionsOf(item, ctx),
    abstract: (data.abstractNote ?? '').trim(),
  };
}
