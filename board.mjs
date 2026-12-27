import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

export async function withStages(db, sql, rows) {
  const ids = rows.filter(row => row.projectId).map(row => row.id);
  if (!ids.length) return rows;
  const result = await db.execute(sql`
    select issue_id, project_id, stage, status, columns from pc_guard.board
    where issue_id in (select jsonb_array_elements_text(${JSON.stringify(ids)}::jsonb)::uuid)
  `);
  const byId = new Map(Array.from(result.rows ?? result, row => [row.issue_id, row]));
  return rows.map(row => {
    const stage = byId.get(row.id);
    if (!stage || stage.project_id !== row.projectId || stage.status !== row.status) return row;
    return { ...row, transitionGuard: { stage: stage.stage, columns: stage.columns } };
  });
}

// Pure grouping logic, also evaluated in the browser. Keep unguarded issues visible.
export function lanes(issues, projects, statuses) {
  const groups = new Map();
  const other = new Map();
  for (const issue of issues) {
    const info = issue.transitionGuard;
    if (info?.columns?.some(col => col.name === info.stage && col.status === issue.status)) {
      let group = groups.get(issue.projectId);
      if (!group) {
        group = new Map(info.columns.map(col =>
          [col.name, { ...col, key: issue.projectId + '/' + col.name, issues: [] }]));
        groups.set(issue.projectId, group);
      }
      const lane = group.get(info.stage);
      if (lane) {
        lane.issues.push(issue);
        continue;
      }
    }
    const status = issue.displayStatus ?? issue.status;
    if (!other.has(status)) other.set(status, { key: status, status, issues: [] });
    other.get(status).issues.push(issue);
  }
  const columns = [];
  for (const [id, group] of groups) {
    const prefix = groups.size > 1 ? (projects?.get(id)?.name || id.slice(0, 8)) + ' · ' : '';
    for (const lane of group.values()) columns.push({ ...lane, title: prefix + lane.title });
  }
  columns.push(...Array.from(other.values()).sort((a, b) => statuses.indexOf(a.status) - statuses.indexOf(b.status)));
  return columns;
}

// Render via the host's JSX runtime. Stage titles always stay text nodes.
function controls(jsx, active, select) {
  const ru = navigator.language.startsWith('ru');
  const names = ru ? ['Статусы', 'Этапы'] : ['Statuses', 'Stages'];
  const hint = ru ? 'Только просмотр' : 'View only';
  return jsx('div', { className: 'flex items-center gap-2 mb-2', children: [
    ...names.map((name, index) => jsx('button', {
      type: 'button', 'aria-pressed': active === Boolean(index),
      className: 'rounded-md px-2 py-1 text-xs font-medium ' +
        (active === Boolean(index) ? 'bg-muted text-foreground' : 'text-muted-foreground hover:bg-muted'),
      onClick: () => select(Boolean(index)), children: name
    }, name)),
    active && jsx('span', { className: 'text-xs text-muted-foreground', children: hint }, 'hint')
  ] });
}

function chip(jsx, issue) {
  const info = issue.transitionGuard;
  const column = info?.columns?.find(col => col.name === info.stage);
  if (!column) return null;
  const text = (navigator.language.startsWith('ru') ? 'Этап · ' : 'Stage · ') + column.title;
  return jsx('div', { 'data-guard-stage': column.name, title: text,
    className: 'mb-1.5 truncate text-xs font-medium text-muted-foreground', children: text });
}

function transform(source, once) {
  // Restrict all minified anchors to their individually pinned component.
  function component(start, end, fn) {
    const from = source.indexOf(start);
    const to = source.indexOf(end, from);
    if (from < 0 || to < from) throw Error('Unexpected Paperclip board component');
    const original = source.slice(from, to);
    source = once(source, original, fn(original));
  }
  component('function Ler({status:e,issues:t,', 'i(Ler,"KanbanColumn")', body => {
    body = once(body, 'status:e,issues:t,', 'status:e,issues:t,pcLane,');
    body = once(body, 'id:e,disabled:e===', 'id:pcLane?.key??e,disabled:!!pcLane||e===');
    return once(body, 'issue:k,agents:n,', 'issue:k,pcReadOnly:!!pcLane,agents:n,')
      .replaceAll('gK(e)', '(pcLane?.title??gK(e))');
  });
  component('function Ant({issue:e,', 'i(Ant,"KanbanCard")', body => {
    body = once(body, 'issue:e,agents:t,', 'issue:e,pcReadOnly=false,agents:t,');
    body = once(body, 'N_({id:e.id,', 'N_({disabled:pcReadOnly,id:e.id,');
    body = once(body, '"block cursor-grab active:cursor-grabbing transition-shadow"',
      'pcReadOnly?"block transition-shadow":"block cursor-grab active:cursor-grabbing transition-shadow"');
    const title = '(0,c.jsx)("p",{className:`${a?"mb-1.5 text-xs":"mb-2 text-sm"} leading-snug line-clamp-2`,children:e.title})';
    return once(body, title, 'pcChip(c.jsx,e),' + title);
  });
  component('function Ent({issues:e,', 'i(Ent,"KanbanBoard")', body => {
    body = once(body, 'const R=vZ.map(P=>',
      'const [pcMode,pcSelect]=h.useState(false),pcAvailable=e.some(i=>i.transitionGuard),' +
      'pcOn=pcMode&&pcAvailable,pcList=pcOn?pcLanes(e,n,vZ):vZ.map(status=>({status,key:status,issues:A[status]}));' +
      'const R=pcList.map(pcLane=>{const P=pcLane.key;return ');
    body = once(body, 'Ler,{status:P,', 'Ler,{status:pcLane.status,pcLane:pcOn?pcLane:null,');
    body = once(body, 'issues:A[P]??[]', 'issues:pcLane.issues');
    body = once(body, 'collapsed:k.has(P)||k.size>0&&A[P].length===0',
      'collapsed:!pcOn&&(k.has(P)||k.size>0&&A[P].length===0)');
    body = once(body, '},P));return(0,c.jsxs)(I_,', '},P)});return(0,c.jsxs)(I_,');
    body = once(body, 'onDragEnd:j,children:[d?', 'onDragEnd:pcOn?undefined:j,children:[pcAvailable&&pcControls(c.jsx,pcOn,pcSelect),d?');
    return body;
  });
  return source + '\nfunction pcLanes(...args){return (' + lanes.toString() + ')(...args)}' +
    '\nfunction pcControls(...args){return (' + controls.toString() + ')(...args)}' +
    '\nfunction pcChip(...args){return (' + chip.toString() + ')(...args)}\n';
}

export function staticBoard(root, once) {
  const filename = 'index-DwdFBBvT.js';
  const hash = str => createHash('sha256').update(str).digest('hex');
  const source = readFileSync(resolve(root, '../ui-dist/assets', filename), 'utf8');
  if (hash(source) !== 'cca9ffdaef592b6533702dec04d3371c2df7ed31da1fc466643025517ee3d415') {
    throw Error('Transition guard: untested Paperclip UI bundle');
  }
  const bundle = transform(source, once);
  // Cache the modified module graph separately from the original immutable assets.
  const prefix = '/assets/guard-' + hash(bundle).slice(0, 16);
  return app => {
    const anchor = 'staticUi.use("/assets", staticUiFiles(path.join(uiDist, "assets"), {';
    const index = 'readBrandedStaticIndexHtml(uiDist, req.path, liveAuthPublicBaseUrl())';
    const mount = 'staticUi.get("' + prefix + '/' + filename + '", (req,res)=>res.type("js").send(' +
      JSON.stringify(bundle) + '));\nstaticUi.use("' + prefix + '",staticUiFiles(path.join(uiDist,"assets")));\n';
    return once(app, anchor, mount + anchor).replaceAll(index, index + '.replaceAll("/assets/", "' + prefix + '/")');
  };
}
