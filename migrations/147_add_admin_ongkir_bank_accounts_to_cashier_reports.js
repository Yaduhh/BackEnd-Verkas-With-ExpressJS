/**
 * Rekening tujuan kredit ongkir admin pesanan per laporan harian kasir.
 * Ongkir via BCA dan via Mandiri bisa diarahkan ke rekening bank yang dipilih kasir.
 */
module.exports = {
  up: async ({ query }) => {
    const cols = await query(
      `SELECT COLUMN_NAME
       FROM INFORMATION_SCHEMA.COLUMNS
       WHERE TABLE_SCHEMA = DATABASE()
         AND TABLE_NAME = 'cashier_daily_reports'
         AND COLUMN_NAME IN ('admin_ongkir_bca_bank_account_id', 'admin_ongkir_mandiri_bank_account_id')`
    );
    const existing = new Set((cols || []).map((c) => c.COLUMN_NAME));

    if (!existing.has('admin_ongkir_bca_bank_account_id')) {
      await query(
        `ALTER TABLE cashier_daily_reports
         ADD COLUMN admin_ongkir_bca_bank_account_id INT NULL DEFAULT NULL AFTER admin_pesanan_total`
      );
    }
    if (!existing.has('admin_ongkir_mandiri_bank_account_id')) {
      await query(
        `ALTER TABLE cashier_daily_reports
         ADD COLUMN admin_ongkir_mandiri_bank_account_id INT NULL DEFAULT NULL AFTER admin_ongkir_bca_bank_account_id`
      );
    }
    console.log('  Ensured admin ongkir bank account columns on cashier_daily_reports');
  },

  down: async ({ query }) => {
    const cols = await query(
      `SELECT COLUMN_NAME
       FROM INFORMATION_SCHEMA.COLUMNS
       WHERE TABLE_SCHEMA = DATABASE()
         AND TABLE_NAME = 'cashier_daily_reports'
         AND COLUMN_NAME IN ('admin_ongkir_bca_bank_account_id', 'admin_ongkir_mandiri_bank_account_id')`
    );
    const existing = new Set((cols || []).map((c) => c.COLUMN_NAME));

    if (existing.has('admin_ongkir_mandiri_bank_account_id')) {
      await query(
        `ALTER TABLE cashier_daily_reports DROP COLUMN admin_ongkir_mandiri_bank_account_id`
      );
    }
    if (existing.has('admin_ongkir_bca_bank_account_id')) {
      await query(
        `ALTER TABLE cashier_daily_reports DROP COLUMN admin_ongkir_bca_bank_account_id`
      );
    }
    console.log('  Dropped admin ongkir bank account columns from cashier_daily_reports');
  }
};
