### createdb pilot_truth_1798652054_1400726
ERROR:  role "pixelated_ehr_app" already exists
ALTER ROLE
### pnpm db:migrate
$ tsx scripts/db-migrate.ts migrate
[build-safe-logger][index] EHR application-role guard disabled for this process: the migration runner may connect with owner privileges.
[build-safe-logger][index] Database pool initialized for /var/run/postgresql:5432/pilot_truth_1798652054_1400726 with 20 max connections
[build-safe-logger][index] New client connected to database
[build-safe-logger][index] Acquired database client: new
[build-safe-logger][index] Acquired database client: reused
[build-safe-logger][index] Acquired database client: reused
[build-safe-logger][index] Acquired database client: reused
[build-safe-logger][index] Acquired database client: reused
[build-safe-logger][index] Acquired database client: reused
[build-safe-logger][index] Acquired database client: reused
[build-safe-logger][index] Acquired database client: reused
[build-safe-logger][index] Acquired database client: reused
[build-safe-logger][index] Acquired database client: reused
[build-safe-logger][index] Acquired database client: reused
[build-safe-logger][index] Acquired database client: reused
[build-safe-logger][index] Acquired database client: reused
[build-safe-logger][index] Acquired database client: reused
[build-safe-logger][index] Acquired database client: reused
[build-safe-logger][index] Acquired database client: reused
[build-safe-logger][index] Acquired database client: reused
[build-safe-logger][index] Acquired database client: reused
[build-safe-logger][index] Acquired database client: reused
[build-safe-logger][index] Acquired database client: reused
[build-safe-logger][index] Acquired database client: reused
[build-safe-logger][index] Acquired database client: reused
[build-safe-logger][index] Acquired database client: reused
[build-safe-logger][index] Acquired database client: reused
[build-safe-logger][index] Acquired database client: reused
[build-safe-logger][index] Acquired database client: reused
[build-safe-logger][index] Acquired database client: reused
[build-safe-logger][index] Acquired database client: reused
[build-safe-logger][index] Acquired database client: reused
[build-safe-logger][index] Acquired database client: reused
[build-safe-logger][index] Acquired database client: reused
[build-safe-logger][index] Acquired database client: reused
[build-safe-logger][index] Acquired database client: reused
[build-safe-logger][index] Acquired database client: reused
[build-safe-logger][index] Acquired database client: reused
[build-safe-logger][index] Acquired database client: reused
[build-safe-logger][index] Acquired database client: reused
[build-safe-logger][index] Acquired database client: reused
[build-safe-logger][index] Acquired database client: reused
[build-safe-logger][index] Acquired database client: reused
[build-safe-logger][index] Acquired database client: reused
[build-safe-logger][index] Acquired database client: reused
[build-safe-logger][index] Acquired database client: reused
[build-safe-logger][index] Acquired database client: reused
[build-safe-logger][index] Acquired database client: reused
[build-safe-logger][index] Acquired database client: reused
[build-safe-logger][index] Acquired database client: reused
[build-safe-logger][index] Acquired database client: reused
[build-safe-logger][index] Acquired database client: reused
[build-safe-logger][index] Acquired database client: reused
[build-safe-logger][index] Acquired database client: reused
[build-safe-logger][index] Acquired database client: reused
[build-safe-logger][index] Acquired database client: reused
[build-safe-logger][index] Acquired database client: reused
[build-safe-logger][index] Acquired database client: reused
[build-safe-logger][index] Acquired database client: reused
[build-safe-logger][index] Acquired database client: reused
[build-safe-logger][index] Acquired database client: reused
[build-safe-logger][index] Acquired database client: reused
[build-safe-logger][index] Acquired database client: reused
[build-safe-logger][index] Acquired database client: reused
[build-safe-logger][index] Acquired database client: reused
[build-safe-logger][index] Acquired database client: reused
[build-safe-logger][index] Acquired database client: reused
[build-safe-logger][index] Acquired database client: reused
[build-safe-logger][index] Acquired database client: reused
[build-safe-logger][index] Acquired database client: reused
[build-safe-logger][index] Acquired database client: reused
[build-safe-logger][index] Acquired database client: reused
[build-safe-logger][index] Acquired database client: reused
[build-safe-logger][index] Acquired database client: reused
[build-safe-logger][index] Acquired database client: reused
[build-safe-logger][index] Acquired database client: reused
[build-safe-logger][index] Acquired database client: reused
[build-safe-logger][index] Acquired database client: reused
[build-safe-logger][index] Acquired database client: reused
[build-safe-logger][index] Acquired database client: reused
[build-safe-logger][index] Acquired database client: reused
[build-safe-logger][index] Acquired database client: reused
[build-safe-logger][index] Acquired database client: reused
[build-safe-logger][index] Acquired database client: reused
[build-safe-logger][index] Acquired database client: reused
[build-safe-logger][index] Acquired database client: reused
[build-safe-logger][index] Acquired database client: reused
[build-safe-logger][index] Acquired database client: reused
Applied: 001_create_initial_tables.sql
Applied: 002_add_auth_tables.sql
Applied: 003_add_name_column.sql
Applied: 004_add_email_verified_column.sql
Applied: 005_add_missing_auth_columns.sql
Applied: 006_add_multimodal_audio.sql
Applied: 007_add_detected_biases_to_analysis.sql
Applied: 008_add_developer_api_keys.sql
Applied: 009_add_last_failed_at_to_developer_api_keys.sql
Applied: 010_create_workspaces_table.sql
Applied: 011_add_workspace_id_to_users.sql
Applied: 011_create_audit_logs_table.sql
Applied: 012_create_rbac_tables.sql
Applied: 013_consent_records.sql
Applied: 014_create_defense_readings.sql
Applied: 015_ehr_native_tables.sql
Applied: 016_state_consent_rules.sql
Applied: 017_training_session_messages.sql
Applied: 019_ehr_soft_delete.sql
Applied: 020_add_version_id_to_ehr_resources.sql
Applied: 021_ehr_app_role.sql
Applied: 021_ehr_document_type_backfill.sql
Applied: 022_ehr_force_rls.sql
Applied: 023_ehr_rls_role_allowlists.sql
Applied: 024_coach_result_turn_cascade.sql
Applied: 025_training_deletion_ledger.sql
Applied: 026_coach_pilot_schema.sql
Applied: 027_practice_context_flag.sql
Applied: 028_coach_feedback_sentence.sql
Applied: 029_audit_logs_workspace.sql
Applied: 030_data_exports.sql
Applied: 031_training_journey_sessions.sql
Applied: 032_training_message_authors.sql
Applied: 033_training_feedback.sql
Applied: 034_training_journey_events.sql
Applied: 035_legacy_session_progress.sql
Applied: 036_clinical_validity.sql
Applied: 037_backup_runs.sql
Applied: 038_recovery_test_runs.sql
Applied: 039_multimodal_http.sql
Applied: 040_training_generation_provenance.sql

41 migration(s) applied.
[build-safe-logger][index] Database connection pool closed
### pnpm db:status
$ tsx scripts/db-migrate.ts status
[build-safe-logger][index] EHR application-role guard disabled for this process: the migration runner may connect with owner privileges.
[build-safe-logger][index] Database pool initialized for /var/run/postgresql:5432/pilot_truth_1798652054_1400726 with 20 max connections
[build-safe-logger][index] New client connected to database
[build-safe-logger][index] Acquired database client: new
[build-safe-logger][index] Acquired database client: reused
[build-safe-logger][index] Acquired database client: reused
Applied (41):
  ✅ 001_create_initial_tables.sql
  ✅ 002_add_auth_tables.sql
  ✅ 003_add_name_column.sql
  ✅ 004_add_email_verified_column.sql
  ✅ 005_add_missing_auth_columns.sql
  ✅ 006_add_multimodal_audio.sql
  ✅ 007_add_detected_biases_to_analysis.sql
  ✅ 008_add_developer_api_keys.sql
  ✅ 009_add_last_failed_at_to_developer_api_keys.sql
  ✅ 010_create_workspaces_table.sql
  ✅ 011_add_workspace_id_to_users.sql
  ✅ 011_create_audit_logs_table.sql
  ✅ 012_create_rbac_tables.sql
  ✅ 013_consent_records.sql
  ✅ 014_create_defense_readings.sql
  ✅ 015_ehr_native_tables.sql
  ✅ 016_state_consent_rules.sql
  ✅ 017_training_session_messages.sql
  ✅ 019_ehr_soft_delete.sql
  ✅ 020_add_version_id_to_ehr_resources.sql
  ✅ 021_ehr_app_role.sql
  ✅ 021_ehr_document_type_backfill.sql
  ✅ 022_ehr_force_rls.sql
  ✅ 023_ehr_rls_role_allowlists.sql
  ✅ 024_coach_result_turn_cascade.sql
  ✅ 025_training_deletion_ledger.sql
  ✅ 026_coach_pilot_schema.sql
  ✅ 027_practice_context_flag.sql
  ✅ 028_coach_feedback_sentence.sql
  ✅ 029_audit_logs_workspace.sql
  ✅ 030_data_exports.sql
  ✅ 031_training_journey_sessions.sql
  ✅ 032_training_message_authors.sql
  ✅ 033_training_feedback.sql
  ✅ 034_training_journey_events.sql
  ✅ 035_legacy_session_progress.sql
  ✅ 036_clinical_validity.sql
  ✅ 037_backup_runs.sql
  ✅ 038_recovery_test_runs.sql
  ✅ 039_multimodal_http.sql
  ✅ 040_training_generation_provenance.sql
Pending (0):
[build-safe-logger][index] Database connection pool closed
### rehearsal.sql
BEGIN
psql:docs/production-ready/rehearsal.sql:42: NOTICE:  relation "coach_assignment" already exists, skipping
CREATE TABLE
DO
psql:docs/production-ready/rehearsal.sql:71: NOTICE:  relation "coach_result" already exists, skipping
CREATE TABLE
DO
DO
psql:docs/production-ready/rehearsal.sql:161: NOTICE:  column "feedback" of relation "coach_result" already exists, skipping
DO
psql:docs/production-ready/rehearsal.sql:230: NOTICE:  column "workspace_id" of relation "audit_logs" already exists, skipping
psql:docs/production-ready/rehearsal.sql:230: NOTICE:  column "severity" of relation "audit_logs" already exists, skipping
psql:docs/production-ready/rehearsal.sql:230: NOTICE:  relation "idx_audit_logs_workspace_created_at" already exists, skipping
psql:docs/production-ready/rehearsal.sql:230: NOTICE:  relation "idx_audit_logs_action" already exists, skipping
psql:docs/production-ready/rehearsal.sql:230: NOTICE:  relation "idx_audit_logs_user_id" already exists, skipping
psql:docs/production-ready/rehearsal.sql:230: NOTICE:  relation "idx_audit_logs_resource" already exists, skipping
DO
psql:docs/production-ready/rehearsal.sql:260: NOTICE:  relation "data_exports" already exists, skipping
CREATE TABLE
psql:docs/production-ready/rehearsal.sql:263: NOTICE:  relation "idx_data_exports_requested_by" already exists, skipping
CREATE INDEX
psql:docs/production-ready/rehearsal.sql:265: NOTICE:  relation "idx_data_exports_subject_user_id" already exists, skipping
CREATE INDEX
psql:docs/production-ready/rehearsal.sql:267: NOTICE:  relation "idx_data_exports_workspace_created_at" already exists, skipping
CREATE INDEX
psql:docs/production-ready/rehearsal.sql:269: NOTICE:  relation "idx_data_exports_download_token_expires_at" already exists, skipping
CREATE INDEX
DO
psql:docs/production-ready/rehearsal.sql:570: NOTICE:  column "workspace_id" of relation "sessions" already exists, skipping
psql:docs/production-ready/rehearsal.sql:570: NOTICE:  column "scenario_id" of relation "sessions" already exists, skipping
psql:docs/production-ready/rehearsal.sql:570: NOTICE:  column "scenario_version" of relation "sessions" already exists, skipping
psql:docs/production-ready/rehearsal.sql:570: NOTICE:  column "attempt_number" of relation "sessions" already exists, skipping
psql:docs/production-ready/rehearsal.sql:570: NOTICE:  column "parent_session_id" of relation "sessions" already exists, skipping
psql:docs/production-ready/rehearsal.sql:570: NOTICE:  relation "idx_sessions_workspace_id" already exists, skipping
psql:docs/production-ready/rehearsal.sql:570: NOTICE:  relation "idx_sessions_therapist_id" already exists, skipping
psql:docs/production-ready/rehearsal.sql:570: NOTICE:  relation "idx_sessions_scenario_id" already exists, skipping
psql:docs/production-ready/rehearsal.sql:570: NOTICE:  relation "idx_sessions_parent_session_id" already exists, skipping
DO
psql:docs/production-ready/rehearsal.sql:581: NOTICE:  column "author_role" of relation "training_session_messages" already exists, skipping
psql:docs/production-ready/rehearsal.sql:581: NOTICE:  column "scenario_turn_index" of relation "training_session_messages" already exists, skipping
psql:docs/production-ready/rehearsal.sql:581: NOTICE:  column "reply_rule_id" of relation "training_session_messages" already exists, skipping
ALTER TABLE
UPDATE 0
ALTER TABLE
ALTER TABLE
DO
psql:docs/production-ready/rehearsal.sql:606: NOTICE:  relation "idx_training_session_messages_session_author_created" already exists, skipping
CREATE INDEX
psql:docs/production-ready/rehearsal.sql:610: NOTICE:  relation "idx_training_session_messages_session_turn" already exists, skipping
CREATE INDEX
DO
psql:docs/production-ready/rehearsal.sql:651: NOTICE:  relation "training_session_feedback" already exists, skipping
CREATE TABLE
psql:docs/production-ready/rehearsal.sql:655: NOTICE:  relation "idx_training_session_feedback_system_revision" already exists, skipping
CREATE INDEX
psql:docs/production-ready/rehearsal.sql:658: NOTICE:  relation "idx_training_session_feedback_session_created" already exists, skipping
CREATE INDEX
psql:docs/production-ready/rehearsal.sql:661: NOTICE:  relation "idx_training_session_feedback_author" already exists, skipping
CREATE INDEX
DO
psql:docs/production-ready/rehearsal.sql:783: NOTICE:  relation "idx_training_journey_sessions_id_workspace" already exists, skipping
psql:docs/production-ready/rehearsal.sql:783: NOTICE:  relation "training_journey_events" already exists, skipping
psql:docs/production-ready/rehearsal.sql:783: NOTICE:  relation "idx_training_journey_events_workspace_created" already exists, skipping
psql:docs/production-ready/rehearsal.sql:783: NOTICE:  relation "idx_training_journey_events_workspace_type_created" already exists, skipping
psql:docs/production-ready/rehearsal.sql:783: NOTICE:  relation "idx_training_journey_events_session_created" already exists, skipping
DO
psql:docs/production-ready/rehearsal.sql:952: NOTICE:  column "progress_metrics" of relation "sessions" already exists, skipping
psql:docs/production-ready/rehearsal.sql:952: NOTICE:  column "progress_snapshots" of relation "sessions" already exists, skipping
psql:docs/production-ready/rehearsal.sql:952: NOTICE:  column "skill_scores" of relation "sessions" already exists, skipping
psql:docs/production-ready/rehearsal.sql:952: NOTICE:  relation "idx_sessions_therapist_progress" already exists, skipping
psql:docs/production-ready/rehearsal.sql:952: NOTICE:  relation "session_analytics" already exists, skipping
psql:docs/production-ready/rehearsal.sql:952: NOTICE:  relation "idx_session_analytics_session" already exists, skipping
psql:docs/production-ready/rehearsal.sql:952: NOTICE:  relation "idx_session_analytics_metric" already exists, skipping
psql:docs/production-ready/rehearsal.sql:952: NOTICE:  relation "skill_development" already exists, skipping
psql:docs/production-ready/rehearsal.sql:952: NOTICE:  relation "session_milestones" already exists, skipping
psql:docs/production-ready/rehearsal.sql:952: NOTICE:  relation "idx_session_milestones_session" already exists, skipping
psql:docs/production-ready/rehearsal.sql:952: NOTICE:  relation "session_comparisons" already exists, skipping
psql:docs/production-ready/rehearsal.sql:952: NOTICE:  relation "idx_session_comparisons_therapist" already exists, skipping
DO
psql:docs/production-ready/rehearsal.sql:1048: NOTICE:  relation "clinical_validity_runs" already exists, skipping
psql:docs/production-ready/rehearsal.sql:1048: NOTICE:  relation "idx_clinical_validity_runs_workspace_created" already exists, skipping
psql:docs/production-ready/rehearsal.sql:1048: NOTICE:  relation "idx_clinical_validity_runs_status" already exists, skipping
psql:docs/production-ready/rehearsal.sql:1048: NOTICE:  relation "ux_clinical_validity_runs_active_workspace" already exists, skipping
psql:docs/production-ready/rehearsal.sql:1048: NOTICE:  relation "clinical_validity_run_items" already exists, skipping
psql:docs/production-ready/rehearsal.sql:1048: NOTICE:  relation "idx_clinical_validity_run_items_run" already exists, skipping
psql:docs/production-ready/rehearsal.sql:1048: NOTICE:  relation "idx_clinical_validity_run_items_session" already exists, skipping
psql:docs/production-ready/rehearsal.sql:1048: NOTICE:  relation "idx_clinical_validity_run_items_workspace" already exists, skipping
DO
psql:docs/production-ready/rehearsal.sql:1105: NOTICE:  relation "backup_runs" already exists, skipping
psql:docs/production-ready/rehearsal.sql:1105: NOTICE:  relation "idx_backup_runs_workspace_created" already exists, skipping
psql:docs/production-ready/rehearsal.sql:1105: NOTICE:  relation "idx_backup_runs_status_created" already exists, skipping
psql:docs/production-ready/rehearsal.sql:1105: NOTICE:  relation "idx_backup_runs_created" already exists, skipping
DO
psql:docs/production-ready/rehearsal.sql:1150: NOTICE:  relation "recovery_test_runs" already exists, skipping
psql:docs/production-ready/rehearsal.sql:1150: NOTICE:  relation "idx_recovery_test_runs_workspace_created" already exists, skipping
psql:docs/production-ready/rehearsal.sql:1150: NOTICE:  relation "idx_recovery_test_runs_status_created" already exists, skipping
psql:docs/production-ready/rehearsal.sql:1150: NOTICE:  relation "idx_recovery_test_runs_backup_run" already exists, skipping
DO
psql:docs/production-ready/rehearsal.sql:1262: NOTICE:  column "workspace_id" of relation "audio_recordings" already exists, skipping
psql:docs/production-ready/rehearsal.sql:1262: NOTICE:  column "uploaded_by" of relation "audio_recordings" already exists, skipping
psql:docs/production-ready/rehearsal.sql:1262: NOTICE:  column "status" of relation "audio_recordings" already exists, skipping
psql:docs/production-ready/rehearsal.sql:1262: NOTICE:  column "sha256" of relation "audio_recordings" already exists, skipping
psql:docs/production-ready/rehearsal.sql:1262: NOTICE:  column "error_code" of relation "audio_recordings" already exists, skipping
psql:docs/production-ready/rehearsal.sql:1262: NOTICE:  column "status" of relation "transcriptions" already exists, skipping
psql:docs/production-ready/rehearsal.sql:1262: NOTICE:  column "error_code" of relation "transcriptions" already exists, skipping
psql:docs/production-ready/rehearsal.sql:1262: NOTICE:  column "error_message" of relation "transcriptions" already exists, skipping
psql:docs/production-ready/rehearsal.sql:1262: NOTICE:  column "request_id" of relation "transcriptions" already exists, skipping
psql:docs/production-ready/rehearsal.sql:1262: NOTICE:  column "workspace_id" of relation "multimodal_fusion_results" already exists, skipping
psql:docs/production-ready/rehearsal.sql:1262: NOTICE:  relation "idx_audio_recordings_workspace_created" already exists, skipping
psql:docs/production-ready/rehearsal.sql:1262: NOTICE:  relation "idx_audio_recordings_workspace_session" already exists, skipping
psql:docs/production-ready/rehearsal.sql:1262: NOTICE:  relation "idx_audio_recordings_sha256" already exists, skipping
psql:docs/production-ready/rehearsal.sql:1262: NOTICE:  relation "idx_transcriptions_recording_created" already exists, skipping
psql:docs/production-ready/rehearsal.sql:1262: NOTICE:  relation "idx_transcriptions_status" already exists, skipping
psql:docs/production-ready/rehearsal.sql:1262: NOTICE:  relation "idx_fusion_workspace_created" already exists, skipping
psql:docs/production-ready/rehearsal.sql:1262: NOTICE:  relation "idx_fusion_recording_created" already exists, skipping
DO
psql:docs/production-ready/rehearsal.sql:1330: NOTICE:  relation "training_generation_provenance" already exists, skipping
psql:docs/production-ready/rehearsal.sql:1330: NOTICE:  relation "idx_training_generation_provenance_message" already exists, skipping
psql:docs/production-ready/rehearsal.sql:1330: NOTICE:  relation "idx_training_generation_provenance_feedback" already exists, skipping
psql:docs/production-ready/rehearsal.sql:1330: NOTICE:  relation "idx_training_generation_provenance_session_created" already exists, skipping
psql:docs/production-ready/rehearsal.sql:1330: NOTICE:  relation "idx_training_generation_provenance_workspace_kind_created" already exists, skipping
DO
DO
COMMIT
### pilot-truth-seed.sql
BEGIN
INSERT 0 7
INSERT 0 22
INSERT 0 22
INSERT 0 1
INSERT 0 1
INSERT 0 2
INSERT 0 2
INSERT 0 2
INSERT 0 1
INSERT 0 3
INSERT 0 3
INSERT 0 2
INSERT 0 4
INSERT 0 2
INSERT 0 1005
INSERT 0 2
INSERT 0 1
INSERT 0 1
UPDATE 1
INSERT 0 3
INSERT 0 4
INSERT 0 2
COMMIT
### readback
users=25 workspaces=8 sessions=11 auth_accounts=22 audit_logs=1016 data_exports=1 coach_assignment=2 tables_035_040=5
role=vivi bypassrls=true
