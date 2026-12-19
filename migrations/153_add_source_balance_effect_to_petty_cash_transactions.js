module.exports = {
  up: async ({ query }) => {
    const cols = await query(
      `SHOW COLUMNS FROM petty_cash_transactions LIKE 'source_balance_effect'`
    );
    if (!cols || cols.length === 0) {
      await query(
        `ALTER TABLE petty_cash_transactions
         ADD COLUMN source_balance_effect ENUM('subtract', 'add', 'none') NOT NULL DEFAULT 'subtract'
         AFTER affect_source_balance`
      );
      await query(
        `UPDATE petty_cash_transactions
         SET source_balance_effect = 'none'
         WHERE affect_source_balance = 0`
      );
    }
    console.log('  Added source_balance_effect column to petty_cash_transactions');
  },

  down: async ({ query }) => {
    const cols = await query(
      `SHOW COLUMNS FROM petty_cash_transactions LIKE 'source_balance_effect'`
    );
    if (cols && cols.length > 0) {
      await query(
        `ALTER TABLE petty_cash_transactions DROP COLUMN source_balance_effect`
      );
    }
    console.log('  Dropped source_balance_effect column from petty_cash_transactions');
  }
};
