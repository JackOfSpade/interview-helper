# Recall practice: learning the General Q&A answers

The stage between "I just finished writing this answer" and a mock interview.
Built 2026-12-23 at the owner's request, from two deep-research reports, a
follow-up search and a design talk with the owner. General Q&A only.

## The design in one paragraph

It is an interview in the same call window as a mock interview, with one
difference: the interviewer secretly holds your saved answers. It asks the whole
question and you answer all of it, uninterrupted. If you left something out it
asks about that part, as an interviewer who just thought of it would. It never
shows that it knows. Only the feedback page afterwards says what you remembered
yourself, what needed a reminder and what you never said, and then how you
spoke. Answers come back on later days, in other words, until you give them with
no help.

## What the owner decided

- The reminder is a follow-up question, not a hint. There is **no hint button**.
- **Nothing is judged during the call.** Feedback is at the end, about recall
  and about how the answers were spoken.
- **The magic wand stays**, and says what you should have recalled from your own
  saved answer. It may word it so that it sounds natural as a reply on its own.
- Dropped from the first draft: a separate practice screen and a ladder of
  hints.

## What the research says

| Decision | Reason |
| --- | --- |
| The whole question every time | On prose, prompted and free recall taught equally well after a week, and free recall got more right during practice and was more enjoyable (Smith et al. 2016, *Applied Cognitive Psychology*). Practice transfers best when it matches the real task (Pan & Rickard 2018). |
| Help comes only after you have tried | Try first, then add help, matched or beat fading cues in every condition tested, though on word pairs (Fiechter & Benjamin 2019). In a speech-practice tool, people who could freely peek at the script kept relying on it (ScriptFree, CHI 2020). |
| A new answer is read once first; one that mostly went missing is told once with its cues in view | Recall that mostly fails teaches little unless the answer follows (Rowland 2014). |
| One full recall on the first day is enough | Extra repetitions on day one stop mattering once there are spaced relearning days (Rawson & Dunlosky 2011, 2022; Vaughn et al. 2016). |
| Ready after later days without help | In one language study, learners with two error-free sessions kept what they had learned two weeks later (Serfaty & Serrano 2024). |
| Exact details are checked separately | Details of a story are forgotten faster than its gist (*Memory & Cognition*, 2022). |
| Only the missed parts are shown afterwards | Rereading the whole text feels like learning and is not (Roediger & Karpicke 2006). |
| The AI marks each part, and you can overrule it | People overrate their own recall; checking one idea at a time fixes that (Dunlosky & Rawson 2012). Speech recognition and the AI can both be wrong. |

Almost none of this research is on one-minute spoken answers. The intervals, the
pass mark and the number of follow-ups are choices, not findings.

## The call

**Starting.** "Practise from memory" on the General Q&A page. Up to 4 answers:
what is due first, then new ones; when that is fewer than 3, the weakest others
join early. Answers about the same story are kept apart. New and rewritten
answers are shown to read once; the rest go straight in.

**Parts.** `qa-recall-plan` splits an answer into parts made of its own
sentences, each with a cue, a broad question and its exact details, and writes
three other wordings of the question. It runs once per answer, and again when
the answer changes.

**The interviewer.** The normal live interviewer with its own run rules
(`recallRunLines`): at most three follow-ups per question, broad first, then
naming the subject but never the content. A wrong detail is asked about once,
neutrally. No praise, no coaching. If you cannot start, it gives you time or a
place to start. Pauses are waited for longer than in a mock interview, and nobody
cuts in. The plan is made in code, with one interviewer, no screens, no coding
pad and no job. It is not counted as a mock interview.

**The wand.** `qa-recall-wand` writes the whole answer, the rest of it, or the
part a follow-up asks for, from the saved answer only.

**The review.** `qa-recall-review` marks each part. Code checks its reply
against the transcript, and code, not the AI, marks a part that the wand said.

| Mark | Meaning |
| --- | --- |
| You said it | The idea came across before anyone asked for it, in any words |
| Partly | Its main point was missing |
| Needed a reminder | Said after a follow-up or a nudge |
| The wand said it | Never counts as remembered |
| Never said | |

"I did say this" and "I had it right" overrule a mark, and can be undone. "Retry
what I missed" starts a new interview with only those questions. It goes straight
in: the feedback page has just shown the missing lines, so there is no cues step.

## Progress (`electron/recall/schedule.js`)

- *Pass*: every part said without help, at most one in three only partly, no
  wrong detail left.
- *Miss*: more than half the parts not said without help.
- *Close*: anything else.

| Level | Reached by | Asked again after |
| --- | --- | --- |
| 1 | a pass | 1 day |
| 2 | a pass on a later day | 2 days |
| 3, ready for a mock interview | a pass on another later day, spoken, in other words | 4 days |
| 4, ready | a pass again | 7 days |

A level goes up only when the answer is due. A miss drops it one level, never
below 1, and any attempt that needed help takes "ready" away. Ready also needs
every part said in full. On a later day the question comes in other words. A
rewritten answer (other numbers, or over a tenth of its words) is due at once and
is not ready. A review run again later counts for the day of its call.
How you spoke never changes a level. A question that was not reached or not
answered changes nothing.

## Where things live

| | |
| --- | --- |
| Levels and what to ask next | `electron/recall/schedule.js` |
| Splitting an answer | `electron/recall/plan.js` |
| Interviewer rules, call plan, timings, wand | `electron/recall/interviewer.js` |
| Marking | `electron/recall/review.js` |
| Progress file | `interview-helper-qa/recall.json` (`electron/recall/store.js`) |
| Loading, finishing, overruling, channels | `electron/recall/service.js` |
| Start | `src/interview-app/RecallStart.jsx` |
| Feedback page | `src/practice-call/RecallFeedback.jsx` |
| Tests | `scripts/tests/recall-practice.js`, and the call, window and render suites |

`electron/practiceCall/callService.js` takes all of it as `deps.recall`, off
unless `electron/interviewApp/main.js` passes it in. Recall calls are stored like
other calls, under the id `general-qa-recall`.

## Checked and not checked (2026-12-23)

The plan, wand, review and interviewer were each run live on real answers with a
made-up candidate, in text (results in `docs/ai-model-selection.md`). In four
such interviews the interviewer never gave away a part or said it knew the
answers. No spoken interview has been held yet, so the pause timings are
untested. The review is a little generous with half-said parts.
