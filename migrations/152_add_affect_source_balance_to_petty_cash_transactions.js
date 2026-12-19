module.exports = {
  up: async ({ query }) => {
    const cols = await query(
      `SHOW COLUMNS FROM petty_cash_transactions LIKE 'affect_source_balance'`
    );
    if (!cols || cols.length === 0) {
      await query(
        `ALTER TABLE petty_cash_transactions
         ADD COLUMN affect_source_balance TINYINT(1) NOT NULL DEFAULT 1 AFTER bank_account_id`
      );
    }
    console.log('  Added affect_source_balance column to petty_cash_transactions');
  },

  down: async ({ query }) => {
    const cols = await query(
      `SHOW COLUMNS FROM petty_cash_transactions LIKE 'affect_source_balance'`
    );
    if (cols && cols.length > 0) {
      await query(
        `ALTER TABLE petty_cash_transactions DROP COLUMN affect_source_balance`
      );
    }
    console.log('  Dropped affect_source_balance column from petty_cash_transactions');
  }
};
