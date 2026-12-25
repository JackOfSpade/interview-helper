# Recall practice (rehearsals): learning the saved answers

The stage between "I just finished writing this answer" and a mock interview.
Built 2026-12-23 at the owner's request, from two deep-research reports, a
follow-up search and a design talk with the owner. On 2026-12-24, again at the
owner's request, it moved from a button on the General Q&A page to **New
rehearsal** in the sidebar, with a page of its own, and any interview's own
questions can be asked as well.

## The answer is the plan, the event is what you picture (2026-12-25, owner's decision)

Someone who talks about their own past pictures the thing, not a text about it.
Someone who learns a script or key points ends up picturing the page. So the
saved answer settles *what* to say, and the person learns it by replaying what
happened and describing that, in any words, side stories included.

- **A new answer is read once and put away.** Then a screen with no text of the
  answer gives untimed room to replay the event, and says to know the point and
  the ending. An answer that is not about an event ("Why this company?") asks for
  the real things behind it instead. The exact details are listed while reading,
  since a scene does not carry numbers.
- **An answer that mostly went missing gets the same replay**, with the answer a
  click away. The list of cues shown before is gone.
- **Only the essential parts count**: the point, what the person did, how it
  ended. A side detail may be left out, and a side story they come back from is
  no fault.
- **Feedback asks before it tells.** A part that was missed shows a question that
  leads back to the moment; the text of that part opens on a click.
- **The person decides what stays in the script**, by reviewing it themselves.
  Nothing is cut, marked or warned about.
- The AI makes no pictures of the event: they would show its guess.
- There are no key points. Rehearsals never used them, and they were removed from
  Q&A on 2026-12-25: a card of cues cannot be there in the interview.

**What supports it.** Two deep-research reports were checked at their sources on
2026-12-25. No study tested this method for interview answers. Nearest: students
who prepared a spoken interview with images they chose were rated above those with
keywords (186 students, *Anxiety, Stress, & Coping* 2026; the size of the effect
was not read, and time spent may explain part of it); retelling one's own memories
as a scene brought out more detail and a steadier telling (12 people, Nadel et al.
2007, accuracy not checked). Against: guided picturing of a video seen two days
before did a little worse than no help (Dando et al. 2023). Not supported, so do
not cite: that a script hides other memories of the same event, or that recalling
first protects against errors read later. Treat this as a design to be judged by
use, and easy to skip.

## The design in one paragraph

It is an interview in the same call window as a mock interview, with one
difference: it holds only the questions you picked. The interviewer greets you,
asks the whole question and you answer all of it, uninterrupted. It acknowledges
the answer, and after the last one it ends the call. It asks nothing about what
you left out. Only the feedback page, which then opens by itself, says what you
remembered and what you never said, and then how you spoke. Answers come back on later days, in other words, until you give them with
no help.

## What the owner decided

- **Targeted practice (2026-12-25)**: greeting, the picked questions, a short
  acknowledgement, and an abrupt end. This replaced the follow-up questions about
  left-out parts, which led a one-question rehearsal away from its question.
- **The interviewer is from a made-up company**, and no job title is named: one
  question does not say which role it is for.
- There is **no hint button**, and no follow-up questions; kept on 2026-12-25 though both reports suggested them.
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
| A new answer is read once first; one that mostly went missing has its text a click away | Recall that mostly fails teaches little unless the answer follows (Rowland 2014). |
| One full recall on the first day is enough | Extra repetitions on day one stop mattering once there are spaced relearning days (Rawson & Dunlosky 2011, 2022; Vaughn et al. 2016). |
| Ready after later days without help | In one language study, learners with two error-free sessions kept what they had learned two weeks later (Serfaty & Serrano 2024). |
| Exact details are checked separately | Details of a story are forgotten faster than its gist (*Memory & Cognition*, 2022). |
| Only the missed parts are shown afterwards | Rereading the whole text feels like learning and is not (Roediger & Karpicke 2006). |
| The AI marks each part, and you can overrule it | People overrate their own recall; checking one idea at a time fixes that (Dunlosky & Rawson 2012). Speech recognition and the AI can both be wrong. |

Almost none of this research is on one-minute spoken answers. The intervals and
the pass mark are choices, not findings.

## The call

**Starting.** "New rehearsal", under "New interview" in the sidebar, adds an
entry of its own to the list, under "Rehearsals". Its page has two panels:

- *Questions*: General Q&A and each interview's Q&A as sets that open and close,
  with a box per question, a search from 8 questions on, and where each answer
  stands (To learn, Due, Back on a day, Ready). Questions without an answer and
  technical topics cannot be picked: there is nothing to recall.
- *This rehearsal*: Start, the picked questions, and the earlier calls of this
  rehearsal with their feedback. It appears with the first pick.

Any mix of up to 8 questions, which is what one review can mark. "Pick for me"
picks up to 4: what is due first, then new ones; when that is fewer than 3, the
weakest others join early. A rehearsal is named after the sets it asks from
until it is given a name, and follows those interviews when they are renamed or
deleted. Answers about the same story are kept apart. New and
rewritten answers are read once and then replayed, one that mostly went missing is
replayed, and both can be skipped; the rest go straight in.

**The company.** `recallCompany` draws a made-up name and what that company does,
once per call, and the call is titled so. The one exception: when the questions or
their saved answers name the one real company they are about ("Why do you want to
work at Acme?"), the interviewer is from there, since anyone else could not ask.

**Parts.** `qa-recall-plan` splits an answer into parts made of its own
sentences, each with a cue, a broad question, its exact details and whether it is
essential, says whether the answer tells of an event, and writes three other
wordings of the question. Plans made before 2026-12-25 are made again on first use;
the progress stays. It runs once per answer, and again when
the answer changes.

**The interviewer.** The normal live interviewer with its own run rules
(`recallRunLines`): no question of its own, and the reply after the last answer
ends the call (`<end-call/>`), which then goes to its feedback without anyone
hanging up. It is given the subject of each part, never the text, to tell a pause
from the end. No praise, no coaching. If you say you are lost, it gives you time
or a place to start; it repeats a question when asked. Pauses are waited for longer than in a mock interview, and nobody
cuts in. The plan is made in code, with one interviewer, no screens, no coding
pad and no job listing. It is not counted as a mock interview.

**The wand.** `qa-recall-wand` writes the whole answer, or the rest of it when you
have begun, from the saved answer only.

**The review.** `qa-recall-review` marks each part. Code checks its reply
against the transcript, and code, not the AI, marks a part that the wand said.

| Mark | Meaning |
| --- | --- |
| You said it | The idea came across before anyone asked for it, in any words |
| Partly | Its main point was missing |
| Needed a reminder | Said after the interviewer gave a place to start |
| The wand said it | Never counts as remembered |
| Never said | |

"I did say this" and "I had it right" overrule a mark, and can be undone. "Retry
what I missed" starts a new interview with only those questions. It goes straight
in: the feedback page has just led back to what was missed.

## Progress (`electron/recall/schedule.js`)

Side details may be left out or half said. An exact detail said wrong counts
wherever it is.

- *Pass*: every essential part said without help, at most one in three only partly, no
  wrong detail left.
- *Miss*: more than half the essential parts not said without help.
- *Close*: anything else.

| Level | Reached by | Asked again after |
| --- | --- | --- |
| 1 | a pass | 1 day |
| 2 | a pass on a later day | 2 days |
| 3, ready for a mock interview | a pass on another later day, spoken, in other words | 4 days |
| 4, ready | a pass again | 7 days |

A level goes up only when the answer is due. A miss drops it one level, never
below 1, and any attempt that needed help takes "ready" away. Ready also needs
every essential part said in full. On a later day the question comes in other words. A
rewritten answer (other numbers, or over a tenth of its words) is due at once and
is not ready. A review run again later counts for the day of its call.
How you spoke never changes a level. A question that was not reached or not
answered changes nothing.

## Where things live

| | |
| --- | --- |
| The sets that can be asked, and how a job's cards are named | `electron/recall/sets.js` |
| Levels and what to ask next | `electron/recall/schedule.js` |
| Splitting an answer | `electron/recall/plan.js` |
| Interviewer rules, call plan, timings, wand | `electron/recall/interviewer.js` |
| Marking | `electron/recall/review.js` |
| Progress file | `interview-helper-qa/recall.json` (`electron/recall/store.js`) |
| Loading, finishing, overruling, channels | `electron/recall/service.js` |
| Page, start | `src/interview-app/RehearsalPanel.jsx`, `RehearsalStart.jsx`, `rehearsalModel.js` |
| The saved entry | a session with `kind: 'rehearsal'` (`sessions.js`, `sessionStore.js`) |
| Feedback page | `src/practice-call/RecallFeedback.jsx` |
| Tests | `scripts/tests/recall-practice.js`, `rehearsal-render.js`, and the call, window and render suites |

`electron/practiceCall/callService.js` takes all of it as `deps.recall`, off
unless `electron/interviewApp/main.js` passes it in. Recall calls are stored like
other calls, under the id of their rehearsal, and go when it is deleted; the
progress stays.

Progress belongs to the answer, not to the rehearsal, so two rehearsals with the
same question share it. A General card is filed under its own id. A job's card id
is unique only inside its set, so it is filed as `c-<set>-<card id>`; interviews
for one posting share a set and so its progress, which is deleted with the last
of them. Another question under an id that was used before starts from nothing.
A pick is kept with its question and answer key, so an edit to either keeps it
picked, while another question under its id does not come in its place; a retry
checks the same.

## Checked and not checked (2026-12-23)

The plan, wand, review and interviewer were each run live on real answers with a
made-up candidate, in text (results in `docs/ai-model-selection.md`). In four
such interviews the interviewer never gave away a part or said it knew the
answers. The rules without follow-ups were run live on 2026-12-25 in 18 short
text calls (full, thin, half-given and lost answers, silences, a repeat, a
question back, two questions): it asked nothing of its own and ended after the last answer. Only two short spoken rehearsals have been held, so the pause timings are
barely tested, and interviews of more than four questions are not. The review is a little generous with half-said parts.
The 2026-12-25 redesign was run live in text on 15 saved answers and 6 made-up
calls; the read and replay steps and the new feedback have only been render-tested,
and nobody has held a rehearsal with them yet.
