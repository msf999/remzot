<div align="center">

<img src="assets/png/icon/remzot-icon-256.png" alt="Remzot" width="120" height="120" />

# Remzot

**Sync your Zotero library into Remnote — and keep them in step.**

</div>

Remzot is a [Remnote](https://www.remnote.com) plugin that mirrors your **Zotero** library
into Remnote. Every top-level Zotero item becomes a Remnote **document** under a
`Zotero / Items` hierarchy, carrying its metadata as properties — and an on-page menu turns
each item into a hub for its references, citations, and related papers.

> [!WARNING]
> **Vibe-coded — use at your own risk.** Remzot was built almost entirely by prompting an AI
> assistant ("vibe coding"), with light human review. Treat it as experimental: **back up your
> Zotero library and your Remnote knowledge base** before relying on it, and expect rough edges.
>
> It's heavily inspired by — and borrows ideas from — the
> [Zotero RemNote Connector](https://github.com/coldenate/zotero-remnote-connector) (Zotero Web API
> approach) and [zoteroRoam](https://github.com/alixlahuec/zotero-roam) (the on-page item menu).

---

## What it does

### Library sync (Zotero → Remnote)
- **Each item → a document** under `Zotero / Items`, named by its citation key (Better-BibTeX
  style, falling back to the title), tagged with the **`Zotero Item`** powerup.
- **Rich metadata properties:** Title, Type, Authors, Publication, Link(s), **DOI** (a clickable
  `doi.org` link), Date, Date Added, Tags, Collection(s), Status, Rating. Type / Authors / Publication /
  Date / Date Added / Collection(s) / Status are **references** into deduped lookup docs
  (`Zotero/Types`, `/Authors`, `/Publications`, …) so you can click through and see everything
  filed under each.
- **Collections mirrored** as Remnote's own nested tree, with each item filed under its full
  collection path. (Those in Zotero's trash are left out.)
- **The abstract** is written into the document body on creation.
- **Per-field update detection:** a preview shows exactly which fields changed (`old → new`),
  so you sync only what you choose.
- **Adopt existing docs:** a document in `Zotero / Items` without a Zotero key, named by the citation key of an
  item that has no document yet (e.g. one made by Supercharged citation picker), is *adopted* in place — its
  references and children are kept.
- **One place for them:** keep an item's document directly in `Zotero / Items`. One that you put into a folder
  there is left as it is, and isn't synced; one that you move elsewhere isn't found, and its item gets a new one.

### Write-back (Remnote → Zotero)
**Tags.** At every sync, Remzot compares the **Status**, **Rating** and **Tags** of every item with the item's tags
in Zotero. Each item that differs gets a row under *Push to Zotero* that says which tags it adds and removes; applying it
makes Zotero's tags the same as Remnote's. The page's own *Sync* does that at once, for its item, and says which tags it
took away. An **empty** Status is
filled with *In Progress*, and that tag is added to the item's tags in Zotero: at once for a document it creates or
adopts, else through a row in the preview.

> [!WARNING]
> **For tags, Remnote is the source of truth.** A tag that only Zotero has is offered for removal, ticked, even one
> that came with the item. To keep it, add it to the item in Remnote: a row you only untick comes back at the next sync.
> When very many items (50, or most of a small library) would lose tags and get none from Remnote, every row that removes
> a tag or fills an empty Status starts unticked, in case Remnote hasn't loaded them yet.

> [!TIP]
> Zotero gives the items you save the publisher's keywords as tags, so each new item would get such a row. To stop that,
> untick *Automatically tag items with keywords and subject headings* in Zotero (Settings → General). The items that
> Remzot itself adds come without them.

If you use Remnote on several computers, let it finish syncing before you run Remzot: one that doesn't have your latest
edits yet would offer the older tags. The next sync from a computer that has them puts that right. Sync a Zotero library with
one knowledge base only: two would write their own links into the same notes, each after the other, for good.

**Notes.** What you write in an item's document is copied to Zotero as **one child note** of that item, as close to 1:1
as a Zotero note can be: the whole outline with its headings, numbers, to-dos, quotes, code, dividers and gaps,
formulas (`\ce{…}` included), pictures in their size, links, tags and colours, flashcards with their arrows and hints,
what a portal shows, and the pages inside the document. At its end, under *Referenced by*, stands the text of every bullet
elsewhere in Remnote that links to the item. The document's properties stay out, since Zotero has them itself, and so do
the rows that Incremental Everything puts under a bullet (*Next Rep Date*, *Priority* and the like): a review changes no
note. A bullet that you marked private in Remnote reads *🔒 Private*, as do the bullets under it, and every link or tag that is one of
them, also in the middle of another bullet's text. (A note you opened or edited in Zotero shows what it did until it is replaced.)
What can't be the same: Zotero folds nothing and numbers every level 1, 2, 3, and Remnote doesn't tell plugins which
choice of a multiple-choice card is the right one, nor what a theme or custom CSS changes.

Remzot marks the note as its own, replaces it whenever the document changes, be it the text or only the look (a ticked
box, a new heading), and never touches a note you wrote in Zotero. Edit it in Remnote. If you edit it in Zotero,
Remzot replaces it only when you say so: once your text in Remnote changes, its row in the preview starts unticked,
and *Sync* on the item's page replaces it when you press it twice, the second time with nothing else left to sync. The
same goes for a note with a picture that you only opened in Zotero, since Zotero saves it then (and drops the links of
its pictures). For such notes a change of the look alone is no longer offered. To keep a note as your own, delete its
last line, `remzot:…`; the document then gets a new one. When nothing of yours is left in a document, the sync offers
to move its note to Zotero's trash (unticked). And when an item's note was written from a document that is gone, because
you deleted it or merged two items in Zotero, that note may be the last copy of what was in it: its row starts unticked
and says how many lines it holds, and *Sync* asks first. A note whose document links to a bullet Remnote can't find is held back,
and the Log says where that link is: mend it or take it out, or press *Sync* twice on the item's page to send the rest of
the note as it reads.

**Papers.** *Add* in the on-page menu and *Convert Inline Citations* create items in Zotero, and *Add* files one
Zotero has already in the collection you pick (both below).

The other properties are **pull-only**: **Title, Date, Authors, Publication, DOI**, etc. sync **Zotero →
Remnote** only — editing them in Remnote does **not** push back. For those fields, **Zotero is the
source of truth**.

### Preview-then-apply
The **Remzot: Open Zotero Sync** popup never changes anything until you say so. It groups the plan into
collapsible, selectable categories — *Will rename* and *Will fold duplicate lookup rems* (its own lookup
documents), *Will create*, *Will update*, *Will match (adopt)*, *Push to Zotero*, *Push notes to Zotero*, *Move
notes to the Zotero trash*, *Will delete*, *Delete unused authors, journals, dates…*, and read-only *Already on
Remnote* — with a live fetch progress bar and a completion summary.

> [!WARNING]
> ***Will delete* takes what you wrote along.** It lists the document of an item that is no longer in your Zotero library
> (its trash is enough, and so is merging it into another item there), an item's second document, and anything else in
> `Zotero / Items` without a Zotero key, such as a page you made there yourself, or a bullet you typed there. Only a document
> with nothing on it, that nothing links to, starts ticked. The row of any other says what is on it, and how to keep it. What
> Remzot deletes goes to Remnote's Trash, a large document in pieces.

When a fetch looks empty or truncated, deletions are left out (but for an item's second document). When most of your
papers are missing from the library, or the User ID in the settings is another one than before, whatever would be
created, matched or deleted starts unticked, with the reason. So does a page under *Will delete* that has something of yours
on it, or that something else links to, has as a tag or shows in a portal, such as a text that cites it: its row says what
and where, and how to keep the page. The on-page **Sync** and **Add** below act at once, without a preview.

*Delete unused authors, journals, dates…* lists what is left over in Remzot's own documents: the old spelling of a name
you corrected in Zotero, a journal, type or day that no item has any more, a collection you renamed. A bullet is listed
only when no item in Zotero has it, nothing in Remnote links to it, and nothing of yours is on it or under it. These
rows always start unticked. Your *Statuses* are never among them.

### On-page item menu
On every synced item's page, below its properties, Remzot renders a quiet card with:
- a one-click **per-item Sync** (pulls metadata, pushes your Status/Rating/Tags and your notes; what it did, or
  could not do, is shown below the buttons);
- **brand-icon links** out to Zotero (app & web), Connected Papers, Semantic Scholar, Google
  Scholar, OpenAlex, Inciteful, Litmaps, and ResearchRabbit;
- a **scite** tally pill (supporting / mentioning / contradicting / unclassified); and
- a **citations bar** — *References* · *In Library* · *Citations* · *Related* — pooled from
  Crossref, Semantic Scholar, OpenAlex, and OpenCitations, deduped by DOI, each row showing
  citation metrics and a one-click **Add to Zotero** (it lands in both Zotero and Remnote).

For a very widely cited paper, the bar waits at most 45 s for each source and looks up details and metrics
for its references, its related works and the first 1,000 works that cite it. When the Citations list holds
fewer works than OpenAlex counts, its tab reads, say, *1,600 of 226,173 Citations*, with the reason above the
list. For every citing work, open the paper on OpenAlex.

When the item is also in [Incremental Everything](https://github.com/bjsi/incremental-everything), the
card sits below its 📚 Inc Rems chip: if Remzot starts first, it moves its card down once that chip
appears (the card redraws once).

**Citations bar empty?** Open the item and run **Remzot: Debug Citations Bar** (quick code `zdebug`).
A popup says why the bar shows what it does — the menu couldn't read the item's DOI, the item has no
DOI (in Remnote or in Zotero), a source failed or is still being asked, or the sources really have
nothing for the paper — and what to do. It shows what the menu last displayed on that page, the DOI
read three ways, and each source asked afresh with its answer; **Refresh the menu** makes the menu
read the page and ask the sources again (stopping a lookup still under way), and **Copy report** copies
it all as text. A list that came back empty because a source failed is kept for a minute at most, so a
later visit asks again.

### Convert inline citations
Highlights and notes copied from a paper keep its citation numbers — *"as reported earlier [12, 15]"*.
Put the cursor in such a rem (or select several, or open the paper) and run **Remzot: Convert Inline
Citations** (quick code `zcite`). Remzot finds every `[2]`, `[2,3]`, `[34–37]` and `[3]–[5]` in that rem
and everything under it, matches each number to the paper's reference list (from Crossref), and shows
the matches in a popup: change any of them in its dropdown, or untick one that isn't a citation. (A
crystal direction like `[110]` starts unticked when a word such as *direction* or *plane* follows it, or when it
begins with a zero; look at the others.) **Convert** then writes each group as
`\cite{‹citekey›, ‹citekey›}`, every citekey a link to that paper's document — the form Rem2Tex turns
into LaTeX. A cited paper missing from your library is added on the way: to Zotero by its DOI, and to
Remnote under `Zotero/Items` (and to Incremental Everything if *Make new items Incremental* is on).
It only runs inside a paper's document under `Zotero/Items`.

---

## How your library looks in Remnote

Remzot creates one top-level **`Zotero`** document and mirrors everything beneath it:

```
Zotero/
├─ Items/                 — one document per Zotero item (added newest-first)
│  ├─ smithStudy2021            ← named by its citation key (or title)
│  ├─ jonesReview2020
│  └─ …
├─ Types/                 — lookup: item types (Journal Article, Book, …)
├─ Authors/               — lookup: "Lastname, Firstname"
├─ Publications/          — lookup: journals / publishers / venues
├─ Dates Published/       — nested date tree: year › month › day
│  └─ 2026/
│     └─ 07/
│        └─ 01/
├─ Dates Added/           — the same kind of tree, for the days items were added to Zotero
├─ Collections/           — mirrors your Zotero collection tree (nested)
│  └─ Parent Collection/
│     ├─ Subcollection A/
│     └─ Subcollection B/
└─ Statuses/              — lookup: In Progress, …
```

**Each item document** is tagged with the **`Zotero Item`** powerup and carries its metadata as
properties at the top of the document:

| Property | Holds |
| --- | --- |
| **Title** | the item's title |
| **Type** | → reference into `Zotero/Types` |
| **Authors** | one or more → references into `Zotero/Authors` |
| **Publication** | → reference into `Zotero/Publications` |
| **Link(s)** | the item's URL, as a clickable link (as plain text when it isn't an address of the web) |
| **DOI** | a clickable `doi.org/<doi>` link (displays the bare DOI). Remnote keeps one page for each web address: if you had one for this DOI already, it gets the DOI for its name |
| **Date** | the publication date as a nested **year-month-day** reference path into `Zotero/Dates Published` (e.g. ‹2026›-‹07›-‹01›) — click any part to find everything from that year/month/day |
| **Date Added** | the day the item was added to Zotero, by your computer's clock, as the same kind of path into `Zotero/Dates Added` |
| **Tags** | _yours to edit_ — multi-select, pushed back to Zotero |
| **Collection(s)** | the full collection path(s) → references into `Zotero/Collections` |
| **Status** | → reference into `Zotero/Statuses` (defaults to _In Progress_; _yours_, pushed back) |
| **Rating** | _yours to edit_, pushed back to Zotero |

> [!NOTE]
> **Updating from a version before 0.7?** The next sync offers to rename `Zotero/Dates` to `Zotero/Dates Published`
> (*Will rename*) and to fill **Date Added** on every item (*Will update*, one row per item). Every link to the
> old document, and to the dates in it, keeps working.

> [!TIP]
> **Tags, Status, and Rating are yours to fill in — and they work best as *selection* properties.**
> If any of them shows as plain text, click the property → **Property Type** and pick
> **Single/Multi Select** — Single for **Status** and **Rating**, Multi for **Tags**. You then pick from reusable
> dropdown chips instead of typing free text, which is faster, keeps values consistent, and pushes
> back to Zotero cleanly.
>
> **Status needs two more steps, or you end up with two sets of statuses.** Remzot fills an empty
> Status with a link to `Zotero/Statuses/In Progress`, but the Status menu offers the property's own
> options, which are separate from those entries — so every status picked from that menu lands in a
> second set with the same names. (Switching an existing Status to Single Select even builds those options
> for you, from the values in use.) To make the menu offer the `Zotero/Statuses` entries instead,
> once your first sync has created them:
>
> 1. Click the **Status** property → **Source** → **Bullet With a Specific Tag**, then **Tag** →
>    type *Statuses* and pick the result with *Zotero* under it (not **Create Bullet**).
> 2. Tag each entry under `Zotero/Statuses` with **Statuses**: open it and click the **Tag** button
>    under its title. Remzot only creates *In Progress* — add any other status you want
>    (*Completed*, *Not Started*, *Abandoned*, …) as an entry under `Zotero/Statuses`, and tag it
>    the same way.
>
> The menu then offers exactly the tagged entries. A paper whose status you picked from the old
> menu keeps the old option: open each old option (under **Zotero Item** › **Status**) to see which
> papers use it, pick their Status again, and only then delete the option. Reloading or updating
> Remzot keeps these settings.
>
> **Rating and Tags need nothing more:** Remzot never writes them, so every value comes from their
> own menus.

The item's **abstract** is written into the document **body** once, when the document is created.

Because **Type, Authors, Publication, both dates, Collection(s), and Status are references** into the
shared lookup docs, those docs double as automatic indexes — open *Authors → "Curie, Marie"* and
Remnote's references panel lists every item by her. Each item also carries three hidden slots
(`Zotero Key`, `Zotero Version`, `Last Synced`) that track sync identity; they aren't shown.

---

## Setup — connecting your Zotero account

Remzot talks to Zotero through its Web API, so it needs your **User ID** and a personal
**API key**. Both come from one page on zotero.org:

1. Sign in to Zotero and open **[Settings → Feeds/API → Applications](https://www.zotero.org/settings/keys)**
   (`https://www.zotero.org/settings/keys`).
2. **User ID** — copy the number shown under *"Your userID for use in API calls."*
3. **API key** — click **Create new private key**, name it (e.g. `Remzot`), and grant access:
   - **Allow library access** (read) — required.
   - **Allow notes access** — needed for your notes. Zotero doesn't say when a key lacks it: it only leaves the notes
     out of its answers. So Remzot asks, and leaves notes alone without it.
   - **Allow write access** — needed for everything Remzot writes to Zotero: tags, its own notes, and the
     papers you add (see *Write-back* above). A read-only key still works for plain one-way import.
   - Leave the permissions for groups at *None*: Remzot never touches a group library.
   - Save, then **copy the key immediately** — Zotero only shows it once.
4. In Remnote, open the plugin's settings (**Settings → Plugins → Remzot**, or the **Build** tab
   while developing from localhost) and paste your **User ID** and **API Key**.
5. **Type `/` anywhere** and run the **Remzot: Open Zotero Sync** command (or use the quick code `zot`) to open
   the sync popup → **Get from Zotero** to preview, then **Apply** the changes you tick.

> Remzot syncs your **personal** (user) library only, not group libraries.

## Data privacy

Remzot has no server of its own and collects nothing. Your browser, or the Remnote app, talks to these services directly:

| Service | What it gets | When |
| --- | --- | --- |
| **Zotero** (`api.zotero.org`) | your API key; the tags, notes and papers that Remzot writes; a few words of a title when it looks for a paper | a sync, *Sync*, *Add*, *Convert Inline Citations*, *Debug Citations Bar* |
| **Crossref, Semantic Scholar, OpenCitations, scite** | the item's DOI, and those of the papers in its lists | when you open an item's page that has a DOI; *Convert Inline Citations*; *Debug Citations Bar* |
| **OpenAlex** | the same, and **the DOIs of your whole library**: about once a month, and each new one, to tell which of the listed papers are related to yours. With an OpenAlex key in the settings they arrive under that key | the same |
| **Wikipedia** (its Citoid service) | the DOI of a paper you add | *Add*, *Bulk add*, *Convert Inline Citations* |

The other sites in the menu (Google Scholar, Connected Papers, …) get an item's DOI or title only when you click their icon.
None of these services but Zotero gets your notes or tags.

- **Your keys** are kept in the plugin's settings, which Remnote stores as plain text and syncs between your computers.
  Remzot sends each key to its own service only.
- **Your notes in Zotero** can be read by whoever can read your library there: apps with a key of yours that may see notes, the
  members of a group you drag an item into together with its notes, and everybody, if you publish your library with its notes. They hold the text of
  bullets elsewhere that link to the item (*Referenced by*), links that contain your knowledge base's id, and the
  addresses of your pictures in Remnote's file store, which open for anyone who has them.
- **The Log** that the popups can copy holds names of papers and pages, tags, and the beginnings of some notes. Look
  through it before you put it anywhere public.
- **Permissions:** Remzot asks to read, create and modify everywhere in Remnote. It reads which bullets link to an
  item, and what your notes link to; outside `Zotero` it writes the pages for links and DOIs, which Remnote keeps elsewhere, the citations
  that *Convert Inline Citations* turns into links, and links to a duplicate that it folds. It may delete only under `Zotero`.

## Settings

| Setting | Default | What it does |
| --- | --- | --- |
| **Zotero User ID** | — | Your numeric Zotero userID, from [zotero.org/settings/keys](https://www.zotero.org/settings/keys). Selects which personal library to sync. **Required.** |
| **Zotero API Key** | — | The private key Remzot uses to read — and, with write access, modify — your Zotero library. Create it at [zotero.org/settings/keys](https://www.zotero.org/settings/keys). **Required.** Allow **library, notes and write** access for writing back tags and notes and for *Add to Zotero*; a read-only key limits Remzot to one-way import. |
| **Zotero Username** | _(optional)_ | Your `zotero.org/<username>` slug. Powers the on-page menu's **Zotero Web** link only — Zotero's web library doesn't resolve numeric-ID URLs, so without this that one link won't work. Everything else syncs fine without it. |
| **OpenAlex API Key** | _(optional)_ | Without a key, OpenAlex gives everyone on your network's IP address one shared free daily budget; when it runs out, the citations bar loses OpenAlex's part (citing and related works, citation counts, journal values). A free key, made at [openalex.org/settings/api](https://openalex.org/settings/api), has a daily budget of its own. Remzot sends it with every OpenAlex request, and to no other site. The browser's developer tools show it in those requests' addresses, so don't paste their output anywhere public. |
| **Make new items Incremental** | Off | When **on**, every document Remzot *creates* (by a sync, the on-page **Add** or **Convert Inline Citations**) or *adopts* (an existing document named by the item's citation key) is also made an [Incremental Everything](https://github.com/bjsi/incremental-everything) rem, due today. It takes the priority of the `Items` or `Zotero` folder when that folder is Incremental itself, else 10. Where your Incremental Everything has *First Added* and *Rotation* properties (a fork adds them), they are set to today and to that folder's Rotation, else *Default*. Documents already Incremental, and documents you dismissed in Incremental Everything, are left as they are. They show in Incremental Everything's queue once it reads its list of Incremental rems again: when RemNote is next opened or reloaded, or at once after its **Refresh IncRem Cache** command. Needs Incremental Everything installed and running (otherwise silently skipped). |


