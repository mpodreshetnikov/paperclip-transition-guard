// Run only against a new, disposable, local-trusted instance. See README.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { setTimeout as wait } from 'node:timers/promises';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';

const { Client } = createRequire(resolve('package.json'))('pg');
const base = 'http://127.0.0.1:32142';
const url = new URL(process.env.GUARD_TEST_DB);
assert.equal(url.hostname, '127.0.0.1');
assert.equal(url.port, '54329');
assert.equal(process.env.GUARD_DISPOSABLE, 'yes');
const db = new Client({ connectionString: url.href });
const sql = file => readFileSync(new URL(file, import.meta.url), 'utf8');
const query = async (statement, ...args) => (await db.query(statement, args)).rows;
let token, run, agent;
const notices = [];
db.on('notification', msg => notices.push(msg.payload));

async function request(path, body, { method = 'POST', asAgent, target, denied } = {}) {
  const response = await fetch(base + '/api/' + path, {
    method, redirect: 'error', signal: AbortSignal.timeout(20000),
    headers: {
      Origin: base, 'Content-Type': 'application/json',
      ...(asAgent && { Authorization: 'Bearer ' + token, 'X-Paperclip-Run-Id': run }),
      ...(target && { 'X-Paperclip-Stage': target })
    },
    body: JSON.stringify(body)
  });
  const value = await response.json();
  if (denied) {
    assert.equal(response.status, 403, path + ' ' + value.error);
    assert.match(value.error, denied);
  } else {
    assert.ok(response.ok, path + ' ' + response.status + ' ' + value.error);
  }
  return value;
}

await db.connect();
try {
  assert.equal((await query('select count(*) from companies'))[0].count, '0');
  assert.equal((await query('select count(*) from issues'))[0].count, '0');
  await query(sql('install.sql'));
  if (process.env.PC_GUARD_UI === '1') await query(sql('display.sql'));
  const company = await request('companies', { name: 'Transition test' });
  const co = 'companies/' + company.id;
  const project = await request(co + '/projects', { name: 'Example', status: 'in_progress' });
  agent = await request(co + '/agents', {
    name: 'Test engineer', role: 'engineer', adapterType: 'process',
    adapterConfig: { command: '/bin/sleep', args: ['90'] },
    runtimeConfig: { heartbeat: { enabled: true, intervalSec: 3600, wakeOnDemand: true } }
  });
  const path = 'agents/' + agent.id;
  token = (await request(path + '/keys', { name: 'temporary' })).token;
  const agentStatus = async () => (await query('select status from agents where id=$1', agent.id))[0].status;
  for (let i = 0; i < 60 && await agentStatus() !== 'idle'; i++) await wait(200);
  if (await agentStatus() === 'paused') await request(path + '/resume', {});
  run = (await request(path + '/heartbeat/invoke', {})).id;
  assert.ok(run);
  const active = async () => (await query('select status from heartbeat_runs where id=$1', run))[0].status;
  for (let i = 0; i < 60 && await active() === 'queued'; i++) await wait(200);
  assert.equal(await active(), 'running');
  // Replace only generated UUIDs and the fixture's implicit local user.
  for (const id of [project.id, agent.id]) assert.match(id, /^[0-9a-f-]{36}$/);
  await query(sql('example.sql').replaceAll(":'project'", "'" + project.id + "'")
    .replaceAll(":'engineer'", "'" + agent.id + "'")
    .replaceAll(/:'(reviewer|owner)'/g, "'local-board'"));
  await query('LISTEN pc_guard_transition');
  const create = projectId => request(co + '/issues', { projectId, title: projectId ? 'Protected' : 'Plain', status: 'backlog' });
  const plain = await create(null);
  const issue = await create(project.id);
  if (process.env.PC_GUARD_UI === '1') {
    await query(sql('captions.sql').replaceAll(":'project'", "'" + project.id + "'"));
    const list = await request(co + '/issues', undefined, { method: 'GET' });
    const info = list.find(row => row.id === issue.id)?.transitionGuard;
    assert.equal(info.stage, 'queue');
    assert.deepEqual(info.columns.map(c => c.name), ['queue', 'build', 'review', 'signoff', 'released']);
    assert.equal(list.find(row => row.id === plain.id).transitionGuard, undefined);
    for (const view of ['compact', 'index', 'rows']) {
      const page = await request(co + '/issues?view=' + view, undefined, { method: 'GET' });
      assert.deepEqual(page.find(row => row.id === issue.id)?.transitionGuard, info);
    }
    console.log('PASS scoped board metadata, stage order and captions');
  }
  const id = issue.id;
  assert.equal(issue.projectId, project.id);
  assert.notEqual(id, plain.id);
  const route = 'issues/' + id;
  const patch = (body, opts) => request(route, body, { method: 'PATCH', ...opts });
  const current = async () => (await query('select stage,revision from pc_guard.state where issue_id=$1', id))[0];
  const receipt = (dst, check) => query(
    'insert into pc_guard.receipt select issue_id, revision, $2, $3, $4 from pc_guard.state where issue_id=$1',
    id, dst, check, 'test-' + check);
  const rejected = (s, ...params) => assert.rejects(query(s, ...params), { code: 'PG403' });
  await request('issues/' + plain.id, { status: 'done' }, { method: 'PATCH' });
  await rejected('update issues set project_id=$1 where id=$2', project.id, plain.id);
  await rejected('update issues set project_id=null where id=$1', id);
  await rejected('delete from issues where id=$1', id);
  await rejected("update issues set execution_policy='{}' where id=$1", id);
  await rejected("update issues set status='in_progress' where id=$1", id);
  await rejected("insert into issues(company_id,project_id,title,status) values($1,$2,'Invalid','done')", company.id, project.id);
  console.log('PASS project scope, creation, movement, deletion, policy and direct status writes');

  const checkout = { agentId: agent.id, expectedStatuses: ['backlog'] };
  await request(route + '/checkout', checkout, { denied: /role required/ });
  await patch({ status: 'in_progress' }, { asAgent: true, denied: /Assignee required/ });
  assert.equal((await current()).stage, 'queue');
  await request(route + '/checkout', checkout, { asAgent: true });
  assert.equal((await current()).stage, 'build');
  await patch({ status: 'done' }, { asAgent: true, denied: /not allowed/ });
  const review = { status: 'in_review', assigneeAgentId: null, assigneeUserId: 'local-board' };
  await patch(review, { asAgent: true, denied: /Description required/ });
  assert.equal(await active(), 'running', 'denied handoff must preserve the outgoing run');
  await patch({ ...review, description: 'Ready' }, { denied: /role required/ });
  assert.equal(await active(), 'running');
  await patch({ ...review, description: 'Ready' }, { asAgent: true });
  assert.equal((await current()).stage, 'review');
  console.log('PASS authenticated checkout, wrong role, skip, assignee and description');

  const signoff = { status: 'in_review' };
  const target = 'signoff';
  await patch(signoff, { target, denied: /evidence required/ });
  await receipt('signoff', 'ci');
  await patch({ description: 'Changed' });
  await patch(signoff, { target, denied: /evidence required/ });
  await receipt('signoff', 'ci');
  await patch({ ...signoff, title: 'Changed again' }, { target, denied: /evidence required/ });
  await Promise.all([patch(signoff, { target }), patch(signoff, { target })]);
  assert.equal((await current()).stage, 'signoff');
  if (process.env.PC_GUARD_UI === '1') {
    const full = await request(route, undefined, { method: 'GET' });
    assert.equal(full.transitionGuard.stage, 'signoff');
  }
  await patch({ status: 'done' }, { denied: /evidence required/ });
  await receipt('released', 'acceptance');
  // A rolled-back transition must not leak a stage, event or notification.
  await query('begin');
  await query('select pc_guard.set_intent($1::jsonb)', JSON.stringify({ issueId: id, actor: 'user:local-board' }));
  await query("update issues set status='done' where id=$1", id);
  assert.equal((await current()).stage, 'released');
  await query('rollback');
  assert.equal((await current()).stage, 'signoff');
  await rejected("update issues set status='done' where id=$1", id);
  await patch({ status: 'done' });
  assert.equal((await current()).stage, 'released');
  const events = await query('select id, dst, actor, reference from pc_guard.event where issue_id=$1 order by id', id);
  assert.deepEqual(events.map(e => e.dst), ['build', 'review', 'signoff', 'released']);
  assert.equal(events[0].actor, 'agent:' + agent.id);
  assert.equal(events[2].reference, 'test-ci');
  assert.equal(events[3].reference, 'test-acceptance');
  assert.deepEqual(notices, events.map(e => e.id));
  console.log('PASS substages, stale evidence, concurrent retries, rollback, final acceptance, committed notifications');
} finally {
  if (run) await request('heartbeat-runs/' + run + '/cancel', {}).catch(() => {});
  await db.end();
}
