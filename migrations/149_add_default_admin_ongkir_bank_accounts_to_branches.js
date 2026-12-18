/**
 * Rekening tujuan default ongkir admin pesanan per cabang (dikonfigurasi di Setup Kasir).
 * Dipakai otomatis sebagai fallback bagi laporan harian kasir yang belum memilih rekening ongkir sendiri.
 */
module.exports = {
  up: async ({ query }) => {
    const cols = await query(
      `SELECT COLUMN_NAME
       FROM INFORMATION_SCHEMA.COLUMNS
       WHERE TABLE_SCHEMA = DATABASE()
         AND TABLE_NAME = 'branches'
         AND COLUMN_NAME IN (
           'cashier_default_ongkir_bca_bank_account_id',
           'cashier_default_ongkir_bca_c1_bank_account_id',
           'cashier_default_ongkir_mandiri_bank_account_id'
         )`
    );
    const existing = new Set((cols || []).map((c) => c.COLUMN_NAME));

    if (!existing.has('cashier_default_ongkir_bca_bank_account_id')) {
      await query(
        `ALTER TABLE branches
         ADD COLUMN cashier_default_ongkir_bca_bank_account_id INT NULL DEFAULT NULL`
      );
    }
    if (!existing.has('cashier_default_ongkir_bca_c1_bank_account_id')) {
      await query(
        `ALTER TABLE branches
         ADD COLUMN cashier_default_ongkir_bca_c1_bank_account_id INT NULL DEFAULT NULL
         AFTER cashier_default_ongkir_bca_bank_account_id`
      );
    }
    if (!existing.has('cashier_default_ongkir_mandiri_bank_account_id')) {
      await query(
        `ALTER TABLE branches
         ADD COLUMN cashier_default_ongkir_mandiri_bank_account_id INT NULL DEFAULT NULL
         AFTER cashier_default_ongkir_bca_c1_bank_account_id`
      );
    }
    console.log('  Ensured default admin ongkir bank account columns on branches');
  },

  down: async ({ query }) => {
    const cols = await query(
      `SELECT COLUMN_NAME
       FROM INFORMATION_SCHEMA.COLUMNS
       WHERE TABLE_SCHEMA = DATABASE()
         AND TABLE_NAME = 'branches'
         AND COLUMN_NAME IN (
           'cashier_default_ongkir_bca_bank_account_id',
           'cashier_default_ongkir_bca_c1_bank_account_id',
           'cashier_default_ongkir_mandiri_bank_account_id'
         )`
    );
    const existing = new Set((cols || []).map((c) => c.COLUMN_NAME));

    if (existing.has('cashier_default_ongkir_mandiri_bank_account_id')) {
      await query(
        `ALTER TABLE branches DROP COLUMN cashier_default_ongkir_mandiri_bank_account_id`
      );
    }
    if (existing.has('cashier_default_ongkir_bca_c1_bank_account_id')) {
      await query(
        `ALTER TABLE branches DROP COLUMN cashier_default_ongkir_bca_c1_bank_account_id`
      );
    }
    if (existing.has('cashier_default_ongkir_bca_bank_account_id')) {
      await query(
        `ALTER TABLE branches DROP COLUMN cashier_default_ongkir_bca_bank_account_id`
      );
    }
    console.log('  Dropped default admin ongkir bank account columns from branches');
  }
};
