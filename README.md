# Paperclip Transition Guard

Experimental project-level workflow enforcement for self-hosted [Paperclip](https://github.com/paperclipai/paperclip). MIT licensed, unofficial. Tested with the published **@paperclipai/server 2026.1221.0**, Node 24.24.0 and PostgreSQL 18.1 on Linux.

A PostgreSQL trigger checks each transition inside the issue write transaction. A small Node preload passes the authenticated actor from Paperclip's issue PATCH and checkout routes. No extra scheduler, HTTP service or polling loop. No changes to the installed files. This is a version-specific server extension outside the plugin SDK.

## Example

| From | To | Paperclip status after the move | Who | Additional requirement |
| --- | --- | --- | --- | --- |
| queue | build | in_progress | engineer | assignee |
| build | review | in_review | engineer | nonblank description |
| review | signoff | in_review | reviewer | CI receipt |
| signoff | released | done | owner | acceptance receipt |
| review | build | in_progress | reviewer | assignee |
| signoff | build | in_progress | owner | assignee |

Define your own stages, edges and role bindings in [example.sql](example.sql). Multiple stages can share a native status. The optional board view below separates them. The example deliberately omits cancellation and blocking. Add edges for any recovery paths your team needs.

## Try it on a disposable instance

1. Use a fresh self-hosted installation with completed Paperclip migrations. Stop writes. Back up the database. Keep the extension directory read-only to the server and agents.
2. Install the schema once. The database role running this step needs permission to create triggers on `public.issues`. Tables and functions live in the private `pc_guard` schema.

```sh
psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f install.sql
```

3. If the Paperclip runtime uses a separate database role, grant it schema USAGE and EXECUTE on `pc_guard.set_intent(jsonb)` and `pc_guard.preview(uuid,jsonb,jsonb)`. Keep table writes restricted to trusted administrators and verification services. The trigger function runs as its owner.
4. Start the server with the preload. Run from the directory containing the Paperclip installation. For a different layout set `PC_GUARD_DIST` to the absolute path of the server's dist directory.

```sh
node --import /path/to/guard/preload.mjs node_modules/@paperclipai/server/dist/index.js
```

5. Create an **empty** project. With writers paused, bind the project, agent and user IDs. Replace the shell variables with real IDs from this instance. Use distinct people for independent review and acceptance.

```sh
psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f example.sql \
  -v project="$PROJECT_ID" -v engineer="$AGENT_ID" \
  -v reviewer="$REVIEWER_ID" -v owner="$OWNER_ID"
```

6. Create issues in `backlog`. Use standard checkout and PATCH for unique destination statuses. To choose a substage, send its name in a request header alongside the matching status. The header selects the destination only. Paperclip still checks its own permissions.

```http
PATCH /api/issues/<issue-uuid>
Content-Type: application/json
X-Paperclip-Stage: signoff

{"status":"in_review"}
```

Normal authentication and any required run context are omitted above. A same-status write without a target cannot advance a stage. An ambiguous destination requires an explicit stage. Repeating the current stage is a no-op for the workflow.

## Optional board view

The guard works without UI changes by default. To add stage captions and a **Statuses / Stages** switch, use the published static UI served by the same Paperclip server. Keep `board.mjs` next to `preload.mjs`. After installing the guard, run the following once, including when upgrading from v0.1.0.

```sh
psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f display.sql
# Optional captions and column order for the example project
psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -v project="$PROJECT_ID" -f captions.sql
PC_GUARD_UI=1 node --import /path/to/guard/preload.mjs node_modules/@paperclipai/server/dist/index.js
```

If the runtime uses a separate database role, grant it SELECT on `pc_guard.board`. The server adds `transitionGuard.stage` and `transitionGuard.columns` to protected issue responses. It queries stage data in a batch for the selected issues. The view excludes role bindings, evidence and event history.

Open **Board view**. Cards show the current stage. Choose **Stages** to see configured columns, including empty ones, for projects with at least one visible guarded issue. Issues without workflow metadata stay in native status columns. Stage mode is read-only for dragging. Open the card to use normal Paperclip actions. Switch back to **Statuses** for native drag and drop. All transitions remain subject to the same server checks.

Set `pc_guard.stage.caption` and `position` per project. The initial stage always comes first, followed by position and then stage ID. Refresh the board after changing the configuration. The switch follows the browser language (English or Russian). The optional adapter checks the static server and UI bundle hashes and modifies both in memory. No support for separately hosted frontends or dev-mode Vite. Unset `PC_GUARD_UI` and restart to disable display changes while keeping enforcement.

## Receipts and events

A trusted verifier reads the issue's revision **before** checking it and inserts a receipt for that exact revision and destination after success. The example below uses psql variables. The reference should identify the reviewed artifact or run.

```sql
SELECT stage, revision FROM pc_guard.state WHERE issue_id = :'issue';
-- After verification, use the revision captured above.
INSERT INTO pc_guard.receipt (issue_id, revision, dst, evidence, reference)
VALUES (:'issue', :'checked_revision', 'signoff', 'ci', :'run_reference');
```

Each successful move increments the revision. Title, description and assignee edits also invalidate unused receipts. A write changing those fields cannot consume a receipt at the same time. The example requires a separate `acceptance` receipt for `released`. The verifier must independently check code, immutable artifact identity and applicable approvals. The guard does **not** track repository changes, attachments or comments, revoke a previous stage on later edits, or implement CI, publishing or approval delivery.

Each successful move adds one row to `pc_guard.event` and calls `pg_notify('pc_guard_transition', event_id)`. PostgreSQL delivers notifications after commit. Use `LISTEN pc_guard_transition` as a hint and reconcile against the event table after disconnects. Deduplicate by event ID. Sequence values may commit out of order. No external actions run in the database.

## Boundaries

- The trusted boundary includes the server, database users, and any plugin with SQL or host access. PostgreSQL custom settings are not proof of identity against a SQL client. Keep database access and verifier credentials away from agents. Use an authenticated Paperclip deployment with individual identities. Local-trusted mode is only suitable for the isolated test.
- A project opts in when it has a stage. The SQL example refuses populated projects. There is no automatic migration or UI editor. Keep exactly one initial stage. Apply workflow edits in a maintenance transaction and check existing state mappings first.
- The database blocks guarded issue deletion, changes to project membership, execution/review policy replacements and status changes without a matching role and edge. Internal writers without the adapter cannot advance protected issues. Test background jobs, recovery, imports and upgrades separately. Unsupported paths can return generic database errors. Updates outside a guarded project still pay the trigger lookup and the adapted routes require the schema.
- The PATCH route previews the proposed change before stopping an outgoing run for reassignment. The database rechecks the final row. Only the database write, state, receipt checks and event share a transaction. Concurrent changes between preview and write, explicit interrupts and other Paperclip side effects cannot be rolled back by this extension.
- This extension governs issue transitions only. It does not authorize Git operations, enforce immutability of all issue fields, prevent hiding an issue, or protect any resource outside this database.
- The preload checks SHA-256 of two compiled files and fails startup if either differs. It uses synchronous Node loader hooks and edits the modules in memory. Re-test a new Paperclip build before changing the adapter. Keep the matching schema and preload together.
- For rollback stop writers, back up the database and remove the preload **and** both triggers (`pc_guard_insert`, `pc_guard_update` on `public.issues`) in the same maintenance window. Removing the triggers disables protection. Preserve the schema for audit and reconcile any changes before re-enabling.

## Integration test

Use `node --test board.test.mjs` for the standalone grouping tests. Set `PC_GUARD_UI=1` on both the server and integration test to include stage metadata checks.

Run on Linux in a **fresh network-isolated disposable instance** with no real data, no external credentials, local-trusted mode and the preload enabled. Use port 32142 on loopback and a fresh migrated database on loopback port 54329. Skip manual schema installation for this test. Run from a directory where Node can resolve the server's `pg` dependency.

```sh
GUARD_DISPOSABLE=yes GUARD_TEST_DB="$DISPOSABLE_POSTGRES_URL" node /path/to/guard/test.mjs
```

The test installs the schema, creates a company, configures a process agent running `/bin/sleep`, obtains a temporary key and starts a real heartbeat. It exercises the API and database, including denied writes, role checks, stale evidence, concurrent retries and notifications. Destroy the disposable instance and database after the run. Fixtures and the key stay in that test database.

[MIT License](LICENSE)
