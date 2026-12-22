import { assert } from './testHelpers.js';
import { continueList, toggleList } from '../../src/components/answerFormat.js';

const same = (actual, expected, label) => assert(JSON.stringify(actual) === JSON.stringify(expected), `${label}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`);
const edit = (value, selectionStart, selectionEnd) => ({ value, selectionStart, selectionEnd });

export default [
  {
    name: 'qa answer format: toggleList sets, removes and switches list prefixes and renumbers across the touched lines',
    run() {
      same(toggleList('one\ntwo', 1, 1, 'bullets'), edit('• one\ntwo', 3, 3), 'a caret line becomes a bullet');
      same(toggleList('', 0, 0, 'bullets'), edit('• ', 2, 2), 'an empty line gets a prefix and the caret follows it');
      same(toggleList('a\nb\nc', 0, 5, 'numbers'), edit('1. a\n2. b\n3. c', 3, 14), 'several lines are numbered 1..n');
      same(toggleList('• a\n• b', 0, 7, 'bullets'), edit('a\nb', 0, 3), 'all lines already bulleted: the prefix is removed');
      same(toggleList('• a\n• b', 0, 7, 'numbers'), edit('1. a\n2. b', 0, 9), 'bullets switch to numbers');
      same(toggleList('1. a\n2. b', 0, 9, 'bullets'), edit('• a\n• b', 0, 7), 'numbers switch to bullets');
      same(toggleList('• a\nb', 0, 5, 'bullets'), edit('• a\n• b', 0, 7), 'a partly bulleted selection sets the missing prefixes');
      same(toggleList('x\n\ny', 0, 4, 'numbers'), edit('1. x\n\n2. y', 3, 10), 'empty lines are skipped and do not use a number');
      same(toggleList('keep\nthis\nthat', 5, 6, 'bullets').value, 'keep\n• this\nthat', 'only the touched line changes');
    },
  },
  {
    name: 'qa answer format: continueList continues a bullet or number, ends the list on an empty item and ignores other lines',
    run() {
      same(continueList('• one', 5), edit('• one\n• ', 8, 8), 'a bullet continues');
      same(continueList('1. one\n2. two', 13), edit('1. one\n2. two\n3. ', 17, 17), 'a number increments');
      same(continueList('• ab', 3), edit('• a\n• b', 6, 6), 'Enter in the middle of an item splits it');
      same(continueList('• ', 2), edit('', 0, 0), 'an empty item ends the list');
      same(continueList('- legacy', 9), edit('- legacy\n- ', 11, 11), 'legacy dash bullets continue to work');
      same(continueList('a\n2. \nb', 5), edit('a\n\nb', 2, 2), 'an empty numbered item loses its prefix');
      assert(continueList('hello', 5) === null, 'a plain line returns null');
      assert(continueList('', 0) === null, 'an empty value returns null');
    },
  },
];
