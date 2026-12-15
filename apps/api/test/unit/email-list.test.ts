import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mailList, optEmails, splitEmails } from '../../src/email-list.ts';

test('one or more addresses, separated by ; , or spaces', () => {
  const p = optEmails();
  assert.equal(p.parse('axilleas@hotmail.com;elissavet@hotmail.com'), 'axilleas@hotmail.com; elissavet@hotmail.com');
  assert.equal(p.parse(' a@x.gr , b@y.gr  c@z.gr '), 'a@x.gr; b@y.gr; c@z.gr');
  assert.equal(p.parse('a@x.gr; A@X.gr'), 'a@x.gr', 'duplicates dropped');
  assert.equal(p.parse(''), null);
  assert.equal(p.parse(null), null);
  assert.equal(p.safeParse('a@x.gr; nope').success, false);
  assert.equal(p.safeParse(Array.from({ length: 11 }, (_, i) => `u${i}@x.gr`).join(';')).success, false);
  assert.deepEqual(splitEmails('a@x.gr; b@y.gr'), ['a@x.gr', 'b@y.gr']);
  assert.equal(mailList('a@x.gr; b@y.gr'), 'a@x.gr, b@y.gr');
});
