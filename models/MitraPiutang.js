const { query } = require('../config/database');

class MitraPiutang {
  // Find by ID (with debt stats)
  static async findById(id, branchId) {
    const results = await query(
      `SELECT mp.*, 
              COALESCE(u.name, u.email) as creator_name,
              (
                SELECT COALESCE(SUM(t.remaining_debt), 0)
                FROM transactions t
                WHERE t.mitra_piutang_id = mp.id 
                AND t.status_deleted = false
                AND (t.is_draft = false OR t.is_draft IS NULL)
                AND NOT EXISTS (SELECT 1 FROM transaction_mitra_details WHERE transaction_id = t.id)
              ) + (
                SELECT COALESCE(SUM(tmd.remaining_debt), 0)
                FROM transaction_mitra_details tmd
                JOIN transactions t ON tmd.transaction_id = t.id
                WHERE tmd.mitra_piutang_id = mp.id AND t.status_deleted = false
                AND (t.is_draft = false OR t.is_draft IS NULL)
              ) + GREATEST(0, COALESCE(mp.initial_balance, 0) - COALESCE(mp.initial_balance_paid, 0)) as total_piutang,
              GREATEST(0, COALESCE(mp.initial_balance, 0) - COALESCE(mp.initial_balance_paid, 0)) as initial_balance_remaining
       FROM mitra_piutang mp
       LEFT JOIN users u ON mp.created_by = u.id
       WHERE mp.id = ? AND mp.branch_id = ? AND mp.deleted_at IS NULL`,
      [id, branchId]
    );
    return results[0] || null;
  }

  // Find all (with branch isolation or group branchIds, cumulative remaining debt as of endDate, and period mutation breakdown)
  static async findAll({ branchId, branchIds, includeDeleted = false, startDate, endDate }) {
    const normalizedBranchIds = Array.isArray(branchIds)
      ? branchIds.map(id => parseInt(id, 10)).filter(id => !isNaN(id))
      : [];

    if (!branchId && normalizedBranchIds.length === 0) {
      throw new Error('Branch ID is required for MitraPiutang.findAll');
    }

    const params = [];

    // 1. Cumulative unpaid transactions up to endDate (never drop prior months' unpaid debt on startDate)
    const txEndFilter = endDate ? ' AND DATE(t.transaction_date) <= ?' : '';
    const repayAfterSql = endDate
      ? `COALESCE((
          SELECT SUM(tr.amount)
          FROM transaction_repayments tr
          WHERE tr.transaction_id = t.id
          AND tr.mitra_piutang_id = mp.id
          AND DATE(tr.payment_date) > ?
          AND tr.deleted_at IS NULL
        ), 0)`
      : '0';

    const repayAfterTmdSql = endDate
      ? `COALESCE((
          SELECT SUM(tr.amount)
          FROM transaction_repayments tr
          WHERE tr.transaction_id = t.id
          AND (tr.transaction_mitra_detail_id = tmd.id OR (tr.transaction_mitra_detail_id IS NULL AND tr.mitra_piutang_id = mp.id))
          AND DATE(tr.payment_date) > ?
          AND tr.deleted_at IS NULL
        ), 0)`
      : '0';

    const initCutOffCond = endDate
      ? '(mp.initial_balance_date IS NULL OR DATE(mp.initial_balance_date) <= ?)'
      : '1=1';

    const initRepayAfterSql = endDate
      ? `COALESCE((
          SELECT SUM(tr_i.amount)
          FROM transaction_repayments tr_i
          WHERE tr_i.transaction_id IS NULL
          AND tr_i.mitra_piutang_id = mp.id
          AND DATE(tr_i.payment_date) > ?
          AND tr_i.deleted_at IS NULL
        ), 0)`
      : '0';

    // 2. Period filters for mutation columns (piutang baru, pelunasan kas, pemutihan)
    let periodTxDateSql = '';
    if (startDate) periodTxDateSql += ' AND DATE(t.transaction_date) >= ?';
    if (endDate) periodTxDateSql += ' AND DATE(t.transaction_date) <= ?';

    let periodRepayDateSql = '';
    if (startDate) periodRepayDateSql += ' AND DATE(tr.payment_date) >= ?';
    if (endDate) periodRepayDateSql += ' AND DATE(tr.payment_date) <= ?';

    let initInPeriodCond = 'mp.initial_balance_date IS NOT NULL';
    if (startDate) initInPeriodCond += ' AND DATE(mp.initial_balance_date) >= ?';
    if (endDate) initInPeriodCond += ' AND DATE(mp.initial_balance_date) <= ?';

    // Build ordered bind parameters matching placeholders in SELECT
    // Single-mitra debt up to endDate
    if (endDate) params.push(endDate);
    if (endDate) params.push(endDate);
    // Multi-mitra debt up to endDate
    if (endDate) params.push(endDate);
    if (endDate) params.push(endDate);
    // Initial balance cutoff & repay after endDate
    if (endDate) {
      params.push(endDate);
      params.push(endDate);
    }
    // Single-mitra period_piutang
    if (startDate) params.push(startDate);
    if (endDate) params.push(endDate);
    // Multi-mitra period_piutang
    if (startDate) params.push(startDate);
    if (endDate) params.push(endDate);
    // Initial balance created in period
    if (startDate) params.push(startDate);
    if (endDate) params.push(endDate);
    // period_pelunasan
    if (startDate) params.push(startDate);
    if (endDate) params.push(endDate);
    // period_pemutihan
    if (startDate) params.push(startDate);
    if (endDate) params.push(endDate);
    // initial_balance_remaining duplicate select
    if (endDate) {
      params.push(endDate);
      params.push(endDate);
    }
    // branch_id filter
    if (normalizedBranchIds.length > 0) {
      params.push(...normalizedBranchIds);
    } else {
      params.push(branchId);
    }

    let sql = `
      SELECT mp.*,
             COALESCE(u.name, u.email) as creator_name,
             (
               (
                 SELECT COALESCE(SUM(t.remaining_debt + ${repayAfterSql}), 0)
                 FROM transactions t
                 WHERE t.mitra_piutang_id = mp.id
                 AND t.status_deleted = false
                 AND (t.is_draft = false OR t.is_draft IS NULL)
                 AND NOT EXISTS (SELECT 1 FROM transaction_mitra_details WHERE transaction_id = t.id)
                 ${txEndFilter}
               ) + (
                 SELECT COALESCE(SUM(tmd.remaining_debt + ${repayAfterTmdSql}), 0)
                 FROM transaction_mitra_details tmd
                 JOIN transactions t ON tmd.transaction_id = t.id
                 WHERE tmd.mitra_piutang_id = mp.id AND t.status_deleted = false
                 AND (t.is_draft = false OR t.is_draft IS NULL)
                 ${txEndFilter}
               ) + (
                 CASE WHEN ${initCutOffCond}
                   THEN GREATEST(0, COALESCE(mp.initial_balance, 0) - COALESCE(mp.initial_balance_paid, 0) + ${initRepayAfterSql})
                   ELSE 0
                 END
               )
             ) as total_piutang,
             (
               (
                 SELECT COALESCE(SUM(
                   t.remaining_debt + COALESCE((
                     SELECT SUM(tr_all.amount) FROM transaction_repayments tr_all
                     WHERE tr_all.transaction_id = t.id AND tr_all.mitra_piutang_id = mp.id AND tr_all.deleted_at IS NULL
                   ), 0)
                 ), 0)
                 FROM transactions t
                 WHERE t.mitra_piutang_id = mp.id
                 AND t.status_deleted = false
                 AND (t.is_draft = false OR t.is_draft IS NULL)
                 AND NOT EXISTS (SELECT 1 FROM transaction_mitra_details WHERE transaction_id = t.id)
                 ${periodTxDateSql}
               ) + (
                 SELECT COALESCE(SUM(
                   tmd.remaining_debt + COALESCE((
                     SELECT SUM(tr_all.amount) FROM transaction_repayments tr_all
                     WHERE tr_all.transaction_id = t.id
                       AND (tr_all.transaction_mitra_detail_id = tmd.id OR (tr_all.transaction_mitra_detail_id IS NULL AND tr_all.mitra_piutang_id = mp.id))
                       AND tr_all.deleted_at IS NULL
                   ), 0)
                 ), 0)
                 FROM transaction_mitra_details tmd
                 JOIN transactions t ON tmd.transaction_id = t.id
                 WHERE tmd.mitra_piutang_id = mp.id AND t.status_deleted = false
                 AND (t.is_draft = false OR t.is_draft IS NULL)
                 ${periodTxDateSql}
               ) + (
                 CASE WHEN ${initInPeriodCond}
                   THEN COALESCE(mp.initial_balance, 0)
                   ELSE 0
                 END
               )
             ) as period_piutang,
             (
               SELECT COALESCE(SUM(tr.amount), 0)
               FROM transaction_repayments tr
               LEFT JOIN transactions t_r ON tr.transaction_id = t_r.id
               WHERE tr.mitra_piutang_id = mp.id
                 AND tr.deleted_at IS NULL
                 AND COALESCE(tr.is_writeoff, 0) = 0
                 AND (t_r.id IS NULL OR t_r.status_deleted = false)
                 ${periodRepayDateSql}
             ) as period_pelunasan,
             (
               SELECT COALESCE(SUM(tr.amount), 0)
               FROM transaction_repayments tr
               LEFT JOIN transactions t_r ON tr.transaction_id = t_r.id
               WHERE tr.mitra_piutang_id = mp.id
                 AND tr.deleted_at IS NULL
                 AND COALESCE(tr.is_writeoff, 0) = 1
                 AND (t_r.id IS NULL OR t_r.status_deleted = false)
                 ${periodRepayDateSql}
             ) as period_pemutihan,
             (
               CASE WHEN ${initCutOffCond}
                 THEN GREATEST(0, COALESCE(mp.initial_balance, 0) - COALESCE(mp.initial_balance_paid, 0) + ${initRepayAfterSql})
                 ELSE 0
               END
             ) as initial_balance_remaining
      FROM mitra_piutang mp
      LEFT JOIN users u ON mp.created_by = u.id
      WHERE ${normalizedBranchIds.length > 0 ? `mp.branch_id IN (${normalizedBranchIds.map(() => '?').join(', ')})` : 'mp.branch_id = ?'}
    `;

    if (!includeDeleted) {
      sql += ' AND mp.deleted_at IS NULL';
    }

    sql += ' ORDER BY mp.created_at DESC';

    const results = await query(sql, params);
    return results;
  }

  // Create
  static async create({ branchId, nama, createdBy, initialBalance = 0, initialBalanceDate = null, initialBalanceNote = null }) {
    const result = await query(
      `INSERT INTO mitra_piutang (branch_id, nama, created_by, initial_balance, initial_balance_date, initial_balance_note, initial_balance_paid)
       VALUES (?, ?, ?, ?, ?, ?, 0.00)`,
      [branchId, nama, createdBy, parseFloat(initialBalance) || 0, initialBalanceDate || null, initialBalanceNote || null]
    );
    return await this.findById(result.insertId, branchId);
  }

  // Update
  static async update(id, branchId, { nama, initialBalance, initialBalanceDate, initialBalanceNote, initialBalancePaid }) {
    const updates = [];
    const params = [];

    if (nama !== undefined) {
      updates.push('nama = ?');
      params.push(nama);
    }
    if (initialBalance !== undefined) {
      updates.push('initial_balance = ?');
      params.push(parseFloat(initialBalance) || 0);
    }
    if (initialBalanceDate !== undefined) {
      updates.push('initial_balance_date = ?');
      params.push(initialBalanceDate || null);
    }
    if (initialBalanceNote !== undefined) {
      updates.push('initial_balance_note = ?');
      params.push(initialBalanceNote || null);
    }
    if (initialBalancePaid !== undefined) {
      updates.push('initial_balance_paid = ?');
      params.push(parseFloat(initialBalancePaid) || 0);
    }

    if (updates.length === 0) return await this.findById(id, branchId);

    params.push(id, branchId);
    await query(
      `UPDATE mitra_piutang 
       SET ${updates.join(', ')}, updated_at = CURRENT_TIMESTAMP
       WHERE id = ? AND branch_id = ? AND deleted_at IS NULL`,
      params
    );
    return await this.findById(id, branchId);
  }

  // Soft delete
  static async delete(id, branchId) {
    await query(
      `UPDATE mitra_piutang 
       SET deleted_at = CURRENT_TIMESTAMP
       WHERE id = ? AND branch_id = ? AND deleted_at IS NULL`,
      [id, branchId]
    );
    return true;
  }

  // Restore
  static async restore(id, branchId) {
    await query(
      `UPDATE mitra_piutang 
       SET deleted_at = NULL
       WHERE id = ? AND branch_id = ? AND deleted_at IS NOT NULL`,
      [id, branchId]
    );
    return await this.findById(id, branchId);
  }

  // Total cash repayments collected in [startDate, endDate] for prior-period debts (transactions + initial_balance cut-off)
  static async getPreviousPeriodRepayments({ branchId, startDate, endDate }) {
    const rows = await query(
      `SELECT COALESCE(SUM(tr.amount), 0) as total
       FROM transaction_repayments tr
       LEFT JOIN transactions t ON tr.transaction_id = t.id
       LEFT JOIN mitra_piutang mp ON tr.mitra_piutang_id = mp.id
       WHERE DATE(tr.payment_date) BETWEEN ? AND ?
         AND tr.deleted_at IS NULL
         AND (tr.is_writeoff = 0 OR tr.is_writeoff IS NULL)
         AND (
           (
             tr.transaction_id IS NOT NULL
             AND DATE(t.transaction_date) < ?
             AND t.branch_id = ?
             AND t.status_deleted = false
             AND (t.is_draft = false OR t.is_draft IS NULL)
           )
           OR (
             tr.transaction_id IS NULL
             AND tr.mitra_piutang_id IS NOT NULL
             AND mp.branch_id = ?
             AND mp.deleted_at IS NULL
             AND (mp.initial_balance_date IS NULL OR DATE(mp.initial_balance_date) < ?)
           )
         )`,
      [startDate, endDate, startDate, branchId, branchId, startDate]
    );
    return parseFloat(rows[0]?.total) || 0;
  }

  /**
   * Period breakdown of Piutang & Write-offs (Pemutihan / Refund Penjualan):
   * - activePiutang: unpaid remaining debt from transactions in [startDate, endDate] as of endDate
   * - samePeriodWriteoff: write-offs on transactions created in [startDate, endDate] with payment_date <= endDate
   *   (kept as deduction from profit/saldo so write-offs never inflate cash balance)
   * - periodPemutihan: all non-cash write-offs recorded with payment_date in [startDate, endDate]
   * - totalDeduction: activePiutang + samePeriodWriteoff
   */
  static async getPeriodPiutangBreakdown({ branchId, startDate, endDate }) {
    const startDt = startDate.includes(':') ? startDate : `${startDate} 00:00:00`;
    const endDt = endDate.includes(':') ? endDate : `${endDate} 23:59:59`;
    const startOnly = startDate.split(' ')[0].split('T')[0];
    const endOnly = endDate.split(' ')[0].split('T')[0];

    const [activeRows, samePeriodWoRows, periodWoRows] = await Promise.all([
      query(
        `SELECT (
          SELECT COALESCE(SUM(t.remaining_debt + COALESCE((
            SELECT SUM(tr.amount)
            FROM transaction_repayments tr
            WHERE tr.transaction_id = t.id
              AND tr.payment_date > ?
              AND tr.deleted_at IS NULL
          ), 0)), 0)
          FROM transactions t
          JOIN mitra_piutang mp ON t.mitra_piutang_id = mp.id
          WHERE mp.branch_id = ? AND t.status_deleted = false AND (t.is_draft = false OR t.is_draft IS NULL) AND mp.deleted_at IS NULL
            AND t.transaction_date BETWEEN ? AND ?
            AND NOT EXISTS (SELECT 1 FROM transaction_mitra_details WHERE transaction_id = t.id)
        ) + (
          SELECT COALESCE(SUM(tmd.remaining_debt + COALESCE((
            SELECT SUM(tr.amount)
            FROM transaction_repayments tr
            WHERE tr.transaction_id = t.id
              AND (tr.transaction_mitra_detail_id = tmd.id OR (tr.transaction_mitra_detail_id IS NULL AND tr.mitra_piutang_id = mp.id))
              AND tr.payment_date > ?
              AND tr.deleted_at IS NULL
          ), 0)), 0)
          FROM transaction_mitra_details tmd
          JOIN transactions t ON tmd.transaction_id = t.id
          JOIN mitra_piutang mp ON tmd.mitra_piutang_id = mp.id
          WHERE mp.branch_id = ? AND t.status_deleted = false AND (t.is_draft = false OR t.is_draft IS NULL) AND mp.deleted_at IS NULL
            AND t.transaction_date BETWEEN ? AND ?
        ) AS active_piutang`,
        [endDt, branchId, startDt, endDt, endDt, branchId, startDt, endDt]
      ),
      query(
        `SELECT COALESCE(SUM(tr.amount), 0) AS same_period_writeoff
         FROM transaction_repayments tr
         JOIN transactions t ON tr.transaction_id = t.id
         JOIN mitra_piutang mp ON tr.mitra_piutang_id = mp.id
         WHERE mp.branch_id = ?
           AND mp.deleted_at IS NULL
           AND t.status_deleted = false
           AND (t.is_draft = false OR t.is_draft IS NULL)
           AND t.transaction_date BETWEEN ? AND ?
           AND tr.deleted_at IS NULL
           AND COALESCE(tr.is_writeoff, 0) = 1
           AND tr.payment_date <= ?`,
        [branchId, startDt, endDt, endDt]
      ),
      query(
        `SELECT COALESCE(SUM(tr.amount), 0) AS period_pemutihan
         FROM transaction_repayments tr
         JOIN mitra_piutang mp ON tr.mitra_piutang_id = mp.id
         LEFT JOIN transactions t ON tr.transaction_id = t.id
         WHERE mp.branch_id = ?
           AND mp.deleted_at IS NULL
           AND tr.deleted_at IS NULL
           AND COALESCE(tr.is_writeoff, 0) = 1
           AND (t.id IS NULL OR (t.status_deleted = false AND (t.is_draft = false OR t.is_draft IS NULL)))
           AND DATE(tr.payment_date) BETWEEN ? AND ?`,
        [branchId, startOnly, endOnly]
      )
    ]);

    const activePiutang = parseFloat(activeRows[0]?.active_piutang) || 0;
    const samePeriodWriteoff = parseFloat(samePeriodWoRows[0]?.same_period_writeoff) || 0;
    const periodPemutihan = parseFloat(periodWoRows[0]?.period_pemutihan) || 0;

    return {
      activePiutang,
      samePeriodWriteoff,
      periodPemutihan,
      totalDeduction: activePiutang + samePeriodWriteoff
    };
  }
}

module.exports = MitraPiutang;

