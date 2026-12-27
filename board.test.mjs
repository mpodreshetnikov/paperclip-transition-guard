import test from 'node:test';
import assert from 'node:assert/strict';
import { lanes, withStages } from './board.mjs';

const columns = [
  { name: 'review', title: 'Code review', status: 'in_review' },
  { name: 'signoff', title: 'Acceptance', status: 'in_review' }
];
const issue = (id, projectId, stage) => ({
  id, projectId, status: 'in_review', transitionGuard: { stage, columns }
});

test('stages sharing one native status are distinct, ordered and include empty lanes', () => {
  const rows = [issue('1', 'p', 'signoff')];
  const result = lanes(rows);
  assert.deepEqual(result.map(col => col.issues.length), [0, 1]);
  assert.equal(result[1].title, 'Acceptance');
  assert.equal(result[1].issues[0], rows[0]);
});

test('separate projects, unguarded tasks and monitoring remain visible exactly once', () => {
  const rows = [issue('1', 'p', 'review'), issue('2', 'q', 'review'),
    { id: '3', status: 'in_progress', displayStatus: 'monitoring' },
    { id: '4', status: 'in_review' }];
  const result = lanes(rows, new Map([['p', { name: 'First' }]]), ['in_review', 'monitoring']);
  assert.equal(result[0].title, 'First · Code review');
  assert.equal(result[2].key, 'q/review');
  assert.deepEqual(result.slice(-2).map(col => col.key), ['in_review', 'monitoring']);
  assert.deepEqual(result.flatMap(col => col.issues.map(row => row.id)).sort(), ['1','2','3','4']);
});

test('batch lookup uses selected IDs only and drops inconsistent stage data', async () => {
  const rows = [{ id: '1', projectId: 'p', status: 'in_review' },
    { id: '2', projectId: 'q', status: 'done' }, { id: '3', status: 'todo' }];
  const db = { execute: async ids => {
    assert.deepEqual(ids, ['1','2']);
    return ids.map(issue_id => ({ issue_id, project_id: 'p', status: 'in_review', stage: 'review', columns }));
  }};
  const result = await withStages(db, (_, ids) => JSON.parse(ids), rows);
  assert.equal(result[0].transitionGuard.stage, 'review');
  assert.equal(result[1].transitionGuard, undefined);
  assert.equal(result[2].transitionGuard, undefined);
  assert.equal(rows[0].transitionGuard, undefined);
});
