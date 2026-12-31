import { renderWidget, usePlugin } from '@remnote/plugin-sdk';
import { useEffect, useRef, useState } from 'react';
import {
  applySyncPlan,
  besideWhy,
  buildSyncContext,
  computeSyncPlan,
  holdsOwn,
  registeredPowerup,
  type EntryGroup,
  type DeleteEntry,
  type SyncContext,
  type SyncPlan,
} from '../lib/sync';
import { fetchTopItems, isAbortError } from '../lib/zoteroApi';
import { fieldLabel, HIERARCHY, STORAGE } from '../lib/consts';
import { SyncLog } from '../lib/log';

const deleteReason = (e: DeleteEntry): string =>
  e.reason === 'duplicate-key'
    ? 'duplicate of another synced item'
    : e.reason === 'missing-from-zotero'
    ? 'removed from Zotero'
    : `no Zotero key${e.twin ? ', and its paper has a page already' : ''}`;

/** What keeps a page that has something on it, or that something links to, beside leaving it unticked (R-074). */
const howToKeep = (e: DeleteEntry): string =>
  e.loose
    ? 'to keep it, move it out of Items'
    : e.reason === 'missing-from-zotero'
    ? "to keep it, take its paper out of Zotero's trash, or move the page out of Items"
    : e.reason === 'duplicate-key' || e.twin
    ? "to keep what is on it, and links to it, merge it into the paper's other page"
    : "to keep it, rename it to its paper's citation key, or move it out of Items";

const bullets = (n: number): string => `${n} bullet${n === 1 ? '' : 's'}`;
const lines = (n: number): string => `${n} line${n === 1 ? '' : 's'}`;

/** What of the user's a page to delete holds, in words (review S-06; mo, 2026-12-30; JX-02, JX-06). */
const whatIsOn = (e: DeleteEntry): string => {
  if (!holdsOwn(e)) return 'nothing on it';
  const on = [
    e.holds && `${bullets(e.holds)} on it`,
    e.back && 'a text on its back',
    e.lost && `${bullets(e.lost)} on it that RemNote names, but doesn't give just now`,
  ].filter(Boolean);
  const all = on.length > 2 ? `${on[0]}, ${on[1]} and ${on[2]}` : on.join(' and ');
  if (e.loose) return `starts unticked: it is ${e.loose}, not a page${all && `, with ${all}`}`;
  return `starts unticked: ${all}, which would go with it`;
};

/** The row that holds a lookup document's unused bullets. */
const unusedGroup = (docName: string): string => `grp:unused:${docName}`;

/** Copy text to the clipboard, falling back to a hidden textarea + execCommand. */
async function copyToClipboard(text: string): Promise<boolean> {
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // fall through to the legacy path (clipboard API can be blocked inside iframes)
  }
  try {
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.style.position = 'fixed';
    ta.style.opacity = '0';
    document.body.appendChild(ta);
    ta.focus();
    ta.select();
    const ok = document.execCommand('copy');
    document.body.removeChild(ta);
    return ok;
  } catch {
    return false;
  }
}

interface Row {
  id: string;
  name: string;
  detail?: string;
  /** Nested rows (field diffs for "Will update", grouped items for "Will create"). */
  children?: Row[];
  /** Shown on a group row, e.g. "12 items" or "3 fields". */
  childCountLabel?: string;
}

interface Category {
  key: string;
  label: string;
  rows: Row[];
  /** When false, the category is read-only: no select-all or per-row checkboxes. */
  selectable?: boolean;
  /** Item count shown in the header (defaults to rows.length; differs when rows are groups). */
  count?: number;
}

/** All selectable leaf ids under a row (recurses through nested group rows). */
const leafIdsOf = (row: Row): string[] =>
  row.children ? row.children.flatMap(leafIdsOf) : [row.id];

/** Total entries in a collection group and all its descendants. */
const countGroupItems = <T,>(g: EntryGroup<T>): number =>
  g.items.length + g.children.reduce((n, c) => n + countGroupItems(c), 0);

/**
 * Convert a collection-group tree to nested Rows (subcollections first, then items). `keyPrefix`
 * namespaces the group ids; `itemToRow` renders each entry (a create item, or an update item
 * that itself expands into field-diff rows).
 */
const groupTreeToRows = <T,>(
  groups: EntryGroup<T>[],
  keyPrefix: string,
  itemToRow: (e: T) => Row
): Row[] =>
  groups.map((g) => {
    const total = countGroupItems(g);
    return {
      id: `grp:${keyPrefix}:${g.key}`,
      name: g.name,
      childCountLabel: `${total} item${total === 1 ? '' : 's'}`,
      children: [...groupTreeToRows(g.children, keyPrefix, itemToRow), ...g.items.map(itemToRow)],
    };
  });

/** A checkbox that can show the indeterminate (partial) state. */
const TriCheckbox = (props: {
  checked: boolean;
  indeterminate?: boolean;
  disabled?: boolean;
  onChange: () => void;
}) => {
  const ref = useRef<HTMLInputElement>(null);
  useEffect(() => {
    if (ref.current) ref.current.indeterminate = !!props.indeterminate && !props.checked;
  }, [props.indeterminate, props.checked]);
  return (
    <input
      ref={ref}
      type="checkbox"
      className="cursor-pointer shrink-0"
      checked={props.checked}
      disabled={props.disabled}
      onChange={props.onChange}
    />
  );
};

export const ZoteroSync = () => {
  const plugin = usePlugin();

  const [status, setStatus] = useState('');
  const [plan, setPlan] = useState<SyncPlan | null>(null);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [done, setDone] = useState<Set<string>>(new Set());
  const [failed, setFailed] = useState<Set<string>>(new Set());
  const [progress, setProgress] = useState<{ completed: number; total: number } | null>(null);
  const [busy, setBusy] = useState(false);
  const [applied, setApplied] = useState(false);
  /** True only while applySyncPlan runs. Drives the compact panel + the disabled ✕ (item 4/5). */
  const [applying, setApplying] = useState(false);
  // Cancels an in-flight preview when the popup closes or a new preview starts: the paginated
  // Zotero fetch (+ a throttle wait of up to a minute) would otherwise keep running and set state on
  // an unmounted widget. Aborting rejects with an AbortError, which is treated as "cancelled".
  const abortRef = useRef<AbortController | null>(null);
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      abortRef.current?.abort();
    };
  }, []);
  // 'log' starts collapsed: the diagnostic box at the popup's end is folded until opened.
  const [collapsed, setCollapsed] = useState<Set<string>>(new Set(['log']));
  const [hasLog, setHasLog] = useState(false);
  const logRef = useRef<SyncLog | null>(null);
  const ctxRef = useRef<SyncContext | null>(null);

  // Both create and update items are grouped into a nested collection tree (mirrors Zotero).
  const createRows: Row[] = plan
    ? groupTreeToRows(plan.createGroups, 'create', (e) => ({
        id: e.id,
        name: e.name,
        detail:
          e.collections.length > 1
            ? `Also exists in ${e.collections.slice(1).join(', ')}`
            : undefined,
      }))
    : [];
  const updateRows: Row[] = plan
    ? groupTreeToRows(plan.updateGroups, 'update', (e) => ({
        id: e.id,
        name: e.name || '(untitled)',
        childCountLabel: `${e.changes.length} field${e.changes.length === 1 ? '' : 's'}`,
        children: e.changes.map((c) => ({
          id: `${e.id}:${c.field}`,
          name: fieldLabel(c.field),
          detail: `${c.fromDisplay} → ${c.toDisplay}`,
        })),
      }))
    : [];

  // Left-over authors, journals, dates …, by the document they are in (mo, 2026-12-29).
  const unusedDocs = plan ? [...new Set(plan.toDropUnused.map((u) => u.docName))] : [];
  const unusedRows: Row[] = unusedDocs.map((docName) => {
    const rows = plan!.toDropUnused
      .filter((u) => u.docName === docName)
      .map((u) => ({ id: u.id, name: u.name, detail: u.under ? `with the ${u.under} under it` : undefined }))
      .sort((a, b) => a.name.localeCompare(b.name));
    return { id: unusedGroup(docName), name: docName, childCountLabel: `${rows.length} unused`, children: rows };
  });

  const categories: Category[] = plan
    ? [
        {
          // Once per library: a document an earlier version named differently (R-071).
          key: 'rename',
          label: 'Will rename',
          rows: plan.toRenameDocs.map((r) => ({
            id: r.id,
            name: `${r.from}  →  ${r.to}`,
            detail: 'the document under Zotero; everything in it, and every link to it, stays',
          })),
        },
        {
          key: 'fold',
          label: 'Will fold duplicate lookup rems',
          count: plan.toFoldDuplicates.length,
          rows: plan.toFoldDuplicates.map((d) => ({
            id: d.id,
            name: `${d.name}  ·  in ${d.docName}`,
            detail:
              'a duplicate copy is merged into the oldest one' +
              (d.childCount ? `, moving ${d.childCount} child rem${d.childCount === 1 ? '' : 's'}` : '') +
              (d.referenceCount
                ? ` and re-pointing ${d.referenceCount} reference${d.referenceCount === 1 ? '' : 's'}`
                : '') +
              ', then the duplicate is deleted',
          })),
        },
        {
          key: 'create',
          label: 'Will create',
          count: plan.toCreate.length,
          rows: createRows,
        },
        {
          key: 'update',
          label: 'Will update',
          count: plan.toUpdate.length,
          rows: updateRows,
        },
        {
          key: 'match',
          label: 'Will match (adopt existing doc)',
          count: plan.toMatch.length,
          rows: plan.toMatch.map((e) => ({
            id: e.id,
            name: e.name || '(untitled)',
            detail: e.resume
              ? `an earlier sync stopped partway through this doc — finishes it (Zotero ${e.item.key}); its content is kept`
              : `adopts Zotero ${e.item.key} — doc and its content are kept`,
          })),
        },
        {
          key: 'push',
          label: 'Push to Zotero',
          count: plan.toPushTags.length,
          rows: plan.toPushTags.map((e) => ({
            id: e.id,
            name: e.name || '(untitled)',
            // What changes in Zotero: its tags become the paper's Status, Rating and Tags here (R-024).
            detail: [
              e.adds.length && `adds ${e.adds.join(', ')}`,
              e.removes.length && `removes ${e.removes.join(', ')}`,
              e.unread && `leaves out ${e.unread} tag${e.unread === 1 ? '' : 's'} RemNote can't read just now`,
              e.beside && `starts unticked: ${besideWhy(e)} — to keep ${e.beside.length === 1 ? 'it' : 'them'}, add ${e.beside.length === 1 ? 'it' : 'them'} to this page, too`,
            ]
              .filter(Boolean)
              .join(' · '),
          })),
        },
        {
          key: 'push-notes',
          label: 'Push notes to Zotero',
          count: plan.toPushNotes.length,
          rows: plan.toPushNotes.map((e) => ({
            id: e.id,
            name: e.name || '(untitled)',
            detail: `${
              e.formatOnly
                ? 'update Zotero note — format only, the text of the page is unchanged'
                : `${e.noteKey ? 'update' : 'create'} Zotero note`
            } — ${lines(e.lineCount)}${
              e.resaved ? '; opened or edited in Zotero since: what you wrote there would be replaced' : ''
            }${
              e.strayed !== undefined
                ? `; the note there was written from another page, which RemNote doesn't have: its ${lines(e.strayed)} would be replaced`
                : ''
            }`,
          })),
        },
        {
          // Never ticked by default: the user decides which notes go (R-031).
          key: 'trash-notes',
          label: 'Move notes to the Zotero trash',
          count: plan.toTrashNotes.length,
          rows: plan.toTrashNotes.map((e) => ({
            id: e.id,
            name: e.name || '(untitled)',
            // (The page may have lost what the note still has: review S-13.)
            detail: `${
              e.lines
                ? `the page has ${e.reason === 'empty' ? 'nothing on it' : 'only the abstract'}, but this note holds ${lines(e.lines)} more`
                : e.reason === 'empty'
                ? 'no notes of yours in RemNote'
                : 'only the abstract, which Zotero already has'
            }${e.resaved ? '; opened or edited in Zotero since' : ''} — the note reads: ${e.preview}`,
          })),
        },
        {
          key: 'delete',
          label: 'Will delete',
          count: plan.toDelete.length,
          rows: plan.toDelete.map((e) => ({
            id: e.id,
            name: e.name || '(untitled)',
            // Why it goes, and why it starts unticked, if it does: something is on it (review S-06; mo, 2026-12-30), or something
            // links to it (mo, 2026-12-29). Then also what to do.
            detail: [
              deleteReason(e),
              whatIsOn(e),
              e.linked && `${holdsOwn(e) ? '' : 'starts unticked: '}${e.linked}`,
              (e.linked || holdsOwn(e)) && howToKeep(e),
            ]
              .filter(Boolean)
              .join(' · '),
          })),
        },
        {
          key: 'unused',
          label: 'Delete unused authors, journals, dates…',
          count: plan.toDropUnused.length,
          rows: unusedRows,
        },
        {
          key: 'already',
          label: 'Already on Remnote',
          selectable: false,
          count: plan.alreadyPresent.length,
          rows: plan.alreadyPresent.map((e) => ({
            id: e.id,
            name: e.name || '(untitled)',
            detail: e.key,
          })),
        },
      ].filter((c) => c.rows.length > 0)
    : [];

  const toggleOne = (id: string) =>
    setSelected((prev) => {
      const next = new Set(prev);
      next.has(id) ? next.delete(id) : next.add(id);
      return next;
    });

  const setMany = (ids: string[], on: boolean) =>
    setSelected((prev) => {
      const next = new Set(prev);
      for (const id of ids) (on ? next.add(id) : next.delete(id));
      return next;
    });

  const toggleCollapsed = (key: string) =>
    setCollapsed((prev) => {
      const next = new Set(prev);
      next.has(key) ? next.delete(key) : next.add(key);
      return next;
    });

  const handlePreview = async () => {
    abortRef.current?.abort();
    const ac = new AbortController();
    abortRef.current = ac;
    setBusy(true);
    setStatus('Fetching items from Zotero…');
    setPlan(null);
    setSelected(new Set());
    setDone(new Set());
    setFailed(new Set());
    setProgress(null);
    setApplied(false);
    // "Already on Remnote" comes up collapsed by default (big, non-actionable list), and so do the lists of unused bullets.
    setCollapsed((prev) => new Set([...prev, 'already', ...Object.values(HIERARCHY).map(unusedGroup)]));

    const log = new SyncLog();
    logRef.current = log;
    setHasLog(true);
    log.log('run', 'Get from Zotero clicked — starting preview.');
    try {
      await registeredPowerup(plugin); // before the download, not after it
      let reportedTotal = 0;
      const items = await fetchTopItems(plugin, log, (fetched, total) => {
        // The count is shown next to the progress bar, so keep the status text plain.
        if (total > 0) reportedTotal = total; // the last one: how many papers Zotero has (not its Total-Results, which counts loose notes and files, too)
        setProgress(total > 0 ? { completed: fetched, total } : null);
        setStatus('Fetching items from Zotero…');
      }, ac.signal);
      setProgress(null);
      setStatus(`Fetched ${items.length} items. Loading collections & item types from Zotero…`);
      const ctx = await buildSyncContext(plugin, log, { withNotes: true, signal: ac.signal });
      ctxRef.current = ctx;
      setStatus(`Comparing ${items.length} item(s) against Remnote…`);
      const newPlan = await computeSyncPlan(plugin, items, ctx, log, { reportedTotal });

      const allIds = [
        ...newPlan.toRenameDocs.map((r) => r.id),
        ...newPlan.toFoldDuplicates.map((d) => d.id),
        // (A Status may only look empty when very many papers seem to have lost their tags.)
        ...newPlan.toUpdate.flatMap((e) =>
          e.changes.filter((c) => c.field !== 'status' || !newPlan.tagLossSuspect).map((c) => `${e.id}:${c.field}`)
        ),
        // Unticked when they may follow from the wrong library, or from pages RemNote didn't give (review F3, F6; JX-03).
        ...(newPlan.suspect || newPlan.pagesUntold ? [] : newPlan.toCreate).map((e) => e.id),
        ...(newPlan.suspect ? [] : newPlan.toMatch.filter((e) => e.resume || !newPlan.pagesUntold)).map((e) => e.id),
        // Nor is a page ticked that something links to (R-074), or that has something on it (mo, 2026-12-30).
        ...newPlan.toDelete.filter((e) => (!newPlan.suspect || e.reason === 'duplicate-key') && !e.linked && !holdsOwn(e)).map((e) => e.id),
        // So are a suspicious run's tag pushes: many papers' properties didn't come back (R-064 review), or very many
        // would lose tags and get none, and then each that takes a tag away. So does each of these when RemNote didn't give all
        // pages: another one may have it. And one that takes away what a second page has (JX-14).
        ...(newPlan.tagPushesSuspect ? [] : newPlan.toPushTags.filter((e) => !((newPlan.tagLossSuspect || newPlan.pagesUntold) && e.removes.length) && !e.beside)).map((e) => e.id),
        // A suspicious run's note pushes start unticked (R-034): applying them could overwrite
        // hundreds of Zotero notes with versions missing lines. New ones also do while Zotero keeps back a note that
        // may be one of them (FX-07), or may keep back all of them (JX-10), and so does each that would replace a note the
        // user may have edited in Zotero (R-083), or one that was written from a page RemNote doesn't have any more (review S-02).
        ...(newPlan.notesSuspect
          ? []
          : newPlan.toPushNotes.filter((e) => (e.noteKey || !(newPlan.notesMissing || newPlan.notesUnsure)) && !e.resaved && e.strayed === undefined)
        ).map((e) => e.id),
      ];
      setSelected(new Set(allIds));
      setPlan(newPlan);

      // Papers have their pages here, so this library was synced before, also if nothing was ever applied. Later runs go
      // by that when RemNote doesn't give Items (review F6).
      if (!ctx.lastSyncAt && ctx.keptPages) await plugin.storage.setSynced(STORAGE.lastSync, Date.now()).catch(() => undefined);

      const parts = [
        `Found ${items.length} items in Zotero — ${newPlan.alreadyPresent.length} already on Remnote, ${newPlan.toCreate.length} to create, ${newPlan.toUpdate.length} to update, ${newPlan.toMatch.length} to match, ${newPlan.toPushTags.length} to push to Zotero, ${newPlan.toPushNotes.length} note(s) to push, ${newPlan.toTrashNotes.length} note(s) to trash, ${newPlan.toFoldDuplicates.length} duplicate lookup rem(s) to fold, ${newPlan.toDelete.length} to delete.`,
      ];
      if (newPlan.suspect) {
        parts.push(
          `${newPlan.suspect}. So what would be created, matched or deleted is left unticked: tick it only if you expected this. If not, check the settings, or wait a minute and click Get from Zotero again.`
        );
      }
      if (newPlan.pagesUntold) {
        parts.push(
          `${newPlan.pagesUntold}. So a paper may have a page that wasn't seen. What would be created or matched is left unticked, and so is each tag push that takes a tag away. Wait a minute and click Get from Zotero again; if it stays so, restart RemNote and try once more, or tick what you know to be right.`
        );
      }
      const linked = newPlan.toDelete.filter((e) => e.linked).length;
      if (linked) {
        parts.push(`${linked} page(s) under Will delete start unticked, since something elsewhere links to them or shows them: each row says where.`);
      }
      const holding = newPlan.toDelete.filter(holdsOwn).length;
      if (holding) {
        parts.push(`${holding} row(s) under Will delete start unticked, since something of yours would go with them, such as bullets on a page: each row says what, and how to keep it.`);
      }
      if (newPlan.pagesInside) {
        parts.push(
          `${newPlan.pagesInside} page(s) of papers stand inside another page under Zotero › Items, such as a folder: they were left as they are, and not synced. The Log names them; move them directly under Items to have them synced.`
        );
      }
      for (const r of newPlan.toRenameDocs) parts.push(`The document "${r.from}" will be renamed "${r.to}".`);
      const dateAddedOnly = newPlan.toUpdate.filter((e) =>
        e.changes.every((c) => c.field === 'dateAdded' && c.fromDisplay === '(empty)')
      ).length;
      if (dateAddedOnly) {
        parts.push(
          `${dateAddedOnly} of the updates only fill the Date Added property, with the day each paper was added to Zotero. A one-time update.`
        );
      }
      const formatOnly = newPlan.toPushNotes.filter((e) => e.formatOnly).length;
      if (formatOnly) {
        parts.push(
          `Only the look changes in ${formatOnly} of the note pushes, so that the note looks like its page in RemNote — the text of the page is unchanged.`
        );
      }
      const resaved = newPlan.toPushNotes.filter((e) => e.resaved).length;
      if (resaved) {
        parts.push(
          `Left unticked: ${resaved} note push(es) that would replace a note opened or edited in Zotero since Remzot wrote it. Tick those in which you wrote nothing of your own.`
        );
      }
      const strayed = newPlan.toPushNotes.filter((e) => e.strayed !== undefined).length;
      if (strayed) {
        parts.push(
          `Left unticked: ${strayed} note push(es) that would replace a note written from another page, which RemNote doesn't have any more. Such a note may be the last copy of what was on that page: look at it in Zotero before you tick it.`
        );
      }
      if (newPlan.toTrashNotes.length) {
        const more = newPlan.toTrashNotes.filter((e) => e.lines).length;
        parts.push(
          `${newPlan.toTrashNotes.length} Zotero note(s) Remzot wrote have nothing of yours left in RemNote — offered for the Zotero trash, unticked; tick the ones to remove.${
            more ? ` But ${more} of them hold(s) lines that are on no page any more: each row says how many.` : ''
          }`
        );
      }
      if (newPlan.emptyLibrarySkippedDeletes) {
        parts.push(
          'Zotero returned 0 items — deletions were suppressed as a safety check; verify your credentials.'
        );
      }
      if (newPlan.partialFetchSkippedDeletes) {
        parts.push(
          `Fetched ${items.length} item(s) but Zotero reports ${reportedTotal || 'more'} — the fetch looks incomplete, so deletions were suppressed, of papers that seem gone and of pages without a Zotero key. Wait a minute and click Get from Zotero again; if it stays so, the Log names the papers Zotero doesn't give.`
        );
      }
      if (newPlan.leftAlone) {
        parts.push(
          `${newPlan.leftAlone} page(s) or paper(s) left alone — it can't be told which belongs to which, or RemNote didn't give all of them; the Log names them and says what settles it.`
        );
      }
      if (newPlan.duplicatesLeft) {
        parts.push(
          `${newPlan.duplicatesLeft} duplicate lookup rem(s) not offered for folding, since the second one has a back or tags of its own, or is used as a tag or in a portal; the Log names them.`
        );
      }
      if (newPlan.collectionsUnknown) {
        parts.push(
          `${newPlan.collectionsUnknown} paper(s) are in a collection that Zotero's list of collections doesn't name, so their Collections were left as they are; the Log names them.`
        );
      }
      if (newPlan.notesSuspect) {
        parts.push(
          `Note pushes look unreliable this run: ${newPlan.notesSuspect}. So the ${newPlan.toPushNotes.length} note push(es) are left unticked. Wait a minute and click Get from Zotero again; tick them only if you expected this many.${
            newPlan.notesHeldBack ? ' If notes stay held back, the Log lists them, and says what helps.' : ''
          }`
        );
      } else if (newPlan.notesHeldBack) {
        parts.push(
          `${newPlan.notesHeldBack} note(s) held back — part of their doc couldn't be read (RemNote still loading, or a link to a missing rem); the Log lists them, and says what helps if it stays so.`
        );
      }
      if (newPlan.looksUntold) {
        parts.push(
          `${newPlan.looksUntold} note(s) left as they are, since RemNote didn't tell how their page looks; the Log names them, and the next sync compares them again. If it stays so, press Sync on the paper's page: that sends its note as it reads.`
        );
      }
      if (newPlan.notesMissing) {
        parts.push(
          `Zotero names ${newPlan.notesMissing} note(s) that it didn't hand over; the Log has their keys. One of them may be the note of a page here, so new notes are left unticked: tick them if you know that it isn't.`
        );
      }
      if (newPlan.notesBarred) parts.push(`Your notes were neither compared nor sent: ${newPlan.notesBarred}, then click Get from Zotero again.`);
      if (newPlan.notesUnsure && newPlan.toPushNotes.length) {
        parts.push(
          `${newPlan.notesUnsure}. So new notes are left unticked, since each may be a second copy. Click Get from Zotero again in a minute; tick them if Remzot has sent no notes to this library yet.`
        );
      }
      if (newPlan.notesTooLong) {
        parts.push(
          `${newPlan.notesTooLong} note(s) are longer than the 500,000 characters Zotero takes, so they can't be pushed; the Log lists them.`
        );
      }
      if (newPlan.tagPushesSuspect) {
        parts.push(
          `Tag pushes look unreliable this run: the Status, Rating and Tags of many papers didn't come back from RemNote, so the ${newPlan.toPushTags.length} tag push(es) are left unticked. Wait a minute and click Get from Zotero again.`
        );
      }
      if (newPlan.tagLossSuspect) {
        parts.push(
          `${newPlan.tagLossSuspect} papers would lose tags in Zotero and get none from RemNote, which may not have loaded them yet. So the ${newPlan.tagPushesRemoving} tag push(es) that take a tag away are left unticked, and so is each empty Status that would be filled. Wait a minute and click Get from Zotero again; tick them if you expected this many.`
        );
      } else if (newPlan.tagPushesRemoving) {
        parts.push(
          `${newPlan.tagPushesRemoving} of the tag push(es) take tags out of Zotero that the paper doesn't have in RemNote; each row names them. To keep such a tag, add it to the paper in RemNote: a row you only untick comes back at the next sync.`
        );
      }
      if (newPlan.tagPushesHeldBack) {
        parts.push(
          `The tags of ${newPlan.tagPushesHeldBack} paper(s) weren't compared — their Status, Rating or Tags couldn't be read (RemNote still loading, a property with two rows, or a link to a missing rem); the Log lists them.`
        );
      }
      // ALL NINE categories, or the line contradicts itself: gated on only five of them, a preview
      // whose sole staged work was note pushes or duplicate folds still claimed everything was in sync.
      if (
        newPlan.toRenameDocs.length === 0 &&
        newPlan.toFoldDuplicates.length === 0 &&
        newPlan.toCreate.length === 0 &&
        newPlan.toUpdate.length === 0 &&
        newPlan.toMatch.length === 0 &&
        newPlan.toPushTags.length === 0 &&
        newPlan.toPushNotes.length === 0 &&
        newPlan.toTrashNotes.length === 0 &&
        newPlan.toDelete.length === 0 &&
        // …and nothing held back, left alone or suppressed: that wasn't compared (review of v0.6.4; F36).
        !newPlan.tagPushesHeldBack &&
        !newPlan.notesHeldBack &&
        !newPlan.looksUntold &&
        !newPlan.notesTooLong &&
        !newPlan.notesMissing &&
        !newPlan.notesBarred &&
        !newPlan.collectionsUnknown &&
        !newPlan.leftAlone &&
        !newPlan.pagesInside &&
        !newPlan.pagesUntold &&
        !newPlan.suspect &&
        !newPlan.emptyLibrarySkippedDeletes &&
        !newPlan.partialFetchSkippedDeletes
      ) {
        // (A tag whose bullet is gone reads as nothing at every sync, so it is only spoken of here.)
        parts.push(
          newPlan.tagsUnread
            ? `Everything is already in sync, but for a tag that RemNote can't read on ${newPlan.tagsUnread} paper(s); the Log names them.`
            : 'Everything is already in sync.'
        );
      }
      // (They stand in no sync's way, so a list left as it is doesn't keep it from being "in sync".)
      if (newPlan.toDropUnused.length) {
        parts.push(
          `${newPlan.toDropUnused.length} bullet(s) in ${[...new Set(newPlan.toDropUnused.map((u) => u.docName))].join(', ')} are left over: no paper has them, and nothing links to them. They are offered for deletion, unticked.`
        );
      }
      setStatus(parts.join(' '));
    } catch (err) {
      if (isAbortError(err)) {
        // The popup closed (or a new preview started) mid-fetch: not an error, and nothing to show.
        log.log('run', 'Preview cancelled.');
        return;
      }
      const message = err instanceof Error ? err.message : String(err);
      log.log('run', `ERROR during preview: ${message}`);
      if (mountedRef.current) setStatus(`Error: ${message}`);
    } finally {
      if (mountedRef.current && abortRef.current === ac) setBusy(false);
    }
  };

  const handleApply = async () => {
    if (!plan) return;
    const ctx = ctxRef.current;
    if (!ctx) return;
    const toCreate = plan.toCreate.filter((e) => selected.has(e.id));
    const toDelete = plan.toDelete.filter((e) => selected.has(e.id));
    const toUpdate = plan.toUpdate
      .map((e) => ({
        entry: e,
        fields: new Set(e.changes.map((c) => c.field).filter((f) => selected.has(`${e.id}:${f}`))),
      }))
      .filter((u) => u.fields.size > 0);
    const toMatch = plan.toMatch.filter((e) => selected.has(e.id));
    const toPushTags = plan.toPushTags.filter((e) => selected.has(e.id));
    const toPushNotes = plan.toPushNotes.filter((e) => selected.has(e.id));
    const toTrashNotes = plan.toTrashNotes.filter((e) => selected.has(e.id));
    const toFoldDuplicates = plan.toFoldDuplicates.filter((d) => selected.has(d.id));
    const toRenameDocs = plan.toRenameDocs.filter((r) => selected.has(r.id));
    const toDropUnused = plan.toDropUnused.filter((u) => selected.has(u.id));
    const total =
      toRenameDocs.length +
      toFoldDuplicates.length +
      toCreate.length +
      toUpdate.length +
      toMatch.length +
      toPushTags.length +
      toPushNotes.length +
      toTrashNotes.length +
      toDelete.length +
      toDropUnused.length;
    if (total === 0) return;

    setBusy(true);
    setApplying(true);
    setDone(new Set());
    setFailed(new Set());
    setProgress({ completed: 0, total });

    const log = logRef.current ?? new SyncLog();
    logRef.current = log;
    setHasLog(true);
    let settled = 0;
    log.log(
      'run',
      `Apply changes clicked — ${toCreate.length} create(s), ${toUpdate.length} update(s), ${toMatch.length} adoption(s), ${toRenameDocs.length} rename(s), ${toFoldDuplicates.length} fold(s), ${toPushTags.length} push(es), ${toPushNotes.length} note push(es), ${toTrashNotes.length} note(s) to trash, ${toDelete.length} delete(s), ${toDropUnused.length} unused lookup bullet(s) to delete.`
    );
    try {
      const { renamed, folded, created, updated, matched, pushed, notesPushed, notesTrashed, deleted, dropped } = await applySyncPlan(
        plugin,
        { toRenameDocs, toFoldDuplicates, toCreate, toUpdate, toMatch, toPushTags, toPushNotes, toTrashNotes, toDelete, toDropUnused },
        ctx,
        {
          onItemDone: (id, ok) => {
            settled += 1;
            if (ok) setDone((prev) => new Set(prev).add(id));
            else setFailed((prev) => new Set(prev).add(id));
            setProgress((prev) => (prev ? { ...prev, completed: prev.completed + 1 } : prev));
          },
        },
        log
      );
      const okCount = renamed + folded + created + updated + matched + pushed + notesPushed + notesTrashed + deleted + dropped;
      const failCount = total - okCount;
      setStatus(
        `Done. ${renamed ? `Renamed ${renamed}, folded` : 'Folded'} ${folded}, created ${created}, updated ${updated}, matched ${matched}, pushed ${pushed}, ` +
          `${notesPushed} note(s) pushed, ${notesTrashed} note(s) trashed, deleted ${deleted}${dropped ? ` page(s) and ${dropped} unused bullet(s)` : ''}.`
      );
      await plugin.app.toast(
        `Zotero sync applied — ${created} created, ${updated} updated, ${matched} matched, ` +
          `${pushed} pushed, ${notesPushed} notes, ${notesTrashed} trashed, ${folded} folded, ${renamed ? `${renamed} renamed, ` : ''}${deleted + dropped} deleted${failCount > 0 ? `, ${failCount} failed` : ''}.`
      );
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      log.log('run', `ERROR during apply: ${message}`);
      setStatus(
        `Error: ${message.replace(/[.\s]*$/, '.')}${settled ? ' What was done until then stays done; click Get from Zotero to see what is left.' : ''}`
      );
      if (!(err as { toasted?: boolean }).toasted) await plugin.app.toast(`Zotero sync failed: ${message}`);
    } finally {
      // Also after an error: a second Apply of the same plan would repeat what the first had done (review F14).
      setApplied(true);
      setBusy(false);
      setApplying(false);
    }
  };

  const handleCopyLog = async () => {
    const text = logRef.current?.toText() ?? '(No log yet — click “Get from Zotero” first.)';
    const ok = await copyToClipboard(text);
    await plugin.app.toast(
      ok
        ? 'Sync log copied to clipboard.'
        : 'Could not copy automatically — the log was printed to the console instead.'
    );
    if (!ok) console.log(text);
  };

  // Count at item granularity: an update item counts once if any of its fields is ticked.
  const selectedCount = plan
    ? plan.toCreate.filter((e) => selected.has(e.id)).length +
      plan.toDelete.filter((e) => selected.has(e.id)).length +
      plan.toMatch.filter((e) => selected.has(e.id)).length +
      plan.toPushTags.filter((e) => selected.has(e.id)).length +
      plan.toPushNotes.filter((e) => selected.has(e.id)).length +
      plan.toTrashNotes.filter((e) => selected.has(e.id)).length +
      plan.toFoldDuplicates.filter((d) => selected.has(d.id)).length +
      plan.toRenameDocs.filter((r) => selected.has(r.id)).length +
      plan.toDropUnused.filter((u) => selected.has(u.id)).length +
      plan.toUpdate.filter((e) => e.changes.some((c) => selected.has(`${e.id}:${c.field}`))).length
    : 0;
  const canApply = !busy && !applied && selectedCount > 0;
  const progressPct = progress && progress.total > 0
    ? Math.round((progress.completed / progress.total) * 100)
    : 0;

  return (
    <div className="fixed inset-0 flex flex-col gap-3 p-5 overflow-hidden rn-clr-background-primary rn-clr-content-primary">
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0">
          <h1 className="text-2xl font-semibold">Zotero Sync</h1>
          <p className="text-sm rn-clr-content-secondary">
            Mirrors your Zotero library into Zotero/Items, matched by Zotero key. Metadata comes
            in as properties; Status, Rating and Tags push back as Zotero tags, and your notes as a
            Zotero note. Pages in Items whose paper is gone from Zotero, or that have no Zotero key,
            are offered for deletion, with what is on them; one named by the citation key of a paper
            without a page is adopted instead. Tick what you want; nothing changes until you Apply.
          </p>
        </div>
        <button
          type="button"
          onClick={() => plugin.widget.closePopup()}
          disabled={applying}
          title={applying ? 'Wait — closing now would leave the knowledge base half-written' : 'Close'}
          aria-label="Close"
          className="shrink-0 p-2 rounded-md rn-clr-content-secondary cursor-pointer disabled:opacity-50 disabled:cursor-default"
        >
          <svg
            width="20"
            height="20"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="2"
            strokeLinecap="round"
            strokeLinejoin="round"
            aria-hidden="true"
          >
            <line x1="18" y1="6" x2="6" y2="18" />
            <line x1="6" y1="6" x2="18" y2="18" />
          </svg>
        </button>
      </div>

      <div className="flex items-center gap-3">
        <button
          onClick={handlePreview}
          disabled={busy}
          className="px-4 py-2 rounded-md rn-clr-background-light-accent rn-clr-content-accent disabled:opacity-50"
        >
          {busy && !progress ? 'Working…' : 'Get from Zotero'}
        </button>
        <button
          onClick={handleApply}
          disabled={!canApply}
          className="px-4 py-2 rounded-md rn-clr-background-light-positive rn-clr-content-positive disabled:opacity-50"
        >
          Apply changes{selectedCount > 0 ? ` (${selectedCount})` : ''}
        </button>

        {progress && (
          <div className="flex items-center gap-2 flex-1 min-w-0">
            <div className="flex-1 h-2 rounded-full overflow-hidden rn-clr-background-secondary">
              <div
                className="h-full rn-clr-background-accent transition-all"
                style={{ width: `${progressPct}%`, backgroundColor: 'var(--rn-clr-content-accent)' }}
              />
            </div>
            <span className="text-xs rn-clr-content-secondary whitespace-nowrap">
              {progress.completed}/{progress.total}
            </span>
          </div>
        )}
      </div>

      {status && <div className="text-sm rn-clr-content-secondary">{status}</div>}

      <div className="flex-1 min-h-0 overflow-auto rounded-md rn-clr-background-secondary p-3">
        {applying ? (
          // A big apply re-rendering the FULL row list on every onItemDone is one of the two sinks
          // that can exhaust the popup iframe's memory (the other is the apply loop never yielding —
          // see yieldToHost). Show a light counter instead; the list, with ✅/❌, returns when done.
          <div className="flex flex-col gap-1 py-2">
            <span className="text-sm font-semibold">Applying changes…</span>
            <span className="text-sm rn-clr-content-secondary">
              {done.size} done{failed.size ? ` · ${failed.size} failed` : ''}. The detailed list is hidden
              while applying to keep the popup light; it reappears with per-row ✅/❌ when finished.
            </span>
          </div>
        ) : categories.length === 0 ? (
          <span className="text-sm rn-clr-content-tertiary">
            Click “Get from Zotero” to preview the changes.
          </span>
        ) : (
          <div className="flex flex-col gap-4">
            {categories.map((cat) => {
              const selectable = cat.selectable !== false;
              const isUpdateCat = cat.key === 'update';
              const leafIds = cat.rows.flatMap(leafIdsOf);
              const selectedInCat = leafIds.filter((id) => selected.has(id)).length;
              const allSelected = leafIds.length > 0 && selectedInCat === leafIds.length;
              const someSelected = selectedInCat > 0;
              const isCollapsed = collapsed.has(cat.key);

              // Recursive row renderer — group rows (with children) nest to any depth.
              const renderRow = (row: Row, depth: number): JSX.Element => {
                const padLeft = `${1.5 + depth * 1.25}rem`;
                if (row.children) {
                  const leaves = leafIdsOf(row);
                  const selN = leaves.filter((id) => selected.has(id)).length;
                  const groupAll = leaves.length > 0 && selN === leaves.length;
                  const groupSome = selN > 0;
                  const groupCollapsed = collapsed.has(row.id);
                  return (
                    <div key={row.id}>
                      <div
                        style={{ paddingLeft: padLeft }}
                        className="flex items-center gap-2 py-1 pr-2 rounded min-w-0"
                      >
                        {selectable && (
                          <TriCheckbox
                            checked={groupAll}
                            indeterminate={groupSome}
                            disabled={busy}
                            onChange={() => setMany(leaves, !groupAll)}
                          />
                        )}
                        <button
                          type="button"
                          onClick={() => toggleCollapsed(row.id)}
                          aria-expanded={!groupCollapsed}
                          className="flex items-center gap-1.5 flex-1 min-w-0 text-left cursor-pointer hover:underline"
                        >
                          <span className="shrink-0 inline-block w-3 text-xs rn-clr-content-secondary">
                            {groupCollapsed ? '▸' : '▾'}
                          </span>
                          <span
                            className="flex-1 min-w-0 font-mono text-sm"
                            style={{ overflowWrap: 'anywhere' }}
                          >
                            {row.name}
                          </span>
                        </button>
                        {row.childCountLabel && (
                          <span className="shrink-0 text-xs rn-clr-content-tertiary whitespace-nowrap">
                            {row.childCountLabel}
                          </span>
                        )}
                        <span className="shrink-0 w-5 text-right text-sm">
                          {done.has(row.id) ? '✅' : failed.has(row.id) ? '❌' : ''}
                        </span>
                      </div>
                      {!groupCollapsed && row.children.map((c) => renderRow(c, depth + 1))}
                    </div>
                  );
                }
                if (isUpdateCat) {
                  // Field-diff leaf: "field: old → new".
                  return (
                    <label
                      key={row.id}
                      style={{ paddingLeft: padLeft }}
                      className="flex items-center gap-2 py-1 pr-2 rounded min-w-0"
                    >
                      <TriCheckbox
                        checked={selected.has(row.id)}
                        disabled={busy}
                        onChange={() => toggleOne(row.id)}
                      />
                      <span className="shrink-0 font-mono text-sm rn-clr-content-secondary">
                        {row.name}:
                      </span>
                      {row.detail && (
                        <span className="flex-1 min-w-0 text-xs rn-clr-content-tertiary truncate">
                          {row.detail}
                        </span>
                      )}
                    </label>
                  );
                }
                if (selectable) {
                  // Selectable item leaf (create / delete / match / push).
                  // Name and detail are STACKED — the detail sits on its own line BENEATH the
                  // citekey — so a long detail (e.g. a push row's full tag list) can never starve
                  // the citekey into an ellipsis. Neither line truncates; both wrap instead.
                  return (
                    <label
                      key={row.id}
                      style={{ paddingLeft: padLeft, alignItems: 'flex-start' }}
                      className="flex gap-2 py-1 pr-2 rounded min-w-0"
                    >
                      <span className="shrink-0" style={{ marginTop: '0.15rem' }}>
                        <TriCheckbox
                          checked={selected.has(row.id)}
                          disabled={busy}
                          onChange={() => toggleOne(row.id)}
                        />
                      </span>
                      <span className="flex-1 min-w-0">
                        <span
                          className="font-mono text-sm"
                          style={{ display: 'block', overflowWrap: 'anywhere' }}
                        >
                          {row.name}
                        </span>
                        {row.detail && (
                          <span
                            className="text-xs rn-clr-content-tertiary"
                            style={{ display: 'block', overflowWrap: 'anywhere' }}
                          >
                            ({row.detail})
                          </span>
                        )}
                      </span>
                      <span className="shrink-0 w-5 text-right text-sm">
                        {done.has(row.id) ? '✅' : failed.has(row.id) ? '❌' : ''}
                      </span>
                    </label>
                  );
                }
                // Read-only leaf (Already on Remnote) — same stacked layout, no checkbox.
                return (
                  <div
                    key={row.id}
                    style={{ paddingLeft: padLeft }}
                    className="py-1 pr-2 rounded min-w-0"
                  >
                    <span
                      className="font-mono text-sm rn-clr-content-secondary"
                      style={{ display: 'block', overflowWrap: 'anywhere' }}
                    >
                      {row.name}
                    </span>
                    {row.detail && (
                      <span
                        className="text-xs rn-clr-content-tertiary"
                        style={{ display: 'block', overflowWrap: 'anywhere' }}
                      >
                        ({row.detail})
                      </span>
                    )}
                  </div>
                );
              };

              return (
                <div key={cat.key}>
                  <div className="flex items-center gap-2 font-semibold sticky top-0 z-10 py-1 rn-clr-background-secondary">
                    {selectable && (
                      <TriCheckbox
                        checked={allSelected}
                        indeterminate={someSelected}
                        disabled={busy}
                        onChange={() => setMany(leafIds, !allSelected)}
                      />
                    )}
                    <button
                      type="button"
                      onClick={() => toggleCollapsed(cat.key)}
                      aria-expanded={!isCollapsed}
                      className="flex items-center gap-1.5 flex-1 min-w-0 text-left cursor-pointer hover:underline"
                    >
                      <span className="shrink-0 inline-block w-3 text-xs rn-clr-content-secondary">
                        {isCollapsed ? '▸' : '▾'}
                      </span>
                      <span className="truncate">
                        {cat.label} ({cat.count ?? cat.rows.length})
                      </span>
                    </button>
                  </div>
                  {!isCollapsed && (
                    <div className="flex flex-col mt-1">
                      {cat.rows.map((row) => renderRow(row, 0))}
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        )}

        {hasLog && !applying && (
          <div className="mt-4 pt-2 border-t border-gray-300">
            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={() => toggleCollapsed('log')}
                aria-expanded={!collapsed.has('log')}
                className="flex items-center gap-1.5 flex-1 min-w-0 text-left font-semibold cursor-pointer hover:underline"
              >
                <span className="shrink-0 inline-block w-3 text-xs rn-clr-content-secondary">
                  {collapsed.has('log') ? '▸' : '▾'}
                </span>
                <span>Log</span>
              </button>
              <button
                type="button"
                onClick={handleCopyLog}
                title="Copy a verbose diagnostic log of this sync run to the clipboard. It holds names of papers and pages, tags, and pieces of your notes: look through it before you share it."
                aria-label="Copy sync log to clipboard"
                className="shrink-0 p-1.5 rounded-md rn-clr-background-light-accent rn-clr-content-accent cursor-pointer"
              >
                <svg
                  width="18"
                  height="18"
                  viewBox="0 0 24 24"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="2"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                  aria-hidden="true"
                >
                  <path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z" />
                  <path d="M14 2v6h6" />
                  <line x1="8" y1="9" x2="10" y2="9" />
                  <line x1="8" y1="13" x2="16" y2="13" />
                  <line x1="8" y1="17" x2="16" y2="17" />
                </svg>
              </button>
            </div>
            {!collapsed.has('log') && (
              <pre
                className="mt-1 text-xs rn-clr-content-secondary overflow-auto whitespace-pre-wrap break-words"
                style={{ maxHeight: '16rem' }}
              >
                {logRef.current?.toText() ?? ''}
              </pre>
            )}
          </div>
        )}
      </div>
    </div>
  );
};

renderWidget(ZoteroSync);
