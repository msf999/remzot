/** Shared identifiers used across registration and runtime so they never drift. */

/** Plugin setting ids. */
export const SETTINGS = {
  userId: 'zotero-user-id',
  apiKey: 'zotero-api-key',
  /** Optional username SLUG (zotero.org/<username>) — numeric-id item URLs 404 on zotero.org. */
  username: 'zotero-username',
  /** When ON, every item the plugin CREATES (global sync, on-page Add, Convert Inline Citations) or
   *  ADOPTS (a doc named by its citekey) is also made an Incremental Everything "incremental rem"
   *  (`makeIncremental` in sync.ts). Skipped when IE isn't running. */
  initIncremental: 'init-incremental-on-create',
  /** Optional OpenAlex API key (R-050, 2026-11-25): sent with every OpenAlex request. Without one,
   *  OpenAlex gives everyone on the same IP address one shared free daily budget. */
  openAlexKey: 'openalex-api-key',
} as const;

/**
 * Incremental Everything (IE) integration. IE marks a rem "incremental" by adding its `incremental`
 * powerup and writing its slots; the SDK has NO cross-plugin command/messaging API, but powerup codes
 * are GLOBAL, so we replicate IE's tagging directly (see `makeIncremental` in sync.ts). These codes
 * mirror IE's `src/lib/consts.ts` (mo's fork: incremental-everything-mo) — keep in sync if a future IE
 * version renames them.
 */
export const IE = {
  powerup: 'incremental',
  prioritySlot: 'priority',
  nextRepDateSlot: 'nextRepDate',
  repHistSlot: 'repHist',
  originalIncDateSlot: 'originalIncDate',
  /** "First Added" and "Rotation": registered ONLY by mo's fork (incremental-everything-mo), not by the
   *  original IE, so `makeIncremental` writes them only when the running IE registers them. The fork's
   *  own enrolment writes First Added = today and Rotation = the closest incremental ancestor's, else
   *  "Default" (its `initIncrementalRem` / `getInitialRotation`, read 2026-11-29). */
  firstAddedSlot: 'firstAdded',
  rotationSlot: 'rotation',
  defaultRotation: 'Default',
  /** IE's powerup on a rem the user DISMISSED from the queue — never re-enroll one of those. */
  dismissedPowerup: 'dismissed',
  /** Default priority IE assigns (0–100; we can't read IE's own `default-priority` setting). */
  defaultPriority: 10,
} as const;

/** Powerup that marks a Rem as imported from Zotero and stores its key. */
export const ZOTERO_ITEM_POWERUP = 'zotero-item';

/** Property (slot) codes on the Zotero Item powerup. */
export const SLOTS = {
  // User-facing metadata (registered first, in display order).
  title: 'title',
  type: 'type',
  authors: 'authors',
  publication: 'publication',
  link: 'link',
  doi: 'doi',
  /**
   * The item's DATE of publication. Slot code stays `year` (reused for continuity with already-synced docs),
   * but it now holds the date as a nested reference PATH Year-Month-Day under Zotero/Dates Published (e.g.
   * ‹2026›-‹07›-‹01›), like Collections render their ancestry path. Display name is "Date".
   */
  year: 'year',
  /** The day the item was added to Zotero: a path like Date's, under Zotero/Dates Added (R-071). */
  dateAdded: 'dateAdded',
  tags: 'tags',
  collections: 'collections',
  status: 'status',
  rating: 'rating',
  // Hidden identity slots (registered last).
  key: 'key',
  version: 'version',
  /**
   * Epoch-ms of the last per-item Sync (the on-page menu's Sync button), stored per-doc so there's
   * no central map to bloat/garbage-collect. Powers the menu's "Sync · <date>" label. NOT a
   * Zotero-derived field — never diffed, never in UPDATABLE_FIELDS.
   */
  lastSyncedAt: 'lastSyncedAt',
} as const;

/** Default Status value stamped on newly-created items (a reference into Zotero/Statuses). */
export const DEFAULT_STATUS = 'In Progress';

/**
 * The fields update detection may write. The Zotero-derived ones are compared and overwritten;
 * Tags and Rating are never touched. `name` is special: it's the document's TITLE (reconciled to the
 * Zotero citekey/displayName), not a powerup slot — it's written via `rem.setText`, not
 * `writeItemSlots`. `status` is special too: it is only ever FILLED with DEFAULT_STATUS when it is
 * empty, never compared or overwritten — a Status the user set is theirs (R-006). All others are slots.
 */
export const UPDATABLE_FIELDS = [
  'name',
  'title',
  'type',
  'authors',
  'publication',
  'link',
  'doi',
  'year',
  'dateAdded',
  'collections',
  'status',
] as const;
export type UpdatableField = (typeof UPDATABLE_FIELDS)[number];

/** A field as the preview and the toasts call it: its property's name where the code says something else. */
export const fieldLabel = (field: UpdatableField): string =>
  field === 'year' ? 'date' : field === 'dateAdded' ? 'date added' : field;

/**
 * Document hierarchy under the `Zotero` root. `items` holds the synced item docs; the rest are
 * lookup documents whose entries are plain rems that metadata properties reference (and dedup).
 */
export const HIERARCHY = {
  root: 'Zotero',
  items: 'Items',
  types: 'Types',
  authors: 'Authors',
  publications: 'Publications',
  dates: 'Dates Published',
  datesAdded: 'Dates Added',
  collections: 'Collections',
  statuses: 'Statuses',
} as const;

/** What a lookup document was called before: used under that name until a sync renames it (R-071). */
export const OLD_DOC_NAMES: Readonly<Record<string, string | undefined>> = { [HIERARCHY.dates]: 'Dates' };

/** Synced-storage keys for cross-device plugin state. */
export const STORAGE = {
  /** Epoch-ms timestamp of the last successful Apply (gates local-edit → Zotero push). */
  lastSync: 'lastSyncAt',
  /**
   * `{ [remId]: epoch-ms }` — papers whose tag push was held back, or not sent at Apply, with the baseline
   * they were judged against. An Apply moves `lastSync`; these keep their older baseline, so an edit that
   * couldn't be pushed is still seen next run (R-065 review, 2026-12-05). Rewritten at the end of each Apply.
   */
  pushRecheck: 'pushRecheck',
  /**
   * `{ from, to, own }` — when the last sync began to read the pages, and its `lastSync`. An edit of Status, Rating or
   * Tags made in between came too late for it, and is the next one's (FX-04). `own`: `{ [remId]: epoch-ms }`, the pages
   * of which that sync wrote such a row itself, with its end; their rows count from then on. Versions before 0.7.1 don't
   * know this value.
   */
  lastRead: 'lastRead',
  /** The Zotero User ID of the library the pages here belong to: noted by an Apply (review F3, FX-10). */
  library: 'libraryUserId',
  /** The OpenAlex work id of each DOI in the library (semantic.ts `fetchLibraryWids`) — on this device only. */
  openAlexIds: 'openAlexIds',
} as const;

/** Session-storage keys (per-client, ephemeral). */
export const SESSION = {
  /**
   * Bumped by index.tsx on every AppEvents.URLChange. Widgets read it at the top of their
   * tracker so the (reactive) session read re-runs the tracker on navigation — RemNote reuses
   * widget iframes across in-app navigation and getWidgetContext alone is not reactive.
   * (Pattern from Incremental Everything's inc_rem_counter / currentDocumentIdKey.)
   */
  navTick: 'remzot-nav-tick',
  /**
   * Papers that "Remzot: Convert Inline Citations" just added to Zotero/Items, as
   * `{ doi, remId, name }[]`, set when a conversion finishes. The on-page menu (another iframe, with
   * its own caches) watches it and turns those rows "✓ In library" without a reload.
   */
  addedPapers: 'remzot-added-papers',
  /**
   * The rem the caret was last in, and the last block selection of rems, each `{ ..., at }` (epoch
   * ms), recorded by index.tsx on every AppEvents.EditorSelectionChanged. A command run from the
   * Omnibar finds focus and selection already wiped (Rem2Tex measured it, 2026-10-12), so Convert
   * Inline Citations falls back to these. Same remedy as Rem2Tex and Incremental Everything.
   */
  lastFocus: 'remzot-last-focus',
  lastSelection: 'remzot-last-selection',
  /**
   * The on-page menu writes what it shows on each page under `menuStatePrefix + <docId>` (a
   * `MenuState`, lib/citeDebug.ts), for "Remzot: Debug Citations Bar" — another iframe — to read.
   */
  menuStatePrefix: 'remzot-menu-state:',
  /**
   * The debug popup's Refresh: `{ docId, at }`. The menu showing that page reads it again, drops its
   * cached citation lists and asks the sources again.
   */
  citeRefresh: 'remzot-cite-refresh',
  /** `lockPrefix + <what>`: a pane is adding that paper, or syncing that page (lib/lock.ts). */
  lockPrefix: 'remzot-lock:',
} as const;

/** Widget file name (matches src/widgets/zotero_sync.tsx). */
export const SYNC_WIDGET = 'zotero_sync';

/** Widget file name (matches src/widgets/item_menu.tsx) — the on-page menu on item docs. */
export const ITEM_MENU_WIDGET = 'item_menu';

/** This plugin's id — must equal `id` in public/manifest.json (lib/menuOrder.ts finds the menu by it). */
export const REMZOT_PLUGIN_ID = 'remzot';

/** Widget file name (matches src/widgets/convert_citations.tsx) — the Convert Inline Citations popup. */
export const CONVERT_WIDGET = 'convert_citations';

/** Widget file name (matches src/widgets/cite_debug.tsx) — the "Debug Citations Bar" popup. */
export const CITE_DEBUG_WIDGET = 'cite_debug';
