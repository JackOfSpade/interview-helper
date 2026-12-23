/** Pure helpers for the feedback of a recall interview. */
export const isRecall = feedback => feedback?.kind === 'recall' && Array.isArray(feedback.questions);
export const recallQuestionAt = (feedback, turnIndex) => feedback.questions.findIndex(question => question.reached && question.turn === turnIndex);
export const needsWork = question => question.parts.some(part => part.result !== 'self') || question.wrong.some(item => !item.dismissed);
