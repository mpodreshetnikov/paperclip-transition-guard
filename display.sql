-- Optional UI schema for both new installations and upgrades from v0.1.0.
BEGIN;
ALTER TABLE pc_guard.stage
  ADD COLUMN caption text CHECK (length(btrim(caption)) BETWEEN 1 AND 80),
  ADD COLUMN position integer NOT NULL DEFAULT 100;

-- Only display data. No role bindings, evidence, audit entries or action URLs.
CREATE VIEW pc_guard.board AS
SELECT s.issue_id, s.project_id, s.stage, current_stage.status, workflow.columns
FROM pc_guard.state s
JOIN pc_guard.stage current_stage
  ON current_stage.project_id = s.project_id AND current_stage.name = s.stage
JOIN (
  SELECT project_id,
    jsonb_agg(jsonb_build_object('name', name, 'status', status,
        'title', coalesce(caption, initcap(replace(name, '_', ' '))))
        ORDER BY initial DESC, position, name) AS columns
  FROM pc_guard.stage GROUP BY project_id
) workflow ON workflow.project_id = s.project_id;
COMMIT;
