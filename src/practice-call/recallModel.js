/** Pure helpers for the feedback of a recall interview. */
export const isRecall = feedback => feedback?.kind === 'recall' && Array.isArray(feedback.questions);
export const recallQuestionAt = (feedback, turnIndex) => feedback.questions.findIndex(question => question.reached && question.turn === turnIndex);
/** A side detail may be left out. Feedback from before parts were told apart counts them all. */
export const essentialParts = parts => parts.filter(part => part.essential !== false);
export const needsWork = question => essentialParts(question.parts).some(part => part.result !== 'self') || question.wrong.some(item => !item.dismissed);
