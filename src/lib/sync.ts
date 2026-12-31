/** Diff + write logic: mirror the Zotero library into Remnote under `Zotero / Items`. */
import type { PluginRem, RNPlugin, RichTextInterface } from '@remnote/plugin-sdk';
import {
  DEFAULT_STATUS,
  fieldLabel,
  HIERARCHY,
  IE,
  OLD_DOC_NAMES,
  SETTINGS,
  SLOTS,
  STORAGE,
  UPDATABLE_FIELDS,
  type UpdatableField,
  ZOTERO_ITEM_POWERUP,
} from './consts';
import {
  collectionsOf,
  createChildNote,
  createChildNotes,
  createZoteroItems,
  dayParts,
  displayName,
  extractMetadata,
  fetchCitoidItem,
  fetchCollections,
  fetchAllNotes,
  fetchItemByKey,
  fetchItemChildNotes,
  fetchItemTypeLabels,
  findZoteroItemByDoi,
  isDayOf,
  itemDoi,
  mayReadNotes,
  type CitoidItem,
  type MetaContext,
  type NormalizedMeta,
  parseDateParts,
  pushItemCollections,
  pushItemTags,
  pushNoteHtml,
  readZoteroCreds,
  topItemKeys,
  trashZoteroItem,
  updateChildNotes,
  updateItemTags,
  type WriteResult,
  ZOTERO_WRITE_BATCH,
  zoteroThrottleReport,
  type ZoteroNote,
  type ZoteroCollection,
  type ZoteroItem,
} from './zoteroApi';
import {
  type AliasResolver,
  aMomentLater,
  asKept,
  asRead,
  askSearchPortal,
  type BuiltNote,
  buildNote,
  collectBody,
  deletedRefText,
  hashNoteSource,
  isBlankLine,
  isWebAddress,
  noteLines,
  PRIVATE,
  PRIVATE_POWERUP,
  isPortal,
  isPropertyRem,
  isSearchPortal,
  type NoteLine,
  type NoteMark,
  type NoteSource,
  remnoteDeepLink,
  hashedText,
  readAlias,
  readNoteMark,
  readRichText,
  safeRichTextToString,
  sameLook,
  saysSomething,
  type TextRead,
  wholeRichText,
} from './notes';
import type { SyncLog } from './log';
import { onlyOnce } from './lock';
import {
  byAge,
  doiUrl,
  findItemsDocs,
  findRoot,
  namedOnly,
  normalizeDoi,
  noteAdded,
  pagesBeside,
  pagesDeeper,
  papersPages,
  readLibrary,
  textOf,
  unlistedPages,
  type Library,
} from './library';

/** RemNote's Link powerup (`BuiltInPowerupCodes.Link`): an inline web link names a rem carrying it, with the address in its URL slot. */
const LINK_POWERUP = 'b';
/** Its File powerup (`BuiltInPowerupCodes.UploadedFile`): what `createLinkRem` makes of an address ending in .pdf. */
const FILE_POWERUP = 'f';

/** Cap on how many individual rows each per-item enumeration writes to the log. */
const LOG_LIST_CAP = 200;

/** Cap on how many to-delete children get the (more expensive) per-rem diagnostic line. */
const DELETE_DIAG_CAP = 50;

/** How often, and how long apart, a preview of a library synced before asks for its Items: RemNote's first seconds. */
const ITEMS_TRIES = 10;
const ITEMS_WAIT_MS = 500;

/**
 * Deletions guard: when at least this many pages have a key, and this share of the keys isn't in Zotero, the
 * library was changed or the list is wrong, rather than the papers deleted.
 */
const MASS_MISSING_MIN = 20;
const MASS_MISSING_SHARE = 0.5;

/**
 * The fields every preview compares, also when the paper's version is the one Remzot stored. Any other change that
 * isn't written keeps the version at 0, so that the next preview compares the paper again (review F17).
 */
const ALWAYS_COMPARED: ReadonlySet<UpdatableField> = new Set<UpdatableField>(['name', 'year', 'dateAdded', 'collections', 'status']);

/**
 * Notes guard (R-034). RemNote intermittently answers NOTHING when a linked rem is looked up by id
 * (2026-11-05: ~700 notes looked changed in two previews, 37 in the run between). A run that holds
 * back at least NOTES_HELD_SUSPECT notes, for as many different rems (one that is gone for good may be behind
 * them all: FX-02), or would rewrite at least MASS_NOTE_REWRITE_MIN existing Zotero notes AND
 * MASS_NOTE_REWRITE_SHARE of them, is flagged so the popup leaves its note pushes unticked.
 */
const NOTES_HELD_SUSPECT = 20;
const MASS_NOTE_REWRITE_MIN = 50;
const MASS_NOTE_REWRITE_SHARE = 0.2;
/** Cap on individually-logged held-back notes (a bad run holds back hundreds). */
const HELD_LOG_CAP = 20;
/**
 * A run in which this many papers' Status, Rating and Tags didn't come back (a failed read, or RemNote's two
 * reads disagreeing) leaves its tag pushes unticked: RemNote looks unreliable, as with the notes (R-034).
 * Papers held back for a property with two rows, or a reference that can't be read, don't count — they are
 * held every run until fixed.
 */
const TAG_READS_SUSPECT = 20;
/**
 * A run in which this many papers would lose tags in Zotero and get none from RemNote starts with every push that takes a tag
 * away unticked: RemNote may not have loaded their Tags. (A tag with a new name, or another Status, brings one as well.)
 */
const MASS_TAG_LOSS_MIN = 50;
const SMALL_TAG_LOSS_MIN = 5;
/** Why notes aren't sent with a key that may not see them (`mayReadNotes`). */
const NOTES_BARRED =
  'the Zotero key in the settings may not see notes, so each sync would add another copy. Tick "Allow notes access" for that key at zotero.org/settings/keys';
/** Why new notes start unticked when Zotero doesn't answer that question, and its list has none (JX-10). */
const NOTES_UNSURE = "Zotero gave no notes at all, and didn't say whether the key in the settings may see them";
/** For how long a Status or tag that RemNote refused to give isn't asked for again: hundreds of papers can share it. */
const REFUSED_MS = 10_000;

const errMsg = (err: unknown): string => (err instanceof Error ? err.message : String(err));

/** A Zotero item that will be created as a Remnote document. */
export interface CreateEntry {
  /** Stable id for UI selection/progress (e.g. `c:<zoteroKey>`). */
  id: string;
  key: string;
  name: string;
  item: ZoteroItem;
  /** Sorted full collection paths this item is in (for grouping in the preview); [] if none. */
  collections: string[];
}

/**
 * A node in a collection-grouping tree (mirrors Zotero's collection nesting). Generic over the
 * entry type so both the create and update previews can be grouped the same way.
 */
export interface EntryGroup<T> {
  /** Collection key, or 'none' for the catch-all. */
  key: string;
  /** Collection name, or '(No collection)'. */
  name: string;
  /** Entries whose primary collection is this node (not those in its subcollections). */
  items: T[];
  /** Nested subcollection groups. */
  children: EntryGroup<T>[];
}
export type CreateGroup = EntryGroup<CreateEntry>;
export type UpdateGroup = EntryGroup<UpdateEntry>;

/** Why an existing document is being removed. */
export type DeleteReason = 'no-key' | 'missing-from-zotero' | 'duplicate-key';

/** An existing document under `Zotero / Items` that will be deleted. */
export interface DeleteEntry {
  /** Stable id for UI selection/progress (e.g. `d:<remId>`). */
  id: string;
  name: string;
  /** Its name as the Log has it: a page of the user's own can be private (JX-12). */
  inLog?: string;
  reason: DeleteReason;
  rem: PluginRem;
  /** The Zotero key it had at the preview ('' for none), and what it held (`contentMark`): Apply deletes that page, or none. */
  key: string;
  mark: string;
  /** For a duplicate: the page that is kept. */
  keptId?: string;
  /** Why its row starts unticked, in words: something outside the page links to it, or RemNote couldn't say (R-074). */
  linked?: string;
  /** How many bullets of the user's are on it (`ownBullets`). They go with it, so its row says so (review S-06) and starts unticked (mo, 2026-12-30). */
  holds?: number;
  /** It has a text on its own back, as a card has that was typed straight into Items (JX-02). */
  back?: boolean;
  /** It is no page: what the user put into Items instead, in words. */
  loose?: 'a bullet' | 'a portal';
  /** How many bullets RemNote names on it, but doesn't give (JX-06). */
  lost?: number;
  /** A page without a Zotero key that is named by the citation key of a paper which has a page already (review G-05). */
  twin?: boolean;
}

/** Whether something of the user's would go with a page, or may: then its row starts unticked (mo, 2026-12-30). */
export const holdsOwn = (e: DeleteEntry): boolean => !!(e.holds || e.back || e.loose || e.lost);

/** An existing Remnote document that already matches a live Zotero item (no action needed). */
export interface KeptEntry {
  /** Stable id (e.g. `k:<remId>`). */
  id: string;
  key: string;
  name: string;
}

/** One metadata field whose Zotero value differs from what's stored on the doc. */
export interface FieldChange {
  field: UpdatableField;
  fromDisplay: string;
  toDisplay: string;
}

/** An existing item whose Zotero metadata changed; carries its per-field diffs. */
export interface UpdateEntry {
  /** Stable id (e.g. `u:<remId>`); field ids are `u:<remId>:<field>`. */
  id: string;
  name: string;
  rem: PluginRem;
  item: ZoteroItem;
  changes: FieldChange[];
}

/**
 * A paper whose Status, Rating and Tags in Remnote are not its tags in Zotero. Remnote is the master, so
 * applying this makes the item's tags exactly those (R-024).
 */
export interface PushEntry {
  /** Stable id (e.g. `p:<remId>`). */
  id: string;
  name: string;
  rem: PluginRem;
  /** The Zotero item key to PATCH. */
  itemKey: string;
  /** The Zotero item version known at compute time (the optimistic-concurrency guard). */
  itemVersion: number;
  /** The exact tag set to set on the Zotero item (replace-exactly). */
  tags: string[];
  /** The item's Zotero tags when the preview fetched them. */
  zoteroTags: string[];
  /** What this push changes in Zotero, as the preview row shows it: the tags it adds, and those it takes away. */
  adds: string[];
  removes: string[];
  /**
   * The set without the Status the run is about to fill (R-006), sent instead when that fill isn't made at
   * Apply (its row unticked, or the Status found set by then).
   */
  withoutFill?: string[];
  /** How many references in Rating or Tags RemNote couldn't read: the push goes without what they stand for. */
  unread?: number;
  /**
   * Of `removes`, those that a second page of the paper has: the row starts unticked while that page is there (JX-14).
   * `besideMay`: or may have, since not all of that page's tags could be read.
   */
  beside?: string[];
  besideMay?: boolean;
}

/** Why a push waits that takes a tag away: for its row, the Log and the page's Sync. */
export const besideWhy = (e: Pick<PushEntry, 'beside' | 'besideMay'>): string =>
  `a second page of this paper ${e.besideMay ? 'may have' : 'has'} ${(e.beside ?? []).join(', ')}`;

/**
 * A keyless doc under `Zotero/Items` whose NAME exactly matches a Zotero item's citation key
 * (e.g. created by a citation picker before the item was synced). Instead of delete+recreate
 * (which would break existing references to it), Apply ADOPTS it: stamps the hidden key/version,
 * tags it `zotero-item`, and backfills all metadata — the rem and its children survive.
 */
export interface MatchEntry {
  /** Stable id (e.g. `m:<remId>`). */
  id: string;
  /** The doc's name == the item's citation key (for a `resume`, whatever the doc is called). */
  name: string;
  rem: PluginRem;
  item: ZoteroItem;
  /** A doc carrying this item's key that an earlier create or adopt left unfinished (no version
   *  stamped — see `finishItemDoc`): adopting it again finishes it (R-006). */
  resume?: boolean;
}

/**
 * An item whose Remnote notes differ from the note currently stored in Zotero.
 *
 * ONE-WAY (Remnote → Zotero), like tags. `noteKey` is set when we are updating the note Remzot
 * previously wrote; absent means we will create one.
 */
export interface NotePushEntry {
  /** Stable id (e.g. `n:<remId>`). */
  id: string;
  name: string;
  rem: PluginRem;
  /** The Zotero item the note hangs off. */
  itemKey: string;
  /** The existing Remzot-written note to PATCH, if any. */
  noteKey?: string;
  noteVersion?: number;
  /** Rendered note HTML, marker included. */
  html: string;
  /** Hash of the page's text — what the marker carries. */
  hash: string;
  /** Number of body lines, for the preview row. */
  lineCount: number;
  /**
   * The stored note holds the page's text, but it looks otherwise: something on the page was made a heading, ticked,
   * numbered…, or an older Remzot wrote the note, which copied less of the look. The mass-rewrite guard doesn't count these.
   */
  formatOnly?: boolean;
  /**
   * Zotero's editor has saved the stored note since Remzot wrote it (`readNoteMark`): it was opened there, or edited.
   * Whatever the user wrote into it would go, so the row is left unticked (R-083).
   */
  resaved?: boolean;
  /**
   * The stored note was written from a page that RemNote doesn't have any more (`ownNote`), and says something else: how
   * many lines of it would go. The row is left unticked (review S-02).
   */
  strayed?: number;
}

/**
 * A built note plus what could not be read for it (see `buildNoteForDoc`): `unresolved` counts body
 * links whose target could not be read, linked rems whose own name points at one that could not
 * (`halfNames`, as they read), linked rems of which RemNote didn't tell whether they are private (`untold` of them: a
 * lock stands in their place), AND bullets RemNote did not hand over (`missingBullets` of them), and one more
 * when a second reading gave other texts than the first (`differs`); `unresolvedIds` are the rems that are
 * missing. And `legacyHashes` — the hashes the same content had in the formats Remzot wrote before, newest
 * first, leaving out `hash` itself.
 */
export type NoteBuild = BuiltNote & {
  unresolved: number;
  unresolvedIds: string[];
  halfNames: string[];
  untold: number;
  missingBullets: number;
  differs: boolean;
  legacyHashes: string[];
  /** A hash of every text that was read, in order; the same in two readings unless one of them missed something. */
  read: string;
  /** RemNote didn't answer a question about how something looks: the note may look plainer than the page. */
  unsure: boolean;
};

/** Why a doc has no note to push: no body of the user's, or only the abstract Remzot wrote. */
export type NoNoteReason = 'empty' | 'abstract-only';

/**
 * A Remzot-written Zotero note whose RemNote doc no longer holds anything of the user's — an empty
 * body, or only the abstract Remzot wrote. An empty body stages nothing, so without this the note
 * would stay in Zotero for good. Offered UNTICKED; applying moves the note to Zotero's trash (R-031).
 */
export interface NoteTrashEntry {
  /** Stable id (`nd:<remId>`). */
  id: string;
  name: string;
  rem: PluginRem;
  /** The Zotero item the note hangs off. */
  itemKey: string;
  noteKey: string;
  noteVersion: number;
  reason: NoNoteReason;
  /** The item's abstract, so apply can re-check the abstract-only rule before trashing. */
  abstract?: string;
  /** The note's opening text, so the row shows what would go; and how many lines it has beside the abstract (review S-13). */
  preview: string;
  lines: number;
  /** Zotero's editor has saved the note since Remzot wrote it: it was opened there, or edited. */
  resaved?: boolean;
}

/** A lookup document still under the name an earlier version gave it (R-071). */
export interface DocRename {
  /** Stable id (`rn:<remId>`). */
  id: string;
  rem: PluginRem;
  from: string;
  to: string;
}

/** The full set of changes a sync would make. */
export interface SyncPlan {
  /** Lookup documents to rename (`Dates` → `Dates Published`): once per library, ids `rn:<remId>`. */
  toRenameDocs: DocRename[];
  /** Same-name duplicate lookup rems to fold into the oldest copy (opt-out rows, ids `ld:<remId>`). */
  toFoldDuplicates: LookupDuplicate[];
  toCreate: CreateEntry[];
  /** `toCreate` arranged as a nested collection tree for the preview. */
  createGroups: CreateGroup[];
  /** Existing docs whose Zotero metadata changed, with per-field diffs. */
  toUpdate: UpdateEntry[];
  /** `toUpdate` arranged as a nested collection tree for the preview. */
  updateGroups: UpdateGroup[];
  /** Keyless docs whose name matches a Zotero citekey — adopted instead of deleted/recreated. */
  toMatch: MatchEntry[];
  toDelete: DeleteEntry[];
  /** Authors, journals, dates … that no paper names and nothing links to any more. Opt-in rows, ids `un:<remId>`. */
  toDropUnused: UnusedEntry[];
  /** Papers whose Status, Rating and Tags here aren't their tags in Zotero, which become these. */
  toPushTags: PushEntry[];
  /** Items whose Remnote notes differ from the note stored in Zotero. */
  toPushNotes: NotePushEntry[];
  /** Remzot-written notes whose doc has nothing of the user's left — offered unticked, ids `nd:<remId>`. */
  toTrashNotes: NoteTrashEntry[];
  /** Existing docs already synced and up to date — shown read-only. */
  alreadyPresent: KeptEntry[];
  /** True when the Zotero fetch came back empty, so deletions are suppressed for safety. */
  emptyLibrarySkippedDeletes: boolean;
  /**
   * True when the fetch looks INCOMPLETE (fewer items than Zotero's Total-Results, or, without a total, a
   * suspicious mass of keyed docs gone missing) — the deletions it can't vouch for are suppressed, so a
   * truncated/throttled fetch can't falsely wipe real docs: a page whose paper is missing, and one without a key,
   * whose paper may be among those that didn't come (review F7). Only duplicate-key deletes still run.
   */
  partialFetchSkippedDeletes: boolean;
  /**
   * Why this run's creations, matches and deletions (but duplicates) start unticked, in words; absent when nothing
   * is odd: another library in the settings, most of the papers gone, or no Items although this library was synced
   * before (review F3, F6).
   */
  suspect?: string;
  /** Pages left alone, and papers not created, because which belongs to which can't be told (review F2, F9). */
  leftAlone: number;
  /** Papers' pages inside another one under Items, a folder say: not synced, and no second page is made (review G-01). */
  pagesInside: number;
  /**
   * Why a paper may have a page that wasn't seen, in words: RemNote didn't give all of them. What would be created or matched
   * starts unticked then, and so do the pushes that take a tag away (JX-03).
   */
  pagesUntold?: string;
  /** Second lookup rems of one name that are not folded, since they hold something of their own (`holdsMore`). */
  duplicatesLeft: number;
  /** Papers in a collection that Zotero's list doesn't name: their Collections weren't compared (FX-01, FX-08). */
  collectionsUnknown: number;
  /**
   * Docs whose note WOULD change but could not be read completely — a linked rem came back empty — or
   * could not be compared at all, so no note was staged for them this run (R-034).
   */
  notesHeldBack: number;
  /**
   * Notes that look otherwise than their page, whose text is the same, but RemNote didn't tell all of how the page looks,
   * or told it otherwise the second time: they stay as they are until the next sync (HX-03).
   */
  looksUntold: number;
  /** Docs whose note is longer than Zotero takes, so it isn't offered; the log names them. */
  notesTooLong: number;
  /** Why this run's note pushes look untrustworthy (many held back, or a mass rewrite), in words: they start unticked then. */
  notesSuspect?: string;
  /** Notes Zotero names but didn't hand over: one of them may be a page's, so new notes start unticked (FX-07). */
  notesMissing: number;
  /** Why no note was compared or offered, in words: the Zotero key may not see notes (review S-04). */
  notesBarred?: string;
  /** Why new notes start unticked, in words: whether the key may see notes isn't known, and none was seen (JX-10). */
  notesUnsure?: string;
  /**
   * Papers whose Status, Rating or Tags could not be read — their properties didn't come back, or one has
   * two rows — so their tags weren't compared with Zotero's this run (R-064).
   */
  tagPushesHeldBack: number;
  /** Papers whose tags match Zotero's but for one that RemNote can't read. */
  tagsUnread: number;
  /** Of `toPushTags`, those that take a tag Zotero has away (replace-exactly) — each row names them. */
  tagPushesRemoving: number;
  /**
   * True when so many papers' properties didn't come back this run (`TAG_READS_SUSPECT`) that RemNote looks
   * unreliable: the popup then leaves the tag pushes unticked, as the notes guard does (R-034).
   */
  tagPushesSuspect: boolean;
  /**
   * How many papers would lose tags in Zotero and get none from RemNote, when they are very many (`MASS_TAG_LOSS_MIN`), else 0:
   * the popup then leaves each push unticked that takes a tag away, and each fill of an empty Status, which may only
   * look empty.
   */
  tagLossSuspect: number;
}

/**
 * Append `child` as the LAST child of `parent`. `rem.setParent(parent)` with no index PREPENDS (SDK:
 * "added to the front"), which silently reversed the order of anything created or moved in a loop.
 * Costs one children read; only paid when a rem is created or moved, never on a plain diff.
 */
async function appendUnder(child: PluginRem, parent: PluginRem): Promise<void> {
  await child.setParent(parent, (await parent.getChildrenRem()).length);
}

/**
 * A new rem at the end of `parent`. Put in its place BEFORE it gets its text: a window closed in between then leaves it
 * where Remzot looks, not at the top of the knowledge base, where it doesn't and may not delete (FX-12). RemNote also
 * finds it by its name then: the key it looks up is made of the parent and the name (CLAUDE.md, Gotchas).
 */
async function newRemUnder(plugin: RNPlugin, parent: PluginRem, text: string): Promise<PluginRem> {
  const rem = await plugin.rem.createRem();
  if (!rem) throw new Error(`RemNote made no rem for "${text}"`);
  await appendUnder(rem, parent);
  await rem.setText([text]);
  return rem;
}

/** Read a document's plain-text name (never throws on odd rich text — see `safeRichTextToString`). */
async function remName(plugin: RNPlugin, rem: PluginRem): Promise<string> {
  return (await safeRichTextToString(plugin, rem.text)).trim();
}

/**
 * Normalize a doc name / citekey for the name-reconcile comparison ONLY. setText writes the raw
 * citekey, but a title that doesn't byte-for-byte round-trip through richText (a different Unicode
 * normalization form, collapsible whitespace) would otherwise make `name !== realKey` true on EVERY
 * preview — a permanent phantom `name: X → X` update that never converges (the same class as the
 * historically-fixed phantom `link` diff). Comparing NFC-normalized, whitespace-collapsed values
 * stops the loop while still catching genuine renames.
 */
function nameKey(s: string): string {
  return s.normalize('NFC').replace(/\s+/g, ' ').trim();
}

/**
 * Read an IDENTITY slot strictly. An UNSET slot legitimately comes back undefined and must read as ''
 * without retrying — but a genuine read failure is retried once and then THROWN, so the preview fails
 * loudly. Until 2026-09-05 this swallowed every error and returned '', which classed a real item doc
 * as keyless on one flaky `getPowerupProperty` call: unless its name equalled a citekey it was staged
 * under "Will delete (no-key)", ticked by default. The apply-time powerup precondition only catches
 * the whole-library "powerup not registered" case, not a single bad read.
 * (`.trim()` straight on the result is the other trap: it throws on an unset slot.)
 */
export async function readSlotStrict(rem: PluginRem, slot: string): Promise<string> {
  const read = async () => ((await rem.getPowerupProperty(ZOTERO_ITEM_POWERUP, slot)) ?? '').trim();
  try {
    return await read();
  } catch (first) {
    await new Promise<void>((r) => setTimeout(r, 250));
    try {
      return await read();
    } catch {
      throw new Error(`Could not read the ${slot} slot of rem ${rem._id}: ${errMsg(first)}`);
    }
  }
}

/** The Zotero key stored on a document ('' if absent). Throws on a persistent read failure. */
async function storedKey(rem: PluginRem): Promise<string> {
  return readSlotStrict(rem, SLOTS.key);
}

/**
 * True for Remnote's internal/auto-generated "machinery" rems — powerup definitions, slots,
 * and property rems. These appear as children in the data model but never render as a visible
 * bullet (e.g. an auto-created "Status" rem), so they aren't user content and must never be
 * treated as items or deletion candidates. Also RemNote's hidden References portal: the
 * `query:#Items` that sat in Items and kept coming back is the Items doc's own (R-031).
 */
async function isStructuralRem(rem: PluginRem): Promise<boolean> {
  return (await askStructural(rem)) === true;
}

const MACHINERY = ['isPowerup', 'isPowerupProperty', 'isPowerupSlot', 'isPowerupEnum', 'isPowerupPropertyListItem', 'isSlot'] as const;

/**
 * The same, but undefined when RemNote refuses an answer and no other one is a yes: of a row that another plugin's
 * property has under a document, one answer alone tells (live, 2026-12-30; review G-04).
 */
async function askStructural(rem: PluginRem): Promise<boolean | undefined> {
  const told = await Promise.all([askSearchPortal(rem), ...MACHINERY.map((question) => rem[question]().catch(() => undefined))]);
  return told.some(Boolean) || (told.includes(undefined) ? undefined : false);
}

/**
 * All that is under a page. RemNote leaves out of a list any rem whose read failed, without a word (CLAUDE.md, Gotchas),
 * so this throws when something shows that one is missing: a rem whose parent wasn't returned, a top level that the two
 * lists give differently, a child that a rem names and that is there, but wasn't listed (review G-03). `lost`: those that a
 * rem names and RemNote doesn't give at all, also not a moment later (JX-06).
 */
async function allUnder(plugin: RNPlugin, page: PluginRem): Promise<{ under: PluginRem[]; lost: string[] }> {
  const under = await page.getDescendants();
  const top = await page.getChildrenRem();
  const ids = new Set([page._id, ...under.map((r) => r._id)]);
  const topIds = new Set(top.map((r) => r._id));
  let short = under.some((r) => !ids.has(r.parent ?? ''));
  for (const r of under) if (r.parent === page._id && !topIds.has(r._id)) short ||= !(await isPropertyRem(r));
  // (The row of a property may be in one list only, but what the user put under it isn't in the other one then: JX-16.)
  for (const r of top) if (!ids.has(r._id)) short ||= !(await isPropertyRem(r)) || (await r.getChildrenRem()).length > 0;
  const { found, lost } = await namedOnly(plugin, [page, ...under], new Set([...ids, ...topIds]));
  if (short || found.length) throw new Error('RemNote left some of it out');
  return { under, lost: lost.sort() };
}

/** Those of these rems that are papers' pages. */
async function papersAmong(rems: PluginRem[]): Promise<PluginRem[]> {
  const out: PluginRem[] = [];
  for (let i = 0; i < rems.length; i += 100) {
    const some = rems.slice(i, i + 100);
    const yes = await Promise.all(some.map((r) => r.hasPowerup(ZOTERO_ITEM_POWERUP)));
    out.push(...some.filter((_, j) => yes[j]));
  }
  return out;
}

/**
 * A short, human-readable description of a Rem for the diagnostic log — enough to tell what
 * an unexpected child (e.g. a "Status" rem) actually is: whether it's a document, whether it
 * carries our Zotero powerup, whether it's Remnote-internal machinery (slot/powerup/property),
 * its tags, and its child count.
 */
async function describeRem(plugin: RNPlugin, rem: PluginRem): Promise<string> {
  const bits: string[] = [];
  const boolBit = async (label: string, p: Promise<boolean>): Promise<void> => {
    try {
      bits.push(`${label}=${await p}`);
    } catch {
      bits.push(`${label}=?`);
    }
  };
  await boolBit('document', rem.isDocument());
  await boolBit('zoteroTagged', rem.hasPowerup(ZOTERO_ITEM_POWERUP));
  await boolBit('slot', rem.isSlot());
  await boolBit('powerup', rem.isPowerup());
  await boolBit('powerupProp', rem.isPowerupProperty());
  try {
    const tags = await rem.getTagRems();
    const names = await Promise.all(tags.map((t) => remName(plugin, t)));
    bits.push(`tags=[${names.map((n) => n || '(unnamed)').join(', ')}]`);
  } catch {
    bits.push('tags=?');
  }
  try {
    bits.push(`children=${(await rem.getChildrenRem()).length}`);
  } catch {
    bits.push('children=?');
  }
  return bits.join(', ');
}

/** Find (or create) the `Zotero / Items` document hierarchy and return the `Items` Rem, the oldest if there are two. */
export async function ensureItemsParent(plugin: RNPlugin): Promise<PluginRem> {
  const [found] = await findItemsDocs(plugin);
  if (found) return found;
  let root = await findRoot(plugin);
  if (!root) {
    root = await plugin.rem.createRem();
    if (!root) throw new Error('Failed to create the Zotero root document.');
    await root.setText([HIERARCHY.root]);
    await root.setIsDocument(true);
  }
  const items = await newRemUnder(plugin, root, HIERARCHY.items);
  await items.setIsDocument(true);
  return items;
}

// ───────────────────────── Metadata: context, lookups, writers ─────────────────────────

/**
 * Per-run context for metadata work. Built once (fetches type labels + collections) and threaded
 * through compute + apply. The caches guarantee each distinct lookup rem is found/created at most
 * once across thousands of items.
 */
export interface SyncContext {
  typeLabels: Map<string, string>;
  collections: ZoteroCollection[];
  /** Zotero collection key → name, for diffing the Collections field. */
  collectionNameByKey: Map<string, string>;
  /** Zotero collection key → parent key (null at root), for building full paths. */
  collectionParentByKey: Map<string, string | null>;
  meta: MetaContext;
  /** `doc <name>` → lookup doc rem; `ref <doc> <value>` → plain reference rem. */
  lookupCache: Map<string, PluginRem>;
  /**
   * Parent rem id → (trimmed child name → OLDEST child rem). Built lazily, one children scan
   * per lookup parent per run. Picking the oldest on a name collision makes every client
   * converge on the same canonical rem (matching the merge pass's keep-oldest rule) instead of
   * `findByName`'s arbitrary pick keeping duplicates alive.
   */
  childNameMaps: Map<string, Map<string, PluginRem>>;
  /** Zotero collection key → its rem under Zotero/Collections. */
  collectionRemByKey: Map<string, PluginRem>;
  collectionsBuilt: boolean;
  /** Rem id → resolved name, used by the diff to avoid re-resolving the same reference; and the rem it is under. */
  refNameCache: Map<string, string>;
  refParentCache: Map<string, string | null>;
  /** Rem id → how a reference to it looks (`HtmlOptions.target`), for the notes. */
  refLookCache: Map<string, { highlight?: string; text?: RichTextInterface; secret?: boolean }>;
  /** Rem id → whether RemNote hides it as private (`isPrivate`), for the notes. */
  privateCache: Map<string, Promise<boolean>>;
  /** Epoch-ms of the last Apply (0 if never): whether this library was synced before. */
  lastSyncAt: number;
  /** The Zotero user whose library this run reads, and the one the pages here came from ('' if not noted yet). */
  userId: string;
  libraryId: string;
  /**
   * Zotero item key → the notes Remzot wrote on it (`ownNote` picks the page's), from ONE library-wide
   * `itemType=note` sweep, and the library version that sweep shows. Absent when the context was built without
   * notes (e.g. the on-page menu, which fetches the single item's children instead of sweeping ~1500 notes).
   */
  notesByParent?: Map<string, ZoteroNote[]>;
  notesVersion?: number;
  /** The notes that sweep named but didn't bring, by key (FX-07). */
  notesMissing?: string[];
  /** The Zotero key may not see notes (`mayReadNotes`), so this run leaves them alone. */
  notesBarred?: boolean;
  /** Zotero didn't say whether it may, and gave none. */
  notesUnsure?: boolean;
  /** This knowledge base's id, for the RemNote deep link on a pushed note's first line. */
  kbId?: string;
  /**
   * Resolved Incremental-Everything setup for `makeIncremental`, worked out ONCE per run (the parent
   * lookup and slot checks must not repeat per created item). `undefined` = not resolved yet; `null` =
   * resolved but unavailable (setting off, or IE not installed or not running). See `getIncSetup`.
   */
  incSetup?: IncSetup | null;
  /**
   * The rem ids of the Zotero Item powerup's Status, Rating and Tags properties, looked up once (see
   * `readUserSlots`). Undefined until the first read; a failed lookup is not kept, so the next doc asks again.
   */
  userSlotIds?: Record<UserSlot, string>;
  /** What each reference in Status, Rating or Tags reads as, for this run (`readPushRef`), and those RemNote refused to give. */
  pushRefCache?: Map<string, PushRef>;
  pushRefsRefused?: Map<string, { at: number; what: string }>;
  /**
   * Filled by `computeSyncPlan`, read by `applySyncPlan`: every page the preview saw in Items, and
   * those without a Zotero key, with their date then; those whose paper isn't in Zotero, and how many have theirs
   * there; those with a change a later preview wouldn't look for by itself (`ALWAYS_COMPARED`); and for each duplicate
   * that can be folded, the copy that stays.
   */
  seenPages?: Set<string>;
  keylessPages?: Map<string, number>;
  missingPages?: Set<string>;
  keptPages?: number;
  openChanges?: Set<string>;
  foldsTo?: Map<string, string>;
  /** The preview said that RemNote didn't give all pages (`SyncPlan.pagesUntold`). */
  pagesUntold?: boolean;
  /** The papers' pages that the notes came upon inside another page (`buildNoteForDoc`), by their ids. */
  papersOnPages?: Map<string, PluginRem>;
}

/**
 * The once-per-run inputs `makeIncremental` needs: the `incremental` powerup, the closest ancestor
 * folder (Items, else Zotero) that is itself tagged incremental (or undefined), the priority to stamp
 * (inherited from that folder when it has one, read as IE reads it, else IE's default; within 0–100), and the two slots only
 * mo's fork of IE registers: whether it has First Added, and the Rotation to write (the folder's, else
 * "Default"; undefined when the running IE has no Rotation slot).
 */
interface IncSetup {
  incParent: PluginRem | undefined;
  priority: number;
  firstAdded: boolean;
  rotation?: string;
}

/** Build a SyncContext: fetch the item-type labels and the collection list once. */
export async function buildSyncContext(
  plugin: RNPlugin,
  log?: SyncLog,
  opts?: { withNotes?: boolean; signal?: AbortSignal }
): Promise<SyncContext> {
  await registeredPowerup(plugin); // a plugin that needs a reload is told so before anything is read or written
  const { userId } = await readZoteroCreds(plugin, log);
  const typeLabels = await fetchItemTypeLabels(plugin, log, opts?.signal);
  // Zotero goes on listing a collection that is in its trash, and its papers go on naming it (live, 2026-12-30). Its app shows
  // neither that nor what is under it, so here they are gone as well (review G-17).
  const listed = await fetchCollections(plugin, log, opts?.signal);
  const byKey = new Map(listed.map((c) => [c.key, c]));
  const inTrash = (key: string | null, deep = 0): boolean =>
    !!key && deep < 100 && (!!byKey.get(key)?.trashed || inTrash(byKey.get(key)?.parentKey ?? null, deep + 1));
  const trashed = new Set(listed.filter((c) => inTrash(c.key)).map((c) => c.key));
  const collections = listed.filter((c) => !trashed.has(c.key));
  if (trashed.size) log?.log('fetch', `${trashed.size} collection(s) are in Zotero's trash, or in one that is: left out.`);
  const lastSyncAt = (await plugin.storage.getSynced<number>(STORAGE.lastSync)) ?? 0;
  log?.log('fetch', lastSyncAt > 0 ? `Last sync: ${new Date(lastSyncAt).toISOString()}.` : 'No earlier sync recorded.');
  const libraryId = (await plugin.storage.getSynced<string>(STORAGE.library)) ?? '';
  // The KB id is only needed for the deep link on a pushed note's first line.
  //
  // Deliberately NOT plugin.kb.getCurrentKnowledgeBaseData(): that call is gated behind the
  // `KnowledgeBaseInfo` access scope, which this plugin does not request, so it raises a
  // user-visible "no scope has permission level of at least 'Read'" banner in RemNote even when
  // caught. The address-bar URL is `…/w/<kbId>/<slug>-<remId>`, so the id can be parsed from
  // window.getURL() instead — no new scope, no re-approving permissions.
  let kbId: string | undefined;
  try {
    const url = await plugin.window.getURL();
    kbId = /\/w\/([A-Za-z0-9]{8,})/.exec(url ?? '')?.[1];
  } catch {
    kbId = undefined;
  }
  if (!kbId) log?.log('notes', 'Could not resolve the knowledge-base id — note titles will not be linked.');

  // One sweep for every note in the library, so note detection costs no per-item requests.
  let notesByParent: Map<string, ZoteroNote[]> | undefined;
  let notesVersion: number | undefined;
  let notesMissing: string[] | undefined;
  const mayRead = opts?.withNotes ? await mayReadNotes(plugin, log, opts.signal) : true;
  const notesBarred = mayRead === false;
  let notesUnsure = false;
  if (notesBarred) log?.log('notes', `Notes are neither compared nor sent: ${NOTES_BARRED}.`);
  if (opts?.withNotes && !notesBarred) {
    const all = await fetchAllNotes(plugin, log, undefined, opts?.signal);
    notesVersion = all.version;
    notesMissing = all.missing;
    notesUnsure = mayRead === undefined && !all.notes.length;
    notesByParent = new Map();
    // Only a note WE wrote (it carries the marker); a hand-written Zotero note on the same item must
    // never be overwritten by the push.
    const marked = all.notes.filter((n) => n.parentItem && readNoteMark(n.note));
    for (const n of marked) notesByParent.set(n.parentItem!, [...(notesByParent.get(n.parentItem!) ?? []), n]);
    const resaved = marked.filter((n) => readNoteMark(n.note)?.resaved).length;
    log?.log('notes', `${marked.length} of ${all.notes.length} note(s) carry a Remzot marker${resaved ? `; ${resaved} of them were opened or edited in Zotero since. Whether those still look like their pages can't be told: Sync, pressed twice on a page, writes its note anew` : ''}.`);
    const twice = [...notesByParent].filter(([, notes]) => notes.length > 1).map(([key]) => key);
    if (twice.length) log?.log('notes', `${twice.length} item(s) have more than one: ${twice.slice(0, 10).join(', ')}${twice.length > 10 ? ', …' : ''}.`);
  }

  return {
    typeLabels,
    collections,
    collectionNameByKey: new Map(collections.map((c) => [c.key, c.name])),
    collectionParentByKey: new Map(collections.map((c) => [c.key, c.parentKey])),
    meta: { typeLabel: (t) => typeLabels.get(t) ?? t, trashed },
    lookupCache: new Map(),
    childNameMaps: new Map(),
    collectionRemByKey: new Map(),
    collectionsBuilt: false,
    refNameCache: new Map(),
    refLookCache: new Map(),
    privateCache: new Map(),
    refParentCache: new Map(),
    lastSyncAt,
    userId,
    libraryId,
    notesByParent,
    notesVersion,
    notesMissing,
    notesBarred,
    notesUnsure,
    kbId,
  };
}

/** A rem by its id, asked for once more a moment later: now and then RemNote answers nothing for one that is there. */
async function findRem(plugin: RNPlugin, id: string): Promise<PluginRem | undefined> {
  const rem = await plugin.rem.findOne(id);
  return rem || !(await aMomentLater(plugin, [id])) ? rem : plugin.rem.findOne(id);
}

/**
 * Whether RemNote hides a rem (or the one with this id) as private: it has that mark, or one above it has (review S-08).
 * Each is asked once a run. Throws when RemNote doesn't say, or doesn't give one that is above it.
 */
function isPrivate(plugin: RNPlugin, ctx: SyncContext, rem: PluginRem | string): Promise<boolean> {
  const id = typeof rem === 'string' ? rem : rem._id;
  const known = ctx.privateCache.get(id);
  if (known) return known;
  const asked = (async () => {
    const it = typeof rem === 'string' ? await findRem(plugin, rem) : rem;
    if (!it) throw new Error("RemNote didn't give a bullet that is above it");
    const marked = await it.hasPowerup(PRIVATE_POWERUP);
    if (marked == null) throw new Error("RemNote didn't say");
    return !!marked || (!!it.parent && (await isPrivate(plugin, ctx, it.parent)));
  })();
  ctx.privateCache.set(id, asked);
  asked.catch(() => ctx.privateCache.delete(id));
  return asked;
}

/** How far this device's clock, which dates the pages, may be from Zotero's, which dates the notes. */
const CLOCKS_MS = 60_000;

/**
 * The note Remzot keeps for a page, among its item's notes; undefined when there is none. An item can have two
 * that Remzot wrote: merging two items in Zotero gives one of them both, and two devices can each have made one.
 * A note that names another page which is still there is that page's, never this one's (review F10). Of the rest,
 * the one that names this page counts first, then one that is as Remzot wrote it before one that Zotero's editor has
 * saved since (it stayed behind when the page got a second one, or is the user's and quotes it; R-083), then the one
 * changed last. One that names only pages RemNote doesn't have is `strayed`: its page was deleted, merged into another or
 * is in another knowledge base, so it may be the last copy of what was on it. It is never replaced unasked (review S-02).
 * So is one whose title names no page and that is older than this page: Remzot writes such a title when it can't tell the id
 * of the knowledge base (JX-08).
 */
async function ownNote(
  plugin: RNPlugin,
  page: PluginRem,
  notes: ZoteroNote[] | undefined
): Promise<(ZoteroNote & { mark: NoteMark; strayed: boolean }) | undefined> {
  const mine: (ZoteroNote & { mark: NoteMark; strayed: boolean })[] = [];
  for (const note of notes ?? []) {
    const mark = readNoteMark(note.note);
    if (!mark) continue;
    const others = mark.pages.includes(page._id) ? [] : await Promise.all(mark.pages.map((id) => findRem(plugin, id)));
    if (others.some(Boolean)) continue;
    const older = !mark.pages.length && Date.parse(note.dateAdded ?? '') < page.createdAt - CLOCKS_MS;
    mine.push({ ...note, mark, strayed: (others.length > 0 || older) && noteLines(note.note).length > 0 });
  }
  const other = (n: { mark: NoteMark }): number => Number(!n.mark.pages.includes(page._id));
  mine.sort((a, b) => other(a) - other(b) || Number(a.mark.resaved) - Number(b.mark.resaved) || b.version - a.version || (a.key < b.key ? -1 : 1));
  return mine[0];
}

/**
 * Find the OLDEST non-structural child of `parent` named `name` (trimmed). One children scan
 * per parent per run (cached in `ctx.childNameMaps`). Replaces `findByName` in the lookup
 * find-or-create paths: when duplicates exist (cross-device sync races create them), every
 * client now deterministically resolves to the SAME canonical rem — the oldest — instead of
 * an arbitrary copy, so new references stop feeding the duplicates.
 */
async function oldestChildByName(
  plugin: RNPlugin,
  ctx: SyncContext,
  parent: PluginRem,
  name: string
): Promise<PluginRem | undefined> {
  let map = ctx.childNameMaps.get(parent._id);
  if (!map) {
    map = new Map<string, PluginRem>();
    for (const child of await parent.getChildrenRem()) {
      if (await isStructuralRem(child)) continue;
      const n = (await remName(plugin, child)).trim();
      if (!n) continue;
      const cur = map.get(n);
      if (!cur || byAge(child, cur) < 0) map.set(n, child);
    }
    ctx.childNameMaps.set(parent._id, map);
  }
  const found = map.get(name.trim());
  if (found) return found;
  // RemNote leaves out of a list any rem whose read failed: it is asked by name before a second one is made.
  const named = await plugin.rem.findByName([name], parent._id);
  if (named?.parent !== parent._id || (await remName(plugin, named)) !== name.trim() || (await isStructuralRem(named))) return undefined;
  map.set(name.trim(), named);
  return named;
}

/**
 * Whether a document under the name an earlier version gave a lookup document is that one: a date document holds
 * years. A page the user called "Dates" is theirs (review F5).
 */
async function isOldLookupDoc(plugin: RNPlugin, doc: PluginRem): Promise<boolean> {
  for (const child of await doc.getChildrenRem()) if (DATE_PART[0].test((await textOf(plugin, child.text)).trim())) return true;
  return false;
}

/** Record a child we just created so the cached name map stays accurate within the run. */
function registerChildName(ctx: SyncContext, parent: PluginRem, name: string, child: PluginRem): void {
  ctx.childNameMaps.get(parent._id)?.set(name.trim(), child);
}

/**
 * Find-or-create a lookup document (Types/Authors/…) as a child of the Zotero root. Cached. One a sync hasn't
 * renamed yet is used under its old name — a second one beside it would split its entries (R-071).
 */
async function ensureLookupDoc(plugin: RNPlugin, ctx: SyncContext, docName: string): Promise<PluginRem> {
  const cacheKey = `doc ${docName}`;
  const cached = ctx.lookupCache.get(cacheKey);
  if (cached) return cached;

  // It is there: a page that needs a lookup document is in Items. If RemNote doesn't give it, one more is no help.
  const root = await findRoot(plugin);
  if (!root) throw new Error(`RemNote didn't give the "${HIERARCHY.root}" document just now. Try again in a moment.`);
  let doc = await oldestChildByName(plugin, ctx, root, docName);
  const oldName = OLD_DOC_NAMES[docName];
  const old = oldName ? await oldestChildByName(plugin, ctx, root, oldName) : undefined;
  if (old && (!doc || byAge(old, doc) < 0) && (await isOldLookupDoc(plugin, old))) doc = old;
  if (!doc) {
    doc = await newRemUnder(plugin, root, docName);
    await doc.setIsDocument(true);
    registerChildName(ctx, root, docName, doc);
  }
  ctx.lookupCache.set(cacheKey, doc);
  return doc;
}

/** Find-or-create a PLAIN rem named `value` under lookup document `docName`. Cached. */
async function ensureRefRem(
  plugin: RNPlugin,
  ctx: SyncContext,
  docName: string,
  value: string
): Promise<PluginRem> {
  const cacheKey = `ref ${docName} ${value}`;
  const cached = ctx.lookupCache.get(cacheKey);
  if (cached) return cached;

  const doc = await ensureLookupDoc(plugin, ctx, docName);
  let rem = await oldestChildByName(plugin, ctx, doc, value);
  if (!rem) {
    rem = await newRemUnder(plugin, doc, value); // plain rem — no setIsDocument
    registerChildName(ctx, doc, value, rem);
  }
  ctx.lookupCache.set(cacheKey, rem);
  return rem;
}

/** Build a RichText of rem references joined by `separator`, each with an optional trailing suffix. */
async function buildRefsRichText(
  plugin: RNPlugin,
  parts: { remId: string; suffix?: string }[],
  separator: string
): Promise<RichTextInterface> {
  let builder = plugin.richText.rem(parts[0].remId);
  if (parts[0].suffix) builder = builder.text(parts[0].suffix);
  for (let i = 1; i < parts.length; i++) {
    builder = builder.text(separator).rem(parts[i].remId);
    if (parts[i].suffix) builder = builder.text(parts[i].suffix!);
  }
  return builder.value();
}

/** Find-or-create a plain rem named `value` directly under an arbitrary parent rem. Cached per run. */
async function ensureChildRem(
  plugin: RNPlugin,
  ctx: SyncContext,
  parent: PluginRem,
  value: string
): Promise<PluginRem> {
  const cacheKey = `child ${parent._id} ${value}`;
  const cached = ctx.lookupCache.get(cacheKey);
  if (cached) return cached;
  let rem = await oldestChildByName(plugin, ctx, parent, value);
  if (!rem) {
    rem = await newRemUnder(plugin, parent, value); // plain rem — no setIsDocument
    registerChildName(ctx, parent, value, rem);
  }
  ctx.lookupCache.set(cacheKey, rem);
  return rem;
}

/**
 * Ensure the nested path for `parts` ([year] | [year,month] | [year,month,day]) under a date document
 * (Dates Published or Dates Added) — the year under the document, month under the year, day under the
 * month — and return the rem for each level. Like the Collections tree, but a single linear chain.
 */
async function ensureDatePathRems(
  plugin: RNPlugin,
  ctx: SyncContext,
  docName: string,
  parts: string[]
): Promise<PluginRem[]> {
  if (parts.length === 0) return [];
  const rems: PluginRem[] = [];
  let parent: PluginRem = await ensureLookupDoc(plugin, ctx, docName);
  for (const part of parts) {
    const rem = await ensureChildRem(plugin, ctx, parent, part);
    rems.push(rem);
    parent = rem;
  }
  return rems;
}

/** Build a date slot's value: the date-path rems as references joined by "-" (e.g. ‹2026›-‹07›-‹01›). */
async function buildDateRichText(plugin: RNPlugin, rems: PluginRem[]): Promise<RichTextInterface> {
  if (rems.length === 0) return [];
  let b = plugin.richText.rem(rems[0]._id);
  for (let i = 1; i < rems.length; i++) b = b.text('-').rem(rems[i]._id);
  return b.value();
}

/** Ordered ancestor keys [root…leaf] for a collection (stops at unknown/cyclic parents). */
function collectionAncestryKeys(ctx: SyncContext, key: string): string[] {
  const chain: string[] = [];
  const seen = new Set<string>();
  let cur: string | null = key;
  while (cur && !seen.has(cur) && ctx.collectionNameByKey.has(cur)) {
    chain.unshift(cur);
    seen.add(cur);
    cur = ctx.collectionParentByKey.get(cur) ?? null;
  }
  return chain;
}

/** Full "/"-joined path for a collection, e.g. "General/Defects". */
function collectionPath(ctx: SyncContext, key: string): string {
  return collectionAncestryKeys(ctx, key)
    .map((k) => ctx.collectionNameByKey.get(k) ?? '')
    .filter(Boolean)
    .join('/');
}

/**
 * Arrange create items into a nested collection tree mirroring Zotero's hierarchy. Each item
 * is placed under its **primary** collection (the one whose path sorts first); the primary's
 * ancestors become container nodes so e.g. items in `General/DFT` nest under a `General` node.
 * Items in no collection go under a final "(No collection)" group.
 */
function buildGroups<T extends { item: ZoteroItem }>(ctx: SyncContext, entries: T[]): EntryGroup<T>[] {
  const root: EntryGroup<T> = { key: '__root__', name: '', items: [], children: [] };
  const noColl: EntryGroup<T> = { key: 'none', name: '(No collection)', items: [], children: [] };
  const nodeByKey = new Map<string, EntryGroup<T>>();

  const ensureNode = (key: string): EntryGroup<T> => {
    const existing = nodeByKey.get(key);
    if (existing) return existing;
    const node: EntryGroup<T> = {
      key,
      name: ctx.collectionNameByKey.get(key) ?? '(unknown collection)',
      items: [],
      children: [],
    };
    nodeByKey.set(key, node);
    const parentKey = ctx.collectionParentByKey.get(key) ?? null;
    const parent = parentKey && ctx.collectionNameByKey.has(parentKey) ? ensureNode(parentKey) : root;
    parent.children.push(node);
    return node;
  };

  for (const e of entries) {
    const keys = [...new Set(e.item.data.collections ?? [])].filter((k) =>
      ctx.collectionNameByKey.has(k)
    );
    if (keys.length === 0) {
      noColl.items.push(e);
      continue;
    }
    let primaryKey = keys[0];
    let primaryPath = collectionPath(ctx, primaryKey);
    for (const k of keys) {
      const p = collectionPath(ctx, k);
      if (p < primaryPath) {
        primaryPath = p;
        primaryKey = k;
      }
    }
    ensureNode(primaryKey).items.push(e);
  }

  const sortRec = (g: EntryGroup<T>): void => {
    g.children.sort((a, b) => a.name.localeCompare(b.name));
    g.children.forEach(sortRec);
  };
  sortRec(root);

  const top = [...root.children];
  if (noColl.items.length) top.push(noColl);
  return top;
}

/**
 * Those of an item's collections, and of the ones above them, that Zotero's collection list doesn't name: which
 * path the item's collections have can't be told then (review F1; FX-01).
 */
const unknownCollections = (ctx: SyncContext, meta: Pick<NormalizedMeta, 'collectionKeys'>): string[] => {
  const asked = new Set<string>();
  for (const key of meta.collectionKeys)
    for (let at: string | null | undefined = key; at && !asked.has(at); at = ctx.collectionParentByKey.get(at)) asked.add(at);
  return [...asked].filter((key) => !ctx.collectionNameByKey.has(key));
};

/** An item's collections as the property shows them: full paths, sorted, a space between two. */
const collectionsText = (ctx: SyncContext, keys: string[]): string =>
  keys.map((key) => collectionPath(ctx, key)).filter(Boolean).sort().join(' ');

/**
 * Build the Collections slot value: each collection rendered as its full ancestry path of
 * references joined by "/" (e.g. ‹General›/‹Defects›), multiple collections with a space between them.
 * Throws if one of them has no rem: an empty or shorter value would pass for the truth (review F1).
 */
async function buildCollectionsRichText(
  plugin: RNPlugin,
  ctx: SyncContext,
  collectionKeys: string[]
): Promise<RichTextInterface> {
  // Sort by full path so the multi-collection order is stable (keeps the diff order-independent
  // without having to split a space-joined string — collection names may contain spaces).
  const sortedKeys = [...collectionKeys].sort((a, b) => {
    const pa = collectionPath(ctx, a);
    const pb = collectionPath(ctx, b);
    return pa < pb ? -1 : pa > pb ? 1 : 0;
  });
  const paths = sortedKeys.map((ck) =>
    collectionAncestryKeys(ctx, ck).map((k) => {
      const rem = ctx.collectionRemByKey.get(k);
      if (!rem) throw new Error(`the collection "${ctx.collectionNameByKey.get(k)}" has no page in RemNote`);
      return rem;
    })
  );
  if (paths.length === 0) return [];

  let b = plugin.richText.rem(paths[0][0]._id);
  for (let i = 1; i < paths[0].length; i++) b = b.text('/').rem(paths[0][i]._id);
  for (let p = 1; p < paths.length; p++) {
    b = b.text(' '); // separate multiple collections with a space
    for (let i = 0; i < paths[p].length; i++)
      b = i === 0 ? b.rem(paths[p][i]._id) : b.text('/').rem(paths[p][i]._id);
  }
  return b.value();
}

/**
 * Build the nested `Zotero/Collections` mirror once, populating `ctx.collectionRemByKey`.
 * Parents are created before children. A collection whose parent Zotero's list doesn't name gets no entry: which
 * place it has can't be told, and one at the top would be a second one (FX-01).
 * Counts as built only when it is: if a look-up fails halfway, the next paper tries again (review F1).
 */
async function ensureCollectionsTree(plugin: RNPlugin, ctx: SyncContext, log?: SyncLog): Promise<void> {
  if (ctx.collectionsBuilt) return;

  const collectionsDoc = await ensureLookupDoc(plugin, ctx, HIERARCHY.collections);
  const byKey = new Map(ctx.collections.map((c) => [c.key, c]));

  const ensureOne = async (key: string, seen: Set<string>): Promise<PluginRem | undefined> => {
    const existing = ctx.collectionRemByKey.get(key);
    if (existing) return existing;
    const coll = byKey.get(key);
    if (!coll || seen.has(key)) return undefined; // unknown key or cycle
    seen.add(key);

    const parentRem = coll.parentKey ? await ensureOne(coll.parentKey, seen) : collectionsDoc;
    if (!parentRem) {
      log?.log('plan', `  collection "${coll.name}" left out — Zotero's list doesn't name what it is in (${coll.parentKey}).`);
      return undefined;
    }
    let rem = await oldestChildByName(plugin, ctx, parentRem, coll.name);
    if (!rem) {
      rem = await newRemUnder(plugin, parentRem, coll.name);
      registerChildName(ctx, parentRem, coll.name, rem);
    }
    ctx.collectionRemByKey.set(key, rem);
    return rem;
  };

  for (const c of ctx.collections) await ensureOne(c.key, new Set());
  ctx.collectionsBuilt = true;
  log?.log('plan', `Collections tree ensured: ${ctx.collectionRemByKey.size}/${ctx.collections.length} mapped.`);
}

/** Options controlling which slots `writeItemSlots` writes. */
export interface WriteFieldOpts {
  /** If given, only these fields are written (the update path); otherwise all of them, Status included. */
  fields?: ReadonlySet<UpdatableField>;
}

// ───────────────────────── The user-owned properties: Status, Rating, Tags ─────────────────────────

/** The three properties the user edits in RemNote, which the push sends to Zotero as the item's tags. */
const USER_SLOTS = [SLOTS.status, SLOTS.rating, SLOTS.tags] as const;
type UserSlot = (typeof USER_SLOTS)[number];
const USER_SLOT_NAME: Record<UserSlot, string> = { status: 'Status', rating: 'Rating', tags: 'Tags' };

/** A doc's Status, Rating and Tags as RemNote shows them — or why they could not be read. */
export type UserSlotsRead =
  | {
      ok: true;
      /** The three property rems' ids, for RemNote's own reader (`confirmRead`). */
      ids: Record<UserSlot, string>;
      /** Each property's row value (the row's backText). Absent = no row, which RemNote shows as Empty. */
      values: Partial<Record<UserSlot, RichTextInterface>>;
      /** Properties with two or more rows, and how many: not read (absent from `values`). */
      manyRows: Partial<Record<UserSlot, number>>;
    }
  | { ok: false; why: string };

/** Why a property with several rows can't be read, in words; '' when none of `slots` has them. */
const manyRowsWhy = (r: { manyRows: Partial<Record<UserSlot, number>> }, slots: readonly UserSlot[]): string =>
  slots
    .filter((s) => r.manyRows[s])
    .map((s) => `its ${USER_SLOT_NAME[s]} property has ${r.manyRows[s]} rows`)
    .join(', ');

/**
 * The rem ids of the three properties, looked up once per context. `getPowerupSlotByCode` answers for a
 * VISIBLE slot of a registered plugin powerup — Remzot's own, since Remzot registers Zotero Item at start.
 * (RemNote then also makes sure the property rem is in order, as it does on every write to the property.)
 */
async function userSlotIds(plugin: RNPlugin, ctx: SyncContext): Promise<Record<UserSlot, string>> {
  if (ctx.userSlotIds) return ctx.userSlotIds;
  const ids = {} as Record<UserSlot, string>;
  for (const slot of USER_SLOTS) {
    const prop = await plugin.powerup.getPowerupSlotByCode(ZOTERO_ITEM_POWERUP, slot);
    if (!prop?._id) throw new Error(`RemNote has no ${USER_SLOT_NAME[slot]} property for Zotero Item`);
    ids[slot] = prop._id;
  }
  ctx.userSlotIds = ids;
  return ids;
}

/** RemNote's own test for a property row: the rem's text begins with a reference to the property's rem. */
const isRowOf = (rem: PluginRem, propId: string): boolean => {
  const first = Array.isArray(rem.text) ? rem.text[0] : undefined;
  return !!first && typeof first === 'object' && (first as { _id?: string })._id === propId;
};

/**
 * A doc's Status, Rating and Tags, read from its property ROWS — never from RemNote's inline copy (R-064,
 * 2026-12-05). A row is a child of the doc whose text begins with a reference to the property's rem; its
 * value (backText) is the property's value. RemNote keeps the row current and draws only the row: with no
 * row the property shows Empty, even where the inline copy (`ps`), which it stopped updating in July 2026,
 * still holds a value. `getPowerupPropertyAsRichText` returns the row only while a running plugin has
 * registered Zotero Item, and the stale inline copy otherwise (RemNote 1.30.9, read in its code and seen
 * live in Test1) — so these three are read here, which doesn't depend on that.
 *
 * Nothing is told (`ok: false`) when the children can't be read — `getChildrenRem` failing or answering
 * something other than a list — or RemNote won't give the property ids. A property with two or more rows is
 * not read either (`manyRows`): RemNote's own reader takes the first, but which one is meant can't be told.
 * What this read finds EMPTY still has to be confirmed by RemNote's own reader before it counts
 * (`confirmRead`): a failed read is never taken for an empty property — the replace-exactly tag push would
 * remove the item's tags in Zotero, and a fill would write over a Status that is set.
 */
export async function readUserSlots(plugin: RNPlugin, ctx: SyncContext, rem: PluginRem): Promise<UserSlotsRead> {
  let ids: Record<UserSlot, string>;
  try {
    ids = await userSlotIds(plugin, ctx);
  } catch (err) {
    return { ok: false, why: `RemNote did not give the Zotero Item properties (${errMsg(err)})` };
  }
  let got: unknown;
  try {
    got = await rem.getChildrenRem();
  } catch (err) {
    return { ok: false, why: `its properties could not be read (${errMsg(err)})` };
  }
  if (!Array.isArray(got)) return { ok: false, why: 'its properties could not be read (RemNote answered no list)' };
  const kids = [...got] as PluginRem[];
  // RemNote drops a child whose read fails without a word (R-062). The doc's own child list — a cache it
  // fills only for docs it has loaded — may then name it: one still under the doc is read on its own.
  const seen = new Set(kids.map((k) => k?._id));
  for (const id of Array.isArray(rem.children) ? rem.children : []) {
    if (seen.has(id)) continue;
    let child: PluginRem | undefined;
    try {
      child = await plugin.rem.findOne(id);
    } catch (err) {
      return { ok: false, why: `one of its children could not be read (${errMsg(err)})` };
    }
    // Nothing found: the list is a cache, and may name a rem since moved or deleted.
    if (child?.parent === rem._id) kids.push(child);
  }
  const values: Partial<Record<UserSlot, RichTextInterface>> = {};
  const manyRows: Partial<Record<UserSlot, number>> = {};
  for (const slot of USER_SLOTS) {
    const rows = kids.filter((k) => !!k && isRowOf(k, ids[slot]));
    if (rows.length > 1) manyRows[slot] = rows.length;
    else if (rows.length === 1) values[slot] = rows[0].backText ?? [];
  }
  // A row left out of both lists would pass for an empty property (review F16).
  // RemNote's own reader is asked about each: 0.1 ms apiece.
  for (const slot of USER_SLOTS) {
    if (values[slot] || manyRows[slot]) continue;
    let theirs: unknown;
    try {
      theirs = await rem.getTagPropertyValue(ids[slot]);
    } catch (err) {
      return { ok: false, why: `its ${USER_SLOT_NAME[slot]} property could not be read (${errMsg(err)})` };
    }
    if (Array.isArray(theirs) && theirs.length)
      return { ok: false, why: `RemNote's two reads of its ${USER_SLOT_NAME[slot]} property disagree` };
  }
  return { ok: true, ids, values, manyRows };
}

/**
 * A second read of `slots`, through RemNote's own reader (`getTagPropertyValue`: the first row's value, `[]`
 * with none), which must agree with `readUserSlots`. RemNote drops a child whose read fails without a word,
 * so a row the first read missed would otherwise read as Empty (review of v0.6.4, 2026-12-05). Agreed on all
 * 1,600 papers of Test1. Null when both agree, else why not.
 */
async function confirmRead(
  rem: PluginRem,
  r: Extract<UserSlotsRead, { ok: true }>,
  slots: readonly UserSlot[]
): Promise<string | null> {
  for (const slot of slots) {
    if (r.manyRows[slot]) continue;
    let theirs: unknown;
    try {
      theirs = await rem.getTagPropertyValue(r.ids[slot]);
    } catch (err) {
      return `RemNote's own read of its ${USER_SLOT_NAME[slot]} property failed (${errMsg(err)})`;
    }
    if (JSON.stringify(Array.isArray(theirs) ? theirs : []) !== JSON.stringify(r.values[slot] ?? []))
      return `RemNote's two reads of its ${USER_SLOT_NAME[slot]} property disagree`;
  }
  return null;
}

/** What a reference in Status, Rating or Tags stands for (`readPushRef`); `unknown` says what can't be read. */
export type PushRef = { kind: 'name'; name: string } | { kind: 'blank' } | { kind: 'deleted' } | { kind: 'unknown'; what: string };

/**
 * A reference in Status, Rating or Tags, read as RemNote draws it. A rem RemNote doesn't hand over is asked
 * for once more (R-034: `findOne` sometimes answers nothing for a rem that exists); still missing, it is
 * `deleted` when the reference carries RemNote's deleted marker (`textOfDeletedRem`), else `unknown`. A rem
 * found with an empty name is the blank option RemNote makes for an emptied select — unless there is a text in it, or
 * a reference (a Status option's text points at its Statuses entry): then it reads as `unknown`, never as
 * empty. So does a name that points at a rem RemNote doesn't find: half of it would be another tag (review F2).
 * And so does a rem that RemNote refuses to give (`findOne` throws), twice: until the review of 0.9.0 one such tag ended the
 * whole preview. Names and blanks are kept for the run, a refusal for `REFUSED_MS`.
 */
async function readPushRef(
  plugin: RNPlugin,
  ctx: SyncContext,
  el: { _id: string; textOfDeletedRem?: unknown }
): Promise<PushRef> {
  if (!ctx.pushRefCache) ctx.pushRefCache = new Map();
  const hit = ctx.pushRefCache.get(el._id);
  if (hit) return hit;
  const refused = ctx.pushRefsRefused?.get(el._id);
  if (refused && Date.now() - refused.at < REFUSED_MS) return { kind: 'unknown', what: refused.what };
  let rem: PluginRem | undefined;
  try {
    rem = await findRem(plugin, el._id).catch(async () => {
      await aMomentLater(plugin, [el._id]);
      return findRem(plugin, el._id);
    });
  } catch (err) {
    const what = `${el._id}: ${errMsg(err)}`;
    (ctx.pushRefsRefused ??= new Map()).set(el._id, { at: Date.now(), what });
    return { kind: 'unknown', what };
  }
  if (!rem) return el.textOfDeletedRem ? { kind: 'deleted' } : { kind: 'unknown', what: el._id };
  const read = await readRichText(plugin, rem.text);
  const name = read.text.trim();
  let out: PushRef;
  if (read.missing.length) out = { kind: 'unknown', what: `"${name}", whose name points at ${read.missing.join(' and ')}` };
  else if (name) out = { kind: 'name', name };
  else {
    const says = (Array.isArray(rem.text) ? rem.text : []).some((x) => {
      const { i, text } = (typeof x === 'string' ? { text: x } : x ?? {}) as { i?: string; text?: string };
      return i === 'q' || !!text?.trim();
    });
    out = says ? { kind: 'unknown', what: el._id } : { kind: 'blank' };
  }
  if (out.kind !== 'unknown') ctx.pushRefCache.set(el._id, out);
  return out;
}

/**
 * The Status a value reads as — its text and references' names, trimmed ('' = empty) — or null when that
 * can't be told, with why: a reference that can't be read, one to a rem RemNote marked deleted (RemNote shows it
 * Empty, but which Status it was can't be told), or an element that is neither text nor a reference.
 */
async function statusFromValue(
  plugin: RNPlugin,
  ctx: SyncContext,
  rt: RichTextInterface | undefined
): Promise<{ status: string; why?: undefined } | { status: null; why: string }> {
  let out = '';
  for (const el of rt ?? []) {
    if (typeof el === 'string') {
      out += el;
      continue;
    }
    const e = el as { i?: string; _id?: string; text?: string; textOfDeletedRem?: unknown };
    if (e.i === 'm') {
      out += e.text ?? '';
      continue;
    }
    if (e.i === 'q' && e._id) {
      const ref = await readPushRef(plugin, ctx, e as { _id: string });
      if (ref.kind === 'name') out += ref.name;
      else if (ref.kind !== 'blank')
        return { status: null, why: `it points at a rem RemNote can't read (${ref.kind === 'unknown' ? ref.what : e._id})` };
      continue;
    }
    return { status: null, why: 'it holds something other than text and references' };
  }
  return { status: out.trim() };
}

/**
 * Rating or Tags as tag names, with the references that can't be read. A reference to a tag gives exactly one
 * tag (spaces kept, so "Machine Learning" stays one); typed text is split on whitespace AND commas, as RemNote
 * keeps the ", " between picked tags as text. A reference to a blank option, or to a rem RemNote marked
 * deleted, adds nothing (R-063); what can't be read is told in `unresolved`. `one` (Rating) joins
 * everything into a single tag instead.
 */
async function namesFromValue(
  plugin: RNPlugin,
  ctx: SyncContext,
  rt: RichTextInterface | undefined,
  one: boolean
): Promise<{ names: string[]; unresolved: string[] }> {
  const names: string[] = [];
  const unresolved: string[] = [];
  let joined = '';
  const words = (s: string): void => {
    if (one) joined += s;
    else for (const w of s.split(/[\s,]+/)) if (w.trim()) names.push(w.trim());
  };
  for (const el of rt ?? []) {
    if (typeof el === 'string') {
      words(el);
      continue;
    }
    const e = el as { i?: string; _id?: string; text?: string; textOfDeletedRem?: unknown };
    if (e.i === 'm') {
      words(e.text ?? '');
      continue;
    }
    if (e.i === 'q' && e._id) {
      const ref = await readPushRef(plugin, ctx, e as { _id: string });
      if (ref.kind === 'name') {
        if (one) joined += ref.name;
        else names.push(ref.name.trim());
      } else if (ref.kind === 'unknown') unresolved.push(ref.what);
    }
  }
  if (one && joined.trim()) names.push(joined.trim());
  return { names, unresolved };
}

/**
 * Whether a doc's Status is EMPTY, or `null` when that can't be told right now. Empty means no Status
 * row (RemNote shows Empty), a row holding only whitespace, or a reference to the blank option RemNote makes
 * when a select property is set to nothing (checked 2026-11-06) — and RemNote's own reader agrees. A
 * reference RemNote can't read, one it marked deleted, an option whose own reference reads as nothing
 * (review finding 9), and a failed read are NOT taken for empty (R-034). `read` passes a `readUserSlots`
 * answer already in hand.
 */
export async function statusIsEmpty(
  plugin: RNPlugin,
  ctx: SyncContext,
  rem: PluginRem,
  read?: UserSlotsRead
): Promise<boolean | null> {
  try {
    const r = read ?? (await readUserSlots(plugin, ctx, rem));
    if (!r.ok || r.manyRows[SLOTS.status]) return null;
    const { status } = await statusFromValue(plugin, ctx, r.values[SLOTS.status]);
    if (status === null) return null;
    if (status) return false;
    // Empty as read here: RemNote's own reader must agree, or a fill would write over a row this read missed.
    return (await confirmRead(rem, r, [SLOTS.status])) ? null : true;
  } catch {
    return null;
  }
}

/**
 * Fill the Status slot with DEFAULT_STATUS — but ONLY when it is empty: a Status the user set is
 * never replaced (R-006). A Status that can't be told (one retry) is left alone. Returns what happened
 * and the Status now on the doc ('' when unread), which create/adopt send to Zotero as a tag.
 */
export async function fillEmptyStatus(
  plugin: RNPlugin,
  ctx: SyncContext,
  rem: PluginRem,
  log?: SyncLog
): Promise<{ outcome: 'filled' | 'kept' | 'unread'; status: string }> {
  let read = await readUserSlots(plugin, ctx, rem);
  let empty = await statusIsEmpty(plugin, ctx, rem, read);
  if (empty === null) {
    await new Promise<void>((r) => setTimeout(r, 250));
    read = await readUserSlots(plugin, ctx, rem);
    empty = await statusIsEmpty(plugin, ctx, rem, read);
  }
  if (empty === null) {
    const why = !read.ok
      ? read.why
      : manyRowsWhy(read, [SLOTS.status]) ||
        ((await statusFromValue(plugin, ctx, read.values[SLOTS.status])).why ?? "RemNote's two reads of it disagree");
    log?.log('apply', `  Status left as it is — the Status of rem ${rem._id} could not be told: ${why}.`);
    return { outcome: 'unread', status: '' };
  }
  if (!empty) {
    const status = read.ok ? (await statusFromValue(plugin, ctx, read.values[SLOTS.status])).status ?? '' : '';
    return { outcome: 'kept', status };
  }
  const stRem = await ensureRefRem(plugin, ctx, HIERARCHY.statuses, DEFAULT_STATUS);
  await rem.setPowerupProperty(ZOTERO_ITEM_POWERUP, SLOTS.status, await plugin.richText.rem(stRem._id).value());
  return { outcome: 'filled', status: DEFAULT_STATUS };
}

/**
 * Write metadata slots onto an item doc. Reference rems are created before their slot value.
 * Shared by the create/adopt path (every field) and the update path (the selected fields only).
 * Status is only ever filled when empty (`fillEmptyStatus`); the result says whether it was, and
 * which Status the doc now has ('' when Status wasn't among the fields or couldn't be read).
 */
export async function writeItemSlots(
  plugin: RNPlugin,
  ctx: SyncContext,
  rem: PluginRem,
  meta: NormalizedMeta,
  opts: WriteFieldOpts,
  log?: SyncLog
): Promise<{ status: string; statusFilled: boolean }> {
  const want = (f: UpdatableField): boolean => !opts.fields || opts.fields.has(f);
  const P = ZOTERO_ITEM_POWERUP;

  if (want('title')) {
    await rem.setPowerupProperty(P, SLOTS.title, [meta.title]);
  }
  if (want('type')) {
    const typeRem = await ensureRefRem(plugin, ctx, HIERARCHY.types, meta.typeLabel);
    await rem.setPowerupProperty(P, SLOTS.type, await plugin.richText.rem(typeRem._id).value());
  }
  if (want('authors')) {
    if (meta.authors.length === 0) {
      await rem.setPowerupProperty(P, SLOTS.authors, []);
    } else {
      const parts: { remId: string; suffix?: string }[] = [];
      for (const a of meta.authors) {
        const aRem = await ensureRefRem(plugin, ctx, HIERARCHY.authors, a.name);
        parts.push({ remId: aRem._id, suffix: a.role ? ` (${a.role})` : undefined });
      }
      await rem.setPowerupProperty(P, SLOTS.authors, await buildRefsRichText(plugin, parts, ' '));
    }
  }
  if (want('publication')) {
    if (!meta.publication) {
      await rem.setPowerupProperty(P, SLOTS.publication, []);
    } else {
      const pubRem = await ensureRefRem(plugin, ctx, HIERARCHY.publications, meta.publication);
      await rem.setPowerupProperty(P, SLOTS.publication, await plugin.richText.rem(pubRem._id).value());
    }
  }
  if (want('link')) {
    if (!meta.link) {
      await rem.setPowerupProperty(P, SLOTS.link, []);
    } else {
      // A Remnote "link rem" renders as a real clickable hyperlink when referenced.
      const linkRem = isWebAddress(meta.link) ? await plugin.rem.createLinkRem(meta.link, false) : undefined;
      await rem.setPowerupProperty(
        P,
        SLOTS.link,
        linkRem ? await plugin.richText.rem(linkRem._id).value() : [meta.link]
      );
    }
  }
  if (want('doi')) {
    if (!meta.doi) {
      await rem.setPowerupProperty(P, SLOTS.doi, []);
    } else {
      // A link rem (like the Link(s) slot) renders as a real clickable hyperlink. Its display
      // text is overridden to the BARE DOI so the property reads `10.x/...` (machine-readable
      // identity, used later to find related papers) but clicking it opens https://doi.org/<doi>.
      const doiRem = await plugin.rem.createLinkRem(doiUrl(meta.doi), false);
      if (doiRem) {
        await doiRem.setText([meta.doi]);
        await rem.setPowerupProperty(P, SLOTS.doi, await plugin.richText.rem(doiRem._id).value());
      } else {
        await rem.setPowerupProperty(P, SLOTS.doi, [meta.doi]);
      }
    }
  }
  // "Date" and "Date Added": a nested reference path Year-Month-Day (e.g. ‹2026›-‹07›-‹01›), each under its
  // own document, so each part links to every item published, or added, in that year / month / day.
  const writeDate = async (slot: string, docName: string, parts: string[]): Promise<void> => {
    const rems = await ensureDatePathRems(plugin, ctx, docName, parts);
    await rem.setPowerupProperty(P, slot, await buildDateRichText(plugin, rems));
  };
  if (want('year')) await writeDate(SLOTS.year, HIERARCHY.dates, meta.dateParts);
  if (want('dateAdded')) await writeDate(SLOTS.dateAdded, HIERARCHY.datesAdded, dayParts(meta.dateAdded));
  if (want('collections')) {
    const unknown = unknownCollections(ctx, meta);
    if (unknown.length) {
      log?.log('apply', `  collections of ${meta.title || rem._id} not written — Zotero's list doesn't name ${unknown.join(', ')}.`);
    } else if (meta.collectionKeys.length === 0) {
      await rem.setPowerupProperty(P, SLOTS.collections, []);
    } else {
      await ensureCollectionsTree(plugin, ctx, log);
      await rem.setPowerupProperty(
        P,
        SLOTS.collections,
        await buildCollectionsRichText(plugin, ctx, meta.collectionKeys)
      );
    }
  }
  if (want('status')) {
    const { outcome, status } = await fillEmptyStatus(plugin, ctx, rem, log);
    return { status, statusFilled: outcome === 'filled' };
  }
  return { status: '', statusFilled: false };
}

// ───────────────────────── Metadata: update detection (diff) ─────────────────────────

/**
 * A reference's name, and the rems missing in it (`readRichText`); null when its target can't be found right now.
 * Only a whole name is cached for the run, so a later lookup can still succeed. A failing `findOne` throws through.
 */
async function readRefName(plugin: RNPlugin, ctx: SyncContext, id: string): Promise<TextRead | null> {
  const cached = ctx.refNameCache.get(id);
  if (cached !== undefined) return { text: cached, missing: [] };
  const r = await plugin.rem.findOne(id);
  if (!r) return null;
  ctx.refParentCache.set(id, r.parent);
  const { text, missing } = await readRichText(plugin, r.text);
  if (!missing.length) ctx.refNameCache.set(id, text.trim());
  return { text: text.trim(), missing };
}

/**
 * Resolve a reference rem id to its name as it reads; one whose target can't be found reads as '' (that is how
 * dangling refs show). An entry whose own name points at a rem that is gone isn't dangling: counted as such, a row
 * for each of its papers came back at every sync (FX-02).
 */
async function resolveRefName(plugin: RNPlugin, ctx: SyncContext, id: string): Promise<string> {
  return (await readRefName(plugin, ctx, id))?.text ?? '';
}

/**
 * Read a slot as RichText, preserving reference elements (undefined if unset/error). For a VISIBLE slot
 * RemNote answers the property row only while a running plugin has registered Zotero Item — Remzot itself
 * — and its stale inline copy otherwise (R-064). Status, Rating and Tags go through `readUserSlots` instead.
 */
async function getSlotRichText(rem: PluginRem, slot: string): Promise<RichTextInterface | undefined> {
  try {
    return await rem.getPowerupPropertyAsRichText(ZOTERO_ITEM_POWERUP, slot);
  } catch {
    return undefined;
  }
}

/** Flatten a slot's RichText to a comparable string: references → their names, text as-is. */
async function slotToComparable(
  plugin: RNPlugin,
  ctx: SyncContext,
  rt: RichTextInterface | undefined
): Promise<string> {
  if (!rt) return '';
  let out = '';
  for (const el of rt) {
    if (typeof el === 'string') out += el;
    else if (el && (el as { i?: string }).i === 'q')
      out += await resolveRefName(plugin, ctx, (el as { _id: string })._id);
    else if (el && (el as { i?: string }).i === 'm') out += (el as { text?: string }).text ?? '';
    else out += '\n'; // newline / other element our writer never emits
  }
  return out.trim();
}

/**
 * A web address as RemNote titles its page: without the scheme, "www." and a slash at the end, "-" shown as a space
 * (`example.org/zottest a` for `https://example.org/zottest-a`). An address holds no spaces, so two that differ
 * in more than that have different titles. (Until 2026-12-25 everything but letters and digits was dropped, which
 * hid real changes: review F24.)
 */
const linkTitle = (url: string): string =>
  url
    .trim()
    .replace(/^https?:\/\//i, '')
    .replace(/^www\./i, '')
    .replace(/\/+$/, '')
    .replace(/[-\s]+/g, ' ')
    .trim();

/** The same web address, also when one of them was written out by a browser (`new URL`). */
const sameAddress = (a: string, b: string): boolean => {
  if (a.trim() === b.trim()) return true;
  try {
    return new URL(a.trim()).href === new URL(b.trim()).href;
  } catch {
    return false;
  }
};

/**
 * True if a Link slot's link page stands for `url`, whatever title RemNote gave the page: a site's own title, or a
 * PDF's file name, says nothing of the address.
 */
async function linksTo(plugin: RNPlugin, rt: RichTextInterface | undefined, url: string): Promise<boolean> {
  const ref = (rt ?? []).find((el) => typeof el !== 'string' && (el as { i?: string }).i === 'q') as { _id: string } | undefined;
  if (!ref || !url) return false;
  try {
    const page = await plugin.rem.findOne(ref._id);
    for (const powerup of [LINK_POWERUP, FILE_POWERUP])
      if (page && (await page.hasPowerup(powerup)))
        return sameAddress((await page.getPowerupProperty(powerup, 'URL')) ?? '', url);
  } catch {
    // Not told: the change is shown, and applying it writes the same link again.
  }
  return false;
}

/** True if the rich text contains at least one rem-reference element (`{i:'q'}`). */
const hasRefElement = (rt: RichTextInterface | undefined): boolean =>
  (rt ?? []).some((el) => typeof el !== 'string' && (el as { i?: string }).i === 'q');

/**
 * True if any reference element in the given slots no longer resolves to a named rem — a
 * "dangling" ref (left behind e.g. by RemNote's native merge, an interrupted cross-device sync,
 * or a deleted lookup rem; renders as "Loading" in the property panel). Docs flagged here are
 * re-diffed, and applying the resulting field rows rewrites the slots against live lookup rems.
 */
async function hasDanglingRef(
  plugin: RNPlugin,
  ctx: SyncContext,
  rem: PluginRem,
  slots: string[]
): Promise<boolean> {
  for (const slot of slots) {
    const rt = await getSlotRichText(rem, slot);
    if (!rt) continue;
    for (const el of rt) {
      if (typeof el === 'string') continue;
      const obj = el as { i?: string; _id?: string };
      if (obj.i === 'q' && obj._id && (await resolveRefName(plugin, ctx, obj._id)) === '')
        return true;
    }
  }
  return false;
}

/** Compact a comparable string for one-line UI display. */
const displayValue = (s: string): string => {
  const one = s.replace(/\n/g, ', ').trim();
  if (!one) return '(empty)';
  return one.length > 80 ? one.slice(0, 79) + '…' : one;
};

/** Whether a Date Added value is a path under that document: a year, its month and that month's day, in order. */
async function isAddedPath(plugin: RNPlugin, ctx: SyncContext, rt: RichTextInterface | undefined): Promise<boolean> {
  const ids = (rt ?? []).flatMap((el) => (typeof el !== 'string' && (el as { i?: string }).i === 'q' ? [(el as { _id: string })._id] : []));
  if (ids.length !== 3) return false;
  for (const id of ids) await readRefName(plugin, ctx, id); // also notes what each is under
  const under = ids.map((id) => ctx.refParentCache.get(id));
  return under[2] === ids[1] && under[1] === ids[0] && !!under[0] && (await resolveRefName(plugin, ctx, under[0])) === HIERARCHY.datesAdded;
}

/**
 * The change that sets a doc's Date Added right (R-071), or undefined when it already holds the item's day —
 * in this time zone or another (`isDayOf`) — or Zotero gives no timestamp. A slot never set, or pointing at a
 * deleted date rem, holds no such day; nor does typed text, or a path under another document (review F37).
 */
async function dateAddedChange(
  plugin: RNPlugin,
  ctx: SyncContext,
  rem: PluginRem,
  timestamp: string
): Promise<FieldChange | undefined> {
  const to = dayParts(timestamp).join('-');
  if (!to) return undefined;
  const rt = await getSlotRichText(rem, SLOTS.dateAdded);
  const from = await slotToComparable(plugin, ctx, rt);
  if (isDayOf(from, timestamp) && (await isAddedPath(plugin, ctx, rt))) return undefined;
  return { field: 'dateAdded', fromDisplay: displayValue(from), toDisplay: to };
}

/**
 * Compare an existing item doc's current slot values against freshly-computed metadata.
 * Only the Zotero-derived (updatable) fields are compared. Authors are order-sensitive;
 * collections are compared as a set. A pre-feature doc (empty slots) yields `(empty) → value`.
 */
export async function diffItem(
  plugin: RNPlugin,
  ctx: SyncContext,
  rem: PluginRem,
  meta: NormalizedMeta
): Promise<FieldChange[]> {
  const changes: FieldChange[] = [];
  const compare = async (field: UpdatableField, slot: string, to: string): Promise<void> => {
    const from = await slotToComparable(plugin, ctx, await getSlotRichText(rem, slot));
    if (from !== to) changes.push({ field, fromDisplay: displayValue(from), toDisplay: displayValue(to) });
  };

  await compare('title', SLOTS.title, meta.title);
  await compare('type', SLOTS.type, meta.typeLabel);
  await compare(
    'authors',
    SLOTS.authors,
    meta.authors.map((a) => (a.role ? `${a.name} (${a.role})` : a.name)).join(' ')
  );
  await compare('publication', SLOTS.publication, meta.publication);
  // Link: the text RemNote made of the address says enough; when the page has a title of its own, its address does.
  {
    const rt = await getSlotRichText(rem, SLOTS.link);
    const from = await slotToComparable(plugin, ctx, rt);
    if (linkTitle(from) !== linkTitle(meta.link) && !(await linksTo(plugin, rt, meta.link)))
      changes.push({ field: 'link', fromDisplay: displayValue(from), toDisplay: displayValue(meta.link) });
  }
  // DOI: the value is stored as a reference to a link rem whose text is the bare DOI (clickable
  // → https://doi.org/<doi>), so the text comparison resolves to the bare DOI on both sides.
  // ALSO re-stage when the stored value is pre-hyperlink plain text (no reference element), so
  // docs synced before the clickable-DOI format upgrade to it (one-time migration).
  {
    const rt = await getSlotRichText(rem, SLOTS.doi);
    const from = await slotToComparable(plugin, ctx, rt);
    if (from !== meta.doi || (!!meta.doi && !hasRefElement(rt)))
      changes.push({ field: 'doi', fromDisplay: displayValue(from), toDisplay: displayValue(meta.doi) });
  }
  // "Date": compare the Year-Month-Day reference path (refs flatten to their names joined by "-").
  await compare('year', SLOTS.year, meta.dateParts.join('-'));
  const added = await dateAddedChange(plugin, ctx, rem, meta.dateAdded);
  if (added) changes.push(added);
  const collections = await collectionsChange(plugin, ctx, rem, meta);
  if (collections) changes.push(collections);

  return changes;
}

/**
 * The change that sets a doc's Collections right, or undefined when it shows the item's paths — or when Zotero's
 * list doesn't name one of the item's collections, so what it should show can't be told (review F1). Also asked
 * when nothing else of the item changed: renaming or moving a collection doesn't move its items' versions.
 */
async function collectionsChange(
  plugin: RNPlugin,
  ctx: SyncContext,
  rem: PluginRem,
  meta: Pick<NormalizedMeta, 'collectionKeys'>
): Promise<FieldChange | undefined> {
  if (unknownCollections(ctx, meta).length) return undefined;
  const from = await slotToComparable(plugin, ctx, await getSlotRichText(rem, SLOTS.collections));
  const to = collectionsText(ctx, meta.collectionKeys);
  if (nameKey(from) === nameKey(to)) return undefined;
  return { field: 'collections', fromDisplay: displayValue(from), toDisplay: displayValue(to) };
}

/**
 * A tag as Zotero keeps it, or one that it writes otherwise would be offered again at every sync: its server makes a
 * space of a control character and takes the spaces off both ends, and its app writes an accented letter as one
 * character. Upper and lower case, and all else, stay as they were sent (tried live, and read in its app, 2026-12-28).
 */
const asZoteroTag = (tag: string): string => asKept(tag).normalize().trim();

/** Those of `tags` that `others` hasn't got: each once, as Zotero keeps it. */
export const tagsNotIn = (others: string[], tags: string[]): string[] => {
  const there = new Set(others.map(asZoteroTag));
  return [...new Set(tags.map(asZoteroTag))].filter((t) => t && !there.has(t));
};

/** Whether two lists name the same tags, in whatever order. */
export const sameTags = (a: string[], b: string[]): boolean => !tagsNotIn(a, b).length && !tagsNotIn(b, a).length;

/**
 * The tag set to send, from the raw values: each as Zotero keeps it, duplicates removed (first occurrence wins), and
 * NEVER an empty tag or one made only of commas and spaces (R-063) — a reference to a deleted rem reads
 * as '', and RemNote keeps the ", " between picked tags as text.
 */
export function cleanTagSet(raw: string[]): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const t of raw) {
    const tag = asZoteroTag(t);
    if (!tag.replace(/[\s,]+/g, '') || seen.has(tag)) continue;
    seen.add(tag);
    out.push(tag);
  }
  return out;
}

/**
 * The tag set a push would send, or why it can't be told. `unresolved`: references in Rating or Tags RemNote
 * can't read (see `unresolvedHold`). `withoutFill`: the set without the Status the run is about to fill, for
 * an Apply where that fill isn't made. `readFailed`: the properties themselves didn't come back (not a
 * property with two rows, nor an unreadable Status) — what the run's guard counts.
 */
export type PushTags =
  | { ok: true; tags: string[]; unresolved: string[]; withoutFill?: string[] }
  | { ok: false; why: string; readFailed?: boolean };

/**
 * Build the exact Zotero tag set of an item from its page's three user-owned properties,
 * read from their rows (`readUserSlots`, R-064): Status (the referenced status name → one tag),
 * Rating (→ one tag), and Tags (one tag per picked reference — multi-word tags stay intact; typed text
 * is split on whitespace and commas; `namesFromValue`). Cleaned by `cleanTagSet`.
 * This is what gets written back to Zotero, replacing the item's tags exactly — so when the rows can't
 * be read, when RemNote's own reader disagrees with them (`confirmRead`), when a property has two rows, or
 * when the Status can't be told, the answer is `ok: false`, never a smaller set.
 * `statusIfEmpty` stands in for a Status the same run is about to fill (R-006), so the pushed tag
 * set already carries it. `read` passes a `readUserSlots` answer already in hand. With `zoteroTags`,
 * RemNote's own reader is only asked when the set isn't these: a sync compares every paper.
 */
export async function computePushTags(
  plugin: RNPlugin,
  ctx: SyncContext,
  rem: PluginRem,
  statusIfEmpty?: string,
  read?: UserSlotsRead,
  zoteroTags?: string[]
): Promise<PushTags> {
  const r = read ?? (await readUserSlots(plugin, ctx, rem));
  if (!r.ok) return { ok: false, why: r.why, readFailed: true };
  const many = manyRowsWhy(r, USER_SLOTS);
  if (many) return { ok: false, why: many };
  const { status, why } = await statusFromValue(plugin, ctx, r.values[SLOTS.status]);
  const rating = await namesFromValue(plugin, ctx, r.values[SLOTS.rating], true);
  const tags = await namesFromValue(plugin, ctx, r.values[SLOTS.tags], false);
  const rest = [...rating.names, ...tags.names];
  const filled = !status && statusIfEmpty ? statusIfEmpty : '';
  const set = cleanTagSet([status || filled, ...rest]);
  if (status === null || !zoteroTags || !sameTags(set, zoteroTags)) {
    const disagree = await confirmRead(rem, r, USER_SLOTS);
    if (disagree) return { ok: false, why: disagree, readFailed: true };
  }
  if (status === null) return { ok: false, why: `its Status can't be told: ${why}` };
  return {
    ok: true,
    tags: set,
    unresolved: [...rating.unresolved, ...tags.unresolved],
    ...(filled ? { withoutFill: cleanTagSet(rest) } : {}),
  };
}

/**
 * Hold back a push whose Rating or Tags hold a reference RemNote can't read (neither found nor marked
 * deleted) when it would take a tag out of Zotero: that tag may be the one the reference stands for
 * (review of v0.6.4, finding 2). A push that only adds tags goes ahead, and a reference RemNote marked
 * deleted still drops (R-063). Null when the push may go, else why not.
 */
export function unresolvedHold(push: Extract<PushTags, { ok: true }>, zoteroTags: string[]): string | null {
  if (!push.unresolved.length) return null;
  const removed = tagsNotIn(push.tags, zoteroTags);
  if (!removed.length) return null;
  return `its Rating or Tags hold ${push.unresolved.length} reference(s) RemNote can't read (${push.unresolved.join(', ')}), and the push would remove ${removed.join(', ')} from Zotero`;
}

/** A page whose tags a sync compares: what `readUserSlots` gave for it, and whether this run fills its empty Status. */
interface TaggedPage {
  page: PluginRem;
  name: string;
  item: ZoteroItem;
  user: UserSlotsRead;
  statusEmpty: boolean;
}

/**
 * Of the tags that a push would take off a paper, those that another page of it has, or may have: they would leave Zotero before
 * the user has said what becomes of that page (JX-14). A tag that can't be read there may be any of them (MX-09).
 */
async function tagsBeside(
  plugin: RNPlugin,
  ctx: SyncContext,
  removes: string[],
  others: PluginRem[]
): Promise<Pick<PushEntry, 'beside' | 'besideMay'>> {
  const has = new Set<string>();
  const may = new Set<string>();
  for (const other of removes.length ? others : []) {
    const theirs = await computePushTags(plugin, ctx, other);
    for (const tag of removes) {
      if (theirs.ok && !tagsNotIn(theirs.tags, [tag]).length) has.add(tag);
      else if (!theirs.ok || theirs.unresolved.length) may.add(tag);
    }
  }
  const beside = removes.filter((tag) => has.has(tag) || may.has(tag));
  if (!beside.length) return {};
  return { beside, ...(beside.some((tag) => !has.has(tag)) ? { besideMay: true } : {}) };
}

/**
 * The Status, Rating and Tags of every paper beside the tags it has in Zotero (mo, 2026-12-28; R-024). Remnote is the
 * master, so a difference is offered as a push that says which tags it adds and which it takes away. No date is asked:
 * what one sync misses, the next one sees. Until 0.9.0 only papers edited since the last sync were looked at, and an
 * edit that no date showed was never sent (a tag's new name, a rating that couldn't be read at the time).
 *
 * A paper whose properties can't be read can't be told either way: it is held back, never passed over in silence and
 * never sent a smaller set, since a push replaces the item's tags exactly (R-064). So is one whose push might take away
 * the tag that an unreadable reference stands for. `second`: the other pages of a paper that has several, by its key.
 */
async function compareTags(
  plugin: RNPlugin,
  ctx: SyncContext,
  papers: TaggedPage[],
  second: ReadonlyMap<string, PluginRem[]>,
  log?: SyncLog
): Promise<Pick<SyncPlan, 'toPushTags' | 'tagPushesHeldBack' | 'tagsUnread' | 'tagPushesRemoving' | 'tagPushesSuspect' | 'tagLossSuspect'>> {
  // What the values point at, asked for at once: one by one, each tag whose bullet is gone would cost a wait of its own.
  const values = papers.flatMap(({ user }) => (user.ok ? Object.values(user.values).flat() : []));
  const ids = [...new Set(values.flatMap((el) => (typeof el === 'string' ? [] : (el as { _id?: string })._id ?? [])))];
  const there = new Set((await plugin.rem.findMany(ids).catch(() => []))?.map((rem) => rem?._id));
  await aMomentLater(plugin, ids.filter((id) => !there.has(id)));

  const toPushTags: PushEntry[] = [];
  let held = 0;
  let readsFailed = 0;
  let tagsUnread = 0;
  const tell = (of: number, cap: number, line: string): void => {
    if (of <= cap) log?.log('plan', `  PUSH   ${line}`);
  };
  for (const { page, name, item, user, statusEmpty } of papers) {
    const shown = `"${name || '(untitled)'}"`;
    const zoteroTags = [...new Set((item.data.tags ?? []).map((t) => t.tag))];
    const fill = statusEmpty ? DEFAULT_STATUS : undefined;
    let push = await computePushTags(plugin, ctx, page, fill, user, zoteroTags);
    // Read anew if that didn't work: the page may have been edited since, while the notes were compared.
    if (!push.ok && push.readFailed) push = await computePushTags(plugin, ctx, page, fill, undefined, zoteroTags);
    const heldWhy = push.ok ? unresolvedHold(push, zoteroTags) : push.why;
    if (!push.ok || heldWhy) {
      if (!push.ok && push.readFailed) readsFailed += 1;
      tell(++held, HELD_LOG_CAP, `${shown} held back — ${heldWhy} (id=${page._id}).`);
      continue;
    }
    const adds = tagsNotIn(zoteroTags, push.tags);
    const removes = tagsNotIn(push.tags, zoteroTags);
    const unread = push.unresolved.length;
    // Nothing but the Status that this run fills: that takes its tag along by itself.
    const onlyFill = !!push.withoutFill && sameTags(push.withoutFill, zoteroTags);
    if ((adds.length || removes.length) && !onlyFill) {
      const waits = await tagsBeside(plugin, ctx, removes, second.get(item.key) ?? []);
      toPushTags.push({
        id: `p:${page._id}`,
        name,
        rem: page,
        itemKey: item.key,
        itemVersion: item.version,
        tags: push.tags,
        zoteroTags,
        adds,
        removes,
        ...(push.withoutFill ? { withoutFill: push.withoutFill } : {}),
        ...(unread ? { unread } : {}),
        ...waits,
      });
      const what = [adds.length && `adds ${adds.join(', ')}`, removes.length && `removes ${removes.join(', ')}`].filter(Boolean).join('; ');
      const without = unread ? `; without ${push.unresolved.join(', ')}, which RemNote can't read` : '';
      const left = waits.beside ? `; left unticked: ${besideWhy(waits)}` : '';
      tell(toPushTags.length, LOG_LIST_CAP, `${shown} — ${what}${without} → Zotero tags [${push.tags.join(', ')}]${left}.`);
    } else if (unread) {
      tell(++tagsUnread, HELD_LOG_CAP, `${shown} — its tags match Zotero's but for ${push.unresolved.join(', ')}, which RemNote can't read (id=${page._id}).`);
    }
  }

  const removing = toPushTags.filter((p) => p.removes.length).length;
  // (The Status that this run fills is none of the paper's own tags: with no row loaded, that is all a paper would get.)
  const losing = toPushTags.filter((p) => !tagsNotIn(p.zoteroTags, p.withoutFill ?? p.tags).length).length;
  log?.log(
    'plan',
    `Tags compared with Zotero's: ${papers.length} paper(s). To push: ${toPushTags.length} (${removing} take a tag away, ${losing} of them add none); held back: ${held} (${readsFailed} not read); with a tag RemNote can't read: ${tagsUnread}. No more than ${LOG_LIST_CAP} and ${HELD_LOG_CAP} of each are listed.`
  );
  if (held)
    log?.log('plan', `${held} paper(s)' tags not compared with Zotero's — their Status, Rating or Tags could not be read or told (R-064); the next sync looks at them again.`);
  const tagPushesSuspect = readsFailed >= TAG_READS_SUSPECT;
  if (tagPushesSuspect)
    log?.log('plan', `SAFETY GUARD: ${readsFailed} paper(s)' Status, Rating and Tags didn't come back this run — tag pushes look unreliable and are left unticked. Wait a minute and run Get from Zotero again.`);
  // (In a small library, most of those that have tags there: review S-11.)
  const withTags = papers.filter(({ item }) => item.data.tags?.length).length;
  const tagLossSuspect = losing >= MASS_TAG_LOSS_MIN || (losing >= SMALL_TAG_LOSS_MIN && losing * 2 > withTags) ? losing : 0;
  if (tagLossSuspect)
    log?.log('plan', `SAFETY GUARD: ${losing} papers would lose tags in Zotero and get none from RemNote, which may not have loaded them, so each push that takes a tag away is left unticked, and each Status to be filled.`);
  return { toPushTags, tagPushesHeldBack: held, tagsUnread, tagPushesRemoving: removing, tagPushesSuspect, tagLossSuspect };
}

/**
 * Compute the changes needed to make `Zotero / Items` mirror the Zotero library.
 *
 * Identity is the **Zotero key** only:
 *   - A Zotero item is **created** if no existing document carries its key.
 *   - A child of Items is **deleted** if it has no stored key, or its stored key is no
 *     longer present in Zotero.
 *   - Exception: Remnote's own internal rems (powerup machinery, slots, property rems —
 *     see `isStructuralRem`) are **skipped**. `getChildrenRem()` returns these hidden rems
 *     even though they never render as a visible bullet, and they aren't user content.
 *
 * Safety: if the Zotero fetch returns zero items (likely an error rather than a truly
 * empty library), deletions are suppressed so a transient failure can't wipe the tree.
 */
/** One same-name duplicate lookup rem that a fold would merge into the oldest copy. */
export interface LookupDuplicate {
  /** Stable id, `ld:<duplicate remId>`. */
  id: string;
  /** Where it sits: a top-level doc name, or `Authors`, `Collections/General`, … */
  docName: string;
  name: string;
  canonical: PluginRem;
  duplicate: PluginRem;
  /** Non-structural children of the duplicate that a fold moves under the canonical rem, and their ids. */
  childCount: number;
  childIds: string[];
  /** Rems whose references a fold re-points from the duplicate to the canonical rem. */
  referenceCount: number;
}

/** A bullet of a lookup document, and those under it that Remzot knows (months and days, subcollections). */
interface LookupEntry {
  docName: string;
  /** ["Laaksonen, K."], ["2019", "03"], ["General", "Defects"] */
  path: string[];
  rem: PluginRem;
  under: LookupEntry[];
}

/** An author, journal, date … that nothing uses any more: offered for deletion, unticked (mo, 2026-12-29; R-087). */
export interface UnusedEntry {
  /** Stable id, `un:<remId>`. */
  id: string;
  docName: string;
  /** As it reads: "Laaksonen, K", "2019-03", "General/Defects". */
  name: string;
  /** How many go with it: a month's days, a collection's subcollections, all unused as well. */
  under: number;
  entry: LookupEntry;
}

/** What a date document holds, level by level: years, a year's months, a month's days. The rest is the user's. */
const DATE_PART = [/^\d{4}$/, /^\d{2}$/, /^\d{2}$/];

/**
 * Whether a duplicate is more than a name with references to it: it has a back text, or a tag, that the copy to
 * keep hasn't got. Folding would lose those, so such a one is left for the user (review F5).
 */
async function holdsMore(duplicate: PluginRem, canonical: PluginRem): Promise<boolean> {
  if (duplicate.backText?.length && JSON.stringify(duplicate.backText) !== JSON.stringify(canonical.backText)) return true;
  const kept = new Set((await canonical.getTagRems()).map((t) => t._id));
  return (await duplicate.getTagRems()).some((t) => !kept.has(t._id));
}

/** The duplicate's children that a fold moves; powerup machinery stays and dies with the dup. */
async function movableChildren(rem: PluginRem): Promise<PluginRem[]> {
  const out: PluginRem[] = [];
  for (const child of await rem.getChildrenRem()) {
    if (await isStructuralRem(child)) continue;
    out.push(child);
  }
  return out;
}

/**
 * Items and the lookup documents under the Zotero root, by their current name, oldest first. One still under
 * the name an earlier version gave it counts among them (R-071; `isOldLookupDoc`). Anything else under the root
 * is the user's.
 */
async function lookupDocs(plugin: RNPlugin): Promise<Map<string, PluginRem[]>> {
  const docs = new Map<string, PluginRem[]>();
  const root = await findRoot(plugin);
  if (!root) return docs;
  const current = new Map<string, string>();
  for (const name of Object.values(HIERARCHY)) {
    if (name === HIERARCHY.root) continue;
    current.set(name, name);
    const old = OLD_DOC_NAMES[name];
    if (old) current.set(old, name);
  }
  for (const child of await root.getChildrenRem()) {
    const title = await remName(plugin, child);
    const name = current.get(title);
    if (!name || (await isStructuralRem(child)) || (title !== name && !(await isOldLookupDoc(plugin, child)))) continue;
    docs.set(name, [...(docs.get(name) ?? []), child]);
  }
  for (const rems of docs.values()) rems.sort(byAge);
  return docs;
}

/** The documents to rename: the copy a sync keeps (the oldest), when it still has its old name. */
async function docRenames(plugin: RNPlugin, docs: Map<string, PluginRem[]>): Promise<DocRename[]> {
  const out: DocRename[] = [];
  for (const [to, [rem]] of docs) {
    const from = await remName(plugin, rem);
    if (from !== to) out.push({ id: `rn:${rem._id}`, rem, from, to });
  }
  return out;
}

/**
 * Find same-name duplicate lookup rems. READ-ONLY — it reports what a fold WOULD do; nothing is
 * moved, rewritten or removed here. (Until 2026-09-05 this pass MUTATED the KB during the preview —
 * reparenting, rewriting references and deleting rems on "Get from Zotero", with no row and no tick.
 * The contract now: `computeSyncPlan` writes NOTHING to the KB; `applySyncPlan` writes only ticked
 * rows, and `foldLookupDuplicate` below is the apply-time half.)
 *
 * Why duplicates exist: cross-device sync races — machine B syncs before machine A's lookup rems
 * arrive, `findByName` misses, B creates its own copy, and RemNote's sync then keeps BOTH; duplicated
 * parents (two "Archive"s) subsequently breed duplicated children. The OLDEST of each name is the one
 * kept (the same rule `oldestChildByName` uses, so all clients converge). Covers:
 *   1. the top-level docs themselves (Items + the lookup docs — `docs`, from `lookupDocs`),
 *   2. each lookup doc's entries, recursively for the nested Collections and date trees.
 * Same-name children that only become siblings AFTER a parent fold surface on the next preview.
 * Left out: what the user put there — in a date tree, anything that isn't a date part — a copy that holds more
 * than its name (`holdsMore`), and a rem whose name can't be read whole. All the entries gone through are handed
 * over too, for `findUnused`.
 */
async function findLookupDuplicates(
  plugin: RNPlugin,
  docs: Map<string, PluginRem[]>,
  log?: SyncLog
): Promise<{ toFold: LookupDuplicate[]; left: number; entries: LookupEntry[] }> {
  const out: LookupDuplicate[] = [];
  const entries: LookupEntry[] = [];
  let left = 0;

  const groupByName = async (parent: PluginRem, only?: RegExp): Promise<Map<string, PluginRem[]>> => {
    const groups = new Map<string, PluginRem[]>();
    for (const child of await parent.getChildrenRem()) {
      if (await isStructuralRem(child)) continue;
      const name = (await wholeRichText(plugin, child.text))?.trim();
      if (!name || (only && !only.test(name))) continue;
      const g = groups.get(name);
      if (g) g.push(child);
      else groups.set(name, [child]);
    }
    return groups;
  };

  const collect = async (groups: Map<string, PluginRem[]>, docName: string): Promise<void> => {
    for (const rems of groups.values()) {
      if (rems.length < 2) continue;
      rems.sort(byAge);
      for (let i = 1; i < rems.length; i++) {
        const duplicate = rems[i];
        const name = await remName(plugin, duplicate); // a document under its old name is shown by that name
        // A fold points links at the copy that stays, but not tags and portals (review S-12).
        const used = await holders(plugin, duplicate, 'links').catch(() => undefined);
        if (!used || used.length || (await holdsMore(duplicate, rems[0]))) {
          const why = used?.length ? 'is a tag of something, or shown in a portal' : used ? 'has a back or tags of its own' : "is one RemNote doesn't say everything of just now";
          log?.log('plan', `  "${name}" under ${docName} is there twice, but the second (id=${duplicate._id}) ${why}: left alone.${used ? ` Taking ${used.length ? 'it' : 'them'} off it, or renaming it, settles it.` : ''}`);
          left += 1;
          continue;
        }
        const childIds = (await movableChildren(duplicate)).map((c) => c._id);
        out.push({
          id: `ld:${duplicate._id}`,
          docName,
          name,
          canonical: rems[0],
          duplicate,
          childCount: childIds.length,
          childIds,
          referenceCount: (await duplicate.remsReferencingThis()).length,
        });
      }
    }
  };

  // `levels`: how deep a document's entries go (Infinity for Collections); `dates`: only date parts are entries.
  const scanUnder = async (parent: PluginRem, docName: string, path: string[], levels: number, dates: boolean): Promise<LookupEntry[]> => {
    const groups = await groupByName(parent, dates ? DATE_PART[path.length] : undefined);
    await collect(groups, [docName, ...path].join('/'));
    const found: LookupEntry[] = [];
    for (const [name, rems] of groups) {
      // Descend into every copy: a nested duplicate under a to-be-folded parent is still a
      // duplicate, and folds are keyed by rem id, so apply order does not matter.
      const here = [...path, name];
      for (const rem of rems)
        found.push({ docName, path: here, rem, under: here.length < levels ? await scanUnder(rem, docName, here, levels, dates) : [] });
    }
    return found;
  };

  // Top-level docs first (a duplicated "Collections"/"Items" doc hides half the tree), then the entries of the
  // copy that is kept. Collections and the two date documents are NESTED trees, scanned recursively.
  await collect(docs, HIERARCHY.root);
  for (const [docName, [doc]] of docs) {
    if (docName === HIERARCHY.items) continue;
    const dates = docName === HIERARCHY.dates || docName === HIERARCHY.datesAdded;
    entries.push(...(await scanUnder(doc, docName, [], dates ? DATE_PART.length : docName === HIERARCHY.collections ? Infinity : 1, dates)));
  }

  if (out.length)
    log?.log('plan', `Found ${out.length} duplicate lookup rem(s) that can be folded into the oldest copy.`);
  return { toFold: out, left, entries };
}

const withThoseUnder = (list: LookupEntry[]): LookupEntry[] => list.flatMap((e) => [e, ...withThoseUnder(e.under)]);

/** What the papers in Zotero name, for each lookup document: a sync needs those bullets, or would make them again. */
function namedInZotero(ctx: SyncContext, items: ZoteroItem[]): Map<string, Set<string>> {
  const named = new Map<string, Set<string>>();
  const add = (docName: string, path: string[]): void => {
    if (!named.has(docName)) named.set(docName, new Set());
    // (The year as well as the day: the day's bullet may not be there yet.)
    path.forEach((_, i) => named.get(docName)!.add(path.slice(0, i + 1).join('\n')));
  };
  for (const item of items) {
    const meta = extractMetadata(item, ctx.meta);
    add(HIERARCHY.types, [meta.typeLabel]);
    for (const author of meta.authors) add(HIERARCHY.authors, [author.name]);
    add(HIERARCHY.publications, [meta.publication]);
    add(HIERARCHY.dates, meta.dateParts);
    add(HIERARCHY.datesAdded, dayParts(meta.dateAdded));
  }
  // Every collection Zotero has, with papers or without: `ensureCollectionsTree` keeps a bullet for each.
  for (const { key } of ctx.collections) add(HIERARCHY.collections, collectionAncestryKeys(ctx, key).map((k) => ctx.collectionNameByKey.get(k) ?? ''));
  return named;
}

/**
 * What holds on to a bullet: those that link to it, from a text, a `\cite`, a card's back or a property, those that have it
 * as a tag, and the portals that show it. RemNote tells the three apart, and says nothing of the bullets under it (live,
 * 2026-12-29). Searches don't count, nor do the portals in which a search shows its hits: a document's hidden References
 * section is one. (`but` links: only the other two.)
 */
async function holders(plugin: RNPlugin, rem: PluginRem, but: 'links' | '' = ''): Promise<PluginRem[]> {
  const lists = await Promise.all([rem.remsReferencingThis(), rem.taggedRem(), rem.portalsAndDocumentsIn()]);
  if (!lists.every(Array.isArray)) throw new Error('it answered no list');
  const [links, tagged, shownIn] = lists;
  const out: PluginRem[] = [];
  for (const other of [...(but ? [] : links), ...tagged, ...shownIn.filter(isPortal)]) {
    const above = isPortal(other) && other.parent ? await findRem(plugin, other.parent) : undefined;
    if (!(await isSearchPortal(other)) && !(above && (await isSearchPortal(above)))) out.push(other);
  }
  return out;
}

/**
 * Whether a lookup bullet has to stay: something holds on to it, or the user has put something on it or under it: a back, a tag,
 * a bullet, or a property's row, as another plugin does for what the user marks with it. `known` are the bullets under it that go
 * along. When RemNote doesn't say, it stays.
 */
async function hasToStay(plugin: RNPlugin, rem: PluginRem, known: ReadonlySet<string>): Promise<boolean> {
  try {
    const [held, tags, under] = await Promise.all([holders(plugin, rem), rem.getTagRems(), stillUnder(plugin, rem, isSearchPortal)]);
    return !!rem.backText?.length || held.length > 0 || tags.length > 0 || under.some((id) => !known.has(id));
  } catch {
    return true;
  }
}

/**
 * The authors, journals, types, dates and collections that are left over: a name corrected in Zotero, a paper deleted, a
 * collection renamed (mo, 2026-12-29; R-087). Offered only when no paper in Zotero has that name (or a sync would make it again)
 * and nothing in RemNote holds on to it (`hasToStay`). A month whose days are all left over is one entry, as is a
 * collection. Statuses are the user's own list, which the property's menu offers, so none of those. Those in a fold of this run wait
 * for the next one.
 */
async function findUnused(
  plugin: RNPlugin,
  ctx: SyncContext,
  entries: LookupEntry[],
  items: ZoteroItem[],
  folding: ReadonlySet<string>
): Promise<UnusedEntry[]> {
  const named = namedInZotero(ctx, items);
  const ask = withThoseUnder(entries).filter(
    (e) => e.docName !== HIERARCHY.statuses && !folding.has(e.rem._id) && !named.get(e.docName)?.has(e.path.join('\n'))
  );
  const free = new Set<LookupEntry>();
  for (let i = 0; i < ask.length; i += 50)
    await Promise.all(
      ask.slice(i, i + 50).map(async (e) => {
        if (!(await hasToStay(plugin, e.rem, new Set(e.under.map((u) => u.rem._id))))) free.add(e);
      })
    );
  // (So a year or a collection stays while one thing under it does, whether it is linked to itself or not.)
  const allFree = (e: LookupEntry): boolean => free.has(e) && e.under.every(allFree);
  const out: UnusedEntry[] = [];
  const walk = (list: LookupEntry[]): void => {
    for (const entry of list) {
      if (folding.has(entry.rem._id)) continue;
      if (!allFree(entry)) walk(entry.under);
      else
        out.push({
          id: `un:${entry.rem._id}`,
          docName: entry.docName,
          name: entry.path.join(entry.docName === HIERARCHY.collections ? '/' : '-'),
          under: withThoseUnder(entry.under).length,
          entry,
        });
    }
  };
  walk(entries);
  return out;
}

/**
 * Fold ONE duplicate lookup rem into its canonical twin — apply-time only, one ticked row each.
 * Manual fold, NOT `rem.merge`: RemNote's native merge was observed to leave the duplicate's inbound
 * references DANGLING (item docs' Collection(s) rendered "Loading"); do not reintroduce it.
 * Throws on failure so the caller counts the row as failed and the rem is left in place.
 *
 * The duplicate goes only when nothing is left in it. RemNote leaves out of a list any rem whose read failed, so
 * everything the preview saw under it must be accounted for, and after the moves it is asked again, in every way
 * there is, what the duplicate still holds and what still points at it (review F4: one paper left out of the list
 * was deleted with the "empty" copy). `movedTo`: where the folds before this one in the run put their children.
 */
export async function foldLookupDuplicate(
  plugin: RNPlugin,
  dup: LookupDuplicate,
  log?: SyncLog,
  movedTo: Map<string, string> = new Map()
): Promise<void> {
  const canonical = await findRem(plugin, dup.canonical._id);
  const duplicate = await findRem(plugin, dup.duplicate._id);
  if (!canonical || !duplicate) throw new Error("RemNote doesn't give both copies just now");
  const home = (rem: PluginRem): string | null => movedTo.get(rem.parent ?? '') ?? rem.parent;
  const same = async (now: PluginRem, then: PluginRem): Promise<boolean> =>
    now.parent === home(then) && (await remName(plugin, now)) === (await remName(plugin, then));
  // (A document may have got its new name just now, by the rename before the folds.)
  const renamed = OLD_DOC_NAMES[dup.docName === HIERARCHY.root ? await remName(plugin, canonical) : ''] !== undefined;
  if (!(await same(duplicate, dup.duplicate)) || !(renamed || (await same(canonical, dup.canonical))) || (await holdsMore(duplicate, canonical)))
    throw new Error('it changed since the preview; run "Get from Zotero" again');
  const children = await movableChildren(duplicate);
  for (const id of dup.childIds) {
    if (children.some((c) => c._id === id)) continue;
    const child = await findRem(plugin, id);
    if (!child || child.parent === duplicate._id) throw new Error("RemNote doesn't give everything under it just now");
  }

  // Moved children keep their order: `setParent` PREPENDS when given no index (SDK: "added to the
  // front"), which used to REVERSE a moved subtree — so append with a running position instead.
  let pos = (await canonical.getChildrenRem()).length;
  for (const child of children) {
    await child.setParent(canonical, pos);
    pos += 1;
  }
  const repoint = (rt: RichTextInterface): RichTextInterface =>
    rt.map((el) => {
      if (typeof el === 'string') return el;
      const obj = el as { i?: string; _id?: string };
      if (obj.i === 'q' && obj._id === duplicate._id)
        return { ...(el as Record<string, unknown>), _id: canonical._id };
      return el;
    }) as RichTextInterface;
  const points = (rt?: RichTextInterface): boolean => !!rt?.some((el) => typeof el !== 'string' && el.i === 'q' && el._id === duplicate._id);
  // A rem that links to it, as it is now. One that isn't given can't be re-pointed, and its link would point at nothing.
  const asItIs = async (id: string): Promise<PluginRem> => {
    const rem = await findRem(plugin, id);
    if (!rem) throw new Error("RemNote doesn't give everything that links to it just now");
    return rem;
  };
  for (const { _id } of await duplicate.remsReferencingThis()) {
    // BOTH fields. A powerup property's VALUE lives in the property rem's `backText`, so rewriting
    // only `text` (the pre-2026-09-05 behaviour) left every item doc's Author/Type/Publication/
    // Collection/Status reference pointing at the rem about to be deleted — the very "Loading"
    // symptom this manual fold exists to avoid.
    // Each side is read right before it is written, and only if it has the link: hundreds of rems take seconds, and what the
    // user, or Convert in another window, writes in one of them meanwhile must stay (K-2).
    const front = await asItIs(_id);
    if (points(front.text)) await front.setText(repoint(front.text!));
    const now = await asItIs(_id);
    if (points(now.backText)) await now.setBackText(repoint(now.backText!));
  }
  movedTo.set(duplicate._id, canonical._id);
  const left = await stillUnder(plugin, duplicate);
  if (left.length) throw new Error(`${left.length} bullet(s) are still under it (${left.slice(0, 3).join(', ')})`);
  for (const { _id } of await duplicate.remsReferencingThis()) {
    const refRem = await asItIs(_id);
    if ([...(refRem.text ?? []), ...(refRem.backText ?? [])].some((el) => typeof el !== 'string' && (el as { _id?: string })._id === duplicate._id))
      throw new Error(`a bullet still points at it (${_id})`); // (not its text: it may be private, and this goes into the Log)
  }
  if ((await holders(plugin, duplicate, 'links')).length) throw new Error('something has it as a tag, or shows it in a portal');
  // Chunked like every other deletion — a dup can still carry a subtree big enough to raise
  // RemNote's unanswerable bulk-delete confirmation (see removeRemDeep).
  await removeRemDeep(duplicate, SAFE_DELETE_SUBTREE, log, `fold duplicate "${dup.name}"`);
  log?.log('apply', `  folded duplicate "${dup.name}" under ${dup.docName} into the oldest copy.`);
}

/**
 * The ids of what a rem still holds, RemNote's own machinery aside (`but`): its children as listed, those its subtree shows, and
 * those it names itself, also when RemNote doesn't give them (K-4: they would go with it).
 */
async function stillUnder(plugin: RNPlugin, rem: PluginRem, but: (r: PluginRem) => Promise<boolean> = isStructuralRem): Promise<string[]> {
  const found = new Map((await rem.getChildrenRem()).map((r) => [r._id, r]));
  const under = await rem.getDescendants();
  const ids = new Set(under.map((r) => r._id));
  // One whose own parent wasn't returned counts too: something above it went missing.
  for (const r of under) if (r.parent === rem._id || !ids.has(r.parent ?? '')) found.set(r._id, r);
  const named = await namedOnly(plugin, [rem], new Set([...found.keys(), ...ids]));
  for (const r of named.found) found.set(r._id, r);
  const left: string[] = [...named.lost];
  for (const r of found.values()) if (!(await but(r))) left.push(r._id);
  return left;
}

/**
 * What a page holds, as one mark: its title, its own back, and every bullet under it, with those that RemNote only names
 * (`lost`). Taken at the preview and again before the
 * page is deleted, so that nothing written into it in between goes with it (review F8). The References portals
 * RemNote hides in a page when it is looked at don't count. Nor does what the Apply changes in it before its turn
 * comes (R-081): a reference to a duplicate that is folded (`foldsTo`) reads as one to the copy that stays, and the
 * name RemNote leaves in a reference when its target is deleted is left out.
 */
async function contentMark(page: PluginRem, { under, lost }: { under: PluginRem[]; lost: string[] }, foldsTo?: ReadonlyMap<string, string>): Promise<string> {
  const own = (rt?: RichTextInterface) =>
    rt?.map((el) => {
      if (typeof el === 'string' || el.i !== 'q') return el;
      const { textOfDeletedRem, ...ref } = el as { _id: string; textOfDeletedRem?: unknown };
      return { ...ref, _id: foldsTo?.get(ref._id) ?? ref._id };
    });
  const lines = (await without(under, isSearchPortal)).map((r) => JSON.stringify([r._id, r.parent, own(r.text), own(r.backText)]));
  return hashNoteSource([JSON.stringify([own(page.text), own(page.backText), lost]), ...lines.sort()].join('\n'));
}

/** These rems, but for those that `isOne` says yes to and all that is under one. */
async function without(under: PluginRem[], isOne: (rem: PluginRem) => Promise<boolean>): Promise<PluginRem[]> {
  const byId = new Map(under.map((r) => [r._id, r]));
  const yes = new Set<string>();
  for (const r of under) if (await isOne(r)) yes.add(r._id);
  const out = (r?: PluginRem): boolean => !!r && (yes.has(r._id) || out(byId.get(r.parent ?? '')));
  return under.filter((r) => !out(r));
}

/**
 * How many bullets of the user's a page holds, for its row and its tick (review S-06; mo, 2026-12-30): all but the rows of
 * its properties (what the user put under one counts), RemNote's hidden portals, empty bullets, and the abstract that Remzot wrote.
 */
async function ownBullets(plugin: RNPlugin, page: PluginRem, under: PluginRem[], abstract: string): Promise<number> {
  const mine = await without(under, isSearchPortal);
  const said = nameKey(abstract);
  let n = 0;
  for (const r of mine) {
    if ((!isPortal(r) && !r.text?.length && !r.backText?.length) || (await isPropertyRem(r))) continue;
    const isAbstract = !!said && r.parent === page._id && !r.backText?.length && nameKey(await safeRichTextToString(plugin, r.text)) === said;
    if (!isAbstract) n += 1;
  }
  return n;
}

/**
 * Let the host breathe between apply items. A large apply is otherwise one tight burst of thousands
 * of SDK round-trips with no chance for GC, and the popup iframe can exhaust its renderer memory —
 * the browser then kills the frame mid-write. A MACROTASK (setTimeout), not a microtask: only that
 * actually lets the event loop run.
 */
const yieldToHost = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));

/**
 * How many rems a single `remove()` may take out before RemNote demands confirmation.
 *
 * RemNote now guards bulk deletion with a "You're about to delete N bullets — type 'delete' to
 * confirm" dialog. A plugin cannot drive that dialog (there is no confirm/force option on
 * `remove()` and nothing in the SDK to answer it), and confirming it by hand does NOT resume the
 * plugin's call — the request just hangs. It also does not throw, so we cannot detect it and
 * retry. The only reliable strategy is to never present it with a subtree big enough to ask.
 *
 * Deliberately well below the observed trigger (112 bullets): the real threshold is undocumented,
 * and the cost of being conservative is only a handful of extra calls on the rare large doc.
 */
export const SAFE_DELETE_SUBTREE = 15;

/**
 * Delete a rem and its whole subtree without ever tripping RemNote's bulk-delete confirmation.
 *
 * Small subtrees go in one call. Large ones are dismantled bottom-up: descend until a subtree is
 * under the limit, remove that, and repeat — so the parent is childless (and therefore a 1-bullet
 * delete) by the time we get to it. Costs one `getDescendants()` plus roughly size/limit removes.
 */
export async function removeRemDeep(
  rem: PluginRem,
  maxSubtree: number = SAFE_DELETE_SUBTREE,
  log?: SyncLog,
  label?: string
): Promise<void> {
  let all: PluginRem[] = [];
  let sized = true;
  try {
    all = (await rem.getDescendants()) ?? [];
  } catch {
    all = [];
    sized = false;
  }
  // RemNote leaves out of getDescendants() any rem it fails to read, and that rem's subtree would then go
  // uncounted. A rem whose parent wasn't returned shows one went missing: size child by child instead.
  if (sized) {
    const ids = new Set(all.map((r) => r?._id));
    sized = all.every((r) => {
      const parent = (r as unknown as { parent?: string | null })?.parent;
      return parent === rem._id || (typeof parent === 'string' && ids.has(parent));
    });
  }
  // If we could not size the subtree, do NOT assume it is small — an unmeasured bulk remove is
  // exactly what raises RemNote's confirmation dialog, which cannot be answered from a plugin.
  // Fall back to a direct-children walk, which is still bounded.
  if (!sized) {
    // (When RemNote gives neither list this throws, and the page stays: review G-13.)
    const kids = (await rem.getChildrenRem()) ?? [];
    log?.log('apply', `  ${label ?? rem._id}: could not size subtree; removing ${kids.length} child(ren) first.`);
    for (const k of kids) await removeRemDeep(k, maxSubtree, log, label);
    await rem.remove();
    return;
  }
  if (all.length < maxSubtree) {
    if (all.length > 0)
      log?.log('apply', `  ${label ?? rem._id}: ${all.length + 1} bullet(s), single remove().`);
    await rem.remove();
    return;
  }
  log?.log(
    'apply',
    `  ${label ?? rem._id}: ${all.length + 1} bullet(s) — dismantling bottom-up in chunks of ${maxSubtree}.`
  );
  // Mirrored to the console because RemNote's bulk-delete dialog UNMOUNTS the popup, taking the
  // in-popup Log box with it — the console is the only place these survive to be read afterwards.
  // eslint-disable-next-line no-console
  console.warn(
    `Remzot delete: ${label ?? rem._id} has ${all.length + 1} bullets; chunking at ${maxSubtree}.`
  );

  const byId = new Map<string, PluginRem>();
  // Children by each rem's true `parent`, never a rem's own `children` list: RemNote leaves that EMPTY for
  // a rem it hasn't loaded this session (Gotchas; R-062), and an empty list here would send the whole
  // subtree to ONE remove() — the bulk delete whose confirmation a plugin can't answer.
  const kids = new Map<string, string[]>();
  for (const r of all) {
    if (!r?._id) continue;
    byId.set(r._id, r);
    const parent = (r as unknown as { parent?: string | null }).parent;
    if (typeof parent !== 'string') continue;
    const list = kids.get(parent);
    if (list) list.push(r._id);
    else kids.set(parent, [r._id]);
  }

  const kidsOf = (id: string): string[] => kids.get(id) ?? [];

  // Memoized subtree sizes; `guard` only breaks a cycle should the graph ever contain one.
  const sizes = new Map<string, number>();
  const sizeOf = (id: string, guard: Set<string>): number => {
    const memo = sizes.get(id);
    if (memo !== undefined) return memo;
    if (guard.has(id)) return 0;
    guard.add(id);
    let n = 1;
    for (const c of kidsOf(id)) n += sizeOf(c, guard);
    sizes.set(id, n);
    return n;
  };

  let calls = 0;
  let biggest = 0;
  const removeUnder = async (id: string): Promise<void> => {
    const target = byId.get(id);
    if (!target) return;
    const n = sizeOf(id, new Set());
    if (n <= maxSubtree) {
      calls += 1;
      biggest = Math.max(biggest, n);
      // eslint-disable-next-line no-console
      console.warn(`Remzot delete: remove() call #${calls} takes out ${n} bullet(s).`);
      await target.remove();
      return;
    }
    for (const c of kidsOf(id)) await removeUnder(c);
    await target.remove(); // childless by now, so a 1-bullet delete
  };

  for (const c of kidsOf(rem._id)) {
    await removeUnder(c);
  }
  // eslint-disable-next-line no-console
  console.warn(
    `Remzot delete: finishing ${label ?? rem._id} — ${calls} chunk call(s), largest ${biggest} bullet(s).`
  );
  log?.log('apply', `  ${label ?? rem._id}: ${calls} chunk call(s), largest ${biggest} bullet(s).`);
  await rem.remove();
}

/**
 * Serialize one item doc's body into a Zotero-ready note: all of the page, as RemNote draws it (mo, 2026-11-06 and
 * 2026-12-27), but for its properties, which Zotero has itself.
 *
 * A note that is about to be sent is built twice, the second time with the `first` build. If the two readings didn't
 * give the same texts, one of them missed something (or the page was edited in between): that counts as unresolved,
 * since the marker would claim lines the note hasn't got, for good (review F11).
 *
 * `unresolved` counts body links whose target or whose name could not be read (findOne found nothing or
 * threw), and bullets RemNote did not hand over (see `collectBody`). Those texts are missing from this
 * build, so a caller must not PUSH a note with `unresolved > 0` (R-034), unless the user asked for it twice
 * (`syncPage`) — and such a build is never null either: a body read in part is not known to be empty. A name
 * with a hole in it is written as it reads, so a note sent like that isn't offered again while the rem stays
 * away (FX-02). A link whose target is gone but which RemNote marked as pointing at a DELETED rem is not
 * unreadable: it is drawn as RemNote draws it (R-062, `deletedRefText`). Exported for the dev test hook.
 *
 * RemNote's hidden References portal is left out of the note and of "Referenced by" (R-031), but
 * still read, so `legacyHashes` can tell a stored note that differs from this one only in format.
 * `why`, when passed, says why null came back: nothing of the user's in the body, or only the abstract.
 */
export async function buildNoteForDoc(
  plugin: RNPlugin,
  ctx: SyncContext,
  doc: PluginRem,
  name: string,
  abstract?: string,
  first?: Pick<NoteBuild, 'read'> | null,
  why?: { reason?: NoNoteReason }
): Promise<NoteBuild | null> {
  const unresolved = new Set<string>();
  const missing = new Set<string>();
  const untold = new Set<string>();
  const halfNames = new Set<string>();
  const missingInNames = new Set<string>();
  // Targets not found this build. One that RemNote marked as deleted is drawn as deleted (R-062).
  const gone = new Set<string>();
  // What RemNote hides as private it also hides behind a link to it. When it doesn't say, a lock stands there all the same, and
  // the note is held back.
  const secretRem = async (rem: PluginRem): Promise<boolean> => {
    try {
      return await isPrivate(plugin, ctx, rem);
    } catch {
      untold.add(rem._id);
      return true;
    }
  };
  // The same of the page itself and of what it shows from elsewhere: there it is a part of the page that didn't come.
  const secretHere = async (rem: PluginRem): Promise<boolean> => {
    try {
      return await isPrivate(plugin, ctx, rem);
    } catch {
      missing.add(rem._id);
      return true;
    }
  };
  /** A name as a note may show it: what is private in it, at whatever depth, is a lock there (JX-01). `told`: unless that isn't known. */
  const shownName = async (rt: RichTextInterface | undefined): Promise<TextRead & { told: boolean }> => {
    let told = true;
    const { text, missing: holes } = await readRichText(plugin, rt, async (rem) => {
      const secret = await secretRem(rem);
      if (untold.has(rem._id)) told = false;
      return secret;
    });
    return { text: text.trim(), missing: holes, told };
  };
  // (Kept apart from `readRefName`'s names, which the properties and tags go by: those are meant for Zotero as they are.)
  const lookup = async (id: string): Promise<TextRead | null> => {
    const key = `shown~${id}`;
    const cached = ctx.refNameCache.get(key);
    if (cached !== undefined) return { text: cached, missing: [] };
    try {
      const rem = await plugin.rem.findOne(id);
      if (!rem) return null;
      const name = await shownName(rem.text);
      if (name.told && !name.missing.length) ctx.refNameCache.set(key, name.text);
      return name;
    } catch {
      return null;
    }
  };
  // `gone` follows the LATEST read of each target, so one failed lookup doesn't decide later ones. `named`: those that a line shows.
  const named = new Set<string>();
  const note = (id: string, found: TextRead | null) => {
    if (!found) gone.add(id);
    else {
      gone.delete(id);
      named.add(id);
    }
  };
  const ref = async (id: string, el?: unknown): Promise<string> => {
    let found = await lookup(id);
    if (found && (await target(id))?.secret) {
      note(id, found);
      return PRIVATE;
    }
    // RemNote keeps the deleted mark after a restore: take a marked reference for deleted on a second miss only.
    if (!found && deletedRefText(el) !== undefined) found = await lookup(id);
    note(id, found);
    if (!found && deletedRefText(el) === undefined) unresolved.add(id);
    if (found?.missing.length) {
      halfNames.add(found.text);
      found.missing.forEach((inner) => missingInNames.add(inner));
    }
    return found?.text ?? '';
  };
  // A link inside the hidden portal is never pushed, so an unreadable one must not hold a note back. (Older notes had the name of
  // a private bullet, where today's have a lock: that is another text, not another format. All links of the page were looked up before.)
  const refHidden = async (id: string): Promise<string> => {
    const found = await lookup(id);
    note(id, found);
    return ctx.refLookCache.get(id)?.secret ? PRIVATE : found?.text ?? '';
  };
  // An aliased reference shows its alias in RemNote ("Abstract" for a highlight that reads "The
  // inconclusiv"). The alias rem itself can't be fetched — `findOne` answers nothing for it and
  // `getAliases` hands back no ids — but RemNote's own rendering of the reference names it: one call per
  // distinct alias, cached. If that comes back empty the target's own name stands in, counted as usual.
  const alias: AliasResolver = async (el, fallback) => {
    const look = (await lookup(el._id)) ? await target(el._id) : undefined;
    if (look?.secret) return PRIVATE;
    const key = `alias~${el._id}~${el.aliasId}`;
    const cached = ctx.refNameCache.get(key);
    if (cached !== undefined) return cached;
    // RemNote answers an alias's text only once the rem it belongs to is loaded: in a session that hasn't
    // loaded it, toString gives '' however often it is asked, and the target's own text stood in for the
    // alias (4 of 86 papers with aliases, in the throwaway, 2026-12-01). Looking the target up loads it.
    const notTold = untold.size;
    const aliasText = async (): Promise<string> => {
      try {
        const rem = await plugin.rem.findOne(el._id);
        return rem ? (await readAlias(plugin, el, rem, secretRem)).trim() : '';
      } catch {
        return '';
      }
    };
    let shown = '';
    if ((await lookup(el._id)) !== null) shown = await aliasText();
    if (!shown) {
      const name = await fallback(el._id, el);
      // The fallback read the target again; if that read found it, RemNote can answer the alias now.
      if (!gone.has(el._id)) shown = await aliasText();
      // (A picture whose text RemNote refuses to tell has no name. It is drawn all the same, so it goes by its address.)
      if (!shown) return name || asRead(look?.text ?? []);
    }
    if (untold.size === notTold) ctx.refNameCache.set(key, shown);
    return shown;
  };
  const remLink = ctx.kbId
    ? (id: string, label?: string) => remnoteDeepLink(ctx.kbId as string, id, label ?? '')
    : undefined;
  // The name of a tag, the address behind an inline link (the Link rem's URL property), and how a referenced rem looks:
  // each read once per run. When such a read fails the note goes without it, and `unsure` says so. An empty answer doesn't
  // show: that is what the second reading is for (`readAgain`).
  let unsure = false;
  const cachedRead = async (key: string, read: () => Promise<string | undefined>): Promise<string> => {
    const cached = ctx.refNameCache.get(key);
    if (cached !== undefined) return cached;
    try {
      const v = ((await read()) ?? '').trim();
      ctx.refNameCache.set(key, v);
      return v;
    } catch {
      unsure = true;
      return '';
    }
  };
  // (RemNote shows a lock for a private tag as well, or one that stands under a private bullet; live, 2026-12-30.)
  const tagName = async (tag: PluginRem): Promise<string> => {
    if (await secretRem(tag)) return PRIVATE;
    const key = `tag~${tag._id}`;
    const cached = ctx.refNameCache.get(key);
    if (cached !== undefined) return cached;
    try {
      const { text, told } = (await tag.isPowerup()) ? { text: '', told: true } : await shownName(tag.text);
      if (told) ctx.refNameCache.set(key, text);
      return text;
    } catch {
      unsure = true;
      return '';
    }
  };
  // Asked of the property itself, once a run: whether a row is one RemNote answers by looking that up, with a no when it doesn't find it.
  const ownerless = new Set<string>();
  const ownerOf = async (el: { _id: string }): Promise<string> => {
    const key = `owner~${el._id}`;
    const cached = ctx.refNameCache.get(key);
    if (cached !== undefined) return cached;
    try {
      // (Nobody waits for one that RemNote marked as deleted.)
      const property = await (deletedRefText(el) === undefined ? findRem(plugin, el._id) : plugin.rem.findOne(el._id));
      if (!property) {
        ownerless.add(el._id); // the link's own look-up says more: gone, or only not given this time
        return '';
      }
      let name = '';
      const ofPowerup = property.parent ? await property.isPowerupSlot() : false;
      if (ofPowerup == null) throw new Error("RemNote didn't say");
      if (property.parent && ofPowerup) {
        const owner = await findRem(plugin, property.parent);
        if (!owner) throw new Error("RemNote didn't give what the property belongs to");
        name = (await textOf(plugin, owner.text)).trim();
      }
      ctx.refNameCache.set(key, name);
      return name;
    } catch {
      missing.add(el._id); // whether the row may go out can't be told
      return '';
    }
  };
  const linkUrl = (id: string) =>
    cachedRead(`url~${id}`, async () => {
      const r = await findRem(plugin, id);
      return r && (await r.hasPowerup(LINK_POWERUP)) ? await r.getPowerupProperty(LINK_POWERUP, 'URL') : undefined;
    });
  const target = async (id: string): Promise<{ highlight?: string; text?: RichTextInterface; secret?: boolean } | undefined> => {
    const cached = ctx.refLookCache.get(id);
    if (cached) return cached;
    try {
      const r = await plugin.rem.findOne(id);
      if (!r) {
        untold.add(id); // its name was there a moment ago; whether it is private can't be told now
        return undefined;
      }
      // A picture cut from a PDF, a formula: the reference shows it. A name with a reference in it stays a name.
      const drawn = (r.text ?? []).some((el) => typeof el !== 'string') && !(r.text ?? []).some((el) => (el as { i?: string }).i === 'q');
      // (Both questions at once: there are some 13,000 such rems in a library of 1,500 papers.)
      let refused = false;
      const [secret, highlight] = await Promise.all([secretRem(r), r.getHighlightColor().catch(() => void (refused = true))]);
      if (refused && !secret) throw new Error("RemNote didn't tell its colour");
      const look = secret ? { secret } : { highlight: highlight ?? undefined, ...(drawn ? { text: r.text } : {}) };
      if (!untold.has(r._id)) ctx.refLookCache.set(id, look); // (a lock only because RemNote didn't answer isn't kept for the other pages)
      return look;
    } catch {
      unsure = true;
      return undefined;
    }
  };
  const all = await collectBody(plugin, doc, ref, refHidden, {
    alias,
    remLink,
    gone: (id) => gone.has(id),
    missing: (id) => missing.add(id),
    unsure: () => (unsure = true),
    tagName,
    ownerOf,
    linkUrl,
    target,
    secret: secretHere,
    paper: (rem) => void ctx.papersOnPages?.set(rem._id, rem),
    // One by one, these look-ups were most of the time that a preview took, above all the wait for a rem that is gone.
    prepare: async (bullets: PluginRem[]) => {
      const elements = bullets.flatMap((r) => [...(r.text ?? []), ...(r.backText ?? [])]) as { i?: string; _id?: string; qId?: string }[];
      const refs = new Set(elements.flatMap((el) => (el?.i === 'q' && el._id ? [el._id] : [])));
      const links = new Set(elements.flatMap((el) => (el?.i === 'm' && el.qId ? [el.qId] : [])));
      await Promise.all([...[...refs].map(async (id) => (await lookup(id)) && target(id)), ...[...links].map(linkUrl)]);
    },
  });
  // Given a moment later, and written: a row of another plugin's, for all we know. (What stands in a private bullet isn't read.)
  for (const id of ownerless) if (named.has(id) && !gone.has(id)) missing.add(id);
  const lines = all.filter((l) => !l.hidden && !l.incremental);
  const shown = lines.filter((l) => !l.unseen && !isBlankLine(l));
  // Whatever could not be read may be the user's — so a body read in part is never called empty or
  // abstract-only (that would offer its note for the trash); the build comes back held instead.
  const partial = unresolved.size > 0 || halfNames.size > 0 || untold.size > 0 || missing.size > 0;
  if (!shown.some(saysSomething) && !partial) {
    if (why) why.reason = 'empty';
    return null;
  }
  // ABSTRACT-ONLY body → nothing to push (mo, 2026-09-05). The abstract is the one bullet Remzot itself
  // writes on create/adopt, and Zotero already holds that text in the item's own `abstractNote` — a note
  // would just echo the item's field back at it. Only user-written content earns a note. (A note that
  // was pushed for such a doc earlier is offered for the Zotero trash instead — R-031.)
  const abs = (abstract ?? '').trim();
  if (!partial && abs && shown.length === 1 && shown[0].text.trim() === abs) {
    if (why) why.reason = 'abstract-only';
    return null;
  }

  // Backlinks ("Referenced by"), kept per mo's 2026-09-01 decision. Best-effort: a failure here
  // costs a section, never the push. Nor does a name that can only be read in part hold the note back:
  // the text that cites a paper may also point at a rem RemNote never finds (54 papers of mo's, 2026-12-25). One
  // that RemNote just hasn't loaded is asked for twice, or up to 40 papers had half a line until the next sync (FX-05).
  // Deduped and SORTED: remsReferencingThis carries no ordering guarantee, and these lines are
  // hashed — an unstable order would re-push the note on every machine that returns a different
  // one. Every other order-sensitive comparison in this file is normalized the same way.
  // The doc's own hidden References portal "references" it only because its search names the doc,
  // so it is left out — but kept aside for `legacyHashes`.
  const byName = (a: { name: string; url?: string }, b: { name: string; url?: string }) =>
    a.name.localeCompare(b.name) || (a.url ?? '').localeCompare(b.url ?? '');
  const referencedBy: { name: string; url?: string }[] = [];
  const hiddenBacklinks: { name: string; url?: string }[] = [];
  try {
    const back = new Map(((await doc.remsReferencingThis()) ?? []).filter((r) => r?._id).map((r) => [r._id, r]));
    await Promise.all(
      [...back.values()].map(async (r) => {
        const n = (await secretRem(r)) ? PRIVATE : (await shownName(r.text)).text;
        if (!n) return;
        const entry = { name: n, url: ctx.kbId ? remnoteDeepLink(ctx.kbId, r._id, n) : undefined };
        (await isSearchPortal(r) ? hiddenBacklinks : referencedBy).push(entry);
      })
    );
    referencedBy.sort(byName);
  } catch {
    /* backlinks unavailable — omit the section */
  }

  // (The page's own name is a citation key, but it can be a text with links like any other.)
  const inName = (doc.text ?? []).some((el) => typeof el !== 'string') && name === (await remName(plugin, doc));
  const title = inName ? (await shownName(doc.text)).text : name;
  const src: NoteSource = {
    title,
    docUrl: ctx.kbId ? remnoteDeepLink(ctx.kbId, doc._id, title) : undefined, // (the address holds the name as well: MX-03)
    lines,
    referencedBy,
  };
  const built = buildNote(src);
  const read = hashNoteSource(
    JSON.stringify([lines.filter((l) => l.text).map((l) => l.text), referencedBy.map((r) => r.name)])
  );
  const differs = !!first && first.read !== read;
  // The hashes the same content had in the formats Remzot wrote before, so a caller can tell a note
  // that only needs re-rendering from one whose text changed. Newest first:
  //  · up to v0.10.0 — the same, with Incremental Everything's rows;
  //  · v0.3.0 (2026-11-05/06) — no hidden portal; every reference as its target's name (pins and
  //    aliases too), no cloze marks, no flashcard backs;
  //  · up to v0.2.7 — the same, plus the hidden References portal's lines and its backlink.
  const v027 = all.map((l): NoteLine => ({ ...l, text: l.legacyText ?? l.text }));
  const v030 = v027.filter((l) => !l.hidden);
  const legacyHashes = [
    hashNoteSource(hashedText({ ...src, lines: all.filter((l) => !l.hidden) })),
    hashNoteSource(hashedText({ ...src, lines: v030 })),
    hashNoteSource(hashedText({ ...src, lines: v027, referencedBy: [...referencedBy, ...hiddenBacklinks].sort(byName) })),
  ].filter((h, i, a) => h !== built.hash && a.indexOf(h) === i);
  return {
    ...built,
    unresolved: unresolved.size + halfNames.size + untold.size + missing.size + Number(differs),
    unresolvedIds: [...new Set([...unresolved, ...missingInNames, ...untold, ...missing])],
    halfNames: [...halfNames],
    untold: untold.size,
    missingBullets: missing.size,
    differs,
    legacyHashes,
    read,
    unsure,
  };
}

/** The same run, but with nothing kept of what the references, links and tags of a page point at. */
const afresh = (ctx: SyncContext): SyncContext => ({ ...ctx, refNameCache: new Map(), refLookCache: new Map(), privateCache: new Map() });

/** A page that was read once, asked for anew: RemNote has loaded it by now, and it names what stands on it (`namedOnly` says why). */
const loaded = (plugin: RNPlugin, doc: PluginRem): Promise<PluginRem> => plugin.rem.findOne(doc._id).then((now) => now ?? doc, () => doc);

/**
 * The second reading of a page whose note is about to be sent. It keeps nothing from the first: what is asked only once per
 * run would be as empty the second time as it was the first (HX-02). When the two differ, the pages after this one
 * ask anew as well. The page itself is asked for anew, too, so that a bullet which no list gives is noticed (K-4).
 */
async function readAgain(
  plugin: RNPlugin,
  ctx: SyncContext,
  doc: PluginRem,
  name: string,
  abstract: string | undefined,
  first: NoteBuild | null
): Promise<NoteBuild | null> {
  const again = await buildNoteForDoc(plugin, afresh(ctx), await loaded(plugin, doc), name, abstract, first);
  if (again?.html !== first?.html) {
    ctx.refNameCache.clear();
    ctx.refLookCache.clear();
    ctx.privateCache.clear();
  }
  return again;
}

const quoted = (text: string): string => `"${text.length > 40 ? `${text.slice(0, 39)}…` : text}"`;

/** A bullet's text for a message, '' when it has none. The popup may be seen by others, and the Log is made to be shown: what is private is a lock there, too (JX-12). */
async function wordsOf(plugin: RNPlugin, ctx: SyncContext, rem: PluginRem): Promise<string> {
  const hides = (r: PluginRem): Promise<boolean> => isPrivate(plugin, ctx, r).catch(() => true);
  return (await hides(rem)) ? PRIVATE : (await readRichText(plugin, rem.text, hides).catch(() => ({ text: PRIVATE }))).text.trim();
}

/** A page's name for its row, a message and the Log. It is a citation key as a rule; in one that holds links, what is private is a lock (MX-12). */
const nameToShow = async (plugin: RNPlugin, ctx: SyncContext, page: PluginRem, name: string): Promise<string> =>
  page.text?.some((el) => typeof el !== 'string' && el.i === 'q') ? wordsOf(plugin, ctx, page) : name;

/** The document a bullet is in, by its name: the closest one, else whatever is at the top. For a page, the one it is in (`above`). */
async function documentOf(plugin: RNPlugin, ctx: SyncContext, bullet: PluginRem, above = false): Promise<string> {
  const rem = (above && bullet.parent && (await findRem(plugin, bullet.parent))) || bullet;
  let at = rem;
  for (let up: PluginRem | undefined = rem; up; up = at.parent ? await findRem(plugin, at.parent) : undefined) {
    at = up;
    if (await at.isDocument()) break;
  }
  return quoted((await wordsOf(plugin, ctx, at)) || '(untitled)');
}

/**
 * What stands against deleting a page, in words: the bullets elsewhere that link to it or to something in it, and the portals
 * that show it (`holders`; mo, 2026-12-29; R-074). RemNote would show such a link as one to a deleted bullet, and an empty portal.
 * Undefined when there is none.
 */
async function linkedWhy(plugin: RNPlugin, ctx: SyncContext, page: PluginRem, under: PluginRem[]): Promise<string | undefined> {
  try {
    const own = [page, ...under];
    const inside = new Set(own.map((r) => r._id));
    const from = new Map<string, PluginRem>();
    for (let i = 0; i < own.length; i += 100) {
      const lists = await Promise.all(own.slice(i, i + 100).map((r) => holders(plugin, r)));
      for (const r of lists.flat()) if (!inside.has(r._id)) from.set(r._id, r);
    }
    if (!from.size) return undefined;
    const docs = new Set<string>();
    for (const r of [...from.values()].slice(0, 20)) docs.add(await documentOf(plugin, ctx, r));
    const [first, second] = docs;
    const where = docs.size > 2 || from.size > 20 ? `${[first, second].filter(Boolean).join(', ')} and more` : [...docs].join(' and ');
    const portals = [...from.values()].filter(isPortal).length;
    const links = from.size - portals;
    const what = [
      links && `${links} bullet${links === 1 ? '' : 's'} elsewhere link${links === 1 ? 's' : ''} to it`,
      portals && `${portals} portal${portals === 1 ? '' : 's'} elsewhere show${portals === 1 ? 's' : ''} it`,
    ].filter(Boolean);
    const loss = [links && (links === 1 ? 'break that link' : 'break those links'), portals && `empty ${portals === 1 ? 'that portal' : 'those portals'}`];
    return `${what.join(' and ')} (in ${where}), and deleting it would ${loss.filter(Boolean).join(' and ')}`;
  } catch (err) {
    return `RemNote couldn't say whether something links to it (${errMsg(err)})`;
  }
}

/**
 * Which bullets of a page hold the links to these rems, in words, '' if none does. RemNote shows such a link as a missing
 * bullet, without the id that `heldBackWhy` names. The page's own properties are left out, as they are in its note.
 */
async function whereLinked(plugin: RNPlugin, ctx: SyncContext, page: PluginRem, ids: string[]): Promise<string> {
  const holds = (rt?: RichTextInterface): boolean =>
    !!rt?.some((el) => typeof el !== 'string' && ids.includes((el as { _id?: string })._id ?? ''));
  const words = async (rem?: PluginRem): Promise<string> => (rem ? wordsOf(plugin, ctx, rem) : '');
  try {
    const rems = await page.getDescendants();
    const names: string[] = [];
    for (const r of rems) {
      if (!(holds(r.text) || holds(r.backText)) || (r.parent === page._id && (await isPropertyRem(r)))) continue;
      if (names.length === 3) return `, in ${names.join(' and ')} and more`;
      const text = await words(r);
      // The name of a property, or no text at all, says little: then also what the bullet is under.
      const above = text && holds(r.text) ? '' : await words(rems.find((x) => x._id === r.parent));
      names.push((text ? quoted(text) : 'a bullet with no other text') + (above ? ` under ${quoted(above)}` : ''));
    }
    return names.length ? `, in ${names.join(' and ')}` : '';
  } catch {
    return ''; // the message does without it
  }
}

/**
 * Why a note was held back, in words: unreadable links, names that point at such a rem, links to a bullet that may be
 * private, bullets RemNote did not hand over, two readings that differ. The ids of the missing rems stand behind: a link to
 * one of them stays in the way until it is mended, or the note is sent as it reads (`syncPage`).
 */
function heldBackWhy(b: Pick<NoteBuild, 'unresolved' | 'unresolvedIds' | 'halfNames' | 'untold' | 'missingBullets' | 'differs'>): string {
  const links = b.unresolved - b.halfNames.length - b.untold - b.missingBullets - Number(b.differs);
  const names = b.halfNames.slice(0, 3).map((n) => (n ? quoted(n) : 'a reference with no other text'));
  const parts: string[] = [];
  if (links) parts.push(`${links} linked rem${links === 1 ? '' : 's'} could not be read`);
  if (names.length)
    parts.push(`${names.join(', ')}${b.halfNames.length > 3 ? ', …' : ''} point${b.halfNames.length === 1 ? 's' : ''} at a rem that could not be read`);
  if (b.untold)
    parts.push(`RemNote didn't say whether ${b.untold} linked bullet${b.untold === 1 ? ' is' : 's are'} private, so ${b.untold === 1 ? 'a lock stands' : 'locks stand'} there`);
  if (b.missingBullets)
    parts.push(`${b.missingBullets} part${b.missingBullets === 1 ? '' : 's'} of the doc did not come back from RemNote`);
  if (b.differs) parts.push('the doc read differently the second time');
  const ids = b.unresolvedIds.slice(0, 3).join(', ') + (b.unresolvedIds.length > 3 ? ', …' : '');
  return (parts.join(', and ') || 'part of it could not be read') + (ids ? ` (${ids})` : '');
}

/**
 * Before a note is offered for — or moved to — the Zotero trash, confirm the doc really holds
 * nothing of the user's: the children read must SUCCEED (a failed read is not an empty body), and a
 * fresh build must still come back empty. Guards against RemNote answering nothing on one read.
 */
async function confirmNoUserNotes(
  plugin: RNPlugin,
  ctx: SyncContext,
  doc: PluginRem,
  name: string,
  abstract?: string
): Promise<boolean> {
  try {
    await doc.getChildrenRem();
    return (await buildNoteForDoc(plugin, afresh(ctx), await loaded(plugin, doc), name, abstract)) === null;
  } catch {
    return false;
  }
}

/** How many lines a note holds beside the paper's abstract, which Zotero has anyway. */
const linesBeside = (noteHtml: string, abstract?: string): number =>
  noteLines(noteHtml).filter((line) => nameKey(line) !== nameKey(asKept(abstract ?? ''))).length;

/** How a Zotero note begins, for a preview row. */
function notePreview(noteHtml: string, max = 90): string {
  const text = noteLines(noteHtml).join(' ');
  return text.length > max ? `${text.slice(0, max - 1)}…` : text || '(empty)';
}

export async function computeSyncPlan(
  plugin: RNPlugin,
  items: ZoteroItem[],
  ctx: SyncContext,
  log?: SyncLog,
  opts?: { reportedTotal?: number }
): Promise<SyncPlan> {
  const zoteroKeys = new Set(items.map((i) => i.key));
  const itemByKey = new Map(items.map((i) => [i.key, i]));
  log?.section('Compute sync plan (match by Zotero key)');
  log?.log('plan', `Zotero items to reconcile: ${items.length} (unique keys: ${zoteroKeys.size}).`);

  // Where the pages are. In RemNote's first seconds Items isn't found yet, and without its pages every paper would be
  // made a second time (review F6).
  let itemsDocs = await findItemsDocs(plugin);
  for (let i = 0; !itemsDocs.length && ctx.lastSyncAt > 0 && i < ITEMS_TRIES; i++) {
    await new Promise<void>((r) => setTimeout(r, ITEMS_WAIT_MS));
    itemsDocs = await findItemsDocs(plugin);
  }

  // Housekeeping is PLAN-ONLY: the documents to rename and the duplicate lookup rems are opt-out rows of
  // their own, done at apply time. (computeSyncPlan writes NOTHING to the KB — see findLookupDuplicates.)
  const docs = await lookupDocs(plugin);
  const toRenameDocs = await docRenames(plugin, docs);
  for (const r of toRenameDocs) log?.log('plan', `  RENAME "${r.from}" → "${r.to}" (id=${r.rem._id}).`);
  const { toFold: toFoldDuplicates, left: duplicatesLeft, entries: lookupEntries } = await findLookupDuplicates(plugin, docs, log);
  ctx.foldsTo = new Map(toFoldDuplicates.map((d) => [d.duplicate._id, d.canonical._id]));

  if (!itemsDocs.length) {
    log?.log(
      'plan',
      'No existing "Zotero / Items" document — nothing to keep or delete; every Zotero item will be created.'
    );
  } else {
    log?.log('plan', `Found "Zotero / Items" (id=${itemsDocs.map((d) => d._id).join(' and ')}); scanning its children…`);
  }

  const keptKeys = new Set<string>();
  const toDelete: DeleteEntry[] = [];
  const toUpdate: UpdateEntry[] = [];
  const toMatch: MatchEntry[] = [];
  const tagged: TaggedPage[] = [];
  const toPushNotes: NotePushEntry[] = [];
  const toTrashNotes: NoteTrashEntry[] = [];
  const alreadyPresent: KeptEntry[] = [];
  let skippedInternal = 0;
  let notesHeldBack = 0;
  let notesTooLong = 0;
  let looksUntold = 0;
  // What is behind the held-back notes: the rems that are missing, or the page itself when none is known.
  const behindHeld = new Set<string>();
  const holdNote = (shown: string, why: string, behind: string[]): void => {
    notesHeldBack += 1;
    behind.forEach((id) => behindHeld.add(id));
    if (notesHeldBack <= HELD_LOG_CAP) log?.log('plan', `  NOTE   "${shown}" held back — ${why}.`);
  };
  let listed = 0;
  let diagged = 0;
  let leftAlone = 0;
  let collectionsUnknown = 0;
  const leftAloneKeys = new Set<string>();
  /** The abstract of the paper that a page to delete is of, where it is known: that much of the page is Remzot's own. */
  const abstracts = new Map<string, string>();
  const winnerIds = new Map<string, string>();
  const seenPages = (ctx.seenPages = new Set());
  const keylessPages = (ctx.keylessPages = new Map());
  /** The papers whose page is in a folder, or in another page: they get no second one. And all such pages, by their ids. */
  const inside = new Set<string>();
  const insidePages = new Set<string>();
  /** The other pages of a paper that has several, by its key. */
  const second = new Map<string, PluginRem[]>();
  const addSecond = (key: string, page: PluginRem): void => {
    const known = second.get(key) ?? [];
    if (!known.some((other) => other._id === page._id)) second.set(key, [...known, page]);
  };
  ctx.papersOnPages = new Map();
  const byCitekey = new Map<string, ZoteroItem[]>();
  for (const item of items) {
    const ck = item.data.citationKey?.trim();
    if (ck) byCitekey.set(ck, [...(byCitekey.get(ck) ?? []), item]);
  }
  /** The key of the paper that a page inside another one is of, '' when that can't be told. One that was tagged, but never got its key, is known by its name, as it is directly under Items. */
  const paperOf = async (page: PluginRem, name: string): Promise<string> => (await storedKey(page)) || byCitekey.get(name)?.[0].key || '';
  /** Why a paper that seems to have no page may have one all the same (JX-03). */
  const untold: string[] = [];
  /**
   * Pages of the user's own that RemNote didn't give whole: what is missing in one may be the page of a paper. (On a paper's page
   * it holds back that page's note, and nothing else: one bullet that never comes mustn't leave every new page unticked for good.)
   */
  const partly: string[] = [];

  // The papers' pages, asked for in a second way, by their tag (~50-200 ms for 1,500): RemNote leaves out of a list any rem
  // whose read failed, and a page may stand in a folder (review G-01, G-12).
  let papers: PluginRem[] = [];
  try {
    if (itemsDocs.length) papers = await papersPages(plugin);
  } catch (err) {
    untold.push(`RemNote didn't say which pages are papers' (${errMsg(err)}), so one inside a folder isn't seen this time`);
  }

  if (itemsDocs.length) {
    const children = (await Promise.all(itemsDocs.map((doc) => doc.getChildrenRem()))).flat();
    for (const child of children) seenPages.add(child._id);
    for (const page of papers)
      if (!seenPages.has(page._id) && itemsDocs.some((doc) => doc._id === page.parent)) {
        children.push(page);
        seenPages.add(page._id);
      }
    // …and those that Items names, though neither list has them.
    const { found, lost } = await namedOnly(plugin, itemsDocs, seenPages);
    for (const page of found) {
      children.push(page);
      seenPages.add(page._id);
    }
    if (lost.length) {
      untold.push(`RemNote didn't give ${lost.length} of the pages it names under Zotero › Items`);
      log?.log('plan', `Named under Items, but not given: ${lost.slice(0, 10).join(', ')}${lost.length > 10 ? ', …' : ''}.`);
    }
    log?.log('plan', `Raw children of Items (incl. Remnote-internal rems): ${children.length}.`);

    // ── Pass 0: classify children (skip internal; split keyed vs keyless). ──
    // (`name` is what a page is known by, `title` what is shown of it: MX-12.)
    const keyedDocs: { child: PluginRem; name: string; title: string; key: string }[] = [];
    const keylessDocs: { child: PluginRem; name: string; title: string }[] = [];
    let keysMissing = 0;
    for (const child of children) {
      const name = await remName(plugin, child);
      const title = await nameToShow(plugin, ctx, child, name);
      const shown = title || '(untitled)';
      // Skip Remnote's internal/auto-generated rems (powerup machinery, slots, hidden
      // status rems): getChildrenRem() returns these, but they aren't user content and must
      // never be deleted or surfaced as items.
      let internal = await askStructural(child);
      const key = internal ? '' : await storedKey(child);
      // With no key to go by, a refused answer is asked for again: one of RemNote's own must not pass for a page (review G-04).
      if (internal === undefined && !key) {
        await new Promise<void>((r) => setTimeout(r, 250));
        internal = await askStructural(child);
      }
      if (internal) {
        skippedInternal += 1;
        if (log && diagged < DELETE_DIAG_CAP) {
          log?.log(
            'plan',
            `  skip (Remnote-internal) "${shown}" — [${await describeRem(plugin, child)}] (id=${child._id}).`
          );
          diagged += 1;
        }
        continue;
      }
      if (!key) keylessPages.set(child._id, child.updatedAt);
      if (key) keyedDocs.push({ child, name, title, key });
      else if (internal === undefined) {
        leftAlone += 1;
        log?.log('plan', `  LEFT ALONE "${(await wordsOf(plugin, ctx, child)) || '(untitled)'}" — RemNote doesn't say just now whether this is a page of yours or something of its own; the next sync asks again (id=${child._id}).`);
      } else if (await readSlotStrict(child, SLOTS.version)) {
        // A page gets its version last, after its key: this is a finished one, and its key wasn't given (JX-03).
        leftAlone += 1;
        keysMissing += 1;
        log?.log('plan', `  LEFT ALONE "${shown}" — this page was synced before, but RemNote doesn't give its Zotero key; the next sync asks again. If it stays so, tick its paper under Will create, and merge this page into the new one (id=${child._id}).`);
      } else if ((await wholeRichText(plugin, child.text)) === null) {
        // Neither matched nor deleted by a name that isn't all there (review F2).
        leftAlone += 1;
        log?.log('plan', `  LEFT ALONE "${(await wordsOf(plugin, ctx, child)) || '(untitled)'}" — RemNote can't read its whole name just now; if it stays so, mend the link in its name that points at a rem that is gone (id=${child._id}).`);
      } else keylessDocs.push({ child, name, title });
    }
    if (keysMissing) untold.push(`RemNote didn't give the Zotero key of ${keysMissing} page(s) synced before`);
    // (Asked for what is under a rem that it doesn't find, RemNote answers an empty list. In a library that was synced before, all
    // of its pages may stand in folders.)
    if (!papers.length && (keyedDocs.length || (ctx.lastSyncAt > 0 && keylessDocs.length)) && !untold.length) untold.push("RemNote didn't say which pages are papers', so one inside a folder isn't seen this time");

    // ── Pass 1: duplicate-key guard — one Zotero key per doc. Keep the OLDEST doc (earliest
    // createdAt; most likely to carry accumulated links/notes); newer copies → Will delete. ──
    const winnerByKey = new Map<string, (typeof keyedDocs)[number]>();
    for (const doc of keyedDocs) {
      const prev = winnerByKey.get(doc.key);
      if (!prev) {
        winnerByKey.set(doc.key, doc);
        continue;
      }
      const loser = byAge(doc.child, prev.child) < 0 ? prev : doc;
      const winner = loser === prev ? doc : prev;
      winnerByKey.set(doc.key, winner);
      addSecond(doc.key, loser.child);
      abstracts.set(loser.child._id, itemByKey.get(doc.key)?.data.abstractNote ?? '');
      toDelete.push({ id: `d:${loser.child._id}`, name: loser.title, reason: 'duplicate-key', rem: loser.child, key: doc.key, mark: '' });
    }

    for (const [key, { child }] of winnerByKey) winnerIds.set(key, child._id);

    // ── Pass 2: reconcile each unique keyed doc against Zotero. ──
    for (const { child, name, title, key } of winnerByKey.values()) {
      const shown = title || '(untitled)';
      if (!zoteroKeys.has(key)) {
        toDelete.push({ id: `d:${child._id}`, name: title, reason: 'missing-from-zotero', rem: child, key, mark: '' });
        continue;
      }
      keptKeys.add(key);
      const item = itemByKey.get(key)!;
      // An UNFINISHED doc: create and adopt stamp the version LAST (`finishItemDoc`), so a key with no
      // version means an earlier run stopped partway. It goes under Will match, to be finished — doc
      // and key kept — and nothing else is staged for it this run (R-006). Read strictly: a failed
      // read must not pass for an unset slot.
      const storedV = await readSlotStrict(child, SLOTS.version);
      if (!storedV) {
        toMatch.push({ id: `m:${child._id}`, name: title, rem: child, item, resume: true });
        if (listed < LOG_LIST_CAP)
          log?.log(
            'plan',
            `  FINISH "${shown}" — key ${key} but no version: an earlier sync stopped partway (id=${child._id}).`
          );
        listed += 1;
        continue;
      }
      const unknown = unknownCollections(ctx, { collectionKeys: collectionsOf(item, ctx.meta) });
      if (unknown.length) {
        collectionsUnknown += 1;
        if (collectionsUnknown <= HELD_LOG_CAP)
          log?.log('plan', `  "${shown}": its Collections are left as they are, since Zotero's list of collections doesn't name ${unknown.join(', ')} (id=${child._id}).`);
      }
      // Cheap gate: diff only if Zotero's version advanced, or the doc predates metadata
      // (version may match but the Title slot is still empty → needs backfill), or the doc
      // predates the DOI slot (item has a DOI but the slot is empty → backfill).
      let needDiff = Number(storedV) !== item.version;
      if (!needDiff)
        needDiff = !(await slotToComparable(plugin, ctx, await getSlotRichText(child, SLOTS.title)));
      if (!needDiff && itemDoi(item.data)) {
        // Re-diff when the DOI slot is empty (pre-DOI doc) OR still plain text (pre-hyperlink
        // doc) — both upgrade to the clickable bare-DOI link rem via a normal field update.
        const doiRt = await getSlotRichText(child, SLOTS.doi);
        needDiff = !(await slotToComparable(plugin, ctx, doiRt)) || !hasRefElement(doiRt);
      }
      if (!needDiff) {
        // Migrate/refresh the Date path: re-diff when the stored Date slot doesn't already equal the
        // freshly-computed Year-Month-Day path — covers docs synced before the Date feature (their
        // `year` slot still holds a single ref into the old Zotero/Years tree) plus any date change,
        // and a date that is gone in Zotero (review G-08).
        const stored = await slotToComparable(plugin, ctx, await getSlotRichText(child, SLOTS.year));
        needDiff = stored !== parseDateParts(item.meta?.parsedDate, item.data.date).join('-');
      }
      // Date Added is filled on the first sync that knows it (R-071) and set right when it isn't the item's day.
      if (!needDiff) needDiff = !!(await dateAddedChange(plugin, ctx, child, item.data.dateAdded ?? ''));
      // Renaming or moving a collection in Zotero doesn't move its items' versions (review 01-21).
      if (!needDiff) needDiff = !!(await collectionsChange(plugin, ctx, child, { collectionKeys: collectionsOf(item, ctx.meta) }));
      if (!needDiff)
        // Repair gate: a slot ref that no longer resolves (dangling — renders "Loading") means
        // the doc needs its metadata rewritten against live lookup rems.
        needDiff = await hasDanglingRef(plugin, ctx, child, [
          SLOTS.type,
          SLOTS.authors,
          SLOTS.publication,
          SLOTS.year,
        ]);
      const changes = needDiff ? await diffItem(plugin, ctx, child, extractMetadata(item, ctx.meta)) : [];
      // Name reconciliation: keep the doc title == the REAL Zotero/Better-BibTeX citation key. Gated
      // on a real `data.citationKey` ON PURPOSE — a GENERATED citekey (displayName's fallback) is for
      // NAMING new docs, NOT for mass-renaming every pre-existing title-named doc. So this only fires
      // when Zotero exposes a real key that the doc doesn't already match (BBT pinned/changed it, or
      // the user edited it, or a local rename drifted from it) — both directions, caught independently
      // of the version gate.
      const realKey = item.data.citationKey?.trim();
      if (realKey && nameKey(name) !== nameKey(realKey))
        changes.unshift({ field: 'name', fromDisplay: shown, toDisplay: realKey });
      // Status: an EMPTY one is filled with the default, as on create — never one the user set (R-006).
      // Checked on every kept doc, independent of the version gate: a doc an older run left without a
      // Status is otherwise up to date. A Status that can't be told is not taken for an empty one.
      // Status, Rating and Tags are read once, from the doc's property rows (R-064).
      const user = await readUserSlots(plugin, ctx, child);
      const statusEmpty = (await statusIsEmpty(plugin, ctx, child, user)) === true;
      if (statusEmpty) changes.push({ field: 'status', fromDisplay: '(empty)', toDisplay: DEFAULT_STATUS });
      if (changes.length > 0) {
        toUpdate.push({ id: `u:${child._id}`, name: title, rem: child, item, changes });
        if (listed < LOG_LIST_CAP)
          log?.log(
            'plan',
            `  UPDATE "${shown}" — ${changes.map((c) => c.field).join(', ')} (id=${child._id}).`
          );
      } else {
        alreadyPresent.push({ id: `k:${child._id}`, key, name: title });
        if (listed < LOG_LIST_CAP) log?.log('plan', `  KEEP   "${shown}" — key ${key} up to date.`);
      }

      tagged.push({ page: child, name: title, item, user, statusEmpty });

      // Notes → Zotero (one-way, like tags). The note is what it should be when it shows what the page shows
      // (`sameLook`), and no timestamp is asked: rem.updatedAt advances on cross-device save (finding F1). What
      // Zotero's editor has saved reads otherwise, so there the hash in the note decides, which tells only whether the
      // page's text has changed. (It is in the note itself, so this needs no new powerup slot: those are permanent.)
      if (ctx.notesByParent) {
        try {
          const why: { reason?: NoNoteReason } = {};
          const probe = await buildNoteForDoc(plugin, ctx, child, name, item.data.abstractNote, undefined, why);
          const existing = await ownNote(plugin, child, ctx.notesByParent.get(key));
          const resaved = existing?.mark.resaved ? { resaved: true } : {};
          if (!probe) {
            // Nothing of the user's to push. A note Remzot wrote earlier would otherwise stay in
            // Zotero for good, so it is offered for the trash — unticked in the popup, and only when
            // a second, strict read agrees the body holds nothing (R-031).
            if (existing && why.reason) {
              if (await confirmNoUserNotes(plugin, ctx, child, name, item.data.abstractNote)) {
                toTrashNotes.push({
                  id: `nd:${child._id}`,
                  name: title,
                  rem: child,
                  itemKey: key,
                  noteKey: existing.key,
                  noteVersion: existing.version,
                  reason: why.reason,
                  abstract: item.data.abstractNote,
                  preview: notePreview(existing.note),
                  lines: linesBeside(existing.note, item.data.abstractNote),
                  ...resaved,
                });
                log?.log(
                  'plan',
                  `  NOTE   "${shown}" — nothing of yours left (${why.reason}); its Zotero note ${existing.key} is offered for the trash.`
                );
              } else holdNote(shown, 'the doc read empty once, but not a moment later', [child._id]);
            }
          } else if (!probe.empty || probe.unresolved) {
            // The text the note was written from, in today's format or an older one, is still the page's: then only the
            // look can differ. That isn't worth an edit that the user may have made in Zotero; and it must be told whole,
            // and the same twice.
            const formatOnly = !!existing && [probe.hash, ...probe.legacyHashes].includes(existing.mark.hash);
            const inStep = !!existing && (existing.mark.resaved ? formatOnly : sameLook(existing.note, probe.html));
            const nextTime = (what: string): void => {
              looksUntold += 1;
              if (looksUntold <= HELD_LOG_CAP) log?.log('plan', `  NOTE   "${shown}" left as it is — ${what}.`);
            };
            if (!inStep && formatOnly && probe.unsure) nextTime("RemNote didn't tell all of how it looks");
            else if (!inStep) {
              const built = probe.unresolved
                ? probe
                : (await readAgain(plugin, ctx, child, name, item.data.abstractNote, probe)) ?? {
                    ...probe,
                    unresolved: 1, // the second reading found nothing at all
                    differs: true,
                  };
              if (formatOnly && !built.unresolved && !sameLook(built.html, probe.html)) nextTime('its look read differently a moment later');
              else if (built.unresolved) {
                // A linked rem or a bullet came back empty, so the "difference" may be nothing but the
                // missing lines — never stage a note read like that (R-034). A link to a missing rem that
                // RemNote did not mark as deleted keeps the note held back until the link is removed, or the
                // page's own Sync sends the note as it reads.
                const where = notesHeldBack < HELD_LOG_CAP ? await whereLinked(plugin, ctx, child, built.unresolvedIds) : '';
                holdNote(shown, heldBackWhy(built) + where, built.unresolvedIds.length ? built.unresolvedIds : [child._id]);
              } else if (built.tooLong) {
                notesTooLong += 1;
                log?.log(
                  'plan',
                  `  NOTE   "${shown}" SKIPPED — ${built.html.length} chars exceeds Zotero's 500,000-char note limit.`
                );
              } else {
                toPushNotes.push({
                  id: `n:${child._id}`,
                  name: title,
                  rem: child,
                  itemKey: key,
                  noteKey: existing?.key,
                  noteVersion: existing?.version,
                  html: built.html,
                  hash: probe.hash,
                  lineCount: built.lineCount,
                  ...(formatOnly ? { formatOnly: true } : existing?.strayed ? { strayed: noteLines(existing.note).length } : {}),
                  ...resaved,
                });
                if (listed < LOG_LIST_CAP)
                  log?.log(
                    'plan',
                    `  NOTE   "${shown}" — ${
                      formatOnly ? 'update note, format only' : existing ? 'update note' : 'create note'
                    } (${built.lineCount} line(s))${existing?.mark.resaved ? `, left unticked: the note ${existing.key} was opened or edited in Zotero since` : ''}${
                      existing?.strayed && !formatOnly ? `, left unticked: the note ${existing.key} was written from another page, which RemNote doesn't have` : ''
                    }.`
                  );
              }
            }
          }
        } catch (err) {
          holdNote(shown, `it could not be compared: ${errMsg(err)}`, [child._id]);
        }
      }
      listed += 1;
    }

    // ── Pass 3: keyless docs — try to ADOPT by citation key before deleting. A doc created by
    // a citation picker is named by the item's citekey; deleting+recreating it would break every
    // existing reference to it. Exact name == data.citationKey, against items without a page.
    // Unmatched keyless docs → Will delete (no-key).
    // Which page is which paper's must be certain: with several papers under one citation key, or
    // several such pages for a paper without one, the pages are left alone, and no other page is
    // made for those papers (review F9). A paper whose page is inside another one has a page (JX-04). ──
    // (Those that the list by tag left out, but the notes came upon inside another page, count as well: MX-08.)
    for (const page of ctx.papersOnPages.values()) if (!papers.some((known) => known._id === page._id)) papers.push(page);
    const deeper = await pagesDeeper(plugin, itemsDocs, papers);
    let keysHidden = 0;
    for (const page of [...deeper.inside, ...deeper.unplaced]) {
      const name = await remName(plugin, page);
      const placed = !deeper.unplaced.includes(page);
      const key = await paperOf(page, name);
      // (And of one with a version RemNote only doesn't give the key: whose page it is can't be told then.)
      const hidden = !key && !!(await readSlotStrict(page, SLOTS.version));
      if (hidden) keysHidden += 1;
      const twice = keptKeys.has(key);
      if (twice) addSecond(key, page);
      else if (key) inside.add(key);
      if (placed) insidePages.add(page._id);
      else leftAlone += 1;
      const whose = key ? `this page of paper ${key}` : hidden ? "this page, whose Zotero key RemNote doesn't give," : 'this page, which has no Zotero key,';
      log?.log(
        'plan',
        `  LEFT ALONE "${await nameToShow(plugin, ctx, page, name)}" — ${
          placed
            ? `${whose} is inside ${await documentOf(plugin, ctx, page, true)}, not directly under Zotero › Items`
            : `RemNote doesn't give what ${whose} stands in, so it can't be told whether that is under Zotero › Items`
        }${twice ? ', where the paper has another one' : `, so it is not synced${key ? ', and its paper gets no second one' : ''}`} (id=${page._id}).`
      );
    }
    if (keysHidden) untold.push(`RemNote didn't give the Zotero key of ${keysHidden} page(s) synced before, which stand in a folder or another page`);
    const pagesByName = new Map<string, number>();
    for (const { name } of keylessDocs) pagesByName.set(name, (pagesByName.get(name) ?? 0) + 1);
    for (const { child, name, title } of keylessDocs) {
      const shown = title || '(untitled)';
      const papers = byCitekey.get(name) ?? [];
      const free = papers.filter((item) => !keptKeys.has(item.key) && !inside.has(item.key));
      if (free.length && (papers.length > 1 || pagesByName.get(name)! > 1)) {
        leftAlone += 1;
        free.forEach((item) => leftAloneKeys.add(item.key));
        if (leftAlone <= LOG_LIST_CAP) // the popup says that the Log names them, however many papers there are (GX-08)
          log?.log(
            'plan',
            `  LEFT ALONE "${shown}" — ${
              papers.length > 1 ? `${papers.length} papers in Zotero have this citation key` : `${pagesByName.get(name)} pages without a Zotero key have this name`
            }, so which belongs to which can't be told; ${
              papers.length > 1 ? 'a citation key of its own for each paper' : 'renaming or deleting all of them but one'
            } settles it (id=${child._id}).`
          );
      } else if (free.length) {
        toMatch.push({ id: `m:${child._id}`, name: title, rem: child, item: free[0] });
        if (listed < LOG_LIST_CAP)
          log?.log(
            'plan',
            `  MATCH  "${shown}" — name equals citekey of Zotero ${free[0].key}; will adopt (id=${child._id}).`
          );
      } else {
        abstracts.set(child._id, papers[0]?.data.abstractNote ?? '');
        for (const item of papers) addSecond(item.key, child); // (its tags may be of that paper: MX-09)
        toDelete.push({ id: `d:${child._id}`, name: title, reason: 'no-key', rem: child, key: '', mark: '', ...(papers.length ? { twin: true } : {}) });
      }
      listed += 1;
    }

    if (children.length > LOG_LIST_CAP)
      log?.log('plan', `  … (${children.length - LOG_LIST_CAP} more children not individually listed)`);
  }

  const matchedKeys = new Set(toMatch.map((m) => m.item.key));
  let toCreate: CreateEntry[] = [];
  for (const item of items) {
    if (keptKeys.has(item.key) || matchedKeys.has(item.key) || leftAloneKeys.has(item.key) || inside.has(item.key)) continue;
    const collections = [...new Set(collectionsOf(item, ctx.meta))]
      .map((k) => collectionPath(ctx, k))
      .filter(Boolean)
      .sort();
    toCreate.push({ id: `c:${item.key}`, key: item.key, name: displayName(item), item, collections });
  }

  log?.log('plan', `Existing docs already up to date: ${alreadyPresent.length}.`);
  log?.log('plan', `Existing docs to update (metadata changed): ${toUpdate.length}.`);
  const toFinish = toMatch.filter((m) => m.resume).length;
  log?.log('plan', `Keyless docs matched by citekey → to adopt: ${toMatch.length - toFinish}.`);
  log?.log('plan', `Docs an earlier sync left unfinished → to finish: ${toFinish}.`);
  log?.log('plan', `Remnote-internal rems skipped (not user content): ${skippedInternal}.`);
  log?.log('plan', `Docs to delete (no live Zotero key): ${toDelete.length}.`);
  log?.log('plan', `Zotero items missing from Remnote → to create: ${toCreate.length}.`);
  for (let i = 0; i < toCreate.length && i < LOG_LIST_CAP; i++) {
    const c = toCreate[i];
    log?.log('plan', `  CREATE "${c.name}" — key ${c.key}, type ${c.item.data.itemType}.`);
  }
  if (toCreate.length > LOG_LIST_CAP)
    log?.log('plan', `  … (${toCreate.length - LOG_LIST_CAP} more to create not individually listed)`);

  const emptyLibrarySkippedDeletes = items.length === 0 && toDelete.length > 0;
  if (emptyLibrarySkippedDeletes) {
    log?.log(
      'plan',
      `SAFETY GUARD: Zotero returned 0 items but ${toDelete.length} doc(s) would be deleted — suppressing ALL deletions (likely a credentials/network failure, not a truly empty library).`
    );
  }

  // PARTIAL-FETCH GUARD: a doc is staged `missing-from-zotero` only because its key wasn't in the
  // fetched set, and `no-key` because no paper there has its name — so an INCOMPLETE fetch (transient
  // short page, rate-limit truncation, re-scoped library) would falsely delete real docs. Detect
  // incompleteness two ways and suppress those deletions (duplicate-key deletes don't depend on it):
  //  (1) PRECISE: Zotero has more papers than it handed over (`fetchTopItems`' last count) ⇒ the fetch was truncated.
  //      After a genuine shrink the two are the same, so this never trips on real deletions.
  //  (2) FALLBACK (no Total-Results header): on a non-first run, ≥half of the keyed docs we saw
  //      suddenly missing (and an absolute floor) is treated as suspicious rather than real.
  // The same mass WITH a total, or another library in the settings, is a complete answer to the wrong
  // question: `suspect`, below.
  const reportedTotal = opts?.reportedTotal ?? 0;
  const missingFromZotero = toDelete.filter((d) => d.reason === 'missing-from-zotero');
  ctx.missingPages = new Set(missingFromZotero.map((d) => d.rem._id));
  ctx.keptPages = keptKeys.size;
  const keyedSeen = keptKeys.size + missingFromZotero.length;
  const fetchTruncated = reportedTotal > 0 && items.length < reportedTotal;
  const massMissing = keyedSeen >= MASS_MISSING_MIN && missingFromZotero.length / keyedSeen >= MASS_MISSING_SHARE;
  const massMissingNoTotal = reportedTotal === 0 && ctx.lastSyncAt > 0 && massMissing;
  const unvouched = toDelete.filter((d) => d.reason !== 'duplicate-key');
  const partialFetchSkippedDeletes =
    !emptyLibrarySkippedDeletes && unvouched.length > 0 && (fetchTruncated || massMissingNoTotal);
  if (partialFetchSkippedDeletes) {
    log?.log(
      'plan',
      `SAFETY GUARD: fetched ${items.length} item(s) but ${
        reportedTotal ? `Zotero reports Total-Results=${reportedTotal}` : 'could not confirm the library total'
      }; ${missingFromZotero.length} keyed doc(s) appear missing, ${unvouched.length - missingFromZotero.length} have no key — suppressing those deletions (likely a truncated/throttled fetch, not real removals). Re-run a complete sync to delete genuinely-removed items.`
    );
  }

  const suspect =
    ctx.libraryId && ctx.libraryId !== ctx.userId
      ? `The Zotero User ID in the settings (${ctx.userId}) is not the one these pages were synced with (${ctx.libraryId}). An Apply settles that once every page here has its paper in the new library (${missingFromZotero.length} have none now)`
      : massMissing
      ? `${missingFromZotero.length} of the ${keyedSeen} papers here are not in this Zotero library`
      : !itemsDocs.length && ctx.lastSyncAt > 0
      ? 'RemNote gives no Zotero › Items, although this library was synced before'
      : undefined;
  // (The popup shows the two User IDs, to compare them with the settings. The Log is made to be shown: JX-12.)
  const bare = suspect?.replace(` (${ctx.userId})`, '').replace(` (${ctx.libraryId})`, '');
  if (suspect) log?.log('plan', `SAFETY GUARD: ${bare}. Creations, matches and deletions are left unticked.`);

  // What each of these pages holds, for Apply to compare (review F8). One that can't be read is not offered.
  const saysAnything = (rt?: RichTextInterface): boolean => !!rt?.some((el) => typeof el !== 'string' || !!el.trim());
  const namesGiven = new Set(items.map(displayName));
  const finalDelete: DeleteEntry[] = [];
  let deletesListed = 0;
  const tellDelete = (line: string): void => {
    if (deletesListed < LOG_LIST_CAP) log?.log('plan', line);
    deletesListed += 1;
  };
  for (const entry of toDelete) {
    entry.inLog = `"${(entry.reason === 'no-key' ? await wordsOf(plugin, ctx, entry.rem) : entry.name) || '(untitled)'}"`;
    const shown = entry.inLog;
    const at = `(id=${entry.rem._id})`;
    if (emptyLibrarySkippedDeletes || (partialFetchSkippedDeletes && entry.reason !== 'duplicate-key')) {
      tellDelete(
        `  KEPT   ${shown} — ${entry.key ? `its paper ${entry.key} is not among those Zotero gave` : 'no Zotero key stored'}, but they aren't all of them ${at}.`
      );
      continue;
    }
    try {
      const whole = await allUnder(plugin, entry.rem);
      const { under } = whole;
      // The pages of papers that stand in it would go with it (review G-01).
      const papers = await papersAmong(under);
      if (papers.length) {
        // (It is spoken of with the pages in it. RemNote may have named one only now.)
        for (const page of papers) {
          const key = await paperOf(page, await remName(plugin, page));
          if (keptKeys.has(key)) addSecond(key, page);
          else if (zoteroKeys.has(key)) inside.add(key);
          insidePages.add(page._id);
        }
        const names = await Promise.all(papers.slice(0, 3).map(async (p) => quoted(await nameToShow(plugin, ctx, p, await remName(plugin, p)))));
        log?.log(
          'plan',
          `  LEFT ALONE ${shown} — it holds the page${papers.length === 1 ? '' : 's'} of ${papers.length} paper(s): ${names.join(', ')}${papers.length > 3 ? ' and more' : ''}. Move ${papers.length === 1 ? 'it' : 'them'} directly under Zotero › Items to have ${papers.length === 1 ? 'it' : 'them'} synced ${at}.`
        );
        continue;
      }
      entry.mark = await contentMark(entry.rem, whole, ctx.foldsTo);
      if (entry.reason === 'duplicate-key') entry.keptId = winnerIds.get(entry.key);
      entry.linked = await linkedWhy(plugin, ctx, entry.rem, under);
      entry.holds = await ownBullets(plugin, entry.rem, under, abstracts.get(entry.rem._id) ?? '');
      entry.back = saysAnything(entry.rem.backText);
      // (One that Remzot was just making when it was cut short has a paper's name by now, or none.)
      if (entry.reason === 'no-key')
        entry.loose = isPortal(entry.rem)
          ? 'a portal'
          : saysAnything(entry.rem.text) && !namesGiven.has(entry.name) && !(await entry.rem.isDocument())
          ? 'a bullet'
          : undefined;
      entry.lost = whole.lost.length;
      if (entry.lost && entry.reason === 'no-key') partly.push(shown);
      finalDelete.push(entry);
      const why = entry.keptId
        ? `duplicate of key ${entry.key}, kept oldest doc id=${entry.keptId}`
        : entry.key
        ? `key ${entry.key} no longer in Zotero`
        : `no Zotero key stored${entry.twin ? ', and the paper with this citation key has a page already' : ''}`;
      const kept = [
        entry.loose && `it is ${entry.loose}, not a page`,
        entry.holds && 'it has bullets on it',
        entry.back && 'it has a text on its back',
        entry.lost && `RemNote names ${entry.lost} more on it, but doesn't give them (${whole.lost.slice(0, 3).join(', ')}${entry.lost > 3 ? ', …' : ''})`,
        entry.linked,
      ]
        .filter(Boolean)
        .join('; ');
      tellDelete(`  DELETE ${shown} — ${why}; bullets on it: ${entry.holds} ${at}.${kept && ` Left unticked: ${kept}.`}`);
    } catch (err) {
      leftAlone += 1;
      if (entry.reason === 'no-key') partly.push(shown);
      log?.log('plan', `  LEFT ALONE ${shown} — what is under it can't be read (${errMsg(err)}; id=${entry.rem._id}).`);
    }
  }

  if (partly.length)
    untold.push(`RemNote didn't give all that is in ${partly.slice(0, 2).join(' and ')}${partly.length > 2 ? ` and ${partly.length - 2} more under Zotero › Items` : ''}`);

  // (RemNote may have named a page in a folder only now.)
  toCreate = toCreate.filter((e) => !inside.has(e.key));
  for (const m of toMatch.filter((m) => !m.resume && inside.has(m.item.key))) {
    toMatch.splice(toMatch.indexOf(m), 1);
    leftAlone += 1;
    log?.log('plan', `  LEFT ALONE "${m.name}" — the paper with this citation key has a page inside another one after all (id=${m.rem._id}).`);
  }
  const pagesUntold = untold.join('; ') || undefined;
  ctx.pagesUntold = !!pagesUntold;
  // (Only now: a second page of a paper may have been found just before, in a folder.)
  const tags = await compareTags(plugin, ctx, tagged, second, log);
  if (pagesUntold) log?.log('plan', `SAFETY GUARD: ${pagesUntold}. So a paper may have a page that wasn't seen: creations and matches are left unticked, and so are pushes that take a tag away.`);

  // What is left over in the lookup documents. Zotero's list has to be the whole one, or a name would only seem to be gone.
  const folding = new Set(toFoldDuplicates.flatMap((d) => [d.duplicate._id, d.canonical._id]));
  const toDropUnused =
    items.length > 0 && !fetchTruncated && !suspect ? await findUnused(plugin, ctx, lookupEntries, items, folding) : [];
  if (toDropUnused.length) {
    const perDoc = [...new Set(toDropUnused.map((u) => u.docName))].map((doc) => `${doc} ${toDropUnused.filter((u) => u.docName === doc).length}`);
    log?.log('plan', `Lookup bullets that no paper names and nothing links to, offered for deletion, unticked: ${perDoc.join(', ')}.`);
  }

  // NOTES GUARD (R-034): held-back notes were never staged, but a run that held back many — or that
  // would rewrite a large share of the existing Zotero notes at once — is a sign RemNote was not
  // answering lookups, so even the notes it did build are left for the user to tick.
  // Rewrites that only change a note's format are expected after a format change — hundreds at once —
  // so they are not counted as a mass rewrite.
  const existingNotes = ctx.notesByParent?.size ?? 0;
  const formatOnlyNotes = toPushNotes.filter((n) => n.formatOnly).length;
  const noteRewrites = toPushNotes.filter((n) => n.noteKey && !n.formatOnly).length;
  const massNoteRewrite =
    noteRewrites >= MASS_NOTE_REWRITE_MIN && noteRewrites >= existingNotes * MASS_NOTE_REWRITE_SHARE;
  const notesSuspect =
    notesHeldBack >= NOTES_HELD_SUSPECT && behindHeld.size >= NOTES_HELD_SUSPECT
      ? `${notesHeldBack} note(s) were held back because RemNote returned nothing for part of their doc`
      : massNoteRewrite
      ? `${noteRewrites} of the ${existingNotes} notes in Zotero would be rewritten${notesHeldBack ? `, and ${notesHeldBack} were held back` : ''}`
      : undefined;
  if (ctx.notesUnsure) log?.log('plan', `SAFETY GUARD: ${NOTES_UNSURE}. So new notes are left unticked: each may be a second copy.`);
  const notesMissing = ctx.notesMissing?.length ?? 0;
  if (notesMissing)
    log?.log(
      'plan',
      `SAFETY GUARD: Zotero names ${notesMissing} note(s) that it did not hand over (${ctx.notesMissing!.slice(0, 10).join(', ')}${notesMissing > 10 ? ', …' : ''}). One of them may be the note of a page here, so new notes are left unticked.`
    );
  if (notesHeldBack > HELD_LOG_CAP)
    log?.log('plan', `  … (${notesHeldBack - HELD_LOG_CAP} more held-back notes not individually listed)`);
  if (notesSuspect) {
    log?.log(
      'plan',
      `SAFETY GUARD: ${notesSuspect} — note pushes look unreliable this run and are left unticked. Wait a minute and run Get from Zotero again.`
    );
  }
  if (notesHeldBack) {
    log?.log(
      'plan',
      `${notesHeldBack} note(s) held back — part of the doc could not be read: RemNote is still loading, or a link points at a rem that is gone. If it stays so: where a link is in the way, mend it or take it out, or press Sync twice on the paper's page, which sends its note as it reads; where a part of the doc did not come back, restart RemNote (it looks for a bullet on the disk only once) and sync again.`
    );
  }
  if (looksUntold)
    log?.log(
      'plan',
      `${looksUntold} note(s) left as they are — RemNote didn't tell how their page looks, or told it otherwise a moment later; the next sync compares them again. If it stays so, press Sync on the paper's page, which sends its note as it reads.`
    );
  ctx.openChanges = new Set(toUpdate.filter((e) => e.changes.some((c) => !ALWAYS_COMPARED.has(c.field))).map((e) => e.rem._id));

  log?.log(
    'plan',
    `Plan summary → create=${toCreate.length}, update=${toUpdate.length}, match=${toMatch.length} (finish=${toFinish}), push=${tags.toPushTags.length}, tagPushesHeldBack=${tags.tagPushesHeldBack}, tagPushesSuspect=${tags.tagPushesSuspect}, tagLossSuspect=${!!tags.tagLossSuspect}, notes=${toPushNotes.length} (formatOnly=${formatOnlyNotes}), notesToTrash=${toTrashNotes.length}, notesHeldBack=${notesHeldBack}, looksUntold=${looksUntold}, notesTooLong=${notesTooLong}, delete=${finalDelete.length}, skippedInternal=${skippedInternal}, emptyLibrarySkippedDeletes=${emptyLibrarySkippedDeletes}, partialFetchSkippedDeletes=${partialFetchSkippedDeletes}, notesSuspect=${!!notesSuspect}.`
  );

  return {
    toCreate,
    createGroups: buildGroups(ctx, toCreate),
    toUpdate,
    updateGroups: buildGroups(ctx, toUpdate),
    toMatch,
    toDelete: finalDelete,
    toDropUnused,
    toRenameDocs,
    toFoldDuplicates,
    ...tags,
    toPushNotes,
    toTrashNotes,
    alreadyPresent,
    emptyLibrarySkippedDeletes,
    partialFetchSkippedDeletes,
    suspect,
    leftAlone,
    pagesInside: insidePages.size,
    ...(pagesUntold ? { pagesUntold } : {}),
    duplicatesLeft,
    collectionsUnknown,
    notesHeldBack,
    looksUntold,
    notesTooLong,
    notesSuspect,
    notesMissing,
    ...(ctx.notesBarred ? { notesBarred: NOTES_BARRED } : {}),
    ...(ctx.notesUnsure ? { notesUnsure: NOTES_UNSURE } : {}),
  };
}

// ───────────────────────── Shared create-a-doc helpers ─────────────────────────
// Lifted to module scope so the bulk-sync create/adopt paths AND the on-page "Add related item"
// flow run through ONE code path (no copy-paste drift).

/**
 * Write-once abstract: a plain text bullet APPENDED to the doc body (create/adopt only). On a fresh
 * doc that is the first bullet; on the ADOPT path it lands BELOW the user's existing notes — the
 * position-less `setParent` used until 2026-09-05 prepended it above them. Appended only if no
 * top-level bullet already holds it, so finishing a doc an earlier run left half-made (R-006) can't
 * add it twice.
 */
async function appendAbstractRem(plugin: RNPlugin, parent: PluginRem, abstract: string): Promise<void> {
  if (!abstract.trim()) return;
  const want = nameKey(abstract);
  // A bullet's text as plain text — strings and formatted runs only; anything else (a reference, an
  // image) means it is not the abstract.
  const plain = (rt: RichTextInterface): string | null => {
    let s = '';
    for (const el of rt) {
      if (typeof el === 'string') s += el;
      else if ((el as { i?: string }).i === 'm') s += (el as { text?: string }).text ?? '';
      else return null;
    }
    return s;
  };
  for (const child of await parent.getChildrenRem()) {
    const text = plain(child.text ?? []);
    if (text !== null && nameKey(text) === want) return;
  }
  await newRemUnder(plugin, parent, abstract);
}

/**
 * Status write-back: ADD the doc's Status (In Progress on a first sync) to the item's existing Zotero
 * tags — additive, never replace-exactly, so Zotero-side tags survive. Writes nothing to the doc: it
 * returns the item's new server version for the caller to stamp. The outcome is for counting; a
 * failure is logged but NON-fatal (the doc is fine; a later user edit re-pushes).
 */
async function writeStatusTagBack(
  plugin: RNPlugin,
  item: ZoteroItem,
  status: string,
  log?: SyncLog
): Promise<{ outcome: 'tagged' | 'skipped' | 'failed'; version?: number }> {
  try {
    const existing = (item.data.tags ?? []).map((t) => t.tag);
    if (!status || existing.includes(status)) return { outcome: 'skipped' };
    const version = await pushItemTags(plugin, item.key, item.version, [...existing, status], log);
    return { outcome: 'tagged', version };
  } catch (err) {
    log?.log(
      'apply',
      `  STATUS TAG-BACK FAILED for Zotero ${item.key}: ${errMsg(err)} (the page is fine; the next sync finds the tag missing and offers it).`
    );
    return { outcome: 'failed' };
  }
}

/**
 * A powerup by code, or undefined when no running plugin registers it. `getPowerupByCode` THROWS
 * ("Cannot find powerup") then — it does not answer undefined as its type says, even though the
 * powerup's rems stay in the KB (found in Remwise, 2026-11-24: its `findPowerup`).
 */
async function findPowerup(plugin: RNPlugin, code: string): Promise<PluginRem | undefined> {
  try {
    return (await plugin.powerup.getPowerupByCode(code)) ?? undefined;
  } catch {
    return undefined;
  }
}

/**
 * Whether a running plugin registers `slot` on `powerup`, asked by the codes. The slots this is asked about are
 * VISIBLE (IE's two in mo's fork), and RemNote answers `getPowerupSlotByCode` for a visible slot; it THROWS for a
 * hidden slot and for a code the running plugin doesn't register (both live, 2026-11-30; IE's own
 * powerup_slot_compat.ts records the hidden-slot refusal). A lookup that fails for any other reason
 * answers false too, so the log says a slot was not FOUND, not that it isn't there. Deliberately NOT
 * looked up by name: the fork's slot rems stay in the KB
 * after the original IE replaces it, and RemNote silently drops a write to a slot the running IE doesn't
 * register — a name match there made the log claim First Added and Rotation were written when nothing was.
 */
async function hasSlot(plugin: RNPlugin, powerup: string, slot: string): Promise<boolean> {
  try {
    return !!(await plugin.powerup.getPowerupSlotByCode(powerup, slot));
  } catch {
    return false;
  }
}

/**
 * The Zotero Item powerup, once it has every property this version writes — else an error that says to reload
 * the plugin (R-020). RemNote adds a property only when the plugin loads, and refuses each write to one it
 * doesn't know. Date Added is the newest property. When RemNote fails to answer at all, that is asked again and
 * then said: a reload wouldn't help (review F30).
 */
export async function registeredPowerup(plugin: RNPlugin): Promise<PluginRem> {
  for (let attempt = 0; ; attempt++) {
    let missing = 'is not registered';
    try {
      const powerup = await plugin.powerup.getPowerupByCode(ZOTERO_ITEM_POWERUP);
      if (powerup) {
        missing = 'has no Date Added property yet';
        if (await plugin.powerup.getPowerupSlotByCode(ZOTERO_ITEM_POWERUP, SLOTS.dateAdded)) return powerup;
      }
    } catch (err) {
      // RemNote's two ways of saying it has no such powerup, or no such property.
      if (!/cannot find powerup|only supports visible/i.test(errMsg(err))) {
        if (attempt) throw new Error(`RemNote didn't say whether the Zotero Item powerup is ready (${errMsg(err)}). Try again in a moment. No changes were made.`);
        await new Promise<void>((r) => setTimeout(r, 300));
        continue;
      }
    }
    throw new Error(
      `The Zotero Item powerup ${missing} — reload the plugin (toggle it off and on in Settings → Plugins) and try ` +
        'again. No changes were made.'
    );
  }
}

/**
 * One of an incremental folder's IE slots as trimmed text, '' when it has none. `getPowerupProperty`
 * answers UNDEFINED — not '' as its type says — for a slot never set, and the original IE has no
 * Rotation slot at all; unguarded, a folder tagged incremental without a priority made every enrolment
 * fail on `.trim()` (found in Remwise, 2026-11-24: its `readIeSlot`). A failed read counts as empty.
 */
async function readIeSlot(rem: PluginRem, slot: string): Promise<string> {
  try {
    const v = await rem.getPowerupProperty(IE.powerup, slot);
    return typeof v === 'string' ? v.trim() : '';
  } catch {
    return '';
  }
}

/**
 * Whether a rem carries IE's powerup and nothing else of it: an enrolment that was cut off right after the tag (review
 * F32). IE itself, and Remzot, write the priority and the history together. A read that fails tells nothing: false.
 */
async function isBareIncremental(rem: PluginRem): Promise<boolean> {
  try {
    for (const slot of [IE.prioritySlot, IE.repHistSlot])
      if (((await rem.getPowerupProperty(IE.powerup, slot)) ?? '').trim()) return false;
    return true;
  } catch {
    return false;
  }
}

/** Today's daily document as a reference — IE's dates point at it. Asked twice: RemNote makes a missing
 *  daily doc on the first ask, and IE's code notes two asks at once can leave one answered with nothing. */
async function todayDocRef(plugin: RNPlugin): Promise<RichTextInterface | undefined> {
  for (let attempt = 0; attempt < 2; attempt++) {
    if (attempt) await new Promise<void>((r) => setTimeout(r, 250));
    const dailyDoc = await plugin.date.getDailyDoc(new Date());
    if (dailyDoc) return await plugin.richText.rem(dailyDoc).value();
  }
  return undefined;
}

/**
 * Resolve (once per run, memoized on ctx) the inputs `makeIncremental` needs. Returns null when the
 * `initIncremental` setting is off OR Incremental Everything isn't running — cached too, so a run
 * without IE says so once instead of failing on every item. When a parent folder (Items, else Zotero) is
 * tagged incremental, its priority is inherited (the user opted into priority inheritance), and so is
 * its Rotation unless that is "Default" — as IE's own getInitialPriority / getInitialRotation do. The
 * priority is read as IE reads one (`parseInt`: "35.5" → 35, "12abc" → 12; no number → the default).
 * Not followed: IE's own enrolment also looks at CARD priorities (the rem's own, and its ancestors'),
 * which Remzot doesn't — rare for papers.
 */
async function getIncSetup(plugin: RNPlugin, ctx: SyncContext, log?: SyncLog): Promise<IncSetup | null> {
  if (ctx.incSetup !== undefined) return ctx.incSetup; // cached (object or null)
  let setup: IncSetup | null = null;
  if (await plugin.settings.getSetting<boolean>(SETTINGS.initIncremental)) {
    const pu = await findPowerup(plugin, IE.powerup);
    if (!pu) {
      log?.log('apply', 'Incremental Everything is not installed or not running — skipped making items incremental.');
    } else {
      // Closest incremental-tagged ancestor of new item docs: Items (their parent), else Zotero (root).
      const [itemsRem] = await findItemsDocs(plugin);
      const rootRem = await findRoot(plugin);
      let incParent: PluginRem | undefined;
      if (itemsRem && (await itemsRem.hasPowerup(IE.powerup))) incParent = itemsRem;
      else if (rootRem && (await rootRem.hasPowerup(IE.powerup))) incParent = rootRem;

      // mo's fork of IE registers two more slots; checked by IE's own codes, written only if there.
      const firstAdded = await hasSlot(plugin, IE.powerup, IE.firstAddedSlot);
      const hasRotation = await hasSlot(plugin, IE.powerup, IE.rotationSlot);
      let priority: number = IE.defaultPriority;
      let inherited = false;
      let rotation: string | undefined = hasRotation ? IE.defaultRotation : undefined;
      if (incParent) {
        // Read as IE reads a priority (parseInt: "35.5" → 35, "12abc" → 12); text with no number leaves
        // the default. IE keeps priorities within 0–100 (a history marker outside it makes IE drop the
        // rem for good), so an inherited value outside it is clamped.
        const text = await readIeSlot(incParent, IE.prioritySlot);
        const n = text ? parseInt(text, 10) : NaN;
        if (Number.isFinite(n)) {
          priority = Math.min(100, Math.max(0, n));
          inherited = true;
        }
        if (hasRotation) {
          const r = await readIeSlot(incParent, IE.rotationSlot);
          if (r && r.toLowerCase() !== IE.defaultRotation.toLowerCase()) rotation = r;
        }
      }
      setup = { incParent, priority, firstAdded, rotation };
      log?.log(
        'apply',
        `Incremental setup: parent=${incParent ? 'tagged' : 'none'}, priority=${priority}${inherited ? ' (inherited)' : ''}, ` +
          `rotation=${rotation ?? '(no Rotation slot found)'}, first added=${firstAdded ? 'today' : '(no First Added slot found)'}.`
      );
    }
  }
  ctx.incSetup = setup;
  return setup;
}

/**
 * Make a rem an Incremental Everything (IE) "incremental rem" — ONLY when the user's `initIncremental`
 * setting is ON. The SDK has no cross-plugin command/messaging API, so we REPLICATE IE's tagging: add
 * IE's `incremental` powerup and write the slots IE's `initIncrementalRem` writes, by IE's own codes
 * (consts.ts `IE`): nextRepDate and originalIncDate = today's daily doc, the priority, a single
 * `madeIncremental` history marker, and on mo's fork First Added = today and the Rotation. Not
 * identical to IE's own: IE takes its default priority from ITS settings and dates the first review
 * today + its Initial Interval, which another plugin can't read — Remzot uses 10 (or the folder's) and
 * today. Idempotent (an already-incremental rem keeps its schedule), skips a rem the user DISMISSED in
 * IE, and does nothing without IE. The priority is read back after the writes, and an enrolment whose
 * priority isn't there is undone. Called for created AND adopted docs.
 * Never throws — enrolment must not fail the Zotero sync; a failure is logged.
 */
export async function makeIncremental( // exported for scripts/ie-unit.ts
  plugin: RNPlugin,
  rem: PluginRem,
  ctx: SyncContext,
  log?: SyncLog
): Promise<void> {
  try {
    // Already incremental — don't reset its schedule. Only the powerup of a run cut short gets the rest.
    const tagged = await rem.hasPowerup(IE.powerup);
    if (tagged && !(await isBareIncremental(rem))) return;
    const setup = await getIncSetup(plugin, ctx, log); // null = setting off, or IE not running
    if (!setup) return;
    // Dismissed from IE's queue by the user: leave it out. Can only happen on ADOPT (an existing doc).
    // (`hasPowerup` of a code no running plugin registers answers false; it doesn't throw.)
    if (await rem.hasPowerup(IE.dismissedPowerup)) return;
    // The daily doc FIRST: IE won't make a rem incremental without one, and the bare powerup would read
    // as "already incremental" above from then on.
    const dateRef = await todayDocRef(plugin);
    if (!dateRef) {
      log?.log('apply', "Not made incremental: today's daily document could not be read.");
      return;
    }
    if (!tagged) await rem.addPowerup(IE.powerup);
    try {
      await rem.setPowerupProperty(IE.powerup, IE.nextRepDateSlot, dateRef);
      await rem.setPowerupProperty(IE.powerup, IE.originalIncDateSlot, dateRef);
      await rem.setPowerupProperty(IE.powerup, IE.prioritySlot, [String(setup.priority)]);
      // repHist: a single 'madeIncremental' marker, the entry IE's scheduler counts reps from, with the
      // fields IE's own initIncrementalRem gives it: the interval (0 — the first review is today) and
      // nextRepMs, the date IE falls back on when it can't read the Next Rep Date reference.
      const now = Date.now();
      const marker = { date: now, scheduled: now, eventType: 'madeIncremental', priority: setup.priority, interval: 0, nextRepMs: now };
      await rem.setPowerupProperty(IE.powerup, IE.repHistSlot, [JSON.stringify([marker])]);
      // RemNote drops a write to a slot the running IE doesn't register WITHOUT a word (live, 2026-11-30), so
      // read the priority back: nothing there means IE didn't take the enrolment, and it is undone below. A
      // read that fails proves nothing either way, and the enrolment stands.
      let back: unknown;
      let readBack = true;
      try {
        back = await rem.getPowerupProperty(IE.powerup, IE.prioritySlot);
      } catch (err) {
        readBack = false;
        log?.log('apply', `  the priority could not be read back to check it (${errMsg(err)}); kept.`);
      }
      if (readBack && (typeof back !== 'string' || !back.trim())) {
        throw new Error('the priority did not stick (read back as nothing)');
      }
    } catch (err) {
      // Take the powerup off again, so a half-made enrolment doesn't pass for a finished one.
      try {
        await rem.removePowerup(IE.powerup);
      } catch (undoErr) {
        log?.log('apply', `  could NOT take the half-written Incremental powerup off again (${errMsg(undoErr)}).`);
      }
      throw err;
    }
    // mo's fork only, each on its own: the enrolment stands without them (IE then shows First Added as
    // the day the rem was made incremental, and an empty Rotation as the default). A slot that refuses a
    // write is not tried again this run (setup is shared by the run's items).
    const extras: string[] = [];
    if (setup.firstAdded) {
      try {
        await rem.setPowerupProperty(IE.powerup, IE.firstAddedSlot, dateRef);
        extras.push('First Added today');
      } catch (err) {
        setup.firstAdded = false;
        log?.log('apply', `  First Added not written (${errMsg(err)}); not tried again this run.`);
      }
    }
    if (setup.rotation !== undefined) {
      try {
        await rem.setPowerupProperty(IE.powerup, IE.rotationSlot, [setup.rotation]);
        extras.push(`Rotation ${setup.rotation}`);
      } catch (err) {
        setup.rotation = undefined;
        log?.log('apply', `  Rotation not written (${errMsg(err)}); not tried again this run.`);
      }
    }
    log?.log('apply', `Made the item incremental (priority ${setup.priority}${extras.length ? ', ' + extras.join(', ') : ''}).`);
  } catch (err) {
    log?.log('apply', `Incremental-init failed (non-fatal): ${errMsg(err)}`);
  }
}

/**
 * Make `rem` a complete item doc for `item` — the shared tail of create and adopt, and what finishes a
 * doc an earlier run left half-made. Tags it, stamps the key, writes every metadata slot (an empty
 * Status gets the default; a set one is kept), appends the abstract unless the body already holds it,
 * stamps `lastSyncedAt`, adds the Status to the Zotero item's tags, and enrols the doc in Incremental
 * Everything when that setting is on. Every step is safe to repeat.
 *
 * The VERSION is stamped LAST (R-006). Until it is there the doc counts as unfinished, and the next
 * preview offers it under Will match to be finished — so a run cut short (an error, a crashed popup)
 * can no longer leave a keyed doc without its Status, abstract or Incremental enrolment that no later
 * sync completes. An enrolment that FAILS is another matter: `makeIncremental` only logs it, the doc is
 * finished all the same, and it is not tried again (R-058). Returns the status tag-back outcome for the
 * caller's counters.
 */
async function finishItemDoc(
  plugin: RNPlugin,
  ctx: SyncContext,
  rem: PluginRem,
  item: ZoteroItem,
  powerup: PluginRem,
  syncedAt: number,
  log?: SyncLog
): Promise<'tagged' | 'skipped' | 'failed'> {
  await rem.setIsDocument(true);
  if (!(await rem.hasPowerup(ZOTERO_ITEM_POWERUP))) await rem.addTag(powerup._id);
  await rem.setPowerupProperty(ZOTERO_ITEM_POWERUP, SLOTS.key, [item.key]);
  const meta = extractMetadata(item, ctx.meta);
  const { status } = await writeItemSlots(plugin, ctx, rem, meta, {}, log);
  // On a fresh doc the abstract is the first body bullet; on an adopted one it lands below the notes.
  await appendAbstractRem(plugin, rem, meta.abstract);
  await rem.setPowerupProperty(ZOTERO_ITEM_POWERUP, SLOTS.lastSyncedAt, [String(syncedAt)]);
  const tagBack = await writeStatusTagBack(plugin, item, status, log);
  // Gated on the `initIncremental` setting; a no-op when it is off or IE is absent; never throws.
  await makeIncremental(plugin, rem, ctx, log);
  // LAST: the stamp that marks the doc finished — the version after our own tag push, so the next
  // preview doesn't re-diff the item over it.
  await rem.setPowerupProperty(ZOTERO_ITEM_POWERUP, SLOTS.version, [String(tagBack.version ?? item.version)]);
  return tagBack.outcome;
}

/**
 * Create ONE Remnote `zotero-item` document from a full ZoteroItem — the single source of truth for
 * the bulk-sync create loop AND the on-page Add-related flow (and Convert Inline Citations). Puts it at the
 * top of Items and names it, in that order (see `newRemUnder`), then `finishItemDoc` does the rest. Returns the
 * new rem + the status-tag outcome (for the caller's counters). Throws if `createRem` fails.
 */
export async function createItemDoc(
  plugin: RNPlugin,
  ctx: SyncContext,
  item: ZoteroItem,
  parent: PluginRem,
  powerup: PluginRem,
  syncedAt: number,
  log?: SyncLog
): Promise<{ rem: PluginRem; statusTag: 'tagged' | 'skipped' | 'failed' }> {
  const rem = await plugin.rem.createRem();
  if (!rem) throw new Error('createRem returned undefined');
  // Insert at the TOP of Items (positionAmongstSiblings 0), not the bottom, so freshly-added items
  // are immediately visible. (In a bulk create, items thus appear newest-first within the run.)
  await rem.setParent(parent, 0);
  await rem.setText([displayName(item)]);
  const statusTag = await finishItemDoc(plugin, ctx, rem, item, powerup, syncedAt, log);
  return { rem, statusTag };
}

/** The subset of changes to actually apply (after the user's per-item selection). */
export interface ApplySelection {
  /** Lookup documents to rename — before anything else. Optional: absent means none. */
  toRenameDocs?: DocRename[];
  /** Duplicate lookup rems the user left ticked — folded FIRST so later writes see one canonical rem each. */
  toFoldDuplicates: LookupDuplicate[];
  toCreate: CreateEntry[];
  /** Update items with the specific fields the user ticked for each. */
  toUpdate: { entry: UpdateEntry; fields: ReadonlySet<UpdatableField> }[];
  /** Keyless docs to adopt (stamp key/version + backfill metadata; rem + children preserved). */
  toMatch: MatchEntry[];
  /** Items whose user-owned tags will be written back to Zotero. */
  toPushTags: PushEntry[];
  /** Items whose Remnote notes will be written to Zotero as a child note. */
  toPushNotes: NotePushEntry[];
  /** Remzot-written notes to move to Zotero's trash (R-031). Optional: absent means none. */
  toTrashNotes?: NoteTrashEntry[];
  toDelete: DeleteEntry[];
  /** Left-over authors, journals, dates …, deleted after all else. Optional: absent means none. */
  toDropUnused?: UnusedEntry[];
}

/** Callbacks for reporting per-item progress to the UI. */
export interface ApplyCallbacks {
  /** Fired after each change finishes, with its stable id and whether it succeeded. */
  onItemDone?: (id: string, ok: boolean) => void;
}

/**
 * Apply the selected changes: delete the stale documents, then create the new ones
 * (tagging each with the Zotero Item powerup that stores its key/type/version).
 * Every doc this writes (create/update/match/push) also gets its `lastSyncedAt` slot stamped
 * (one timestamp per run) so the on-page menu's "Sync (date)" label reflects global syncs too.
 * Invokes `onItemDone` after every individual change. Returns the counts.
 */
export async function applySyncPlan(
  plugin: RNPlugin,
  selection: ApplySelection,
  ctx: SyncContext,
  callbacks: ApplyCallbacks = {},
  log?: SyncLog
): Promise<{
  renamed: number;
  folded: number;
  created: number;
  updated: number;
  matched: number;
  pushed: number;
  notesPushed: number;
  notesTrashed: number;
  deleted: number;
  dropped: number;
}> {
  const onItemDone = callbacks.onItemDone ?? (() => {});

  // PRECONDITION: the Zotero Item powerup MUST be registered, with its newest property, before we mutate
  // ANYTHING (see `registeredPowerup`). The create/adopt phases used to throw on a missing powerup, but
  // ONLY after the delete/update/push loops had already committed irreversibly (net data loss with
  // nothing recreated). The caller (handleApply) toasts the error, so don't double-toast here.
  let powerup: PluginRem;
  try {
    powerup = await registeredPowerup(plugin);
  } catch (err) {
    log?.log('apply', `ERROR (precondition): ${errMsg(err)}`);
    throw err;
  }

  // The papers of the preview are another library's when the settings changed since (review F3).
  const { userId } = await readZoteroCreds(plugin, log);
  if (userId !== ctx.userId) throw new Error('the Zotero User ID in the settings changed since the preview; run "Get from Zotero" again');

  // Where the folds put the children of the copies they removed: a page may have moved from one Items to the other.
  const movedTo = new Map<string, string>();
  const CHANGED = 'it changed since the preview; run "Get from Zotero" again';
  /** The page as it is now, if it is still the one the preview showed; else this throws, and it is left alone (review F8). */
  const asPreviewed = async (then: PluginRem, key: string): Promise<PluginRem> => {
    const now = await findRem(plugin, then._id);
    if (!now) throw new Error("RemNote doesn't give this page just now");
    const parent = movedTo.get(then.parent ?? '') ?? then.parent;
    if (now.parent !== parent || (await remName(plugin, now)) !== (await remName(plugin, then)) || (await storedKey(now)) !== key)
      throw new Error(CHANGED);
    return now;
  };

  // One timestamp for this whole run, written to the lastSyncedAt slot of every doc this Apply
  // writes (create/update/match/push) — so the on-page menu's "Sync (date)" label reflects a global
  // sync too, not just the per-item Sync button. (Already-in-sync docs aren't in the selection, so
  // their label keeps the date of their last actual write — which is the meaningful "last synced".)
  const syncedAt = Date.now();
  const stampSynced = (rem: PluginRem): Promise<void> =>
    rem.setPowerupProperty(ZOTERO_ITEM_POWERUP, SLOTS.lastSyncedAt, [String(syncedAt)]);

  log?.section('Apply changes');
  log?.log(
    'apply',
    `Applying selection → ${selection.toDelete.length} deletion(s), ${selection.toUpdate.length} update(s), ${selection.toMatch.length} adoption(s), ${selection.toPushTags.length} tag push(es), ${selection.toCreate.length} creation(s).`
  );

  // Status tag-back counters for the finish log. The actual logic (additive In-Progress tag-back,
  // version bump, non-fatal on failure) + the abstract append now live in the module-level
  // writeStatusTagBack / appendAbstractRem helpers, shared with the on-page Add-related flow.
  let statusTagged = 0;
  let statusTagFailed = 0;
  const countStatusTag = (outcome: 'tagged' | 'skipped' | 'failed'): void => {
    if (outcome === 'tagged') statusTagged += 1;
    else if (outcome === 'failed') statusTagFailed += 1;
  };

  // Renames and folds FIRST, and only for ticked rows: later writes then find each document by its current
  // name, and reference one canonical rem each. The lookup caches were filled while planning against the tree
  // as it was, so drop them — a cached entry could hand back a rem a fold just removed.
  let renamed = 0;
  for (const r of selection.toRenameDocs ?? []) {
    let ok = true;
    try {
      const now = await findRem(plugin, r.rem._id);
      if (!now || now.parent !== r.rem.parent || (await remName(plugin, now)) !== r.from) throw new Error(CHANGED);
      await now.setText([r.to]);
      renamed += 1;
      log?.log('apply', `  renamed the document "${r.from}" to "${r.to}".`);
    } catch (err) {
      ok = false;
      log?.log('apply', `  RENAME FAILED "${r.from}" → "${r.to}": ${errMsg(err)}`);
    }
    onItemDone(r.id, ok);
  }
  let folded = 0;
  let foldFailed = 0;
  if (selection.toFoldDuplicates.length > 0) {
    for (const dup of selection.toFoldDuplicates) {
      let ok = true;
      try {
        await foldLookupDuplicate(plugin, dup, log, movedTo);
        folded += 1;
      } catch (err) {
        ok = false;
        foldFailed += 1;
        log?.log('apply', `  FOLD FAILED for duplicate "${dup.name}" under ${dup.docName}: ${errMsg(err)}`);
      }
      onItemDone(dup.id, ok);
      await yieldToHost();
    }
    if (foldFailed) log?.log('apply', `folds: ${folded} done, ${foldFailed} failed.`);
  }
  ctx.lookupCache.clear();
  ctx.childNameMaps.clear();
  ctx.collectionRemByKey.clear();
  ctx.collectionsBuilt = false;

  let deleted = 0;
  let deleteFailed = 0;
  let delListed = 0;
  // A paper may have been put back since the preview (R-018).
  let inZotero = new Set<string>();
  let notAsked = '';
  if (selection.toDelete.some((d) => d.reason === 'missing-from-zotero')) {
    try {
      inZotero = await topItemKeys(plugin, log);
    } catch (err) {
      notAsked = errMsg(err);
    }
  }
  for (const entry of selection.toDelete) {
    let ok = true;
    try {
      const page = await asPreviewed(entry.rem, entry.key);
      const whole = await allUnder(plugin, page);
      if ((await contentMark(page, whole, ctx.foldsTo)) !== entry.mark) throw new Error(CHANGED);
      const linked = entry.linked ? undefined : await linkedWhy(plugin, ctx, page, whole.under); // what its row said, the user has seen
      if (linked) throw new Error(`${linked}; run "Get from Zotero" again`);
      if (entry.reason === 'missing-from-zotero' && notAsked) throw new Error(`can't tell whether its paper is still gone — ${notAsked}`);
      if (entry.reason === 'missing-from-zotero' && inZotero.has(entry.key)) throw new Error('its paper is in Zotero again');
      if (entry.reason === 'duplicate-key') {
        const kept = entry.keptId ? await findRem(plugin, entry.keptId) : undefined;
        if (!kept || (await storedKey(kept)) !== entry.key) throw new Error('the page to keep for this paper is not there');
      }
      await removeRemDeep(page, SAFE_DELETE_SUBTREE, log, entry.inLog);
      ctx.missingPages?.delete(page._id);
      deleted += 1;
      if (delListed < LOG_LIST_CAP) {
        log?.log('apply', `  deleted ${entry.inLog} (${entry.reason}).`);
        delListed += 1;
      }
    } catch (err) {
      ok = false;
      deleteFailed += 1;
      log?.log('apply', `  DELETE FAILED ${entry.inLog}: ${errMsg(err)}`);
    }
    onItemDone(entry.id, ok);
    await yieldToHost();
  }
  if (deleted > LOG_LIST_CAP)
    log?.log('apply', `  … (${deleted - LOG_LIST_CAP} more successful deletions not individually listed)`);

  // Docs whose tags this run also pushes: a Status filled in the update phase reaches Zotero with that push.
  const pushingTags = new Set(selection.toPushTags.map((e) => e.rem._id));
  // …and if that push isn't sent after all, the push phase adds the Status on its own (R-006).
  const fillAwaitingPush = new Map<string, { item: ZoteroItem; status: string; storeVersion: boolean }>();
  let updated = 0;
  let updateFailed = 0;
  for (const sel of selection.toUpdate) {
    let ok = true;
    const setVersion = (v: string) => sel.entry.rem.setPowerupProperty(ZOTERO_ITEM_POWERUP, SLOTS.version, [v]);
    try {
      if ((await storedKey(sel.entry.rem)) !== sel.entry.item.key) throw new Error(CHANGED);
      // A change the next preview wouldn't look for by itself: version 0 until all of them are written, so that one
      // left unticked, or a run cut short, is offered again (review F17).
      if (ctx.openChanges?.has(sel.entry.rem._id)) await setVersion('0');
      const meta = extractMetadata(sel.entry.item, ctx.meta);
      const { status, statusFilled } = await writeItemSlots(plugin, ctx, sel.entry.rem, meta, { fields: sel.fields }, log);
      // `name` isn't a powerup slot — reconcile the doc title to the REAL Zotero citekey via setText.
      // (computeSyncPlan only stages a `name` change when a real citationKey exists, so it's present.)
      if (sel.fields.has('name')) {
        const realKey = sel.entry.item.data.citationKey?.trim();
        if (realKey) await sel.entry.rem.setText([realKey]);
      }
      // Only advance the stored version if every changed field was applied; otherwise the
      // un-applied fields resurface on the next sync.
      const allApplied = sel.entry.changes.every((c) => sel.fields.has(c.field));
      let version = sel.entry.item.version;
      // A Status filled just now goes to Zotero as a tag, as on create (R-006) — unless this run
      // pushes the item's tags anyway: that push carries it, and a tag-back first would make it a 412.
      if (statusFilled && !pushingTags.has(sel.entry.rem._id)) {
        const tagBack = await writeStatusTagBack(plugin, sel.entry.item, status, log);
        countStatusTag(tagBack.outcome);
        if (tagBack.version !== undefined) version = tagBack.version;
      } else if (statusFilled) {
        fillAwaitingPush.set(sel.entry.rem._id, { item: sel.entry.item, status, storeVersion: allApplied });
      }
      if (allApplied) {
        await setVersion(String(version));
        ctx.openChanges?.delete(sel.entry.rem._id);
      }
      await stampSynced(sel.entry.rem);
      updated += 1;
      log?.log(
        'apply',
        `  updated "${sel.entry.name}" — ${[...sel.fields].join(', ')}${allApplied ? '' : ' (partial; the rest is offered again)'}.`
      );
    } catch (err) {
      ok = false;
      updateFailed += 1;
      log?.log('apply', `  UPDATE FAILED "${sel.entry.name}": ${errMsg(err)}`);
    }
    onItemDone(sel.entry.id, ok);
    await yieldToHost();
  }

  // Push phase runs after pull-updates so an item's stored version ends on the post-push value.
  // Each push is worked out again from the rows as they are NOW, and sent only if it is the set the preview
  // showed — or that set without the Status fill, when the fill wasn't made (its row unticked). Anything
  // else — a row changed since the preview, a read that fails now, a preview that misread — is not sent: ❌,
  // and the next sync compares that paper again (review of v0.6.4, findings 1, 3, 5).
  // It takes away only the tags its row named: without the fill, Zotero's own "In Progress" stays (review F15).
  ctx.pushRefCache = new Map(); // tag and status names as they are now
  const tagsToSend = async (entry: PushEntry): Promise<string[]> => {
    const now = await computePushTags(plugin, ctx, entry.rem);
    if (!now.ok) throw new Error(`not sent — ${now.why}`);
    const tags = [...now.tags, ...tagsNotIn(now.tags, entry.zoteroTags).filter((t) => !entry.removes.includes(t))];
    const hold = unresolvedHold({ ...now, tags }, entry.zoteroTags);
    if (hold) throw new Error(`not sent — ${hold}`);
    if (!sameTags(now.tags, entry.tags) && !(entry.withoutFill && sameTags(now.tags, entry.withoutFill)))
      throw new Error(
        `not sent — its Status, Rating or Tags changed since the preview (now [${now.tags.join(', ')}]); run Get from Zotero again`
      );
    return tags;
  };
  let pushed = 0;
  let pushFailed = 0;
  // Fifty papers a request, as with the notes: a tag that gets a new name in Remnote changes hundreds at once.
  for (let from = 0; from < selection.toPushTags.length; from += ZOTERO_WRITE_BATCH) {
    const batch = selection.toPushTags.slice(from, from + ZOTERO_WRITE_BATCH);
    const sending = new Map<PushEntry, string[]>();
    const results = new Map<PushEntry, WriteResult>();
    for (const entry of batch) {
      try {
        sending.set(entry, await tagsToSend(entry));
      } catch (err) {
        results.set(entry, { ok: false, error: errMsg(err) });
      }
    }
    try {
      const specs = [...sending].map(([entry, tags]) => ({ key: entry.itemKey, version: entry.itemVersion, tags }));
      const sent = await updateItemTags(plugin, specs, log);
      [...sending.keys()].forEach((entry, i) => results.set(entry, sent[i]));
    } catch (err) {
      for (const entry of sending.keys()) results.set(entry, { ok: false, error: errMsg(err) });
    }
    for (const entry of batch) {
      const result = results.get(entry)!;
      let ok = result.ok;
      if (ok) {
        try {
          // With a change of the paper left unwritten, version 0 stays, and the next preview offers it again (review F17).
          const version = ctx.openChanges?.has(entry.rem._id) ? 0 : result.version ?? entry.itemVersion;
          await entry.rem.setPowerupProperty(ZOTERO_ITEM_POWERUP, SLOTS.version, [String(version)]);
          await stampSynced(entry.rem);
          log?.log('apply', `  pushed tags for "${entry.name}" → [${sending.get(entry)!.join(', ')}].`);
        } catch (err) {
          ok = false;
          log?.log('apply', `  "${entry.name}": its tags are in Zotero, but the page could not be stamped: ${errMsg(err)}`);
        }
      } else {
        log?.log('apply', `  PUSH FAILED "${entry.name}" (key ${entry.itemKey}): ${result.error}`);
        // A Status filled this run was to reach Zotero with this push: add it on its own instead (R-006).
        const fill = fillAwaitingPush.get(entry.rem._id);
        if (fill) {
          const tagBack = await writeStatusTagBack(plugin, fill.item, fill.status, log);
          countStatusTag(tagBack.outcome);
          if (tagBack.version !== undefined && fill.storeVersion)
            await entry.rem.setPowerupProperty(ZOTERO_ITEM_POWERUP, SLOTS.version, [String(tagBack.version)]).catch(() => undefined); // then it is only compared again
        }
      }
      if (ok) pushed += 1;
      else pushFailed += 1;
      onItemDone(entry.id, ok);
      await yieldToHost();
    }
  }

  // Notes phase: write each item's Remnote notes to Zotero as a child note. Updates the note we
  // wrote before (identified by its marker) or creates one; never touches a hand-written note.
  //
  // Both go 50 a request, Zotero's limit. This is what makes a first full-library run safe: one
  // note per request would be ~1,500 of them in a row, which is exactly the pattern that gets a
  // client throttled. Every request also goes through zoteroFetch, which honours Backoff /
  // Retry-After, so throughput degrades gracefully instead of failing.
  let notesPushed = 0;
  let notesFailed = 0;
  const hasNote = (e: NotePushEntry) => !!e.noteKey && e.noteVersion !== undefined;
  const noteUpdates = selection.toPushNotes.filter(hasNote);
  const noteCreates = selection.toPushNotes.filter((e) => !hasNote(e));
  /** What became of each note of a batch. */
  const batchDone = async (batch: NotePushEntry[], results: WriteResult[]): Promise<void> => {
    for (let i = 0; i < batch.length; i += 1) {
      const entry = batch[i];
      const ok = results[i]?.ok === true;
      if (ok) {
        try {
          await stampSynced(entry.rem);
        } catch {
          /* the per-doc stamp is cosmetic — never fail a successful push over it */
        }
        notesPushed += 1;
      } else {
        notesFailed += 1;
        log?.log(
          'apply',
          `  NOTES FAILED "${entry.name}" (item ${entry.itemKey}): ${results[i]?.error ?? 'unknown'}`
        );
      }
      onItemDone(entry.id, ok);
      await yieldToHost();
    }
  };

  for (let from = 0; from < noteUpdates.length; from += ZOTERO_WRITE_BATCH) {
    const batch = noteUpdates.slice(from, from + ZOTERO_WRITE_BATCH);
    let results: WriteResult[];
    try {
      results = await updateChildNotes(plugin, batch.map((e) => ({ key: e.noteKey!, version: e.noteVersion!, note: e.html })), log);
    } catch (err) {
      results = batch.map(() => ({ ok: false, error: errMsg(err) }));
    }
    await batchDone(batch, results);
  }

  // What was added to Zotero since the preview. A paper may have got its note from its page's own Sync, or on another
  // device, and that one is not doubled (review F13). Asked before each batch: a thousand notes take minutes (FX-06).
  const notesAdded: ZoteroNote[] = [];
  let notesAsked = ctx.notesVersion;
  for (let from = 0; from < noteCreates.length; from += ZOTERO_WRITE_BATCH) {
    const batch = noteCreates.slice(from, from + ZOTERO_WRITE_BATCH);
    let results: WriteResult[];
    try {
      const added = await fetchAllNotes(plugin, log, undefined, undefined, notesAsked);
      notesAdded.push(...added.notes);
      notesAsked = added.version || notesAsked;
      const has = new Set<NotePushEntry>();
      for (const e of batch) if (await ownNote(plugin, e.rem, notesAdded.filter((n) => n.parentItem === e.itemKey))) has.add(e);
      const toMake = batch.filter((e) => !has.has(e));
      const made = toMake.length
        ? await createChildNotes(plugin, toMake.map((e) => ({ parentItem: e.itemKey, note: e.html })), log)
        : [];
      results = batch.map((e) =>
        has.has(e)
          ? { ok: false, error: 'Zotero has got its note since the preview — run "Get from Zotero" again' }
          : made[toMake.indexOf(e)]
      );
    } catch (err) {
      // Without an answer this batch isn't made, and reported per item instead of aborting the run. The next one asks
      // again, from the last answer on.
      log?.log('apply', `  NOTE BATCH FAILED: ${errMsg(err)}`);
      results = batch.map(() => ({ ok: false, error: errMsg(err) }));
    }
    await batchDone(batch, results);
  }

  if (selection.toPushNotes.length > 0) {
    const throttle = zoteroThrottleReport();
    log?.log(
      'apply',
      `notes: ${notesPushed} pushed (${noteCreates.length} created and ${noteUpdates.length} updated, ` +
        `${ZOTERO_WRITE_BATCH} a request), ${notesFailed} failed` +
        `${throttle.retries ? `, ${throttle.retries} throttle retry/retries` : ''}.`
    );
  }

  // Trash phase (R-031): ticked Remzot-written notes whose doc holds nothing of the user's any more
  // go to Zotero's TRASH — recoverable there — never a permanent delete. Re-checked first: a doc that
  // has notes again keeps its Zotero note, and a note changed in Zotero since the fetch is left (412).
  let notesTrashed = 0;
  for (const entry of selection.toTrashNotes ?? []) {
    let ok = false;
    try {
      if (!(await confirmNoUserNotes(plugin, ctx, entry.rem, entry.name, entry.abstract))) {
        log?.log('apply', `  NOTE KEPT "${entry.name}" — the doc has notes again (or could not be read), so its Zotero note stays.`);
      } else {
        await trashZoteroItem(plugin, entry.noteKey, entry.noteVersion, log);
        notesTrashed += 1;
        ok = true;
      }
    } catch (err) {
      log?.log('apply', `  NOTE TRASH FAILED "${entry.name}" (note ${entry.noteKey}): ${errMsg(err)}`);
    }
    onItemDone(entry.id, ok);
    await yieldToHost();
  }
  if ((selection.toTrashNotes ?? []).length > 0)
    log?.log('apply', `notes: ${notesTrashed} of ${(selection.toTrashNotes ?? []).length} moved to the Zotero trash.`);

  // Adopt phase: stamp identity onto citekey-matched keyless docs and backfill their metadata, and
  // finish docs an earlier run left unfinished (`resume`, R-006). The rem (and its children / inbound
  // references) is preserved — that's the whole point.
  let matched = 0;
  let matchFailed = 0;
  // Before a page is made for a paper, or becomes its page, those are asked for once more that Items' own list doesn't show: in
  // a folder, say, where the preview may have missed one (JX-03). When RemNote doesn't say, nothing is made, unless the preview
  // told so already and the row was ticked by hand.
  let unlisted: ReadonlyMap<string, PluginRem> = new Map();
  let notSaid = '';
  let itemsNow: PluginRem[] = [];
  if (selection.toCreate.length > 0 || selection.toMatch.some((e) => !e.resume)) {
    try {
      itemsNow = await findItemsDocs(plugin);
      unlisted = await unlistedPages(plugin, !!ctx.keptPages);
    } catch (err) {
      if (!ctx.pagesUntold) notSaid = `it can't be told whether this paper has a page already — ${errMsg(err)}; run "Get from Zotero" again`;
    }
  }
  // And those that have come into Items since the preview, or were left out of the list it read (review F6, MX-10). Looked for
  // before each paper: a hundred take minutes, and ＋Add may make one of them meanwhile (FX-09). One that it saw without a key may
  // be one that ＋Add was just making: its key is read again once the page has changed (GX-07).
  const known = new Set(ctx.seenPages);
  const keysNow = new Set<string>();
  const namesNow = new Set<string>();
  const lookAgain = async (): Promise<void> => {
    namesNow.clear();
    for (const doc of itemsNow)
      for (const page of await doc.getChildrenRem()) {
        const dateThen = ctx.keylessPages?.get(page._id);
        if (known.has(page._id) && (dateThen === undefined || dateThen === page.updatedAt)) continue;
        const key = await storedKey(page);
        if (!key) {
          // It may still get its key: read again next time. (A name that the preview saw was judged there.)
          if (dateThen === undefined) namesNow.add(await remName(plugin, page));
          continue;
        }
        ctx.keylessPages?.delete(page._id);
        known.add(page._id);
        keysNow.add(key);
      }
  };
  // RemNote leaves out of a list any rem whose read failed, so it is asked by name as well (review G-12).
  const byName = async (name: string): Promise<boolean> => {
    for (const doc of itemsNow) {
      const page = await plugin.rem.findByName([name], doc._id);
      if (page?.parent === doc._id && !known.has(page._id) && !(await isStructuralRem(page))) return true;
    }
    return false;
  };
  /** Why this paper gets no page now, neither a new one nor `but`: it has one, or may have. '' when none is found. */
  const hasPage = async (key: string, name: string, but?: PluginRem): Promise<string> => {
    if (notSaid) return notSaid;
    await lookAgain();
    return (unlisted.has(key) && unlisted.get(key)?._id !== but?._id) || keysNow.has(key) || namesNow.has(name) || (await byName(name))
      ? 'a page for this paper has turned up since the preview; run "Get from Zotero" again'
      : '';
  };
  if (selection.toMatch.length > 0) {
    // `powerup` is verified non-null by the precondition at the top of applySyncPlan.
    for (const entry of selection.toMatch) {
      let ok = true;
      try {
        // Still that page, with that name and no other key by now (review F8, R-019).
        await asPreviewed(entry.rem, entry.resume ? entry.item.key : '');
        const why = entry.resume ? '' : await hasPage(entry.item.key, displayName(entry.item).trim(), entry.rem);
        if (why) throw new Error(why);
        // The same steps as a create, Incremental Everything enrolment included (mo, 2026-11-05).
        countStatusTag(await finishItemDoc(plugin, ctx, entry.rem, entry.item, powerup, syncedAt, log));
        matched += 1;
        log?.log(
          'apply',
          entry.resume
            ? `  finished "${entry.name}" (key ${entry.item.key}) — an earlier sync had stopped partway.`
            : `  adopted "${entry.name}" — stamped key ${entry.item.key} + metadata.`
        );
      } catch (err) {
        ok = false;
        matchFailed += 1;
        log?.log('apply', `  ADOPT FAILED "${entry.name}" (key ${entry.item.key}): ${errMsg(err)}`);
      }
      onItemDone(entry.id, ok);
      await yieldToHost();
    }
  }

  let created = 0;
  let createFailed = 0;
  if (selection.toCreate.length > 0) {
    const parent = await ensureItemsParent(plugin);
    log?.log('apply', `"Zotero / Items" parent ready (id=${parent._id}).`);
    itemsNow = await findItemsDocs(plugin);
    // `powerup` is verified non-null by the precondition at the top of applySyncPlan.

    // Successful creations are summarized (not logged per-item) to keep large runs readable;
    // every failure is logged individually.
    for (const entry of selection.toCreate) {
      let ok = true;
      try {
        const why = await hasPage(entry.key, displayName(entry.item).trim());
        if (why) throw new Error(why);
        // entry.name === displayName(entry.item) and entry.key === entry.item.key (computeSyncPlan),
        // so the shared createItemDoc reproduces the previous inline create exactly.
        const { statusTag } = await createItemDoc(plugin, ctx, entry.item, parent, powerup, syncedAt, log);
        countStatusTag(statusTag);
        created += 1;
      } catch (err) {
        ok = false;
        createFailed += 1;
        log?.log('apply', `  CREATE FAILED "${entry.name}" (key ${entry.key}): ${errMsg(err)}`);
      }
      onItemDone(entry.id, ok);
      await yieldToHost();
    }
  }

  // LAST, once every link of this run is made: the left-over lookup bullets that were ticked. Each is asked about again, with
  // all that goes along. (This run itself has used none of them: it names only what Zotero names.)
  let dropped = 0;
  let dropFailed = 0;
  for (const { id, name, docName, entry } of selection.toDropUnused ?? []) {
    let ok = true;
    try {
      const top = await findRem(plugin, entry.rem._id);
      if (top?.parent !== entry.rem.parent || (await remName(plugin, top)) !== entry.path[entry.path.length - 1]) throw new Error(CHANGED);
      for (const e of withThoseUnder([entry])) {
        const now = await findRem(plugin, e.rem._id);
        // (One under it that was given another name is the user's by now, too: review G-09.)
        if (!now || (await remName(plugin, now)) !== e.path[e.path.length - 1] || (await hasToStay(plugin, now, new Set(e.under.map((u) => u.rem._id)))))
          throw new Error('it is used by now, or something was put on it; run "Get from Zotero" again');
      }
      await removeRemDeep(top, SAFE_DELETE_SUBTREE, log, `"${name}" in ${docName}`);
      dropped += 1;
    } catch (err) {
      ok = false;
      dropFailed += 1;
      log?.log('apply', `  DELETE FAILED "${name}" in ${docName}: ${errMsg(err)}`);
    }
    onItemDone(id, ok);
    await yieldToHost();
  }

  // What later runs go by: that this library was synced (review F6), and whose it is. Tried twice. It is no reason to
  // call the whole run failed: applying it a second time would make every page twice (review F14).
  const noteSync = async (): Promise<void> => {
    // From now on the pages belong to this library. With another one noted, not while a page of its is left (review F3); with
    // none noted yet, half of them are enough: one page kept without its paper left the question open for good (FX-10).
    const strange = ctx.missingPages?.size ?? 0;
    if (ctx.libraryId !== ctx.userId && strange <= (ctx.libraryId ? 0 : ctx.keptPages ?? 0))
      await plugin.storage.setSynced(STORAGE.library, ctx.userId);
    await plugin.storage.setSynced(STORAGE.lastSync, Date.now());
  };
  await noteSync()
    .catch(noteSync)
    .catch((err) => log?.log('apply', `ERROR: that this library was synced could not be noted: ${errMsg(err)}`));

  log?.log(
    'apply',
    `Finished. Created ${created} (${createFailed} failed), updated ${updated} (${updateFailed} failed), matched ${matched} (${matchFailed} failed), pushed ${pushed} (${pushFailed} failed), deleted ${deleted} (${deleteFailed} failed), left-over lookup bullets deleted ${dropped} (${dropFailed} failed), status tag-backs ${statusTagged} (${statusTagFailed} failed).`
  );
  return { renamed, folded, created, updated, matched, pushed, notesPushed, notesTrashed, deleted, dropped };
}

// ───────────────────────── Single-item sync (on-page menu) ─────────────────────────

/** Outcome of a one-item Sync (the on-page menu's Sync button). */
export interface SingleSyncResult {
  /** 'synced' = ran OK; 'missing-key' = no key stored; 'not-found' = HTTP 404 (gone from Zotero); 'busy' = another
   *  pane is syncing it; 'second-page' = the paper has another page, which Remzot keeps up; 'untold' = it can't be told whether it has one. */
  status: 'synced' | 'missing-key' | 'not-found' | 'busy' | 'second-page' | 'untold';
  /** The doc's (post-sync) display name, for the toast. */
  name: string;
  /** Names of the metadata fields rewritten from Zotero this run (incl. a 'name' reconcile, and 'status'
   *  when an empty Status was filled). */
  pulled: string[];
  /** Tags written back to Zotero (replace-exactly), or null when they already matched. */
  pushed: string[] | null;
  /** Human-readable summary suitable for a toast. */
  message: string;
  /** Some of the page's tags or notes did not go to Zotero; the message says which, and why. */
  unsent?: boolean;
}

/**
 * Sync a SINGLE item doc, bidirectionally, by its stored Zotero key — the on-page menu's Sync
 * button. PULL: re-fetch the item and rewrite every changed metadata slot, plus reconcile the doc
 * name to the citekey. PUSH: write the user-owned Status/Rating/Tags back to Zotero as the item's
 * EXACT tag set (replace-exactly — Remnote is the source of truth for tags, the same rule the main
 * push uses; any Zotero-side tags not represented in Remnote are dropped). Stamps the post-sync
 * version + a per-doc `lastSyncedAt` timestamp.
 *
 * Returns 'missing-key' (no key stored) or 'not-found' (HTTP 404 — deleted from Zotero) WITHOUT
 * throwing; THROWS on credential / network / 412-version-conflict errors so the caller can toast.
 * Does NOT touch the doc body / abstract — except on a doc an earlier run left unfinished, which it finishes instead
 * (`finishItemDoc`, abstract included). An empty Status is filled with the default (R-006).
 *
 * Notes are pushed from here too (2026-09-01), unconditionally — see the NOTES block below.
 */
export async function syncSingleItem(
  plugin: RNPlugin,
  rem: PluginRem,
  ctx: SyncContext,
  log?: SyncLog
): Promise<SingleSyncResult> {
  log?.section('Sync single item');
  const name = await nameToShow(plugin, ctx, rem, await remName(plugin, rem));
  const key = await storedKey(rem);
  if (!key) {
    log?.log('apply', `"${name}": no Zotero key stored — cannot sync.`);
    return {
      status: 'missing-key',
      name,
      pulled: [],
      pushed: null,
      message: `"${name || 'This item'}" has no Zotero key — can't sync it.`,
    };
  }
  // A paper has one page, the older of two, here as in the library sync. From the other one, Sync would take the tags out of Zotero
  // that only the first page has, and leave a second note there (review G-19). When RemNote doesn't say whether there is another,
  // that is asked, and a second press goes ahead: one page that RemNote never gives mustn't bar all others (JX-05).
  const alone = `${rem._id} alone`;
  let others: PluginRem[] = [];
  try {
    const beside = await pagesBeside(plugin, rem, key);
    others = beside.others;
    if (beside.first) {
      return {
        status: 'second-page',
        name,
        pulled: [],
        pushed: null,
        message: `"${name}" was not synced: this is a second page of its paper, and Remzot keeps the other one up. To keep what is on this one, merge it into that page.`,
      };
    }
  } catch (err) {
    if (Date.now() - (askedOnPage.get(alone)?.at ?? 0) > ASKED_MS) {
      askedOnPage.set(alone, { what: '', at: Date.now() });
      return {
        status: 'untold',
        name,
        pulled: [],
        pushed: null,
        message: `"${name}" was not synced: ${errMsg(err)}, so its paper may have another page, whose tags and note this one would replace. Try again in a moment. Pressed again, Sync goes ahead.`,
        unsent: true,
      };
    }
    log?.log('apply', `  not told whether the paper has another page (${errMsg(err)}); synced all the same, asked twice.`);
  }
  // Two panes showing this page would each make its note in Zotero (review F13).
  return (
    (await onlyOnce(plugin, `sync:${key}`, () => syncPage(plugin, rem, ctx, name, key, others, log))) ?? {
      status: 'busy',
      name,
      pulled: [],
      pushed: null,
      message: `"${name}" is being synced in another pane.`,
    }
  );
}

/**
 * What a page's Sync asked, and when: pressed again within ten minutes, with everything as it was, it goes ahead. Under the
 * page's id, before it sends the note:
 *   - A link or a name on the page points at a rem that RemNote doesn't find. RemNote may still be loading it, or it is
 *     gone, and then the note would stay held for good (R-036, FX-02). It is sent as it reads: the next library sync
 *     offers it again once the rem is there. A page with nothing else to read has no note to send; there the link has to
 *     go (GX-02).
 *   - Zotero's editor has saved the page's note since: what the user may have written there would go (R-083). While the
 *     page's text is the same, that is no question but a way to have the note written anew.
 *   - The note was written from a page that RemNote doesn't have any more: it may be the last copy of it (review S-02).
 * Under `<id> alone`, before anything: RemNote doesn't say whether the paper has another page (JX-05). Under `<id> tags`, before
 * it sends the tags: one that would leave Zotero is on a second page of the paper (JX-14).
 */
const askedOnPage = new Map<string, { what: string; at: number }>();
const ASKED_MS = 10 * 60_000;

/** What `syncSingleItem` does once it knows which paper the page is. `others`: the paper's other pages. */
async function syncPage(
  plugin: RNPlugin,
  rem: PluginRem,
  ctx: SyncContext,
  name: string,
  key: string,
  others: PluginRem[],
  log?: SyncLog
): Promise<SingleSyncResult> {
  const item = await fetchItemByKey(plugin, key, log);
  if (!item) {
    return {
      status: 'not-found',
      name,
      pulled: [],
      pushed: null,
      message: `"${name}" (key ${key}) wasn't found in Zotero — it may have been deleted.`,
    };
  }

  // An UNFINISHED doc (a key but no version — see `finishItemDoc`): finish it as the bulk sync's Will
  // match would, and stop there. The replace-exactly tag push below would drop the Zotero-side tags a
  // first sync only ever adds to (R-006).
  if (!(await readSlotStrict(rem, SLOTS.version))) {
    await finishItemDoc(plugin, ctx, rem, item, await registeredPowerup(plugin), Date.now(), log);
    const message = `Finished setting up "${name}" — an earlier sync had stopped partway.`;
    log?.log('apply', message);
    return { status: 'synced', name, pulled: [], pushed: null, message };
  }

  // PULL: rewrite changed metadata slots, then reconcile the doc name to the Zotero citekey.
  const meta = extractMetadata(item, ctx.meta);
  const changes = await diffItem(plugin, ctx, rem, meta);
  const pulledFields = new Set<UpdatableField>(changes.map((c) => c.field));
  // If this stops halfway, the next library sync compares the paper again (review F17).
  if (changes.some((c) => !ALWAYS_COMPARED.has(c.field))) await rem.setPowerupProperty(ZOTERO_ITEM_POWERUP, SLOTS.version, ['0']);
  if (pulledFields.size > 0) await writeItemSlots(plugin, ctx, rem, meta, { fields: pulledFields }, log);
  // Reconcile the doc name to the REAL Zotero/BBT citation key only (same rule as the global sync —
  // a generated citekey names new docs but must never rename an existing title-named doc).
  const realKey = item.data.citationKey?.trim();
  const nameChanged = !!realKey && nameKey(name) !== nameKey(realKey);
  if (nameChanged) await rem.setText([realKey!]);
  const wantName = nameChanged ? realKey! : name;
  // An empty Status gets the default, as on create — never one the user set (R-006). Before the tag
  // push below, so the pushed set carries it.
  const statusFilled = (await fillEmptyStatus(plugin, ctx, rem, log)).outcome === 'filled';
  const pulled = [...pulledFields].map(String).concat(nameChanged ? ['name'] : []);

  // PUSH: user-owned tags → Zotero (replace-exactly), only when they differ from the live set: the library sync's
  // comparison. Read from the property rows (R-064); when they can't be read, no tags are sent rather than fewer. The
  // Status filled just above is counted in even if the read misses its new row (review finding 4).
  const currentTags = [...new Set((item.data.tags ?? []).map((t) => t.tag))];
  const desired = await computePushTags(plugin, ctx, rem, statusFilled ? DEFAULT_STATUS : undefined, undefined, currentTags);
  let pushed: string[] | null = null;
  let taken: string[] = [];
  let version = item.version;
  let tagsHeldWhy = !desired.ok ? desired.why : unresolvedHold(desired, currentTags) ?? '';
  if (desired.ok && !tagsHeldWhy) {
    // The library sync leaves such a row unticked. Here the first press asks, and a second one goes ahead.
    const waits = await tagsBeside(plugin, ctx, tagsNotIn(desired.tags, currentTags), others);
    const what = JSON.stringify([...(waits.beside ?? [])].sort());
    const asked = askedOnPage.get(`${rem._id} tags`);
    askedOnPage.delete(`${rem._id} tags`);
    if (waits.beside && !(asked?.what === what && Date.now() - asked.at < ASKED_MS)) {
      askedOnPage.set(`${rem._id} tags`, { what, at: Date.now() });
      const it = waits.beside.length === 1 ? 'it' : 'them';
      tagsHeldWhy = `${besideWhy(waits)}: to keep ${it} in Zotero, add ${it} to this page, too. Pressed again, Sync takes ${it} off the paper there`;
    }
  }
  const unread = desired.ok && !tagsHeldWhy ? desired.unresolved.length : 0;
  if (tagsHeldWhy) {
    log?.log('apply', `  tags not sent to Zotero — ${tagsHeldWhy}.`);
  } else if (desired.ok && !sameTags(desired.tags, currentTags)) {
    version = await pushItemTags(plugin, key, item.version, desired.tags, log);
    pushed = desired.tags;
    taken = tagsNotIn(desired.tags, currentTags);
  }

  // NOTES: Remnote → Zotero, one-way. Unlike the bulk sync this pushes UNCONDITIONALLY rather
  // than only when the note differs — it is a deliberate, single-item user action. One item = one
  // extra request.
  let notesPushed = '';
  let notesLeft = '';
  let notesProblem = '';
  let mayRead: boolean | undefined;
  try {
    const probe = await buildNoteForDoc(plugin, ctx, rem, wantName, item.data.abstractNote);
    const built = await readAgain(plugin, ctx, rem, wantName, item.data.abstractNote, probe);
    const held =
      probe && !built
        ? { ...probe, unresolved: probe.unresolved + 1, differs: true } // the second reading found nothing at all
        : [built, probe].find((b) => b?.unresolved) ?? null;
    // Unconditional push or not, never overwrite the Zotero note with a read that lost lines (R-034). What a link
    // stands for may be left out, asked twice (or a lock stand there, when RemNote doesn't say whether it is private: JX-09);
    // a bullet of the page itself never.
    const onlyLinks = !!held && !held.missingBullets && !held.differs;
    const canGo = !held || (onlyLinks && !held.empty);
    const toSend = built && !built.empty && !built.tooLong && canGo ? built.html : undefined;
    // Only ever replace a note WE wrote (marker-bearing); hand-written notes are untouched. One that Zotero's editor has
    // saved since may hold something of the user's: it is replaced only if asked twice (R-083).
    const existing = toSend ? await ownNote(plugin, rem, await fetchItemChildNotes(plugin, key, log)) : undefined;
    const saysTheSame = !!existing && !!probe && [probe.hash, ...probe.legacyHashes].includes(existing.mark.hash);
    const resaved = !!existing?.mark.resaved;
    const sameText = resaved && saysTheSame;
    const strayed = !!existing?.strayed && !saysTheSame;
    const asks = resaved || strayed;
    const why = held ? [`${heldBackWhy(held)}${await whereLinked(plugin, ctx, rem, held.unresolvedIds)}`] : [];
    if (resaved) why.push('the note in Zotero was opened or edited there since Remzot wrote it');
    if (strayed) why.push(`the note in Zotero was written from another page, which RemNote doesn't have, and holds ${noteLines(existing.note).length} line(s)`);
    const what = JSON.stringify([held ? [...held.unresolvedIds].sort() : [], asks ? [existing.key, existing.version, sameText] : []]);
    const before = askedOnPage.get(rem._id);
    const sure = before?.what === what && Date.now() - before.at < ASKED_MS;
    const nothingElse = !pulled.length && !statusFilled && !pushed;
    askedOnPage.delete(rem._id);
    if (!canGo) {
      notesProblem = `held back the notes: ${why[0]}. ${
        onlyLinks ? 'There is nothing else on the page to send: if it stays so, mend that link or take it out' : 'Try again in a minute; if it stays so, restart RemNote'
      }`;
    } else if (built?.tooLong) {
      notesProblem = `did not send the notes (${built.html.length} characters are too many for a Zotero note)`;
    } else if (toSend && sameText && !(sure && nothingElse)) {
      // Only the look can differ, and nobody can tell whether it does. To replace a note that the user may have written in, the
      // second press must have found nothing else to do, here and below: the user may well sync the page twice for another
      // reason (HX-04). (A tag that RemNote can't read is none, or its page would never get there.)
      askedOnPage.set(rem._id, { what, at: Date.now() });
      notesLeft =
        "left its note in Zotero as it is: it was opened or edited there, and the page's text hasn't changed. Press Sync again to replace that note with the page as it looks now";
    } else if (toSend && why.length && !(sure && (nothingElse || !asks))) {
      askedOnPage.set(rem._id, { what, at: Date.now() });
      notesProblem = `held back the notes: ${why.join(', and ')}. Press Sync again to ${
        asks ? 'replace that note with the page as it reads now' : 'send them as they read now'
      }`;
    } else if (toSend && !existing && (mayRead = await mayReadNotes(plugin, log)) !== true) {
      notesProblem = `did not send the notes: ${
        mayRead === false ? NOTES_BARRED : "Zotero didn't say whether the key in the settings may see notes, so there may be one of this page's already. Try again in a moment; if it stays so, Remzot: Open Zotero Sync offers to send them"
      }`;
    } else if (toSend) {
      if (existing) await pushNoteHtml(plugin, existing.key, existing.version, toSend, log);
      else await createChildNote(plugin, key, toSend, log);
      notesPushed = `pushed notes to Zotero${held ? `, as they read now: ${heldBackWhy(held)}` : ''}${
        resaved ? ', in place of the note that was opened or edited there' : strayed ? ', in place of the one from the other page' : ''
      }`;
    }
  } catch (err) {
    // A notes failure must not abort the sync — slots and version are still worth stamping. It is told, though:
    // until 2026-12-25 the toast said "already up to date" (review F18).
    notesProblem = `could not send the notes (${errMsg(err)})`;
  }
  if (notesProblem) log?.log('apply', `  ${notesProblem}.`);

  // Stamp the post-sync version (so the next library sync won't re-diff) + this doc's last-sync
  // time (per-doc slot → powers the menu's "Sync · <date>"; no central map to bloat).
  await rem.setPowerupProperty(ZOTERO_ITEM_POWERUP, SLOTS.version, [String(version)]);
  await rem.setPowerupProperty(ZOTERO_ITEM_POWERUP, SLOTS.lastSyncedAt, [String(Date.now())]);

  const parts: string[] = [];
  if (pulled.length) parts.push(`refreshed ${pulled.map((f) => fieldLabel(f as UpdatableField)).join(', ')}`);
  if (statusFilled) parts.push(`set the empty Status to ${DEFAULT_STATUS}`);
  // (Which tags went is said: this button shows no preview, and Zotero keeps no record of them; review S-03.)
  if (pushed) parts.push(`pushed ${pushed.length} tag${pushed.length === 1 ? '' : 's'} to Zotero${taken.length ? ` and took ${taken.join(', ')} off the paper there` : ''}`);
  if (tagsHeldWhy) parts.push(`did not send the tags to Zotero (${tagsHeldWhy})`);
  if (unread) parts.push(`left out ${unread} tag${unread === 1 ? '' : 's'} RemNote can't read just now`);
  if (notesPushed) parts.push(notesPushed);
  if (notesLeft) parts.push(notesLeft);
  if (notesProblem) parts.push(notesProblem);
  const message = parts.length
    ? `Synced "${wantName}" — ${parts.join(', ')}.`
    : `"${wantName}" is already up to date.`;
  log?.log('apply', message);
  return {
    status: 'synced',
    name: wantName,
    pulled: statusFilled ? [...pulled, 'status'] : pulled,
    pushed,
    message,
    unsent: !!(tagsHeldWhy || unread || notesProblem),
  };
}

// ───────────────────────── Add a related paper to Zotero + Remnote ─────────────────────────

/** Options for adding a related paper. */
export interface AddRelatedOpts {
  /** Zotero collection keys to file the new item under (e.g. the current item's collections). */
  collectionKeys?: string[];
}

/** Outcome of adding one related paper. */
export interface AddRelatedResult {
  ok: boolean;
  /** The Remnote doc's rem id (when ok). */
  remId?: string;
  /** The new Zotero item key (set even if the Remnote-doc step then failed). */
  key?: string;
  /** What happened when ok: added to Zotero and RemNote, an existing Zotero item given its RemNote
   *  doc, or an existing doc used as it is. */
  outcome?: 'created' | 'adopted' | 'existing-doc';
  /** Human-readable summary suitable for a toast. */
  message: string;
  /** Added, but not to the collection it was meant for, and why (it isn't in `message`). */
  notFiled?: string;
}

/** The pages in Items by this name. Goes through Items' own list: RemNote's `findByName` goes by a stored key,
 *  and can miss a page that was moved right after it was named, as Remzot itself did until 0.7.0. It is asked as well, since
 *  RemNote leaves out of a list any rem whose read failed (review F6). */
async function pagesNamed(plugin: RNPlugin, name: string): Promise<PluginRem[]> {
  const named = new Map<string, PluginRem>();
  for (const items of await findItemsDocs(plugin)) {
    const byName = await plugin.rem.findByName([name], items._id);
    for (const page of [...(await items.getChildrenRem()), ...(byName?.parent === items._id ? [byName] : [])]) {
      if ((await textOf(plugin, page.text)).trim() === name && !(await isStructuralRem(page))) named.set(page._id, page);
    }
  }
  return [...named.values()].sort(byAge);
}

/**
 * Add a single related paper (a reference/citation row) to BOTH Zotero and Remnote, by its DOI — and never
 * a second time: when it can't be told whether you have the paper, nothing is added (R-069).
 *   0) DEDUP: a page in Zotero/Items with this DOI is used as it is. Else, if the DOI is already in the
 *      Zotero library, reuse that item (don't POST a duplicate), and its page if it has one.
 *   1) Else Citoid (Wikipedia) resolves the DOI → a ready Zotero item.
 *   2) POST it to the user's Zotero library (filed into `opts.collectionKeys` if given).
 *   3) Re-fetch the (created or existing) item and run the SAME create path the bulk sync uses
 *      (`createItemDoc`) to make the `Zotero/Items` doc — or link the page that is already there under the
 *      item's name but has no Zotero key, as the sync's Will match does.
 *
 * One pane at a time adds a paper (`onlyOnce`, review F20).
 *
 * Requires a DOI (Citoid is DOI-keyed). Returns `{ok:false, message}` for every failure (no DOI, RemNote or
 * Zotero not answering, Citoid 404, Zotero create failure, read-back miss), so the UI can toast a single
 * clear message; it throws only when the plugin needs a reload, and what a lower layer has toasted already
 * (missing credentials, an item that can't be fetched).
 */
export async function addRelatedItem(
  plugin: RNPlugin,
  paper: { doi?: string; title?: string },
  ctx: SyncContext,
  opts: AddRelatedOpts = {},
  log?: SyncLog
): Promise<AddRelatedResult> {
  log?.section('Add related item');
  const title = paper.title || 'This paper';
  const doi = paper.doi?.trim();
  if (!doi) return { ok: false, message: `"${title}" has no DOI — can't add it automatically.` };
  return (
    (await onlyOnce(plugin, `add:${normalizeDoi(doi)}`, () => addPaper(plugin, { doi, title: paper.title }, title, ctx, opts, log))) ?? {
      ok: false,
      message: `"${title}" is being added in another pane.`,
    }
  );
}

/**
 * A paper's page, if it has one (`existing`): by its key (RemNote didn't give the page's DOI, or it was put into a folder since
 * the library was last asked for those: review G-01), or by its name. A page by that name without a key (`unlinked`) is one made
 * by hand or by a citation picker, or by an Add cut short: it becomes the paper's page. A second page beside it would leave it
 * for the next sync to put under Will delete. Throws when RemNote doesn't say. (By name last: a page that a sync in another
 * window makes has its name at once, and only then its key.)
 */
async function pageFor(
  plugin: RNPlugin,
  item: ZoteroItem,
  library: Library,
  adopted: boolean
): Promise<{ existing?: string; unlinked?: PluginRem }> {
  const known = library.byKey.get(item.key) ?? (adopted ? (await unlistedPages(plugin, library.papers > 0)).get(item.key)?._id : undefined);
  if (known) return { existing: known };
  let unlinked: PluginRem | undefined;
  for (const page of await pagesNamed(plugin, displayName(item))) {
    const key = await storedKey(page);
    if (key === item.key) return { existing: page._id };
    if (!key) unlinked ??= page; // oldest first
  }
  return { unlinked };
}

/** What `addRelatedItem` does, one pane at a time. */
async function addPaper(
  plugin: RNPlugin,
  paper: { doi: string; title?: string },
  title: string,
  ctx: SyncContext,
  asked: AddRelatedOpts,
  log?: SyncLog
): Promise<AddRelatedResult> {
  // (A paper may still name a collection that is in the trash: the new one isn't filed there.)
  const opts = { collectionKeys: asked.collectionKeys?.filter((key) => !ctx.meta.trashed?.has(key)) };
  // 0) Is it in the library? Asked now: the list it was picked from may be older than its page, or drawn
  //    before RemNote gave the whole library.
  const library = await readLibrary(plugin);
  const had = library.byDoi.get(normalizeDoi(paper.doi));
  if (had) return { ok: true, remId: had, outcome: 'existing-doc', message: `"${title}" is already in your library.` };
  if (!library.items) {
    return {
      ok: false,
      message:
        "RemNote didn't give Zotero › Items, so nothing was added. Try again in a moment. " +
        '(If you have no such page yet, Remzot: Open Zotero Sync makes it.)',
    };
  }
  const unknown = library.unread.find((p) => !p.key);
  if (unknown) {
    return {
      ok: false,
      message: `RemNote didn't give your page "${unknown.name}" just now, and it may be this paper, so "${title}" was not added. Try again in a moment.`,
    };
  }
  const powerup = await registeredPowerup(plugin);

  //    … or in Zotero? Looked for by its words, and among the papers whose DOI no page tells: those without a page,
  //    and those whose DOI RemNote didn't give.
  const notChecked = (err: unknown): AddRelatedResult => {
    if ((err as { toasted?: boolean }).toasted) throw err;
    return { ok: false, message: `Couldn't check whether "${title}" is in Zotero already (${errMsg(err)}), so it was not added. Try again in a moment.` };
  };
  let item: ZoteroItem | null;
  try {
    item = await findZoteroItemByDoi(plugin, paper.doi, log, paper.title, {
      keys: library.unread.map((p) => p.key),
      hasPage: (key) => library.byKey.has(key),
    });
  } catch (err) {
    return notChecked(err);
  }

  let data: CitoidItem | undefined;
  if (!item) {
    // 1) Citoid. It knows the paper better than the row did, so it is looked for once more by its title, first
    //    author and year before anything is made (review F19).
    try {
      data = await fetchCitoidItem(paper.doi, log);
    } catch (err) {
      return {
        ok: false,
        message: (err as { notFound?: boolean }).notFound
          ? `Couldn't find metadata for DOI ${paper.doi} (Citoid) — "${title}" not added.`
          : `Couldn't add "${title}" to Zotero: ${errMsg(err)}`,
      };
    }
    const first = data.creators?.[0];
    try {
      item = await findZoteroItemByDoi(plugin, paper.doi, log, String(data.title ?? ''), {
        authorYear: `${first?.lastName ?? first?.name ?? ''} ${/\d{4}/.exec(String(data.date ?? ''))?.[0] ?? ''}`.trim(),
      });
    } catch (err) {
      return notChecked(err);
    }
  }
  const adopted = !!item;

  if (!item && data) {
    // 2) Zotero create.
    let key: string;
    try {
      if (opts.collectionKeys?.length) data.collections = opts.collectionKeys;
      const [r] = await createZoteroItems(plugin, [data], log);
      if (!r?.ok || !r.key) {
        return { ok: false, message: `Couldn't add "${title}" to Zotero: ${r?.error ?? 'no key returned'}.` };
      }
      key = r.key;
    } catch (err) {
      return { ok: false, message: `Couldn't add "${title}" to Zotero: ${errMsg(err)}` };
    }

    // 3) Re-fetch the created item in full (version, parsedDate, tags) — fetchItemByKey is
    //    eventually-consistent, so one short retry covers Zotero's replication lag.
    item = await fetchItemByKey(plugin, key, log);
    if (!item) {
      await new Promise((resolve) => setTimeout(resolve, 700));
      item = await fetchItemByKey(plugin, key, log);
    }
    if (!item) {
      return {
        ok: false,
        key,
        message: `Added "${title}" to Zotero (key ${key}), but couldn't read it back to build the Remnote doc — it'll appear on the next full sync.`,
      };
    }
  }
  if (!item) return { ok: false, message: `Couldn't add "${title}" to Zotero.` };

  /** The page without a key that becomes the paper's (`pageFor`). */
  let unlinked: PluginRem | undefined;
  /** The answer, when the paper has a page, or when RemNote doesn't say. */
  const itsPage = async (of: ZoteroItem): Promise<AddRelatedResult | undefined> => {
    let existing: string | undefined;
    try {
      ({ existing, unlinked } = await pageFor(plugin, of, library, adopted));
    } catch (err) {
      return {
        ok: false,
        key: of.key,
        message: `"${title}" is in Zotero, but RemNote couldn't say whether it has a page (${errMsg(err)}), so none was made. Try again in a moment; if it stays so, Remzot: Open Zotero Sync offers to make it.`,
      };
    }
    if (!existing) return undefined;
    log?.log('apply', `${of.key} is already in Zotero and RemNote (doc ${existing}) — used as it is.`);
    noteAdded(paper.doi, existing);
    return {
      ok: true,
      remId: existing,
      key: of.key,
      outcome: 'existing-doc',
      message: `"${displayName(of)}" is already in Zotero and Remnote.`,
    };
  };
  const has = await itsPage(item);
  if (has) return has;

  // If the item ALREADY existed in Zotero (adopted) and we have target collection(s) — from the
  // chevron picker or the host item — file it into them server-side (ADDITIVE union; never removes
  // its existing collections), then re-fetch so the doc's Collection(s) slot reflects the add.
  // Otherwise the picked collection would be a silent no-op for adopted items. Non-fatal on failure, and said.
  let notFiled = '';
  if (adopted && opts.collectionKeys?.length) {
    const have = new Set(item.data.collections ?? []);
    const missing = opts.collectionKeys.filter((c) => !have.has(c));
    if (missing.length) {
      try {
        await pushItemCollections(plugin, item.key, item.version, [...have, ...missing], log);
        const refreshed = await fetchItemByKey(plugin, item.key, log);
        if (refreshed) item = refreshed;
      } catch (err) {
        log?.log('apply', `Couldn't file existing item ${item.key} into the picked collection(s): ${errMsg(err)}`);
        notFiled = `It could not be filed in the collection, though: ${errMsg(err)}`;
      }
      // That took a second or more, in which a sync in another window may have made the page (K-3).
      const by = await itsPage(item);
      if (by) return { ...by, ...(notFiled ? { notFiled } : {}) };
    }
  }

  // Build the Remnote doc from the created-or-existing item (shared tail).
  try {
    let rem = unlinked;
    if (rem) await finishItemDoc(plugin, ctx, rem, item, powerup, Date.now(), log);
    else ({ rem } = await createItemDoc(plugin, ctx, item, library.items, powerup, Date.now(), log));
    noteAdded(paper.doi, rem._id);
    const name = displayName(item);
    return {
      ok: true,
      remId: rem._id,
      key: item.key,
      outcome: adopted ? 'adopted' : 'created',
      message:
        unlinked
          ? adopted
            ? `"${name}" is already in Zotero and had a page in Remnote — linked the two.`
            : `Added "${name}" to Zotero and linked it to the page it had in Remnote.`
          : adopted
          ? `"${name}" is already in Zotero — linked it into Remnote.`
          : `Added "${name}" to Zotero and Remnote.`,
      ...(notFiled ? { notFiled } : {}),
    };
  } catch (err) {
    return {
      ok: false,
      key: item.key,
      message: adopted
        ? `"${title}" is already in Zotero; the Remnote doc failed: ${errMsg(err)}`
        : `Added "${title}" to Zotero (key ${item.key}); the Remnote doc failed: ${errMsg(err)}`,
    };
  }
}
