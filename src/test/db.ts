import type pg from 'pg';
import { getMigratorPool } from '../db/pool.js';
import { migrate } from '../db/migrate.js';
import { ensureRoles } from '../db/roles.js';
import { config } from '../config.js';

let migrated = false;

export const TEST_BUSINESS = 'test-business';

/**
 * Create the test logins and apply migrations, once per test process — both
 * on the MIGRATOR pool (the superuser in `TEST_DATABASE_URL`). The app code
 * under test then runs as `assistant_app_test`, which owns nothing.
 */
export async function ensureSchema(): Promise<void> {
  if (migrated) return;
  const admin = await getMigratorPool().connect();
  try {
    if (config.testLogins === null) throw new Error('ensureSchema runs only under NODE_ENV=test');
    await ensureRoles(admin, config.testLogins);
  } finally {
    admin.release();
  }
  await migrate();
  migrated = true;
}

/**
 * The migrator (table-owner) pool, for test seeding and assertions that need
 * ownership: TRUNCATE, DDL, `ALTER TABLE ... DISABLE TRIGGER`, temporary
 * test triggers. The app role must never own tables, so these cannot run on
 * the app pool (which `withBusiness` alone hands out).
 */
export function testDb(): pg.Pool {
  return getMigratorPool();
}

/**
 * Wipe every table between tests.
 *
 * `audit_log` carries an append-only trigger that rejects DELETE, so TRUNCATE
 * is not merely faster here — it is the only way to reset it. That is a
 * deliberate property of the schema, not an inconvenience to work around.
 */
export async function resetDatabase(): Promise<void> {
  await ensureSchema();
  await testDb().query(`
    TRUNCATE TABLE
      audit_log,
      businesses,
      meeting_holds,
      meetings,
      meeting_settings,
      document_settings,
      document_deliveries,
      document_cards,
      document_versions,
      document_productions,
      whatsapp_messages,
      mail_invoices,
      mail_messages,
      mailbox_cursor,
      agent_envelopes,
      verification_verdicts,
      job_step_results,
      job_plans,
      connection_bindings,
      approval_requests,
      spend_ledger,
      autonomy_ramp,
      autonomy_mode,
      autonomy_marks,
      ledger_whatsapp_batches,
      ledger_critical_rules,
      ledger_settings,
      ledger_reminders,
      ledger_events,
      ledger_items,
      action_updates,
      action_update_settings,
      instruction_confirmations,
      confirmed_step_claims,
      autonomy_events,
      kill_switch,
      job_steps,
      job_authorizations,
      jobs,
      -- Not reached by CASCADE: memories.written_by_job is deliberately not a
      -- foreign key, because a memory outlives the job that wrote it. That is
      -- the right call for production, and it means this list has to name the
      -- table by hand or one test's memories leak into the next.
      memories,
      kept_items,
      oauth_grants,
      oauth_states,
      credentials,
      server_key_state,
      platform_credentials,
      business_runtime_settings,
      proposals,
      document_readings,
      document_artifacts,
      signatures,
      documents,
      charter_active,
      charter_versions,
      digest_settings,
      digests,
      charter_interview_drafts,
      business_descriptions,
      description_rule_rejections,
      external_system_drafts,
      external_reads,
      external_events,
      external_calls,
      external_system_state,
      external_learning_jobs,
      external_erased_items,
      contact_conversations,
      contact_reply_decisions,
      contact_topics,
      contact_card_context,
      contact_auto_clearances,
      contact_suggestions,
      contact_documents,
      contact_whatsapp_settings,
      web_research_runs,
      web_screenshots,
      web_live_frames,
      web_live_commands,
      setup_packages,
      business_profiles,
      business_colleagues,
      dashboard_sessions,
      dashboard_trusted_devices,
      owner_links,
      dashboard_unknown_user_throttle,
      platform_staff_unknown_login_throttle,
      dashboard_users,
      platform_activity_log,
      platform_staff_links,
      platform_staff_devices,
      platform_staff_sessions,
      platform_staff
    RESTART IDENTITY CASCADE
  `);
}

/**
 * Insert a registry row (as the migrator) for tests that need one — the
 * scheduler's business list, login. Idempotent; resets the status.
 */
export async function registerBusiness(id = TEST_BUSINESS, status: 'active' | 'suspended' = 'active'): Promise<void> {
  await ensureSchema();
  await testDb().query(
    `INSERT INTO businesses (business_id, display_name, status, suspended_at)
     VALUES ($1, $1, $2::text, CASE WHEN $2::text = 'suspended' THEN now() ELSE NULL END)
     ON CONFLICT (business_id) DO UPDATE
       SET status = EXCLUDED.status, suspended_at = EXCLUDED.suspended_at`,
    [id, status],
  );
}
