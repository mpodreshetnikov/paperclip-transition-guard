BEGIN;
CREATE SCHEMA pc_guard;
REVOKE ALL ON SCHEMA pc_guard FROM PUBLIC;

CREATE TABLE pc_guard.stage (
  project_id uuid NOT NULL REFERENCES public.projects(id),
  name text NOT NULL CHECK (name ~ '^[a-z][a-z0-9_-]{0,62}$'),
  status text NOT NULL CHECK (status IN
    ('backlog','todo','in_progress','in_review','blocked','cancelled','done')),
  initial boolean NOT NULL DEFAULT false,
  PRIMARY KEY (project_id, name)
);
CREATE UNIQUE INDEX one_start ON pc_guard.stage(project_id) WHERE initial;

CREATE TABLE pc_guard.member (
  project_id uuid NOT NULL REFERENCES public.projects(id),
  actor text NOT NULL CHECK (actor ~ '^(user|agent):.+$'),
  role_name text NOT NULL,
  PRIMARY KEY (project_id, actor, role_name)
);

CREATE TABLE pc_guard.edge (
  project_id uuid NOT NULL,
  src text NOT NULL,
  dst text NOT NULL CHECK (src <> dst),
  role_name text NOT NULL,
  require_description boolean NOT NULL DEFAULT false,
  require_assignee boolean NOT NULL DEFAULT false,
  evidence text CHECK (length(evidence) > 0),
  PRIMARY KEY (project_id, src, dst),
  FOREIGN KEY (project_id, src) REFERENCES pc_guard.stage,
  FOREIGN KEY (project_id, dst) REFERENCES pc_guard.stage
);

CREATE TABLE pc_guard.state (
  issue_id uuid PRIMARY KEY REFERENCES public.issues(id),
  project_id uuid NOT NULL,
  stage text NOT NULL,
  revision bigint NOT NULL DEFAULT 0,
  FOREIGN KEY (project_id, stage) REFERENCES pc_guard.stage
);

-- Only a trusted verifier should have INSERT here. No API exposes this table.
CREATE TABLE pc_guard.receipt (
  issue_id uuid NOT NULL REFERENCES pc_guard.state,
  revision bigint NOT NULL,
  dst text NOT NULL,
  evidence text NOT NULL,
  reference text NOT NULL CHECK (btrim(reference) <> ''),
  PRIMARY KEY (issue_id, revision, dst, evidence)
);

CREATE TABLE pc_guard.event (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  issue_id uuid NOT NULL REFERENCES pc_guard.state,
  revision bigint NOT NULL,
  src text NOT NULL,
  dst text NOT NULL,
  actor text NOT NULL,
  reference text,
  occurred_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  UNIQUE (issue_id, revision)
);

CREATE FUNCTION pc_guard.set_intent(intent jsonb) RETURNS void
LANGUAGE plpgsql AS $$
BEGIN
  PERFORM set_config('pc_guard.intent', coalesce(intent::text, ''), true);
END $$;

CREATE FUNCTION pc_guard.apply_change(tg_op text, old public.issues, new public.issues,
                                     intent jsonb, preview boolean) RETURNS public.issues
LANGUAGE plpgsql SET search_path = pg_catalog, pc_guard AS $$
DECLARE
  p uuid;
  current_state pc_guard.state;
  rule pc_guard.edge;
  target text;
  proof text;
  event_id bigint;
  edited boolean;
BEGIN
  IF TG_OP = 'INSERT' THEN
    p := NEW.project_id;
    IF NOT EXISTS (SELECT FROM stage WHERE project_id = p) THEN RETURN NEW; END IF;
    INSERT INTO state(issue_id, project_id, stage)
      SELECT NEW.id, p, name FROM stage WHERE project_id = p AND initial AND status = NEW.status;
    IF NOT FOUND THEN RAISE EXCEPTION 'Invalid initial status' USING ERRCODE = 'PG403'; END IF;
    RETURN NEW;
  END IF;

  p := OLD.project_id;
  IF TG_OP = 'UPDATE' AND NEW.project_id IS DISTINCT FROM p AND
     EXISTS (SELECT FROM stage WHERE project_id IN (p, NEW.project_id)) THEN
    RAISE EXCEPTION 'Cannot move a guarded issue' USING ERRCODE = 'PG403';
  END IF;
  IF NOT EXISTS (SELECT FROM stage WHERE project_id = p) THEN
    IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
    RETURN NEW;
  END IF;
  IF TG_OP = 'DELETE' THEN RAISE EXCEPTION 'Guarded issue' USING ERRCODE = 'PG403'; END IF;
  IF (NEW.id, NEW.company_id, NEW.execution_policy, NEW.review_policy)
      IS DISTINCT FROM (OLD.id, OLD.company_id, OLD.execution_policy, OLD.review_policy) THEN
    RAISE EXCEPTION 'Guarded identity or policy' USING ERRCODE = 'PG403';
  END IF;

  SELECT * INTO current_state FROM state WHERE issue_id = OLD.id FOR UPDATE;
  IF NOT FOUND OR current_state.project_id <> p OR NOT EXISTS (
    SELECT FROM stage WHERE project_id = p AND name = current_state.stage AND status = OLD.status
  ) THEN RAISE EXCEPTION 'Missing or inconsistent stage' USING ERRCODE = 'PG403'; END IF;

  IF intent->>'issueId' IS DISTINCT FROM OLD.id::text THEN intent := NULL; END IF;
  target := intent->>'target';
  edited := (NEW.title, NEW.description, NEW.assignee_agent_id, NEW.assignee_user_id)
    IS DISTINCT FROM (OLD.title, OLD.description, OLD.assignee_agent_id, OLD.assignee_user_id);

  IF NEW.status = OLD.status AND (target IS NULL OR target = current_state.stage) THEN
    IF edited AND NOT preview THEN UPDATE state SET revision = revision + 1 WHERE issue_id = OLD.id; END IF;
    RETURN NEW;
  END IF;

  -- Resolve by destination status only when unambiguous. Never infer a same-status move.
  BEGIN
    SELECT e.* INTO STRICT rule FROM edge e
      JOIN stage s ON s.project_id = e.project_id AND s.name = e.dst
      WHERE e.project_id = p AND e.src = current_state.stage AND s.status = NEW.status
        AND (target IS NULL OR e.dst = target);
  EXCEPTION
    WHEN no_data_found THEN RAISE EXCEPTION 'Transition not allowed' USING ERRCODE = 'PG403';
    WHEN too_many_rows THEN RAISE EXCEPTION 'Specify X-Paperclip-Stage' USING ERRCODE = 'PG403';
  END;
  IF NOT EXISTS (SELECT FROM member WHERE project_id = p
      AND actor = intent->>'actor' AND role_name = rule.role_name) THEN
    RAISE EXCEPTION 'Transition role required' USING ERRCODE = 'PG403';
  END IF;
  IF rule.require_description AND coalesce(NEW.description,'') !~ '[^[:space:]]' THEN
    RAISE EXCEPTION 'Description required' USING ERRCODE = 'PG403';
  END IF;
  IF rule.require_assignee AND NEW.assignee_agent_id IS NULL AND NEW.assignee_user_id IS NULL THEN
    RAISE EXCEPTION 'Assignee required' USING ERRCODE = 'PG403';
  END IF;
  IF rule.evidence IS NOT NULL THEN
    SELECT reference INTO proof FROM receipt WHERE issue_id = OLD.id
      AND revision = current_state.revision AND dst = rule.dst AND evidence = rule.evidence;
    IF proof IS NULL OR edited THEN
      RAISE EXCEPTION 'Current evidence required' USING ERRCODE = 'PG403';
    END IF;
  END IF;

  IF preview THEN RETURN NEW; END IF;
  UPDATE state SET stage = rule.dst, revision = revision + 1 WHERE issue_id = OLD.id;
  INSERT INTO event(issue_id, revision, src, dst, actor, reference)
    VALUES (OLD.id, current_state.revision + 1, rule.src, rule.dst, intent->>'actor', proof)
    RETURNING id INTO event_id;
  PERFORM pg_notify('pc_guard_transition', event_id::text);
  RETURN NEW;
END $$;

REVOKE ALL ON FUNCTION pc_guard.apply_change FROM PUBLIC;

-- Check the proposed handoff before Paperclip stops the outgoing run.
-- This is only a preview. The trigger always rechecks the actual row.
CREATE FUNCTION pc_guard.preview(id_to_check uuid, patch jsonb, intent jsonb) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pc_guard AS $$
DECLARE
  item public.issues;
BEGIN
  SELECT * INTO item FROM public.issues WHERE id = id_to_check;
  IF FOUND THEN
    PERFORM pc_guard.apply_change('UPDATE', item, jsonb_populate_record(item, patch), intent, true);
  END IF;
END $$;

CREATE FUNCTION pc_guard.enforce() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pc_guard AS $$
BEGIN
  RETURN pc_guard.apply_change(TG_OP, OLD, NEW,
    nullif(current_setting('pc_guard.intent', true), '')::jsonb, false);
END $$;

CREATE TRIGGER pc_guard_insert AFTER INSERT ON public.issues
  FOR EACH ROW EXECUTE FUNCTION pc_guard.enforce();
CREATE TRIGGER pc_guard_update BEFORE UPDATE OR DELETE ON public.issues
  FOR EACH ROW EXECUTE FUNCTION pc_guard.enforce();
COMMIT;
