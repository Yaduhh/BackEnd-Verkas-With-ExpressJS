const { query } = require('../config/database');
const { ensurePettyCashLockColumn, normalizeLockBankFlag } = require('../utils/pettyCashHelper');

// Opsi 1: Exclude payment methods configured with is_dp_settlement = 1 from transaction_income_details (already credited from dp_deposit on transfer date)
const DP_METHOD_EXCLUDE_SQL = `COALESCE(pm_tid.is_dp_settlement, 0) = 0`;
const DP_DEPOSIT_TOTAL_SQL = `(CASE WHEN cro.total_amount > 0 THEN cro.total_amount ELSE cro.product_total_amount + COALESCE(cro.ongkir_amount, 0) END)`;
const DP_DEPOSIT_DP_DATE_SQL = `COALESCE(cro.dp_transfer_date, cro.settlement_transfer_date, cdr.report_date)`;
const DP_DEPOSIT_DP_BANK_SQL = `CASE WHEN cro.dp_amount > 0 THEN cro.bank_account_id ELSE COALESCE(cro.bank_account_id, cro.settlement_bank_account_id) END`;
const DP_DEPOSIT_DP_AMOUNT_SQL = `
  CASE
    WHEN cro.dp_amount > 0 THEN cro.dp_amount
    ELSE ${DP_DEPOSIT_TOTAL_SQL}
  END
`;
const DP_DEPOSIT_SETTLEMENT_DATE_SQL = `cro.settlement_transfer_date`;
const DP_DEPOSIT_SETTLEMENT_BANK_SQL = `COALESCE(cro.settlement_bank_account_id, cro.bank_account_id)`;
const DP_DEPOSIT_SETTLEMENT_AMOUNT_SQL = `
  CASE
    WHEN cro.dp_amount > 0 AND cro.settlement_transfer_date IS NOT NULL THEN
      CASE
        WHEN COALESCE(cro.settlement_amount, 0) > 0
          THEN GREATEST(0, LEAST(${DP_DEPOSIT_TOTAL_SQL} - cro.dp_amount, cro.settlement_amount))
        ELSE GREATEST(0, ${DP_DEPOSIT_TOTAL_SQL} - cro.dp_amount)
      END
    ELSE 0
  END
`;
const CASHIER_REFUND_DATE_SQL = `COALESCE(crr.refund_date, cdr.report_date)`;
const DP_DEPOSIT_DEDUP_SQL = `
  (
    cro.external_source IS NULL
    OR cro.external_source != 'pesan_bosgil'
    OR cro.external_reference_id IS NULL
    OR NOT EXISTS (
      SELECT 1
      FROM cashier_report_orders cro2
      JOIN cashier_daily_reports cdr2 ON cro2.report_id = cdr2.id
      WHERE cro2.order_section = 'dp_deposit'
        AND cro2.external_source = 'pesan_bosgil'
        AND cdr2.branch_id = cdr.branch_id
        AND cdr2.status != 'draft'
        AND SUBSTRING_INDEX(cro2.external_reference_id, '_dep', 1) = SUBSTRING_INDEX(cro.external_reference_id, '_dep', 1)
        AND (
          cdr2.report_date > cdr.report_date
          OR (cdr2.report_date = cdr.report_date AND cro2.id > cro.id)
        )
    )
  )
`;

// Admin pesanan ongkir harus di-skip kalau order-nya sudah punya pasangan DP deposit.
// Referensi DP deposit di Pesan-BosGiL memakai suffix _dep / _dep_dp / _dep_lunas.
const ADMIN_ONGKIR_NO_LINKED_DP_SQL = `
  NOT EXISTS (
    SELECT 1
    FROM cashier_report_orders dep
    JOIN cashier_daily_reports dep_cdr ON dep_cdr.id = dep.report_id
    WHERE dep.order_section = 'dp_deposit'
      AND dep_cdr.branch_id = cdr.branch_id
      AND dep.external_reference_id IN (
        cro.external_reference_id,
        CONCAT(cro.external_reference_id, '_dep'),
        CONCAT(cro.external_reference_id, '_dep_dp'),
        CONCAT(cro.external_reference_id, '_dep_lunas')
      )
  )
`;

const ADMIN_ONGKIR_BCA_C1_AMOUNT_SQL = `
  CASE
    WHEN JSON_VALID(cro.extra_data) THEN COALESCE(
      CAST(JSON_UNQUOTE(JSON_EXTRACT(cro.extra_data, '$.ongkir_bca_c1_amount')) AS DECIMAL(15,2)),
      0
    )
    ELSE 0
  END
`;

const ADMIN_ONGKIR_ROW_BANK_JOINS_SQL = `
  LEFT JOIN payment_methods pm_ongkir_set ON pm_ongkir_set.id = cro.settlement_payment_method_id
  LEFT JOIN bank_accounts ba_ongkir_set
    ON ba_ongkir_set.id = COALESCE(cro.settlement_bank_account_id, pm_ongkir_set.default_bank_account_id)
    AND ba_ongkir_set.status_deleted = 0
  LEFT JOIN payment_methods pm_ongkir_dp ON pm_ongkir_dp.id = cro.dp_payment_method_id
  LEFT JOIN bank_accounts ba_ongkir_dp
    ON ba_ongkir_dp.id = COALESCE(cro.bank_account_id, pm_ongkir_dp.default_bank_account_id)
    AND ba_ongkir_dp.status_deleted = 0
`;

function buildAdminOngkirBcaBankSql(branchAlias = 'br_ongkir') {
  return `
    CASE
      WHEN COALESCE(${branchAlias}.cashier_order_template, 'outlet') <> 'toko_online'
        AND ba_ongkir_set.id IS NOT NULL
        AND (
          LOWER(COALESCE(ba_ongkir_set.name, '')) LIKE '%bca%'
          OR LOWER(COALESCE(cro.settlement_channel, '')) LIKE '%bca%'
          OR LOWER(COALESCE(pm_ongkir_set.name, '')) LIKE '%bca%'
        )
        THEN ba_ongkir_set.id
      WHEN COALESCE(${branchAlias}.cashier_order_template, 'outlet') <> 'toko_online'
        AND ba_ongkir_dp.id IS NOT NULL
        AND (
          LOWER(COALESCE(ba_ongkir_dp.name, '')) LIKE '%bca%'
          OR LOWER(COALESCE(cro.dp_channel, '')) LIKE '%bca%'
          OR LOWER(COALESCE(pm_ongkir_dp.name, '')) LIKE '%bca%'
        )
        THEN ba_ongkir_dp.id
      ELSE COALESCE(cdr.admin_ongkir_bca_bank_account_id, ${branchAlias}.cashier_default_ongkir_bca_bank_account_id)
    END
  `;
}

function buildAdminOngkirMandiriBankSql(branchAlias = 'br_ongkir') {
  return `
    CASE
      WHEN COALESCE(${branchAlias}.cashier_order_template, 'outlet') <> 'toko_online'
        AND ba_ongkir_set.id IS NOT NULL
        AND (
          LOWER(COALESCE(ba_ongkir_set.name, '')) LIKE '%mandiri%'
          OR LOWER(COALESCE(cro.settlement_channel, '')) LIKE '%mandiri%'
          OR LOWER(COALESCE(pm_ongkir_set.name, '')) LIKE '%mandiri%'
        )
        THEN ba_ongkir_set.id
      WHEN COALESCE(${branchAlias}.cashier_order_template, 'outlet') <> 'toko_online'
        AND ba_ongkir_dp.id IS NOT NULL
        AND (
          LOWER(COALESCE(ba_ongkir_dp.name, '')) LIKE '%mandiri%'
          OR LOWER(COALESCE(cro.dp_channel, '')) LIKE '%mandiri%'
          OR LOWER(COALESCE(pm_ongkir_dp.name, '')) LIKE '%mandiri%'
        )
        THEN ba_ongkir_dp.id
      ELSE COALESCE(cdr.admin_ongkir_mandiri_bank_account_id, ${branchAlias}.cashier_default_ongkir_mandiri_bank_account_id)
    END
  `;
}

const ADMIN_ONGKIR_BCA_BANK_SQL = buildAdminOngkirBcaBankSql('br_ongkir');
const ADMIN_ONGKIR_BCA_C1_BANK_SQL = `COALESCE(cdr.admin_ongkir_bca_c1_bank_account_id, br_ongkir.cashier_default_ongkir_bca_c1_bank_account_id)`;
const ADMIN_ONGKIR_MANDIRI_BANK_SQL = buildAdminOngkirMandiriBankSql('br_ongkir');

let columnsReadyPromise = null;

async function ensureInitialBalanceColumns() {
  if (!columnsReadyPromise) {
    columnsReadyPromise = (async () => {
      try {
        const cols = await query(
          `SELECT COLUMN_NAME
           FROM INFORMATION_SCHEMA.COLUMNS
           WHERE TABLE_SCHEMA = DATABASE()
             AND TABLE_NAME = 'bank_accounts'
             AND COLUMN_NAME IN ('initial_balance', 'initial_balance_date', 'initial_balance_note')`
        );
        const existing = new Set(cols.map((c) => c.COLUMN_NAME));

        if (!existing.has('initial_balance')) {
          await query(
            `ALTER TABLE bank_accounts
             ADD COLUMN initial_balance DECIMAL(15, 2) NOT NULL DEFAULT 0.00 AFTER type`
          );
        }
        if (!existing.has('initial_balance_date')) {
          await query(
            `ALTER TABLE bank_accounts
             ADD COLUMN initial_balance_date DATE NULL DEFAULT NULL AFTER initial_balance`
          );
        }
        if (!existing.has('initial_balance_note')) {
          await query(
            `ALTER TABLE bank_accounts
             ADD COLUMN initial_balance_note VARCHAR(255) NULL DEFAULT NULL AFTER initial_balance_date`
          );
        }
      } catch (err) {
        columnsReadyPromise = null;
        throw err;
      }
    })();
  }
  return columnsReadyPromise;
}

function normalizeDateOnly(val) {
  if (!val) return null;
  if (val instanceof Date) {
    if (isNaN(val.getTime())) return null;
    const y = val.getFullYear();
    const m = String(val.getMonth() + 1).padStart(2, '0');
    const d = String(val.getDate()).padStart(2, '0');
    return `${y}-${m}-${d}`;
  }
  const str = String(val).trim();
  if (!str) return null;
  const match = str.match(/^(\d{4}-\d{2}-\d{2})/);
  return match ? match[1] : null;
}

const BALANCE_SQL = `
  CAST(
    CASE 
      WHEN ba.type = 'savings' THEN
        COALESCE(
          (SELECT SUM(saa.allocated_amount)
           FROM savings_account_allocations saa
           JOIN categories c ON saa.category_id = c.id
           WHERE saa.bank_account_id = ba.id 
             AND c.status_deleted = false
             AND (
               c.branch_id = ba.branch_id
               OR EXISTS (
                 SELECT 1 FROM bank_account_branches bab
                 WHERE bab.bank_account_id = ba.id AND bab.branch_id = c.branch_id
               )
             )),
          0
        )
      ELSE
        (
          COALESCE(ba.initial_balance, 0)
          +
          COALESCE(
            (SELECT SUM(
               CASE 
                 WHEN (t.is_debt_payment = 1 OR t.is_debt_payment = true) THEN COALESCE(t.paid_amount, 0)
                 ELSE t.amount + COALESCE((SELECT SUM(tr_s.amount) FROM transaction_refunds tr_s WHERE tr_s.transaction_id = t.id), 0)
               END
             )
             FROM transactions t
             WHERE t.bank_account_id = ba.id 
               AND t.type = 'income'
               AND t.status_deleted = false 
               AND (t.is_draft = false OR t.is_draft IS NULL)
               AND (ba.initial_balance_date IS NULL OR DATE(t.transaction_date) >= ba.initial_balance_date)),
            0
          )
          +
          COALESCE(
            (SELECT SUM(tr.amount)
             FROM transaction_refunds tr
             JOIN transactions t ON tr.transaction_id = t.id
             WHERE t.bank_account_id = ba.id
               AND t.type = 'expense'
               AND t.status_deleted = false
               AND (t.is_draft = false OR t.is_draft IS NULL)
               AND (ba.initial_balance_date IS NULL OR DATE(tr.refund_date) >= ba.initial_balance_date)),
            0
          )
          -
          COALESCE(
            (SELECT SUM(tr.amount)
             FROM transaction_refunds tr
             JOIN transactions t ON tr.transaction_id = t.id
             WHERE t.bank_account_id = ba.id
               AND t.type = 'income'
               AND COALESCE(t.is_debt_payment, 0) = 0
               AND t.status_deleted = false
               AND (t.is_draft = false OR t.is_draft IS NULL)
               AND (ba.initial_balance_date IS NULL OR DATE(tr.refund_date) >= ba.initial_balance_date)),
            0
          )
          +
          COALESCE(
            (SELECT SUM(COALESCE(tid.amount_cashier, 0))
             FROM transaction_income_details tid
             JOIN transactions t ON tid.transaction_id = t.id
             LEFT JOIN payment_methods pm_tid ON tid.payment_method_id = pm_tid.id
             WHERE tid.bank_account_id = ba.id
               AND t.status_deleted = false
               AND (t.is_draft = false OR t.is_draft IS NULL)
               AND ${DP_METHOD_EXCLUDE_SQL}
               AND (ba.initial_balance_date IS NULL OR DATE(t.transaction_date) >= ba.initial_balance_date)),
            0
          )
          +
          COALESCE(
            (SELECT SUM(CASE WHEN ${DP_DEPOSIT_DEDUP_SQL} THEN ${DP_DEPOSIT_DP_AMOUNT_SQL} ELSE 0 END)
             FROM cashier_report_orders cro
             JOIN cashier_daily_reports cdr ON cro.report_id = cdr.id
             WHERE ${DP_DEPOSIT_DP_BANK_SQL} = ba.id
               AND cro.order_section = 'dp_deposit'
               AND cdr.status != 'draft'
               AND (ba.initial_balance_date IS NULL OR ${DP_DEPOSIT_DP_DATE_SQL} >= ba.initial_balance_date)),
            0
          )
          +
          COALESCE(
            (SELECT SUM(CASE WHEN ${DP_DEPOSIT_DEDUP_SQL} THEN ${DP_DEPOSIT_SETTLEMENT_AMOUNT_SQL} ELSE 0 END)
             FROM cashier_report_orders cro
             JOIN cashier_daily_reports cdr ON cro.report_id = cdr.id
             WHERE ${DP_DEPOSIT_SETTLEMENT_BANK_SQL} = ba.id
               AND cro.order_section = 'dp_deposit'
               AND cdr.status != 'draft'
               AND cro.dp_amount > 0
               AND cro.settlement_transfer_date IS NOT NULL
               AND (ba.initial_balance_date IS NULL OR ${DP_DEPOSIT_SETTLEMENT_DATE_SQL} >= ba.initial_balance_date)),
            0
          )
          +
          COALESCE(
            (SELECT SUM(CASE WHEN ${ADMIN_ONGKIR_NO_LINKED_DP_SQL} THEN cro.ongkir_bca_amount ELSE 0 END)
             FROM cashier_report_orders cro
             JOIN cashier_daily_reports cdr ON cro.report_id = cdr.id
             LEFT JOIN branches br_ongkir ON br_ongkir.id = cdr.branch_id
             ${ADMIN_ONGKIR_ROW_BANK_JOINS_SQL}
             WHERE ${ADMIN_ONGKIR_BCA_BANK_SQL} = ba.id
               AND cdr.status <> 'draft'
               AND cro.order_section = 'admin_pesanan'
               AND cro.ongkir_bca_amount > 0
               AND (ba.initial_balance_date IS NULL OR cdr.report_date >= ba.initial_balance_date)),
            0
          )
          +
          COALESCE(
            (SELECT SUM(${ADMIN_ONGKIR_BCA_C1_AMOUNT_SQL})
             FROM cashier_report_orders cro
             JOIN cashier_daily_reports cdr ON cro.report_id = cdr.id
             LEFT JOIN branches br_ongkir ON br_ongkir.id = cdr.branch_id
             WHERE ${ADMIN_ONGKIR_BCA_C1_BANK_SQL} = ba.id
               AND cdr.status <> 'draft'
               AND cro.order_section = 'admin_pesanan'
               AND ${ADMIN_ONGKIR_BCA_C1_AMOUNT_SQL} > 0
               AND ${ADMIN_ONGKIR_NO_LINKED_DP_SQL}
               AND (ba.initial_balance_date IS NULL OR cdr.report_date >= ba.initial_balance_date)),
            0
          )
          +
          COALESCE(
            (SELECT SUM(CASE WHEN ${ADMIN_ONGKIR_NO_LINKED_DP_SQL} THEN cro.ongkir_mandiri_amount ELSE 0 END)
             FROM cashier_report_orders cro
             JOIN cashier_daily_reports cdr ON cro.report_id = cdr.id
             LEFT JOIN branches br_ongkir ON br_ongkir.id = cdr.branch_id
             ${ADMIN_ONGKIR_ROW_BANK_JOINS_SQL}
             WHERE ${ADMIN_ONGKIR_MANDIRI_BANK_SQL} = ba.id
               AND cdr.status <> 'draft'
               AND cro.order_section = 'admin_pesanan'
               AND cro.ongkir_mandiri_amount > 0
               AND (ba.initial_balance_date IS NULL OR cdr.report_date >= ba.initial_balance_date)),
            0
          )
          -
          COALESCE(
            (SELECT SUM(
               t.amount + COALESCE((SELECT SUM(tr_s.amount) FROM transaction_refunds tr_s WHERE tr_s.transaction_id = t.id), 0)
             )
             FROM transactions t
             WHERE t.bank_account_id = ba.id
               AND t.type = 'expense'
               AND t.status_deleted = false
               AND (t.is_draft = false OR t.is_draft IS NULL)
               AND (ba.initial_balance_date IS NULL OR DATE(t.transaction_date) >= ba.initial_balance_date)),
            0
          )
          -
          COALESCE(
            (SELECT SUM(pct.amount)
             FROM petty_cash_transactions pct
             JOIN petty_cashes pc ON pct.petty_cash_id = pc.id
             WHERE pct.bank_account_id = ba.id
               AND pct.type = 'expense'
               AND pct.source_balance_effect = 'subtract'
               AND pct.status_deleted = 0
               AND pc.status_deleted = 0
               AND (ba.initial_balance_date IS NULL OR DATE(pct.transaction_date) >= ba.initial_balance_date)),
            0
          )
          +
          COALESCE(
            (SELECT SUM(pct.amount)
             FROM petty_cash_transactions pct
             JOIN petty_cashes pc ON pct.petty_cash_id = pc.id
             WHERE pct.bank_account_id = ba.id
               AND pct.type = 'expense'
               AND pct.source_balance_effect = 'add'
               AND pct.status_deleted = 0
               AND pc.status_deleted = 0
               AND (ba.initial_balance_date IS NULL OR DATE(pct.transaction_date) >= ba.initial_balance_date)),
            0
          )
          -
          COALESCE(
            (SELECT SUM(crr.refund_amount)
             FROM cashier_report_refunds crr
             JOIN cashier_daily_reports cdr ON crr.report_id = cdr.id
             WHERE crr.bank_account_id = ba.id
               AND cdr.status != 'draft'
               AND crr.refund_status = 'sudah_refund'
               AND crr.refund_amount > 0
               AND (ba.initial_balance_date IS NULL OR ${CASHIER_REFUND_DATE_SQL} >= ba.initial_balance_date)),
            0
          )
          +
          COALESCE(
            (SELECT SUM(ft.amount)
             FROM fund_transfers ft
             WHERE ft.to_bank_account_id = ba.id
               AND ft.status_deleted = 0
               AND (ba.initial_balance_date IS NULL OR DATE(ft.transfer_date) >= ba.initial_balance_date)),
            0
          )
          -
          COALESCE(
            (SELECT SUM(ft.amount)
             FROM fund_transfers ft
             WHERE ft.from_bank_account_id = ba.id
               AND ft.status_deleted = 0
               AND (ba.initial_balance_date IS NULL OR DATE(ft.transfer_date) >= ba.initial_balance_date)),
            0
          )
          +
          COALESCE(
            (SELECT SUM(pct.amount)
             FROM petty_cash_transactions pct
             JOIN petty_cashes pc ON pct.petty_cash_id = pc.id
             WHERE pc.bank_account_id = ba.id
               AND pct.type = 'topup'
               AND pct.status_deleted = 0
               AND pc.status_deleted = 0
               AND (ba.initial_balance_date IS NULL OR DATE(pct.transaction_date) >= ba.initial_balance_date)),
            0
          )
          +
          COALESCE(
            (SELECT SUM(pct.amount)
             FROM petty_cash_transactions pct
             JOIN petty_cashes pc ON pct.petty_cash_id = pc.id
             WHERE pct.bank_account_id = ba.id
               AND pct.type = 'topup'
               AND pct.source_balance_effect = 'add'
               AND (pc.bank_account_id IS NULL OR pc.bank_account_id != ba.id)
               AND pct.status_deleted = 0
               AND pc.status_deleted = 0
               AND (ba.initial_balance_date IS NULL OR DATE(pct.transaction_date) >= ba.initial_balance_date)),
            0
          )
          -
          COALESCE(
            (SELECT SUM(pct.amount)
             FROM petty_cash_transactions pct
             JOIN petty_cashes pc ON pct.petty_cash_id = pc.id
             WHERE pct.bank_account_id = ba.id
               AND pct.type = 'topup'
               AND pct.source_balance_effect = 'subtract'
               AND pct.status_deleted = 0
               AND pc.status_deleted = 0
               AND (ba.initial_balance_date IS NULL OR DATE(pct.transaction_date) >= ba.initial_balance_date)),
            0
          )
        )
    END AS DECIMAL(15, 2)
  ) AS balance
`;

const ACCESSIBLE_ACCOUNT_CLAUSE = (alias = 'ba') =>
  `(${alias}.branch_id = ? OR EXISTS (SELECT 1 FROM bank_account_branches bab WHERE bab.bank_account_id = ${alias}.id AND bab.branch_id = ?))`;

class BankAccount {
  static async _attachSharedBranches(rows) {
    if (!Array.isArray(rows) || rows.length === 0) return [];
    const ids = rows.map((r) => Number(r.id)).filter((id) => Number.isFinite(id) && id > 0);
    if (ids.length === 0) return rows;

    const placeholders = ids.map(() => '?').join(',');
    const branchRows = await query(
      `SELECT bab.bank_account_id, b.id as branch_id, b.name as branch_name, b.code as branch_code, b.group_name
       FROM bank_account_branches bab
       JOIN branches b ON bab.branch_id = b.id
       WHERE bab.bank_account_id IN (${placeholders})
       ORDER BY b.name ASC`,
      ids
    );

    const byAccount = new Map();
    for (const row of branchRows) {
      const accId = Number(row.bank_account_id);
      if (!byAccount.has(accId)) byAccount.set(accId, []);
      byAccount.get(accId).push({
        id: Number(row.branch_id),
        name: row.branch_name,
        code: row.branch_code || null,
        group_name: row.group_name || null
      });
    }

    return rows.map((row) => {
      const accId = Number(row.id);
      const mapped = byAccount.get(accId) || [];
      const fallbackHome = row.branch_id
        ? [{ id: Number(row.branch_id), name: row.branch_name || '', code: row.branch_code || null, group_name: row.branch_group_name || null }]
        : [];
      const sharedBranches = mapped.length > 0 ? mapped : fallbackHome;
      const sharedIds = sharedBranches.map((b) => b.id);

      return {
        ...row,
        linked_petty_cash_lock_bank: Boolean(row.linked_petty_cash_id && row.linked_petty_cash_lock_bank),
        initial_balance: Number(row.initial_balance || 0),
        balance: Number(row.balance || 0),
        shared_branch_ids: sharedIds,
        shared_branches: sharedBranches,
        is_shared: sharedIds.length > 1
      };
    });
  }

  static async _syncSharedBranches(accountId, homeBranchId, type, sharedBranchIds) {
    const cleanIds = Array.from(
      new Set(
        [homeBranchId, ...(Array.isArray(sharedBranchIds) ? sharedBranchIds : [])]
          .map((id) => parseInt(id, 10))
          .filter((id) => Number.isFinite(id) && id > 0)
      )
    );

    if (cleanIds.length === 0) return;

    await query(`DELETE FROM bank_account_branches WHERE bank_account_id = ?`, [accountId]);
    for (const bId of cleanIds) {
      await query(
        `INSERT IGNORE INTO bank_account_branches (bank_account_id, branch_id) VALUES (?, ?)`,
        [accountId, bId]
      );
    }
  }

  static async findAll(branchId, type = null, { includeInactive = false } = {}) {
    await ensureInitialBalanceColumns();
    await ensurePettyCashLockColumn();

    let sql = `
      SELECT 
        ba.id,
        ba.name,
        ba.account_number,
        ba.branch_id,
        b.name as branch_name,
        b.code as branch_code,
        b.group_name as branch_group_name,
        ba.type,
        COALESCE(ba.account_category, 'real') AS account_category,
        CAST(COALESCE(ba.initial_balance, 0) AS DECIMAL(15, 2)) AS initial_balance,
        DATE_FORMAT(ba.initial_balance_date, '%Y-%m-%d') AS initial_balance_date,
        ba.initial_balance_note,
        ba.is_active,
        ba.created_at,
        ba.updated_at,
        (SELECT pc.id FROM petty_cashes pc WHERE pc.bank_account_id = ba.id AND pc.status_deleted = 0 LIMIT 1) AS linked_petty_cash_id,
        (SELECT pc.name FROM petty_cashes pc WHERE pc.bank_account_id = ba.id AND pc.status_deleted = 0 LIMIT 1) AS linked_petty_cash_name,
        COALESCE((SELECT pc.lock_bank_account FROM petty_cashes pc WHERE pc.bank_account_id = ba.id AND pc.status_deleted = 0 LIMIT 1), 0) AS linked_petty_cash_lock_bank,
        ${BALANCE_SQL}
      FROM bank_accounts ba
      LEFT JOIN branches b ON ba.branch_id = b.id
      WHERE ${ACCESSIBLE_ACCOUNT_CLAUSE('ba')}
        AND COALESCE(ba.status_deleted, 0) = 0
        ${includeInactive ? '' : 'AND ba.is_active = 1'}
    `;
    const params = [branchId, branchId];

    if (type) {
      if (type === 'operational') {
        sql += " AND (ba.type = 'operational' OR ba.type = 'both')";
      } else if (type === 'income') {
        sql += " AND (ba.type = 'income' OR ba.type = 'both')";
      } else {
        sql += ' AND ba.type = ?';
        params.push(type);
      }
    }

    sql += ' ORDER BY ba.name ASC';
    const rows = await query(sql, params);
    return await this._attachSharedBranches(rows);
  }

  static async findByGroup(branchIds = [], type = null, { includeInactive = false } = {}) {
    await ensureInitialBalanceColumns();
    await ensurePettyCashLockColumn();

    const validIds = Array.from(
      new Set((Array.isArray(branchIds) ? branchIds : []).map((id) => parseInt(id, 10)).filter((id) => Number.isFinite(id) && id > 0))
    );
    if (validIds.length === 0) return [];

    const placeholders = validIds.map(() => '?').join(',');
    let sql = `
      SELECT 
        ba.id,
        ba.name,
        ba.account_number,
        ba.branch_id,
        b.name as branch_name,
        b.code as branch_code,
        b.group_name as branch_group_name,
        ba.type,
        COALESCE(ba.account_category, 'real') AS account_category,
        CAST(COALESCE(ba.initial_balance, 0) AS DECIMAL(15, 2)) AS initial_balance,
        DATE_FORMAT(ba.initial_balance_date, '%Y-%m-%d') AS initial_balance_date,
        ba.initial_balance_note,
        ba.is_active,
        ba.created_at,
        ba.updated_at,
        (SELECT pc.id FROM petty_cashes pc WHERE pc.bank_account_id = ba.id AND pc.status_deleted = 0 LIMIT 1) AS linked_petty_cash_id,
        (SELECT pc.name FROM petty_cashes pc WHERE pc.bank_account_id = ba.id AND pc.status_deleted = 0 LIMIT 1) AS linked_petty_cash_name,
        COALESCE((SELECT pc.lock_bank_account FROM petty_cashes pc WHERE pc.bank_account_id = ba.id AND pc.status_deleted = 0 LIMIT 1), 0) AS linked_petty_cash_lock_bank,
        ${BALANCE_SQL}
      FROM bank_accounts ba
      LEFT JOIN branches b ON ba.branch_id = b.id
      WHERE COALESCE(ba.status_deleted, 0) = 0
        ${includeInactive ? '' : 'AND ba.is_active = 1'}
        AND (
          ba.branch_id IN (${placeholders})
          OR EXISTS (
            SELECT 1 FROM bank_account_branches bab
            WHERE bab.bank_account_id = ba.id AND bab.branch_id IN (${placeholders})
          )
        )
    `;
    const params = [...validIds, ...validIds];

    if (type) {
      if (type === 'operational') {
        sql += " AND (ba.type = 'operational' OR ba.type = 'both')";
      } else if (type === 'income') {
        sql += " AND (ba.type = 'income' OR ba.type = 'both')";
      } else {
        sql += ' AND ba.type = ?';
        params.push(type);
      }
    }

    sql += ' ORDER BY ba.name ASC, ba.id ASC';
    const rows = await query(sql, params);
    return await this._attachSharedBranches(rows);
  }

  static async findById(id) {
    await ensureInitialBalanceColumns();
    await ensurePettyCashLockColumn();

    const results = await query(
      `SELECT 
        ba.id,
        ba.name,
        ba.account_number,
        ba.branch_id,
        b.name as branch_name,
        b.code as branch_code,
        b.group_name as branch_group_name,
        ba.type,
        COALESCE(ba.account_category, 'real') AS account_category,
        CAST(COALESCE(ba.initial_balance, 0) AS DECIMAL(15, 2)) AS initial_balance,
        DATE_FORMAT(ba.initial_balance_date, '%Y-%m-%d') AS initial_balance_date,
        ba.initial_balance_note,
        ba.is_active,
        ba.created_at,
        ba.updated_at,
        (SELECT pc.id FROM petty_cashes pc WHERE pc.bank_account_id = ba.id AND pc.status_deleted = 0 LIMIT 1) AS linked_petty_cash_id,
        (SELECT pc.name FROM petty_cashes pc WHERE pc.bank_account_id = ba.id AND pc.status_deleted = 0 LIMIT 1) AS linked_petty_cash_name,
        COALESCE((SELECT pc.lock_bank_account FROM petty_cashes pc WHERE pc.bank_account_id = ba.id AND pc.status_deleted = 0 LIMIT 1), 0) AS linked_petty_cash_lock_bank,
        ${BALANCE_SQL}
      FROM bank_accounts ba
      LEFT JOIN branches b ON ba.branch_id = b.id
      WHERE ba.id = ? AND COALESCE(ba.status_deleted, 0) = 0`,
      [id]
    );
    if (!results[0]) return null;
    const enriched = await this._attachSharedBranches(results);
    return enriched[0] || null;
  }

  static async create({
    name,
    accountNumber = null,
    branchId,
    type = 'savings',
    accountCategory = 'real',
    initialBalance = 0,
    initialBalanceDate = null,
    initialBalanceNote = null,
    sharedBranchIds = null
  }) {
    await ensureInitialBalanceColumns();

    const validTypes = ['savings', 'operational', 'income', 'both'];
    const selectedType = validTypes.includes(type) ? type : 'savings';
    const validCategories = ['real', 'penampung'];
    const selectedCategory = validCategories.includes(accountCategory) ? accountCategory : 'real';
    const isSavings = selectedType === 'savings';

    const parsedInitialBalance = isSavings ? 0 : (Number.isFinite(Number(initialBalance)) ? Number(initialBalance) : 0);
    const parsedInitialDate = isSavings ? null : normalizeDateOnly(initialBalanceDate);
    const parsedInitialNote = isSavings
      ? null
      : (initialBalanceNote && String(initialBalanceNote).trim() ? String(initialBalanceNote).trim() : null);

    const result = await query(
      `INSERT INTO bank_accounts (name, account_number, branch_id, type, account_category, initial_balance, initial_balance_date, initial_balance_note)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      [name, accountNumber, branchId, selectedType, selectedCategory, parsedInitialBalance, parsedInitialDate, parsedInitialNote]
    );
    await this._syncSharedBranches(result.insertId, branchId, selectedType, sharedBranchIds);
    return await this.findById(result.insertId);
  }

  static async update(
    id,
    { name, accountNumber, type, accountCategory, initialBalance, initialBalanceDate, initialBalanceNote, linkedPettyCashId, linkedPettyCashLockBank, sharedBranchIds, isActive }
  ) {
    await ensureInitialBalanceColumns();
    await ensurePettyCashLockColumn();

    const existing = await this.findById(id);
    if (!existing) return null;

    const validTypes = ['savings', 'operational', 'income', 'both'];
    const validCategories = ['real', 'penampung'];
    const effectiveType = type !== undefined && validTypes.includes(type) ? type : existing.type;
    const isSavings = effectiveType === 'savings';

    const updates = [];
    const params = [];

    if (name !== undefined) {
      updates.push('name = ?');
      params.push(name);
    }

    if (accountNumber !== undefined) {
      updates.push('account_number = ?');
      params.push(accountNumber);
    }

    if (type !== undefined && validTypes.includes(type)) {
      updates.push('type = ?');
      params.push(type);
    }

    if (accountCategory !== undefined && validCategories.includes(accountCategory)) {
      updates.push('account_category = ?');
      params.push(accountCategory);
    }

    if (isActive !== undefined) {
      const activeFlag = isActive === true || isActive === 1 || isActive === '1' || isActive === 'true' ? 1 : 0;
      updates.push('is_active = ?');
      params.push(activeFlag);
    }

    if (isSavings) {
      if (
        type === 'savings' ||
        initialBalance !== undefined ||
        initialBalanceDate !== undefined ||
        initialBalanceNote !== undefined
      ) {
        updates.push('initial_balance = ?', 'initial_balance_date = ?', 'initial_balance_note = ?');
        params.push(0, null, null);
      }
      // Savings account cannot remain linked to Kas Kecil
      await query(
        `UPDATE petty_cashes SET bank_account_id = NULL, lock_bank_account = 0 WHERE bank_account_id = ? AND status_deleted = 0`,
        [id]
      );
    } else {
      if (initialBalance !== undefined) {
        const num = Number(initialBalance);
        updates.push('initial_balance = ?');
        params.push(Number.isFinite(num) ? num : 0);
      }

      if (initialBalanceDate !== undefined) {
        updates.push('initial_balance_date = ?');
        params.push(normalizeDateOnly(initialBalanceDate));
      }

      if (initialBalanceNote !== undefined) {
        const cleanNote =
          initialBalanceNote && String(initialBalanceNote).trim()
            ? String(initialBalanceNote).trim()
            : null;
        updates.push('initial_balance_note = ?');
        params.push(cleanNote);
      }
    }

    if (updates.length > 0) {
      params.push(id);
      await query(
        `UPDATE bank_accounts SET ${updates.join(', ')} WHERE id = ?`,
        params
      );
    }

    // Handle linked Kas Kecil association & initial balance sync
    if (!isSavings && linkedPettyCashId !== undefined) {
      if (linkedPettyCashId === null || linkedPettyCashId === '') {
        await query(
          `UPDATE petty_cashes SET bank_account_id = NULL, lock_bank_account = 0 WHERE bank_account_id = ? AND status_deleted = 0`,
          [id]
        );
      } else {
        const targetPcId = parseInt(linkedPettyCashId, 10);
        const pcRows = await query(
          `SELECT id, initial_balance FROM petty_cashes WHERE id = ? AND branch_id = ? AND status_deleted = 0`,
          [targetPcId, existing.branch_id]
        );
        if (!pcRows || pcRows.length === 0) {
          throw new Error('Kantong Kas Penampung tidak ditemukan di buku kas ini');
        }
        // Clear any prior pocket linked to this bank account
        await query(
          `UPDATE petty_cashes SET bank_account_id = NULL, lock_bank_account = 0 WHERE bank_account_id = ? AND id != ? AND status_deleted = 0`,
          [id, targetPcId]
        );
        if (linkedPettyCashLockBank !== undefined) {
          const nextLock = normalizeLockBankFlag(linkedPettyCashLockBank, id);
          await query(
            `UPDATE petty_cashes SET bank_account_id = ?, lock_bank_account = ? WHERE id = ? AND branch_id = ?`,
            [id, nextLock, targetPcId, existing.branch_id]
          );
        } else {
          await query(
            `UPDATE petty_cashes SET bank_account_id = ? WHERE id = ? AND branch_id = ?`,
            [id, targetPcId, existing.branch_id]
          );
        }

        const [refreshedBa] = await query(`SELECT initial_balance FROM bank_accounts WHERE id = ?`, [id]);
        const currentBaInitial = Number(refreshedBa?.initial_balance || 0);
        const currentPcInitial = Number(pcRows[0].initial_balance || 0);
        if (initialBalance !== undefined && Number(initialBalance) > 0) {
          await query(`UPDATE petty_cashes SET initial_balance = ? WHERE id = ?`, [Number(initialBalance), targetPcId]);
        } else if (currentBaInitial === 0 && currentPcInitial > 0) {
          await query(`UPDATE bank_accounts SET initial_balance = ? WHERE id = ?`, [currentPcInitial, id]);
        } else if (currentBaInitial > 0 && currentPcInitial === 0) {
          await query(`UPDATE petty_cashes SET initial_balance = ? WHERE id = ?`, [currentBaInitial, targetPcId]);
        }
      }
    } else if (!isSavings) {
      if (linkedPettyCashLockBank !== undefined) {
        const nextLock = normalizeLockBankFlag(linkedPettyCashLockBank, id);
        await query(
          `UPDATE petty_cashes SET lock_bank_account = ? WHERE bank_account_id = ? AND status_deleted = 0`,
          [nextLock, id]
        );
      }
      if (initialBalance !== undefined) {
        // Keep already linked pocket's initial_balance in sync when user edits Rekening initial balance
        const num = Number(initialBalance);
        await query(
          `UPDATE petty_cashes SET initial_balance = ? WHERE bank_account_id = ? AND status_deleted = 0`,
          [Number.isFinite(num) ? num : 0, id]
        );
      }
    }

    if (sharedBranchIds !== undefined) {
      await this._syncSharedBranches(id, existing.branch_id, effectiveType, sharedBranchIds);
    }

    return await this.findById(id);
  }

  static async setActiveStatus(id, isActive) {
    const existing = await this.findById(id);
    if (!existing) return null;
    const activeFlag = isActive === true || isActive === 1 || isActive === '1' || isActive === 'true' ? 1 : 0;
    await query(
      'UPDATE bank_accounts SET is_active = ? WHERE id = ? AND COALESCE(status_deleted, 0) = 0',
      [activeFlag, id]
    );
    return await this.findById(id);
  }

  static async delete(id) {
    // Soft delete terpisah dari status non-aktif (is_active = 0) agar integritas histori transaksi tetap terjaga
    return await query(
      'UPDATE bank_accounts SET status_deleted = 1, is_active = 0, deleted_at = NOW() WHERE id = ?',
      [id]
    );
  }

  static async _getFlowTotals(id, { minDate = null, maxDate = null, maxDateExclusive = null, validFilterBranchId = null } = {}) {
    const buildDateFilter = (dateExpr) => {
      const clauses = [];
      const params = [];
      if (minDate) {
        clauses.push(`AND ${dateExpr} >= ?`);
        params.push(minDate);
      }
      if (maxDate) {
        clauses.push(`AND ${dateExpr} <= ?`);
        params.push(maxDate);
      }
      if (maxDateExclusive) {
        clauses.push(`AND ${dateExpr} < ?`);
        params.push(maxDateExclusive);
      }
      return { sql: clauses.join(' '), params };
    };

    const txDateFilter = buildDateFilter('DATE(t.transaction_date)');
    const txRefundDateFilter = buildDateFilter('DATE(tr.refund_date)');
    const dpDateFilter = buildDateFilter(DP_DEPOSIT_DP_DATE_SQL);
    const dpSettlementDateFilter = buildDateFilter(DP_DEPOSIT_SETTLEMENT_DATE_SQL);
    const refundDateFilter = buildDateFilter(CASHIER_REFUND_DATE_SQL);
    const cdrDateFilter = buildDateFilter('cdr.report_date');
    const pctDateFilter = buildDateFilter('DATE(pct.transaction_date)');
    const ftDateFilter = buildDateFilter('DATE(ft.transfer_date)');

    // 1. Direct Income Summary (original gross amount before refunds; refunds appear on refund_date)
    const directIncomeSql = `
      SELECT 
        COALESCE(SUM(
          CASE 
            WHEN (t.is_debt_payment = 1 OR t.is_debt_payment = true) THEN COALESCE(t.paid_amount, 0)
            ELSE t.amount + COALESCE((SELECT SUM(tr_s.amount) FROM transaction_refunds tr_s WHERE tr_s.transaction_id = t.id), 0)
          END
        ), 0) as total,
        COUNT(t.id) as count
      FROM transactions t
      WHERE t.bank_account_id = ?
        AND t.type = 'income'
        AND t.status_deleted = false
        AND (t.is_draft = false OR t.is_draft IS NULL)
        ${txDateFilter.sql}
        ${validFilterBranchId ? 'AND t.branch_id = ?' : ''}
    `;
    const directIncomeParams = [id, ...txDateFilter.params, ...(validFilterBranchId ? [validFilterBranchId] : [])];

    // 1b. Transaction Refunds (expense refund -> inflow on refund_date; income refund -> outflow on refund_date)
    const txRefundsInSql = `
      SELECT
        COALESCE(SUM(tr.amount), 0) as total,
        COUNT(tr.id) as count
      FROM transaction_refunds tr
      JOIN transactions t ON tr.transaction_id = t.id
      WHERE t.bank_account_id = ?
        AND t.type = 'expense'
        AND t.status_deleted = false
        AND (t.is_draft = false OR t.is_draft IS NULL)
        ${txRefundDateFilter.sql}
        ${validFilterBranchId ? 'AND t.branch_id = ?' : ''}
    `;
    const txRefundsInParams = [id, ...txRefundDateFilter.params, ...(validFilterBranchId ? [validFilterBranchId] : [])];

    const txRefundsOutSql = `
      SELECT
        COALESCE(SUM(tr.amount), 0) as total,
        COUNT(tr.id) as count
      FROM transaction_refunds tr
      JOIN transactions t ON tr.transaction_id = t.id
      WHERE t.bank_account_id = ?
        AND t.type = 'income'
        AND COALESCE(t.is_debt_payment, 0) = 0
        AND t.status_deleted = false
        AND (t.is_draft = false OR t.is_draft IS NULL)
        ${txRefundDateFilter.sql}
        ${validFilterBranchId ? 'AND t.branch_id = ?' : ''}
    `;
    const txRefundsOutParams = [id, ...txRefundDateFilter.params, ...(validFilterBranchId ? [validFilterBranchId] : [])];

    // 2. Income Details Summary (Omzet kasir / apps — excludes DP channels)
    const incomeDetailsSql = `
      SELECT 
        COALESCE(SUM(COALESCE(tid.amount_cashier, 0)), 0) as total,
        COUNT(tid.id) as count
      FROM transaction_income_details tid
      JOIN transactions t ON tid.transaction_id = t.id
      LEFT JOIN payment_methods pm_tid ON tid.payment_method_id = pm_tid.id
      WHERE tid.bank_account_id = ?
        AND t.status_deleted = false
        AND (t.is_draft = false OR t.is_draft IS NULL)
        AND COALESCE(tid.amount_cashier, 0) > 0
        AND ${DP_METHOD_EXCLUDE_SQL}
        ${txDateFilter.sql}
        ${validFilterBranchId ? 'AND t.branch_id = ?' : ''}
    `;
    const incomeDetailsParams = [id, ...txDateFilter.params, ...(validFilterBranchId ? [validFilterBranchId] : [])];

    // 2b. DP / Deposit Outlet Receipts Summary (Event 1: DP / Deposit transfer)
    const dpDepositSummarySql = `
      SELECT
        COALESCE(SUM(${DP_DEPOSIT_DP_AMOUNT_SQL}), 0) as total,
        COUNT(cro.id) as count
      FROM cashier_report_orders cro
      JOIN cashier_daily_reports cdr ON cro.report_id = cdr.id
      WHERE ${DP_DEPOSIT_DP_BANK_SQL} = ?
        AND cro.order_section = 'dp_deposit'
        AND cdr.status != 'draft'
        AND ${DP_DEPOSIT_DEDUP_SQL}
        AND (${DP_DEPOSIT_DP_AMOUNT_SQL}) > 0
        ${dpDateFilter.sql}
        ${validFilterBranchId ? 'AND cdr.branch_id = ?' : ''}
    `;
    const dpDepositParams = [id, ...dpDateFilter.params, ...(validFilterBranchId ? [validFilterBranchId] : [])];

    // 2b-ii. DP / Deposit Outlet Settlement Summary (Event 2: Pelunasan transfer)
    const dpDepositSettlementSummarySql = `
      SELECT
        COALESCE(SUM(${DP_DEPOSIT_SETTLEMENT_AMOUNT_SQL}), 0) as total,
        COUNT(cro.id) as count
      FROM cashier_report_orders cro
      JOIN cashier_daily_reports cdr ON cro.report_id = cdr.id
      WHERE ${DP_DEPOSIT_SETTLEMENT_BANK_SQL} = ?
        AND cro.order_section = 'dp_deposit'
        AND cdr.status != 'draft'
        AND cro.dp_amount > 0
        AND cro.settlement_transfer_date IS NOT NULL
        AND ${DP_DEPOSIT_DEDUP_SQL}
        AND (${DP_DEPOSIT_SETTLEMENT_AMOUNT_SQL}) > 0
        ${dpSettlementDateFilter.sql}
        ${validFilterBranchId ? 'AND cdr.branch_id = ?' : ''}
    `;
    const dpDepositSettlementParams = [id, ...dpSettlementDateFilter.params, ...(validFilterBranchId ? [validFilterBranchId] : [])];

    // 2c. Admin Pesanan Ongkir Bank Credits (hanya order tanpa pasangan DP deposit)
    const adminOngkirSummarySql = `
      SELECT
        COALESCE(SUM(CASE WHEN ${ADMIN_ONGKIR_BCA_BANK_SQL} = ? AND cro.ongkir_bca_amount > 0
          THEN cro.ongkir_bca_amount ELSE 0 END), 0) as bca_total,
        COALESCE(SUM(CASE WHEN ${ADMIN_ONGKIR_MANDIRI_BANK_SQL} = ? AND cro.ongkir_mandiri_amount > 0
          THEN cro.ongkir_mandiri_amount ELSE 0 END), 0) as mandiri_total,
        COUNT(DISTINCT CASE WHEN ${ADMIN_ONGKIR_BCA_BANK_SQL} = ? AND cro.ongkir_bca_amount > 0
          THEN cdr.id END) as bca_count,
        COUNT(DISTINCT CASE WHEN ${ADMIN_ONGKIR_MANDIRI_BANK_SQL} = ? AND cro.ongkir_mandiri_amount > 0
          THEN cdr.id END) as mandiri_count,
        COALESCE(SUM(CASE WHEN ${ADMIN_ONGKIR_BCA_C1_BANK_SQL} = ? AND ${ADMIN_ONGKIR_BCA_C1_AMOUNT_SQL} > 0
          THEN ${ADMIN_ONGKIR_BCA_C1_AMOUNT_SQL} ELSE 0 END), 0) as bca_c1_total,
        COUNT(DISTINCT CASE WHEN ${ADMIN_ONGKIR_BCA_C1_BANK_SQL} = ? AND ${ADMIN_ONGKIR_BCA_C1_AMOUNT_SQL} > 0
          THEN cdr.id END) as bca_c1_count
      FROM cashier_report_orders cro
      JOIN cashier_daily_reports cdr ON cro.report_id = cdr.id
      LEFT JOIN branches br_ongkir ON br_ongkir.id = cdr.branch_id
      ${ADMIN_ONGKIR_ROW_BANK_JOINS_SQL}
      WHERE cro.order_section = 'admin_pesanan'
        AND cdr.status <> 'draft'
        AND (cro.ongkir_bca_amount > 0 OR cro.ongkir_mandiri_amount > 0 OR ${ADMIN_ONGKIR_BCA_C1_AMOUNT_SQL} > 0)
        AND ${ADMIN_ONGKIR_NO_LINKED_DP_SQL}
        ${cdrDateFilter.sql}
        ${validFilterBranchId ? 'AND cdr.branch_id = ?' : ''}
    `;
    const adminOngkirParams = [id, id, id, id, id, id, ...cdrDateFilter.params, ...(validFilterBranchId ? [validFilterBranchId] : [])];

    // 3. Operational & Petty Cash Expenses Summary (original amount before refunds; refunds appear on refund_date)
    const expensesSql = `
      SELECT 
        COALESCE(SUM(
          t.amount + COALESCE((SELECT SUM(tr_s.amount) FROM transaction_refunds tr_s WHERE tr_s.transaction_id = t.id), 0)
        ), 0) as total,
        COUNT(t.id) as count
      FROM transactions t
      WHERE t.bank_account_id = ?
        AND t.type = 'expense'
        AND t.status_deleted = false
        AND (t.is_draft = false OR t.is_draft IS NULL)
        ${txDateFilter.sql}
        ${validFilterBranchId ? 'AND t.branch_id = ?' : ''}
    `;
    const expensesParams = [id, ...txDateFilter.params, ...(validFilterBranchId ? [validFilterBranchId] : [])];

    const pettyCashExpensesSql = `
      SELECT
        COALESCE(SUM(pct.amount), 0) as total,
        COUNT(pct.id) as count
      FROM petty_cash_transactions pct
      JOIN petty_cashes pc ON pct.petty_cash_id = pc.id
      WHERE pct.bank_account_id = ?
        AND pct.type = 'expense'
        AND pct.source_balance_effect = 'subtract'
        AND pct.status_deleted = 0
        AND pc.status_deleted = 0
        ${pctDateFilter.sql}
        ${validFilterBranchId ? 'AND pct.branch_id = ?' : ''}
    `;
    const pettyCashExpParams = [id, ...pctDateFilter.params, ...(validFilterBranchId ? [validFilterBranchId] : [])];

    const cashierRefundsSql = `
      SELECT
        COALESCE(SUM(crr.refund_amount), 0) as total,
        COUNT(crr.id) as count
      FROM cashier_report_refunds crr
      JOIN cashier_daily_reports cdr ON crr.report_id = cdr.id
      WHERE crr.bank_account_id = ?
        AND cdr.status != 'draft'
        AND crr.refund_status = 'sudah_refund'
        AND crr.refund_amount > 0
        ${refundDateFilter.sql}
        ${validFilterBranchId ? 'AND cdr.branch_id = ?' : ''}
    `;
    const cashierRefundsParams = [id, ...refundDateFilter.params, ...(validFilterBranchId ? [validFilterBranchId] : [])];

    // 4. Fund Transfers & Linked Petty Cash Top-Ups Incoming Summary
    const transfersInSql = `
      SELECT 
        COALESCE(SUM(ft.amount), 0) as total,
        COUNT(ft.id) as count
      FROM fund_transfers ft
      WHERE ft.to_bank_account_id = ?
        AND ft.status_deleted = 0
        ${ftDateFilter.sql}
        ${validFilterBranchId ? 'AND ft.branch_id = ?' : ''}
    `;
    const transfersInParams = [id, ...ftDateFilter.params, ...(validFilterBranchId ? [validFilterBranchId] : [])];

    const pettyCashTopupsInSql = `
      SELECT
        COALESCE(SUM(pct.amount), 0) as total,
        COUNT(pct.id) as count
      FROM petty_cash_transactions pct
      JOIN petty_cashes pc ON pct.petty_cash_id = pc.id
      WHERE pct.status_deleted = 0
        AND pc.status_deleted = 0
        AND (
          (pct.type = 'topup' AND pc.bank_account_id = ?)
          OR (
            pct.type = 'topup'
            AND pct.bank_account_id = ?
            AND pct.source_balance_effect = 'add'
            AND (pc.bank_account_id IS NULL OR pc.bank_account_id != ?)
          )
          OR (
            pct.type = 'expense'
            AND pct.bank_account_id = ?
            AND pct.source_balance_effect = 'add'
          )
        )
        ${pctDateFilter.sql}
        ${validFilterBranchId ? 'AND pct.branch_id = ?' : ''}
    `;
    const pettyCashTopupParams = [id, id, id, id, ...pctDateFilter.params, ...(validFilterBranchId ? [validFilterBranchId] : [])];

    // 5. Fund Transfers & Petty Cash Top-Ups Outgoing Summary
    const transfersOutSql = `
      SELECT 
        COALESCE(SUM(ft.amount), 0) as total,
        COUNT(ft.id) as count
      FROM fund_transfers ft
      WHERE ft.from_bank_account_id = ?
        AND ft.status_deleted = 0
        ${ftDateFilter.sql}
        ${validFilterBranchId ? 'AND ft.branch_id = ?' : ''}
    `;
    const transfersOutParams = [id, ...ftDateFilter.params, ...(validFilterBranchId ? [validFilterBranchId] : [])];

    const pettyCashTopupsOutSql = `
      SELECT
        COALESCE(SUM(pct.amount), 0) as total,
        COUNT(pct.id) as count
      FROM petty_cash_transactions pct
      JOIN petty_cashes pc ON pct.petty_cash_id = pc.id
      WHERE pct.bank_account_id = ?
        AND pct.type = 'topup'
        AND pct.source_balance_effect = 'subtract'
        AND pct.status_deleted = 0
        AND pc.status_deleted = 0
        ${pctDateFilter.sql}
        ${validFilterBranchId ? 'AND pct.branch_id = ?' : ''}
    `;
    const pettyCashTopupOutParams = [id, ...pctDateFilter.params, ...(validFilterBranchId ? [validFilterBranchId] : [])];

    const [
      [directIncome],
      [txRefundsIn],
      [txRefundsOut],
      [incomeDetails],
      [dpDeposits],
      [dpDepositSettlements],
      [adminOngkirSummary],
      [expenses],
      [pettyCashExpenses],
      [cashierRefunds],
      [transfersIn],
      [pettyCashTopupsIn],
      [transfersOut],
      [pettyCashTopupsOut]
    ] = await Promise.all([
      query(directIncomeSql, directIncomeParams),
      query(txRefundsInSql, txRefundsInParams),
      query(txRefundsOutSql, txRefundsOutParams),
      query(incomeDetailsSql, incomeDetailsParams),
      query(dpDepositSummarySql, dpDepositParams),
      query(dpDepositSettlementSummarySql, dpDepositSettlementParams),
      query(adminOngkirSummarySql, adminOngkirParams),
      query(expensesSql, expensesParams),
      query(pettyCashExpensesSql, pettyCashExpParams),
      query(cashierRefundsSql, cashierRefundsParams),
      query(transfersInSql, transfersInParams),
      query(pettyCashTopupsInSql, pettyCashTopupParams),
      query(transfersOutSql, transfersOutParams),
      query(pettyCashTopupsOutSql, pettyCashTopupOutParams)
    ]);

    const dpDepositsCombinedTotal =
      Number(dpDeposits?.total || 0) + Number(dpDepositSettlements?.total || 0);
    const dpDepositsCombinedCount =
      Number(dpDeposits?.count || 0) + Number(dpDepositSettlements?.count || 0);

    const adminOngkirTotal =
      Number(adminOngkirSummary?.bca_total || 0) +
      Number(adminOngkirSummary?.mandiri_total || 0) +
      Number(adminOngkirSummary?.bca_c1_total || 0);
    const adminOngkirCount =
      Number(adminOngkirSummary?.bca_count || 0) +
      Number(adminOngkirSummary?.mandiri_count || 0) +
      Number(adminOngkirSummary?.bca_c1_count || 0);

    const totalIncome =
      Number(directIncome?.total || 0) +
      Number(txRefundsIn?.total || 0) +
      Number(incomeDetails?.total || 0) +
      dpDepositsCombinedTotal +
      adminOngkirTotal;
    const totalExpense =
      Number(expenses?.total || 0) +
      Number(txRefundsOut?.total || 0) +
      Number(pettyCashExpenses?.total || 0) +
      Number(cashierRefunds?.total || 0);
    const totalExpenseCount =
      Number(expenses?.count || 0) +
      Number(txRefundsOut?.count || 0) +
      Number(pettyCashExpenses?.count || 0) +
      Number(cashierRefunds?.count || 0);
    const totalTransferIn = Number(transfersIn?.total || 0) + Number(pettyCashTopupsIn?.total || 0);
    const totalTransferInCount = Number(transfersIn?.count || 0) + Number(pettyCashTopupsIn?.count || 0);
    const totalTransferOut = Number(transfersOut?.total || 0) + Number(pettyCashTopupsOut?.total || 0);
    const totalTransferOutCount = Number(transfersOut?.count || 0) + Number(pettyCashTopupsOut?.count || 0);

    return {
      directIncome: { total: Number(directIncome?.total || 0), count: Number(directIncome?.count || 0) },
      incomeDetails: { total: Number(incomeDetails?.total || 0), count: Number(incomeDetails?.count || 0) },
      dpDeposits: { total: dpDepositsCombinedTotal, count: dpDepositsCombinedCount },
      adminOngkirTotal,
      adminOngkirCount,
      totalIncome,
      totalExpense,
      totalExpenseCount,
      totalTransferIn,
      totalTransferInCount,
      totalTransferOut,
      totalTransferOutCount,
      totalInflow: totalIncome + totalTransferIn,
      totalOutflow: totalExpense + totalTransferOut
    };
  }

  static async getStatement(id, { startDate = null, endDate = null, type = 'all', search = '', branchId = null, page = 1, limit = 50 } = {}) {
    const account = await this.findById(id);
    if (!account) return null;

    const normalizedStartDate = normalizeDateOnly(startDate);
    const normalizedEndDate = normalizeDateOnly(endDate);
    const filterBranchId = branchId ? parseInt(branchId, 10) : null;
    const validFilterBranchId = Number.isFinite(filterBranchId) && filterBranchId > 0 ? filterBranchId : null;

    const isSavings = account.type === 'savings';
    const initialBalance = isSavings ? 0 : Number(account.initial_balance || 0);
    const cutoffDate = !isSavings && account.initial_balance_date ? normalizeDateOnly(account.initial_balance_date) : null;
    const initialBalanceNote = !isSavings ? (account.initial_balance_note || null) : null;

    const hasDateFilter = Boolean(normalizedStartDate || normalizedEndDate);
    const trimmedSearch = (search || '').trim().toLowerCase();
    const hasSearchFilter = trimmedSearch !== '';
    const hasFlowFilter = hasDateFilter || hasSearchFilter;
    const isPureDateRange = Boolean(!isSavings && normalizedStartDate);
    const isPreCutoffPeriod = Boolean(
      !isSavings && !normalizedStartDate && cutoffDate && normalizedEndDate && normalizedEndDate < cutoffDate
    );
    const isEndDateCutoffBalance = Boolean(
      !isSavings && !normalizedStartDate && normalizedEndDate && !isPreCutoffPeriod
    );

    // 1-5. All-time post-cutoff flow totals + optional endDate cutoff-to-endDate flow
    const [baseFlow, boundedPeriodFlow] = await Promise.all([
      this._getFlowTotals(id, { minDate: cutoffDate, validFilterBranchId }),
      isEndDateCutoffBalance
        ? this._getFlowTotals(id, { minDate: cutoffDate, maxDate: normalizedEndDate, validFilterBranchId })
        : Promise.resolve(null)
    ]);

    const {
      directIncome,
      incomeDetails,
      dpDeposits,
      adminOngkirTotal,
      adminOngkirCount,
      totalIncome,
      totalExpense,
      totalExpenseCount,
      totalTransferIn,
      totalTransferInCount,
      totalTransferOut,
      totalTransferOutCount
    } = baseFlow;

    // 6. Savings Allocations (if savings — supports shared accounts across branches in group)
    const allocationsSql = `
      SELECT 
        saa.id,
        saa.category_id,
        c.name as category_name,
        c.branch_id,
        br.name as branch_name,
        saa.allocated_amount
      FROM savings_account_allocations saa
      JOIN categories c ON saa.category_id = c.id
      LEFT JOIN branches br ON c.branch_id = br.id
      WHERE saa.bank_account_id = ?
        AND c.status_deleted = false
        AND (
          c.branch_id = ?
          OR EXISTS (
            SELECT 1 FROM bank_account_branches bab
            WHERE bab.bank_account_id = saa.bank_account_id AND bab.branch_id = c.branch_id
          )
        )
        ${validFilterBranchId ? 'AND c.branch_id = ?' : ''}
      ORDER BY br.name ASC, c.name ASC
    `;
    const allocationsParams = validFilterBranchId
      ? [id, account.branch_id, validFilterBranchId]
      : [id, account.branch_id];
    const allocations = await query(allocationsSql, allocationsParams);

    const roundMoney = (val) => Number((Number(val || 0)).toFixed(2));
    const totalAllocations = roundMoney(allocations.reduce((sum, a) => sum + Number(a.allocated_amount || 0), 0));
    const effectiveInitialBalance =
      !validFilterBranchId || validFilterBranchId === Number(account.branch_id) ? initialBalance : 0;
    const calculatedBalance = isSavings
      ? totalAllocations
      : roundMoney(effectiveInitialBalance + (totalIncome + totalTransferIn) - (totalExpense + totalTransferOut));

    // Compute running balance only when filtering by endDate alone (from cut-off s/d endDate).
    // When startDate is selected (startDate alone or startDate + endDate), compute purely from the selected date range without cut-off/opening balance.
    let periodOpeningBalance = null;
    let periodOpeningDate = null;
    let periodClosingBalance = null;
    let periodDateInflow = null;
    let periodDateOutflow = null;
    let periodNetBalance = null;

    if (isEndDateCutoffBalance && boundedPeriodFlow) {
      periodOpeningBalance = roundMoney(effectiveInitialBalance);
      periodOpeningDate = cutoffDate || null;
      periodDateInflow = roundMoney(boundedPeriodFlow.totalInflow);
      periodDateOutflow = roundMoney(boundedPeriodFlow.totalOutflow);
      periodNetBalance = roundMoney(periodDateInflow - periodDateOutflow);
      periodClosingBalance = roundMoney(periodOpeningBalance + periodNetBalance);
    }

    startDate = normalizedStartDate;
    endDate = normalizedEndDate;

    // 7. Fetch all mutation streams safely (historical records preserved, flagged if before cut-off)
    // Original transaction amount is preserved on transaction_date; refunds appear as separate rows on refund_date.
    let txQuery = `
      SELECT 
        CONCAT('tx_', t.id) as unique_id,
        t.id as reference_id,
        'transaction' as source_type,
        t.type as mutation_type,
        CASE 
          WHEN (t.is_debt_payment = 1 OR t.is_debt_payment = true) THEN COALESCE(t.paid_amount, 0)
          ELSE t.amount + COALESCE(tref_sum.total_refund, 0)
        END as amount,
        DATE_FORMAT(t.transaction_date, '%Y-%m-%d') as date,
        t.created_at,
        c.name as category_name,
        t.note as description,
        COALESCE(u.name, u.email) as user_name,
        t.lampiran,
        NULL as from_account_name,
        NULL as to_account_name,
        t.branch_id,
        br.name as branch_name
      FROM transactions t
      LEFT JOIN (
        SELECT transaction_id, SUM(amount) as total_refund
        FROM transaction_refunds
        GROUP BY transaction_id
      ) tref_sum ON t.id = tref_sum.transaction_id
      LEFT JOIN categories c ON t.category_id = c.id
      LEFT JOIN users u ON t.user_id = u.id
      LEFT JOIN branches br ON t.branch_id = br.id
      WHERE t.bank_account_id = ?
        AND t.status_deleted = false
        AND (t.is_draft = false OR t.is_draft IS NULL)
    `;
    const txParams = [id];
    if (validFilterBranchId) {
      txQuery += ' AND t.branch_id = ?';
      txParams.push(validFilterBranchId);
    }
    if (startDate) {
      txQuery += ' AND DATE(t.transaction_date) >= ?';
      txParams.push(startDate);
    }
    if (endDate) {
      txQuery += ' AND DATE(t.transaction_date) <= ?';
      txParams.push(endDate);
    }

    let txRefundQuery = `
      SELECT
        CONCAT('txref_', tr.id) as unique_id,
        t.id as reference_id,
        'transaction_refund' as source_type,
        CASE WHEN t.type = 'expense' THEN 'income' ELSE 'expense' END as mutation_type,
        tr.amount as amount,
        DATE_FORMAT(tr.refund_date, '%Y-%m-%d') as date,
        tr.created_at,
        CONCAT('Refund ', COALESCE(c.name, 'Transaksi')) as category_name,
        COALESCE(NULLIF(TRIM(tr.note), ''), t.note) as description,
        COALESCE(u.name, u.email) as user_name,
        tr.lampiran,
        NULL as from_account_name,
        NULL as to_account_name,
        t.branch_id,
        br.name as branch_name
      FROM transaction_refunds tr
      JOIN transactions t ON tr.transaction_id = t.id
      LEFT JOIN categories c ON t.category_id = c.id
      LEFT JOIN users u ON tr.user_id = u.id
      LEFT JOIN branches br ON t.branch_id = br.id
      WHERE t.bank_account_id = ?
        AND t.status_deleted = false
        AND (t.is_draft = false OR t.is_draft IS NULL)
        AND (t.type = 'expense' OR COALESCE(t.is_debt_payment, 0) = 0)
    `;
    const txRefundParams = [id];
    if (validFilterBranchId) {
      txRefundQuery += ' AND t.branch_id = ?';
      txRefundParams.push(validFilterBranchId);
    }
    if (startDate) {
      txRefundQuery += ' AND DATE(tr.refund_date) >= ?';
      txRefundParams.push(startDate);
    }
    if (endDate) {
      txRefundQuery += ' AND DATE(tr.refund_date) <= ?';
      txRefundParams.push(endDate);
    }

    let tidQuery = `
      SELECT 
        CONCAT('tid_', tid.id) as unique_id,
        t.id as reference_id,
        'income_detail' as source_type,
        'income' as mutation_type,
        COALESCE(tid.amount_cashier, 0) as amount,
        DATE_FORMAT(t.transaction_date, '%Y-%m-%d') as date,
        t.created_at,
        CONCAT(COALESCE(pm.name, 'Omzet'), ' (', COALESCE(c.name, 'Pemasukan'), ')') as category_name,
        t.note as description,
        COALESCE(u.name, u.email) as user_name,
        t.lampiran,
        NULL as from_account_name,
        NULL as to_account_name,
        t.branch_id,
        br.name as branch_name
      FROM transaction_income_details tid
      JOIN transactions t ON tid.transaction_id = t.id
      LEFT JOIN categories c ON t.category_id = c.id
      LEFT JOIN payment_methods pm ON tid.payment_method_id = pm.id
      LEFT JOIN payment_methods pm_tid ON tid.payment_method_id = pm_tid.id
      LEFT JOIN users u ON t.user_id = u.id
      LEFT JOIN branches br ON t.branch_id = br.id
      WHERE tid.bank_account_id = ?
        AND t.status_deleted = false
        AND (t.is_draft = false OR t.is_draft IS NULL)
        AND COALESCE(tid.amount_cashier, 0) > 0
        AND ${DP_METHOD_EXCLUDE_SQL}
    `;
    const tidParams = [id];
    if (validFilterBranchId) {
      tidQuery += ' AND t.branch_id = ?';
      tidParams.push(validFilterBranchId);
    }
    if (startDate) {
      tidQuery += ' AND DATE(t.transaction_date) >= ?';
      tidParams.push(startDate);
    }
    if (endDate) {
      tidQuery += ' AND DATE(t.transaction_date) <= ?';
      tidParams.push(endDate);
    }

    let dpDepositQuery = `
      SELECT
        CONCAT('dp_dep_', cro.id) as unique_id,
        cdr.id as reference_id,
        'dp_deposit' as source_type,
        'income' as mutation_type,
        ${DP_DEPOSIT_DP_AMOUNT_SQL} as amount,
        DATE_FORMAT(${DP_DEPOSIT_DP_DATE_SQL}, '%Y-%m-%d') as date,
        DATE_FORMAT(cdr.report_date, '%Y-%m-%d') as report_date,
        cdr.created_at,
        CONCAT(COALESCE(pm.name, cro.dp_channel, 'DP / Deposit'), ' (Deposit Outlet)') as category_name,
        CONCAT('DP ', COALESCE(cro.customer_name, '-'), CASE WHEN cro.planned_pickup_date IS NOT NULL THEN CONCAT(' (Ambil: ', DATE_FORMAT(cro.planned_pickup_date, '%d %b %Y'), ')') ELSE '' END) as description,
        cdr.created_by_names as user_name,
        NULL as lampiran,
        NULL as from_account_name,
        NULL as to_account_name,
        cdr.branch_id,
        br.name as branch_name
      FROM cashier_report_orders cro
      JOIN cashier_daily_reports cdr ON cro.report_id = cdr.id
      LEFT JOIN payment_methods pm ON cro.dp_payment_method_id = pm.id
      LEFT JOIN branches br ON cdr.branch_id = br.id
      WHERE ${DP_DEPOSIT_DP_BANK_SQL} = ?
        AND cro.order_section = 'dp_deposit'
        AND cdr.status != 'draft'
        AND ${DP_DEPOSIT_DEDUP_SQL}
        AND (${DP_DEPOSIT_DP_AMOUNT_SQL}) > 0
    `;
    const dpDepositMutParams = [id];
    if (validFilterBranchId) {
      dpDepositQuery += ' AND cdr.branch_id = ?';
      dpDepositMutParams.push(validFilterBranchId);
    }
    if (startDate) {
      dpDepositQuery += ` AND ${DP_DEPOSIT_DP_DATE_SQL} >= ?`;
      dpDepositMutParams.push(startDate);
    }
    if (endDate) {
      dpDepositQuery += ` AND ${DP_DEPOSIT_DP_DATE_SQL} <= ?`;
      dpDepositMutParams.push(endDate);
    }

    let dpDepositSettlementQuery = `
      SELECT
        CONCAT('dp_dep_set_', cro.id) as unique_id,
        cdr.id as reference_id,
        'dp_deposit' as source_type,
        'income' as mutation_type,
        ${DP_DEPOSIT_SETTLEMENT_AMOUNT_SQL} as amount,
        DATE_FORMAT(${DP_DEPOSIT_SETTLEMENT_DATE_SQL}, '%Y-%m-%d') as date,
        DATE_FORMAT(cdr.report_date, '%Y-%m-%d') as report_date,
        cdr.created_at,
        CONCAT(COALESCE(pm_set.name, cro.settlement_channel, pm.name, cro.dp_channel, 'Pelunasan DP'), ' (Pelunasan Deposit)') as category_name,
        CONCAT('Pelunasan DP ', COALESCE(cro.customer_name, '-'), CASE WHEN cro.planned_pickup_date IS NOT NULL THEN CONCAT(' (Ambil: ', DATE_FORMAT(cro.planned_pickup_date, '%d %b %Y'), ')') ELSE '' END) as description,
        cdr.created_by_names as user_name,
        NULL as lampiran,
        NULL as from_account_name,
        NULL as to_account_name,
        cdr.branch_id,
        br.name as branch_name
      FROM cashier_report_orders cro
      JOIN cashier_daily_reports cdr ON cro.report_id = cdr.id
      LEFT JOIN payment_methods pm ON cro.dp_payment_method_id = pm.id
      LEFT JOIN payment_methods pm_set ON cro.settlement_payment_method_id = pm_set.id
      LEFT JOIN branches br ON cdr.branch_id = br.id
      WHERE ${DP_DEPOSIT_SETTLEMENT_BANK_SQL} = ?
        AND cro.order_section = 'dp_deposit'
        AND cdr.status != 'draft'
        AND cro.dp_amount > 0
        AND cro.settlement_transfer_date IS NOT NULL
        AND ${DP_DEPOSIT_DEDUP_SQL}
        AND (${DP_DEPOSIT_SETTLEMENT_AMOUNT_SQL}) > 0
    `;
    const dpDepositSettlementMutParams = [id];
    if (validFilterBranchId) {
      dpDepositSettlementQuery += ' AND cdr.branch_id = ?';
      dpDepositSettlementMutParams.push(validFilterBranchId);
    }
    if (startDate) {
      dpDepositSettlementQuery += ` AND ${DP_DEPOSIT_SETTLEMENT_DATE_SQL} >= ?`;
      dpDepositSettlementMutParams.push(startDate);
    }
    if (endDate) {
      dpDepositSettlementQuery += ` AND ${DP_DEPOSIT_SETTLEMENT_DATE_SQL} <= ?`;
      dpDepositSettlementMutParams.push(endDate);
    }

    const adminOngkirBcaMutQuery = `
      SELECT
        CONCAT('admin_ongkir_bca_', cdr.id) as unique_id,
        cdr.id as reference_id,
        'admin_ongkir' as source_type,
        'income' as mutation_type,
        COALESCE(SUM(cro.ongkir_bca_amount), 0) as amount,
        DATE_FORMAT(cdr.report_date, '%Y-%m-%d') as date,
        DATE_FORMAT(cdr.report_date, '%Y-%m-%d') as report_date,
        cdr.created_at,
        'Ongkir Admin via BCA' as category_name,
        CAST(CONCAT('Ongkir via BCA - ', COUNT(*), ' order') AS CHAR) as description,
        cdr.created_by_names as user_name,
        NULL as lampiran,
        NULL as from_account_name,
        NULL as to_account_name,
        cdr.branch_id,
        br.name as branch_name
      FROM cashier_report_orders cro
      JOIN cashier_daily_reports cdr ON cro.report_id = cdr.id
      LEFT JOIN branches br ON br.id = cdr.branch_id
      ${ADMIN_ONGKIR_ROW_BANK_JOINS_SQL}
      WHERE ${buildAdminOngkirBcaBankSql('br')} = ?
        AND cdr.status <> 'draft'
        AND cro.order_section = 'admin_pesanan'
        AND cro.ongkir_bca_amount > 0
        AND ${ADMIN_ONGKIR_NO_LINKED_DP_SQL}
        ${validFilterBranchId ? 'AND cdr.branch_id = ?' : ''}
        ${startDate ? 'AND cdr.report_date >= ?' : ''}
        ${endDate ? 'AND cdr.report_date <= ?' : ''}
      GROUP BY cdr.id, cdr.report_date, cdr.created_at, cdr.created_by_names, cdr.branch_id, br.name
    `;
    const adminOngkirBcaMutParams = [id];
    if (validFilterBranchId) adminOngkirBcaMutParams.push(validFilterBranchId);
    if (startDate) adminOngkirBcaMutParams.push(startDate);
    if (endDate) adminOngkirBcaMutParams.push(endDate);

    const adminOngkirMandiriMutQuery = `
      SELECT
        CONCAT('admin_ongkir_mandiri_', cdr.id) as unique_id,
        cdr.id as reference_id,
        'admin_ongkir' as source_type,
        'income' as mutation_type,
        COALESCE(SUM(cro.ongkir_mandiri_amount), 0) as amount,
        DATE_FORMAT(cdr.report_date, '%Y-%m-%d') as date,
        DATE_FORMAT(cdr.report_date, '%Y-%m-%d') as report_date,
        cdr.created_at,
        'Ongkir Admin via Mandiri' as category_name,
        CAST(CONCAT('Ongkir via Mandiri - ', COUNT(*), ' order') AS CHAR) as description,
        cdr.created_by_names as user_name,
        NULL as lampiran,
        NULL as from_account_name,
        NULL as to_account_name,
        cdr.branch_id,
        br.name as branch_name
      FROM cashier_report_orders cro
      JOIN cashier_daily_reports cdr ON cro.report_id = cdr.id
      LEFT JOIN branches br ON br.id = cdr.branch_id
      ${ADMIN_ONGKIR_ROW_BANK_JOINS_SQL}
      WHERE ${buildAdminOngkirMandiriBankSql('br')} = ?
        AND cdr.status <> 'draft'
        AND cro.order_section = 'admin_pesanan'
        AND cro.ongkir_mandiri_amount > 0
        AND ${ADMIN_ONGKIR_NO_LINKED_DP_SQL}
        ${validFilterBranchId ? 'AND cdr.branch_id = ?' : ''}
        ${startDate ? 'AND cdr.report_date >= ?' : ''}
        ${endDate ? 'AND cdr.report_date <= ?' : ''}
      GROUP BY cdr.id, cdr.report_date, cdr.created_at, cdr.created_by_names, cdr.branch_id, br.name
    `;
    const adminOngkirMandiriMutParams = [id];
    if (validFilterBranchId) adminOngkirMandiriMutParams.push(validFilterBranchId);
    if (startDate) adminOngkirMandiriMutParams.push(startDate);
    if (endDate) adminOngkirMandiriMutParams.push(endDate);

    const adminOngkirBcaC1MutQuery = `
      SELECT
        CONCAT('admin_ongkir_bca_c1_', cdr.id) as unique_id,
        cdr.id as reference_id,
        'admin_ongkir' as source_type,
        'income' as mutation_type,
        COALESCE(SUM(${ADMIN_ONGKIR_BCA_C1_AMOUNT_SQL}), 0) as amount,
        DATE_FORMAT(cdr.report_date, '%Y-%m-%d') as date,
        DATE_FORMAT(cdr.report_date, '%Y-%m-%d') as report_date,
        cdr.created_at,
        'Ongkir Admin via BCA C1' as category_name,
        CAST(CONCAT('Ongkir via BCA C1 - ', COUNT(*), ' order') AS CHAR) as description,
        cdr.created_by_names as user_name,
        NULL as lampiran,
        NULL as from_account_name,
        NULL as to_account_name,
        cdr.branch_id,
        br.name as branch_name
      FROM cashier_report_orders cro
      JOIN cashier_daily_reports cdr ON cro.report_id = cdr.id
      LEFT JOIN branches br ON br.id = cdr.branch_id
      WHERE COALESCE(cdr.admin_ongkir_bca_c1_bank_account_id, br.cashier_default_ongkir_bca_c1_bank_account_id) = ?
        AND cdr.status <> 'draft'
        AND cro.order_section = 'admin_pesanan'
        AND ${ADMIN_ONGKIR_BCA_C1_AMOUNT_SQL} > 0
        AND ${ADMIN_ONGKIR_NO_LINKED_DP_SQL}
        ${validFilterBranchId ? 'AND cdr.branch_id = ?' : ''}
        ${startDate ? 'AND cdr.report_date >= ?' : ''}
        ${endDate ? 'AND cdr.report_date <= ?' : ''}
      GROUP BY cdr.id, cdr.report_date, cdr.created_at, cdr.created_by_names, cdr.branch_id, br.name
    `;
    const adminOngkirBcaC1MutParams = [id];
    if (validFilterBranchId) adminOngkirBcaC1MutParams.push(validFilterBranchId);
    if (startDate) adminOngkirBcaC1MutParams.push(startDate);
    if (endDate) adminOngkirBcaC1MutParams.push(endDate);

    let cashierRefundMutQuery = `
      SELECT
        CONCAT('cashier_refund_', crr.id) as unique_id,
        crr.report_id as reference_id,
        'cashier_refund' as source_type,
        'expense' as mutation_type,
        crr.refund_amount as amount,
        DATE_FORMAT(${CASHIER_REFUND_DATE_SQL}, '%Y-%m-%d') as date,
        DATE_FORMAT(cdr.report_date, '%Y-%m-%d') as report_date,
        crr.created_at,
        CONCAT('Refund (', COALESCE(pm.name, crr.payment_channel, 'Laporan Kasir'), ')') as category_name,
        CONCAT(
          'Refund ',
          COALESCE(NULLIF(crr.customer_name, ''), '-'),
          CASE WHEN crr.account_holder_name IS NOT NULL AND crr.account_holder_name != '' THEN CONCAT(' (', crr.account_holder_name, ')') ELSE '' END,
          CASE WHEN crr.notes IS NOT NULL AND crr.notes != '' THEN CONCAT(' — ', crr.notes) ELSE '' END
        ) as description,
        cdr.created_by_names as user_name,
        NULL as lampiran,
        NULL as from_account_name,
        NULL as to_account_name,
        cdr.branch_id,
        br.name as branch_name
      FROM cashier_report_refunds crr
      JOIN cashier_daily_reports cdr ON crr.report_id = cdr.id
      LEFT JOIN payment_methods pm ON crr.payment_method_id = pm.id
      LEFT JOIN branches br ON cdr.branch_id = br.id
      WHERE crr.bank_account_id = ?
        AND cdr.status != 'draft'
        AND crr.refund_status = 'sudah_refund'
        AND crr.refund_amount > 0
    `;
    const cashierRefundMutParams = [id];
    if (validFilterBranchId) {
      cashierRefundMutQuery += ' AND cdr.branch_id = ?';
      cashierRefundMutParams.push(validFilterBranchId);
    }
    if (startDate) {
      cashierRefundMutQuery += ` AND ${CASHIER_REFUND_DATE_SQL} >= ?`;
      cashierRefundMutParams.push(startDate);
    }
    if (endDate) {
      cashierRefundMutQuery += ` AND ${CASHIER_REFUND_DATE_SQL} <= ?`;
      cashierRefundMutParams.push(endDate);
    }

    let ftQuery = `
      SELECT 
        CONCAT(CASE WHEN ft.to_bank_account_id = ? THEN 'ft_in_' ELSE 'ft_out_' END, ft.id) as unique_id,
        ft.id as reference_id,
        'fund_transfer' as source_type,
        CASE WHEN ft.to_bank_account_id = ? THEN 'transfer_in' ELSE 'transfer_out' END as mutation_type,
        ft.amount as amount,
        DATE_FORMAT(ft.transfer_date, '%Y-%m-%d') as date,
        ft.created_at,
        CASE WHEN ft.to_bank_account_id = ? THEN CONCAT('Transfer dari ', from_ba.name) ELSE CONCAT('Transfer ke ', to_ba.name) END as category_name,
        ft.note as description,
        COALESCE(u.name, u.email) as user_name,
        ft.lampiran,
        from_ba.name as from_account_name,
        to_ba.name as to_account_name,
        ft.branch_id,
        br.name as branch_name
      FROM fund_transfers ft
      JOIN bank_accounts from_ba ON ft.from_bank_account_id = from_ba.id
      JOIN bank_accounts to_ba ON ft.to_bank_account_id = to_ba.id
      LEFT JOIN users u ON ft.user_id = u.id
      LEFT JOIN branches br ON ft.branch_id = br.id
      WHERE (ft.to_bank_account_id = ? OR ft.from_bank_account_id = ?)
        AND ft.status_deleted = 0
    `;
    const ftParams = [id, id, id, id, id];
    if (validFilterBranchId) {
      ftQuery += ' AND ft.branch_id = ?';
      ftParams.push(validFilterBranchId);
    }
    if (startDate) {
      ftQuery += ' AND DATE(ft.transfer_date) >= ?';
      ftParams.push(startDate);
    }
    if (endDate) {
      ftQuery += ' AND DATE(ft.transfer_date) <= ?';
      ftParams.push(endDate);
    }

    let pctQuery = `
      SELECT
        CONCAT('pct_', pct.id) as unique_id,
        pct.petty_cash_id as reference_id,
        'petty_cash' as source_type,
        'expense' as mutation_type,
        pct.amount as amount,
        DATE_FORMAT(pct.transaction_date, '%Y-%m-%d') as date,
        pct.created_at,
        CONCAT('Kas Penampung: ', COALESCE(pc.name, '-')) as category_name,
        pct.description as description,
        COALESCE(u.name, u.email) as user_name,
        pct.lampiran,
        NULL as from_account_name,
        NULL as to_account_name,
        pct.branch_id,
        br.name as branch_name
      FROM petty_cash_transactions pct
      JOIN petty_cashes pc ON pct.petty_cash_id = pc.id
      LEFT JOIN users u ON pct.created_by = u.id
      LEFT JOIN branches br ON pct.branch_id = br.id
      WHERE pct.bank_account_id = ?
        AND pct.type = 'expense'
        AND pct.source_balance_effect = 'subtract'
        AND pct.status_deleted = 0
        AND pc.status_deleted = 0
    `;
    const pctParams = [id];
    if (validFilterBranchId) {
      pctQuery += ' AND pct.branch_id = ?';
      pctParams.push(validFilterBranchId);
    }
    if (startDate) {
      pctQuery += ' AND DATE(pct.transaction_date) >= ?';
      pctParams.push(startDate);
    }
    if (endDate) {
      pctQuery += ' AND DATE(pct.transaction_date) <= ?';
      pctParams.push(endDate);
    }

    let pctTopupQuery = `
      SELECT
        CONCAT('pct_in_', pct.id) as unique_id,
        pct.petty_cash_id as reference_id,
        'petty_cash' as source_type,
        'transfer_in' as mutation_type,
        pct.amount as amount,
        DATE_FORMAT(pct.transaction_date, '%Y-%m-%d') as date,
        pct.created_at,
        CONCAT('Top-Up Kas Penampung: ', COALESCE(pc.name, '-')) as category_name,
        COALESCE(pct.description, t.note) as description,
        COALESCE(u.name, u.email) as user_name,
        COALESCE(pct.lampiran, t.lampiran) as lampiran,
        src_ba.name as from_account_name,
        ba.name as to_account_name,
        pct.branch_id,
        br.name as branch_name
      FROM petty_cash_transactions pct
      JOIN petty_cashes pc ON pct.petty_cash_id = pc.id
      JOIN bank_accounts ba ON pc.bank_account_id = ba.id
      LEFT JOIN transactions t ON pct.source_transaction_id = t.id
      LEFT JOIN bank_accounts src_ba ON COALESCE(pct.bank_account_id, t.bank_account_id) = src_ba.id
      LEFT JOIN users u ON pct.created_by = u.id
      LEFT JOIN branches br ON pct.branch_id = br.id
      WHERE pc.bank_account_id = ?
        AND pct.type = 'topup'
        AND pct.status_deleted = 0
        AND pc.status_deleted = 0
    `;
    const pctTopupParams = [id];
    if (validFilterBranchId) {
      pctTopupQuery += ' AND pct.branch_id = ?';
      pctTopupParams.push(validFilterBranchId);
    }
    if (startDate) {
      pctTopupQuery += ' AND DATE(pct.transaction_date) >= ?';
      pctTopupParams.push(startDate);
    }
    if (endDate) {
      pctTopupQuery += ' AND DATE(pct.transaction_date) <= ?';
      pctTopupParams.push(endDate);
    }

    let pctTopupOutQuery = `
      SELECT
        CONCAT('pct_out_', pct.id) as unique_id,
        pct.petty_cash_id as reference_id,
        'petty_cash' as source_type,
        'transfer_out' as mutation_type,
        pct.amount as amount,
        DATE_FORMAT(pct.transaction_date, '%Y-%m-%d') as date,
        pct.created_at,
        CONCAT('Transfer ke Kas Penampung: ', COALESCE(pc.name, '-')) as category_name,
        COALESCE(pct.description, t.note) as description,
        COALESCE(u.name, u.email) as user_name,
        COALESCE(pct.lampiran, t.lampiran) as lampiran,
        ba.name as from_account_name,
        COALESCE(dst_ba.name, pc.name) as to_account_name,
        pct.branch_id,
        br.name as branch_name
      FROM petty_cash_transactions pct
      JOIN petty_cashes pc ON pct.petty_cash_id = pc.id
      JOIN bank_accounts ba ON pct.bank_account_id = ba.id
      LEFT JOIN bank_accounts dst_ba ON pc.bank_account_id = dst_ba.id
      LEFT JOIN transactions t ON pct.source_transaction_id = t.id
      LEFT JOIN users u ON pct.created_by = u.id
      LEFT JOIN branches br ON pct.branch_id = br.id
      WHERE pct.bank_account_id = ?
        AND pct.type = 'topup'
        AND pct.source_balance_effect = 'subtract'
        AND pct.status_deleted = 0
        AND pc.status_deleted = 0
    `;
    const pctTopupOutParams = [id];
    if (validFilterBranchId) {
      pctTopupOutQuery += ' AND pct.branch_id = ?';
      pctTopupOutParams.push(validFilterBranchId);
    }
    if (startDate) {
      pctTopupOutQuery += ' AND DATE(pct.transaction_date) >= ?';
      pctTopupOutParams.push(startDate);
    }
    if (endDate) {
      pctTopupOutQuery += ' AND DATE(pct.transaction_date) <= ?';
      pctTopupOutParams.push(endDate);
    }

    let pctTopupSourceInQuery = `
      SELECT
        CONCAT('pct_src_in_', pct.id) as unique_id,
        pct.petty_cash_id as reference_id,
        'petty_cash' as source_type,
        'transfer_in' as mutation_type,
        pct.amount as amount,
        DATE_FORMAT(pct.transaction_date, '%Y-%m-%d') as date,
        pct.created_at,
        CONCAT(
          CASE WHEN pct.type = 'expense' THEN 'Pengeluaran Kas Penampung: ' ELSE 'Pemasukan Kas Penampung: ' END,
          COALESCE(pc.name, '-')
        ) as category_name,
        COALESCE(pct.description, t.note) as description,
        COALESCE(u.name, u.email) as user_name,
        COALESCE(pct.lampiran, t.lampiran) as lampiran,
        NULL as from_account_name,
        ba.name as to_account_name,
        pct.branch_id,
        br.name as branch_name
      FROM petty_cash_transactions pct
      JOIN petty_cashes pc ON pct.petty_cash_id = pc.id
      JOIN bank_accounts ba ON pct.bank_account_id = ba.id
      LEFT JOIN transactions t ON pct.source_transaction_id = t.id
      LEFT JOIN users u ON pct.created_by = u.id
      LEFT JOIN branches br ON pct.branch_id = br.id
      WHERE pct.bank_account_id = ?
        AND pct.source_balance_effect = 'add'
        AND (
          (pct.type = 'topup' AND (pc.bank_account_id IS NULL OR pc.bank_account_id != ?))
          OR pct.type = 'expense'
        )
        AND pct.status_deleted = 0
        AND pc.status_deleted = 0
    `;
    const pctTopupSourceInParams = [id, id];
    if (validFilterBranchId) {
      pctTopupSourceInQuery += ' AND pct.branch_id = ?';
      pctTopupSourceInParams.push(validFilterBranchId);
    }
    if (startDate) {
      pctTopupSourceInQuery += ' AND DATE(pct.transaction_date) >= ?';
      pctTopupSourceInParams.push(startDate);
    }
    if (endDate) {
      pctTopupSourceInQuery += ' AND DATE(pct.transaction_date) <= ?';
      pctTopupSourceInParams.push(endDate);
    }

    // Per-branch net contribution breakdown (useful for shared accounts, including savings)
    let branchBreakdown = [];
    if (account.is_shared && Array.isArray(account.shared_branches) && account.shared_branches.length > 1) {
      const [bIncDir, bTxRefIn, bTxRefOut, bIncDet, bDpDep, bDpDepSet, bAdminOngkir, bExp, bPcExp, bCashierRefund, bFtIn, bPcTopupIn, bFtOut, bPcTopupOut, bSavingsAlloc] = await Promise.all([
        query(
          `SELECT t.branch_id, COALESCE(SUM(CASE WHEN (t.is_debt_payment = 1 OR t.is_debt_payment = true) THEN COALESCE(t.paid_amount, 0) ELSE t.amount + COALESCE((SELECT SUM(tr_s.amount) FROM transaction_refunds tr_s WHERE tr_s.transaction_id = t.id), 0) END), 0) as total
           FROM transactions t
           WHERE t.bank_account_id = ? AND t.type = 'income' AND t.status_deleted = false AND (t.is_draft = false OR t.is_draft IS NULL)
           ${cutoffDate ? 'AND DATE(t.transaction_date) >= ?' : ''}
           GROUP BY t.branch_id`,
          cutoffDate ? [id, cutoffDate] : [id]
        ),
        query(
          `SELECT t.branch_id, COALESCE(SUM(tr.amount), 0) as total
           FROM transaction_refunds tr
           JOIN transactions t ON tr.transaction_id = t.id
           WHERE t.bank_account_id = ? AND t.type = 'expense' AND t.status_deleted = false AND (t.is_draft = false OR t.is_draft IS NULL)
           ${cutoffDate ? 'AND DATE(tr.refund_date) >= ?' : ''}
           GROUP BY t.branch_id`,
          cutoffDate ? [id, cutoffDate] : [id]
        ),
        query(
          `SELECT t.branch_id, COALESCE(SUM(tr.amount), 0) as total
           FROM transaction_refunds tr
           JOIN transactions t ON tr.transaction_id = t.id
           WHERE t.bank_account_id = ? AND t.type = 'income' AND COALESCE(t.is_debt_payment, 0) = 0 AND t.status_deleted = false AND (t.is_draft = false OR t.is_draft IS NULL)
           ${cutoffDate ? 'AND DATE(tr.refund_date) >= ?' : ''}
           GROUP BY t.branch_id`,
          cutoffDate ? [id, cutoffDate] : [id]
        ),
        query(
          `SELECT t.branch_id, COALESCE(SUM(COALESCE(tid.amount_cashier, 0)), 0) as total
           FROM transaction_income_details tid
           JOIN transactions t ON tid.transaction_id = t.id
           LEFT JOIN payment_methods pm_tid ON tid.payment_method_id = pm_tid.id
           WHERE tid.bank_account_id = ? AND t.status_deleted = false AND (t.is_draft = false OR t.is_draft IS NULL)
             AND ${DP_METHOD_EXCLUDE_SQL}
           ${cutoffDate ? 'AND DATE(t.transaction_date) >= ?' : ''}
           GROUP BY t.branch_id`,
          cutoffDate ? [id, cutoffDate] : [id]
        ),
        query(
          `SELECT cdr.branch_id, COALESCE(SUM(${DP_DEPOSIT_DP_AMOUNT_SQL}), 0) as total
           FROM cashier_report_orders cro
           JOIN cashier_daily_reports cdr ON cro.report_id = cdr.id
           WHERE ${DP_DEPOSIT_DP_BANK_SQL} = ?
             AND cro.order_section = 'dp_deposit'
             AND cdr.status != 'draft'
             AND ${DP_DEPOSIT_DEDUP_SQL}
           ${cutoffDate ? `AND ${DP_DEPOSIT_DP_DATE_SQL} >= ?` : ''}
           GROUP BY cdr.branch_id`,
          cutoffDate ? [id, cutoffDate] : [id]
        ),
        query(
          `SELECT cdr.branch_id, COALESCE(SUM(${DP_DEPOSIT_SETTLEMENT_AMOUNT_SQL}), 0) as total
           FROM cashier_report_orders cro
           JOIN cashier_daily_reports cdr ON cro.report_id = cdr.id
           WHERE ${DP_DEPOSIT_SETTLEMENT_BANK_SQL} = ?
             AND cro.order_section = 'dp_deposit'
             AND cdr.status != 'draft'
             AND cro.dp_amount > 0
             AND cro.settlement_transfer_date IS NOT NULL
             AND ${DP_DEPOSIT_DEDUP_SQL}
           ${cutoffDate ? `AND ${DP_DEPOSIT_SETTLEMENT_DATE_SQL} >= ?` : ''}
           GROUP BY cdr.branch_id`,
          cutoffDate ? [id, cutoffDate] : [id]
        ),
        query(
          `SELECT cdr.branch_id,
             COALESCE(SUM(CASE WHEN ${ADMIN_ONGKIR_BCA_BANK_SQL} = ? THEN cro.ongkir_bca_amount ELSE 0 END), 0) as total_bca,
             COALESCE(SUM(CASE WHEN ${ADMIN_ONGKIR_BCA_C1_BANK_SQL} = ? THEN ${ADMIN_ONGKIR_BCA_C1_AMOUNT_SQL} ELSE 0 END), 0) as total_bca_c1,
             COALESCE(SUM(CASE WHEN ${ADMIN_ONGKIR_MANDIRI_BANK_SQL} = ? THEN cro.ongkir_mandiri_amount ELSE 0 END), 0) as total_mandiri
           FROM cashier_report_orders cro
           JOIN cashier_daily_reports cdr ON cro.report_id = cdr.id
           LEFT JOIN branches br_ongkir ON br_ongkir.id = cdr.branch_id
           ${ADMIN_ONGKIR_ROW_BANK_JOINS_SQL}
           WHERE cro.order_section = 'admin_pesanan'
             AND cdr.status <> 'draft'
             AND (cro.ongkir_bca_amount > 0 OR cro.ongkir_mandiri_amount > 0 OR ${ADMIN_ONGKIR_BCA_C1_AMOUNT_SQL} > 0)
             AND ${ADMIN_ONGKIR_NO_LINKED_DP_SQL}
             ${cutoffDate ? 'AND cdr.report_date >= ?' : ''}
           GROUP BY cdr.branch_id`,
          cutoffDate ? [id, id, id, cutoffDate] : [id, id, id]
        ),
        query(
          `SELECT t.branch_id, COALESCE(SUM(t.amount + COALESCE((SELECT SUM(tr_s.amount) FROM transaction_refunds tr_s WHERE tr_s.transaction_id = t.id), 0)), 0) as total
           FROM transactions t
           WHERE t.bank_account_id = ? AND t.type = 'expense' AND t.status_deleted = false AND (t.is_draft = false OR t.is_draft IS NULL)
           ${cutoffDate ? 'AND DATE(t.transaction_date) >= ?' : ''}
           GROUP BY t.branch_id`,
          cutoffDate ? [id, cutoffDate] : [id]
        ),
        query(
          `SELECT pct.branch_id, COALESCE(SUM(pct.amount), 0) as total
           FROM petty_cash_transactions pct
           JOIN petty_cashes pc ON pct.petty_cash_id = pc.id
           WHERE pct.bank_account_id = ? AND pct.type = 'expense' AND pct.source_balance_effect = 'subtract' AND pct.status_deleted = 0 AND pc.status_deleted = 0
           ${cutoffDate ? 'AND DATE(pct.transaction_date) >= ?' : ''}
           GROUP BY pct.branch_id`,
          cutoffDate ? [id, cutoffDate] : [id]
        ),
        query(
          `SELECT cdr.branch_id, COALESCE(SUM(crr.refund_amount), 0) as total
           FROM cashier_report_refunds crr
           JOIN cashier_daily_reports cdr ON crr.report_id = cdr.id
           WHERE crr.bank_account_id = ?
             AND cdr.status != 'draft'
             AND crr.refund_status = 'sudah_refund'
             AND crr.refund_amount > 0
           ${cutoffDate ? `AND ${CASHIER_REFUND_DATE_SQL} >= ?` : ''}
           GROUP BY cdr.branch_id`,
          cutoffDate ? [id, cutoffDate] : [id]
        ),
        query(
          `SELECT ft.branch_id, COALESCE(SUM(ft.amount), 0) as total
           FROM fund_transfers ft
           WHERE ft.to_bank_account_id = ? AND ft.status_deleted = 0
           ${cutoffDate ? 'AND DATE(ft.transfer_date) >= ?' : ''}
           GROUP BY ft.branch_id`,
          cutoffDate ? [id, cutoffDate] : [id]
        ),
        query(
          `SELECT pct.branch_id, COALESCE(SUM(pct.amount), 0) as total
           FROM petty_cash_transactions pct
           JOIN petty_cashes pc ON pct.petty_cash_id = pc.id
           WHERE pct.status_deleted = 0
             AND pc.status_deleted = 0
             AND (
               (pct.type = 'topup' AND pc.bank_account_id = ?)
               OR (
                 pct.type = 'topup'
                 AND pct.bank_account_id = ?
                 AND pct.source_balance_effect = 'add'
                 AND (pc.bank_account_id IS NULL OR pc.bank_account_id != ?)
               )
               OR (
                 pct.type = 'expense'
                 AND pct.bank_account_id = ?
                 AND pct.source_balance_effect = 'add'
               )
             )
           ${cutoffDate ? 'AND DATE(pct.transaction_date) >= ?' : ''}
           GROUP BY pct.branch_id`,
          cutoffDate ? [id, id, id, id, cutoffDate] : [id, id, id, id]
        ),
        query(
          `SELECT ft.branch_id, COALESCE(SUM(ft.amount), 0) as total
           FROM fund_transfers ft
           WHERE ft.from_bank_account_id = ? AND ft.status_deleted = 0
           ${cutoffDate ? 'AND DATE(ft.transfer_date) >= ?' : ''}
           GROUP BY ft.branch_id`,
          cutoffDate ? [id, cutoffDate] : [id]
        ),
        query(
          `SELECT pct.branch_id, COALESCE(SUM(pct.amount), 0) as total
           FROM petty_cash_transactions pct
           JOIN petty_cashes pc ON pct.petty_cash_id = pc.id
           WHERE pct.bank_account_id = ? AND pct.type = 'topup' AND pct.source_balance_effect = 'subtract' AND pct.status_deleted = 0 AND pc.status_deleted = 0
           ${cutoffDate ? 'AND DATE(pct.transaction_date) >= ?' : ''}
           GROUP BY pct.branch_id`,
          cutoffDate ? [id, cutoffDate] : [id]
        ),
        isSavings
          ? query(
              `SELECT c.branch_id, COALESCE(SUM(saa.allocated_amount), 0) as total, COUNT(DISTINCT CASE WHEN saa.allocated_amount != 0 THEN saa.category_id END) as alloc_count
               FROM savings_account_allocations saa
               JOIN categories c ON saa.category_id = c.id
               WHERE saa.bank_account_id = ?
                 AND c.status_deleted = false
                 AND (
                   c.branch_id = ?
                   OR EXISTS (
                     SELECT 1 FROM bank_account_branches bab
                     WHERE bab.bank_account_id = saa.bank_account_id AND bab.branch_id = c.branch_id
                   )
                 )
               GROUP BY c.branch_id`,
              [id, account.branch_id]
            )
          : Promise.resolve([])
      ]);

      const toMap = (rows) => new Map(rows.map((r) => [Number(r.branch_id), Number(r.total || 0)]));
      const mIncDir = toMap(bIncDir);
      const mTxRefIn = toMap(bTxRefIn);
      const mTxRefOut = toMap(bTxRefOut);
      const mIncDet = toMap(bIncDet);
      const mDpDep = toMap(bDpDep);
      const mDpDepSet = toMap(bDpDepSet);
      const mAdminOngkir = new Map(
        (bAdminOngkir || []).map((r) => [
          Number(r.branch_id),
          Number(r.total_bca || 0) + Number(r.total_bca_c1 || 0) + Number(r.total_mandiri || 0)
        ])
      );
      const mExp = toMap(bExp);
      const mPcExp = toMap(bPcExp);
      const mCashierRefund = toMap(bCashierRefund);
      const mFtIn = toMap(bFtIn);
      const mPcTopupIn = toMap(bPcTopupIn);
      const mFtOut = toMap(bFtOut);
      const mPcTopupOut = toMap(bPcTopupOut);
      const mSavingsAlloc = toMap(bSavingsAlloc);
      const mSavingsCount = new Map(bSavingsAlloc.map((r) => [Number(r.branch_id), Number(r.alloc_count || 0)]));

      branchBreakdown = account.shared_branches.map((sb) => {
        const bId = Number(sb.id);
        const inc =
          (mIncDir.get(bId) || 0) +
          (mTxRefIn.get(bId) || 0) +
          (mIncDet.get(bId) || 0) +
          (mDpDep.get(bId) || 0) +
          (mDpDepSet.get(bId) || 0) +
          (mAdminOngkir.get(bId) || 0);
        const exp = (mExp.get(bId) || 0) + (mTxRefOut.get(bId) || 0) + (mPcExp.get(bId) || 0) + (mCashierRefund.get(bId) || 0);
        const trIn = (mFtIn.get(bId) || 0) + (mPcTopupIn.get(bId) || 0);
        const trOut = (mFtOut.get(bId) || 0) + (mPcTopupOut.get(bId) || 0);
        const initPortion = bId === Number(account.branch_id) ? initialBalance : 0;
        const allocPortion = mSavingsAlloc.get(bId) || 0;
        return {
          branch_id: bId,
          branch_name: sb.name,
          branch_code: sb.code || null,
          total_income: inc,
          total_expense: exp,
          total_transfer_in: trIn,
          total_transfer_out: trOut,
          total_allocations: allocPortion,
          allocation_count: mSavingsCount.get(bId) || 0,
          net_balance: isSavings ? allocPortion : (initPortion + inc + trIn - exp - trOut)
        };
      });
    }

    const [
      txResults,
      txRefundResults,
      tidResults,
      dpDepResults,
      dpDepSetResults,
      adminOngkirBcaResults,
      adminOngkirBcaC1Results,
      adminOngkirMandiriResults,
      cashierRefundResults,
      ftResults,
      pctResults,
      pctTopupResults,
      pctTopupOutResults,
      pctTopupSourceInResults
    ] = await Promise.all([
      query(txQuery, txParams),
      query(txRefundQuery, txRefundParams),
      query(tidQuery, tidParams),
      query(dpDepositQuery, dpDepositMutParams),
      query(dpDepositSettlementQuery, dpDepositSettlementMutParams),
      query(adminOngkirBcaMutQuery, adminOngkirBcaMutParams),
      query(adminOngkirBcaC1MutQuery, adminOngkirBcaC1MutParams),
      query(adminOngkirMandiriMutQuery, adminOngkirMandiriMutParams),
      query(cashierRefundMutQuery, cashierRefundMutParams),
      query(ftQuery, ftParams),
      query(pctQuery, pctParams),
      query(pctTopupQuery, pctTopupParams),
      query(pctTopupOutQuery, pctTopupOutParams),
      query(pctTopupSourceInQuery, pctTopupSourceInParams)
    ]);

    let allMutations = [
      ...txResults,
      ...txRefundResults,
      ...tidResults,
      ...dpDepResults,
      ...dpDepSetResults,
      ...adminOngkirBcaResults,
      ...adminOngkirBcaC1Results,
      ...adminOngkirMandiriResults,
      ...cashierRefundResults,
      ...ftResults,
      ...pctResults,
      ...pctTopupResults,
      ...pctTopupOutResults,
      ...pctTopupSourceInResults
    ];

    // Filter by search (before type tab so stats cards reflect search + date range consistently)
    if (hasSearchFilter) {
      allMutations = allMutations.filter(m => {
        const cat = (m.category_name || '').toLowerCase();
        const desc = (m.description || '').toLowerCase();
        const user = (m.user_name || '').toLowerCase();
        return cat.includes(trimmedSearch) || desc.includes(trimmedSearch) || user.includes(trimmedSearch);
      });
    }

    // Compute stats cards breakdown:
    // - When startDate is selected (pure date range) or date range is entirely pre-cut-off, include all rows in the filtered range without cut-off clipping.
    // - Otherwise (unfiltered or endDate-only >= cut-off), exclude pre-cut-off rows so stats match the cut-off synced balance ledger.
    const statsSourceMutations = (!isSavings && cutoffDate && !isPreCutoffPeriod && !isPureDateRange)
      ? allMutations.filter(m => !m.date || m.date >= cutoffDate)
      : allMutations;

    let statsIncome = 0;
    let statsIncomeCount = 0;
    let statsExpense = 0;
    let statsExpenseCount = 0;
    let statsTransferIn = 0;
    let statsTransferInCount = 0;
    let statsTransferOut = 0;
    let statsTransferOutCount = 0;

    for (const m of statsSourceMutations) {
      const amt = Number(m.amount || 0);
      if (m.mutation_type === 'income') {
        statsIncome += amt;
        statsIncomeCount += 1;
      } else if (m.mutation_type === 'expense') {
        statsExpense += amt;
        statsExpenseCount += 1;
      } else if (m.mutation_type === 'transfer_in') {
        statsTransferIn += amt;
        statsTransferInCount += 1;
      } else if (m.mutation_type === 'transfer_out') {
        statsTransferOut += amt;
        statsTransferOutCount += 1;
      }
    }

    // Filter by type tab for the table rows
    if (type && type !== 'all') {
      if (type === 'transfer') {
        allMutations = allMutations.filter(m => m.mutation_type === 'transfer_in' || m.mutation_type === 'transfer_out');
      } else {
        allMutations = allMutations.filter(m => m.mutation_type === type);
      }
    }

    // Sort by date DESC, created_at DESC
    allMutations.sort((a, b) => {
      const dateA = new Date(a.date).getTime();
      const dateB = new Date(b.date).getTime();
      if (dateA !== dateB) return dateB - dateA;
      return new Date(b.created_at).getTime() - new Date(a.created_at).getTime();
    });

    const totalCount = allMutations.length;
    const validLimit = Math.max(1, parseInt(limit) || 50);
    const validPage = Math.max(1, parseInt(page) || 1);
    const offset = (validPage - 1) * validLimit;
    const paginatedMutations = allMutations.slice(offset, offset + validLimit);

    const extractAttachmentUrls = (raw) => {
      if (!raw) return [];
      if (Array.isArray(raw)) {
        return raw
          .map((item) => {
            if (typeof item === 'string') return item.trim();
            if (item && typeof item === 'object') {
              return String(item.url || item.path || item.filename || item.file_path || '').trim();
            }
            return '';
          })
          .filter(Boolean);
      }
      if (typeof raw === 'string') {
        const trimmed = raw.trim();
        if (!trimmed) return [];
        try {
          const parsed = JSON.parse(trimmed);
          return extractAttachmentUrls(parsed);
        } catch (e) {
          return [trimmed];
        }
      }
      if (typeof raw === 'object') {
        const u = String(raw.url || raw.path || raw.filename || raw.file_path || '').trim();
        return u ? [u] : [];
      }
      return [];
    };

    const formattedMutations = paginatedMutations.map(m => ({
      ...m,
      amount: Number(m.amount),
      lampiran: extractAttachmentUrls(m.lampiran),
      is_before_cutoff: Boolean(!isPureDateRange && cutoffDate && m.date && m.date < cutoffDate)
    }));

    const filteredInflow = roundMoney(statsIncome + statsTransferIn);
    const filteredOutflow = roundMoney(statsExpense + statsTransferOut);
    const filteredNetBalance = roundMoney(filteredInflow - filteredOutflow);

    return {
      account,
      breakdown: {
        initial_balance: initialBalance,
        initial_balance_date: cutoffDate,
        initial_balance_note: initialBalanceNote,
        total_income_direct: Number(directIncome.total),
        direct_income_count: directIncome.count,
        total_income_details: Number(incomeDetails.total),
        income_details_count: incomeDetails.count,
        dp_deposit_count: Number(dpDeposits.count || 0),
        admin_ongkir_count: adminOngkirCount,
        total_admin_ongkir: adminOngkirTotal,
        income_count: statsIncomeCount,
        total_income: roundMoney(hasFlowFilter ? statsIncome : totalIncome),
        total_expense: roundMoney(hasFlowFilter ? statsExpense : totalExpense),
        expense_count: hasFlowFilter ? statsExpenseCount : totalExpenseCount,
        total_transfer_in: roundMoney(hasFlowFilter ? statsTransferIn : totalTransferIn),
        transfer_in_count: hasFlowFilter ? statsTransferInCount : totalTransferInCount,
        total_transfer_out: roundMoney(hasFlowFilter ? statsTransferOut : totalTransferOut),
        transfer_out_count: hasFlowFilter ? statsTransferOutCount : totalTransferOutCount,
        net_transfer: roundMoney(hasFlowFilter ? (statsTransferIn - statsTransferOut) : (totalTransferIn - totalTransferOut)),
        is_filtered: hasFlowFilter,
        is_date_filtered: hasDateFilter,
        is_search_filtered: hasSearchFilter,
        is_pre_cutoff_period: isPreCutoffPeriod,
        is_pure_date_range: isPureDateRange,
        filtered_net_balance: filteredNetBalance,
        period_opening_balance: periodOpeningBalance,
        period_opening_date: periodOpeningDate,
        period_closing_balance: periodClosingBalance,
        period_inflow: isPureDateRange ? filteredInflow : periodDateInflow,
        period_outflow: isPureDateRange ? filteredOutflow : periodDateOutflow,
        period_net_balance: isPureDateRange ? filteredNetBalance : periodNetBalance,
        balance_total_inflow: roundMoney(totalIncome + totalTransferIn),
        balance_total_outflow: roundMoney(totalExpense + totalTransferOut),
        balance_mutation_count: Number(directIncome.count || 0) + Number(incomeDetails.count || 0) + Number(dpDeposits.count || 0) + adminOngkirCount + totalExpenseCount + totalTransferInCount + totalTransferOutCount,
        calculated_balance: calculatedBalance,
        current_balance: calculatedBalance,
        total_allocations: totalAllocations,
        allocations: allocations.map(a => ({
          ...a,
          allocated_amount: Number(a.allocated_amount)
        })),
        branch_breakdown: branchBreakdown
      },
      mutations: formattedMutations,
      pagination: {
        page: validPage,
        limit: validLimit,
        total: totalCount,
        total_pages: Math.ceil(totalCount / validLimit)
      }
    };
  }
}

module.exports = BankAccount;
