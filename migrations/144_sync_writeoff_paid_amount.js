module.exports = {
  up: async ({ query }) => {
    // 1. Sync transaction_mitra_details.paid_amount so non-cash write-offs are excluded from cash paid_amount
    const updTmd = await query(`
      UPDATE transaction_mitra_details tmd
      JOIN (
        SELECT
          tmd_sub.id AS tmd_id,
          COALESCE(SUM(tr.amount), 0) AS writeoff_sum
        FROM transaction_mitra_details tmd_sub
        JOIN transaction_repayments tr
          ON (
            tr.transaction_mitra_detail_id = tmd_sub.id
            OR (
              tr.transaction_mitra_detail_id IS NULL
              AND tr.transaction_id = tmd_sub.transaction_id
              AND tr.mitra_piutang_id = tmd_sub.mitra_piutang_id
            )
          )
        WHERE tr.deleted_at IS NULL
          AND COALESCE(tr.is_writeoff, 0) = 1
        GROUP BY tmd_sub.id
      ) wo ON wo.tmd_id = tmd.id
      SET tmd.paid_amount = GREATEST(0, tmd.amount - COALESCE(tmd.remaining_debt, 0) - wo.writeoff_sum)
      WHERE tmd.paid_amount > GREATEST(0, tmd.amount - COALESCE(tmd.remaining_debt, 0) - wo.writeoff_sum)
    `);
    if (updTmd.affectedRows > 0) {
      console.log(`  Synced paid_amount on ${updTmd.affectedRows} transaction_mitra_details row(s) excluding write-offs`);
    }

    // 2. Sync transactions.paid_amount for transactions WITH transaction_mitra_details
    const updTxWithTmd = await query(`
      UPDATE transactions t
      JOIN (
        SELECT transaction_id, SUM(paid_amount) AS sum_paid
        FROM transaction_mitra_details
        GROUP BY transaction_id
      ) tmd_agg ON tmd_agg.transaction_id = t.id
      SET t.paid_amount = tmd_agg.sum_paid
      WHERE t.is_debt_payment = 1
        AND t.status_deleted = false
        AND EXISTS (
          SELECT 1 FROM transaction_repayments tr
          WHERE tr.transaction_id = t.id
            AND tr.deleted_at IS NULL
            AND COALESCE(tr.is_writeoff, 0) = 1
        )
        AND COALESCE(t.paid_amount, 0) != tmd_agg.sum_paid
    `);
    if (updTxWithTmd.affectedRows > 0) {
      console.log(`  Synced paid_amount on ${updTxWithTmd.affectedRows} transaction(s) with mitra details`);
    }

    // 3. Sync transactions.paid_amount for legacy single-mitra transactions WITHOUT transaction_mitra_details
    const updTxLegacy = await query(`
      UPDATE transactions t
      JOIN (
        SELECT transaction_id, COALESCE(SUM(amount), 0) AS writeoff_sum
        FROM transaction_repayments
        WHERE transaction_id IS NOT NULL
          AND deleted_at IS NULL
          AND COALESCE(is_writeoff, 0) = 1
        GROUP BY transaction_id
      ) wo ON wo.transaction_id = t.id
      SET t.paid_amount = GREATEST(0, t.amount - COALESCE(t.remaining_debt, 0) - wo.writeoff_sum)
      WHERE t.is_debt_payment = 1
        AND t.status_deleted = false
        AND NOT EXISTS (SELECT 1 FROM transaction_mitra_details tmd WHERE tmd.transaction_id = t.id)
        AND COALESCE(t.paid_amount, 0) > GREATEST(0, t.amount - COALESCE(t.remaining_debt, 0) - wo.writeoff_sum)
    `);
    if (updTxLegacy.affectedRows > 0) {
      console.log(`  Synced paid_amount on ${updTxLegacy.affectedRows} legacy debt transaction(s) excluding write-offs`);
    }
  },

  down: async () => {
    // Data backfill only
  }
};
