# UI redesign: one step at a time (2026-12-09)

The owner's complaint: every control of every step is on screen at all times,
so the pages are long, wordy and it is unclear what to do next. Examples they
gave: on General Q&A the "Choose files… or drop files here" strip stays after
career data is in; "Generate General Q&A" is always there, even before it can
run, and sits far from where the career data was dropped; the career-data
select stretches across the whole page only to show more of a file name.

## Rules every screen follows

1. **A control appears only when it can be used and is the next thing to do.**
   No disabled buttons waiting for an earlier step; no "do X first" hints in
   place of a step. A step that cannot start yet is not drawn.
2. **Steps appear in order.** A step is shown when the step before it is done,
   or when it already holds something of its own (saved data, a run, an error,
   a recovery), so nothing saved is ever hidden.
3. **A finished step collapses to one summary line**: a check, what was chosen
   (truncated to one line, full text in `title`), and quiet actions to change
   or remove it. The summary line is the stepper.
4. **The next action sits next to what enabled it.** Generate/Prepare appear
   directly under the summary line of the step that unlocked them.
5. **Every element sizes to its content.** No field or select stretched to the
   page width to show a name; names truncate with a tooltip.
6. **Text says only what the person needs now.** One short sentence per step
   at most. Rules that matter only in some situations (e.g. "Prepare only
   writes Q&A while the tab is empty") are shown only in that situation (as
   the notice after a run), never as standing copy.
7. **Errors, recovery prompts and running states are never hidden** by these
   rules; they appear in the step they belong to.
8. Drop targets stay working after a step is done (dropping new files on the
   summary line or page replaces them), but the "drop here" invitation is only
   drawn while the step is not done or while files are being dragged over.

## General Q&A page

States, in order:

- **No career data anywhere** (no choice at all): a short header (title + one
  sentence) and one drop zone: "Drop your career files", "Any format; use your
  original career notes, not application documents.", `Choose files…`. Below
  it a quiet link "or write your own cards" (opens Add card). No stats, search,
  filters, list, detail pane, Generate or Write again.
- **Converting / reading files**: the drop zone shows the progress line in
  place of its invitation. Conversion rows are listed only when one failed or
  needs checking (machine-extracted text, a note); a clean conversion shows no
  rows.
- **Career data ready, no cards**: the drop zone is replaced by a compact
  career chip: `📄 career data.md` (sized to content, max ~22rem, truncated,
  full names in `title`) with a quiet `Change` button. Directly under it the
  primary `Generate General Q&A` button and one line: "Writes answers to the
  questions almost every interview asks, from this career data. Takes a few
  minutes." Plus the quiet "or write your own cards" link.
  - `Change` opens a small popover/menu: the other career choices (from
    interviews, labelled by file names and origin) and `Choose other files…`.
    It is not a full-width select. With only one choice the menu holds just
    `Choose other files…`.
- **Generating**: the Generate button becomes a status line "Writing your
  General Q&A… a few minutes" with `Cancel`. Nothing else changes.
- **Cards exist**: header is title + one stats line built only from non-zero
  parts ("24 questions · 5 practised · 2 without an answer"). The career chip
  sits in the header as "Written from 📄 career data.md" with a `⋯` / More
  menu holding `Use other career data…` (the Change menu) and
  `Clear all…`. When the selected career data differs from the one the cards
  were written from, a one-line notice with a `Write again` button appears
  under it.
  - Search box only when there are 8 or more cards.
  - Filter chips only for filters that would actually narrow the list (count
    > 0 and < total), each with its count; no filter row at all otherwise.
  - `+ Add card` stays next to the search/list (small).
  - List + detail as now.

The whole page is a drop target once career data exists: dragging files over
it shows an overlay "Drop to use these career files"; dropping imports them as
now.

## Interview page

Layout: a single column (max ~42rem) instead of CSS columns, so steps read top
to bottom. The Q&A side panel stays on the right on wide windows.

**Title**: the interview name is an inline, borderless title input (large
text, placeholder = derived title), `aria-label="Interview name"`. No separate
label row.

**Step 1 · Career data**
- Not ready: the drop zone (trimmed copy as on General Q&A) with `Choose
  files…`. Progress, errors, recovery (`Discard previous career recovery`,
  interrupted/failed with Retry) appear inside this step.
- Ready: summary line `✓ Career data · resume.pdf, notes.md` with `Replace…`
  (opens the chooser) and a small remove icon button
  (`aria-label="Clear imported career source"`). Dropping on it replaces.
- Conversion rows only when something failed or needs checking.

**Step 2 · The job** — shown once step 1 is ready (or a job is already saved,
or a typed-job run/error exists).
- Not chosen (chooser):
  - With an Applied Jobs folder: the application search combobox, labelled
    "Your application", with a quiet "from <folder name> · Change folder" line.
    Without one: a `Choose Applied Jobs folder…` button and one sentence.
  - "or" divider, then one input "Paste a job link, or type company and role"
    (one line that grows as needed; up to 2000 chars as now).
  - `Use this job` appears only when the input has text. The "Make up a
    listing" checkbox appears only when the text is not a link.
  - Running: stage line + `Cancel`. Error: the existing "This job was not
    used" box.
- Chosen: summary line `✓ Job · <label>` plus a small listing-source tag
  (given / found online / AI-written listing — amber for AI-written, its full
  explanation in `title`), integrity summary in `title`, quiet `Change` (opens
  the chooser again with a `Keep current job` to close it) and a remove icon
  (clears the bundle as "None" does today). Typed-job notes as small lines
  under it. The missing-posting-link and bundle-unavailable alerts stay.
- "The job at a glance" summary: under the summary line, as a `details`
  element, open by default until the interview is prepared, closed after.

**Step 3 · Prepare** — shown when steps 1 and 2 are done, or a preparation
exists (preparing, failed, saved, being checked).
- Ready to run: primary `Prepare interview` button with one line "Researches
  the job and writes this job's Q&A from your career data. Takes a few
  minutes." No other standing copy.
- Running: "Preparing…" status (Cancel already lives in the run status bar).
- Failed / interrupted: the error and `Resume preparation`.
- Done: summary line `✓ Prepared · 12 answers · Product Manager at Acme` with a
  quiet `Prepare again`. The research (themes, likely questions, submitted
  wording, the "confirm this career source matches" caution) goes in a closed
  `details` "What the research found". Source warnings, when there are any,
  are shown outside it. The prepare notice (reused, Q&A kept, cancelled…)
  shows under the summary line.

**Step 4 · Practice** — shown only once prepared (or while a call is starting,
or when past calls exist).
- Primary `Start practice call`. A quiet `Add a focus` link reveals the focus
  textarea (shown at once if focus text is saved).
- The "choose new or repeat" chooser as now.
- `Past calls` only when there are any.
- No "Prepare the interview first" hint (the step is not drawn until then).
  "Available once the current task finishes" only while busy.

**Q&A side panel** — drawn only when the interview has a job and either is
prepared/preparing or its Q&A or topics already hold something. Standing
explanation paragraphs go (the company-set sharing note and the topics
explanation become `title` tooltips on the headings). Empty-tab hints stay,
shortened. The General Q&A line stays.

## Rehearsal page (2026-12-24)

- **No saved questions**: one sentence and `Open General Q&A`.
- **Questions, none picked**: the question sets only. General Q&A is open, the
  interviews are closed. `Pick for me` is drawn while it would change the picks.
- **Some picked**: the second panel appears with `Start rehearsal` on top, then
  the picked questions. `Pick all` on a set only when all of it still fits.
- **Past rehearsals**: listed in that panel once there are any.

## Unchanged

Data, IPC, saving, run/recovery logic, bug-report event capture (buttons keep
readable labels), the practice call window, the sidebar.
