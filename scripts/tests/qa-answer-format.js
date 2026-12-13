import { assert } from './testHelpers.js';
import { continueList, parseAnswer, parseInline, toggleList, wrapInline } from '../../src/components/answerFormat.js';

const same = (actual, expected, label) => assert(JSON.stringify(actual) === JSON.stringify(expected), `${label}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`);
const edit = (value, selectionStart, selectionEnd) => ({ value, selectionStart, selectionEnd });

export default [
  {
    name: 'qa answer format: parseAnswer splits paragraphs, bullet lists and numbered lists and keeps single line breaks',
    run() {
      same(parseAnswer('Hello\nworld\n\n\n• a\n- b\n* c\n\n1. x\n12. y'), [
        { type: 'paragraph', lines: ['Hello', 'world'] },
        { type: 'bullets', items: ['a', 'b', 'c'] },
        { type: 'numbers', items: ['x', 'y'] },
      ], 'mixed blocks');
      same(parseAnswer('• a\n1. b\n• c'), [{ type: 'bullets', items: ['a'] }, { type: 'numbers', items: ['b'] }, { type: 'bullets', items: ['c'] }], 'a change of list kind starts a new block');
      same(parseAnswer('intro\n• a'), [{ type: 'paragraph', lines: ['intro'] }, { type: 'bullets', items: ['a'] }], 'a list right after a paragraph line is its own block');
      same(parseAnswer('- old\n* old star'), [{ type: 'bullets', items: ['old', 'old star'] }], 'legacy dash and star markers remain supported');
      same(parseAnswer(''), [], 'empty text has no blocks');
      same(parseAnswer('-no space\n1.no space'), [{ type: 'paragraph', lines: ['-no space', '1.no space'] }], 'a marker needs a following space');
      same(parseAnswer('<script>x</script>\n<b>y</b>'), [{ type: 'paragraph', lines: ['<script>x</script>', '<b>y</b>'] }], 'HTML is kept as plain text');
    },
  },
  {
    name: 'qa answer format: parseInline reads bold and italic spans and leaves unclosed markers and HTML alone',
    run() {
      same(parseInline('a **b** and *c*'), [{ text: 'a ' }, { text: 'b', bold: true }, { text: ' and ' }, { text: 'c', italic: true }], 'bold and italic');
      same(parseInline('plain'), [{ text: 'plain' }], 'plain text is one span');
      same(parseInline('**open and *'), [{ text: '**open and *' }], 'unclosed markers stay literal');
      same(parseInline('<b>hi</b> **x**'), [{ text: '<b>hi</b> ' }, { text: 'x', bold: true }], 'HTML is not interpreted');
      same(parseInline(''), [], 'empty text has no spans');
    },
  },
  {
    name: 'qa answer format: toggleList sets, removes and switches list prefixes and renumbers across the touched lines',
    run() {
      same(toggleList('one\ntwo', 1, 1, 'bullets'), edit('• one\ntwo', 3, 3), 'a caret line becomes a bullet');
      same(toggleList('bullets')('', 0, 0), edit('• ', 2, 2), 'an empty line gets a prefix and the caret follows it');
      same(toggleList('numbers')('a\nb\nc', 0, 5), edit('1. a\n2. b\n3. c', 3, 14), 'several lines are numbered 1..n');
      same(toggleList('• a\n• b', 0, 7, 'bullets'), edit('a\nb', 0, 3), 'all lines already bulleted: the prefix is removed');
      same(toggleList('• a\n• b', 0, 7, 'numbers'), edit('1. a\n2. b', 0, 9), 'bullets switch to numbers');
      same(toggleList('1. a\n2. b', 0, 9, 'bullets'), edit('• a\n• b', 0, 7), 'numbers switch to bullets');
      same(toggleList('• a\nb', 0, 5, 'bullets'), edit('• a\n• b', 0, 7), 'a partly bulleted selection sets the missing prefixes');
      same(toggleList('x\n\ny', 0, 4, 'numbers'), edit('1. x\n\n2. y', 3, 10), 'empty lines are skipped and do not use a number');
      same(toggleList('keep\nthis\nthat', 5, 6, 'bullets').value, 'keep\n• this\nthat', 'only the touched line changes');
    },
  },
  {
    name: 'qa answer format: wrapInline wraps, inserts a pair at the caret and unwraps',
    run() {
      same(wrapInline('hello world', 0, 5, '**'), edit('**hello** world', 2, 7), 'the selection is wrapped and stays selected');
      same(wrapInline('ab', 1, 1, '*'), edit('a**b', 2, 2), 'no selection inserts a pair with the caret between');
      same(wrapInline('**hi**', 0, 6, '**'), edit('hi', 0, 2), 'a selection that includes its markers is unwrapped');
      same(wrapInline('**hi**', 2, 4, '**'), edit('hi', 0, 2), 'a selection inside markers is unwrapped');
      same(wrapInline('*')('hi', 0, 2), edit('*hi*', 1, 3), 'the marker can be given first');
      same(wrapInline('**hi**', 2, 4, '*'), edit('***hi***', 3, 5), 'italic over bold wraps rather than unwrapping the bold');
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
