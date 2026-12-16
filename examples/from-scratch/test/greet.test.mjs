import assert from 'node:assert/strict';
import { test } from 'node:test';
import { greet } from '../src/greet.mjs';

test('greet defaults to zelto', () => {
  assert.equal(greet(), 'hello, zelto');
});

test('greet greets by name', () => {
  assert.equal(greet('world'), 'hello, world');
});
