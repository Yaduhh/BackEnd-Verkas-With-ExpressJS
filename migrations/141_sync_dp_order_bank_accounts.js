module.exports = {
  up: async ({ query }) => {
    const updDp = await query(
      `UPDATE cashier_report_orders cro
       JOIN payment_methods pm ON cro.dp_payment_method_id = pm.id
       SET cro.bank_account_id = pm.default_bank_account_id
       WHERE cro.order_section = 'dp_deposit'
         AND pm.default_bank_account_id IS NOT NULL
         AND (cro.bank_account_id IS NULL OR cro.bank_account_id != pm.default_bank_account_id)`
    );
    if (updDp.affectedRows > 0) {
      console.log(`  Synced bank_account_id on ${updDp.affectedRows} dp_deposit order(s) from payment_methods.default_bank_account_id`);
    }

    const updSet = await query(
      `UPDATE cashier_report_orders cro
       JOIN payment_methods pm ON cro.settlement_payment_method_id = pm.id
       SET cro.settlement_bank_account_id = pm.default_bank_account_id
       WHERE cro.order_section = 'dp_deposit'
         AND pm.default_bank_account_id IS NOT NULL
         AND (cro.settlement_bank_account_id IS NULL OR cro.settlement_bank_account_id != pm.default_bank_account_id)`
    );
    if (updSet.affectedRows > 0) {
      console.log(`  Synced settlement_bank_account_id on ${updSet.affectedRows} dp_deposit order(s)`);
    }
  },

  down: async () => {
    // Data backfill only
  }
};
