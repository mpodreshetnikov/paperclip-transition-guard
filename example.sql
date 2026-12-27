-- psql variables: project, engineer, reviewer, owner (IDs, without prefixes).
-- Enable only on an empty project, while writes are stopped.
BEGIN;
LOCK TABLE public.issues IN SHARE ROW EXCLUSIVE MODE;
CREATE TEMP TABLE guard_target ON COMMIT DROP AS SELECT :'project'::uuid AS id;
DO $$
BEGIN
  IF EXISTS (SELECT FROM public.issues WHERE project_id = (SELECT id FROM guard_target)) THEN
    RAISE EXCEPTION 'Use an empty project';
  END IF;
END $$;

INSERT INTO pc_guard.stage (project_id, name, status, initial) VALUES
  (:'project', 'queue',    'backlog',     true),
  (:'project', 'build',    'in_progress', false),
  (:'project', 'review',   'in_review',   false),
  (:'project', 'signoff',  'in_review',   false),
  (:'project', 'released', 'done',        false);

INSERT INTO pc_guard.member (project_id, actor, role_name) VALUES
  (:'project', 'agent:' || :'engineer', 'engineer'),
  (:'project', 'user:' || :'reviewer', 'reviewer'),
  (:'project', 'user:' || :'owner', 'owner');

INSERT INTO pc_guard.edge
  (project_id, src, dst, role_name, require_description, require_assignee, evidence) VALUES
  (:'project', 'queue', 'build', 'engineer', false, true, NULL),
  (:'project', 'build', 'review', 'engineer', true, false, NULL),
  (:'project', 'review', 'build', 'reviewer', false, true, NULL),
  (:'project', 'review', 'signoff', 'reviewer', false, false, 'ci'),
  (:'project', 'signoff', 'build', 'owner', false, true, NULL),
  (:'project', 'signoff', 'released', 'owner', false, false, 'acceptance');
COMMIT;
