-- Optional example. Localize the captions without changing transition IDs.
UPDATE pc_guard.stage AS stage
SET caption = v.caption, position = v.position
FROM (VALUES
  ('queue',    'Queue',       10),
  ('build',    'Development', 20),
  ('review',   'Code review', 30),
  ('signoff',  'Acceptance',  40),
  ('released', 'Released',    50)
) AS v(name, caption, position)
WHERE stage.project_id = :'project' AND stage.name = v.name;
