/**
 * Rekening tujuan kredit ongkir BCA C1 untuk laporan ber-template toko_online.
 * Kolom BCA CV memakai admin_ongkir_bca_bank_account_id yang sudah ada.
 */
module.exports = {
  up: async ({ query }) => {
    const cols = await query(
      `SELECT COLUMN_NAME
       FROM INFORMATION_SCHEMA.COLUMNS
       WHERE TABLE_SCHEMA = DATABASE()
         AND TABLE_NAME = 'cashier_daily_reports'
         AND COLUMN_NAME = 'admin_ongkir_bca_c1_bank_account_id'`
    );
    if (!cols || cols.length === 0) {
      await query(
        `ALTER TABLE cashier_daily_reports
         ADD COLUMN admin_ongkir_bca_c1_bank_account_id INT NULL DEFAULT NULL
         AFTER admin_ongkir_bca_bank_account_id`
      );
    }
    console.log('  Ensured admin ongkir BCA C1 bank account column on cashier_daily_reports');
  },

  down: async ({ query }) => {
    const cols = await query(
      `SELECT COLUMN_NAME
       FROM INFORMATION_SCHEMA.COLUMNS
       WHERE TABLE_SCHEMA = DATABASE()
         AND TABLE_NAME = 'cashier_daily_reports'
         AND COLUMN_NAME = 'admin_ongkir_bca_c1_bank_account_id'`
    );
    if (cols && cols.length > 0) {
      await query(
        `ALTER TABLE cashier_daily_reports DROP COLUMN admin_ongkir_bca_c1_bank_account_id`
      );
    }
    console.log('  Dropped admin ongkir BCA C1 bank account column from cashier_daily_reports');
  }
};
