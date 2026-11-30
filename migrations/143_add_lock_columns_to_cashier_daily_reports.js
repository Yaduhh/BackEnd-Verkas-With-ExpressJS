module.exports = {
  up: async ({ query }) => {
    const isLockedCols = await query(
      `SHOW COLUMNS FROM cashier_daily_reports LIKE 'is_locked'`
    );
    if (!isLockedCols || isLockedCols.length === 0) {
      await query(
        `ALTER TABLE cashier_daily_reports
         ADD COLUMN is_locked TINYINT(1) NOT NULL DEFAULT 0 AFTER status,
         ADD COLUMN locked_by INT NULL DEFAULT NULL AFTER is_locked,
         ADD COLUMN locked_at DATETIME NULL DEFAULT NULL AFTER locked_by,
         ADD INDEX idx_cdr_branch_date_locked (branch_id, report_date, is_locked)`
      );
      console.log('  Added is_locked, locked_by, locked_at columns to cashier_daily_reports');
    }
  },

  down: async ({ query }) => {
    const isLockedCols = await query(
      `SHOW COLUMNS FROM cashier_daily_reports LIKE 'is_locked'`
    );
    if (isLockedCols && isLockedCols.length > 0) {
      await query(
        `ALTER TABLE cashier_daily_reports
         DROP INDEX idx_cdr_branch_date_locked,
         DROP COLUMN locked_at,
         DROP COLUMN locked_by,
         DROP COLUMN is_locked`
      );
    }
  }
};
