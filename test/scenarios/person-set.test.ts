// Which Issues the person view holds (Proposal R9.14) and the search that lists them.
import { equal } from 'node:assert/strict';
import { test } from 'node:test';
import { inPersonView, personSearch } from '../../scenarios/lib/person-set.ts';

test('an Issue with scope or request is in the person view, in any case', () => {
  equal(inPersonView(['scope']), true);
  equal(inPersonView(['request', 'pause']), true);
  equal(inPersonView(['scope', 'request']), true);
  equal(inPersonView(['Request']), true);
  equal(inPersonView(['SCOPE']), true);
  equal(inPersonView([]), false);
  equal(inPersonView(['pause', 'shaped', 'delivered']), false);
});

test('the search asks for open Issues with either label assigned to the login', () => {
  equal(personSearch('me'), 'is:issue is:open label:scope,request assignee:me');
});
