module.exports = {
  up: async ({ query }) => {
    const cols = await query(
      `SHOW COLUMNS FROM cashier_report_notes LIKE 'attachments'`
    );
    if (!cols || cols.length === 0) {
      await query(
        `ALTER TABLE cashier_report_notes
         ADD COLUMN attachments JSON NULL AFTER content`
      );
      console.log('  Added attachments column to cashier_report_notes');
    }
  },

  down: async ({ query }) => {
    const cols = await query(
      `SHOW COLUMNS FROM cashier_report_notes LIKE 'attachments'`
    );
    if (cols && cols.length > 0) {
      await query(`ALTER TABLE cashier_report_notes DROP COLUMN attachments`);
    }
  }
};
