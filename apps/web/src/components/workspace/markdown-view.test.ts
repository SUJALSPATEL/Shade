import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parseMarkdown } from './markdown-view';

test('ordered list parsing preserves the source numbering and indentation', () => {
  const [list] = parseMarkdown('7. Clause seven\n8. Clause eight\n  9. Nested clause');
  assert.equal(list?.kind, 'list');
  if (list?.kind !== 'list') return;
  assert.deepEqual(list.items, [
    { text: 'Clause seven', value: 7, children: [] },
    { text: 'Clause eight', value: 8, children: [{ text: 'Nested clause', value: 9, children: [] }] },
  ]);
});
