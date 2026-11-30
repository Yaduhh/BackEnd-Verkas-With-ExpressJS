module.exports = {
  up: async ({ query }) => {
    const cols = await query(
      `SELECT COLUMN_NAME FROM INFORMATION_SCHEMA.COLUMNS
       WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'users'
         AND COLUMN_NAME = 'admin_division'`
    );
    if (cols.length === 0) {
      await query(
        `ALTER TABLE users
         ADD COLUMN admin_division ENUM('general', 'ar', 'ap', 'ar_ap') NOT NULL DEFAULT 'general' AFTER role`
      );
      console.log('  Added admin_division column to users');
    }
  },

  down: async ({ query }) => {
    const cols = await query(
      `SELECT COLUMN_NAME FROM INFORMATION_SCHEMA.COLUMNS
       WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'users'
         AND COLUMN_NAME = 'admin_division'`
    );
    if (cols.length > 0) {
      await query(`ALTER TABLE users DROP COLUMN admin_division`);
    }
  }
};
