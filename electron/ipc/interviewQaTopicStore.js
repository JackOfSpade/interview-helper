/** The posting's technical topics: loading, the person's edits, and the list a Prepare writes. */
import { MAX_TOMBSTONES, readStore, writeStore, recordUndo, recordPrepared, locked } from './interviewQaStorage.js';
import { normalizeQuestion, text, isAnsweredCard } from './interviewQaCardText.js';
import { section, MAX_TOPICS, MAX_TOPIC, topicKey, interviewQaTopicId, topicsOf, topicTombstonesOf } from './interviewQaProjection.js';

function cleanTopic(value) {
  const topic = typeof value === 'string' ? value.replace(/\s+/gu, ' ').trim() : '';
  if (!topic || !text(topic, MAX_TOPIC) || !topicKey(topic)) throw new Error('Write a topic of up to 160 characters.');
  return topic;
}

export async function loadInterviewQaTopics({ userDataPath, nodeId }) {
  return topicsOf(await readStore(userDataPath, 'company', nodeId));
}

export async function addInterviewQaTopic({ userDataPath, nodeId, text: value }) {
  const topic = cleanTopic(value);
  return locked(userDataPath, 'company', nodeId, async (historyKey) => {
    const store = await readStore(userDataPath, 'company', nodeId);
    const topics = topicsOf(store);
    const id = interviewQaTopicId(topic);
    if (topics.some(item => item.id === id)) throw new Error('That topic is already listed.');
    if (topics.length >= MAX_TOPICS) throw new Error('This list holds at most 40 topics. Delete one first.');
    recordUndo(historyKey, store, 'Add topic');
    store.topics = [...topics, { id, text: topic, author: 'user' }];
    // Adding a topic back by hand lifts an earlier deletion of it.
    store.topicTombstones = topicTombstonesOf(store).filter(item => item !== id);
    await writeStore(userDataPath, 'company', nodeId, store);
    return section(store, 'company', historyKey);
  });
}

export async function deleteInterviewQaTopic({ userDataPath, nodeId, topicId }) {
  return locked(userDataPath, 'company', nodeId, async (historyKey) => {
    const store = await readStore(userDataPath, 'company', nodeId);
    const topics = topicsOf(store);
    if (!topics.some(item => item.id === topicId)) throw new Error('That topic is no longer listed.');
    recordUndo(historyKey, store, 'Delete topic');
    store.topics = topics.filter(item => item.id !== topicId);
    store.topicTombstones = [...new Set([...topicTombstonesOf(store), topicId])].slice(-MAX_TOMBSTONES);
    await writeStore(userDataPath, 'company', nodeId, store);
    return section(store, 'company', historyKey);
  });
}

/** Deletes every topic of the posting in a single write. Like a single deletion, none of them is generated again. */
export async function clearInterviewQaTopics({ userDataPath, nodeId }) {
  return locked(userDataPath, 'company', nodeId, async (historyKey) => {
    const store = await readStore(userDataPath, 'company', nodeId);
    const removed = topicsOf(store).map(item => item.id);
    if (removed.length) {
      recordUndo(historyKey, store, 'Clear topics');
      store.clearedTopics = { topics: store.topics, tombstones: topicTombstonesOf(store) };
    }
    store.topics = [];
    store.topicTombstones = [...new Set([...topicTombstonesOf(store), ...removed])].slice(-MAX_TOMBSTONES);
    await writeStore(userDataPath, 'company', nodeId, store);
    return section(store, 'company', historyKey);
  });
}

/** Puts back the topics the last Clear all removed, while the list is still empty. */
export async function undoClearInterviewQaTopics({ userDataPath, nodeId }) {
  return locked(userDataPath, 'company', nodeId, async (historyKey) => {
    const store = await readStore(userDataPath, 'company', nodeId);
    const { topics, tombstones } = store.clearedTopics || {};
    if (topicsOf(store).length || !topics?.length) throw new Error('There is nothing to undo here any more.');
    recordUndo(historyKey, store, 'Undo clear topics');
    store.topics = topics;
    store.topicTombstones = Array.isArray(tombstones) ? tombstones : [];
    delete store.clearedTopics;
    await writeStore(userDataPath, 'company', nodeId, store);
    return section(store, 'company', historyKey);
  });
}

/**
 * Keeps the posting's topics in step with a Prepare.
 *
 * The topic list itself is written once per posting: after that the person's
 * additions and deletions are never undone. On every Prepare, a question card
 * that has no answer and came from the posting or from reported past interviews
 * is offered to `generate` too; one it marks technical becomes a topic and its
 * card is removed (and stays removed), because a technical question has no one
 * prepared answer. A card the person wrote or answered is never touched.
 *
 * `generate({ needList, questions })` resolves to `{ topics, technical }`, where
 * `technical` is `[{ question, topic }]` for the offered questions that are
 * technical; an array is read as `topics` alone. It is not called when there
 * is nothing to do.
 */
export async function fillInterviewQaTopics({ userDataPath, nodeId, generate }) {
  const convertible = card => !isAnsweredCard(card) && card.author !== 'user' && (card.origin === 'disclosed' || card.origin === 'posting');
  const before = await readStore(userDataPath, 'company', nodeId);
  const needList = !before.topicsGeneratedAt;
  const questions = before.cards.filter(convertible).map(card => card.question);
  if (!needList && !questions.length) return { generated: false, converted: 0, topics: topicsOf(before) };
  const reply = await generate({ needList, questions });
  const proposed = Array.isArray(reply) ? reply : Array.isArray(reply?.topics) ? reply.topics : [];
  const technical = Array.isArray(reply?.technical) ? reply.technical : [];
  return locked(userDataPath, 'company', nodeId, async (historyKey) => {
    const store = await readStore(userDataPath, 'company', nodeId);
    const replaced = structuredClone(store);
    const topics = topicsOf(store);
    const taken = new Set([...topics.map(item => item.id), ...topicTombstonesOf(store)]);
    const add = (value) => {
      let topic;
      try { topic = cleanTopic(value); } catch { return; }
      const id = interviewQaTopicId(topic);
      if (taken.has(id) || topics.length >= MAX_TOPICS) return;
      taken.add(id); topics.push({ id, text: topic, author: 'generated' });
    };
    const writeList = !store.topicsGeneratedAt;
    if (writeList) for (const value of proposed) add(value);
    let converted = 0;
    for (const item of technical) {
      const key = normalizeQuestion(item?.question);
      const index = key ? store.cards.findIndex(card => normalizeQuestion(card.question) === key) : -1;
      // Checked again inside the lock: an answer written meanwhile keeps its card.
      if (index < 0 || !convertible(store.cards[index])) continue;
      add(item.topic);
      store.cards.splice(index, 1);
      store.tombstones = [...new Set([...store.tombstones, key])].slice(-MAX_TOMBSTONES);
      converted += 1;
    }
    store.topics = topics;
    if (writeList) store.topicsGeneratedAt = new Date().toISOString();
    if (writeList || converted) {
      // Snapshots from before the list existed would otherwise take it away for good when undone to.
      recordPrepared(historyKey, replaced);
      await writeStore(userDataPath, 'company', nodeId, store);
    }
    return { generated: writeList, converted, topics };
  });
}

// ---------------------------------------------------------------- practice --
