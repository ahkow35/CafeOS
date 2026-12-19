/**
 * The leave form's figures hook: what it keeps on screen when a fetch starts. Pure function; the hook itself needs a browser.
 */
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { keepReplyForFetch } from '../src/lib/useLeaveFigures';

describe('keepReplyForFetch', () => {
  const replyA: { forDate: string; figures: number } = { forDate: '2027-03-01', figures: 5 };

  test('a reload for the same date keeps the reply on screen', () => {
    assert.equal(keepReplyForFetch(replyA, '2027-03-01'), replyA);
  });

  test('moving to another date drops the reply, so returning to the first date before the new reply arrives shows nothing', () => {
    let state: typeof replyA | null = replyA;
    state = keepReplyForFetch<typeof replyA>(state, '2027-04-01'); // the user picks another date: fetch starts
    assert.equal(state, null);
    state = keepReplyForFetch<typeof replyA>(state, '2027-03-01'); // and goes straight back before the answer arrives
    assert.equal(state, null, 'the old five-day reply must not come back');
  });

  test('no reply stays no reply', () => {
    assert.equal(keepReplyForFetch(null, '2027-03-01'), null);
  });
});
