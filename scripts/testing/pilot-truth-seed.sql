-- ============================================================================
-- Pilot-truth local validation seed (synthetic only; idempotent).
--
-- Run after `pnpm db:migrate` (migrations 001-040) on a disposable database:
--   psql -X -v ON_ERROR_STOP=1 -h /var/run/postgresql -p 5432 -U "$USER" \
--     -d "$DB" -f scripts/testing/pilot-truth-seed.sql
--
-- Seeds workspaces W2-W8, fixture identities 0-21, auth_accounts, the
-- training/coach/audit/export rows read by tests/e2e/pilot-truth/journey.spec.ts,
-- scripts/testing/reconcile-l05-truth.mjs, and
-- scripts/testing/sweep-mock-surfaces.mjs. W1 is created by migration 010.
-- Every row is fictional test data; no PHI or secrets are present.
-- ============================================================================

BEGIN;

-- Workspaces
INSERT INTO workspaces(id,name,slug,status) VALUES
 ('00000000-0000-4000-8000-000000000002','Audit A','audit-a','active'),
 ('00000000-0000-4000-8000-000000000003','Export Core','export-core','active'),
 ('00000000-0000-4000-8000-000000000004','Export Foreign','export-foreign','active'),
 ('00000000-0000-4000-8000-000000000005','Export Browser','export-browser','active'),
 ('00000000-0000-4000-8000-000000000006','Dashboard','dashboard','active'),
 ('00000000-0000-4000-8000-000000000007','Audit B','audit-b','active'),
 ('00000000-0000-4000-8000-000000000008','Export Access','export-access','active')
ON CONFLICT (id) DO NOTHING;

-- Users (password_hash marker is synthetic and must never appear in exports)
INSERT INTO users(id,email,password_hash,role,is_active,workspace_id,email_verified,name) VALUES
 ('00000000-0000-4000-8000-0000000000a1','trainee@example.invalid','not-used','therapist',true,'00000000-0000-0000-0000-000000000001',true,'Fixture Trainee'),
 ('00000000-0000-4000-8000-0000000000a2','faculty@example.invalid','not-used','admin',true,'00000000-0000-0000-0000-000000000001',true,'Fixture Faculty'),
 ('00000000-0000-4000-8000-0000000000a3','admin@example.invalid','not-used','admin',true,'00000000-0000-0000-0000-000000000001',true,'Fixture Admin'),
 ('00000000-0000-4000-8000-0000000000a4','trainee-role@example.invalid','not-used','trainee',true,'00000000-0000-0000-0000-000000000001',true,'Fixture Trainee Role'),
 ('00000000-0000-4000-8000-0000000000a5','faculty-role@example.invalid','not-used','faculty',true,'00000000-0000-0000-0000-000000000001',true,'Fixture Faculty Role'),
 ('00000000-0000-4000-8000-0000000000b1','audit-admin-a@example.invalid','not-used','admin',true,'00000000-0000-4000-8000-000000000002',true,'Audit Admin A'),
 ('00000000-0000-4000-8000-0000000000b2','audit-trainee@example.invalid','not-used','therapist',true,'00000000-0000-4000-8000-000000000002',true,'Audit Trainee'),
 ('00000000-0000-4000-8000-0000000000b3','audit-admin-b@example.invalid','not-used','admin',true,'00000000-0000-4000-8000-000000000007',true,'Audit Admin B'),
 ('00000000-0000-4000-8000-0000000000c1','export-subject@example.invalid','synthetic-password-hash-marker-should-not-appear','patient',true,'00000000-0000-4000-8000-000000000003',true,'Synthetic Export Subject'),
 ('00000000-0000-4000-8000-0000000000c2','export-admin@example.invalid','not-used','admin',true,'00000000-0000-4000-8000-000000000003',true,'Export Admin'),
 ('00000000-0000-4000-8000-0000000000c3','export-empty@example.invalid','not-used','therapist',true,'00000000-0000-4000-8000-000000000003',true,'Export Empty User'),
 ('00000000-0000-4000-8000-0000000000c7','export-browser-admin@example.invalid','not-used','admin',true,'00000000-0000-4000-8000-000000000005',true,'Export Browser Admin'),
 ('00000000-0000-4000-8000-0000000000c8','export-browser-subject@example.invalid','not-used','patient',true,'00000000-0000-4000-8000-000000000005',true,'Export Browser Subject'),
 ('00000000-0000-4000-8000-0000000000e1','access-subject@example.invalid','not-used','patient',true,'00000000-0000-4000-8000-000000000008',true,'Access Subject'),
 ('00000000-0000-4000-8000-0000000000e2','access-admin@example.invalid','not-used','admin',true,'00000000-0000-4000-8000-000000000008',true,'Access Admin'),
 ('00000000-0000-4000-8000-0000000000e3','access-linked-therapist@example.invalid','not-used','therapist',true,'00000000-0000-4000-8000-000000000008',true,'Access Linked Therapist'),
 ('00000000-0000-4000-8000-0000000000e4','access-unrelated-therapist@example.invalid','not-used','therapist',true,'00000000-0000-4000-8000-000000000008',true,'Access Unrelated Therapist'),
 ('00000000-0000-4000-8000-0000000000e5','access-unrelated-user@example.invalid','not-used','therapist',true,'00000000-0000-4000-8000-000000000008',true,'Access Unrelated User'),
 ('00000000-0000-4000-8000-0000000000f1','foreign-admin@example.invalid','not-used','admin',true,'00000000-0000-4000-8000-000000000004',true,'Foreign Admin'),
 ('00000000-0000-4000-8000-0000000000d1','dash-trainee-a@example.invalid','not-used','therapist',true,'00000000-0000-4000-8000-000000000006',true,'Dash Trainee A'),
 ('00000000-0000-4000-8000-0000000000d2','dash-trainee-b@example.invalid','not-used','therapist',true,'00000000-0000-4000-8000-000000000006',true,'Dash Trainee B'),
 ('00000000-0000-4000-8000-0000000000d3','dash-empty@example.invalid','not-used','therapist',true,'00000000-0000-4000-8000-000000000006',true,'Dash Empty')
ON CONFLICT (id) DO NOTHING;

INSERT INTO auth_accounts(id,user_id,provider_id,provider) VALUES
 ('auth0|fixture-trainee','00000000-0000-4000-8000-0000000000a1','auth0|fixture-trainee','auth0'),
 ('auth0|fixture-faculty','00000000-0000-4000-8000-0000000000a2','auth0|fixture-faculty','auth0'),
 ('auth0|fixture-admin','00000000-0000-4000-8000-0000000000a3','auth0|fixture-admin','auth0'),
 ('auth0|fixture-trainee-role','00000000-0000-4000-8000-0000000000a4','auth0|fixture-trainee-role','auth0'),
 ('auth0|fixture-faculty-role','00000000-0000-4000-8000-0000000000a5','auth0|fixture-faculty-role','auth0'),
 ('auth0|fixture-audit-admin-a','00000000-0000-4000-8000-0000000000b1','auth0|fixture-audit-admin-a','auth0'),
 ('auth0|fixture-audit-admin-b','00000000-0000-4000-8000-0000000000b3','auth0|fixture-audit-admin-b','auth0'),
 ('auth0|fixture-audit-trainee','00000000-0000-4000-8000-0000000000b2','auth0|fixture-audit-trainee','auth0'),
 ('auth0|fixture-export-subject','00000000-0000-4000-8000-0000000000c1','auth0|fixture-export-subject','auth0'),
 ('auth0|fixture-export-admin','00000000-0000-4000-8000-0000000000c2','auth0|fixture-export-admin','auth0'),
 ('auth0|fixture-export-empty-user','00000000-0000-4000-8000-0000000000c3','auth0|fixture-export-empty-user','auth0'),
 ('auth0|fixture-export-browser-admin','00000000-0000-4000-8000-0000000000c7','auth0|fixture-export-browser-admin','auth0'),
 ('auth0|fixture-export-browser-subject','00000000-0000-4000-8000-0000000000c8','auth0|fixture-export-browser-subject','auth0'),
 ('auth0|fixture-access-subject','00000000-0000-4000-8000-0000000000e1','auth0|fixture-access-subject','auth0'),
 ('auth0|fixture-access-admin','00000000-0000-4000-8000-0000000000e2','auth0|fixture-access-admin','auth0'),
 ('auth0|fixture-access-linked-therapist','00000000-0000-4000-8000-0000000000e3','auth0|fixture-access-linked-therapist','auth0'),
 ('auth0|fixture-access-unrelated-therapist','00000000-0000-4000-8000-0000000000e4','auth0|fixture-access-unrelated-therapist','auth0'),
 ('auth0|fixture-access-unrelated-user','00000000-0000-4000-8000-0000000000e5','auth0|fixture-access-unrelated-user','auth0'),
 ('auth0|fixture-foreign-admin','00000000-0000-4000-8000-0000000000f1','auth0|fixture-foreign-admin','auth0'),
 ('auth0|fixture-dash-trainee-a','00000000-0000-4000-8000-0000000000d1','auth0|fixture-dash-trainee-a','auth0'),
 ('auth0|fixture-dash-trainee-b','00000000-0000-4000-8000-0000000000d2','auth0|fixture-dash-trainee-b','auth0'),
 ('auth0|fixture-dash-empty','00000000-0000-4000-8000-0000000000d3','auth0|fixture-dash-empty','auth0')
ON CONFLICT (id) DO NOTHING;

-- journey-foundation round seed (truth-infrastructure seed adapted for migration 029
-- NOT NULL sessions.workspace_id; idempotent).

-- W1 training session + message (legacy seeded row, NULL scenario metadata)
INSERT INTO sessions(id,therapist_id,session_type,context,state,started_at,workspace_id) VALUES
 ('00000000-0000-4000-8000-000000000001','00000000-0000-4000-8000-0000000000a1','training',
  '{"synthetic":true,"difficultyLevel":1,"clientProfile":{"age":30,"name":"Fictional trainee exercise","gender":"unspecified","personalityType":"reserved","presentingProblem":"Practice reflective listening"}}','active', now()-interval '1 hour','00000000-0000-0000-0000-000000000001')
ON CONFLICT (id) DO NOTHING;
INSERT INTO training_session_messages(id,session_id,therapist_id,content,created_at) VALUES
 ('00000000-0000-4000-8000-000000000101','00000000-0000-4000-8000-000000000001','00000000-0000-4000-8000-0000000000a1','Seeded trainee message about feeling unheard.', now()-interval '50 minutes')
ON CONFLICT (id) DO NOTHING;

-- W3 export-core sessions/messages
INSERT INTO sessions(id,therapist_id,client_id,session_type,context,state,started_at,ended_at,workspace_id) VALUES
 ('00000000-0000-4000-8000-0000000c0101','00000000-0000-4000-8000-0000000000c1',NULL,'individual','{"synthetic":true,"note":"export fixture session one"}','completed', now()-interval '2 days', now()-interval '2 days'+interval '45 minutes','00000000-0000-4000-8000-000000000003'),
 ('00000000-0000-4000-8000-0000000c0102','00000000-0000-4000-8000-0000000000c1',NULL,'individual','{"synthetic":true,"note":"export fixture session two"}','active', now()-interval '1 day', NULL,'00000000-0000-4000-8000-000000000003')
ON CONFLICT (id) DO NOTHING;
INSERT INTO training_session_messages(id,session_id,therapist_id,content,created_at) VALUES
 ('00000000-0000-4000-8000-0000000c0111','00000000-0000-4000-8000-0000000c0101','00000000-0000-4000-8000-0000000000c1','Export fixture message one.', now()-interval '2 days'),
 ('00000000-0000-4000-8000-0000000c0112','00000000-0000-4000-8000-0000000c0101','00000000-0000-4000-8000-0000000000c1','Export fixture message two.', now()-interval '2 days'+interval '5 minutes')
ON CONFLICT (id) DO NOTHING;

-- W8 export-access sessions
INSERT INTO sessions(id,therapist_id,client_id,session_type,context,state,started_at,workspace_id) VALUES
 ('00000000-0000-4000-8000-0000000e0101','00000000-0000-4000-8000-0000000000e3','00000000-0000-4000-8000-0000000000e1','individual','{"synthetic":true}','active', now()-interval '1 day','00000000-0000-4000-8000-000000000008'),
 ('00000000-0000-4000-8000-0000000e0102','00000000-0000-4000-8000-0000000000e4','00000000-0000-4000-8000-0000000000e1','individual','{"synthetic":true}','cancelled', now()-interval '3 days','00000000-0000-4000-8000-000000000008')
ON CONFLICT (id) DO NOTHING;

-- W5 seeded completed export
INSERT INTO data_exports(id,requested_by,subject_user_id,workspace_id,status,format,data_types,reason,priority,content,content_type,file_name,file_sha256,file_size_bytes,download_token_hash,download_token_expires_at,created_at,updated_at,completed_at) VALUES
 ('00000000-0000-4000-8000-0000000b0101','00000000-0000-4000-8000-0000000000c7','00000000-0000-4000-8000-0000000000c8','00000000-0000-4000-8000-000000000005','completed','json',ARRAY['profile','sessions'],'seeded validation export','normal','{"seeded":true}','application/json; charset=utf-8','patient-export-b101.json',repeat('a',64),15,repeat('b',64),now()+interval '24 hours',now()-interval '1 hour',now()-interval '1 hour',now()-interval '1 hour')
ON CONFLICT (id) DO NOTHING;

-- W6 dashboard sessions/messages (API group trainee identities d1/d2)
INSERT INTO sessions(id,therapist_id,session_type,context,state,started_at,ended_at,workspace_id) VALUES
 ('00000000-0000-4000-8000-0000000d0101','00000000-0000-4000-8000-0000000000d1','individual','{"synthetic":true}','completed', now()-interval '2 hours', now()-interval '1 hour','00000000-0000-4000-8000-000000000006'),
 ('00000000-0000-4000-8000-0000000d0102','00000000-0000-4000-8000-0000000000d1','individual','{"synthetic":true}','active', now()-interval '10 days', NULL,'00000000-0000-4000-8000-000000000006'),
 ('00000000-0000-4000-8000-0000000d0201','00000000-0000-4000-8000-0000000000d2','individual','{"synthetic":true}','completed', now()-interval '3 hours', now()-interval '3 hours'+interval '30 minutes','00000000-0000-4000-8000-000000000006')
ON CONFLICT (id) DO NOTHING;
INSERT INTO training_session_messages(id,session_id,therapist_id,content,created_at) VALUES
 ('00000000-0000-4000-8000-0000000d0111','00000000-0000-4000-8000-0000000d0101','00000000-0000-4000-8000-0000000000d1','Dashboard fixture message one.', now()-interval '90 minutes'),
 ('00000000-0000-4000-8000-0000000d0112','00000000-0000-4000-8000-0000000d0101','00000000-0000-4000-8000-0000000000d1','Dashboard fixture message two.', now()-interval '9 days'),
 ('00000000-0000-4000-8000-0000000d0211','00000000-0000-4000-8000-0000000d0201','00000000-0000-4000-8000-0000000000d2','Dashboard fixture message three.', now()-interval '2 hours')
ON CONFLICT (id) DO NOTHING;

-- W1 audit rows
INSERT INTO audit_logs(id,workspace_id,action,user_id,severity,resource_type,resource_id,changes,status,created_at) VALUES
 ('00000000-0000-4000-8000-0000000a0101','00000000-0000-0000-0000-000000000001','TRAINING_SESSION_READ','00000000-0000-4000-8000-0000000000a1','LOW','training_session','00000000-0000-4000-8000-000000000001','{"sessionId":"00000000-0000-4000-8000-000000000001"}','success', now()-interval '30 minutes'),
 ('00000000-0000-4000-8000-0000000a0102','00000000-0000-0000-0000-000000000001','AUTH_SUCCESS','00000000-0000-4000-8000-0000000000a1','LOW','auth','00000000-0000-4000-8000-0000000000a1','{"method":"signin","provider":"auth0","role":"therapist"}','success', now()-interval '45 minutes')
ON CONFLICT (id) DO NOTHING;

-- W2 audit rows
INSERT INTO audit_logs(id,workspace_id,action,user_id,severity,resource_type,resource_id,changes,status,created_at) VALUES
 ('00000000-0000-4000-8000-0000000b0201','00000000-0000-4000-8000-000000000002','AUTH_SUCCESS','00000000-0000-4000-8000-0000000000b1','LOW','auth','00000000-0000-4000-8000-0000000000b1','{"method":"signin","provider":"auth0","role":"admin"}','success','2026-12-28 10:15:00+00'),
 ('00000000-0000-4000-8000-0000000b0202','00000000-0000-4000-8000-000000000002','TRAINING_SESSION_READ','00000000-0000-4000-8000-0000000000b1','MEDIUM','training_session','11111111-1111-4111-8111-111111111111','{"sessionId":"11111111-1111-4111-8111-111111111111"}','success','2026-12-28 10:45:00+00'),
 ('00000000-0000-4000-8000-0000000b0203','00000000-0000-4000-8000-000000000002','AUTH_FAILURE',NULL,'HIGH','auth',NULL,'{"method":"signin","provider":"auth0","reason":"authentication_failed","errorCode":"SIGN_IN_FAILED","status":"401"}','failure','2026-12-27 09:00:00+00'),
 ('00000000-0000-4000-8000-0000000b0204','00000000-0000-4000-8000-000000000002','EXPORT_REQUESTED','00000000-0000-4000-8000-0000000000b1','LOW','data_export','22222222-2222-4222-8222-222222222222','{"exportId":"22222222-2222-4222-8222-222222222222","format":"json","counts":{"sessions":0}}','success','2026-12-26 08:00:00+00')
ON CONFLICT (id) DO NOTHING;

-- W7 audit rows
INSERT INTO audit_logs(id,workspace_id,action,user_id,severity,resource_type,resource_id,changes,status,created_at) VALUES
 ('00000000-0000-4000-8000-0000000b0301','00000000-0000-4000-8000-000000000007','AUTH_SUCCESS','00000000-0000-4000-8000-0000000000b3','LOW','auth','00000000-0000-4000-8000-0000000000b3','{"method":"signin","provider":"auth0","role":"admin"}','success','2026-12-28 12:00:00+00'),
 ('00000000-0000-4000-8000-0000000b0302','00000000-0000-4000-8000-000000000007','TRAINING_SESSION_READ','00000000-0000-4000-8000-0000000000b3','LOW','training_session','33333333-3333-4333-8333-333333333333','{"sessionId":"33333333-3333-4333-8333-333333333333"}','success','2026-12-27 12:00:00+00')
ON CONFLICT (id) DO NOTHING;
INSERT INTO audit_logs(workspace_id,action,user_id,severity,resource_type,status,changes,created_at)
SELECT '00000000-0000-4000-8000-000000000007','BULK_EVENT','00000000-0000-4000-8000-0000000000b3','LOW','bulk','success','{}'::jsonb,
       '2025-01-01 00:00:00+00'::timestamptz + (n || ' hours')::interval
FROM generate_series(0, 1004) AS n
WHERE NOT EXISTS (SELECT 1 FROM audit_logs WHERE workspace_id='00000000-0000-4000-8000-000000000007' AND action='BULK_EVENT');

-- W3 export-core audit rows
INSERT INTO audit_logs(id,workspace_id,action,user_id,severity,resource_type,resource_id,changes,status,created_at) VALUES
 ('00000000-0000-4000-8000-0000000c0301','00000000-0000-4000-8000-000000000003','TRAINING_SESSION_READ','00000000-0000-4000-8000-0000000000c1','LOW','training_session','00000000-0000-4000-8000-0000000c0101','{"sessionId":"00000000-0000-4000-8000-0000000c0101","email":"jane.doe@example.com","token":"secret-token-value","content":"transcript text should be dropped"}','success', now()-interval '1 day'),
 ('00000000-0000-4000-8000-0000000c0302','00000000-0000-4000-8000-000000000003','AUTH_SUCCESS','00000000-0000-4000-8000-0000000000c1','LOW','auth','00000000-0000-4000-8000-0000000000c1','{"method":"signin","provider":"auth0","role":"patient","email":"export-subject@example.invalid"}','success', now()-interval '2 days')
ON CONFLICT (id) DO NOTHING;

-- W5 audit row
INSERT INTO audit_logs(id,workspace_id,action,user_id,severity,resource_type,resource_id,changes,status,created_at) VALUES
 ('00000000-0000-4000-8000-0000000c0701','00000000-0000-4000-8000-000000000005','EXPORT_REQUESTED','00000000-0000-4000-8000-0000000000c7','LOW','data_export','00000000-0000-4000-8000-0000000b0101','{"exportId":"00000000-0000-4000-8000-0000000b0101","format":"json","counts":{"sessions":0}}','success', now()-interval '1 hour')
ON CONFLICT (id) DO NOTHING;

-- ===== journey-foundation round extras =====

-- Fresh W1 trainee (fixture identity 21, therapist permission) with no sessions.
INSERT INTO users(id,email,password_hash,role,is_active,workspace_id,email_verified,name)
VALUES ('00000000-0000-4000-8000-0000000000a6','fresh-trainee@example.invalid','not-used','therapist',true,'00000000-0000-0000-0000-000000000001',true,'Fresh Trainee')
ON CONFLICT (id) DO NOTHING;
UPDATE auth_accounts SET user_id='00000000-0000-4000-8000-0000000000a6'
 WHERE id='auth0|fixture-export-browser-subject';

-- Coach panel sessions owned by legacy therapist a1 (W1).
INSERT INTO sessions(id,therapist_id,session_type,context,state,started_at,workspace_id,scenario_id,scenario_version,attempt_number)
VALUES
 ('00000000-0000-4000-8000-00000000c0a1','00000000-0000-4000-8000-0000000000a1','training',
  '{"synthetic":true,"scenarioId":"synthetic-meeting-discomfort","scenarioVersion":"2.0.0","difficultyLevel":"beginner","clientProfile":{"name":"Jordan","age":29,"gender":"woman","personalityType":"Reserved and thoughtful, slow to warm up","presentingProblem":"Feels uncomfortable speaking up in team meetings and worries about being judged"}}'::jsonb,
  'active', now()-interval '20 minutes','00000000-0000-0000-0000-000000000001','synthetic-meeting-discomfort','2.0.0',1),
 ('00000000-0000-4000-8000-00000000c0a2','00000000-0000-4000-8000-0000000000a1','training',
  '{"synthetic":true,"scenarioId":"synthetic-missed-goal","scenarioVersion":"2.0.0","difficultyLevel":"intermediate","clientProfile":{"name":"Sam","age":41,"gender":"man","personalityType":"Direct and self-critical, goal-oriented","presentingProblem":"Feels frustrated and stuck after missing a personal deadline"}}'::jsonb,
  'active', now()-interval '18 minutes','00000000-0000-0000-0000-000000000001','synthetic-missed-goal','2.0.0',1),
 ('00000000-0000-4000-8000-00000000c0a3','00000000-0000-4000-8000-0000000000a1','training',
  '{"synthetic":true,"scenarioId":"synthetic-asking-help","scenarioVersion":"2.0.0","difficultyLevel":"advanced","clientProfile":{"name":"Riley","age":26,"gender":"non-binary","personalityType":"Independent and conscientious, reluctant to lean on others","presentingProblem":"Wants to ask for help but fears being too much for other people"}}'::jsonb,
  'active', now()-interval '16 minutes','00000000-0000-0000-0000-000000000001','synthetic-asking-help','2.0.0',1)
ON CONFLICT (id) DO NOTHING;

INSERT INTO training_session_messages(id,session_id,therapist_id,content,author_role,scenario_turn_index,created_at) VALUES
 ('00000000-0000-4000-8000-00000000c0b1','00000000-0000-4000-8000-00000000c0a1','00000000-0000-4000-8000-0000000000a1',
  'I have been dreading our team meetings lately. I have things I want to say, but when the room gets quiet and everyone looks at me, I just freeze.','client',0, now()-interval '20 minutes'),
 ('00000000-0000-4000-8000-00000000c0b2','00000000-0000-4000-8000-00000000c0a1','00000000-0000-4000-8000-0000000000a1',
  'It sounds like those meetings feel really overwhelming for you.','trainee',0, now()-interval '19 minutes'),
 ('00000000-0000-4000-8000-00000000c0b3','00000000-0000-4000-8000-00000000c0a2','00000000-0000-4000-8000-0000000000a1',
  'I said I would finish the project by Friday, and I did not. I keep going over what I got wrong. I do not want to make excuses, but I feel stuck.','client',0, now()-interval '18 minutes'),
 ('00000000-0000-4000-8000-00000000c0b4','00000000-0000-4000-8000-00000000c0a3','00000000-0000-4000-8000-0000000000a1',
  'I have been telling everyone I am fine, but I am not really. I do not know how to ask for help without feeling like I am too much.','client',0, now()-interval '16 minutes')
ON CONFLICT (id) DO NOTHING;

INSERT INTO coach_assignment(session_id,tenant,trainee,faculty,opening,release,expires,revoked) VALUES
 ('00000000-0000-4000-8000-00000000c0a1',gen_random_uuid(),'00000000-0000-4000-8000-0000000000a1','00000000-0000-4000-8000-0000000000a2',
  'I have been dreading our team meetings lately.',repeat('0',64), now()+interval '2 hours', false),
 ('00000000-0000-4000-8000-00000000c0a2',gen_random_uuid(),'00000000-0000-4000-8000-0000000000a4','00000000-0000-4000-8000-0000000000a2',
  'I said I would finish the project by Friday, and I did not.',repeat('0',64), now()+interval '2 hours', false)
ON CONFLICT (session_id) DO NOTHING;

COMMIT;
