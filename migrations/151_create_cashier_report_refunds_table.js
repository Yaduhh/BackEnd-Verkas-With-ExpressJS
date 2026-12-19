module.exports = {
  up: async ({ query }) => {
    await query(`
      CREATE TABLE IF NOT EXISTS cashier_report_refunds (
        id INT AUTO_INCREMENT PRIMARY KEY,
        report_id INT NOT NULL,
        customer_name VARCHAR(200) NOT NULL DEFAULT '',
        account_holder_name VARCHAR(200) NULL DEFAULT NULL,
        refund_date DATE NULL DEFAULT NULL,
        refund_amount DECIMAL(15,2) NOT NULL DEFAULT 0,
        payment_method_id INT NULL DEFAULT NULL,
        payment_channel VARCHAR(150) NULL DEFAULT NULL,
        bank_account_id INT NULL DEFAULT NULL,
        refund_status ENUM('belum_refund', 'proses', 'sudah_refund') NOT NULL DEFAULT 'sudah_refund',
        notes VARCHAR(500) NULL DEFAULT NULL,
        is_verified TINYINT(1) NOT NULL DEFAULT 0,
        verified_by INT NULL DEFAULT NULL,
        verified_at DATETIME NULL DEFAULT NULL,
        sort_order INT NOT NULL DEFAULT 0,
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
        INDEX idx_crr_report_sort (report_id, sort_order),
        INDEX idx_crr_bank_status_date (bank_account_id, refund_status, refund_date),
        INDEX idx_crr_pm (payment_method_id),
        CONSTRAINT fk_crr_report FOREIGN KEY (report_id) REFERENCES cashier_daily_reports(id) ON DELETE CASCADE,
        CONSTRAINT fk_crr_pm FOREIGN KEY (payment_method_id) REFERENCES payment_methods(id) ON DELETE SET NULL,
        CONSTRAINT fk_crr_bank FOREIGN KEY (bank_account_id) REFERENCES bank_accounts(id) ON DELETE SET NULL,
        CONSTRAINT fk_crr_verified_by FOREIGN KEY (verified_by) REFERENCES users(id) ON DELETE SET NULL
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
    `);
    console.log('  Created cashier_report_refunds table');
  },

  down: async ({ query }) => {
    await query(`DROP TABLE IF EXISTS cashier_report_refunds;`);
    console.log('  Dropped cashier_report_refunds table');
  }
};
