-- Migration 012: Create AI action history table
-- Purpose: Record every AI-driven transaction mutation (create / edit / delete)
--          so the chatbot can reverse the last operation ("undo") and reapply a
--          reversed one ("redo").
--
-- Why a history table instead of a soft-delete column:
--   Deleting a transaction is made reversible by snapshotting the COMPLETE
--   expense row into `payload` inside the SAME database transaction that
--   deletes it. The original data therefore always survives the delete without
--   adding an `is_deleted` flag that every existing read query (dashboard,
--   analytics, budgets, forecasts, reports) would have to start filtering on.
--
-- state machine (drives the undo/redo stack):
--   applied     – currently in effect; the newest `applied` row is undoable
--   undone      – reversed; the oldest `undone` row is redoable
--   invalidated – was undone, then a newer mutation superseded it (not redoable)
--
-- Ordering: `seq` is monotonic per user (UNIQUE (user_id, seq)). The composite
-- index also backs the MAX(seq) ... FOR UPDATE gap lock used to serialize
-- concurrent record/undo/redo requests for the same user.
--
-- Idempotency: CREATE TABLE IF NOT EXISTS; safe to execute repeatedly.

CREATE TABLE IF NOT EXISTS ai_action_history (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  user_id BIGINT UNSIGNED NOT NULL,
  seq BIGINT UNSIGNED NOT NULL,
  action_type ENUM('create', 'edit', 'delete') NOT NULL,
  state ENUM('applied', 'undone', 'invalidated') NOT NULL DEFAULT 'applied',
  payload LONGTEXT NOT NULL,
  created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (id),
  UNIQUE KEY uq_ai_action_user_seq (user_id, seq),
  KEY idx_ai_action_user_state_seq (user_id, state, seq),
  CONSTRAINT fk_ai_action_user
      FOREIGN KEY (user_id) REFERENCES users (id)
      ON DELETE CASCADE
      ON UPDATE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
