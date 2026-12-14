# Answer improvement sessions

How to improve answer generation from real edits. Improve in batches, never from one generation: one set of answers shows one set of accidents.

**Evidence.** When a person edits a generated answer, the app keeps the generated and the saved text in `interview-helper-qa/answer-edits.json`. Print the pairs with `node scripts/answer-edit-pairs.mjs` (`--data-dir` for another data folder).

**When.** When the owner asks, or after about 5 edited answers.

**Steps**
1. Read every pair. Classify each edit: truth (a false or unsupported claim), evidence choice (wrong story or example), wording, structure, length, or user judgment (a taste that only this person has).
2. Act only on a pattern seen in 3 or more edited answers from at least 2 generations. Anything below that goes on the watch list.
3. Prefer removing or replacing guidance over adding. A prompt that only grows gets worse.
4. At most 3 changes per session.
5. Test each candidate offline on stored prompts before shipping, and compare against the current prompt on the same inputs.
6. Record what changed and why in `docs/interview-helper-app.md`.

**Rules**
- No candidate or posting facts in tracked files: describe a pattern in general words.
- A false claim the user reports is fixed immediately, outside this process.

## Watch list

Patterns below the bar. Each row moves to a change when it reaches the bar, or is dropped when it stops appearing.

| Pattern | Seen in | Notes |
|---|---|---|
| Wording from the career text about timing relative to AI tools is repeated as spoken filler | 1 generation | |
| Many stories close with the same "what I took from it" formula | 1 generation | Asking for varied endings was tried 2026-12-13 and made stories thinner. |
| An opening line that lists what the person builds was rewritten by the user as breadth across the stack | 1 generation | |
