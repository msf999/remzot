/**
 * "Remzot: Convert Inline Citations" (2026-11-05). Run inside a paper's doc under Zotero/Items, it
 * turns the paper's own citation numbers — "[2]", "[2,3]", "[34–37]" in its highlights and notes —
 * into `\cite{‹ref›, ‹ref›}`, each ‹ref› a reference to the cited paper's doc (the form Rem2Tex's
 * citekeys use). The numbers are matched against the paper's reference list from Crossref, and the
 * popup (convert_citations.tsx) lets the user change or untick every match first. A cited paper
 * missing from the library is added on the way: to Zotero (by its DOI) and to Zotero/Items — and to
 * Incremental Everything when "Make new items Incremental" is on; one already in Zotero only gets its
 * RemNote doc; one already in both is just cited.
 *
 * Nothing is written until `convertCitations`, which looks at each rem again right before writing it (review
 * F27, F28): one whose citations changed after the scan, or that moved out of the paper, is skipped, never
 * overwritten. A place that may not be a citation ("[001] direction") is left alone unless every place its
 * number appears is like that and you ticked it. The pure parsing and rewriting live in `citations.ts`.
 */
import { AppEvents, RemType, SelectionType, type PluginRem, type RichTextInterface, type RNPlugin } from '@remnote/plugin-sdk';
import { contextOf, rewriteRichText, scanRichText, type FoundGroup, type GroupEdit } from './citations';
import { CONVERT_WIDGET, SESSION, SLOTS, ZOTERO_ITEM_POWERUP } from './consts';
import type { SyncLog } from './log';
import { isPropertyRem, safeRichTextToString } from './notes';
import { findItemsDocs, type Library, normalizeDoi, paperDoi } from './library';
import type { NumberedRefList, RelatedPaper } from './semantic';
import { addRelatedItem, registeredPowerup, type SyncContext } from './sync';

const COMMAND = 'Remzot: Convert Inline Citations';
const NOT_PLACED = `Put the cursor in a rem of a paper under Zotero/Items, or open the paper, then run ${COMMAND} again.`;
const NOT_UNDER_ITEMS = `${COMMAND} only works inside a paper's document under Zotero/Items.`;
const MIXED = 'Those rems belong to different papers — select rems from one paper at a time.';

const errMsg = (err: unknown): string => (err instanceof Error ? err.message : String(err));
const yieldToHost = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));

// ───────────────────────── Where the command runs ─────────────────────────

export type ConvertTarget = { ok: true; paperId: string; rootIds: string[] } | { ok: false; message: string };

/** The paper doc (a direct child of Items — of any copy of it) that `remId` is or sits under; undefined otherwise. */
async function paperOf(plugin: RNPlugin, remId: string, itemsIds: string[]): Promise<string | undefined> {
  let rem = await plugin.rem.findOne(remId);
  for (let depth = 0; rem && depth < 500; depth++) {
    const parentId = rem.parent;
    if (!parentId) return undefined;
    if (itemsIds.includes(parentId)) return rem._id;
    rem = await plugin.rem.findOne(parentId);
  }
  return undefined;
}

/** How long a remembered caret position or selection stays usable by the command. */
const REMEMBERED_MS = 60_000;

/**
 * Remember where the caret is, and any block selection of rems, on every editor selection change. A
 * command run from the Omnibar finds both already wiped (Rem2Tex measured it, 2026-10-12), so
 * `resolveConvertTarget` falls back to these. Registered once, from index.tsx.
 */
export function trackEditorFocus(plugin: RNPlugin): void {
  plugin.event.addListener(AppEvents.EditorSelectionChanged, undefined, async () => {
    try {
      const focused = await plugin.focus.getFocusedRem();
      if (focused) await plugin.storage.setSession(SESSION.lastFocus, { remIds: [focused._id], at: Date.now() });
      const selection = await plugin.editor.getSelection();
      if (selection?.type === SelectionType.Rem && selection.remIds?.length) {
        await plugin.storage.setSession(SESSION.lastSelection, { remIds: selection.remIds, at: Date.now() });
      } else if (selection?.type === SelectionType.Text) {
        // The caret is in one rem again, so an older block selection would only mislead.
        await plugin.storage.setSession(SESSION.lastSelection, undefined);
      }
    } catch {
      // a tracker must never throw
    }
  });
}

/**
 * What the command runs on: the selected rems, else the rem holding the caret — live, or as
 * remembered in the last minute when the Omnibar has wiped them — else the document open in the
 * focused pane. A remembered rem is used only if it belongs to the paper that pane shows. All of it
 * must sit in ONE paper's doc under Zotero/Items.
 */
export async function resolveConvertTarget(plugin: RNPlugin): Promise<ConvertTarget> {
  const items = (await findItemsDocs(plugin)).map((doc) => doc._id);
  const pane = await plugin.window.getFocusedPaneId().catch(() => undefined);
  const paneDoc = pane ? await plugin.window.getOpenPaneRemId(pane).catch(() => undefined) : undefined;

  let ids: string[] = [];
  const selection = await plugin.editor.getSelectedRem().catch(() => undefined);
  if (selection?.remIds?.length) ids = [...selection.remIds];
  if (!ids.length) {
    const focused = await plugin.focus.getFocusedRem().catch(() => undefined);
    if (focused) ids = [focused._id];
  }
  if (!ids.length) {
    for (const key of [SESSION.lastSelection, SESSION.lastFocus]) {
      const kept = await plugin.storage.getSession<{ remIds: string[]; at: number }>(key).catch(() => undefined);
      if (!kept?.remIds?.length || Date.now() - kept.at > REMEMBERED_MS) continue;
      const samePaper = !paneDoc || (await paperOf(plugin, kept.remIds[0], items)) === (await paperOf(plugin, paneDoc, items));
      if (samePaper) {
        ids = [...kept.remIds];
        break;
      }
    }
  }
  if (!ids.length && paneDoc) ids = [paneDoc];
  if (!ids.length) return { ok: false, message: NOT_PLACED };

  let paperId: string | undefined;
  for (const id of ids) {
    const paper = await paperOf(plugin, id, items);
    if (!paper) return { ok: false, message: NOT_UNDER_ITEMS };
    if (paperId && paper !== paperId) return { ok: false, message: MIXED };
    paperId = paper;
  }
  return { ok: true, paperId: paperId as string, rootIds: ids };
}

/** The paper the citations belong to. */
export interface PaperInfo {
  id: string;
  name: string;
  doi: string;
  key: string;
}

/** Throws when the paper has a DOI RemNote doesn't give. */
export async function readPaper(plugin: RNPlugin, paperId: string): Promise<PaperInfo | null> {
  const rem = await plugin.rem.findOne(paperId);
  if (!rem) return null;
  const name = (await safeRichTextToString(plugin, rem.text)).trim();
  const doi = await paperDoi(plugin, rem);
  if (doi === null) throw new Error(`RemNote didn't give the DOI of ${name} just now. Try again in a moment.`);
  const key = (await rem.getPowerupProperty(ZOTERO_ITEM_POWERUP, SLOTS.key).catch(() => '')) ?? '';
  return { id: rem._id, name, doi: normalizeDoi(doi), key: key.trim() };
}

// ───────────────────────── Scan ─────────────────────────

/** One citation group as found in a rem. */
export interface Occurrence {
  remId: string;
  field: 'text' | 'backText';
  numbers: number[];
  raw: string;
  doubt?: string;
  /** The text around it (the rem's whole text, references left out). */
  context: { before: string; match: string; after: string };
}

/** A rem with at least one citation group. */
export interface ScannedRem {
  id: string;
  occurrences: Occurrence[];
}

export interface ScanResult {
  rems: ScannedRem[];
  remsScanned: number;
}

/** A rich text element as plain text, for context: strings, formatted text, LaTeX, annotations. */
const elementText = (el: unknown): string =>
  typeof el === 'string'
    ? el
    : el && typeof el === 'object' && ['m', 'x', 'n'].includes(String((el as { i?: string }).i))
    ? String((el as { text?: string }).text ?? '')
    : '';

/** The citation groups in one field of a rem, with their context. */
function occurrencesIn(remId: string, field: 'text' | 'backText', rt: RichTextInterface | undefined): { found: FoundGroup[]; occurrences: Occurrence[] } {
  const found = scanRichText(rt);
  if (!found.length) return { found, occurrences: [] };
  const parts = (rt as unknown[]).map(elementText);
  const offsets: number[] = [];
  parts.reduce((at, s, i) => ((offsets[i] = at), at + s.length), 0);
  const whole = parts.join('');
  const occurrences = found.map((f) => ({
    remId,
    field,
    numbers: f.group.numbers,
    raw: f.group.raw,
    ...(f.group.doubt ? { doubt: f.group.doubt } : {}),
    context: f.wholeElement
      ? contextOf(whole, offsets[f.elIndex], offsets[f.elIndex] + parts[f.elIndex].length)
      : contextOf(whole, offsets[f.elIndex] + f.group.start, offsets[f.elIndex] + f.group.end),
  }));
  return { found, occurrences };
}

/**
 * Every citation group in the target rems and everything under them, in document order. Running on
 * the paper's own doc scans its whole body; property rems (Title, Authors, …) and portals — which show
 * rems that live elsewhere, RemNote's hidden References portal among them — are left out. Throws when RemNote
 * doesn't give a rem's bullets: "no citations found" would be a wrong answer then.
 */
export async function scanForCitations(plugin: RNPlugin, paperId: string, rootIds: string[]): Promise<ScanResult> {
  const roots: PluginRem[] = [];
  for (const id of rootIds) {
    const rem = await plugin.rem.findOne(id);
    if (!rem) continue;
    if (id === paperId) {
      for (const child of await rem.getChildrenRem()) if (!(await isPropertyRem(child))) roots.push(child);
    } else if (!(await isPropertyRem(rem))) {
      roots.push(rem);
    }
  }

  const seen = new Set<string>();
  const rems: ScannedRem[] = [];
  let remsScanned = 0;
  for (const root of roots) {
    if (seen.has(root._id)) continue;
    // One host call gets the subtree, in document order; each RemObject carries its text and its true
    // `parent`. The walk follows `parent`, not a rem's own `children` list, which RemNote leaves EMPTY for
    // rems it hasn't loaded this session — a collapsed part of the doc, say (Gotchas; R-062).
    const all: PluginRem[] | undefined = await root.getDescendants().catch(() => undefined);
    if (!Array.isArray(all)) throw new Error("RemNote didn't give all the bullets just now. Try again in a moment.");
    const kidsOf = new Map<string, PluginRem[]>();
    for (const r of all) {
      if (typeof r?.parent !== 'string') continue;
      const list = kidsOf.get(r.parent);
      if (list) list.push(r);
      else kidsOf.set(r.parent, [r]);
    }
    const walk = async (rem: PluginRem): Promise<void> => {
      if (seen.has(rem._id)) return;
      seen.add(rem._id);
      if (rem.type === RemType.PORTAL) return;
      remsScanned++;
      const occurrences = [
        ...occurrencesIn(rem._id, 'text', rem.text).occurrences,
        ...occurrencesIn(rem._id, 'backText', rem.backText).occurrences,
      ];
      if (occurrences.length) rems.push({ id: rem._id, occurrences });
      for (const kid of kidsOf.get(rem._id) ?? []) await walk(kid);
    };
    await walk(root);
  }
  return { rems, remsScanned };
}

// ───────────────────────── The library ─────────────────────────

/** The library doc (rem id) for a reference, matched by DOI. */
export const libraryDocFor = (paper: RelatedPaper, lib: Library): string | undefined =>
  paper.doi ? lib.byDoi.get(paper.doi) : undefined;

/** A reference can be cited when it is in the library or can be added (it has a DOI). */
export const canConvert = (paper: RelatedPaper, lib: Library): boolean => !!paper.doi || !!libraryDocFor(paper, lib);

// ───────────────────────── Rows: one per citation number ─────────────────────────

/** One match of a number to a reference — what the popup shows as a tick + dropdown. */
export interface Assignment {
  id: string;
  /** Index into the reference list; null until one is picked. */
  refIndex: number | null;
  ticked: boolean;
}

/** One citation number found in the text, the places it appears, and the reference(s) it maps to. */
export interface NumberRow {
  n: number;
  occurrences: Occurrence[];
  /** Set when EVERY place it appears looks like something other than a citation. Ticked, those are converted all
   *  the same; when only some places do, they are left alone (review F25). */
  doubt?: string;
  /** Why nothing was matched automatically. */
  missing?: string;
  /** Usually one; several when the paper lists several works under this number. */
  assignments: Assignment[];
}

/**
 * The popup's starting rows: each number found, matched to the reference(s) the paper lists under that
 * number. A match starts ticked unless every place the number appears looks like a non-citation, or
 * the reference can't be cited (no DOI and not in the library). Unnumbered lists match nothing.
 */
export function buildRows(scan: ScanResult, refs: NumberedRefList, lib: Library): NumberRow[] {
  const byNumber = new Map<number, Occurrence[]>();
  for (const r of scan.rems)
    for (const o of r.occurrences)
      for (const n of o.numbers) {
        const list = byNumber.get(n) ?? [];
        list.push(o);
        byNumber.set(n, list);
      }
  return [...byNumber.keys()]
    .sort((a, b) => a - b)
    .map((n): NumberRow => {
      const occurrences = byNumber.get(n) as Occurrence[];
      const doubtful = occurrences.filter((o) => o.doubt);
      const doubt = doubtful.length === occurrences.length ? doubtful[0].doubt : undefined;
      const matches = refs.numbered && n
        ? refs.refs.map((r, i) => ({ r, i })).filter(({ r }) => r.n === n)
        : [];
      if (!matches.length) {
        const missing = !refs.refs.length
          ? 'no reference list was found for this paper'
          : refs.numbered
          ? `the reference list has no number ${n}`
          : 'the reference list has no numbers — pick the reference';
        return { n, occurrences, ...(doubt ? { doubt } : {}), missing, assignments: [{ id: `${n}:0`, refIndex: null, ticked: false }] };
      }
      return {
        n,
        occurrences,
        ...(doubt ? { doubt } : {}),
        assignments: matches.map(({ r, i }, k) => ({ id: `${n}:${k}`, refIndex: i, ticked: !doubt && canConvert(r.paper, lib) })),
      };
    });
}

// ───────────────────────── Convert ─────────────────────────

/** What happened to one cited paper. */
export interface PaperOutcome {
  refIndex: number;
  ok: boolean;
  remId?: string;
  /** In the library already / added to Zotero and RemNote / in Zotero, given its RemNote doc / in
   *  both already (found by Zotero key) / failed. */
  how: 'library' | 'created' | 'adopted' | 'existing-doc' | 'failed';
  message: string;
  /** Added, but not to the collection picked, and why. */
  notFiled?: string;
}

export interface ConvertResult {
  papers: PaperOutcome[];
  remsChanged: number;
  remsSkipped: { remId: string; reason: string }[];
  groupsConverted: number;
  citesWritten: number;
  /** Ticked numbers that stay in the text because not every paper ticked under them could be cited (review F29). */
  numbersLeft: number[];
  /** The pages of the papers the popup's library didn't have, for the on-page menu. */
  added: { doi: string; remId: string }[];
}

export interface ConvertArgs {
  /** The paper the citations belong to. */
  paperId: string;
  scan: ScanResult;
  rows: NumberRow[];
  refs: NumberedRefList;
  lib: Library;
  /** The sync context for adding papers (item types + collections), built on first use. */
  getContext: () => Promise<SyncContext>;
  /** Zotero collections a newly added paper is filed into. */
  collectionKeys: string[];
}

export interface ConvertCallbacks {
  onPaper?: (outcome: PaperOutcome) => void;
  onProgress?: (done: number, total: number) => void;
}

/** Same groups, as written, in the same order, and still citations — unchanged since the scan. ("see [1]" that has
 *  become "along the [1] direction" is not: `doubt` differs.) */
const sameCitations = (stored: Occurrence[], fresh: Occurrence[]): boolean =>
  stored.length === fresh.length && stored.every((o, i) => o.raw === fresh[i].raw && o.doubt === fresh[i].doubt);

/** Why the page the library lists for `doi` can't be cited: it is gone, or its DOI was changed since. '' when it can. */
async function notThatPaper(plugin: RNPlugin, pageId: string, doi: string): Promise<string> {
  const page = await plugin.rem.findOne(pageId);
  if (!page) return 'its page in RemNote is gone — run the command again';
  const now = await paperDoi(plugin, page);
  if (now === null) return "RemNote didn't give the DOI of its page just now — try again in a moment";
  return normalizeDoi(now) === doi ? '' : 'the DOI of its page has changed — run the command again';
}

/**
 * Convert the ticked matches. First every cited paper gets a doc — from the library, or added to
 * Zotero and RemNote — then each rem is rewritten: every group whose numbers resolved becomes
 * `\cite{‹ref›, …}`, and numbers that were not converted stay behind as "[n]" — also one that stands for several
 * papers when one of them couldn't be cited. Each side of a rem is read again right before it is written: one whose
 * citations changed after the scan is skipped; other edits to it are fine (the groups are found afresh).
 * Throws before anything is done when the plugin needs a reload (R-020).
 */
export async function convertCitations(
  plugin: RNPlugin,
  args: ConvertArgs,
  cb: ConvertCallbacks = {},
  log?: SyncLog
): Promise<ConvertResult> {
  log?.section('Convert inline citations');
  await registeredPowerup(plugin);
  const ticked = new Map<number, number[]>();
  for (const row of args.rows)
    for (const a of row.assignments)
      if (a.ticked && a.refIndex !== null) {
        const list = ticked.get(row.n) ?? [];
        if (!list.includes(a.refIndex)) list.push(a.refIndex);
        ticked.set(row.n, list);
      }
  const needed = [...new Set([...ticked.values()].flat())];
  const remsToWrite = args.scan.rems.filter((r) => r.occurrences.some((o) => o.numbers.some((n) => ticked.has(n))));
  const total = needed.length + remsToWrite.length;
  let done = 0;
  const step = async (): Promise<void> => {
    cb.onProgress?.(++done, total);
    await yieldToHost();
  };

  // 1) A doc for every cited paper.
  const docFor = new Map<number, string>();
  const madeThisRun = new Map<string, string>();
  const papers: PaperOutcome[] = [];
  const added: ConvertResult['added'] = [];
  for (const refIndex of needed) {
    const { paper, label } = args.refs.refs[refIndex];
    const title = paper.title || paper.fallbackTitle || paper.doi;
    let outcome: PaperOutcome;
    const inLibrary = libraryDocFor(paper, args.lib);
    const earlier = paper.doi ? madeThisRun.get(paper.doi) : undefined;
    if (inLibrary) {
      const why = await notThatPaper(plugin, inLibrary, paper.doi).catch(errMsg);
      outcome = why
        ? { refIndex, ok: false, how: 'failed', message: why }
        : { refIndex, ok: true, remId: inLibrary, how: 'library', message: 'in your library' };
    } else if (earlier) {
      outcome = { refIndex, ok: true, remId: earlier, how: 'library', message: 'added earlier in this run' };
    } else if (!paper.doi) {
      outcome = { refIndex, ok: false, how: 'failed', message: "no DOI, so it can't be added" };
    } else {
      try {
        const res = await addRelatedItem(
          plugin,
          { doi: paper.doi, title: paper.title || paper.fallbackTitle },
          await args.getContext(),
          { collectionKeys: args.collectionKeys },
          log
        );
        outcome =
          res.ok && res.remId
            ? { refIndex, ok: true, remId: res.remId, how: res.outcome ?? 'created', message: [res.message, res.notFiled].filter(Boolean).join(' '), notFiled: res.notFiled }
            : { refIndex, ok: false, how: 'failed', message: res.message };
        if (outcome.ok && outcome.remId) added.push({ doi: paper.doi, remId: outcome.remId });
      } catch (err) {
        outcome = { refIndex, ok: false, how: 'failed', message: errMsg(err) };
      }
    }
    if (outcome.ok && outcome.remId) {
      docFor.set(refIndex, outcome.remId);
      if (paper.doi) madeThisRun.set(paper.doi, outcome.remId);
    }
    papers.push(outcome);
    log?.log('convert', `[${label || '?'}] ${title}: ${outcome.how} — ${outcome.message}`);
    cb.onPaper?.(outcome);
    await step();
  }

  // 2) What each ticked number becomes: the pages of ALL the papers ticked under it, or nothing.
  const pagesFor = new Map<number, string[]>();
  const numbersLeft: number[] = [];
  for (const [n, chosen] of ticked) {
    const pages = chosen.map((i) => docFor.get(i)).filter((x): x is string => !!x);
    if (pages.length === chosen.length) pagesFor.set(n, [...new Set(pages)]);
    else numbersLeft.push(n);
  }
  if (numbersLeft.length) log?.log('convert', `Left as they are, since a paper under them could not be cited: ${numbersLeft.map((n) => `[${n}]`).join(', ')}.`);
  /** Numbers whose every place is doubtful; the user ticked them knowing that. */
  const allDoubtful = new Set(args.rows.filter((row) => row.doubt).map((row) => row.n));

  // 3) Rewrite the rems.
  let remsChanged = 0;
  let groupsConverted = 0;
  let citesWritten = 0;
  const remsSkipped: ConvertResult['remsSkipped'] = [];
  const itemsIds = (await findItemsDocs(plugin)).map((doc) => doc._id);
  for (const stored of remsToWrite) {
    let written = 0;
    try {
      for (const field of ['text', 'backText'] as const) {
        const before = stored.occurrences.filter((o) => o.field === field);
        if (!before.length) continue;
        // Read afresh for each side: writing the first takes a moment, and the second may be edited in it.
        const rem = await plugin.rem.findOne(stored.id);
        if (!rem) throw new Skip('it no longer exists');
        if ((await paperOf(plugin, rem._id, itemsIds)) !== args.paperId) throw new Skip('it was moved out of the paper');
        const rt = rem[field];
        const { found, occurrences } = occurrencesIn(rem._id, field, rt);
        if (!rt || !sameCitations(before, occurrences)) throw new Skip('its citations changed after the scan — run the command again');

        const edits: GroupEdit[] = [];
        const converted: string[] = [];
        for (const g of found) {
          const remIds: string[] = [];
          const leftover: number[] = [];
          for (const n of g.group.numbers) {
            const pages = !g.group.doubt || allDoubtful.has(n) ? pagesFor.get(n) : undefined;
            if (!pages) leftover.push(n);
            for (const id of pages ?? []) if (!remIds.includes(id)) remIds.push(id);
          }
          if (!remIds.length) continue;
          edits.push({ elIndex: g.elIndex, start: g.group.start, end: g.group.end, remIds, leftover });
          converted.push(`[${g.group.numbers.filter((n) => !leftover.includes(n)).join(', ')}]`);
        }
        if (!edits.length) continue;
        const next = rewriteRichText(rt, edits);
        if (field === 'text') await rem.setText(next);
        else await rem.setBackText(next);
        written += edits.length;
        groupsConverted += edits.length;
        citesWritten += edits.reduce((s, e) => s + e.remIds.length, 0);
        // (Not the bullet's text: the Log is made to be shown, and the bullet may be a private one.)
        log?.log('convert', `Rem ${rem._id} (${field}): ${converted.join(' ')} converted.`);
      }
    } catch (err) {
      const reason = err instanceof Skip ? err.message : `writing it failed: ${errMsg(err)}`;
      remsSkipped.push({ remId: stored.id, reason: written ? `one side of it was converted, the other not: ${reason}` : reason });
      log?.log('convert', `Skipped ${stored.id}${written ? ' halfway' : ''}: ${reason}.`);
    }
    if (written) remsChanged++;
    await step();
  }

  log?.log(
    'convert',
    `Done: ${groupsConverted} group(s) in ${remsChanged} rem(s), ${citesWritten} citation(s); ` +
      `${papers.filter((p) => p.how === 'created').length} added to Zotero, ` +
      `${papers.filter((p) => p.how === 'adopted').length} given a RemNote doc, ` +
      `${papers.filter((p) => !p.ok).length} failed; ${remsSkipped.length} rem(s) skipped.`
  );
  return { papers, remsChanged, remsSkipped, groupsConverted, citesWritten, numbersLeft, added };
}

/** Why a rem is left as it is. */
class Skip extends Error {}

// ───────────────────────── The command ─────────────────────────

/** The command's action: check where it runs, then open the popup (which scans and matches). */
export async function openConvertCitations(plugin: RNPlugin): Promise<void> {
  try {
    await registeredPowerup(plugin);
    const target = await resolveConvertTarget(plugin);
    if (!target.ok) {
      await plugin.app.toast(target.message);
      return;
    }
    const paper = await readPaper(plugin, target.paperId);
    if (!paper) {
      await plugin.app.toast(NOT_UNDER_ITEMS);
      return;
    }
    if (!paper.doi) {
      await plugin.app.toast(`${paper.name || 'This paper'} has no DOI, so Remzot can't get its reference list.`);
      return;
    }
    const scan = await scanForCitations(plugin, target.paperId, target.rootIds);
    if (!scan.rems.length) {
      await plugin.app.toast(
        target.rootIds.includes(target.paperId)
          ? `No [n] citations found in ${paper.name}.`
          : 'No [n] citations found in that rem or under it.'
      );
      return;
    }
    // Clicking outside must not close it mid-write: Close is the way out.
    await plugin.widget.openPopup(CONVERT_WIDGET, { paperId: target.paperId, rootIds: target.rootIds }, false);
  } catch (err) {
    await plugin.app.toast(`${COMMAND} failed: ${errMsg(err)}`);
  }
}
