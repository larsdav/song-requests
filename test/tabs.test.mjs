// A refresh keeps the tab: the DJ booth and the planning page read it from the address (public/lib/tabs.js).
import test from 'node:test';
import assert from 'node:assert/strict';
import { tabFromHash } from '../public/lib/tabs.js';

test('the tab in the address wins when it is a real tab; anything else falls back', () => {
  const tabs = ['queue', 'done', 'must', 'dnp', 'events', 'library'];
  assert.equal(tabFromHash('#must', tabs, 'queue'), 'must');
  assert.equal(tabFromHash('library', tabs, 'queue'), 'library');
  assert.equal(tabFromHash('', tabs, 'queue'), 'queue');
  assert.equal(tabFromHash('#intros', tabs, 'queue'), 'queue'); // not a DJ booth tab
  assert.equal(tabFromHash('#<script>', tabs, 'queue'), 'queue');
  assert.equal(tabFromHash(undefined, ['must', 'intros'], 'must'), 'must');
});
