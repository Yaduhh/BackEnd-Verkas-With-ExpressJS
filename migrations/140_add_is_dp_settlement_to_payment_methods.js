module.exports = {
  up: async ({ query }) => {
    const cols = await query(
      `SHOW COLUMNS FROM payment_methods LIKE 'is_dp_settlement'`
    );
    if (!cols || cols.length === 0) {
      await query(
        `ALTER TABLE payment_methods
         ADD COLUMN is_dp_settlement TINYINT(1) NOT NULL DEFAULT 0 AFTER is_taxable`
      );
      console.log('  Added is_dp_settlement column to payment_methods');
    }

    const res = await query(
      `UPDATE payment_methods
       SET is_dp_settlement = 1
       WHERE LOWER(TRIM(name)) = 'dp'
          OR LOWER(TRIM(name)) LIKE 'dp %'
          OR LOWER(TRIM(name)) LIKE '% dp %'`
    );
    if (res.affectedRows > 0) {
      console.log(`  Initialized is_dp_settlement = 1 for ${res.affectedRows} DP payment method(s)`);
    }
  },

  down: async ({ query }) => {
    const cols = await query(
      `SHOW COLUMNS FROM payment_methods LIKE 'is_dp_settlement'`
    );
    if (cols && cols.length > 0) {
      await query(`ALTER TABLE payment_methods DROP COLUMN is_dp_settlement`);
    }
  }
};
