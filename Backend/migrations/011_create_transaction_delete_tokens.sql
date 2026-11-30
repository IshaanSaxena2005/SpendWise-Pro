-- Migration 011: Create transaction deletion confirmation tokens table
-- Persistent, single-use, atomic deletion authorization for AI Agent transactions

CREATE TABLE IF NOT EXISTS transaction_delete_tokens (
  token VARCHAR(36) NOT NULL,
  user_id BIGINT UNSIGNED NOT NULL,
  transaction_id BIGINT UNSIGNED NOT NULL,
  created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  expires_at TIMESTAMP NOT NULL,
  used_at TIMESTAMP NULL DEFAULT NULL,
  PRIMARY KEY (token),
  INDEX idx_delete_tokens_user (user_id),
  INDEX idx_delete_tokens_txn (transaction_id),
  INDEX idx_delete_tokens_expires (expires_at),
  CONSTRAINT fk_del_tokens_user FOREIGN KEY (user_id) REFERENCES users (id) ON DELETE CASCADE,
  CONSTRAINT fk_del_tokens_expense FOREIGN KEY (transaction_id) REFERENCES expenses (id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
