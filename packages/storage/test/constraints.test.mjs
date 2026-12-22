// M5-C6: keys and invariants are enforced. One orphan insert per foreign key, one duplicate per
// unique key, one update per section 4.3 immutable column, every illegal section 6.2 phase pair,
// one write to operation_transitions per event, and one recovery_payload over 64 KiB.
// Coverage is checked against the schema's own introspection, so a new key without a fixture fails.
// The token-hash fixtures belong to outline 1.7's migration.
import assert from "node:assert/strict";
import { test } from "node:test";
import Database from "better-sqlite3";
import { loadMigrations, RECOVERY_PAYLOAD_LIMIT, Writer } from "@kairos/storage";

const ID = {
  project: "00000000-0000-7000-8000-000000000001",
  project2: "00000000-0000-7000-8000-000000000002",
  repo: "00000000-0000-7000-8000-000000000010",
  task: "00000000-0000-7000-8000-000000000020",
  task2: "00000000-0000-7000-8000-000000000021",
  agent: "00000000-0000-7000-8000-000000000030",
  agent2: "00000000-0000-7000-8000-000000000031",
  workspace: "00000000-0000-7000-8000-000000000040",
  workspace2: "00000000-0000-7000-8000-000000000041",
  session: "00000000-0000-7000-8000-000000000050",
  op: "00000000-0000-7000-8000-000000000060",
  missing: "00000000-0000-7000-8000-0000000000ff",
};

function fresh() {
  const db = new Database(":memory:");
  db.pragma("foreign_keys = ON");
  db.pragma("trusted_schema = OFF");
  for (const migration of loadMigrations()) {
    db.exec(migration.sql);
  }
  const t = 1;
  db.exec(`
    INSERT INTO projects (id, name, created_at) VALUES ('${ID.project}', 'P', ${t}), ('${ID.project2}', 'P2', ${t});
    INSERT INTO repositories (id, machine_id, common_dir, primary_path, created_at) VALUES ('${ID.repo}', 'm', '/r/.git', '/r', ${t});
    INSERT INTO project_repositories VALUES ('${ID.project}', '${ID.repo}');
    INSERT INTO tasks (id, project_id, key, title, status, order_key, created_at, updated_at)
      VALUES ('${ID.task}', '${ID.project}', 'K-1', 't', 'backlog', 'a', ${t}, ${t}),
             ('${ID.task2}', '${ID.project}', 'K-2', 't2', 'backlog', 'b', ${t}, ${t});
    INSERT INTO agents (id, task_id, provider, provider_session_id, created_at, updated_at)
      VALUES ('${ID.agent}', '${ID.task}', 'claude', 'ps-1', ${t}, ${t}),
             ('${ID.agent2}', '${ID.task2}', 'claude', NULL, ${t}, ${t});
    INSERT INTO workspaces (id, repository_id, task_id, kind, machine_id, immutable_path, branch, state, created_at, updated_at)
      VALUES ('${ID.workspace}', '${ID.repo}', '${ID.task}', 'linked', 'm', '/r/w1', 'b1', 'ready', ${t}, ${t}),
             ('${ID.workspace2}', '${ID.repo}', NULL, 'primary', 'm', '/r', NULL, 'ready', ${t}, ${t});
    INSERT INTO workspace_assignments VALUES ('${ID.agent}', '${ID.workspace}', ${t});
    INSERT INTO sessions (id, task_id, agent_id, workspace_id, runtime_id, epoch, state, created_at, updated_at)
      VALUES ('${ID.session}', '${ID.task}', '${ID.agent}', '${ID.workspace}', 'rt-1', 1, 'running', ${t}, ${t});
    INSERT INTO command_receipts VALUES ('cmd-1', 'x', 'h', 'r', '{}', ${t});
    INSERT INTO operations (id, kind, phase, resource_id, recovery_payload, command_id, command_type, input_hash, client_role, task_id, created_at, updated_at)
      VALUES ('${ID.op}', 'agent.launch', 'intended', '${ID.agent}', '{}', 'cmd-op', 'x', 'h', 'r', '${ID.task}', ${t}, ${t});
    INSERT INTO events (aggregate_type, aggregate_id, type, schema_version, occurred_at, command_id, operation_id, payload_json)
      VALUES ('task', '${ID.task}', 'task.created', 1, ${t}, 'cmd-1', NULL, '{}');
    INSERT INTO schema_migrations VALUES (99, 'fixture', 'c', ${t}, 'test');
  `);
  return db;
}

function refused(db, sql, pattern) {
  assert.throws(
    () => {
      db.exec("BEGIN");
      try {
        db.exec(sql);
        db.exec("COMMIT");
      } finally {
        if (db.inTransaction) db.exec("ROLLBACK");
      }
    },
    (error) => {
      assert.match(error.code, /^SQLITE_CONSTRAINT/, `${sql}\n${error.message}`);
      if (pattern) assert.match(error.message, pattern, sql);
      return true;
    },
    `expected refusal: ${sql}`,
  );
}

const userTables = (db) => db.prepare("SELECT name FROM sqlite_schema WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name").pluck().all();

// One orphan insert per foreign key, keyed "<table>.<from columns>".
const ORPHANS = {
  // Real completion/attention tables: one otherwise-valid orphan for each new FK.
  "completions.agent_id": `INSERT INTO completions (id, agent_id, session_id, runtime_id, claimed_outcome, validation_artifacts_json, remaining_risks_json, observed_json, verified, review_state, created_at, updated_at) VALUES ('completion-orphan', '${ID.missing}', '${ID.session}', 'rt-1', 'done', '[]', '[]', '{}', 0, 'unreviewed', 1, 1)`,
  "completions.session_id": `INSERT INTO completions (id, agent_id, session_id, runtime_id, claimed_outcome, validation_artifacts_json, remaining_risks_json, observed_json, verified, review_state, created_at, updated_at) VALUES ('completion-orphan', '${ID.agent}', '${ID.missing}', 'rt-1', 'done', '[]', '[]', '{}', 0, 'unreviewed', 1, 1)`,
  "attention.agent_id": `INSERT INTO attention (id, scope, agent_id, task_id, session_id, kind, dedupe_key, summary, source, channel, raised_at, status_event_seq, completion_id, updated_at) VALUES ('attention-orphan', 'agent', '${ID.missing}', '${ID.task}', '${ID.session}', 'fixture', 'orphan', 'fixture', 'process', 'runtime', 1, 1, NULL, 1)`,
  "attention.task_id": `INSERT INTO attention (id, scope, agent_id, task_id, session_id, kind, dedupe_key, summary, source, channel, raised_at, status_event_seq, completion_id, updated_at) VALUES ('attention-orphan', 'agent', '${ID.agent}', '${ID.missing}', '${ID.session}', 'fixture', 'orphan', 'fixture', 'process', 'runtime', 1, 1, NULL, 1)`,
  "attention.session_id": `INSERT INTO attention (id, scope, agent_id, task_id, session_id, kind, dedupe_key, summary, source, channel, raised_at, status_event_seq, completion_id, updated_at) VALUES ('attention-orphan', 'agent', '${ID.agent}', '${ID.task}', '${ID.missing}', 'fixture', 'orphan', 'fixture', 'process', 'runtime', 1, 1, NULL, 1)`,
  "attention.status_event_seq": `INSERT INTO attention (id, scope, agent_id, task_id, session_id, kind, dedupe_key, summary, source, channel, raised_at, status_event_seq, completion_id, updated_at) VALUES ('attention-orphan', 'agent', '${ID.agent}', '${ID.task}', '${ID.session}', 'fixture', 'orphan', 'fixture', 'process', 'runtime', 1, 99999, NULL, 1)`,
  "attention.completion_id": `INSERT INTO attention (id, scope, agent_id, task_id, session_id, kind, dedupe_key, summary, source, channel, raised_at, status_event_seq, completion_id, updated_at) VALUES ('attention-orphan', 'agent', '${ID.agent}', '${ID.task}', '${ID.session}', 'fixture', 'orphan', 'fixture', 'process', 'runtime', 1, 1, '${ID.missing}', 1)`,
  // Usage/status migrations: every new foreign key gets an actual orphan insert.
  "usage_events.task_id": `INSERT INTO usage_events (id, revision, ts, source, component, task_id, characters, estimated_input_tokens, estimate_method) VALUES ('usage-orphan', 1, 1, 'fixture', 'fixture', '${ID.missing}', 0, 0, 'chars/4')`,
  "status_feedback.agent_id": `INSERT INTO status_feedback (id, ts, agent_id, task_id, session_id, runtime_epoch, provider, surface, verdict, shown_arm, shown_view_json, arms_json) VALUES ('feedback-orphan', 1, '${ID.missing}', '${ID.task}', '${ID.session}', 1, 'fixture', 'cli', 'right', 'control', '{}', '{}')`,
  "status_feedback.task_id": `INSERT INTO status_feedback (id, ts, agent_id, task_id, session_id, runtime_epoch, provider, surface, verdict, shown_arm, shown_view_json, arms_json) VALUES ('feedback-orphan', 1, '${ID.agent}', '${ID.missing}', '${ID.session}', 1, 'fixture', 'cli', 'right', 'control', '{}', '{}')`,
  "status_feedback.session_id": `INSERT INTO status_feedback (id, ts, agent_id, task_id, session_id, runtime_epoch, provider, surface, verdict, shown_arm, shown_view_json, arms_json) VALUES ('feedback-orphan', 1, '${ID.agent}', '${ID.task}', '${ID.missing}', 1, 'fixture', 'cli', 'right', 'control', '{}', '{}')`,
  "status_samples.agent_id": `INSERT INTO status_samples (id, ts, agent_id, session_id, runtime_epoch, arms_json) VALUES ('sample-orphan', 1, '${ID.missing}', '${ID.session}', 1, '{}')`,
  "status_samples.session_id": `INSERT INTO status_samples (id, ts, agent_id, session_id, runtime_epoch, arms_json) VALUES ('sample-orphan', 1, '${ID.agent}', '${ID.missing}', 1, '{}')`,
  "project_repositories.project_id": `INSERT INTO project_repositories VALUES ('${ID.missing}', '${ID.repo}')`,
  "project_repositories.repository_id": `INSERT INTO project_repositories VALUES ('${ID.project2}', '${ID.missing}')`,
  "tasks.project_id": `INSERT INTO tasks (id, project_id, key, title, status, order_key, created_at, updated_at) VALUES ('t-x', '${ID.missing}', 'K-X', 't', 's', 'o', 1, 1)`,
  "agents.task_id": `INSERT INTO agents (id, task_id, provider, created_at, updated_at) VALUES ('a-x', '${ID.missing}', 'p', 1, 1)`,
  "project_folders.project_id": `INSERT INTO project_folders (project_id, path) VALUES ('${ID.missing}', '/notes')`,
  "workspaces.repository_id": `INSERT INTO workspaces (id, repository_id, task_id, kind, machine_id, immutable_path, state, created_at, updated_at) VALUES ('w-x', '${ID.missing}', '${ID.task}', 'linked', 'm', '/x', 'ready', 1, 1)`,
  "workspaces.task_id": `INSERT INTO workspaces (id, repository_id, task_id, kind, machine_id, immutable_path, state, created_at, updated_at) VALUES ('w-y', '${ID.repo}', '${ID.missing}', 'linked', 'm', '/y', 'ready', 1, 1)`,
  "workspace_assignments.agent_id": `INSERT INTO workspace_assignments VALUES ('${ID.missing}', '${ID.workspace2}', 1)`,
  "workspace_assignments.workspace_id": `INSERT INTO workspace_assignments VALUES ('${ID.agent2}', '${ID.missing}', 1)`,
  "sessions.task_id": `INSERT INTO sessions (id, task_id, agent_id, workspace_id, runtime_id, epoch, state, created_at, updated_at) VALUES ('s-x', '${ID.missing}', '${ID.agent}', '${ID.workspace}', 'rt-x', 1, 's', 1, 1)`,
  // The agent exists, but belongs to another task: the composite key refuses it (B4, KAI023-AP5).
  "sessions.agent_id,task_id": `INSERT INTO sessions (id, task_id, agent_id, workspace_id, runtime_id, epoch, state, created_at, updated_at) VALUES ('s-y', '${ID.task}', '${ID.agent2}', '${ID.workspace}', 'rt-y', 1, 's', 1, 1)`,
  "sessions.workspace_id": `INSERT INTO sessions (id, task_id, agent_id, workspace_id, runtime_id, epoch, state, created_at, updated_at) VALUES ('s-z', '${ID.task}', '${ID.agent}', '${ID.missing}', 'rt-z', 1, 's', 1, 1)`,
  "operations.parent_id": `INSERT INTO operations (id, kind, phase, resource_id, recovery_payload, parent_id, created_at, updated_at) VALUES ('o-x', 'session.spawn', 'intended', 'r-x', '{}', '${ID.missing}', 1, 1)`,
  "operations.task_id": `INSERT INTO operations (id, kind, phase, resource_id, recovery_payload, task_id, created_at, updated_at) VALUES ('o-y', 'session.spawn', 'intended', 'r-y', '{}', '${ID.missing}', 1, 1)`,
  "events.command_id": `INSERT INTO events (aggregate_type, aggregate_id, type, schema_version, occurred_at, command_id, payload_json) VALUES ('t', 'a', 'e', 1, 1, 'no-such-command', '{}')`,
  "events.operation_id": `INSERT INTO events (aggregate_type, aggregate_id, type, schema_version, occurred_at, operation_id, payload_json) VALUES ('t', 'a', 'e', 1, 1, '${ID.missing}', '{}')`,
  // Migration 0003 (KAI-036, outline 1.6).
  "observations.agent_id": `INSERT INTO observations (id, agent_id, source, observed_at, payload_json) VALUES ('ob-x', '${ID.missing}', 'hook', 1, '{}')`,
  "user_prompts.session_id": `INSERT INTO user_prompts (id, session_id, runtime_epoch, agent_id, task_id, project_id, provider, received_at, sha256, bytes, truncated, text) VALUES ('prompt-orphan', '${ID.missing}', 1, '${ID.agent}', '${ID.task}', '${ID.project}', 'fixture', 1, 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', 0, 0, '')`,
  "user_prompts.task_id": `INSERT INTO user_prompts (id, session_id, runtime_epoch, agent_id, task_id, project_id, provider, received_at, sha256, bytes, truncated, text) VALUES ('prompt-orphan', '${ID.session}', 1, '${ID.agent}', '${ID.missing}', '${ID.project}', 'fixture', 1, 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', 0, 0, '')`,
  // Migration 0010 (KAI-094, M12): an offer names a real device once consumed.
  "pairing_offers.device_id": `INSERT INTO pairing_offers (offer_id, code_hash, access, project_scope, created_at, expires_at, state, device_id) VALUES ('offer-orphan', 'h', 'respond', '"all"', 't', 't', 'consumed', '${ID.missing}')`,
  // Migration 0031 (KAI-306, M12): a settings record belongs to a paired device.
  "device_settings.device_id": `INSERT INTO device_settings (device_id, reported_json, reported_at) VALUES ('${ID.missing}', '{}', 't')`,
  // Migration 0014 (KAI-058, outline 2.2): a fact line links its project or task by ID.
  "scoped_data.project_id": `INSERT INTO scoped_data (path, ordinal, scope, target_id, project_id, fact, source, byte_cost, first_seen_at) VALUES ('projects/x/data.md', 1, 'project', 'x', '${ID.missing}', 'f', 'authored', 4, 1)`,
  "scoped_data.task_id": `INSERT INTO scoped_data (path, ordinal, scope, target_id, task_id, fact, source, byte_cost, first_seen_at) VALUES ('tasks/X/data.md', 1, 'task', 'X', '${ID.missing}', 'f', 'authored', 4, 1)`,
  // Migration 0015 (KAI-117, M11): a scheduled run names its schedule.
  "reports.schedule_id": `INSERT INTO reports (id, kind, scope_type, params_json, trigger, schedule_id, phase, started_at, updated_at) VALUES ('report-orphan', 'user', 'all', '{}', 'scheduled', '${ID.missing}', 'running', 1, 1)`,
  // Migrations 0016 and 0018 (KAI-115, M7): an artifact names its project, origin task, workspace, and superseded version; a link its project and origin task.
  "artifacts.project_id": `INSERT INTO artifacts (id, project_id, module_id, origin_task_id, workspace_id, kind, relative_path, hash, size, media_type, retention_class, redaction, producer_kind, producer_id, supersedes, created_at) VALUES ('art-w', '${ID.missing}', NULL, NULL, NULL, 'evidence', 'a.txt', 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', 1, 'text/plain', 'task', 'clean', 'user', NULL, NULL, 1)`,
  "artifacts.origin_task_id": `INSERT INTO artifacts (id, project_id, module_id, origin_task_id, workspace_id, kind, relative_path, hash, size, media_type, retention_class, redaction, producer_kind, producer_id, supersedes, created_at) VALUES ('art-x', '${ID.project}', NULL, '${ID.missing}', NULL, 'evidence', 'a.txt', 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', 1, 'text/plain', 'task', 'clean', 'user', NULL, NULL, 1)`,
  "artifacts.workspace_id": `INSERT INTO artifacts (id, project_id, module_id, origin_task_id, workspace_id, kind, relative_path, hash, size, media_type, retention_class, redaction, producer_kind, producer_id, supersedes, created_at) VALUES ('art-y', '${ID.project}', NULL, '${ID.task}', '${ID.missing}', 'evidence', 'a.txt', 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', 1, 'text/plain', 'task', 'clean', 'user', NULL, NULL, 1)`,
  "artifacts.supersedes": `INSERT INTO artifacts (id, project_id, module_id, origin_task_id, workspace_id, kind, relative_path, hash, size, media_type, retention_class, redaction, producer_kind, producer_id, supersedes, created_at) VALUES ('art-z', '${ID.project}', NULL, '${ID.task}', NULL, 'evidence', 'a.txt', 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', 1, 'text/plain', 'task', 'clean', 'user', NULL, '${ID.missing}', 1)`,
  "library_links.project_id": `INSERT INTO library_links (id, project_id, module_id, origin_task_id, target_kind, target, label, link_type, position, producer_kind, created_at) VALUES ('link-w', '${ID.missing}', NULL, NULL, 'url', 'https://example.com', 'l', 'ref', 1, 'user', 1)`,
  "library_links.origin_task_id": `INSERT INTO library_links (id, project_id, module_id, origin_task_id, target_kind, target, label, link_type, position, producer_kind, created_at) VALUES ('link-x', '${ID.project}', NULL, '${ID.missing}', 'url', 'https://example.com', 'l', 'ref', 1, 'user', 1)`,
  "user_prompts.project_id": `INSERT INTO user_prompts (id, session_id, runtime_epoch, agent_id, task_id, project_id, provider, received_at, sha256, bytes, truncated, text) VALUES ('prompt-orphan', '${ID.session}', 1, '${ID.agent}', '${ID.task}', '${ID.missing}', 'fixture', 1, 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', 0, 0, '')`,
  // Migration 0020 (KAI-128, M8 section 3.7): a schedule names its task; a resume pins its agent (on that task) and session.
  "schedules.task_id": `INSERT INTO schedules (id, action, task_id, title, prompt, provider, provider_options_json, fire_at, created_at, updated_at) VALUES ('sched-orphan', 'launch', '${ID.missing}', 't', 'p', 'claude', '{}', 1, 1, 1)`,
  "schedules.session_id": `INSERT INTO schedules (id, action, task_id, title, prompt, provider, fire_at, expires_at, agent_id, session_id, runtime_epoch, runtime_id, created_at, updated_at) VALUES ('sched-orphan2', 'resume', '${ID.task}', 't', 'p', 'claude', 1, 2, '${ID.agent}', '${ID.missing}', 1, 'rt-1', 1, 1)`,
  "schedules.agent_id,task_id": `INSERT INTO schedules (id, action, task_id, title, prompt, provider, fire_at, expires_at, agent_id, session_id, runtime_epoch, runtime_id, created_at, updated_at) VALUES ('sched-orphan3', 'resume', '${ID.task}', 't', 'p', 'claude', 1, 2, '${ID.agent2}', '${ID.session}', 1, 'rt-1', 1, 1)`,
  // KAI-156 lane F: a former key names a task; a retired prefix belongs to a project.
  "task_key_aliases.task_id": `INSERT INTO task_key_aliases (key, task_id, created_at) VALUES ('OLD-001', '${ID.missing}', 1)`,
};

test("every foreign key refuses an orphan insert, and every foreign key has a fixture", () => {
  const db = fresh();
  try {
    const keys = [];
    for (const table of userTables(db)) {
      const groups = new Map();
      for (const fk of db.pragma(`foreign_key_list(${table})`)) {
        groups.set(fk.id, [...(groups.get(fk.id) ?? []), fk.from]);
        assert.equal(fk.on_delete, "RESTRICT", `${table}.${fk.from} must be ON DELETE RESTRICT`);
      }
      for (const cols of groups.values()) keys.push(`${table}.${cols.join(",")}`);
    }
    assert.deepEqual(keys.sort(), Object.keys(ORPHANS).sort());
    for (const [key, sql] of Object.entries(ORPHANS)) {
      refused(db, sql, /FOREIGN KEY constraint failed/);
      assert.ok(key);
    }
    assert.equal(db.pragma("foreign_key_check").length, 0);
  } finally {
    db.close();
  }
});

// One duplicate per unique key, keyed by "<table>(<columns>)".
const DUPLICATES = {
  // Separate primary-key and open-condition probes; unrelated unique keys stay distinct.
  "completions(id)": `INSERT INTO completions (id, agent_id, session_id, runtime_id, claimed_outcome, validation_artifacts_json, remaining_risks_json, observed_json, verified, review_state, created_at, updated_at) VALUES ('completion-dup', '${ID.agent}', '${ID.session}', 'rt-1', 'done', '[]', '[]', '{}', 0, 'unreviewed', 1, 1), ('completion-dup', '${ID.agent}', '${ID.session}', 'rt-1', 'done', '[]', '[]', '{}', 0, 'unreviewed', 1, 1)`,
  "attention(id)": `INSERT INTO attention (id, scope, agent_id, task_id, session_id, kind, dedupe_key, summary, source, channel, raised_at, status_event_seq, completion_id, updated_at) VALUES ('attention-dup', 'agent', '${ID.agent}', '${ID.task}', '${ID.session}', 'fixture', 'unique-a', 'fixture', 'process', 'runtime', 1, 1, NULL, 1), ('attention-dup', 'agent', '${ID.agent}', '${ID.task}', '${ID.session}', 'fixture', 'unique-b', 'fixture', 'process', 'runtime', 1, 1, NULL, 1)`,
  "attention(dedupe_key)": `INSERT INTO attention (id, scope, agent_id, task_id, session_id, kind, dedupe_key, summary, source, channel, raised_at, status_event_seq, completion_id, updated_at) VALUES ('attention-unique-a', 'agent', '${ID.agent}', '${ID.task}', '${ID.session}', 'fixture', 'same-open', 'fixture', 'process', 'runtime', 1, 1, NULL, 1), ('attention-unique-b', 'agent', '${ID.agent}', '${ID.task}', '${ID.session}', 'fixture', 'same-open', 'fixture', 'process', 'runtime', 1, 1, NULL, 1)`,
  // Usage/status migrations: every new primary key gets two otherwise-valid rows.
  "usage_events(id,revision)": `INSERT INTO usage_events (id, revision, ts, source, component, characters, estimated_input_tokens, estimate_method) VALUES ('usage-dup', 1, 1, 'fixture', 'fixture', 0, 0, 'chars/4'), ('usage-dup', 1, 1, 'fixture', 'fixture', 0, 0, 'chars/4')`,
  "status_feedback(id)": `INSERT INTO status_feedback (id, ts, agent_id, task_id, session_id, runtime_epoch, provider, surface, verdict, shown_arm, shown_view_json, arms_json) VALUES ('feedback-dup', 1, '${ID.agent}', '${ID.task}', '${ID.session}', 1, 'fixture', 'cli', 'right', 'control', '{}', '{}'), ('feedback-dup', 1, '${ID.agent}', '${ID.task}', '${ID.session}', 1, 'fixture', 'cli', 'right', 'control', '{}', '{}')`,
  "status_samples(id)": `INSERT INTO status_samples (id, ts, agent_id, session_id, runtime_epoch, arms_json) VALUES ('sample-dup', 1, '${ID.agent}', '${ID.session}', 1, '{}'), ('sample-dup', 1, '${ID.agent}', '${ID.session}', 1, '{}')`,
  "status_expiry_estimates(provider,source,computed_at)": `INSERT INTO status_expiry_estimates (provider, source, p95_s, sample_count, computed_at, window_from) VALUES ('fixture', 'hook', 0, 1, 1, 1), ('fixture', 'hook', 0, 1, 1, 1)`,
  "projects(id)": `INSERT INTO projects (id, name, created_at) VALUES ('${ID.project}', 'dup', 1)`,
  // Migration 0013 (KAI-110 lane 3): one statement, two projects sharing only the task prefix.
  "projects(task_prefix)": `INSERT INTO projects (id, name, created_at, task_prefix) VALUES ('p-prefix-a', 'a', 1, 'DUP'), ('p-prefix-b', 'b', 1, 'DUP')`,
  "repositories(id)": `INSERT INTO repositories (id, machine_id, common_dir, primary_path, created_at) VALUES ('${ID.repo}', 'm2', '/q/.git', '/q', 1)`,
  "repositories(machine_id,common_dir)": `INSERT INTO repositories (id, machine_id, common_dir, primary_path, created_at) VALUES ('r-dup', 'm', '/r/.git', '/r2', 1)`,
  "project_repositories(project_id,repository_id)": `INSERT INTO project_repositories VALUES ('${ID.project}', '${ID.repo}')`,
  "tasks(id)": `INSERT INTO tasks (id, project_id, key, title, status, order_key, created_at, updated_at) VALUES ('${ID.task}', '${ID.project}', 'K-9', 't', 's', 'o', 1, 1)`,
  "tasks(key)": `INSERT INTO tasks (id, project_id, key, title, status, order_key, created_at, updated_at) VALUES ('t-dup', '${ID.project}', 'K-1', 't', 's', 'o', 1, 1)`,
  "agents(id)": `INSERT INTO agents (id, task_id, provider, created_at, updated_at) VALUES ('${ID.agent}', '${ID.task2}', 'p', 1, 1)`,
  "agents(id,task_id)": `INSERT INTO agents (id, task_id, provider, created_at, updated_at) VALUES ('${ID.agent}', '${ID.task}', 'p', 1, 1)`,
  "agents(provider,provider_session_id)": `INSERT INTO agents (id, task_id, provider, provider_session_id, created_at, updated_at) VALUES ('a-dup', '${ID.task2}', 'claude', 'ps-1', 1, 1)`,
  "workspaces(id)": `INSERT INTO workspaces (id, repository_id, task_id, kind, machine_id, immutable_path, state, created_at, updated_at) VALUES ('${ID.workspace}', '${ID.repo}', '${ID.task}', 'linked', 'm', '/other', 'ready', 1, 1)`,
  "workspaces(machine_id,immutable_path)": `INSERT INTO workspaces (id, repository_id, task_id, kind, machine_id, immutable_path, state, created_at, updated_at) VALUES ('w-dup', '${ID.repo}', '${ID.task}', 'linked', 'm', '/r/w1', 'ready', 1, 1)`,
  "workspace_assignments(agent_id)": `INSERT INTO workspace_assignments VALUES ('${ID.agent}', '${ID.workspace2}', 1)`,
  "workspace_assignments(workspace_id)": `INSERT INTO workspace_assignments VALUES ('${ID.agent2}', '${ID.workspace}', 1)`,
  "sessions(id)": `INSERT INTO sessions (id, task_id, agent_id, workspace_id, runtime_id, epoch, state, created_at, updated_at) VALUES ('${ID.session}', '${ID.task}', '${ID.agent}', '${ID.workspace}', 'rt-2', 1, 's', 1, 1)`,
  "sessions(runtime_id)": `INSERT INTO sessions (id, task_id, agent_id, workspace_id, runtime_id, epoch, state, created_at, updated_at) VALUES ('s-dup', '${ID.task}', '${ID.agent}', '${ID.workspace}', 'rt-1', 1, 's', 1, 1)`,
  // Both hashes stay present; the other token and every existing key remain distinct.
  "sessions(hook_token_hash)": `UPDATE sessions SET hook_token_hash = '${"a".repeat(64)}', report_token_hash = '${"b".repeat(64)}' WHERE id = '${ID.session}'; INSERT INTO sessions (id, task_id, agent_id, workspace_id, runtime_id, epoch, state, hook_token_hash, report_token_hash, created_at, updated_at) VALUES ('s-hook-dup', '${ID.task}', '${ID.agent}', '${ID.workspace}', 'rt-hook-dup', 1, 'running', '${"a".repeat(64)}', '${"c".repeat(64)}', 1, 1)`,
  "sessions(report_token_hash)": `UPDATE sessions SET hook_token_hash = '${"a".repeat(64)}', report_token_hash = '${"b".repeat(64)}' WHERE id = '${ID.session}'; INSERT INTO sessions (id, task_id, agent_id, workspace_id, runtime_id, epoch, state, hook_token_hash, report_token_hash, created_at, updated_at) VALUES ('s-report-dup', '${ID.task}', '${ID.agent}', '${ID.workspace}', 'rt-report-dup', 1, 'running', '${"c".repeat(64)}', '${"b".repeat(64)}', 1, 1)`,
  "command_receipts(command_id)": `INSERT INTO command_receipts VALUES ('cmd-1', 'x', 'h', 'r', '{}', 1)`,
  "operations(id)": `INSERT INTO operations (id, kind, phase, resource_id, recovery_payload, created_at, updated_at) VALUES ('${ID.op}', 'session.spawn', 'applied', 'r-z', '{}', 1, 1)`,
  "operations(command_id)": `INSERT INTO operations (id, kind, phase, resource_id, recovery_payload, command_id, command_type, input_hash, client_role, created_at, updated_at) VALUES ('o-dup', 'session.spawn', 'applied', 'r-w', '{}', 'cmd-op', 'x', 'h', 'r', 1, 1)`,
  "operations(resource_id)": `INSERT INTO operations (id, kind, phase, resource_id, recovery_payload, created_at, updated_at) VALUES ('o-open', 'workspace.provision', 'applying', '${ID.agent}', '{}', 1, 1)`,
  "events(seq)": `INSERT INTO events (seq, aggregate_type, aggregate_id, type, schema_version, occurred_at, payload_json) VALUES (1, 't', 'a', 'e', 1, 1, '{}')`,
  "schema_migrations(version)": `INSERT INTO schema_migrations VALUES (99, 'dup', 'c', 1, 'test')`,
  // Migration 0002 (KAI-035, outline 1.4): one statement, two rows with the same path.
  "context_files(path)": `INSERT INTO context_files (path, scope, kind, class, state, first_seen_at, last_seen_at, changed_at) VALUES ('user/data.md', 'user', 'data', 'authored', 'present', 1, 1, 1), ('user/data.md', 'user', 'data', 'authored', 'present', 1, 1, 1)`,
  // Migration 0003 (KAI-036, outline 1.6): one statement, two rows with the same id.
  "observations(id)": `INSERT INTO observations (id, agent_id, source, observed_at, payload_json) VALUES ('ob-dup', '${ID.agent}', 'hook', 1, '{}'), ('ob-dup', '${ID.agent}', 'hook', 1, '{}')`,
  // Migration 0010 (KAI-094, M12): one statement, two rows sharing only the key under test.
  "remote_settings(id)": `INSERT INTO remote_settings (id, updated_at) VALUES (1, 't'), (1, 't')`,
  "devices(device_id)": `INSERT INTO devices (device_id, label, public_key_jwk, key_thumbprint, access, project_scope, created_at) VALUES ('dev-dup', 'a', '{}', 'thumb-a', 'observe', '"all"', 't'), ('dev-dup', 'b', '{}', 'thumb-b', 'observe', '"all"', 't')`,
  "devices(key_thumbprint)": `INSERT INTO devices (device_id, label, public_key_jwk, key_thumbprint, access, project_scope, created_at) VALUES ('dev-a', 'a', '{}', 'thumb-same', 'observe', '"all"', 't'), ('dev-b', 'b', '{}', 'thumb-same', 'observe', '"all"', 't')`,
  "pairing_offers(offer_id)": `INSERT INTO pairing_offers (offer_id, code_hash, access, project_scope, created_at, expires_at, state) VALUES ('offer-dup', 'h1', 'respond', '"all"', 't', 't', 'open'), ('offer-dup', 'h2', 'respond', '"all"', 't', 't', 'open')`,
  // Migration 0031 (KAI-306, M12): one settings record per device.
  "device_settings(device_id)": `INSERT INTO devices (device_id, label, public_key_jwk, key_thumbprint, access, project_scope, created_at) VALUES ('dev-set', 'a', '{}', 'thumb-set', 'observe', '"all"', 't'); INSERT INTO device_settings (device_id, reported_json, reported_at) VALUES ('dev-set', '{}', 't'), ('dev-set', '{}', 't')`,
  // Migration 0025 (KAI-193 L2, M21 section 6): one statement, two rows sharing only the key under test.
  "peer_hosts(key_thumbprint)": `INSERT INTO peer_hosts (key_thumbprint, host_id, label, public_key_jwk, github_user_id, peer_set_id, approved_by, approved_at, approver_signature) VALUES ('thumb-same', 'host-a', 'a', '{}', 1, 'set', 'host-a', 't', 's'), ('thumb-same', 'host-b', 'b', '{}', 1, 'set', 'host-a', 't', 's')`,
  "peer_joins(join_id)": `INSERT INTO peer_joins (join_id, direction, host_id, label, public_key_jwk, key_thumbprint, github_user_id, joiner_nonce, member_nonce, member_host_id, member_label, member_key_jwk, peer_set_id, state, created_at, expires_at) VALUES ('join-dup', 'in', 'host-a', 'a', '{}', 'thumb-a', 1, 'n1', 'm1', 'host-m', 'm', '{}', 'set', 'pending', 't', 't'), ('join-dup', 'out', 'host-b', 'b', '{}', 'thumb-b', 1, 'n2', 'm2', 'host-m', 'm', '{}', 'set', 'pending', 't', 't')`,
  "peer_settings(id)": `INSERT INTO peer_settings (id, enabled, updated_at) VALUES (1, 0, 't'), (1, 1, 't')`,
  // Migration 0014 (KAI-058, outline 2.2): one statement, two fact rows at the same path and ordinal.
  "scoped_data(path,ordinal)": `INSERT INTO scoped_data (path, ordinal, scope, target_id, fact, source, byte_cost, first_seen_at) VALUES ('projects/p/data.md', 1, 'project', 'p', 'a', 'authored', 4, 1), ('projects/p/data.md', 1, 'project', 'p', 'b', 'authored', 4, 1)`,
  // Migration 0015 (KAI-117, M11): one statement, two rows sharing only the key under test.
  "report_schedules(id)": `INSERT INTO report_schedules (id, kind, scope_type, params_json, cadence, at_minute, next_run_at, created_at, updated_at) VALUES ('sched-dup', 'user', 'all', '{}', 'daily', 0, 1, 1, 1), ('sched-dup', 'latency', 'all', '{}', 'daily', 60, 1, 1, 1)`,
  "reports(id)": `INSERT INTO reports (id, kind, scope_type, params_json, trigger, phase, started_at, updated_at, finished_at) VALUES ('report-dup', 'user', 'all', '{}', 'on_demand', 'completed', 1, 1, 1), ('report-dup', 'latency', 'all', '{}', 'on_demand', 'completed', 1, 1, 1)`,
  // At most one running run per kind and scope (M11 section 4 rule 6); the third column is ifnull(scope_id, '').
  "reports(kind,scope_type,)": `INSERT INTO reports (id, kind, scope_type, params_json, trigger, phase, started_at, updated_at) VALUES ('report-run-a', 'user', 'all', '{}', 'on_demand', 'running', 1, 1), ('report-run-b', 'user', 'all', '{}', 'on_demand', 'running', 1, 1)`,
  // Migrations 0016 and 0018 (KAI-115, M7): one statement, two rows sharing only the key under test.
  "artifacts(id)": `INSERT INTO artifacts (id, project_id, module_id, origin_task_id, workspace_id, kind, relative_path, hash, size, media_type, retention_class, redaction, producer_kind, producer_id, supersedes, created_at) VALUES ('art-dup', '${ID.project}', NULL, '${ID.task}', NULL, 'evidence', 'a.txt', 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', 1, 'text/plain', 'task', 'clean', 'user', NULL, NULL, 1), ('art-dup', '${ID.project}', NULL, '${ID.task}', NULL, 'evidence', 'a.txt', 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', 1, 'text/plain', 'task', 'clean', 'user', NULL, NULL, 1)`,
  "artifacts(supersedes)": `INSERT INTO artifacts (id, project_id, module_id, origin_task_id, workspace_id, kind, relative_path, hash, size, media_type, retention_class, redaction, producer_kind, producer_id, supersedes, created_at) VALUES ('art-base', '${ID.project}', NULL, '${ID.task}', NULL, 'evidence', 'a.txt', 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', 1, 'text/plain', 'task', 'clean', 'user', NULL, NULL, 1), ('art-v1', '${ID.project}', NULL, '${ID.task}', NULL, 'evidence', 'a.txt', 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', 1, 'text/plain', 'task', 'clean', 'user', NULL, 'art-base', 1), ('art-v2', '${ID.project}', NULL, '${ID.task}', NULL, 'evidence', 'a.txt', 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', 1, 'text/plain', 'task', 'clean', 'user', NULL, 'art-base', 1)`,
  "library_links(id)": `INSERT INTO library_links (id, project_id, module_id, origin_task_id, target_kind, target, label, link_type, position, producer_kind, created_at) VALUES ('link-dup', '${ID.project}', NULL, NULL, 'url', 'https://a', 'a', 'ref', 1, 'user', 1), ('link-dup', '${ID.project}', NULL, NULL, 'url', 'https://b', 'b', 'ref', 2, 'user', 1)`,
  "library_links(project_id,position)": `INSERT INTO library_links (id, project_id, module_id, origin_task_id, target_kind, target, label, link_type, position, producer_kind, created_at) VALUES ('link-a', '${ID.project}', NULL, NULL, 'url', 'https://a', 'a', 'ref', 1, 'user', 1), ('link-b', '${ID.project}', NULL, NULL, 'url', 'https://b', 'b', 'ref', 1, 'user', 1)`,
  "user_prompts(id)": `INSERT INTO user_prompts (id, session_id, runtime_epoch, agent_id, task_id, project_id, provider, received_at, sha256, bytes, truncated, text) VALUES ('prompt-dup', '${ID.session}', 1, '${ID.agent}', '${ID.task}', '${ID.project}', 'fixture', 1, 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', 0, 0, ''), ('prompt-dup', '${ID.session}', 1, '${ID.agent}', '${ID.task}', '${ID.project}', 'fixture', 1, 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', 0, 0, '')`,
  // Migration 0020 (KAI-128, M8 section 3.7): one statement, two rows sharing only the key under test.
  "schedules(id)": `INSERT INTO schedules (id, action, task_id, title, prompt, provider, provider_options_json, fire_at, created_at, updated_at) VALUES ('sched-dup', 'launch', '${ID.task}', 't', 'p', 'claude', '{}', 1, 1, 1), ('sched-dup', 'launch', '${ID.task}', 't2', 'p2', 'codex', '{}', 2, 1, 1)`,
  "schedule_runs(id)": `INSERT INTO schedule_runs (id, action, kind, title, scheduled_at, recorded_at, outcome) VALUES ('run-dup', 'launch', 'timer', 't', 1, 1, 'completed'), ('run-dup', 'resume', 'timer', 't2', 2, 2, 'failed')`,
  // Migration 0024 (KAI-193 L1, M21): one statement, two rows sharing only the key under test.
  "sync_host(id)": `INSERT INTO sync_host (id, host_id, label, created_at) VALUES (1, 'h-a', 'a', 1), (1, 'h-b', 'b', 1)`,
  "sync_changes(seq)": `INSERT INTO sync_changes (seq, origin_host_id, origin_seq, hlc, table_name, row_id, op, fields_json, schema_version, received_at) VALUES (7, 'h-a', 1, 'x', 'tasks', 'r', 'upsert', '{}', 24, 1), (7, 'h-a', 2, 'x', 'tasks', 'r', 'upsert', '{}', 24, 1)`,
  "sync_changes(origin_host_id,origin_seq)": `INSERT INTO sync_changes (origin_host_id, origin_seq, hlc, table_name, row_id, op, fields_json, schema_version, received_at) VALUES ('h-a', 1, 'x', 'tasks', 'r1', 'upsert', '{}', 24, 1), ('h-a', 1, 'y', 'tasks', 'r2', 'delete', '{}', 24, 1)`,
  "sync_log_floor(origin_host_id)": `INSERT INTO sync_log_floor VALUES ('h-a', 1), ('h-a', 2)`,
  "sync_field_clocks(table_name,row_id,field)": `INSERT INTO sync_field_clocks VALUES ('tasks', 'r', 'title', 'x'), ('tasks', 'r', 'title', 'y')`,
  "sync_rows(table_name,row_id)": `INSERT INTO sync_rows (table_name, row_id, origin_host_id, created_hlc) VALUES ('tasks', 'r', 'h-a', 'x'), ('tasks', 'r', 'h-b', 'y')`,
  "sync_vectors(peer_host_id,origin_host_id)": `INSERT INTO sync_vectors VALUES ('h-a', 'h-b', 1, 1), ('h-a', 'h-b', 2, 1)`,
  "sync_reactions(id)": `INSERT INTO sync_reactions (id, applied, key_changes) VALUES (7, '[]', '[]'), (7, '[]', '[]')`,
  "sync_pending_rows(table_name,row_id)": `INSERT INTO sync_pending_rows (table_name, row_id, row_json, reason, parked_at) VALUES ('tasks', 'r1', '{}', 'parent', 1), ('tasks', 'r1', '{}', 'constraint', 1)`,
  "sync_pending(origin_host_id,origin_seq)": `INSERT INTO sync_pending (origin_host_id, origin_seq, reason, parked_at) VALUES ('h-a', 1, 'parent', 1), ('h-a', 1, 'fields', 1)`,
  "sync_peers(host_id)": `INSERT INTO sync_peers (host_id, label) VALUES ('h-a', 'a'), ('h-a', 'b')`,
  "sync_subscriptions(project_id)": `INSERT INTO sync_subscriptions (project_id, subscribed_at) VALUES ('p-sub', 1), ('p-sub', 2)`,
  // KAI-193 L3 (0026): the file manifest, this Mac's disk state, and conflict copies.
  "sync_files(id)": `INSERT INTO sync_files (id, scope, owner_id, project_id, path, sha256, size, hlc, origin_host_id) VALUES ('f-1', 'user', NULL, 'p', 'a.md', 's1', 1, 'x', 'h-a'), ('f-1', 'user', NULL, 'p', 'b.md', 's2', 1, 'y', 'h-b')`,
  "sync_files_local(id)": `INSERT INTO sync_files_local (id, updated_at) VALUES ('f-1', 1), ('f-1', 2)`,
  "sync_file_conflicts(id)": `INSERT INTO sync_file_conflicts (id, file_id, project_id, scope, owner_id, path, copy_path, kept_sha256, kept_hlc, kept_origin, copy_sha256, copy_hlc, copy_origin, created_at, created_by) VALUES ('c-1', 'f', 'p', 'user', NULL, 'a.md', 'a.conflict.md', 's', 'x', 'h-a', 't', 'y', 'h-b', 1, 'h-a'), ('c-1', 'f', 'p', 'user', NULL, 'b.md', 'b.conflict.md', 's', 'x', 'h-a', 't', 'y', 'h-b', 1, 'h-a')`,
  "peer_repositories(host_id,id)": `INSERT INTO peer_repositories (host_id, id) VALUES ('h-a', 'x'), ('h-a', 'x')`,
  "peer_project_repositories(host_id,id)": `INSERT INTO peer_project_repositories (host_id, id) VALUES ('h-a', 'x'), ('h-a', 'x')`,
  "peer_agents(host_id,id)": `INSERT INTO peer_agents (host_id, id) VALUES ('h-a', 'x'), ('h-a', 'x')`,
  "peer_sessions(host_id,id)": `INSERT INTO peer_sessions (host_id, id) VALUES ('h-a', 'x'), ('h-a', 'x')`,
  // Migration 0032 (KAI-327): one folder per project.
  "project_folders(project_id)": `INSERT INTO project_folders (project_id, path) VALUES ('${ID.project}', '/a'), ('${ID.project}', '/b')`,
  // Migration 0033 (KAI-340): one purge guard row per project.
  "project_purge_guard(project_id)": `INSERT INTO project_purge_guard (project_id) VALUES ('${ID.project}'), ('${ID.project}')`,
  "peer_workspaces(host_id,id)": `INSERT INTO peer_workspaces (host_id, id) VALUES ('h-a', 'x'), ('h-a', 'x')`,
  "peer_attention(host_id,id)": `INSERT INTO peer_attention (host_id, id) VALUES ('h-a', 'x'), ('h-a', 'x')`,
  "peer_completions(host_id,id)": `INSERT INTO peer_completions (host_id, id) VALUES ('h-a', 'x'), ('h-a', 'x')`,
  "peer_schedules(host_id,id)": `INSERT INTO peer_schedules (host_id, id) VALUES ('h-a', 'x'), ('h-a', 'x')`,
  "peer_reports(host_id,id)": `INSERT INTO peer_reports (host_id, id) VALUES ('h-a', 'x'), ('h-a', 'x')`,
  "peer_usage_events(host_id,id)": `INSERT INTO peer_usage_events (host_id, id) VALUES ('h-a', 'x'), ('h-a', 'x')`,
  // Migration 0029 (KAI-156 lane F): task_key_aliases by key, and by upper(key).
  "task_key_aliases(key)": `INSERT INTO task_key_aliases (key, task_id, created_at) VALUES ('OLD-001', '${ID.task}', 1), ('OLD-001', '${ID.task}', 2)`,
  "task_key_aliases()": `INSERT INTO task_key_aliases (key, task_id, created_at) VALUES ('OLD-002', '${ID.task}', 1), ('old-002', '${ID.task}', 2)`,
};

test("every unique key refuses a duplicate, and every unique key has a fixture", () => {
  const db = fresh();
  try {
    const keys = [];
    for (const table of userTables(db)) {
      if (table === "operation_transitions") continue; // fixed by trigger; see the transitions test
      for (const index of db.pragma(`index_list(${table})`)) {
        if (!index.unique) continue;
        const cols = db.pragma(`index_info(${index.name})`).map((c) => c.name);
        keys.push(`${table}(${cols.join(",")})`);
      }
      const pk = db.pragma(`table_info(${table})`).filter((c) => c.pk > 0).sort((a, b) => a.pk - b.pk).map((c) => c.name);
      if (pk.length > 0 && !keys.includes(`${table}(${pk.join(",")})`)) keys.push(`${table}(${pk.join(",")})`);
    }
    assert.deepEqual([...new Set(keys)].sort(), Object.keys(DUPLICATES).sort());
    for (const sql of Object.values(DUPLICATES)) {
      refused(db, sql, /UNIQUE constraint failed|PRIMARY KEY/);
    }
    // Positive control: a terminal operation does not hold its resource.
    db.exec(`INSERT INTO operations (id, kind, phase, resource_id, recovery_payload, created_at, updated_at) VALUES ('o-ok', 'workspace.provision', 'applied', '${ID.agent}', '{}', 1, 1)`);
  } finally {
    db.close();
  }
});

const IMMUTABLE = [
  ["workspaces", "repository_id", `'${ID.missing}'`, ID.workspace, "workspace identity is immutable"],
  ["workspaces", "task_id", `'${ID.task2}'`, ID.workspace, "workspace identity is immutable"],
  ["workspaces", "kind", "'primary'", ID.workspace, "workspace identity is immutable"],
  ["workspaces", "machine_id", "'m2'", ID.workspace, "workspace identity is immutable"],
  ["workspaces", "immutable_path", "'/moved'", ID.workspace, "workspace identity is immutable"],
  ["workspaces", "branch", "'b2'", ID.workspace, "workspace identity is immutable"],
  ["workspace_assignments", "agent_id", `'${ID.agent2}'`, ID.agent, "workspace assignment is immutable", "agent_id"],
  ["workspace_assignments", "workspace_id", `'${ID.workspace2}'`, ID.agent, "workspace assignment is immutable", "agent_id"],
  ["workspace_assignments", "assigned_at", "2", ID.agent, "workspace assignment is immutable", "agent_id"],
  ["tasks", "project_id", `'${ID.project2}'`, ID.task, "task identity is immutable"],
  ["tasks", "key", "'K-NEW'", ID.task, "task identity is immutable"],
  ["agents", "task_id", `'${ID.task2}'`, ID.agent, "agent identity is immutable"],
  ["agents", "provider", "'codex'", ID.agent, "agent identity is immutable"],
  ["agents", "provider_session_id", "'ps-2'", ID.agent, "agent identity is immutable"],
  ["sessions", "task_id", `'${ID.task2}'`, ID.session, "session identity is immutable"],
  ["sessions", "agent_id", `'${ID.agent2}'`, ID.session, "session identity is immutable"],
  ["sessions", "workspace_id", `'${ID.workspace2}'`, ID.session, "session identity is immutable"],
  ["operations", "id", "'o-renamed'", ID.op, "operation identity is immutable"],
  ["operations", "kind", "'session.spawn'", ID.op, "operation identity is immutable"],
  ["operations", "resource_id", "'r-new'", ID.op, "operation identity is immutable"],
  ["operations", "parent_id", `'${ID.op}'`, ID.op, "operation identity is immutable"],
  ["operations", "command_id", "'cmd-new'", ID.op, "operation identity is immutable"],
  ["operations", "command_type", "'y'", ID.op, "operation identity is immutable"],
  ["operations", "input_hash", "'h2'", ID.op, "operation identity is immutable"],
  ["operations", "client_role", "'r2'", ID.op, "operation identity is immutable"],
];

test("every section 4.3 immutable column refuses a changed value, through its trigger", () => {
  const db = fresh();
  try {
    for (const [table, column, value, id, message, key = "id"] of IMMUTABLE) {
      refused(db, `UPDATE ${table} SET ${column} = ${value} WHERE ${key} = '${id}'`, new RegExp(message));
    }
    // Positive controls: rewriting the same identity passes, and a null provider_session_id is set once.
    db.exec(`UPDATE workspaces SET immutable_path = '/r/w1', branch = 'b1', state = 'missing', revision = revision + 1 WHERE id = '${ID.workspace}'`);
    db.exec(`UPDATE agents SET provider_session_id = 'ps-9' WHERE id = '${ID.agent2}'`);
    db.exec(`UPDATE tasks SET title = 'renamed', revision = revision + 1 WHERE id = '${ID.task}'`);
    refused(db, `UPDATE agents SET provider_session_id = NULL WHERE id = '${ID.agent2}'`, /agent identity is immutable/);
  } finally {
    db.close();
  }
});

test("a task key changes only with key_epoch + 1, and never onto another task's alias (0024, 0029)", () => {
  const db = fresh();
  try {
    // Option A (KAI-156): the rekey writes the old key as an alias, then renames with key_epoch + 1.
    const before = db.prepare(`SELECT key, key_epoch FROM tasks WHERE id = '${ID.task}'`).get();
    db.exec("BEGIN");
    db.exec(`INSERT INTO task_key_aliases (key, task_id, created_at) VALUES ('${before.key}', '${ID.task}', 1)`);
    db.exec(`UPDATE tasks SET key = 'K-NEW', renamed_from = '${before.key}', key_epoch = key_epoch + 1 WHERE id = '${ID.task}'`);
    db.exec("COMMIT");
    assert.deepEqual(db.prepare(`SELECT task_id FROM task_key_aliases WHERE key = '${before.key}'`).get(), { task_id: ID.task });
    assert.equal(db.prepare(`SELECT key_epoch FROM tasks WHERE id = '${ID.task}'`).get().key_epoch, before.key_epoch + 1);
    // 0024's rule still holds: no key change without key_epoch + 1.
    refused(db, `UPDATE tasks SET key = 'K-OTHER' WHERE id = '${ID.task}'`, /task identity is immutable/);
    // 0029: a task may not take a key that is another task's alias, in any case spelling.
    refused(db, `UPDATE tasks SET key = lower('${before.key}'), key_epoch = key_epoch + 1 WHERE id = '${ID.task2}'`, /task identity is immutable/);
    // The aliased task itself may return to its former key (the alias row stays; it is inert).
    db.exec(`UPDATE tasks SET key = '${before.key}', key_epoch = key_epoch + 1 WHERE id = '${ID.task}'`);
  } finally {
    if (db.inTransaction) db.exec("ROLLBACK");
    db.close();
  }
});

const PHASES = ["intended", "applying", "compensating", "review", "applied", "failed", "compensated", "resolved"];
const LEGAL = new Set([
  "intended>applying", "intended>failed", "intended>review",
  "applying>applying", "applying>applied", "applying>failed", "applying>compensating", "applying>review",
  "compensating>compensating", "compensating>compensated", "compensating>review",
  "review>resolved",
]);
const PATH_TO = {
  intended: [],
  applying: ["applying"],
  compensating: ["applying", "compensating"],
  review: ["review"],
  applied: ["applying", "applied"],
  failed: ["failed"],
  compensated: ["applying", "compensating", "compensated"],
  resolved: ["review", "resolved"],
};

test("every illegal phase pair is refused and every legal pair passes (section 6.2)", () => {
  const db = fresh();
  try {
    assert.deepEqual(new Set(db.prepare("SELECT from_phase || '>' || to_phase FROM operation_transitions").pluck().all()), LEGAL);
    let n = 0;
    let illegal = 0;
    let legal = 0;
    for (const from of PHASES) {
      for (const to of PHASES) {
        const id = `phase-${n++}`;
        db.exec(`INSERT INTO operations (id, kind, phase, resource_id, recovery_payload, created_at, updated_at) VALUES ('${id}', 'session.spawn', 'intended', '${id}', '{}', 1, 1)`);
        for (const step of PATH_TO[from]) db.exec(`UPDATE operations SET phase = '${step}' WHERE id = '${id}'`);
        const sql = `UPDATE operations SET phase = '${to}' WHERE id = '${id}'`;
        if (LEGAL.has(`${from}>${to}`)) {
          db.exec(sql);
          legal += 1;
        } else {
          refused(db, sql, /illegal operation phase transition/);
          illegal += 1;
        }
      }
    }
    assert.equal(illegal, 52);
    assert.equal(legal, 12);
    // intended -> review is legal (the maintainer's answer); intended -> compensating is not.
    assert.ok(LEGAL.has("intended>review") && !LEGAL.has("intended>compensating"));
  } finally {
    db.close();
  }
});

test("operation_transitions refuses insert, update, and delete", () => {
  const db = fresh();
  try {
    refused(db, "INSERT INTO operation_transitions VALUES ('intended', 'compensating')", /fixed by migration/);
    refused(db, "UPDATE operation_transitions SET to_phase = 'applied' WHERE from_phase = 'review'", /fixed by migration/);
    refused(db, "DELETE FROM operation_transitions WHERE from_phase = 'review'", /fixed by migration/);
  } finally {
    db.close();
  }
});

test("events are append-only", () => {
  const db = fresh();
  try {
    refused(db, "UPDATE events SET type = 'x'", /append-only/);
    refused(db, "DELETE FROM events", /append-only/);
  } finally {
    db.close();
  }
});

test("recovery_payload over 64 KiB is refused by the worker before it writes, and by CHECK", () => {
  const db = fresh();
  try {
    const big = JSON.stringify({ blob: "x".repeat(RECOVERY_PAYLOAD_LIMIT) });
    refused(db, `INSERT INTO operations (id, kind, phase, resource_id, recovery_payload, created_at, updated_at) VALUES ('o-big', 'session.spawn', 'intended', 'r-big', '${big}', 1, 1)`, /CHECK constraint failed/);
    const writer = new Writer(db);
    writer.register({
      handlers: {
        open: (tx, payload) => tx.openOperation("session.spawn", "r-big2", payload),
        grow: (tx, { id }) => tx.advanceOperation(id, "applying", { payload_patch: { blob: "y".repeat(RECOVERY_PAYLOAD_LIMIT) } }),
      },
    });
    assert.throws(() => writer.apply("open", { blob: "x".repeat(RECOVERY_PAYLOAD_LIMIT) }), (e) => e.code === "S_CONSTRAINT" && /recovery_payload/.test(e.message));
    const { result: id } = writer.apply("open", { small: true });
    assert.throws(() => writer.apply("grow", { id }), (e) => e.code === "S_CONSTRAINT" && /recovery_payload/.test(e.message));
    assert.equal(db.prepare("SELECT phase FROM operations WHERE id = ?").get(id).phase, "intended");
    // Exactly at the limit passes the CHECK.
    const exact = JSON.stringify({ b: "" });
    const pad = "z".repeat(RECOVERY_PAYLOAD_LIMIT - exact.length);
    db.prepare("INSERT INTO operations (id, kind, phase, resource_id, recovery_payload, created_at, updated_at) VALUES ('o-exact', 'session.spawn', 'applied', 'r-e', ?, 1, 1)").run(JSON.stringify({ b: pad }));
  } finally {
    db.close();
  }
});

test("CHECK constraints hold the M5-owned vocabularies and shapes", () => {
  const db = fresh();
  try {
    refused(db, `INSERT INTO workspaces (id, repository_id, task_id, kind, machine_id, immutable_path, state, created_at, updated_at) VALUES ('w-k', '${ID.repo}', '${ID.task}', 'shared', 'm', '/k', 'ready', 1, 1)`, /CHECK/);
    refused(db, `INSERT INTO workspaces (id, repository_id, task_id, kind, machine_id, immutable_path, state, created_at, updated_at) VALUES ('w-s', '${ID.repo}', '${ID.task}', 'linked', 'm', '/s', 'gone', 1, 1)`, /CHECK/);
    refused(db, `INSERT INTO workspaces (id, repository_id, task_id, kind, machine_id, immutable_path, state, created_at, updated_at) VALUES ('w-p', '${ID.repo}', '${ID.task}', 'primary', 'm', '/p', 'ready', 1, 1)`, /CHECK/);
    refused(db, `INSERT INTO workspaces (id, repository_id, task_id, kind, machine_id, immutable_path, state, created_at, updated_at) VALUES ('w-l', '${ID.repo}', NULL, 'linked', 'm', '/l', 'ready', 1, 1)`, /CHECK/);
    refused(db, `INSERT INTO operations (id, kind, phase, resource_id, recovery_payload, created_at, updated_at) VALUES ('o-ph', 'session.spawn', 'done', 'r-ph', '{}', 1, 1)`, /CHECK/);
    refused(db, `INSERT INTO operations (id, kind, phase, resource_id, recovery_payload, command_id, created_at, updated_at) VALUES ('o-c', 'session.spawn', 'intended', 'r-c', '{}', 'cmd-half', 1, 1)`, /CHECK/);
    refused(db, `INSERT INTO operations (id, kind, phase, resource_id, recovery_payload, created_at, updated_at) VALUES ('o-j', 'session.spawn', 'intended', 'r-j', '{not json', 1, 1)`, /CHECK/);
    refused(db, `UPDATE sessions SET epoch = 0 WHERE id = '${ID.session}'`, /CHECK/);
    refused(db, `UPDATE sessions SET terminating = 2 WHERE id = '${ID.session}'`, /CHECK/);
    refused(db, `UPDATE sessions SET exit_json = '{bad' WHERE id = '${ID.session}'`, /CHECK/);
    refused(db, `INSERT INTO events (aggregate_type, aggregate_id, type, schema_version, occurred_at, payload_json) VALUES ('t', 'a', 'e', 1, 1, 'nope')`, /CHECK/);
    refused(db, `INSERT INTO sessions (id, task_id, agent_id, workspace_id, runtime_id, epoch, state, created_at, updated_at) VALUES ('s-n', '${ID.task}', NULL, '${ID.workspace}', 'rt-n', 1, 's', 1, 1)`, /NOT NULL/);
    refused(db, `INSERT INTO sessions (id, task_id, agent_id, workspace_id, runtime_id, epoch, state, created_at, updated_at) VALUES ('s-m', NULL, '${ID.agent}', '${ID.workspace}', 'rt-m', 1, 's', 1, 1)`, /NOT NULL/);
  } finally {
    db.close();
  }
});

test("migration 0021 (KAI-156): a launch window is 1 minute to 31 days with its on_late; command run columns", () => {
  const db = fresh();
  try {
    const launch = (id, cols, vals) => `INSERT INTO schedules (id, action, task_id, title, prompt, provider, provider_options_json, fire_at, created_at, updated_at${cols}) VALUES ('${id}', 'launch', '${ID.task}', 't', 'p', 'claude', '{}', 1, 1, 1${vals})`;
    db.exec(launch("w-none", "", ""));
    assert.deepEqual(db.prepare("SELECT window_ms, on_late FROM schedules WHERE id = 'w-none'").get(), { window_ms: null, on_late: null }, "an existing-style row has no window");
    db.exec(launch("w-skip", ", window_ms, on_late", ", 60000, 'skip'"));
    db.exec(launch("w-next", ", window_ms, on_late", ", 2678400000, 'next_day'"));
    refused(db, launch("w-short", ", window_ms, on_late", ", 59999, 'skip'"), /CHECK/);
    refused(db, launch("w-long", ", window_ms, on_late", ", 2678400001, 'skip'"), /CHECK/);
    refused(db, launch("w-half", ", window_ms", ", 60000"), /CHECK/);
    refused(db, launch("w-half2", ", on_late", ", 'skip'"), /CHECK/);
    refused(db, launch("w-word", ", window_ms, on_late", ", 60000, 'later'"), /CHECK/);
    refused(db, `INSERT INTO schedules (id, action, task_id, title, prompt, provider, fire_at, expires_at, agent_id, session_id, runtime_epoch, runtime_id, created_at, updated_at, window_ms, on_late) VALUES ('w-resume', 'resume', '${ID.task}', 't', 'p', 'claude', 1, 2, '${ID.agent}', '${ID.session}', 1, 'rt-1', 1, 1, 60000, 'skip')`, /CHECK/);
    db.exec(`INSERT INTO schedule_runs (id, action, kind, title, scheduled_at, recorded_at, outcome) VALUES ('r-old', 'launch', 'timer', 't', 1, 1, 'completed')`);
    assert.deepEqual(db.prepare("SELECT is_command, session_id, log_path, exit_code, exit_signal, output_tail, ended_at FROM schedule_runs WHERE id = 'r-old'").get(), { is_command: 0, session_id: null, log_path: null, exit_code: null, exit_signal: null, output_tail: null, ended_at: null });
    db.exec(`INSERT INTO schedule_runs (id, action, kind, title, scheduled_at, recorded_at, outcome, is_command, session_id, exit_code, output_tail, ended_at) VALUES ('r-cmd', 'launch', 'timer', 't', 1, 1, 'failed', 1, 's', 3, 'x', 2)`);
    refused(db, `INSERT INTO schedule_runs (id, action, kind, title, scheduled_at, recorded_at, outcome, is_command) VALUES ('r-two', 'launch', 'timer', 't', 1, 1, 'completed', 2)`, /CHECK/);
    refused(db, `INSERT INTO schedule_runs (id, action, kind, title, scheduled_at, recorded_at, outcome, output_tail) VALUES ('r-tail', 'launch', 'timer', 't', 1, 1, 'completed', '${"x".repeat(2001)}')`, /CHECK/);
  } finally {
    db.close();
  }
});

test("migration 0021 applies over 0020 data in place: pending schedules and their runs keep every value", () => {
  const db = new Database(":memory:");
  try {
    db.pragma("foreign_keys = ON");
    const all = loadMigrations();
    for (const migration of all.filter((m) => m.version < 21)) db.exec(migration.sql);
    db.exec(`INSERT INTO projects (id, name, created_at) VALUES ('${ID.project}', 'P', 1);
      INSERT INTO tasks (id, project_id, key, title, status, order_key, created_at, updated_at) VALUES ('${ID.task}', '${ID.project}', 'ECC-5', 't', 'backlog', 'a', 1, 1);
      INSERT INTO schedules (id, action, task_id, title, prompt, provider, provider_options_json, fire_at, repeat_every_ms, created_at, updated_at) VALUES ('s-live', 'launch', '${ID.task}', 'Nightly', 'Run the bot.', 'claude', '{"argv":[]}', 1800000000000, 86400000, 1, 1);
      INSERT INTO schedule_runs (id, schedule_id, action, kind, title, scheduled_at, recorded_at, outcome) VALUES ('r-live', 's-live', 'launch', 'interval', 'Nightly', 1, 1, 'completed');`);
    const before = db.prepare("SELECT * FROM schedules").all();
    for (const migration of all.filter((m) => m.version === 21)) db.exec(migration.sql);
    const after = db.prepare("SELECT * FROM schedules").all();
    assert.deepEqual(after, before.map((row) => ({ ...row, window_ms: null, on_late: null })));
    assert.equal(db.prepare("SELECT is_command FROM schedule_runs WHERE id = 'r-live'").get().is_command, 0);
  } finally {
    db.close();
  }
});

test("migration 0029 applies over 0028 data in place and keeps 0024's key rule", () => {
  const db = new Database(":memory:");
  try {
    db.pragma("foreign_keys = ON");
    const all = loadMigrations();
    for (const migration of all.filter((m) => m.version < 29)) db.exec(migration.sql);
    db.exec(`INSERT INTO projects (id, name, task_prefix, created_at) VALUES ('${ID.project}', 'ECC', 'ECC', 1);
      INSERT INTO tasks (id, project_id, key, title, status, order_key, created_at, updated_at) VALUES ('${ID.task}', '${ID.project}', 'ECC-005', 't', 'backlog', 'a', 1, 1);`);
    const projects = db.prepare("SELECT * FROM projects").all();
    const tasks = db.prepare("SELECT * FROM tasks").all();
    for (const migration of all.filter((m) => m.version === 29)) db.exec(migration.sql);
    assert.deepEqual(db.prepare("SELECT * FROM projects").all(), projects);
    assert.deepEqual(db.prepare("SELECT * FROM tasks").all(), tasks);
    assert.deepEqual(db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'task_key_aliases'").all().map((row) => row.name), ["task_key_aliases"]);
    refused(db, `UPDATE tasks SET key = 'ECX-005' WHERE id = '${ID.task}'`, /task identity is immutable/);
    // An older binary's write path (no alias table use) still renames with key_epoch + 1 (M21 5.3).
    db.exec(`UPDATE tasks SET key = 'ECC-006', renamed_from = 'ECC-005', key_epoch = key_epoch + 1 WHERE id = '${ID.task}'`);
  } finally {
    db.close();
  }
});

test("with trusted_schema OFF, a json_valid CHECK accepts 10 of 10 valid and refuses 10 of 10 invalid payloads (M5-C1)", () => {
  const db = fresh();
  try {
    assert.equal(db.pragma("trusted_schema", { simple: true }), 0);
    const valid = ["{}", "[]", "1", "\"s\"", "null", "true", "{\"a\":[1,2]}", "[{\"b\":null}]", "{\"u\":\"\\u00e9\"}", "-0.5e3"];
    const invalid = ["", "{", "[1,", "{a:1}", "'x'", "undefined", "{\"a\":}", "tru", "[1 2]", "{\"a\":1,}"];
    const insert = db.prepare("INSERT INTO command_receipts VALUES (?, 'x', 'h', 'r', ?, 1)");
    let accepted = 0;
    let rejected = 0;
    valid.forEach((json, i) => {
      insert.run(`v-${i}`, json);
      accepted += 1;
    });
    invalid.forEach((json, i) => {
      assert.throws(() => insert.run(`i-${i}`, json), /CHECK constraint failed: json_valid/);
      rejected += 1;
    });
    assert.deepEqual([accepted, rejected], [10, 10]);
  } finally {
    db.close();
  }
});

test("deferred events.command_id refuses at COMMIT, not at insert, so the receipt may follow its events", () => {
  const db = fresh();
  try {
    db.exec("BEGIN");
    db.exec("INSERT INTO events (aggregate_type, aggregate_id, type, schema_version, occurred_at, command_id, payload_json) VALUES ('t', 'a', 'e', 1, 1, 'cmd-late', '{}')");
    db.exec("INSERT INTO command_receipts VALUES ('cmd-late', 'x', 'h', 'r', '{}', 1)");
    db.exec("COMMIT");
    db.exec("BEGIN");
    db.exec("INSERT INTO events (aggregate_type, aggregate_id, type, schema_version, occurred_at, command_id, payload_json) VALUES ('t', 'a', 'e', 1, 1, 'cmd-never', '{}')");
    assert.throws(() => db.exec("COMMIT"), /FOREIGN KEY constraint failed/);
    if (db.inTransaction) db.exec("ROLLBACK");
  } finally {
    db.close();
  }
});
