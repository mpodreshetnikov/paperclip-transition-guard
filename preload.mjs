// Adapter for the published @paperclipai/server 2026.1221.0 ESM distribution.
import { createHash } from 'node:crypto';
import { readFileSync, realpathSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { staticBoard, withStages } from './board.mjs';

const root = resolve(process.env.PC_GUARD_DIST || 'node_modules/@paperclipai/server/dist');
const files = new Map();
const display = process.env.PC_GUARD_UI === '1';

function once(source, needle, replacement) {
  const parts = source.split(needle);
  if (parts.length !== 2) throw Error('Transition guard: incompatible server layout');
  return parts.join(replacement);
}

// Do not expose the actor as a client-controlled field or retain request-wide state.
function context(req, actor, issueId) {
  const target = req.get('X-Paperclip-Stage') ?? null;
  return {
    [Symbol.for('pc_guard.intent')]: {
      issueId,
      actor: actor.actorType + ':' + actor.actorId,
      target
    }
  };
}

async function preview(db, sql, id, input, fields, forbidden) {
  const value = JSON.stringify(input[Symbol.for('pc_guard.intent')]);
  const patch = JSON.stringify({
    status: fields.status, project_id: fields.projectId,
    title: fields.title, description: fields.description,
    assignee_agent_id: fields.assigneeAgentId, assignee_user_id: fields.assigneeUserId,
    review_policy: fields.reviewPolicy, execution_policy: fields.executionPolicy
  });
  try {
    await db.execute(sql`select pc_guard.preview(${id}::uuid, ${patch}::jsonb, ${value}::jsonb)`);
  } catch (error) {
    for (let e = error; e; e = e.cause) {
      if (e.code === 'PG403') throw forbidden(e.message);
    }
    throw error;
  }
}

async function guarded(tx, sql, id, input, forbidden, write) {
  const intent = input[Symbol.for('pc_guard.intent')];
  if (!intent || intent.issueId !== id) return write();
  const value = JSON.stringify(intent);
  await tx.execute(sql`select pc_guard.set_intent(${value}::jsonb)`);
  try {
    const result = await write();
    await tx.execute(sql`select pc_guard.set_intent(null)`);
    return result;
  } catch (error) {
    for (let e = error; e; e = e.cause) {
      if (e.code === 'PG403') throw forbidden(e.message);
    }
    throw error;
  }
}

function prepare(part, digest, transform) {
  const filename = realpathSync(resolve(root, part === 'app' ? 'app.js' : part + '/issues.js'));
  const source = readFileSync(filename, 'utf8');
  if (createHash('sha256').update(source).digest('hex') !== digest) {
    throw Error('Transition guard: untested Paperclip build at ' + filename);
  }
  files.set(pathToFileURL(filename).href, transform(source));
}

prepare('routes', '02125d6757b0956435705ea3c589eed05dbb9cbe1faec8952970fb07847f8bd6', source => {
  if (display) {
    const compact = 'function toCompactIssue(issue, overrides) {\n    return {';
    source = once(source, compact, compact + '\n        transitionGuard: issue.transitionGuard,');
  }
  const checkout = 'svc.checkout(id, req.body.agentId, req.body.expectedStatuses, checkoutRunId)';
  source = once(source, checkout, checkout.slice(0, -1) + ', pcIntent(req, getActorInfo(req), id))');
  const marker = 'const issueUpdateData = {';
  const stop = 'const issueMutationStopId = randomUUID();';
  source = once(source, stop,
    'await pcPreview(db, sql, existing.id, pcIntent(req, actor, existing.id), updateFields, forbidden);\n        ' + stop);
  return 'const pcIntent = ' + context.toString() + ';\nconst pcPreview = ' + preview.toString() + ';\n' +
    once(source, marker, marker + '\n            ...pcIntent(req, actor, existing.id),');
});

prepare('services', '65a1d8d98e701b9c038439328e6c3a77ba61e666f9cd9174e1ad96a85642b028', source => {
  function wrap(anchor, input) {
    const start = source.indexOf(anchor);
    const end = source.indexOf('.then((rows) => rows[0] ?? null);', start);
    if (start < 0 || end < 0 || end - start > 3000) throw Error('Unexpected issue write');
    const statement = source.slice(start, source.indexOf(';', end));
    source = once(source, statement,
      'pcGuarded(tx, sql, id, ' + input + ', forbidden, () => ' + statement + ')');
  }
  wrap('tx\n                    .update(issues)\n                    .set(patch)', 'data');
  wrap('tx\n                    .update(issues)\n                    .set({\n                    assigneeAgentId: agentId,\n                    assigneeUserId: null,\n                    checkoutRunId,', 'options');
  if (display) {
    const labels = 'attachIssueLabels(rows, labelsByIssueId, watchdogByIssueId, catalogByCompanyId)';
    source = once(source, 'return ' + labels + ';', 'return pcStages(dbOrTx, sql, ' + labels + ');');
    source = once(source, 'return assembleIssueListRows({', 'return pcStages(db, sql, assembleIssueListRows({');
    source = once(source, 'descriptionsDecoded: true,\n            });\n        },\n        count:',
      'descriptionsDecoded: true,\n            }));\n        },\n        count:');
    source = 'const pcStages = ' + withStages.toString() + ';\n' + source;
  }
  return 'const pcGuarded = ' + guarded.toString() + ';\n' + source;
});

if (display) prepare('app', '07cc52df1e0c8fb72e18bf0b54a18fdf6837b1bf9934cce88590a70b9030244e',
  staticBoard(root, once));

registerHooks({
  load(url, context, next) {
    if (!files.has(url)) return next(url, context);
    return { format: 'module', shortCircuit: true, source: files.get(url) };
  }
});
