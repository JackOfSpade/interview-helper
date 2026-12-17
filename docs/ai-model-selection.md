# AI model and effort selection

This file records which model and effort each AI call in Interview Helper uses, why, and what was measured. Read it before testing a call again: a call marked **Proven** needs no new test unless the change triage below calls for one.

The policy, the measuring method and the results from before the split come from `infinite-canvas/docs/ai-model-selection.md`. That file's Interview Helper rows are history as of 2026-11-18. From 2026-11-20 this file is the record for this app.

Settings live in code:

- Interview stages, the typed-job stages, career file conversion, the practice-call plan, review and suggested reply: `electron/ipc/careerWritingCore.js` (`INTERVIEW_QA_STAGE_PROFILES`), all run by `electron/ipc/interviewClaudeTransport.js`.
- DeepSeek routing: `electron/ipc/aiCallProviders.js` (`qa:<stage>` keys). A routed stage keeps its Claude profile in the table only as a record. It never falls back to Claude.
- Live practice-call sessions: `electron/practiceCall/callService.js` (`SESSION_MODELS`, `MAIN_REPLY_MODELS`).
- Dormant code: the worker tasks in `claudeTaskProfiles.js` and the application stages in `APPLICATION_STAGE_PROFILES` came over with the shared code. Nothing in this app calls them, so they are not assessed here.

## Policy

**Shared rules (aligned 2026-12-08).** These rules are the same in the three records: this file, and the model-selection records of the study-app and job-search repositories. The rest of this section gives this app's detail.

1. **Hard exclusions.** Never `max` effort, never Fable, always the latest model through its alias, never an older version.
2. **Calls that are not live.** Use the cheapest setting, by measured cost per call with retries included, whose quality is within the noise floor of the best setting tested. Generation time does not count.
3. **Live calls.** Use the fastest setting among those that meet the call's quality floor.
4. **Every call gets a first test.** A setting chosen by reasoning or by analogy is a placeholder until it is measured, and the record says so.
5. **Test budget.** A ladder or a settling run is run only when it can pay for itself or a serious fault is plausible (Test budget below).
6. **Change triage and releases.** A changed call is triaged to level 1, 2 or 3 against its baseline; a new model release follows the release playbook.

What differs by app is only which models are candidates and which calls are live: calls that are not live ladder DeepSeek Flash and Pro next to Claude, and the practice-call stages that run during a call are live.

- **Hard exclusions.** Never use `max` effort, for Claude or for DeepSeek reasoning. Never use Fable. Always use the latest model: the Claude family aliases (`haiku`, `sonnet`, `opus`) and the newest DeepSeek Flash and Pro. Never test or pin an older version.
- **Candidates.** A call that is not live is laddered across DeepSeek Flash and Pro (reasoning off, low, medium, high) as well as Claude Haiku, Sonnet and Opus. The exceptions stay on Claude: calls that use web tools (`qa-research`, `typed-job-research`), calls that read images (`career-file-to-text`) and truth checks (`qa-card-repair`). `interviewStageMayOffload` enforces this.
- **No fallback.** A routed call is answered only by DeepSeek. If Offload credit runs out, the call fails with `OFFLOAD_CREDIT_EXHAUSTED`. A rejected reply is corrected by DeepSeek again.
- **Calls that are not live.** Use the cheapest setting, by measured cost per call with retries included, whose quality is within the noise floor of the best tested setting. The noise floor comes from rerunning the reference setting. Generation time does not count.
- **Live calls** (they run while a practice call is going on). Use the fastest setting by p95 among those that meet the call's quality floor. A faster setting that breaks the call's rules is not eligible. When the speed gain is insignificant and the quality loss significant, the better-quality setting wins.
- **Every call is proven by a test.** A choice made by analogy is a placeholder until it is measured. How far testing goes after the first test is decided by the Test budget below.
- **When to test again:** a changed call goes through the change triage below. A new model release in a family and a new candidate provider still mean a re-test; a production signal goes straight to a level 2 check.

**Test budget (adopted 2026-12-08, the owner's decision).** Testing exists to make calls cheaper at the same quality and to catch faults. A test that costs more than it can return is waste. Before a ladder, a confirmation run or a run that settles an open question, write down three numbers:

1. **Test cost.** Runs x the measured cost per run, plus judging. Count Claude and DeepSeek runs at their reported price per call, whether paid from credit or covered by a subscription, so tests can be compared; agent time is a cost too, and on this app it is usually the larger one.
2. **The most it could return in six months.** Calls per month (counted from the `ai-replay-samples` folders, or a stated estimate) x the cost gap per call between the current setting and the candidate, x 6. Six months because a new model release reopens the choice anyway.
3. **Quality at stake.** Whether a serious fault is plausible at the current setting or at the cheaper candidate, or only a gap inside or near the noise floor.

Then:

- **The first test always runs.** Every call gets one proportionate test at its reasoned setting: the app's own validator and a blind read for serious faults. It is never skipped because the call's spend is small: reasoning picks a plausible cost tier, it does not predict faults.
- **A ladder or a settling run runs only if** its cost is below the six-month return, or a serious fault is plausible.
- **Otherwise it does not run.** The setting stays, chosen by reasoning from the nearest measured call or by the last measurement, and the question goes in Open gaps with the three numbers and the break-even time. A call that was never tested keeps its Needs test or Partial status.
- A level 2 regression check and a release regression check are small and are not subject to this rule.

For a live call the return is speed, not money: write the p95 gain a faster setting could give in place of the cost gap, and run the test only when that gain is one a person on the call would notice or a serious fault is plausible.

## Change triage (adopted 2026-11-20)

A test costs mostly agent time, not model calls, so a changed call is tested only when the change can plausibly move its choice.

1. **Baseline per call.** Every row records its baseline: the commit of the call's prompt-building code (prompt, schema, validator, tools) when it was last tested, and the recorded prompts that test used. For a row tested before this rule, the baseline is the commit current at the end of its test date (`git log --before=<next day> -1 -- <the call's files>`). A row whose baseline cannot be found says "unknown", and the next change to that call is level 2. Rows proven in infinite-canvas name a commit in that repository: compare its version of the call's files with this repository's.
2. **Compare with the baseline, never with the previous revision.** When a call changes, assess the whole difference since its baseline (`git diff <baseline>..HEAD` over the call's prompt, schema, validator and tool files). Compare the instructions and output rules, not the per-call data. Small changes add up: after original → rev1 → rev2, rev2 is assessed against the original.
3. **Pick a level from that diff** and record it in the Log with a one-line reason:
   - **Level 1, no test.** The change cannot plausibly move the choice: wording, examples, reordering, a rule the host enforces in code, more of the same input, host bug fixes, renames. The baseline does not move.
   - **Level 2, regression check.** The task got somewhat harder: a new strict output rule (exact copy, IDs or quotes), a stricter validator, noticeably longer input. Run only the current setting, once, on stored prompts, through the app's own validator, and compare with the stored production answers. Pass: the baseline moves to the current commit. Fail: go to level 3.
   - **Level 3, full ladder.** The change could plausibly move the choice either way: a new task, judgement or output type; a new kind of input (images, a new evidence source); tools added or removed; the call moving between live and not live; a changed latency budget. Ladder as **How to measure** describes. The baseline moves when the new choice is recorded.
   - When unsure, use level 2.
4. **Direction matters.** A change that makes the task easier warrants only a test of whether a cheaper setting now passes, and only for a call that is expensive or runs often. A change that makes it harder starts with a level 2 regression check.
5. **Unchanged rules.** A call that has never been tested still needs its first test: a setting chosen by analogy stays a placeholder. A new model release follows the release playbook (`infinite-canvas/docs/ai-model-selection.md`, "New model release playbook"; `aiModelCalibration.js` points there). A production signal (rising retries or rejections) goes straight to level 2, whatever the diff says.

## Model versions tested

`aiModelCalibration.js` (`CALIBRATED_MODELS`) must match this table.

| Date | Claude | DeepSeek | Covers |
|---|---|---|---|
| 2026-11-20 | `claude-haiku-5-5`, `claude-sonnet-5-5`, `claude-opus-5-5` (ids in each result row) | alias `deepseek-flash` / `deepseek-pro` through Offload; the exact version is not exposed | Every 2026-11-20 result below |
| 2026-11-09 to 2026-11-19 | the same 5.5 ids | the same aliases | Results carried over from infinite-canvas, and the 2026-11-19 practice-call measurements in `callService.js` |

## How to measure

- Real prompts are recorded per attempt in `<userData>/ai-replay-samples/<task>/` (owner-only): the text, the answer, the resolved model, effort, cost, duration and the validator outcome. Offload-answered attempts are not recorded there.
- Replay them with infinite-canvas's `scripts/claude-effort-ladder.mjs run` (run from that repo, with `--ephemeral` so it writes nothing to that repo). It takes Claude `model:effort` arms and DeepSeek `flash:<reasoning>` and `pro:<reasoning>` arms. Records are `{id, task, text, systemAppend}`, one per line. Validate the answers with this app's own validator for the stage.
- Live calls: `scripts/practice-probes/` (main reply timing and parity, opener), `scripts/interview-practice-benchmark.mjs`. The classifier probe for 2026-11-20 is in the run folder below.
- Judge blind: shuffle the answers under labels, keep the key apart, and have two judges score each answer against the call's own failure modes. Include the stored production answer as one more arm.
- Run outputs, scorers, judge packets and keys: `~/Library/Application Support/Interview Helper/ai-test-runs/<date>-<name>/`. Never put them in the repository.

## Results by call

Status: **Proven** means tested from the bottom with a confirmation run. **Partial** means measured but thin (few prompts, one run, or a missing confirmation). **Needs test** means it was chosen by analogy.

### Prepare and Q&A (not live)

| Stage | Current | Status | Baseline | Evidence |
|---|---|---|---|---|
| `qa-research` | Opus high, Parallel Search | Proven (2026-11-09, re-checked 2026-11-15) | infinite-canvas `fe25dd34` (2026-11-15); the 4 Prepare bundles of the 2026-11-15 Parallel re-check (infinite-canvas `tmp/claude-e2e/runs/2026-11-15-qa-research/`) | Blind judges: Opus high was within noise of xhigh, and every lower setting lost content. It was re-checked under Parallel Search over 4 bundles. On 2026-11-20 the prompt was unchanged apart from one line naming the listing's source. Web tools, so it stays on Claude. |
| `qa-brief` | **DeepSeek Pro, reasoning low** (routed 2026-11-20; was Opus low) | Proven (2026-11-20) | `711e1b4`; the 5 `interview-brief-assessment` samples of 2026-11-16 to 11-20 | 5 real prompts × 2 runs, two blind judges. Pro low 6.56, Opus low reruns 6.35 and 6.45 (noise floor 0.10, per-case spread about 3), production 6.55, Sonnet low 6.03, Pro high 5.63. First-try valid: Pro low 9/10, Opus low 10/10. Flash failed exact copy on half its answers (5/10 valid), so it was not chosen. Cost $0.021 against $0.123 a call. The prompt is unchanged since its 2026-11-10 Claude proof. |
| `qa-write` | **Sonnet medium** (2026-11-20; was Opus medium) | Proven (2026-11-20) | `018ac58` (prompt code as `711e1b4`); the 3 `interview-answer-bank` samples with stage `qa-write`, 2026-11-19 to 11-20 | Re-test trigger: the evidence is now plain career text split into pieces, not a compiled profile. Ladder on 3 real banks, two blind judges: Opus medium reruns 7.83 and 6.83 (floor 1.0), production 7.83, Sonnet medium 6.83, Sonnet high 6.83, Opus low 6.33 with only 12 cards. Every Claude arm was 100% valid. DeepSeek Flash high and Pro high truncated at the 32k output cap. Confirmation, 3 banks × 2 fresh runs each: Sonnet medium 6.92, Opus medium 6.92 (rerun gaps 1.5, 1.0 and 0.0), production 7.5. 6/6 valid in both. The app's card checks failed 3.8 cards a bank on Sonnet against 6.0 on Opus and 5.7 in production, so card repair has less to do. No bank had invented numbers or inflated ownership. $0.59 against $1.08 a call. **Prompt change 2026-12-10, not measured:** the presentation rules were loosened (the writer picks a points, steps or prose layout, 1–5 points, no word counts, no extension points); the factual checks are unchanged. Re-test trigger for card quality and repair rate. |
| `qa-card-repair` | Opus low | Proven (2026-11-12) | infinite-canvas `776e4cb3` (2026-11-12); the 2 prompts in `2026-11-12-policy-gap-calls/records/qa-card-repair.jsonl` (infinite-canvas runs) | Its instructions on 2026-11-20 match the 2026-11-12 records. A truth check, so it is never routed. |
| `qa-disclosures` | Sonnet low | Proven (2026-11-12; DeepSeek arms 2026-11-15) | infinite-canvas `776e4cb3` (2026-11-12, unchanged through the 2026-11-15 DeepSeek arms); the 2 prompts in `2026-11-12-policy-gap-calls/records/qa-disclosures.jsonl` | Its instructions on 2026-11-20 match the 2026-11-12 records. On 2026-11-15 only Pro medium matched, and not stably. |
| `qa-practice-order` | DeepSeek Flash, reasoning low | Proven (2026-11-15) | infinite-canvas `776e4cb3` (unchanged through the 2026-11-15 DeepSeek arms); the 1 prompt in `2026-11-12-policy-gap-calls/records/qa-practice-order.jsonl` | Prompt code unchanged since. |
| `qa-gap-answers` | **Opus low** (2026-11-20; was Opus medium) | Partial | `711e1b4`; the 3 `interview-answer-bank` samples with stage `qa-gap-answers`, 2026-11-19 to 11-20 | 3 real prompts × 2 runs, two blind judges. Opus low 7.50 (reruns 7.83 and 7.17), Opus medium 7.50 (7.33 and 7.67), Opus high 7.92, production 8.0. None of the three called real experience a gap. Sonnet high 7.25 with one false gap, Sonnet low and medium 3–4 false gaps, Haiku 5.1–6.3, Flash 3.0–6.4, Pro 2.5–6.8 with false gaps. $0.055 against $0.065 a call. The saving is small and n is 6. |
| `qa-approach-reminders` | **DeepSeek Flash, reasoning medium** (routed 2026-11-20; was Opus medium) | Partial | `711e1b4`; the 3 `interview-answer-bank` samples with stage `qa-approach-reminders`, 2026-11-19 to 11-20 | 3 real prompts × 2 runs, two blind judges. Flash medium 7.67 (reruns 7.5 and 8.0), Pro off 6.83 (reruns swing 2.2), Haiku medium 6.50, Opus medium 6.33 (reruns 6.8 and 5.8), production 6.00, Opus low 5.33. Flash medium was 6/6 valid. $0.0023 against $0.051 a call. Validity was checked with a copy of the app's validator. |
| `qa-technical-topics` | **DeepSeek Flash, reasoning low** (routed 2026-11-20; was Sonnet low) | Partial | `711e1b4`; the 2 `interview-technical-topics` samples of 2026-11-19 and 11-20 | 2 real postings × 2 runs, two blind judges, all arms valid. Opus low and Flash high 7.5, Flash medium 7.0, Pro low and off 6.9, Flash low 6.75, Haiku medium 6.5, Sonnet low 5.75 (reruns identical), production 5.5. Sonnet missed database and architecture topics. Flash off marked a non-technical question technical. Floor taken as 1.0. $0.0006 against $0.019 a call. Flash high ($0.0015) is the fallback if quality slips. |

### Typed job and career files (not live)

| Stage | Current | Status | Baseline | Evidence |
|---|---|---|---|---|
| `qa-key-points` | **Sonnet low** (2026-12-14) | No | — | Chosen by analogy, not measured. Makes the recall cues of one answer the person has reviewed; one call per button press, saved. No DeepSeek route. |
| `qa-answer-rewrite` | **Sonnet medium** (2026-12-17, owner's request) | No | — | As `qa-write`, not measured. Writes one saved answer again; one call per button press. The prompt carries the card's passed-on answers (cap 6) and its sibling answers, and a code check rejects a reply that repeats an earlier answer (no steer). No Restore. No DeepSeek route. |
| `listing-summary` | **Sonnet low** (2026-11-30) | No | — | Chosen by analogy with `qa-technical-topics` (extraction from supplied text); not measured. One call per listing, saved. |
| `typed-job-intake` | **DeepSeek Flash, reasoning low** (routed 2026-11-20; was Haiku medium) | Partial | `711e1b4`; the 6 `typed-job-intake` samples of 2026-11-19 to 11-20 (3 distinct) and 13 written inputs in the run folder | 16 inputs (3 real, 13 written: links, company and role forms, same-name companies, unclear text) × 2 runs, scored by exact match. Flash low 32/32 and Haiku medium 32/32 (noise floor 0), Flash off 31/32, Haiku low 31/32, Sonnet low 28/32, Pro off 16/32 (left out empty fields). $0.00011 against $0.00041 a call. Some Flash replies are fenced; `firstJsonObject` parses them. **Prompt change 2026-11-24** (open or impossible descriptions are targets; model unchanged): the reported "code in binary for any company" text was refused 7 of 8 before, 0 of 20 across the new wordings (0 of 4 on the final one); company-and-role, link, nonsense and fictional-organisation inputs kept their kind on every run (16 inputs × 2, then 8 of them × 4 on the final wording; "Delta" is sometimes expanded to Delta Air Lines). The 2026-11-20 set expects "Data Scientist" and "Spotify" to be unclear; since vague jobs are matched they are targets. |
| `typed-job-posting` | **Haiku medium** (2026-11-20; was Sonnet low) | Partial | `711e1b4`; the 5 `typed-job-posting` samples of 2026-11-19 to 11-20 (3 distinct pages) and 3 planted pages in the run folder | 3 real pages and 3 planted ones (a closed notice, a job list) × 2 runs, two blind judges. Every arm classified the posting and closed state correctly; they differ on completeness. Haiku medium 9.19, Haiku high 9.15, Flash low 8.88, Flash off 8.77, Haiku low 8.65, Pro off 8.44, Sonnet medium 6.71, Sonnet low 6.54, production 7.08. Sonnet cut benefits and closing sections, as production did. Haiku medium costs $0.0039 against $0.044. Flash off ($0.0016) scored 0.4 lower, outside the 0.2–0.4 floor. |
| `typed-job-research` | **Sonnet high**, Parallel Search (2026-11-20; was Opus high) | Partial | `018ac58` (prompt code as `711e1b4`); the 5 `typed-job-research` samples of 2026-11-19 to 11-20 and 5 targets built in `typed-job-research-2/` | 10 distinct targets (5 real, 5 built with the app's prompt: a same-name company, a small company, roles with and without an open posting), two blind judges, posting URLs checked with curl. Opus high 8.02 (n=24; same-case reruns 7.50 and 7.60), Sonnet high 7.87 (n=19), Opus medium 7.75, Haiku high 7.42 (thinner; 1 of 20 rejected by the app), Sonnet medium 6.50, production 8.50 (5 cases). Every setting said "none" correctly where no posting was open. Dead posting URLs: Opus high 2 of 18, Sonnet high 1 of 13, Haiku high 0 of 14. Sonnet high is −0.15 overall, within noise, at $0.19 against $0.41. Without the one case where several answers cited an unverifiable posting, the gap is about 0.5, so it stays Partial. Web tools, so Claude only. |
| `typed-job-listing` | **DeepSeek Flash, reasoning off** (routed 2026-11-20; was Opus medium) | Partial | `711e1b4`; 5 prompts built from the `typed-job-research` sample answers, in the run folder (no production prompt yet) | Never run in production. 5 prompts built with the app's `listingPrompt` from real research × 2 runs, two blind judges. Opus low 7.65, Flash off 7.60, Flash high 7.25, Opus medium 7.20 (reruns 7.40 and 7.00), Sonnet low 7.15, Flash low 6.90, Sonnet medium 6.65, Pro 6.4–6.5, Haiku high 4.80. Haiku high invented requisition ids or URLs in 4 of 10, Sonnet medium in 1, the rest in none. $0.0007 against $0.072 a call. Re-check on real production prompts. |
| `career-file-to-text` | **Haiku high** (2026-11-20; was Sonnet low) | Partial | `711e1b4`; 3 rendered résumé images in the run folder (no production prompt yet) | 3 rendered résumé images (one column, two columns, rotated and blurred) × 2 runs, scored by word diff against the source. Haiku high, Sonnet low and Sonnet medium were exact 6/6 (noise floor 0). Haiku medium was exact 5/6 (one dropped word, two added). $0.001 against $0.015 a call. Synthetic images only, and `[unreadable]` was not exercised. Re-check on a real photo or scan. Images, so Claude only. |

### Practice call

| Call | Current | Live? | Status | Baseline | Evidence |
|---|---|---|---|---|---|
| `practice-call-plan` | **DeepSeek Flash, reasoning high** (routed 2026-11-20; was Opus high) | No (runs before the ring) | Partial | `711e1b4`; the 7 `practice-plan` samples of 2026-11-19 to 11-20 | 7 real plan prompts, two blind judges (correlation 0.87). Opus high 8.50 (reruns differ 0.5–1.5 per case), Opus medium 8.46, production 8.35, Flash high 8.12, Sonnet high 7.92, Flash low 7.50, Sonnet medium 7.31, Pro low 6.97, Opus low 6.89, Pro high 6.42. Paired per case against Opus high: Flash high −0.38, inside the 0.5–0.8 floor. First-try valid: Flash high 7/10, Opus high 6/7; the failures were mostly `interviewKind` over its limit, and the app re-asks. About $0.013 against $0.24 per accepted plan. Outputs were 10–12k characters, well under the 32k cap. Opus xhigh was not run, and the usage limit cut 3 Opus cells. |
| `qa-practice-review` | Opus medium | No | Partial (2026-11-20) | `711e1b4`; the 3 `practice-review` samples of 2026-11-17 to 11-19 | 3 real reviews × 2 runs, two blind judges. Opus medium 7.00 (reruns 7.17 and 6.83), production 7.00, Opus low 5.83, Sonnet low 5.67, Pro high 5.25, Pro low 4.92, Flash high 4.67, Sonnet medium 4.42, Flash low 4.17. The cheaper arms often broke the schema. No cheaper arm is within noise, so it is kept. |
| `practice-call-draft-answer` ("Suggest a reply") | Sonnet low | Yes (the person waits on it mid-call) | Partial (2026-11-20) | `711e1b4`; the 4 `practice-draft-answer` samples of 2026-11-20 | 4 real prompts × 3 runs, cold CLI, two blind judges. Sonnet low 8.00 and 7.62 (p95 3.9–4.1 s), Opus low 8.12 (p95 6.1 s), Haiku medium 7.50 (p95 7.0 s), Flash low 7.46 (p95 2.9 s), Flash off 7.38 (p95 3.5 s), Haiku low 5.38 (broke character in 3 of 12). Flash is about 1 s faster at p95 but weaker on the work-history case (lows of 4.5–5.0 against Sonnet's 6.5). The reply lands in the chat box at once, so 1 s is small and the quality wins. Prompt re-measured 2026-11-21 after it was rewritten for speech (`ai-test-runs/2026-11-21-draft-answer-spoken/`): 20 real prompts + 6 built from call-mwq2lkdo-jz4w5m, old and new prompt × 2 runs each at Sonnet low, two blind judges (r 0.80): new 6.42 against old 5.88 (paired +0.55, se 0.19; run-to-run gaps 0.17 and 0.42), note-style labels 14/52 → 1/52, unit symbols 17/52 → 1/52, p50 latency 4.2 s against 4.4 s. Setting unchanged. |
| `practice-call-candidate-voice` (delivery tags for the candidate's spoken chat message) | Sonnet low | Yes (the interviewer waits on it; 4 s cap, then spoken untagged) | Not tested (2026-11-20) | none | Chosen by analogy with `practice-call-draft-answer`. The words are checked unchanged, so a weak model can only cost tone. Needs a measurement on real lines. |
| Cut-in watcher (whether the interviewer who asked would cut in now, at each breath of a long answer) | Sonnet low | Yes (decides while the candidate talks; 2.5 s timeout counts as listen) | Partial (2026-11-21, offline) | the working tree of 2026-11-21; 42 check points from call-mwq2lkdo-jz4w5m, `ai-test-runs/2026-11-21-cut-in-watcher/` | Two blind judges agreed on 40/42 (each cut in once). Sonnet low 39/40 and 40/40 on the agreed cases over two runs (one false cut-in, one wrong who in one run), Haiku low 40/40. Cold CLI p50/p95: Sonnet 0.82-0.85 / 2.0-2.2 s, Haiku 0.89 / 2.9 s, against a 0.5-0.8 s target. Recall untested (almost no clear cut-in cases). Re-measure warm in a live call and on a set with clear cut-in cases before trusting it. |
| `practice-call-visual-pick` (whether a Commons picture fits a shared screen, and which; reads the images) | Sonnet medium | No (during setup) | Not tested (2026-11-21) | none | Chosen by analogy: image judgement with a one-number answer. Needs a measurement on real screens. |
| `practice-call-diagram` (an SVG diagram or chart for a shared screen) | Opus low | No (during setup) | Not tested (2026-11-21) | none | Chosen by analogy with the planner's care over worked examples: a wrong value on a diagram misleads like a wrong example. Needs a measurement. |
| Opener (acknowledgement) | Sonnet low | Yes | Proven (2026-11-19, `callService.js`) | `d8eea92` (2026-11-19); 25 turns of one saved practice call (which call was not recorded) | Live probe, 25 real turns: Haiku low leaked content in about 5 of 25 reactions, Sonnet low in 0 of 25, at about +0.1 s to the first word. Whole reaction 794 ms at p95. |
| Main reply | Opus low (Sonnet low selectable) | Yes | Proven (2026-11-19, Haiku re-check 2026-11-20) | `711e1b4` (Haiku re-check; the 2026-11-19 runs were at `d8eea92`); the turns of saved call `call-mwnvhypn-666sq7` | 2026-11-19, current prompt: Sonnet low starts about 2.5 s sooner but lost blind (22 to 43 turn votes) and numbered planned questions in its own order, which breaks question tracking. 2026-11-20, one saved call of 26 turns, 3 runs per arm: Haiku low and medium scored about 1.2–1.6 below Opus low (noise 0.3–0.6) and tracked 0–4 of 6 planned questions (Opus low 6 of 6). Haiku is faster by about 0.74 s at p95 (2.23 s against 2.97 s), but it breaks the call's rules, so it is not eligible. |
| Interruption classifier | **Haiku low** (2026-11-20; was Opus low) | Yes | Proven (2026-11-20) | `711e1b4`; the 24 cases in `scripts/fixtures/interview-practice-scenarios.mjs` and 12 written cases in the run folder | Re-test trigger: production instructions differ from the old benchmark's. 36 overlaps (24 benchmark cases, 12 harder) × 2 passes, production instructions and message format, warm sessions. Every setting was 100% right with one-word replies. p50/p95: Haiku low 581/770 ms, Haiku medium 590/790 ms, Sonnet low 719/870 ms, Opus low 1924/2576 ms, Opus medium 1909/2634 ms. Opus reaches the 2.5 s classifier timeout, which counts as an acknowledgement. |

**Opener rules, 2026-11-23 (prompt wording only; model and effort unchanged, Sonnet low).** Run folder `ai-test-runs/2026-11-23-opener-rules` (probe scripts, results, blind packets, key, judgements). Corpus: the 46 real opener messages in the debug logs of six saved calls, replayed in call order on one session per call, two runs per arm, with each session's own recent reactions in the note; the stored production reactions as arm P. Two blind judges (Sonnet) scored every spoken reaction; one judge pass returned 2 of 48 items, so 203 of 283 reactions have two judgements and the rest one.

| Arm | Spoken / turns | Agrees or directs (either judge) | "Directs" share of judgements | Judged unnatural | Naturalness (1 to 5) | First word p50 / p95 | Whole p50 / p95 |
|---|---|---|---|---|---|---|---|
| P: production as spoken in the calls | 36 / 46 | 6 (17%) | 3.0% | 29% | 2.69 | n/a | n/a |
| A: prompt before | 80 / 92 | 14 (18%) | 7.8% | 23% | 2.84 | 373 / 618 ms | 613 / 724 ms |
| B: A plus rules against agreeing to answer and against telling the candidate what to do (**adopted**) | 84 / 92 | 7 (8%) | 1.3% | 24% | 3.09 | 340 / 580 ms | 589 / 739 ms |
| C: B with the quoted example sounds turned into descriptions | 83 / 92 | 3 (4%) | 1.3% | 30% | 2.98 | 373 / 592 ms | 617 / 718 ms |

B is adopted: it halves the failure that was seen in the call at no cost in speed or naturalness. C agrees least but its descriptions were said aloud ("taken in", "all heard"), which is the leak the descriptions were meant to end, so the example sounds stay until a wording is measured that does not leak. Limits: B's remaining agreements are mostly "I'll take those" after the candidate says they have questions; B answered `<listen/>` on 8 turns against A's 12 (82 against 88 of 92 turns the same kind as production), so it may react a little more often to a line that is not finished; the "content" flag (restating, rating or claiming to have followed) was raised on 56 to 66% of judgements in every arm, P included, and is not changed by these rules; one corpus, one model, judges of the same model family.


## Open gaps

1. **`typed-job-research`:** Sonnet high is within noise overall, but about 0.5 behind Opus high without its hardest case. Re-check when more real typed targets are recorded. Also watch for Claude safeguard refusals on Sonnet (Prepare research hit the `bio` category on a protein-design posting).
2. **`career-file-to-text`:** check Haiku high on a real phone photo and a real scan, and on a part that should be marked `[unreadable]`.
3. **`typed-job-listing`:** re-check on real production prompts once some exist.
4. **Thin bases.** The Partial rows rest on 2–7 real prompts. Re-check when the replay samples hold more, or when a production signal appears (retries or rejections on a routed stage).
5. **DeepSeek routed stages are not recorded in `ai-replay-samples/`.** Only Claude attempts are, so a later re-test of a routed stage needs its prompts captured another way, or `INFINITE_CANVAS_OFFLOAD_STAGES=off` for a session.

## Log

### 2026-12-13: `qa-write` particular-occasion wording

**Level 1, no ladder:** two sentences changed (name the one case in a story; one string per cue). Sonnet medium kept. Six General sets (two career texts) per version, Sonnet 5.5 judge, 12 blind pairwise comparisons: the new wording won 10. A second change, varied story endings, won 6 and then 3 and was dropped. The `qa-approach-reminders` call now runs only for cards with no answer.

### 2026-12-13: `qa-write` point-then-proof wording, forward test first

**Level 1, no ladder:** the career-text instructions changed wording and answer shape, not the task or its evidence. The owner's decision: keep Sonnet medium (proven 2026-11-20), judge regenerated banks in real rehearsal, and test model or effort only once a fault looks like one. The baseline does not move.

- **Instructions:** the same fault in most answers. Change the wording.
- **Career data:** thin or wrong detail on one topic only. Add to the career text.
- **Possibly model or effort:** a clear rule followed in some runs and ignored in others, or muddled answers that miss the question. Run only the failing questions, Sonnet medium against high, and add Opus only if high does not help. This is a production signal, so the triage rules above apply.
- **Watch first:** the introduction, which kept running through everything in a role after being told not to.

The wording was compared on 2026-12-13 on five questions, two samples an arm, through the Claude CLI on Sonnet 5.5 with no effort set, with one blind Sonnet judge: the new wording won 6 of 10 (introduction, strength and alone-or-with-others both samples; proud-of-work and disagreement neither). Too few to show a difference, and model and effort were not compared.

### 2026-12-08: shared rules and the test budget

The owner's decision, made while closing the study-app optimisation pass: a test that costs more than it can return should not run. Policy gains **Shared rules** (the same six rules in this file and in the study-app and job-search records) and **Test budget**: a ladder or a settling run needs to pay for itself within six months at measured volume, or guard against a plausible serious fault; the first test of a call still always runs. The hard exclusions now also say never to test or pin an older version, as the other two records do. No call was tested and no setting changed.

### 2026-11-20 — change triage replaces the re-test trigger

The rule "a changed prompt, schema or validator triggers a re-test" is replaced by the change triage above. Tests are expensive, mostly in agent time rather than model calls, so a test now runs only when a change can plausibly move the choice. Every row gained a Baseline field. Calls tested on 2026-11-20 use the commit current when they ran. Rows proven earlier use the commit current at the end of their test date, found with `git log --before` on the call's files; the four carried over from infinite-canvas name commits in that repository. No baseline was unknown. This narrows the earlier "every call is proven by a test" rule only for changed calls that were already tested: a call never tested still needs its first test. No model was tested and no setting changed.

Triage of the calls whose code changed after their baseline (no baseline moves):

- **Opener, level 1.** `d8eea92..HEAD`: `interviewPracticeCallPrompt.js` is unchanged; the `callService.js` changes are the classifier's model, the "Suggest a reply" button and debug logging, none of which touch the opener's instructions.
- **`qa-research`, level 1.** Against infinite-canvas `fe25dd34`, the only instruction change is one added line naming the listing's source (more of the same input).
- **`qa-card-repair`, level 1.** Against infinite-canvas `776e4cb3`, the instructions are identical; only the data differs.
- **`qa-disclosures`, level 1.** Against infinite-canvas `776e4cb3`, the instructions are identical; only the data differs.
- **`qa-practice-order`, level 1.** Against infinite-canvas `776e4cb3`, the order prompt is unchanged; the file's other changes are to the feedback schema and code-format checks, which this call does not use.

### 2026-11-20 — audit of every AI call against the policy

The six calls proven in infinite-canvas were compared prompt by prompt against their proof records. `qa-research`, `qa-brief`, `qa-card-repair`, `qa-disclosures` and `qa-practice-order` were unchanged. `qa-write` had changed its evidence, so it got a regression check. Eleven calls had been chosen by analogy, and the live classifier's production instructions differed from the benchmark's. Each was replayed from real prompts (or prompts built with the app's own builders where none existed), at Claude and, where allowed, DeepSeek arms. The reference setting ran twice for the noise floor, two blind judges scored each call (or exact scoring where possible), and the policy was applied.

- **Routed to DeepSeek:** `qa-brief` (Pro low), `qa-approach-reminders` (Flash medium), `qa-technical-topics` (Flash low), `typed-job-intake` (Flash low), `typed-job-listing` (Flash off), `practice-call-plan` (Flash high).
- **Changed on Claude:** `qa-gap-answers` → Opus low, `typed-job-posting` → Haiku medium, `career-file-to-text` → Haiku high, classifier → Haiku low.
- **Kept:** `qa-practice-review`, `practice-call-draft-answer`, main reply, opener.
- The weekly Claude usage limit stopped the first `qa-write` confirmation and three `practice-call-plan` Opus cells. After an account change, the `qa-write` confirmation was finished and `typed-job-research` was re-run on 10 targets with Haiku added. **Changed:** `qa-write` → Sonnet medium, `typed-job-research` → Sonnet high.
- Spend: about $64 at list price, most of it on `qa-write`, `typed-job-research` and `practice-call-plan`. DeepSeek was a few dollars.
- Runs: `~/Library/Application Support/Interview Helper/ai-test-runs/2026-11-20-policy-audit/`.
