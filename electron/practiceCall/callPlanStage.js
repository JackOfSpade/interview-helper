// The plan of a call: what the planner is asked, what the call takes from its answer, the pictures for its screens,
// and the interviews kept to be held again.
import path from 'node:path';
import { plannedMinutesOf, poolOf, targetMinutesOf } from './planFacts.js';

// Nobody arrives later than this share of the planned minutes, and a late arrival is at least this long into the call
// (or half the latest allowed, on a very short plan).
const LATE_JOIN_LATEST_SHARE = 0.25;
const LATE_JOIN_MIN_MS = 30000;
// A panel call: up to four colleagues beside the lead. Whether each joins late, like a person a few
// minutes behind a meeting, and when, is the plan's own choice (the planner writes it per colleague).
const COLLEAGUE_IDS = Object.freeze(['B', 'C', 'D', 'E']);
const PLANNING_NOTICE = Object.freeze({ code: 'planning', message: 'Planning the interview' });
const PLAN_FAILED_MESSAGE = 'The interview could not be planned. Try starting the call again.';
// How many of the newest calls' people the planner is told not to name anyone after.
const RECENT_NAME_CALLS = 12;

export function initialsOf(name) {
  return String(name || '').trim().split(/\s+/u).slice(0, 2).map(part => part[0] || '').join('').toUpperCase() || '?';
}
/** What the planner is told about one drawn voice. */
export function voiceView(voice) {
  // A voice has no name of its own: the planner writes the person's.
  return { key: voice.key, gender: voice.gender, age: voice.age, accent: voice.accent, description: voice.description, ...(voice.nameStart ? { nameStart: voice.nameStart } : {}) };
}

export function createCallPlanStage({ deps, resolve, getState, getCall, clock, fs, store, savedInterviews, dbg, warn, note, mark, fail, setSetupStep, visualView }) {
  /** The interviewers of the newest calls, newest first: the planner names nobody after them. Empty when unreadable. */
  async function recentInterviewerNames() {
    try {
      // A call id starts with its start time in base 36, so the ids sort by time.
      const ids = ((await store.knownCallIds?.()) ?? []).slice().sort().reverse().slice(0, RECENT_NAME_CALLS);
      const names = new Map();
      const records = await Promise.all(ids.map(callId => Promise.resolve(store.readRecord?.(callId)).catch(() => null)));
      for (const record of records) {
        for (const person of [record?.persona, ...(Array.isArray(record?.panel) ? record.panel : [])]) {
          const name = String(person?.name ?? '').replace(/\s+/gu, ' ').trim();
          if (name && !names.has(name.toLowerCase())) names.set(name.toLowerCase(), name);
        }
      }
      return [...names.values()];
    } catch { return []; }
  }

  /**
   * The careful planning step: one structured call that decides the cast, the questions, their order
   * and timing, the probes and the prepared problems from the voices just drawn. It returns the
   * validated result, or null after failing the call (nothing rings, no session is started).
   */
  async function planInterview(self, { drawnVoices, candidateOptions = [] }) {
    self.planAbort = new AbortController();
    getState().notice = { ...PLANNING_NOTICE };
    setSetupStep('plan');
    let attemptsSeen = 0;
    const startedAt = clock.now();
    let result;
    try {
      const planCall = await resolve('planCall');
      // Without a text call the planner itself fails, which fails the call start.
      const text = typeof deps.planText === 'function' ? deps.planText
        : typeof deps.callText === 'function' ? request => deps.callText({ ...request, task: 'practice-plan', claudeStage: 'practice-call-plan' }) : null;
      result = await planCall({
        callText: text, brief: self.promptBrief,
        pool: poolOf(self.plan),
        earlierOwnQuestions: self.earlierOwnQuestions || [],
        application: self.application,
        voices: drawnVoices.map(voiceView),
        ...(candidateOptions.length ? { candidateVoices: candidateOptions.map(item => ({ key: item.key, gender: item.gender, age: item.voice.age, accent: item.voice.accent, description: item.description })) } : {}),
        steering: self.steering,
        ...(self.candidateName ? { candidateName: self.candidateName } : {}),
        recentNames: await recentInterviewerNames(),
        signal: self.planAbort.signal, logger: deps.logger,
        // The first attempt is the step itself, already set above (it was logged twice).
        onAttempt: attempt => { attemptsSeen += 1; if (attemptsSeen > 1 && getCall() === self && !self.finished && getState().phase === 'precheck') setSetupStep('plan', Number(attempt) || 1); },
      });
      if (!result?.plan || typeof result.plan !== 'object') throw new Error('the planner returned no plan');
    } catch (error) {
      // A call hung up or replaced while planning is already torn down; its reason is not a plan failure.
      if (getCall() !== self || self.finished) return null;
      getState().notice = null;
      if (Array.isArray(error?.attempts)) note(`plan attempts ${JSON.stringify(error.attempts.map(item => item?.problems ?? []))}`);
      fail('plan-failed', { userMessage: PLAN_FAILED_MESSAGE }, error);
      return null;
    }
    if (getCall() !== self || self.finished) return null;
    getState().notice = null;
    const attempts = Array.isArray(result.attempts) ? result.attempts : [];
    const ms = Number.isFinite(result.ms) ? Math.round(result.ms) : Math.round(clock.now() - startedAt);
    const plan = result.plan;
    dbg('plan-attempts', { failed: attempts });
    dbg('plan-full', { plan }); // the whole plan: probes, solutions and screens can be checked from the log alone
    note(`plan ${JSON.stringify({
      ms, failedAttempts: attempts.length, kind: plan.interviewKind, callMinutes: plan.callMinutes, wrapUpMinutes: plan.wrapUpMinutes, lead: { voice: plan.lead?.voice, name: plan.lead?.name, role: plan.lead?.role },
      // The one question that is not from the pool, as the planner wrote it.
      unprepared: (plan.questions || []).filter(question => question.number === 0).map(question => ({ text: question.text, askedBy: question.askedBy, minutes: question.minutes })),
      panel: (plan.panel || []).map(member => ({ voice: member.voice, name: member.name, role: member.role, joins: member.joins, joinMinutes: member.joinMinutes })),
      questions: (plan.questions || []).map(question => ({ number: question.number, askedBy: question.askedBy, minutes: question.minutes })),
      problems: (plan.problems || []).map(problem => problem.ref),
    })}`);
    return { plan, attempts, ms };
  }

  /**
   * Everything the call is made of, taken from the plan: the lead (a drawn voice, id A), the
   * colleagues (ids B, C, ... in plan order), their rooms and voice settings, the picked questions
   * and the prepared problems. Returns null after failing the call when the plan names a voice that
   * was not drawn.
   */
  async function settlePlan(self, { planned, drawnVoices, tools, voiceFactory, tier, temperament, joinDraws = null }) {
    const { plan } = planned;
    try {
      const { VOICE_STABILITY } = await resolve('dialogueVoice');
      // The planner's own number when it is usable, else the measured default.
      const stabilityOr = value => (Number.isFinite(value) ? value : VOICE_STABILITY);
      const byKey = new Map(drawnVoices.map(voice => [voice.key, voice]));
      const leadVoice = byKey.get(plan.lead.voice);
      if (!leadVoice) throw new Error(`the plan names a voice that was not drawn: ${plan.lead.voice}`);
      const leadStability = Number.isFinite(plan.lead.stability) ? plan.lead.stability : null;
      const leadRoom = Number.isFinite(plan.lead.room) ? plan.lead.room : null;
      tools.setAmount(leadVoice.voiceId, leadRoom);
      // The planner writes each person's name; the voice's own is only there on an interview kept from before it did.
      const nameOf = (person, voice) => String(person?.name ?? '').replace(/\s+/gu, ' ').trim() || String(voice?.name ?? '').trim() || String(voice?.persona?.name ?? '').trim();
      const leadName = nameOf(plan.lead, leadVoice);
      if (!leadName) throw new Error('the plan gives the lead no name');
      const persona = {
        ...leadVoice.persona,
        name: leadName, initials: initialsOf(leadName),
        role: String(plan.lead.role ?? '').trim(),
        // How this person interrupts a long answer (the planner's text), for the watcher and the diagnosis in call.json.
        interrupting: String(plan.lead.interrupting ?? '').trim(),
        // A temperament the request or brief fixed still wins over the planner's, which is its own words (an interview
        // kept from before may hold one of three single words, printed as they are).
        temperament: temperament ?? String(plan.lead.temperament ?? '').replace(/\s+/gu, ' ').trim(),
        temperamentFrom: temperament ? 'request' : 'plan',
        stability: stabilityOr(leadStability), stabilityFrom: leadStability === null ? 'fallback' : 'plan',
        room: tools.roomOf(leadVoice.voiceId),
        ...(leadRoom === null ? {} : { roomAmount: leadRoom }),
      };
      const factory = voiceFactory({ key: self.key, voiceId: persona.voiceId, tier, stability: persona.stability });
      // Lateness fits the call. In a five-minute screen (call-mwsvsqmu, 2026-11-23) the colleague who owned the only
      // exercise was drawn to join at 2:52, so the lead filled three minutes and the exercise got two of its four.
      // Whoever asks the plan's first question is there from the start, and nobody arrives later than a quarter of
      // the way through the planned questions, whatever the plan says.
      const planQuestions = Array.isArray(plan.questions) ? plan.questions : [];
      const plannedMs = plannedMinutesOf(plan) * 60000;
      const lateMaxMs = plannedMs > 0 ? plannedMs * LATE_JOIN_LATEST_SHARE : Infinity;
      const lateMinMs = Math.min(LATE_JOIN_MIN_MS, lateMaxMs / 2); // a short plan still has a spread
      const panel = (Array.isArray(plan.panel) ? plan.panel : []).slice(0, COLLEAGUE_IDS.length).map((member, at) => {
        const voice = byKey.get(member.voice);
        if (!voice) throw new Error(`the plan names a voice that was not drawn: ${member.voice}`);
        // Each colleague's lateness is the planner's choice (member.joins and member.joinMinutes). An interview held
        // again brings the draws it was first held with, so everyone joins as they did the first time; one kept from
        // before the planner chose has such draws and no choice in its plan, and one with neither starts together.
        const saved = joinDraws?.[at];
        const asksFirst = planQuestions[0]?.askedBy === member.voice;
        const wantsLate = member.joins === 'late' && Number.isFinite(Number(member.joinMinutes));
        const joins = saved ? (saved.joins === 'late' ? 'late' : 'start') : wantsLate && !asksFirst ? 'late' : 'start';
        const savedDelay = saved && Number.isFinite(saved.joinDelayMs) ? Math.round(saved.joinDelayMs) : null;
        // A saved late draw with no usable delay (a damaged record) and a plan with no minute for it joins as early as
        // anyone may, never at a time that is not a number.
        const wantedMs = Number.isFinite(Number(member.joinMinutes)) ? Number(member.joinMinutes) * 60000 : lateMinMs;
        const joinDelayMs = savedDelay ?? (joins === 'late' ? Math.round(Math.min(lateMaxMs, Math.max(lateMinMs, wantedMs))) : 0);
        const roomAmount = Number.isFinite(member.room) ? member.room : null;
        tools.setAmount(voice.voiceId, roomAmount);
        const stability = stabilityOr(member.stability);
        return {
          ...(roomAmount === null ? {} : { roomAmount }),
          id: COLLEAGUE_IDS[at], key: member.voice, name: nameOf(member, voice), role: String(member.role ?? ''), focus: String(member.focus ?? ''), interrupting: String(member.interrupting ?? '').trim(), joins,
          voice: voice.persona.voice, voiceId: voice.voiceId, room: tools.roomOf(voice.voiceId) ?? voice.persona.room ?? null, stability, joinDelayMs,
          factory: voiceFactory({ key: self.key, voiceId: voice.voiceId, tier, stability }),
          joined: joins !== 'late', joinedAtMs: joins === 'late' ? null : 0,
        };
      });
      const unnamed = panel.find(entry => !entry.name);
      if (unnamed) throw new Error(`the plan gives the colleague on ${unnamed.key} no name`);
      const idByKey = new Map([[plan.lead.voice, 'A'], ...panel.map(entry => [entry.key, entry.id])]);
      const nameByKey = new Map([[plan.lead.voice, persona.name], ...panel.map(entry => [entry.key, entry.name])]);
      self.settledPlan = plan;
      return {
        persona, factory, panel,
        picked: (plan.questions || []).map(question => question.number).filter(number => number >= 1),
        joinDraws: panel.map(entry => ({ joins: entry.joins, joinDelayMs: entry.joinDelayMs })),
        // The plan question each problem belongs to goes with it: showing it asks that question (see the engine).
        prepared: Object.fromEntries((plan.problems || []).map(problem => [problem.ref, { question: problem.question, parts: problem.parts.map(part => ({ title: part.title, content: part.content })) }])),
        setup: {
          plan,
          planAttempts: (planned.attempts || []).map(item => item?.problems).filter(problems => Array.isArray(problems) && problems.length),
          planMs: planned.ms,
          // A used voice is listed with the name the plan gave its person.
          voices: drawnVoices.map(voice => ({ ...voiceView(voice), ...(nameByKey.get(voice.key) || voice.name ? { name: nameByKey.get(voice.key) || voice.name } : {}), voiceId: voice.voiceId, used: idByKey.has(voice.key), id: idByKey.get(voice.key) ?? null })),
        },
      };
    } catch (error) {
      if (getCall() !== self || self.finished) return null;
      fail('plan-failed', { userMessage: PLAN_FAILED_MESSAGE }, error);
      return null;
    }
  }

  /**
   * Every visual the plan asked for (planner: `visual` on a screen part), or an empty map. Off unless the app
   * passes the two Claude calls in (`visualPickText`, `diagramText`), so the unit suites search and draw nothing.
   */
  async function prepareVisuals(self) {
    const parts = [];
    for (const problem of self.settledPlan?.problems || []) {
      (problem.parts || []).forEach((part, index) => {
        if (part.visual) parts.push({ id: `${problem.ref}.${index + 1}`, kind: part.visual.kind, search: part.visual.search, shows: part.visual.shows, screen: { title: part.title, content: part.content } });
      });
    }
    if (!parts.length || (typeof deps.visualPickText !== 'function' && typeof deps.diagramText !== 'function')) return new Map();
    try {
      self.visualsAbort = new AbortController();
      const makeVisuals = await resolve('visuals');
      return await makeVisuals({
        parts, fetch: deps.fetch ?? globalThis.fetch, clock, signal: self.visualsAbort.signal,
        // Parallel's image search, passed in by the app (free first, the owner's key while that is limited); without it, Commons alone.
        searchImages: typeof deps.imageSearch === 'function' ? deps.imageSearch : null,
        pickText: typeof deps.visualPickText === 'function' ? deps.visualPickText : null,
        diagramText: typeof deps.diagramText === 'function' ? deps.diagramText : null,
        onEvent: fields => dbg('visual', fields),
      });
    } catch (error) {
      warn(`[PracticeCall] visuals unavailable: ${error?.message || error}`);
      return new Map();
    }
  }

  /** The visuals made go on their screens (and to disk, for the replay); a screen whose visual failed keeps its text alone. */
  async function settleVisuals(self) {
    const made = self.visualsTask ? await self.visualsTask : new Map();
    self.visualsTask = null;
    // A call torn down meanwhile has had its folder cleared: nothing is written back into it.
    if (self.finished) return;
    self.visuals = made;
    for (const [id, visual] of made) {
      const dot = id.lastIndexOf('.');
      const part = self.prepared?.[id.slice(0, dot)]?.parts?.[Number(id.slice(dot + 1)) - 1];
      if (part) {
        part.visual = { id, kind: visual.kind };
        // The screen was written before the picture was found: its lead ties the two together, so the screen
        // reads as made around the picture. Only for a picture actually shown; a missing one leaves the text as it was.
        if (visual.lead && typeof part.content === 'string') part.content = `${visual.lead}\n\n${part.content}`.slice(0, 6000);
      }
      // A setup's visual is made once and stays up on every later part that shares it (visualFrom, from the planner).
      const shared = (self.settledPlan?.problems || []).find(problem => problem.ref === id.slice(0, dot));
      (shared?.parts || []).forEach((planned, index) => {
        const other = self.prepared?.[shared.ref]?.parts?.[index];
        if (!other || `${shared.ref}.${planned.visualFrom}` !== id) return;
        other.visual = { id, kind: visual.kind };
        if (visual.lead && typeof other.content === 'string') other.content = `${visual.lead}\n\n${other.content}`.slice(0, 6000);
      });
      const file = `${id.replace(/[^A-Za-z0-9._-]/gu, '_')}.${visual.kind === 'diagram' ? 'svg' : visual.mime === 'image/png' ? 'png' : visual.mime === 'image/webp' ? 'webp' : 'jpg'}`;
      visual.file = file;
      try {
        await fs.mkdir(path.join(self.dir, 'visuals'), { recursive: true });
        await fs.writeFile(path.join(self.dir, 'visuals', file), visual.data);
      } catch (error) { warn(`[PracticeCall] visual not saved for the replay: ${error?.code || error?.message || error}`); }
    }
    mark(self, 'screens', { visuals: made.size });
  }

  /**
   * A saved interview's setup for this call. The plan's question numbers are positions in the pool of the call it was
   * made for; today's pool may be ordered or counted differently, so each question is found again by its id and
   * wording. One no longer in the pool as it was (a removed card, or one edited since, whose probes and screens were
   * written for the old wording) joins this call's pool as it was, answer included.
   */
  function heldSetup(self) {
    const entry = self.repeat;
    const plan = JSON.parse(JSON.stringify(entry.planned.plan));
    const savedByNumber = new Map((entry.questions || []).map(question => [question.number, question]));
    const numberOf = new Map([[0, 0]]);
    const renumber = number => {
      if (!Number.isInteger(number) || number < 0) return number;
      if (numberOf.has(number)) return numberOf.get(number);
      const saved = savedByNumber.get(number);
      let at = saved ? self.plan.findIndex(item => item.id === saved.id && item.question === saved.question) : -1;
      if (at < 0 && saved) {
        self.plan.push({ id: saved.id, question: String(saved.question ?? ''), answer: String(saved.answer ?? ''), timesAsked: 0, scope: saved.scope === 'foundation' ? 'foundation' : 'company', ...(saved.topic ? { topic: true } : {}) });
        at = self.plan.length - 1;
      }
      const next = at < 0 ? number : at + 1;
      numberOf.set(number, next);
      return next;
    };
    for (const question of plan.questions || []) question.number = renumber(question.number);
    for (const problem of plan.problems || []) problem.question = renumber(problem.question);
    return {
      drawnVoices: entry.drawnVoices,
      candidateVoiceIds: entry.candidateVoiceIds ?? null,
      targetMinutes: Array.isArray(entry.targetMinutes) ? entry.targetMinutes : deps.targetMinutes ?? targetMinutesOf(plan),
      planned: { plan, attempts: [], ms: 0 },
      joinDraws: Array.isArray(entry.joinDraws) ? entry.joinDraws : null,
    };
  }

  /** A saved interview's pictures and diagrams, as prepareVisuals makes them. */
  function heldVisuals(entry) {
    const made = new Map();
    for (const { id, file: _file, data, ...visual } of entry.visuals || []) {
      if (typeof id === 'string' && data?.length && (visual.kind === 'picture' || visual.kind === 'diagram')) made.set(id, { ...visual, data });
    }
    return made;
  }

  /** Whether a saved interview can be held for this call: one for this job and company, with a lead the plan names among its voices. */
  function usableSaved(entry, countsKey) {
    const plan = entry?.planned?.plan;
    if (!entry || entry.key !== countsKey || !plan || typeof plan !== 'object' || !Array.isArray(entry.drawnVoices)) return false;
    const keys = new Set(entry.drawnVoices.filter(voice => voice && typeof voice.voiceId === 'string' && voice.voiceId && voice.persona).map(voice => voice.key));
    return keys.has(plan.lead?.voice) && (Array.isArray(plan.panel) ? plan.panel : []).every(member => keys.has(member?.voice));
  }

  /**
   * The call was answered: the interview it was made from is kept so it can be held again (savedInterviews.js),
   * or, when it was one held again, it moves to the front of the queue. Best effort; never holds up the call.
   */
  function keepInterview(self) {
    if (self.recall) return;
    if (self.repeat) {
      savedInterviews.touch(self.repeat.id, self.candidateVoicesRedrawn ? { candidateVoiceIds: self.candidateVoiceIds } : {}).catch(error => warn(`[PracticeCall] saved interview not updated: ${error?.code || error?.message || error}`));
      return;
    }
    if (!self.settledPlan || !Array.isArray(self.drawnVoices) || !self.countsKey) return;
    const plan = self.settledPlan;
    const numbers = new Set([...(plan.questions || []).map(question => question.number), ...(plan.problems || []).map(problem => problem.question)].filter(number => Number.isInteger(number) && number >= 1));
    const questions = [...numbers].map(number => {
      const item = self.plan?.[number - 1];
      return item ? { number, id: item.id, question: item.question, answer: item.answer, scope: item.scope, ...(item.topic ? { topic: true } : {}) } : null;
    }).filter(Boolean);
    const visuals = [...(self.visuals || new Map())].filter(([, visual]) => visual?.file && visual.data?.length).map(([id, visual]) => ({
      id, file: visual.file, data: visual.data, kind: visual.kind, mime: visual.mime, description: visual.description || '',
      ...(visual.credit ? { credit: visual.credit } : {}), ...(visual.source ? { source: visual.source } : {}), ...(visual.lead ? { lead: visual.lead } : {}),
      ...(typeof visual.svg === 'string' ? { svg: visual.svg } : {}),
      ...(Number.isFinite(visual.width) ? { width: visual.width } : {}), ...(Number.isFinite(visual.height) ? { height: visual.height } : {}),
    }));
    const entry = {
      key: self.countsKey, nodeId: self.args?.nodeId ?? null,
      company: String(self.brief?.role?.company || ''), role: String(self.brief?.role?.title || ''),
      steering: self.steering || '', targetMinutes: self.targetMinutes,
      planned: { plan, ms: self.plannedMs ?? null },
      drawnVoices: self.drawnVoices, joinDraws: self.joinDraws ?? [], candidateVoiceIds: self.candidateVoiceIds ?? null,
      questions, fromCallId: self.callId,
    };
    savedInterviews.save(entry, visuals).then(
      id => { self.savedInterviewId = id; dbg('interview-saved', { savedInterviewId: id, visuals: visuals.length }); },
      error => warn(`[PracticeCall] interview not saved for holding again: ${error?.code || error?.message || error}`),
    );
  }

  /** The plan as the interviewer prompts read it: voice keys mapped to call ids and names, a colleague who cannot speak left out. */
  function callPlanOf(self) {
    const plan = self.settledPlan;
    const idByKey = new Map([[plan.lead.voice, 'A'], ...(self.panel || []).map(entry => [entry.key, entry.id])]);
    return {
      interviewKind: plan.interviewKind,
      // The lead first (id A), then each colleague still on the plan's cast.
      people: [
        { id: 'A', name: self.persona.name, role: self.persona.role, focus: '', temperament: self.persona.temperament, manner: plan.lead.manner ?? '', interrupting: self.persona.interrupting ?? plan.lead.interrupting ?? '', quiet: String(plan.lead.quiet ?? '').trim(), voice: self.persona.voice },
        ...(self.panel || []).map(entry => ({
          id: entry.id, name: entry.name, role: entry.role, focus: entry.focus,
          manner: (plan.panel || []).find(member => member.voice === entry.key)?.manner ?? '',
          interrupting: entry.interrupting ?? (plan.panel || []).find(member => member.voice === entry.key)?.interrupting ?? '',
          joins: entry.joins, ...(entry.joined && entry.joins === 'late' ? { joined: true } : {}), voice: entry.voice,
        })),
      ],
      // Questions of a colleague who dropped out go to the lead. Number 0 is the one question that
      // is not from the pool and carries its own text.
      questions: (plan.questions || []).map(question => ({
        number: question.number, ...(question.number === 0 ? { text: String(question.text ?? '') } : {}),
        askedBy: idByKey.get(question.askedBy) ?? 'A', minutes: question.minutes, probes: [...(question.probes || [])],
      })),
      // A part's visual is what was actually made (kind and what it shows), never the planner's request.
      problems: (plan.problems || []).map(problem => ({
        ...problem,
        parts: problem.parts.map((part, index) => {
          const made = visualView(self, `${problem.ref}.${part.visualFrom || index + 1}`);
          // The text as it is shown: a picture's lead sentence sits above it (settleVisuals).
          const shown = self.prepared?.[problem.ref]?.parts?.[index]?.content;
          return { title: part.title, content: typeof shown === 'string' ? shown : part.content, ...(made ? { visual: { kind: made.kind, description: made.description } } : {}) };
        }),
        edgeCases: [...(problem.edgeCases || [])], hints: [...(problem.hints || [])],
      })),
    };
  }

  /** The one question that is not from the pool, with whoever asks it now (a colleague who dropped out hands it to the lead). */
  function unpreparedOf(self) {
    if (!self.settledPlan) return null;
    const found = callPlanOf(self).questions.find(question => question.number === 0);
    return found ? { text: found.text, askedBy: found.askedBy } : null;
  }

  return { planInterview, settlePlan, prepareVisuals, settleVisuals, heldSetup, heldVisuals, usableSaved, keepInterview, callPlanOf, unpreparedOf };
}
