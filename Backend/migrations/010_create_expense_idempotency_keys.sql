-- Migration: Create expense_idempotency_keys table
-- Number: 010
-- Date: 2026-11-17
-- Purpose: Persist request-scoped idempotency keys for AI expense creation.
--          Guarantees that a retry with the same UUID returns the original expense
--          while allowing independent identical purchases with different UUIDs.
--
-- Why: In-memory TTL caches treat distinct legitimate purchases with identical details
--      as duplicates and lose deduplication state across server restarts/instances.
--      This table scopes idempotency to (id, user_id).
--
-- Foreign key behavior:
--   - fk_idemp_user ON DELETE CASCADE: Deleting a user cleans up all their idempotency keys.
--   - fk_idemp_expense ON DELETE SET NULL: Deleting an expense does NOT delete its idempotency key;
--     instead expense_id becomes NULL. This prevents an old retry with the same UUID from recreating
--     a deleted expense.
--
-- Idempotency: Uses CREATE TABLE IF NOT EXISTS and inline index definitions. Safe to execute multiple times.

CREATE TABLE IF NOT EXISTS expense_idempotency_keys (
    id VARCHAR(36) NOT NULL,
    user_id BIGINT UNSIGNED NOT NULL,
    expense_id BIGINT UNSIGNED NULL,
    request_hash VARCHAR(64) NOT NULL,
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    PRIMARY KEY (id, user_id),
    INDEX idx_idemp_user_created (user_id, created_at),
    CONSTRAINT fk_idemp_user
        FOREIGN KEY (user_id) REFERENCES users (id)
        ON DELETE CASCADE,
    CONSTRAINT fk_idemp_expense
        FOREIGN KEY (expense_id) REFERENCES expenses (id)
        ON DELETE SET NULL
) ENGINE=InnoDB;
