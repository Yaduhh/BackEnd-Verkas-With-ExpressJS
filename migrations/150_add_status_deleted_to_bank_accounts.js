/**
 * Memisahkan status operasional (is_active: 1 aktif / 0 non-aktif)
 * dari soft delete (status_deleted: 0 normal / 1 terhapus) pada bank_accounts.
 */
module.exports = {
  up: async ({ query }) => {
    const cols = await query(
      `SELECT COLUMN_NAME
       FROM INFORMATION_SCHEMA.COLUMNS
       WHERE TABLE_SCHEMA = DATABASE()
         AND TABLE_NAME = 'bank_accounts'
         AND COLUMN_NAME IN ('status_deleted', 'deleted_at')`
    );
    const existing = new Set((cols || []).map((c) => c.COLUMN_NAME));

    if (!existing.has('status_deleted')) {
      await query(
        `ALTER TABLE bank_accounts
         ADD COLUMN status_deleted TINYINT(1) NOT NULL DEFAULT 0 AFTER is_active`
      );
    }
    if (!existing.has('deleted_at')) {
      await query(
        `ALTER TABLE bank_accounts
         ADD COLUMN deleted_at TIMESTAMP NULL DEFAULT NULL AFTER status_deleted`
      );
    }
    console.log('  Ensured status_deleted and deleted_at columns on bank_accounts');
  },

  down: async ({ query }) => {
    const cols = await query(
      `SELECT COLUMN_NAME
       FROM INFORMATION_SCHEMA.COLUMNS
       WHERE TABLE_SCHEMA = DATABASE()
         AND TABLE_NAME = 'bank_accounts'
         AND COLUMN_NAME IN ('status_deleted', 'deleted_at')`
    );
    const existing = new Set((cols || []).map((c) => c.COLUMN_NAME));

    if (existing.has('deleted_at')) {
      await query(`ALTER TABLE bank_accounts DROP COLUMN deleted_at`);
    }
    if (existing.has('status_deleted')) {
      await query(`ALTER TABLE bank_accounts DROP COLUMN status_deleted`);
    }
    console.log('  Dropped status_deleted and deleted_at columns from bank_accounts');
  }
};
