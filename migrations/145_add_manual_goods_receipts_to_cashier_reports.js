module.exports = {
  up: async ({ query }) => {
    const columns = await query("SHOW COLUMNS FROM cashier_daily_reports LIKE 'manual_goods_receipts'");
    if (!columns.length) {
      await query('ALTER TABLE cashier_daily_reports ADD COLUMN manual_goods_receipts JSON NULL');
    }
  },

  down: async ({ query }) => {
    const columns = await query("SHOW COLUMNS FROM cashier_daily_reports LIKE 'manual_goods_receipts'");
    if (columns.length) {
      await query('ALTER TABLE cashier_daily_reports DROP COLUMN manual_goods_receipts');
    }
  }
};
