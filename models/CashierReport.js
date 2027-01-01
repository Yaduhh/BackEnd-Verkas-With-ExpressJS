const { normalizeManualReceipts, getBosgilReceipts, goodsReceiptRows } = require('../services/cashierGoodsReceiptService');
const { query, transaction: dbTransaction } = require('../config/database');
const {
  ensureOrderPaymentMethodColumns,
  detectBankFamily,
  resolveOrderPaymentMethod
} = require('../utils/cashierOrderPaymentMethodHelper');

let ensurePiutangDetailColPromise = null;
async function ensurePiutangDetailIdColumn() {
  if (!ensurePiutangDetailColPromise) {
    ensurePiutangDetailColPromise = (async () => {
      try {
        const cols = await query(
          `SELECT COLUMN_NAME
           FROM INFORMATION_SCHEMA.COLUMNS
           WHERE TABLE_SCHEMA = DATABASE()
             AND TABLE_NAME = 'cashier_report_piutang_items'
             AND COLUMN_NAME = 'transaction_mitra_detail_id'`
        );
        if (!cols || cols.length === 0) {
          await query(`
            ALTER TABLE cashier_report_piutang_items
            ADD COLUMN transaction_mitra_detail_id INT NULL DEFAULT NULL AFTER transaction_id,
            ADD INDEX idx_crpi_tmd_id (transaction_mitra_detail_id)
          `);
        }
      } catch (err) {
        ensurePiutangDetailColPromise = null;
        throw err;
      }
    })();
  }
  return ensurePiutangDetailColPromise;
}

let ensureReportLockColsPromise = null;
async function ensureReportLockColumns() {
  if (!ensureReportLockColsPromise) {
    ensureReportLockColsPromise = (async () => {
      try {
        const cols = await query(
          `SELECT COLUMN_NAME
           FROM INFORMATION_SCHEMA.COLUMNS
           WHERE TABLE_SCHEMA = DATABASE()
             AND TABLE_NAME = 'cashier_daily_reports'
             AND COLUMN_NAME = 'is_locked'`
        );
        if (!cols || cols.length === 0) {
          await query(`
            ALTER TABLE cashier_daily_reports
            ADD COLUMN is_locked TINYINT(1) NOT NULL DEFAULT 0 AFTER status,
            ADD COLUMN locked_by INT NULL DEFAULT NULL AFTER is_locked,
            ADD COLUMN locked_at DATETIME NULL DEFAULT NULL AFTER locked_by,
            ADD INDEX idx_cdr_branch_date_locked (branch_id, report_date, is_locked)
          `);
        }
      } catch (err) {
        ensureReportLockColsPromise = null;
        throw err;
      }
    })();
  }
  return ensureReportLockColsPromise;
}

const VALID_SOLD_INPUT_TYPES = ['number', 'text', 'formula_penjualan_fisik', 'formula_selisih'];
const normalizeSoldInputType = (val) =>
  VALID_SOLD_INPUT_TYPES.includes(val) ? val : 'number';

const toNum = (val) => {
  if (val === null || val === undefined || val === '') return 0;
  const n = Number(val);
  return Number.isFinite(n) ? n : 0;
};

const toNullableNum = (val) => {
  if (val === null || val === undefined || val === '') return null;
  const n = Number(val);
  return Number.isFinite(n) ? n : null;
};

const round2 = (val) => Math.round((toNum(val) + Number.EPSILON) * 100) / 100;

async function resolveAdminOngkirBankAccountId(conn, branchId, rawId) {
  if (rawId === undefined) return undefined;
  if (rawId === null || rawId === '') return null;
  const id = parseInt(rawId, 10);
  if (!Number.isFinite(id) || id <= 0) {
    const err = new Error('Rekening tujuan ongkir tidak valid');
    err.statusCode = 400;
    throw err;
  }
  const exec = conn ? (sql, p) => conn.execute(sql, p).then(([r]) => r) : query;
  const rows = await exec(
    `SELECT ba.id
     FROM bank_accounts ba
     WHERE ba.id = ?
       AND ba.is_active = 1
       AND ba.type != 'savings'
       AND (
         ba.branch_id = ?
         OR EXISTS (
           SELECT 1 FROM bank_account_branches bab
           WHERE bab.bank_account_id = ba.id AND bab.branch_id = ?
         )
       )
     LIMIT 1`,
    [id, branchId, branchId]
  );
  if (!rows || rows.length === 0) {
    const err = new Error('Rekening tujuan ongkir tidak ditemukan atau tidak aktif');
    err.statusCode = 400;
    throw err;
  }
  return id;
}

const truncateLogSummary = (text, maxLen = 500) => {
  const str = String(text || '').trim();
  if (str.length <= maxLen) return str;
  return `${str.slice(0, Math.max(0, maxLen - 3))}...`;
};

const sanitizeDateOnly = (val) => {
  if (!val) return null;
  if (val instanceof Date) {
    if (Number.isNaN(val.getTime())) return null;
    const y = val.getFullYear();
    const m = String(val.getMonth() + 1).padStart(2, '0');
    const d = String(val.getDate()).padStart(2, '0');
    return `${y}-${m}-${d}`;
  }
  const s = String(val).trim();
  const m = s.match(/^(\d{4}-\d{2}-\d{2})/);
  return m ? m[1] : null;
};

const parseJsonArraySafe = (val) => {
  if (!val) return [];
  if (Array.isArray(val)) return val;
  if (typeof val === 'string') {
    try {
      const parsed = JSON.parse(val);
      return Array.isArray(parsed) ? parsed : [];
    } catch {
      return [];
    }
  }
  return [];
};

const getJakartaTodayDateOnly = () =>
  new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Jakarta',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit'
  }).format(new Date());

const parseJsonObjectSafe = (raw) => {
  if (!raw) return {};
  if (typeof raw === 'object' && !Array.isArray(raw)) return raw;
  try {
    const parsed = JSON.parse(String(raw));
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
};

// Angka yang diakui = Inputan Kasir (Beepos). `amount_app` cuma pembanding,
// jadi Beepos 0 tetap 0 — jangan fallback ke angka pihak ke-3.
const getRecognizedOmzetRowAmount = (item) => toNum(item.amount_cashier);

const stripUploadPath = (raw) => {
  if (!raw || typeof raw !== 'string') return '';
  let val = raw.replace(/\\/g, '/').trim();
  if (!val) return '';
  if (val.startsWith('http://') || val.startsWith('https://')) {
    try {
      const u = new URL(val);
      val = u.pathname || val;
    } catch {
      const idx = val.indexOf('/uploads/');
      if (idx !== -1) val = val.slice(idx);
    }
  }
  const qIdx = val.indexOf('?');
  if (qIdx !== -1) val = val.slice(0, qIdx);
  if (val.startsWith('uploads/')) val = `/${val}`;
  else if (!val.startsWith('/') && !val.includes('/')) val = `/uploads/${val}`;
  return val;
};

const parseLampiranArray = (raw) => {
  if (!raw) return [];
  let arr = [];
  if (Array.isArray(raw)) {
    arr = raw;
  } else if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (!trimmed || trimmed === '[]' || trimmed === 'null') return [];
    if (trimmed.startsWith('[')) {
      try {
        const parsed = JSON.parse(trimmed);
        if (Array.isArray(parsed)) arr = parsed;
      } catch {
        arr = [trimmed];
      }
    } else {
      arr = [trimmed];
    }
  }
  const seen = new Set();
  const out = [];
  for (const item of arr) {
    const cleaned = stripUploadPath(typeof item === 'string' ? item : item?.path || item?.url || '');
    if (cleaned && !seen.has(cleaned)) {
      seen.add(cleaned);
      out.push(cleaned);
    }
  }
  return out;
};

const formatCurrencySimple = (num) => {
  return `Rp ${Math.round(toNum(num)).toLocaleString('id-ID')}`;
};

const DEFAULT_SOLD_ITEMS = [
  { name: 'Potong 4 Ayam Dioven', unit1_label: 'Ekor', unit2_label: 'Potong', legacy_key: 'ayam_dioven', sort_order: 1 },
  { name: 'Potong 4 Ayam Dijual', unit1_label: 'Ekor', unit2_label: 'Potong', legacy_key: 'ayam_dijual', sort_order: 2 },
  { name: 'Potong 4 Ayam Reject', unit1_label: 'Ekor', unit2_label: 'Potong', legacy_key: 'ayam_reject', sort_order: 3 },
  { name: 'Kambing Presto 1 Kg', unit1_label: 'Ekor', unit2_label: 'Potong', legacy_key: 'kambing_presto', sort_order: 4 },
  { name: 'Kambing Dijual', unit1_label: 'Ekor', unit2_label: 'Potong', legacy_key: 'kambing_dijual', sort_order: 5 },
  { name: 'Tambahan Kambing Kecil', unit1_label: 'Ekor', unit2_label: 'Potong', legacy_key: 'kambing_kecil', sort_order: 6 }
];

const FIELD_LABELS = {
  status: 'Status Laporan',
  created_by_names: 'Dibuat Oleh (Kasir)',
  total_customer: 'Total Customer (TC)',
  omzet_gross: 'Total Omzet Penjualan',
  pb1_amount: 'PB1 10%',
  omzet_net: 'Total Omzet Bersih',
  cash_omzet: 'Omset Tunai',
  cash_shift1: 'Omset Shift 1',
  cash_shift2: 'Omset Shift 2',
  endorse_entertaint_total: 'Endorse / Entertaint',
  admin_pesanan_total: 'Admin Pesanan',
  hpp_daily_override: 'HPP Manual',
  operasional_daily_override: 'Operasional Manual',
  ayam_dioven_ekor: 'Ayam Dioven (Ekor)',
  ayam_dioven_potong: 'Ayam Dioven (Potong)',
  ayam_dijual_ekor: 'Ayam Dijual (Ekor)',
  ayam_dijual_potong: 'Ayam Dijual (Potong)',
  ayam_reject_ekor: 'Ayam Reject (Ekor)',
  ayam_reject_potong: 'Ayam Reject (Potong)',
  kambing_presto_ekor: 'Kambing Presto (Ekor)',
  kambing_presto_potong: 'Kambing Presto (Potong)',
  kambing_dijual_ekor: 'Kambing Dijual (Ekor)',
  kambing_dijual_potong: 'Kambing Dijual (Potong)',
  kambing_kecil_ekor: 'Tambahan Kambing Kecil (Ekor)',
  kambing_kecil_potong: 'Tambahan Kambing Kecil (Potong)',
  kasir_notes: 'Catatan Kasir'
};

function computeReportDiff(prevSnapshot, nextSnapshot) {
  const changes = [];
  if (!prevSnapshot) return changes;

  const prevHeader = prevSnapshot.report || {};
  const nextHeader = nextSnapshot.report || {};

  for (const [key, label] of Object.entries(FIELD_LABELS)) {
    const oldVal = prevHeader[key] ?? null;
    const newVal = nextHeader[key] ?? null;
    const oldNorm = typeof oldVal === 'number' || typeof newVal === 'number'
      ? (oldVal === null ? null : toNum(oldVal))
      : String(oldVal ?? '');
    const newNorm = typeof oldVal === 'number' || typeof newVal === 'number'
      ? (newVal === null ? null : toNum(newVal))
      : String(newVal ?? '');

    if (oldNorm !== newNorm) {
      changes.push({
        field: key,
        label,
        oldValue: oldVal,
        newValue: newVal
      });
    }
  }

  // Compare omzet channels by channel_name
  const prevChannels = new Map(
    (prevSnapshot.omzet_items || []).map((i) => [String(i.channel_name || '').trim().toLowerCase(), i])
  );
  const nextChannels = new Map(
    (nextSnapshot.omzet_items || []).map((i) => [String(i.channel_name || '').trim().toLowerCase(), i])
  );
  const allChannelKeys = new Set([...prevChannels.keys(), ...nextChannels.keys()]);
  for (const ck of allChannelKeys) {
    if (!ck) continue;
    const p = prevChannels.get(ck);
    const n = nextChannels.get(ck);
    const pVal = p ? getRecognizedOmzetRowAmount(p) : 0;
    const nVal = n ? getRecognizedOmzetRowAmount(n) : 0;
    const pApp = p ? toNum(p.amount_app) : 0;
    const nApp = n ? toNum(n.amount_app) : 0;
    const pNote = String(p?.notes || '');
    const nNote = String(n?.notes || '');
    if (pVal !== nVal || pApp !== nApp) {
      changes.push({
        field: `omzet_${ck}`,
        label: `Channel ${n?.channel_name || p?.channel_name}`,
        oldValue: p ? { amount_app: pApp, amount_cashier: toNum(p.amount_cashier) } : null,
        newValue: n ? { amount_app: nApp, amount_cashier: toNum(n.amount_cashier) } : null
      });
    }
    if (pNote !== nNote) {
      changes.push({
        field: `omzet_note_${ck}`,
        label: `Keterangan ${n?.channel_name || p?.channel_name}`,
        oldValue: pNote || null,
        newValue: nNote || null
      });
    }
  }

  // Compare counts of detail sections
  const sectionPairs = [
    ['sales_channel_items', 'Rincian Sales Channel'],
    ['sold_items', 'Laporan Item Terjual'],
    ['entertainments', 'Rincian Entertaint'],
    ['goods_receipts', 'Penerimaan Barang'],
    ['manual_goods_receipts', 'Kedatangan Manual'],
    ['dp_orders', 'Laporan DP / Deposit'],
    ['admin_orders', 'Laporan Admin Pesanan'],
    ['offline_orders', 'Laporan Penjualan Offline'],
    ['refund_items', 'Laporan Refund']
  ];
  for (const [key, label] of sectionPairs) {
    const oldArr = prevSnapshot[key] || [];
    const newArr = nextSnapshot[key] || [];
    if (JSON.stringify(oldArr) !== JSON.stringify(newArr)) {
      changes.push({
        field: key,
        label,
        oldValue: `${oldArr.length} baris`,
        newValue: `${newArr.length} baris`
      });
    }
  }

  return changes;
}

class CashierReport {
  static async findOmzetCategoryId(conn, branchId) {
    const [rows] = await conn.execute(
      `SELECT id, name, branch_id
       FROM categories
       WHERE status_deleted = false
         AND (type = 'income' OR type = 'both')
         AND (branch_id = ? OR branch_id IS NULL)
         AND LOWER(name) LIKE '%omzet%'
       ORDER BY (branch_id IS NOT NULL) DESC, is_default DESC, id ASC
       LIMIT 1`,
      [branchId]
    );
    if (rows && rows.length > 0) return rows[0].id;

    const [fallback] = await conn.execute(
      `SELECT id
       FROM categories
       WHERE status_deleted = false
         AND (type = 'income' OR type = 'both')
         AND (branch_id = ? OR branch_id IS NULL)
       ORDER BY (branch_id IS NOT NULL) DESC, is_default DESC, id ASC
       LIMIT 1`,
      [branchId]
    );
    return fallback[0]?.id || null;
  }

  static async resolvePaymentMethodId(conn, branchId, item) {
    if (item.payment_method_id) {
      const [rows] = await conn.execute(
        `SELECT id, is_taxable, default_bank_account_id FROM payment_methods WHERE id = ? LIMIT 1`,
        [item.payment_method_id]
      );
      if (rows && rows.length > 0) return rows[0];
    }

    const name = String(item.channel_name || '').trim();
    if (!name) return null;

    const [byName] = await conn.execute(
      `SELECT id, is_taxable, default_bank_account_id
       FROM payment_methods
       WHERE (branch_id = ? OR branch_id IS NULL)
         AND LOWER(TRIM(name)) = LOWER(?)
       ORDER BY (branch_id IS NOT NULL) DESC, id ASC
       LIMIT 1`,
      [branchId, name]
    );
    if (byName && byName.length > 0) return byName[0];

    // Create branch-scoped payment method so transaction_income_details FK stays clean
    const [ins] = await conn.execute(
      `INSERT INTO payment_methods (name, branch_id, is_taxable, is_active, default_bank_account_id)
       VALUES (?, ?, ?, 1, ?)`,
      [name, branchId, item.is_taxable ? 1 : 0, item.bank_account_id || null]
    );
    return {
      id: ins.insertId,
      is_taxable: item.is_taxable ? 1 : 0,
      default_bank_account_id: item.bank_account_id || null
    };
  }

  static async getBranchTarget(branchId, month, year) {
    const rows = await query(
      `SELECT id, branch_id, month, year, target_sales, target_tc, target_apc, updated_at
       FROM branch_monthly_targets
       WHERE branch_id = ? AND month = ? AND year = ?
       LIMIT 1`,
      [branchId, month, year]
    );
    if (rows && rows.length > 0) {
      return {
        ...rows[0],
        target_sales: toNum(rows[0].target_sales),
        target_tc: parseInt(rows[0].target_tc || 0, 10),
        target_apc: toNum(rows[0].target_apc)
      };
    }
    return {
      branch_id: Number(branchId),
      month: Number(month),
      year: Number(year),
      target_sales: 0,
      target_tc: 0,
      target_apc: 0
    };
  }

  static async upsertBranchTarget({ branchId, month, year, target_sales, target_tc, target_apc, user }) {
    const tSales = round2(target_sales);
    const tTc = Math.max(0, parseInt(target_tc || 0, 10) || 0);
    const tApc = toNum(target_apc) > 0
      ? round2(target_apc)
      : (tTc > 0 && tSales > 0 ? Math.round(tSales / tTc) : 0);

    await query(
      `INSERT INTO branch_monthly_targets (branch_id, month, year, target_sales, target_tc, target_apc, updated_by)
       VALUES (?, ?, ?, ?, ?, ?, ?)
       ON DUPLICATE KEY UPDATE
         target_sales = VALUES(target_sales),
         target_tc = VALUES(target_tc),
         target_apc = VALUES(target_apc),
         updated_by = VALUES(updated_by)`,
      [branchId, month, year, tSales, tTc, tApc, user?.id || null]
    );

    return this.getBranchTarget(branchId, month, year);
  }

  static async getLiveMetrics({ branchId, reportDate, targetSales = null }) {
    const dateStr = sanitizeDateOnly(reportDate);
    const [yearStr, monthStr, dayStr] = dateStr.split('-');
    const year = parseInt(yearStr, 10);
    const month = parseInt(monthStr, 10);
    const dayOfMonth = parseInt(dayStr, 10);
    const daysInMonth = new Date(year, month, 0).getDate();
    const monthStart = `${yearStr}-${monthStr}-01`;

    let resolvedTargetSales = targetSales !== null && targetSales !== undefined ? toNum(targetSales) : null;
    if (resolvedTargetSales === null) {
      const target = await this.getBranchTarget(branchId, month, year);
      resolvedTargetSales = toNum(target?.target_sales);
    }

    // 1. MTD aggregates from cashier_daily_reports (day 1 up to reportDate)
    const [mtdRow] = await query(
      `SELECT
         COUNT(*) as reported_days,
         COALESCE(SUM(total_customer), 0) as mtd_tc,
         COALESCE(SUM(omzet_gross), 0) as mtd_omzet_gross,
         COALESCE(SUM(pb1_amount), 0) as mtd_pb1,
         COALESCE(SUM(omzet_net), 0) as mtd_omzet_net,
         COALESCE(SUM(CASE WHEN report_date < ? THEN total_customer ELSE 0 END), 0) as prior_cdr_tc,
         COALESCE(SUM(CASE WHEN report_date < ? THEN omzet_gross ELSE 0 END), 0) as prior_cdr_omzet_gross,
         COALESCE(SUM(CASE WHEN report_date < ? THEN pb1_amount ELSE 0 END), 0) as prior_cdr_pb1,
         COALESCE(SUM(CASE WHEN report_date < ? THEN omzet_net ELSE 0 END), 0) as prior_cdr_omzet_net,
         COALESCE(SUM(CASE WHEN report_date = ? THEN COALESCE(hpp_daily_override, 0) ELSE 0 END), 0) as daily_hpp_kasir,
         COALESCE(SUM(CASE WHEN report_date = ? THEN COALESCE(operasional_daily_override, 0) ELSE 0 END), 0) as daily_operasional_kasir,
         COALESCE(SUM(COALESCE(hpp_daily_override, 0)), 0) as mtd_hpp_kasir,
         COALESCE(SUM(COALESCE(operasional_daily_override, 0)), 0) as mtd_operasional_kasir,
         COALESCE(SUM(CASE WHEN report_date < ? THEN COALESCE(hpp_daily_override, 0) ELSE 0 END), 0) as prior_mtd_hpp_kasir,
         COALESCE(SUM(CASE WHEN report_date < ? THEN COALESCE(operasional_daily_override, 0) ELSE 0 END), 0) as prior_mtd_operasional_kasir,
         COALESCE(SUM(cash_omzet), 0) as mtd_cash_omzet,
         COALESCE(SUM(endorse_entertaint_total), 0) as mtd_endorse,
         COALESCE(SUM(admin_pesanan_total), 0) as mtd_admin_pesanan,
         COALESCE(SUM(ayam_dioven_ekor), 0) as mtd_ayam_dioven_ekor,
         COALESCE(SUM(ayam_dioven_potong), 0) as mtd_ayam_dioven_potong,
         COALESCE(SUM(ayam_dijual_ekor), 0) as mtd_ayam_dijual_ekor,
         COALESCE(SUM(ayam_dijual_potong), 0) as mtd_ayam_dijual_potong,
         COALESCE(SUM(ayam_reject_ekor), 0) as mtd_ayam_reject_ekor,
         COALESCE(SUM(ayam_reject_potong), 0) as mtd_ayam_reject_potong,
         COALESCE(SUM(kambing_presto_ekor), 0) as mtd_kambing_presto_ekor,
         COALESCE(SUM(kambing_presto_potong), 0) as mtd_kambing_presto_potong,
         COALESCE(SUM(kambing_dijual_ekor), 0) as mtd_kambing_dijual_ekor,
         COALESCE(SUM(kambing_dijual_potong), 0) as mtd_kambing_dijual_potong,
         COALESCE(SUM(kambing_kecil_ekor), 0) as mtd_kambing_kecil_ekor,
         COALESCE(SUM(kambing_kecil_potong), 0) as mtd_kambing_kecil_potong
       FROM cashier_daily_reports
       WHERE branch_id = ?
         AND report_date BETWEEN ? AND ?`,
      [dateStr, dateStr, dateStr, dateStr, dateStr, dateStr, dateStr, dateStr, branchId, monthStart, dateStr]
    );

    // 1b. Unlinked Omzet Penjualan transactions in the same MTD window (not already linked to cashier_daily_reports)
    const [txMtdRow] = await query(
      `SELECT
         COUNT(*) as tx_count,
         COALESCE(SUM(src.total_customer), 0) as tx_mtd_tc,
         COALESCE(SUM(src.amount), 0) as tx_mtd_gross,
         COALESCE(SUM(src.tx_pb1), 0) as tx_mtd_pb1,
         COALESCE(SUM(GREATEST(0, src.amount - src.tx_pb1)), 0) as tx_mtd_net,
         COALESCE(SUM(CASE WHEN DATE(src.transaction_date) < ? THEN src.total_customer ELSE 0 END), 0) as tx_prior_tc,
         COALESCE(SUM(CASE WHEN DATE(src.transaction_date) < ? THEN src.amount ELSE 0 END), 0) as tx_prior_gross,
         COALESCE(SUM(CASE WHEN DATE(src.transaction_date) < ? THEN src.tx_pb1 ELSE 0 END), 0) as tx_prior_pb1,
         COALESCE(SUM(CASE WHEN DATE(src.transaction_date) < ? THEN GREATEST(0, src.amount - src.tx_pb1) ELSE 0 END), 0) as tx_prior_net
       FROM (
         SELECT
           t.id,
           t.transaction_date,
           t.amount,
           COALESCE(t.total_customer, 0) as total_customer,
           COALESCE(
             t.pb1,
             (
               SELECT COALESCE(SUM(
                 COALESCE(
                   tid.pb1_amount,
                   CASE WHEN pm.is_taxable = 1
                     THEN ROUND((tid.amount_cashier) * 10 / 110)
                     ELSE 0
                   END
                 )
               ), 0)
               FROM transaction_income_details tid
               LEFT JOIN payment_methods pm ON tid.payment_method_id = pm.id
               WHERE tid.transaction_id = t.id
             ),
             0
           ) as tx_pb1
         FROM transactions t
         LEFT JOIN categories c ON t.category_id = c.id
         WHERE t.branch_id = ?
           AND t.type = 'income'
           AND t.status_deleted = false
           AND (t.is_draft = false OR t.is_draft IS NULL)
           AND t.is_umum = 1
           AND LOWER(COALESCE(c.name, '')) LIKE '%omzet%'
           AND DATE(t.transaction_date) BETWEEN ? AND ?
           AND t.id NOT IN (
             SELECT omzet_transaction_id
             FROM cashier_daily_reports
             WHERE branch_id = ? AND omzet_transaction_id IS NOT NULL
           )
       ) src`,
      [dateStr, dateStr, dateStr, dateStr, branchId, monthStart, dateStr, branchId]
    );

    // 2. Per-channel MTD totals (cashier_report_omzet_items + unlinked transaction_income_details)
    const channelMtdRows = await query(
      `SELECT
         COALESCE(croi.payment_method_id, 0) as payment_method_id,
         COALESCE(pm.name, croi.channel_name) as channel_name,
         COALESCE(SUM(croi.amount_cashier), 0) as mtd_amount,
         COALESCE(SUM(CASE WHEN cdr.report_date < ? THEN (croi.amount_cashier) ELSE 0 END), 0) as prior_mtd_amount,
         COALESCE(SUM(croi.pb1_amount), 0) as mtd_pb1
       FROM cashier_report_omzet_items croi
       JOIN cashier_daily_reports cdr ON croi.report_id = cdr.id
       LEFT JOIN payment_methods pm ON croi.payment_method_id = pm.id
       WHERE cdr.branch_id = ?
         AND cdr.report_date BETWEEN ? AND ?
       GROUP BY COALESCE(croi.payment_method_id, 0), COALESCE(pm.name, croi.channel_name)`,
      [dateStr, branchId, monthStart, dateStr]
    );

    const txChannelMtdRows = await query(
      `SELECT
         COALESCE(tid.payment_method_id, 0) as payment_method_id,
         COALESCE(pm.name, 'Lainnya') as channel_name,
         COALESCE(SUM(tid.amount_cashier), 0) as mtd_amount,
         COALESCE(SUM(CASE WHEN DATE(t.transaction_date) < ? THEN (tid.amount_cashier) ELSE 0 END), 0) as prior_mtd_amount,
         COALESCE(SUM(
           COALESCE(
             tid.pb1_amount,
             CASE WHEN pm.is_taxable = 1
               THEN ROUND((tid.amount_cashier) * 10 / 110)
               ELSE 0
             END
           )
         ), 0) as mtd_pb1
       FROM transaction_income_details tid
       JOIN transactions t ON tid.transaction_id = t.id
       LEFT JOIN categories c ON t.category_id = c.id
       LEFT JOIN payment_methods pm ON tid.payment_method_id = pm.id
       WHERE t.branch_id = ?
         AND t.type = 'income'
         AND t.status_deleted = false
         AND (t.is_draft = false OR t.is_draft IS NULL)
         AND t.is_umum = 1
         AND LOWER(COALESCE(c.name, '')) LIKE '%omzet%'
         AND DATE(t.transaction_date) BETWEEN ? AND ?
         AND t.id NOT IN (
           SELECT omzet_transaction_id
           FROM cashier_daily_reports
           WHERE branch_id = ? AND omzet_transaction_id IS NOT NULL
         )
       GROUP BY COALESCE(tid.payment_method_id, 0), COALESCE(pm.name, 'Lainnya')`,
      [dateStr, branchId, monthStart, dateStr, branchId]
    );

    const channelMap = new Map();
    let txCashOmzet = 0;
    const mergeChannelRows = (rows, isFromTx = false) => {
      for (const r of rows) {
        const pmId = Number(r.payment_method_id) || null;
        const name = String(r.channel_name || 'Lainnya');
        const key = pmId ? `id:${pmId}` : `name:${name.toLowerCase().trim()}`;
        const amt = toNum(r.mtd_amount);
        const priorAmt = toNum(r.prior_mtd_amount);
        const pb1 = toNum(r.mtd_pb1);
        if (isFromTx) {
          const lowerName = name.toLowerCase();
          if (lowerName.includes('cash') || lowerName.includes('tunai')) {
            txCashOmzet += amt;
          }
        }
        const existing = channelMap.get(key);
        if (existing) {
          existing.mtd_amount += amt;
          existing.prior_mtd_amount += priorAmt;
          existing.mtd_pb1 += pb1;
        } else {
          channelMap.set(key, {
            payment_method_id: pmId,
            channel_name: name,
            mtd_amount: amt,
            prior_mtd_amount: priorAmt,
            mtd_pb1: pb1
          });
        }
      }
    };
    mergeChannelRows(channelMtdRows, false);
    mergeChannelRows(txChannelMtdRows, true);
    const mergedChannelMtd = Array.from(channelMap.values());

    // 2b. Per-item sold MTD totals (cashier_report_sold_items day 1..reportDate)
    const soldMtdRows = await query(
      `SELECT
         COALESCE(crsi.sold_item_id, 0) as sold_item_id,
         COALESCE(csi.name, crsi.item_name) as item_name,
         COALESCE(csi.unit1_label, crsi.unit1_label, 'Ekor') as unit1_label,
         COALESCE(csi.unit2_label, crsi.unit2_label) as unit2_label,
         csi.legacy_key as legacy_key,
         COALESCE(SUM(crsi.qty1), 0) as mtd_qty1,
         COALESCE(SUM(crsi.qty2), 0) as mtd_qty2,
         COALESCE(SUM(CASE WHEN cdr.report_date < ? THEN crsi.qty1 ELSE 0 END), 0) as prior_mtd_qty1,
         COALESCE(SUM(CASE WHEN cdr.report_date < ? THEN crsi.qty2 ELSE 0 END), 0) as prior_mtd_qty2
       FROM cashier_report_sold_items crsi
       JOIN cashier_daily_reports cdr ON crsi.report_id = cdr.id
       LEFT JOIN cashier_sold_items csi ON crsi.sold_item_id = csi.id
       WHERE cdr.branch_id = ?
         AND cdr.report_date BETWEEN ? AND ?
       GROUP BY COALESCE(crsi.sold_item_id, 0), COALESCE(csi.name, crsi.item_name),
                COALESCE(csi.unit1_label, crsi.unit1_label, 'Ekor'),
                COALESCE(csi.unit2_label, crsi.unit2_label),
                csi.legacy_key`,
      [dateStr, dateStr, branchId, monthStart, dateStr]
    );

    const soldItemsMtd = soldMtdRows.map((r) => ({
      sold_item_id: Number(r.sold_item_id) || null,
      item_name: r.item_name || '',
      unit1_label: r.unit1_label || 'Ekor',
      unit2_label: r.unit2_label ?? null,
      legacy_key: r.legacy_key || null,
      mtd_qty1: toNum(r.mtd_qty1),
      mtd_qty2: toNum(r.mtd_qty2),
      prior_mtd_qty1: toNum(r.prior_mtd_qty1),
      prior_mtd_qty2: toNum(r.prior_mtd_qty2)
    }));

    // 3. HPP / Bahan Baku & Operasional dihitung dari akumulasi inputan harian kasir (cashier_daily_reports)

    const mtdTc = parseInt(mtdRow?.mtd_tc || 0, 10) + parseInt(txMtdRow?.tx_mtd_tc || 0, 10);
    const mtdOmzetGross = toNum(mtdRow?.mtd_omzet_gross) + toNum(txMtdRow?.tx_mtd_gross);
    const mtdPb1 = toNum(mtdRow?.mtd_pb1) + toNum(txMtdRow?.tx_mtd_pb1);
    const mtdOmzetNet = toNum(mtdRow?.mtd_omzet_net) + toNum(txMtdRow?.tx_mtd_net);
    const mtdApc = mtdTc > 0 ? Math.round(mtdOmzetNet / mtdTc) : 0;

    const priorMtdTc = parseInt(mtdRow?.prior_cdr_tc || 0, 10) + parseInt(txMtdRow?.tx_prior_tc || 0, 10);
    const priorMtdOmzetGross = toNum(mtdRow?.prior_cdr_omzet_gross) + toNum(txMtdRow?.tx_prior_gross);
    const priorMtdPb1 = toNum(mtdRow?.prior_cdr_pb1) + toNum(txMtdRow?.tx_prior_pb1);
    const priorMtdOmzetNet = toNum(mtdRow?.prior_cdr_omzet_net) + toNum(txMtdRow?.tx_prior_net);

    // Monthulized = TARGET SALES - TOTAL OMZET BERSIH BULAN BERJALAN (Excel: E8 = E7 - E36)
    const monthulizedOmzetNet = resolvedTargetSales > 0 ? Math.round(resolvedTargetSales - mtdOmzetNet) : 0;
    const monthulizedTc = dayOfMonth > 0 ? Math.round((mtdTc / dayOfMonth) * daysInMonth) : 0;
    const projectedOmzetNet = dayOfMonth > 0 ? Math.round((mtdOmzetNet / dayOfMonth) * daysInMonth) : 0;
    const monthulizedApc = monthulizedTc > 0 ? Math.round(projectedOmzetNet / monthulizedTc) : 0;

    return {
      period: { month, year, day_of_month: dayOfMonth, days_in_month: daysInMonth, month_start: monthStart },
      reported_days: parseInt(mtdRow?.reported_days || 0, 10) + parseInt(txMtdRow?.tx_count || 0, 10),
      mtd_tc: mtdTc,
      mtd_apc: mtdApc,
      mtd_omzet_gross: mtdOmzetGross,
      mtd_pb1: mtdPb1,
      mtd_omzet_net: mtdOmzetNet,
      prior_mtd_tc: priorMtdTc,
      prior_mtd_omzet_gross: priorMtdOmzetGross,
      prior_mtd_pb1: priorMtdPb1,
      prior_mtd_omzet_net: priorMtdOmzetNet,
      mtd_cash_omzet: toNum(mtdRow?.mtd_cash_omzet) + txCashOmzet,
      mtd_endorse: toNum(mtdRow?.mtd_endorse),
      mtd_admin_pesanan: toNum(mtdRow?.mtd_admin_pesanan),
      monthulized_omzet_net: monthulizedOmzetNet,
      monthulized_tc: monthulizedTc,
      monthulized_apc: monthulizedApc,
      channel_mtd: mergedChannelMtd,
      sold_items_mtd: soldItemsMtd,
      expenses: {
        hpp_daily: toNum(mtdRow?.daily_hpp_kasir),
        operasional_daily: toNum(mtdRow?.daily_operasional_kasir),
        hpp_mtd: toNum(mtdRow?.mtd_hpp_kasir),
        operasional_mtd: toNum(mtdRow?.mtd_operasional_kasir),
        prior_hpp_mtd: toNum(mtdRow?.prior_mtd_hpp_kasir),
        prior_operasional_mtd: toNum(mtdRow?.prior_mtd_operasional_kasir)
      },
      poultry_mtd: {
        ayam_dioven_ekor: toNum(mtdRow?.mtd_ayam_dioven_ekor),
        ayam_dioven_potong: toNum(mtdRow?.mtd_ayam_dioven_potong),
        ayam_dijual_ekor: toNum(mtdRow?.mtd_ayam_dijual_ekor),
        ayam_dijual_potong: toNum(mtdRow?.mtd_ayam_dijual_potong),
        ayam_reject_ekor: toNum(mtdRow?.mtd_ayam_reject_ekor),
        ayam_reject_potong: toNum(mtdRow?.mtd_ayam_reject_potong),
        kambing_presto_ekor: toNum(mtdRow?.mtd_kambing_presto_ekor),
        kambing_presto_potong: toNum(mtdRow?.mtd_kambing_presto_potong),
        kambing_dijual_ekor: toNum(mtdRow?.mtd_kambing_dijual_ekor),
        kambing_dijual_potong: toNum(mtdRow?.mtd_kambing_dijual_potong),
        kambing_kecil_ekor: toNum(mtdRow?.mtd_kambing_kecil_ekor),
        kambing_kecil_potong: toNum(mtdRow?.mtd_kambing_kecil_potong)
      }
    };
  }

  static async getBranchConfig(branchId, conn = null) {
    const exec = conn ? (sql, p) => conn.execute(sql, p).then(([r]) => r) : query;
    const rows = await exec(
      `SELECT id, name, cashier_order_template, cashier_show_sold_items, cashier_show_pesan_bosgil, cashier_show_offline_sales, cashier_show_hpp, cashier_show_entertain_goods, cashier_show_tc_apc, cashier_show_pb1,
              cashier_default_ongkir_bca_bank_account_id,
              cashier_default_ongkir_bca_c1_bank_account_id,
              cashier_default_ongkir_mandiri_bank_account_id
       FROM branches WHERE id = ? LIMIT 1`,
      [branchId]
    );
    const b = rows[0];
    const validTemplates = new Set(['outlet', 'toko_online']);
    const template = b?.cashier_order_template && validTemplates.has(b.cashier_order_template)
      ? b.cashier_order_template
      : 'outlet';
    return {
      branch_id: Number(branchId),
      branch_name: b?.name || '',
      order_template: template,
      show_sold_items: b?.cashier_show_sold_items !== undefined ? Boolean(b.cashier_show_sold_items) : true,
      show_pesan_bosgil: b?.cashier_show_pesan_bosgil !== undefined ? Boolean(b.cashier_show_pesan_bosgil) : true,
      show_offline_sales: b?.cashier_show_offline_sales !== undefined ? Boolean(b.cashier_show_offline_sales) : false,
      show_hpp: b?.cashier_show_hpp !== undefined ? Boolean(b.cashier_show_hpp) : true,
      show_entertain_goods: b?.cashier_show_entertain_goods !== undefined ? Boolean(b.cashier_show_entertain_goods) : true,
      show_tc_apc: b?.cashier_show_tc_apc !== undefined ? Boolean(b.cashier_show_tc_apc) : true,
      show_pb1: b?.cashier_show_pb1 !== undefined ? Boolean(b.cashier_show_pb1) : true,
      default_admin_ongkir_bca_bank_account_id: b?.cashier_default_ongkir_bca_bank_account_id
        ? Number(b.cashier_default_ongkir_bca_bank_account_id)
        : null,
      default_admin_ongkir_bca_c1_bank_account_id: b?.cashier_default_ongkir_bca_c1_bank_account_id
        ? Number(b.cashier_default_ongkir_bca_c1_bank_account_id)
        : null,
      default_admin_ongkir_mandiri_bank_account_id: b?.cashier_default_ongkir_mandiri_bank_account_id
        ? Number(b.cashier_default_ongkir_mandiri_bank_account_id)
        : null
    };
  }

  static async updateBranchConfig(branchId, {
    order_template,
    show_sold_items,
    show_pesan_bosgil,
    show_offline_sales,
    show_hpp,
    show_entertain_goods,
    show_tc_apc,
    show_pb1,
    default_admin_ongkir_bca_bank_account_id,
    default_admin_ongkir_bca_c1_bank_account_id,
    default_admin_ongkir_mandiri_bank_account_id
  }) {
    const validTemplates = ['outlet', 'toko_online'];
    const updates = [];
    const params = [];

    if (order_template !== undefined) {
      if (!validTemplates.includes(order_template)) {
        const err = new Error('Template laporan tidak valid');
        err.statusCode = 400;
        throw err;
      }
      updates.push('cashier_order_template = ?');
      params.push(order_template);
    }
    if (show_sold_items !== undefined) {
      updates.push('cashier_show_sold_items = ?');
      params.push(show_sold_items ? 1 : 0);
    }
    if (show_pesan_bosgil !== undefined) {
      updates.push('cashier_show_pesan_bosgil = ?');
      params.push(show_pesan_bosgil ? 1 : 0);
    }
    if (show_offline_sales !== undefined) {
      updates.push('cashier_show_offline_sales = ?');
      params.push(show_offline_sales ? 1 : 0);
    }
    if (show_hpp !== undefined) {
      updates.push('cashier_show_hpp = ?');
      params.push(show_hpp ? 1 : 0);
    }
    if (show_entertain_goods !== undefined) {
      updates.push('cashier_show_entertain_goods = ?');
      params.push(show_entertain_goods ? 1 : 0);
    }
    if (show_tc_apc !== undefined) {
      updates.push('cashier_show_tc_apc = ?');
      params.push(show_tc_apc ? 1 : 0);
    }
    if (show_pb1 !== undefined) {
      updates.push('cashier_show_pb1 = ?');
      params.push(show_pb1 ? 1 : 0);
    }
    if (default_admin_ongkir_bca_bank_account_id !== undefined) {
      const resolvedId = await resolveAdminOngkirBankAccountId(null, branchId, default_admin_ongkir_bca_bank_account_id);
      updates.push('cashier_default_ongkir_bca_bank_account_id = ?');
      params.push(resolvedId);
    }
    if (default_admin_ongkir_bca_c1_bank_account_id !== undefined) {
      const resolvedId = await resolveAdminOngkirBankAccountId(null, branchId, default_admin_ongkir_bca_c1_bank_account_id);
      updates.push('cashier_default_ongkir_bca_c1_bank_account_id = ?');
      params.push(resolvedId);
    }
    if (default_admin_ongkir_mandiri_bank_account_id !== undefined) {
      const resolvedId = await resolveAdminOngkirBankAccountId(null, branchId, default_admin_ongkir_mandiri_bank_account_id);
      updates.push('cashier_default_ongkir_mandiri_bank_account_id = ?');
      params.push(resolvedId);
    }

    if (updates.length > 0) {
      params.push(branchId);
      await query(`UPDATE branches SET ${updates.join(', ')} WHERE id = ?`, params);
    }

    return await this.getBranchConfig(branchId);
  }

  static async ensureBranchSoldItems(branchId, conn = null) {
    const exec = conn ? (sql, p) => conn.execute(sql, p).then(([r]) => r) : query;
    let rows = await exec(
      `SELECT id, branch_id, name, unit1_label, unit2_label, input_type, legacy_key, sort_order, is_active
       FROM cashier_sold_items
       WHERE branch_id = ?
       ORDER BY sort_order ASC, id ASC`,
      [branchId]
    );
    if (rows.length === 0) {
      for (const def of DEFAULT_SOLD_ITEMS) {
        await exec(
          `INSERT INTO cashier_sold_items (branch_id, name, unit1_label, unit2_label, legacy_key, sort_order, is_active)
           VALUES (?, ?, ?, ?, ?, ?, 1)`,
          [branchId, def.name, def.unit1_label, def.unit2_label, def.legacy_key, def.sort_order]
        );
      }
      rows = await exec(
        `SELECT id, branch_id, name, unit1_label, unit2_label, input_type, legacy_key, sort_order, is_active
         FROM cashier_sold_items
         WHERE branch_id = ?
         ORDER BY sort_order ASC, id ASC`,
        [branchId]
      );
    }
    return rows.map((r) => ({
      id: Number(r.id),
      branch_id: Number(r.branch_id),
      name: r.name,
      unit1_label: r.unit1_label || 'Ekor',
      unit2_label: r.unit2_label ?? null,
      input_type: normalizeSoldInputType(r.input_type),
      legacy_key: r.legacy_key || null,
      sort_order: Number(r.sort_order || 0),
      is_active: Boolean(r.is_active)
    }));
  }

  static async getSoldItemMasters(branchId, { includeInactive = true } = {}) {
    const items = await this.ensureBranchSoldItems(branchId);
    return includeInactive ? items : items.filter((i) => i.is_active);
  }

  static async createSoldItemMaster({ branchId, name, unit1_label, unit2_label, input_type }) {
    const trimmedName = String(name || '').trim();
    if (!trimmedName) {
      const err = new Error('Nama item wajib diisi.');
      err.statusCode = 400;
      throw err;
    }
    const nextInputType = normalizeSoldInputType(input_type);
    const u1 = String(unit1_label || '').trim() || 'Ekor';
    const u2Raw = unit2_label !== undefined && unit2_label !== null ? String(unit2_label).trim() : '';
    const u2 = u2Raw ? u2Raw : null;

    await this.ensureBranchSoldItems(branchId);
    const [maxRow] = await query(
      `SELECT COALESCE(MAX(sort_order), 0) as max_order FROM cashier_sold_items WHERE branch_id = ?`,
      [branchId]
    );
    const nextOrder = Number(maxRow?.max_order || 0) + 1;

    const res = await query(
      `INSERT INTO cashier_sold_items (branch_id, name, unit1_label, unit2_label, input_type, sort_order, is_active)
       VALUES (?, ?, ?, ?, ?, ?, 1)`,
      [branchId, trimmedName, u1, u2, nextInputType, nextOrder]
    );
    const [created] = await query(
      `SELECT id, branch_id, name, unit1_label, unit2_label, input_type, legacy_key, sort_order, is_active
       FROM cashier_sold_items WHERE id = ? LIMIT 1`,
      [res.insertId]
    );
    return {
      ...created,
      id: Number(created.id),
      branch_id: Number(created.branch_id),
      input_type: normalizeSoldInputType(created.input_type),
      sort_order: Number(created.sort_order || 0),
      is_active: Boolean(created.is_active)
    };
  }

  static async updateSoldItemMaster({ branchId, itemId, name, unit1_label, unit2_label, input_type, is_active }) {
    const existingRows = await query(
      `SELECT * FROM cashier_sold_items WHERE id = ? AND branch_id = ? LIMIT 1`,
      [itemId, branchId]
    );
    if (!existingRows || existingRows.length === 0) {
      const err = new Error('Item terjual tidak ditemukan.');
      err.statusCode = 404;
      throw err;
    }
    const existing = existingRows[0];
    const nextName = name !== undefined ? String(name).trim() : existing.name;
    if (!nextName) {
      const err = new Error('Nama item wajib diisi.');
      err.statusCode = 400;
      throw err;
    }
    const nextU1 =
      unit1_label !== undefined ? (String(unit1_label).trim() || 'Qty') : existing.unit1_label;
    const nextU2 =
      unit2_label !== undefined
        ? (unit2_label !== null && String(unit2_label).trim() ? String(unit2_label).trim() : null)
        : existing.unit2_label;
    const nextInputType =
      input_type !== undefined
        ? normalizeSoldInputType(input_type)
        : normalizeSoldInputType(existing.input_type);
    const nextActive = is_active !== undefined ? (is_active ? 1 : 0) : existing.is_active;

    await query(
      `UPDATE cashier_sold_items
       SET name = ?, unit1_label = ?, unit2_label = ?, input_type = ?, is_active = ?
       WHERE id = ? AND branch_id = ?`,
      [nextName, nextU1, nextU2, nextInputType, nextActive, itemId, branchId]
    );
    const [updated] = await query(
      `SELECT id, branch_id, name, unit1_label, unit2_label, input_type, legacy_key, sort_order, is_active
       FROM cashier_sold_items WHERE id = ? LIMIT 1`,
      [itemId]
    );
    return {
      ...updated,
      id: Number(updated.id),
      branch_id: Number(updated.branch_id),
      input_type: normalizeSoldInputType(updated.input_type),
      sort_order: Number(updated.sort_order || 0),
      is_active: Boolean(updated.is_active)
    };
  }

  static async reorderSoldItemMasters({ branchId, orderedIds }) {
    if (!Array.isArray(orderedIds) || orderedIds.length === 0) {
      const err = new Error('Daftar urutan item tidak valid.');
      err.statusCode = 400;
      throw err;
    }
    await dbTransaction(async (conn) => {
      for (let idx = 0; idx < orderedIds.length; idx++) {
        const id = parseInt(orderedIds[idx], 10);
        if (!Number.isFinite(id)) continue;
        await conn.execute(
          `UPDATE cashier_sold_items SET sort_order = ? WHERE id = ? AND branch_id = ?`,
          [idx + 1, id, branchId]
        );
      }
    });
    return this.getSoldItemMasters(branchId, { includeInactive: true });
  }

  static async deleteSoldItemMaster({ branchId, itemId }) {
    const existingRows = await query(
      `SELECT id, name FROM cashier_sold_items WHERE id = ? AND branch_id = ? LIMIT 1`,
      [itemId, branchId]
    );
    if (!existingRows || existingRows.length === 0) {
      const err = new Error('Item terjual tidak ditemukan.');
      err.statusCode = 404;
      throw err;
    }
    const [usageRow] = await query(
      `SELECT COUNT(*) as cnt
       FROM cashier_report_sold_items
       WHERE sold_item_id = ? AND (qty1 > 0 OR qty2 > 0)`,
      [itemId]
    );
    if (Number(usageRow?.cnt || 0) > 0) {
      const err = new Error(
        `Item "${existingRows[0].name}" sudah pernah tercatat pada laporan harian kasir. Nonaktifkan saja agar data historis & MTD tetap terjaga.`
      );
      err.statusCode = 400;
      throw err;
    }
    await query(`DELETE FROM cashier_report_sold_items WHERE sold_item_id = ?`, [itemId]);
    await query(`DELETE FROM cashier_sold_items WHERE id = ? AND branch_id = ?`, [itemId, branchId]);
    return { deleted: true };
  }

  static async getReportSnapshotById(reportId, conn = null) {
    if (!conn) {
      await ensureOrderPaymentMethodColumns();
      await ensurePiutangDetailIdColumn();
    }
    const exec = conn ? (sql, p) => conn.execute(sql, p).then(([r]) => r) : query;

    const reports = await exec(
      `SELECT cdr.*, COALESCE(u.name, u.email) as submitted_by_name, u.role as submitted_by_role,
              COALESCE(ul.name, ul.email) as locked_by_name,
              t.amount as synced_transaction_amount, t.status_deleted as synced_transaction_deleted,
              t.lampiran as synced_transaction_lampiran
       FROM cashier_daily_reports cdr
       LEFT JOIN users u ON cdr.submitted_by = u.id
       LEFT JOIN users ul ON cdr.locked_by = ul.id
       LEFT JOIN transactions t ON cdr.omzet_transaction_id = t.id
       WHERE cdr.id = ?
       LIMIT 1`,
      [reportId]
    );
    if (!reports || reports.length === 0) return null;

    const r = reports[0];
    const reportSalesLampiran = parseLampiranArray(r.omzet_sales_lampiran);
    const syncedTxLampiran = parseLampiranArray(r.synced_transaction_lampiran);
    const numericHeader = {
      ...r,
      is_locked: Boolean(r.is_locked),
      locked_by: r.locked_by ? Number(r.locked_by) : null,
      locked_by_name: r.locked_by_name || null,
      locked_at: r.locked_at || null,
      total_customer: parseInt(r.total_customer || 0, 10),
      apc: toNum(r.apc),
      omzet_gross: toNum(r.omzet_gross),
      pb1_amount: toNum(r.pb1_amount),
      pb1_notes: r.pb1_notes || '',
      pb1_app_amount: toNullableNum(r.pb1_app_amount),
      omzet_net: toNum(r.omzet_net),
      omzet_sales_app: toNullableNum(r.omzet_sales_app),
      omzet_sales_cashier: toNullableNum(r.omzet_sales_cashier),
      omzet_sales_notes: r.omzet_sales_notes || '',
      omzet_sales_lampiran: reportSalesLampiran.length > 0 ? reportSalesLampiran : syncedTxLampiran,
      cash_omzet: toNum(r.cash_omzet),
      cash_shift1: toNum(r.cash_shift1),
      cash_shift2: toNum(r.cash_shift2),
      endorse_entertaint_total: toNum(r.endorse_entertaint_total),
      admin_pesanan_total: toNum(r.admin_pesanan_total),
      admin_ongkir_bca_bank_account_id: r.admin_ongkir_bca_bank_account_id
        ? Number(r.admin_ongkir_bca_bank_account_id)
        : null,
      admin_ongkir_bca_c1_bank_account_id: r.admin_ongkir_bca_c1_bank_account_id
        ? Number(r.admin_ongkir_bca_c1_bank_account_id)
        : null,
      admin_ongkir_mandiri_bank_account_id: r.admin_ongkir_mandiri_bank_account_id
        ? Number(r.admin_ongkir_mandiri_bank_account_id)
        : null,
      hpp_daily_override: toNullableNum(r.hpp_daily_override),
      operasional_daily_override: toNullableNum(r.operasional_daily_override),
      ayam_dioven_ekor: toNum(r.ayam_dioven_ekor),
      ayam_dioven_potong: toNum(r.ayam_dioven_potong),
      ayam_dijual_ekor: toNum(r.ayam_dijual_ekor),
      ayam_dijual_potong: toNum(r.ayam_dijual_potong),
      ayam_reject_ekor: toNum(r.ayam_reject_ekor),
      ayam_reject_potong: toNum(r.ayam_reject_potong),
      kambing_presto_ekor: toNum(r.kambing_presto_ekor),
      kambing_presto_potong: toNum(r.kambing_presto_potong),
      kambing_dijual_ekor: toNum(r.kambing_dijual_ekor),
      kambing_dijual_potong: toNum(r.kambing_dijual_potong),
      kambing_kecil_ekor: toNum(r.kambing_kecil_ekor),
      kambing_kecil_potong: toNum(r.kambing_kecil_potong),
      auto_sync_omzet: Boolean(r.auto_sync_omzet)
    };

    const omzetItems = await exec(
      `SELECT croi.*, pm.name as payment_method_name, pm.is_active as pm_is_active, pm.parent_id as parent_id, pm.sort_order as pm_sort_order,
              COALESCE(ba.name, ba_def.name) as bank_account_name
       FROM cashier_report_omzet_items croi
       LEFT JOIN payment_methods pm ON croi.payment_method_id = pm.id
       LEFT JOIN bank_accounts ba ON croi.bank_account_id = ba.id
       LEFT JOIN bank_accounts ba_def ON pm.default_bank_account_id = ba_def.id
       WHERE croi.report_id = ?
       ORDER BY COALESCE(pm.sort_order, 999999) ASC, croi.sort_order ASC, croi.id ASC`,
      [reportId]
    );

    let salesChannelItems = await exec(
      `SELECT crsc.*, sc.name as master_sales_channel_name, pm.name as master_payment_method_name
       FROM cashier_report_sales_channels crsc
       LEFT JOIN sales_channels sc ON crsc.sales_channel_id = sc.id
       LEFT JOIN payment_methods pm ON crsc.payment_method_id = pm.id
       WHERE crsc.report_id = ?
       ORDER BY crsc.sort_order ASC, crsc.id ASC`,
      [reportId]
    );

    if (salesChannelItems.length === 0 && r.omzet_transaction_id) {
      const txScRows = await exec(
        `SELECT tsc.id, tsc.sales_channel_id, tsc.payment_method_id, tsc.amount, tsc.pb1_amount,
                sc.name as master_sales_channel_name, pm.name as master_payment_method_name
         FROM transaction_sales_channels tsc
         LEFT JOIN sales_channels sc ON tsc.sales_channel_id = sc.id
         LEFT JOIN payment_methods pm ON tsc.payment_method_id = pm.id
         WHERE tsc.transaction_id = ?
         ORDER BY tsc.id ASC`,
        [r.omzet_transaction_id]
      );
      salesChannelItems = txScRows.map((row, idx) => ({
        id: row.id,
        report_id: r.id,
        sales_channel_id: row.sales_channel_id,
        sales_channel_name: row.master_sales_channel_name || '',
        master_sales_channel_name: row.master_sales_channel_name || '',
        payment_method_id: row.payment_method_id,
        payment_method_name: row.master_payment_method_name || '',
        master_payment_method_name: row.master_payment_method_name || '',
        omzet_item_index: null,
        amount: row.amount,
        pb1_amount: row.pb1_amount,
        sort_order: idx
      }));
    }

    const entertainments = await exec(
      `SELECT * FROM cashier_report_entertainments WHERE report_id = ? ORDER BY sort_order ASC, id ASC`,
      [reportId]
    );

    const goodsReceipts = await exec(
      `SELECT * FROM cashier_report_goods_receipts WHERE report_id = ? ORDER BY sort_order ASC, id ASC`,
      [reportId]
    );

    const orders = await exec(
      `SELECT cro.*,
              ba.name as bank_account_name,
              ba_set.name as settlement_bank_account_name,
              pm_dp.name as dp_payment_method_name,
              pm_set.name as settlement_payment_method_name,
              COALESCE(uv.name, uv.email) as verified_by_name
       FROM cashier_report_orders cro
       LEFT JOIN bank_accounts ba ON cro.bank_account_id = ba.id
       LEFT JOIN bank_accounts ba_set ON cro.settlement_bank_account_id = ba_set.id
       LEFT JOIN payment_methods pm_dp ON cro.dp_payment_method_id = pm_dp.id
       LEFT JOIN payment_methods pm_set ON cro.settlement_payment_method_id = pm_set.id
       LEFT JOIN users uv ON cro.verified_by = uv.id
      WHERE cro.report_id = ?
      ORDER BY cro.sort_order ASC, cro.id ASC`,
      [reportId]
    );

    // Tandai admin order yang sudah punya pasangan DP deposit (ongkirnya sudah masuk lewat DP).
    const linkedDpAdminRows = await exec(
      `SELECT cro.id AS admin_order_id
       FROM cashier_report_orders cro
       JOIN cashier_daily_reports cdr ON cdr.id = cro.report_id
       WHERE cro.report_id = ?
         AND cro.order_section = 'admin_pesanan'
         AND EXISTS (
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
         )`,
      [reportId]
    );
    const linkedDpAdminIds = new Set(
      (linkedDpAdminRows || []).map((row) => Number(row.admin_order_id))
    );

    const parseExtraData = (raw) => {
      if (!raw) return null;
      if (typeof raw === 'object') return raw;
      try {
        const parsed = JSON.parse(raw);
        return parsed && typeof parsed === 'object' ? parsed : null;
      } catch {
        return null;
      }
    };

    const formatOrderRow = (o) => {
      const extra = parseExtraData(o.extra_data) || {};
      const accountHolderName = extra.account_holder_name ? String(extra.account_holder_name).trim() : '';
      return {
        ...o,
        dp_payment_method_id: o.dp_payment_method_id ? Number(o.dp_payment_method_id) : null,
        dp_payment_method_name: o.dp_payment_method_name || null,
        dp_channel: o.dp_payment_method_name || o.dp_channel || '',
        bank_account_id: o.bank_account_id ? Number(o.bank_account_id) : null,
        bank_account_name: o.bank_account_name || null,
        settlement_payment_method_id: o.settlement_payment_method_id ? Number(o.settlement_payment_method_id) : null,
        settlement_payment_method_name: o.settlement_payment_method_name || null,
        settlement_channel: o.settlement_payment_method_name || o.settlement_channel || '',
        settlement_bank_account_id: o.settlement_bank_account_id ? Number(o.settlement_bank_account_id) : null,
        settlement_bank_account_name: o.settlement_bank_account_name || null,
        product_total_amount: toNum(o.product_total_amount),
        tf_bca_amount: toNum(o.tf_bca_amount),
        tf_mandiri_amount: toNum(o.tf_mandiri_amount),
        dp_amount: toNum(o.dp_amount),
        settlement_amount: toNum(o.settlement_amount),
        ongkir_bca_amount: toNum(o.ongkir_bca_amount),
        ongkir_mandiri_amount: toNum(o.ongkir_mandiri_amount),
        ongkir_amount: toNum(o.ongkir_amount),
        total_amount: toNum(o.total_amount),
        account_holder_name: accountHolderName,
        extra_data: {
          ...extra,
          tf_bca_c1_amount: toNum(extra.tf_bca_c1_amount),
          item_name: extra.item_name ? String(extra.item_name) : '',
          order_channel: extra.order_channel ? String(extra.order_channel) : '',
          account_holder_name: accountHolderName
        },
        is_verified: Boolean(o.is_verified),
        verified_by: o.verified_by ? Number(o.verified_by) : null,
        verified_by_name: o.verified_by_name || null,
        verified_at: o.verified_at || null,
        has_linked_dp_deposit: linkedDpAdminIds.has(Number(o.id))
      };
    };

    const notes = await exec(
      `SELECT * FROM cashier_report_notes WHERE report_id = ? ORDER BY created_at ASC, id ASC`,
      [reportId]
    );

    const piutangRows = await exec(
      `SELECT crpi.*,
              mp.nama as mitra_nama,
              c.name as category_name,
              ba.name as bank_account_name,
              COALESCE(uv.name, uv.email) as verified_by_name,
              t.id as live_tx_id,
              t.paid_amount as live_paid_amount,
              t.remaining_debt as live_remaining_debt,
              t.external_reference_id as live_tx_ext_ref,
              tmd.id as live_tmd_id,
              tmd.paid_amount as live_tmd_paid_amount,
              tmd.remaining_debt as live_tmd_remaining_debt
       FROM cashier_report_piutang_items crpi
       LEFT JOIN mitra_piutang mp ON crpi.mitra_piutang_id = mp.id
       LEFT JOIN categories c ON crpi.category_id = c.id
       LEFT JOIN bank_accounts ba ON crpi.bank_account_id = ba.id
       LEFT JOIN users uv ON crpi.verified_by = uv.id
       LEFT JOIN transactions t ON crpi.transaction_id = t.id AND t.status_deleted = false
       LEFT JOIN transaction_mitra_details tmd ON crpi.transaction_mitra_detail_id = tmd.id
       WHERE crpi.report_id = ?
       ORDER BY crpi.id ASC`,
      [reportId]
    );

    const refundRows = await exec(
      `SELECT crr.*,
              DATE_FORMAT(crr.refund_date, '%Y-%m-%d') as refund_date_str,
              pm.name as payment_method_name,
              ba.name as bank_account_name,
              COALESCE(uv.name, uv.email) as verified_by_name
       FROM cashier_report_refunds crr
       LEFT JOIN payment_methods pm ON crr.payment_method_id = pm.id
       LEFT JOIN bank_accounts ba ON crr.bank_account_id = ba.id
       LEFT JOIN users uv ON crr.verified_by = uv.id
       WHERE crr.report_id = ?
       ORDER BY crr.sort_order ASC, crr.id ASC`,
      [reportId]
    );

    const logs = await exec(
      `SELECT * FROM cashier_report_logs WHERE report_id = ? ORDER BY created_at DESC, id DESC LIMIT 100`,
      [reportId]
    );

    const soldItemsRows = await exec(
      `SELECT crsi.*,
              COALESCE(csi.name, crsi.item_name) as resolved_name,
              COALESCE(csi.unit1_label, crsi.unit1_label, 'Ekor') as resolved_unit1,
              COALESCE(csi.unit2_label, crsi.unit2_label) as resolved_unit2,
              COALESCE(csi.input_type, 'number') as resolved_input_type,
              csi.legacy_key as legacy_key,
              COALESCE(csi.sort_order, crsi.sort_order, 0) as resolved_sort_order
       FROM cashier_report_sold_items crsi
       LEFT JOIN cashier_sold_items csi ON crsi.sold_item_id = csi.id
       WHERE crsi.report_id = ?
       ORDER BY COALESCE(csi.sort_order, crsi.sort_order, 999999) ASC, crsi.id ASC`,
      [reportId]
    );

    const formattedSoldItems = soldItemsRows.map((s) => ({
      id: s.id,
      report_id: s.report_id,
      sold_item_id: s.sold_item_id ? Number(s.sold_item_id) : null,
      item_name: s.resolved_name || s.item_name || '',
      unit1_label: s.resolved_unit1 || s.unit1_label || 'Ekor',
      unit2_label: s.resolved_unit2 ?? s.unit2_label ?? null,
      input_type: normalizeSoldInputType(s.resolved_input_type),
      legacy_key: s.legacy_key || null,
      qty1: toNum(s.qty1),
      qty2: toNum(s.qty2),
      text_value: s.text_value ?? null,
      text_value_2: s.text_value_2 ?? null,
      sort_order: Number(s.resolved_sort_order || s.sort_order || 0)
    }));

    return {
      report: numericHeader,
      omzet_items: omzetItems.map((i) => ({
        ...i,
        channel_name: i.payment_method_name || i.channel_name,
        payment_method_name: i.payment_method_name || i.channel_name,
        payment_method_is_active:
          i.pm_is_active !== null && i.pm_is_active !== undefined ? Boolean(i.pm_is_active) : true,
        amount_app: toNum(i.amount_app),
        amount_cashier: toNum(i.amount_cashier),
        pb1_amount: toNum(i.pb1_amount),
        is_taxable: Boolean(i.is_taxable),
        lampiran: parseLampiranArray(i.lampiran)
      })),
      sales_channel_items: salesChannelItems.map((sc) => ({
        id: sc.id,
        report_id: sc.report_id,
        sales_channel_id: sc.sales_channel_id ? Number(sc.sales_channel_id) : null,
        sales_channel_name: sc.master_sales_channel_name || sc.sales_channel_name || '',
        payment_method_id: sc.payment_method_id ? Number(sc.payment_method_id) : null,
        payment_method_name: sc.master_payment_method_name || sc.payment_method_name || '',
        omzet_item_index:
          sc.omzet_item_index !== null && sc.omzet_item_index !== undefined
            ? Number(sc.omzet_item_index)
            : null,
        amount: toNum(sc.amount),
        pb1_amount: sc.pb1_amount !== null && sc.pb1_amount !== undefined ? toNum(sc.pb1_amount) : null,
        sort_order: sc.sort_order
      })),
      sold_items: formattedSoldItems,
      entertainments: entertainments.map((e) => ({
        ...e,
        total_price: toNum(e.total_price)
      })),
      manual_goods_receipts: parseJsonArraySafe(r.manual_goods_receipts),
      goods_receipts: goodsReceipts.map((g) => ({
        ...g,
        qty: toNum(g.qty)
      })),
      dp_orders: orders
        .filter((o) => o.order_section === 'dp_deposit')
        .map(formatOrderRow),
      admin_orders: orders
        .filter((o) => o.order_section === 'admin_pesanan')
        .map(formatOrderRow),
      offline_orders: orders
        .filter((o) => o.order_section === 'offline_sales')
        .map(formatOrderRow),
      refund_items: (refundRows || []).map((rf) => ({
        id: Number(rf.id),
        report_id: Number(rf.report_id),
        customer_name: rf.customer_name || '',
        account_holder_name: rf.account_holder_name || '',
        refund_date: rf.refund_date_str || sanitizeDateOnly(rf.refund_date) || '',
        refund_amount: toNum(rf.refund_amount),
        payment_method_id: rf.payment_method_id ? Number(rf.payment_method_id) : null,
        payment_method_name: rf.payment_method_name || null,
        payment_channel: rf.payment_method_name || rf.payment_channel || '',
        bank_account_id: rf.bank_account_id ? Number(rf.bank_account_id) : null,
        bank_account_name: rf.bank_account_name || null,
        refund_status: ['belum_refund', 'proses', 'sudah_refund'].includes(rf.refund_status)
          ? rf.refund_status
          : 'sudah_refund',
        notes: rf.notes || '',
        is_verified: Boolean(rf.is_verified),
        verified_by: rf.verified_by ? Number(rf.verified_by) : null,
        verified_by_name: rf.verified_by_name || null,
        verified_at: rf.verified_at || null,
        sort_order: Number(rf.sort_order || 0)
      })),
      piutang_items: piutangRows.map((p) => {
        const amt = toNum(p.amount);
        const isLegacyStandaloneTx =
          Boolean(p.live_tx_id) &&
          !p.live_tmd_id &&
          String(p.live_tx_ext_ref || '') === `cashier_report_piutang_${p.id}`;
        const paid =
          p.live_tmd_id && p.live_tmd_paid_amount !== null && p.live_tmd_paid_amount !== undefined
            ? toNum(p.live_tmd_paid_amount)
            : isLegacyStandaloneTx && p.live_paid_amount !== null && p.live_paid_amount !== undefined
              ? toNum(p.live_paid_amount)
              : toNum(p.paid_amount);
        const remaining =
          p.live_tmd_id && p.live_tmd_remaining_debt !== null && p.live_tmd_remaining_debt !== undefined
            ? toNum(p.live_tmd_remaining_debt)
            : isLegacyStandaloneTx && p.live_remaining_debt !== null && p.live_remaining_debt !== undefined
              ? toNum(p.live_remaining_debt)
              : Math.max(0, round2(amt - paid));
        return {
          id: Number(p.id),
          report_id: Number(p.report_id),
          branch_id: Number(p.branch_id),
          mitra_piutang_id: Number(p.mitra_piutang_id),
          mitra_nama: p.mitra_nama || '-',
          category_id: p.category_id ? Number(p.category_id) : null,
          category_name: p.category_name || '',
          bank_account_id: p.bank_account_id ? Number(p.bank_account_id) : null,
          bank_account_name: p.bank_account_name || null,
          transaction_id: p.live_tx_id ? Number(p.live_tx_id) : (p.transaction_id ? Number(p.transaction_id) : null),
          transaction_mitra_detail_id: p.transaction_mitra_detail_id ? Number(p.transaction_mitra_detail_id) : null,
          amount: amt,
          paid_amount: paid,
          remaining_debt: remaining,
          notes: p.notes || '',
          is_verified: Boolean(p.is_verified),
          verified_by: p.verified_by ? Number(p.verified_by) : null,
          verified_by_name: p.verified_by_name || null,
          verified_at: p.verified_at || null,
          created_at: p.created_at || null
        };
      }),
      notes: notes.map((n) => ({
        ...n,
        attachments: parseJsonArraySafe(n.attachments),
        is_resolved: Boolean(n.is_resolved)
      })),
      logs: logs.map((l) => ({
        ...l,
        changes: typeof l.changes === 'string' ? JSON.parse(l.changes || '[]') : (l.changes || [])
      }))
    };
  }

  static async getLegacyOmzetSnapshot(branchId, dateStr) {
    const txRows = await query(
      `SELECT t.id, t.user_id, t.amount, t.total_customer, t.apc, t.pb1, t.note, t.lampiran, t.created_at, t.updated_at,
              COALESCE(u.name, u.email) as user_name
       FROM transactions t
       LEFT JOIN categories c ON t.category_id = c.id
       LEFT JOIN users u ON t.user_id = u.id
       WHERE t.branch_id = ?
         AND t.type = 'income'
         AND t.status_deleted = false
         AND (t.is_draft = false OR t.is_draft IS NULL)
         AND t.is_umum = 1
         AND LOWER(COALESCE(c.name, '')) LIKE '%omzet%'
         AND DATE(t.transaction_date) = ?
       ORDER BY t.id ASC`,
      [branchId, dateStr]
    );

    if (!txRows || txRows.length === 0) {
      return null;
    }

    const txIds = txRows.map((t) => Number(t.id)).filter(Boolean);
    const placeholders = txIds.map(() => '?').join(', ');
    const detailRows = txIds.length > 0
      ? await query(
          `SELECT tid.payment_method_id, tid.bank_account_id, tid.amount_app, tid.amount_cashier, tid.pb1_amount, tid.lampiran,
                  pm.name as payment_method_name, pm.parent_id, pm.is_taxable, ba.name as bank_account_name
           FROM transaction_income_details tid
           LEFT JOIN payment_methods pm ON tid.payment_method_id = pm.id
           LEFT JOIN bank_accounts ba ON tid.bank_account_id = ba.id
           WHERE tid.transaction_id IN (${placeholders})
           ORDER BY tid.id ASC`,
          txIds
        )
      : [];

    const itemMap = new Map();
    for (const d of detailRows) {
      const pmId = d.payment_method_id ? Number(d.payment_method_id) : null;
      const channelName = d.payment_method_name || 'Lainnya';
      const key = pmId ? `id:${pmId}` : `name:${channelName.toLowerCase().trim()}`;
      const appAmt = toNum(d.amount_app);
      const cashierAmt = toNum(d.amount_cashier);
      const pb1Amt = toNum(d.pb1_amount);
      const rowLampiran = parseLampiranArray(d.lampiran);

      const existing = itemMap.get(key);
      if (existing) {
        existing.amount_app = round2(existing.amount_app + appAmt);
        existing.amount_cashier = round2(existing.amount_cashier + cashierAmt);
        existing.pb1_amount = round2(existing.pb1_amount + pb1Amt);
        if (rowLampiran.length > 0) {
          existing.lampiran = Array.from(new Set([...(existing.lampiran || []), ...rowLampiran]));
        }
      } else {
        itemMap.set(key, {
          payment_method_id: pmId,
          parent_id: d.parent_id ? Number(d.parent_id) : null,
          payment_method_name: d.payment_method_name || undefined,
          channel_name: channelName,
          bank_account_id: d.bank_account_id ? Number(d.bank_account_id) : null,
          bank_account_name: d.bank_account_name || undefined,
          amount_app: appAmt,
          amount_cashier: cashierAmt,
          is_taxable: Boolean(d.is_taxable),
          pb1_amount: pb1Amt,
          sort_order: itemMap.size,
          notes: '',
          lampiran: rowLampiran
        });
      }
    }

    const legacyScRows = txIds.length > 0
      ? await query(
          `SELECT tsc.sales_channel_id, tsc.payment_method_id, tsc.amount, tsc.pb1_amount,
                  sc.name as sales_channel_name, pm.name as payment_method_name
           FROM transaction_sales_channels tsc
           LEFT JOIN sales_channels sc ON tsc.sales_channel_id = sc.id
           LEFT JOIN payment_methods pm ON tsc.payment_method_id = pm.id
           WHERE tsc.transaction_id IN (${placeholders})
           ORDER BY tsc.id ASC`,
          txIds
        )
      : [];

    const omzetItems = Array.from(itemMap.values());
    const legacySalesChannelItems = legacyScRows.map((row, idx) => ({
      sales_channel_id: row.sales_channel_id ? Number(row.sales_channel_id) : null,
      sales_channel_name: row.sales_channel_name || '',
      payment_method_id: row.payment_method_id ? Number(row.payment_method_id) : null,
      payment_method_name: row.payment_method_name || '',
      omzet_item_index: null,
      amount: toNum(row.amount),
      pb1_amount: row.pb1_amount !== null && row.pb1_amount !== undefined ? toNum(row.pb1_amount) : null,
      sort_order: idx
    }));
    const omzetGross = round2(txRows.reduce((s, t) => s + toNum(t.amount), 0));
    const detailPb1Sum = round2(omzetItems.reduce((s, i) => s + toNum(i.pb1_amount), 0));
    const pb1Amount = round2(
      txRows.reduce((s, t) => s + (t.pb1 !== null && t.pb1 !== undefined ? toNum(t.pb1) : 0), 0)
    ) || detailPb1Sum;
    const omzetNet = Math.max(0, round2(omzetGross - pb1Amount));
    const totalCustomer = txRows.reduce((s, t) => s + parseInt(t.total_customer || 0, 10), 0);
    const apc =
      txRows.length === 1 && toNum(txRows[0].apc) > 0
        ? toNum(txRows[0].apc)
        : (totalCustomer > 0 ? Math.round(omzetNet / totalCustomer) : 0);
    const totalAppSum = round2(omzetItems.reduce((s, i) => s + toNum(i.amount_app), 0));
    const cashOmzet = round2(
      omzetItems
        .filter((i) => {
          const lower = String(i.channel_name || '').toLowerCase();
          return lower.includes('cash') || lower.includes('tunai');
        })
        .reduce((s, i) => s + (toNum(i.amount_cashier) > 0 ? toNum(i.amount_cashier) : toNum(i.amount_app)), 0)
    );
    const combinedNotes = txRows.map((t) => t.note).filter(Boolean).join('; ');

    return {
      report: {
        id: 0,
        branch_id: Number(branchId),
        report_date: dateStr,
        created_by_names: txRows[0].user_name || null,
        submitted_by: txRows[0].user_id || null,
        submitted_by_name: txRows[0].user_name || null,
        submitted_by_role: null,
        status: 'submitted',
        is_locked: false,
        locked_by: null,
        locked_by_name: null,
        locked_at: null,
        is_legacy_transaction: true,
        tx_count: txRows.length,
        total_customer: totalCustomer,
        apc,
        omzet_gross: omzetGross,
        pb1_amount: pb1Amount,
        pb1_app_amount: null,
        omzet_net: omzetNet,
        omzet_sales_app: totalAppSum > 0 ? totalAppSum : null,
        omzet_sales_cashier: omzetGross > 0 ? omzetGross : null,
        omzet_sales_notes: combinedNotes || '',
        omzet_sales_lampiran: Array.from(new Set(txRows.flatMap((t) => parseLampiranArray(t.lampiran)))),
        cash_omzet: cashOmzet,
        cash_shift1: 0,
        cash_shift2: 0,
        endorse_entertaint_total: 0,
        admin_pesanan_total: 0,
        hpp_daily_override: null,
        operasional_daily_override: null,
        ayam_dioven_ekor: 0,
        ayam_dioven_potong: 0,
        ayam_dijual_ekor: 0,
        ayam_dijual_potong: 0,
        ayam_reject_ekor: 0,
        ayam_reject_potong: 0,
        kambing_presto_ekor: 0,
        kambing_presto_potong: 0,
        kambing_dijual_ekor: 0,
        kambing_dijual_potong: 0,
        kambing_kecil_ekor: 0,
        kambing_kecil_potong: 0,
        kasir_notes: combinedNotes || null,
        omzet_transaction_id: Number(txRows[0].id),
        auto_sync_omzet: true,
        last_synced_at: null,
        created_at: txRows[0].created_at,
        updated_at: txRows[0].updated_at
      },
      omzet_items: omzetItems,
      sales_channel_items: legacySalesChannelItems,
      entertainments: [],
      goods_receipts: [],
      dp_orders: [],
      admin_orders: [],
      offline_orders: [],
      piutang_items: [],
      notes: [],
      logs: []
    };
  }

  static async getDailyReport(branchId, reportDate, { includeBosgil = false } = {}) {
    await ensureReportLockColumns();
    const dateStr = sanitizeDateOnly(reportDate) || new Date().toISOString().split('T')[0];
    const [yearStr, monthStr] = dateStr.split('-');
    const year = parseInt(yearStr, 10);
    const month = parseInt(monthStr, 10);

    const existingRows = await query(
      `SELECT id FROM cashier_daily_reports WHERE branch_id = ? AND report_date = ? LIMIT 1`,
      [branchId, dateStr]
    );

    let snapshot = existingRows.length > 0
      ? await this.getReportSnapshotById(existingRows[0].id)
      : null;

    if (!snapshot) {
      snapshot = await this.getLegacyOmzetSnapshot(branchId, dateStr);
    } else {
      const hasSavedOmzet = Boolean(
        (snapshot.omzet_items && snapshot.omzet_items.length > 0) ||
          toNum(snapshot.report?.omzet_gross) > 0 ||
          toNum(snapshot.report?.omzet_net) > 0 ||
          toNum(snapshot.report?.total_customer) > 0 ||
          Boolean(snapshot.report?.omzet_transaction_id)
      );
      if (!hasSavedOmzet) {
        const legacySnapshot = await this.getLegacyOmzetSnapshot(branchId, dateStr);
        if (legacySnapshot) {
          snapshot = {
            ...snapshot,
            report: {
              ...snapshot.report,
              created_by_names: snapshot.report.created_by_names || legacySnapshot.report.created_by_names,
              submitted_by_name: snapshot.report.submitted_by_name || legacySnapshot.report.submitted_by_name,
              status: snapshot.report.status === 'draft' ? 'submitted' : snapshot.report.status,
              total_customer: legacySnapshot.report.total_customer,
              apc: legacySnapshot.report.apc,
              omzet_gross: legacySnapshot.report.omzet_gross,
              pb1_amount: legacySnapshot.report.pb1_amount,
              omzet_net: legacySnapshot.report.omzet_net,
              omzet_sales_app: legacySnapshot.report.omzet_sales_app,
              omzet_sales_cashier: legacySnapshot.report.omzet_sales_cashier,
              omzet_sales_notes: snapshot.report.omzet_sales_notes || legacySnapshot.report.omzet_sales_notes,
              omzet_sales_lampiran:
                snapshot.report.omzet_sales_lampiran && snapshot.report.omzet_sales_lampiran.length > 0
                  ? snapshot.report.omzet_sales_lampiran
                  : (legacySnapshot.report.omzet_sales_lampiran || []),
              cash_omzet: legacySnapshot.report.cash_omzet,
              omzet_transaction_id: legacySnapshot.report.omzet_transaction_id,
              merge_omzet_with_payment_methods: true
            },
            omzet_items: legacySnapshot.omzet_items || [],
            sales_channel_items:
              snapshot.sales_channel_items && snapshot.sales_channel_items.length > 0
                ? snapshot.sales_channel_items
                : (legacySnapshot.sales_channel_items || [])
          };
        }
      }
    }

    const [target, branchConfig] = await Promise.all([
      this.getBranchTarget(branchId, month, year),
      this.getBranchConfig(branchId)
    ]);
    const [liveMetrics, paymentMethods, bankAccounts, salesChannels, allSoldMasters, mitraPiutangOptions, incomeCategories] = await Promise.all([
      this.getLiveMetrics({ branchId, reportDate: dateStr, targetSales: target.target_sales }),
      query(
        `SELECT pm.*, ba.name as default_bank_account_name
         FROM payment_methods pm
         LEFT JOIN bank_accounts ba ON pm.default_bank_account_id = ba.id
         WHERE (pm.branch_id = ? OR pm.branch_id IS NULL) AND pm.is_active = 1
         ORDER BY pm.sort_order ASC, pm.name ASC, pm.id ASC`,
        [branchId]
      ),
      query(
        `SELECT ba.id, ba.name, ba.account_number, ba.type
         FROM bank_accounts ba
         WHERE ba.is_active = 1 AND ba.type != 'savings'
           AND (
             ba.branch_id = ?
             OR EXISTS (
               SELECT 1 FROM bank_account_branches bab
               WHERE bab.bank_account_id = ba.id AND bab.branch_id = ?
             )
           )
         ORDER BY ba.name ASC`,
        [branchId, branchId]
      ),
      query(
        `SELECT id, name, description, category_id
         FROM sales_channels
         WHERE branch_id = ? AND status_deleted = 0 AND is_active = 1
         ORDER BY name ASC, id ASC`,
        [branchId]
      ),
      branchConfig.show_sold_items ? this.ensureBranchSoldItems(branchId) : Promise.resolve([]),
      query(
        `SELECT id, nama
         FROM mitra_piutang
         WHERE branch_id = ? AND deleted_at IS NULL
         ORDER BY nama ASC, id ASC`,
        [branchId]
      ),
      query(
        `SELECT id, name, parent_id
         FROM categories
         WHERE branch_id = ? AND type IN ('income', 'both') AND status_deleted = false
           AND LOWER(name) NOT LIKE '%kas simpanan%'
           AND LOWER(name) != 'pajak pb1'
         ORDER BY name ASC`,
        [branchId]
      )
    ]);

    const bosgil = includeBosgil ? await getBosgilReceipts(branchId, dateStr) : null;
    const receiptData = {
      goods_receipts: snapshot?.goods_receipts || [],
      manual_goods_receipts: snapshot?.manual_goods_receipts || [],
      ...(bosgil && { bosgil_goods_receipts: bosgil.receipts, bosgil_goods_receipts_status: bosgil.status })
    };
    return {
      report_date: dateStr,
      branch_id: Number(branchId),
      branch_config: branchConfig,
      ...receiptData,
      goods_receipt_rows: goodsReceiptRows(receiptData),
      report: snapshot ? snapshot.report : null,
      omzet_items: snapshot ? snapshot.omzet_items : [],
      sales_channel_items: snapshot ? (snapshot.sales_channel_items || []) : [],
      sold_items: snapshot ? (snapshot.sold_items || []) : [],
      sold_item_masters: allSoldMasters.filter((m) => m.is_active),
      entertainments: snapshot ? snapshot.entertainments : [],
      dp_orders: snapshot ? snapshot.dp_orders : [],
      admin_orders: snapshot ? snapshot.admin_orders : [],
      offline_orders: snapshot ? (snapshot.offline_orders || []) : [],
      refund_items: snapshot ? (snapshot.refund_items || []) : [],
      piutang_items: snapshot ? (snapshot.piutang_items || []) : [],
      notes: snapshot ? snapshot.notes : [],
      logs: snapshot ? snapshot.logs : [],
      target,
      live_metrics: liveMetrics,
      payment_methods: paymentMethods.map((pm) => ({
        ...pm,
        is_taxable: Boolean(pm.is_taxable),
        is_dp_settlement: Boolean(pm.is_dp_settlement)
      })),
      bank_accounts: bankAccounts,
      sales_channels: salesChannels,
      mitra_piutang_options: mitraPiutangOptions.map((m) => ({ id: Number(m.id), nama: m.nama })),
      income_categories: incomeCategories.map((c) => ({ id: Number(c.id), name: c.name, parent_id: c.parent_id ? Number(c.parent_id) : null }))
    };
  }

  static async listByMonth({ branchId, month, year }) {
    await ensureReportLockColumns();
    const start = `${year}-${String(month).padStart(2, '0')}-01`;
    const endDay = new Date(year, month, 0).getDate();
    const end = `${year}-${String(month).padStart(2, '0')}-${String(endDay).padStart(2, '0')}`;

    const rows = await query(
      `SELECT cdr.id, cdr.branch_id, cdr.report_date, cdr.created_by_names, cdr.status,
              cdr.is_locked, cdr.locked_by, cdr.locked_at,
              cdr.total_customer, cdr.apc, cdr.omzet_gross, cdr.pb1_amount, cdr.omzet_net,
              cdr.cash_omzet, cdr.endorse_entertaint_total, cdr.admin_pesanan_total,
              cdr.omzet_transaction_id, cdr.last_synced_at, cdr.updated_at,
              COALESCE(u.name, u.email) as submitted_by_name,
              COALESCE(ul.name, ul.email) as locked_by_name,
              (SELECT COUNT(*) FROM cashier_report_notes crn WHERE crn.report_id = cdr.id) as notes_count,
              (SELECT COUNT(*) FROM cashier_report_notes crn WHERE crn.report_id = cdr.id AND crn.is_resolved = 0) as unresolved_notes_count,
              (SELECT COUNT(*) FROM cashier_report_notes crn WHERE crn.report_id = cdr.id AND crn.note_type = 'revisi' AND crn.is_resolved = 0) as unresolved_revisi_count
       FROM cashier_daily_reports cdr
       LEFT JOIN users u ON cdr.submitted_by = u.id
       LEFT JOIN users ul ON cdr.locked_by = ul.id
       WHERE cdr.branch_id = ? AND cdr.report_date BETWEEN ? AND ?
       ORDER BY cdr.report_date DESC`,
      [branchId, start, end]
    );

    const reportList = rows.map((r) => ({
      ...r,
      is_locked: Boolean(r.is_locked),
      locked_by: r.locked_by ? Number(r.locked_by) : null,
      locked_by_name: r.locked_by_name || null,
      locked_at: r.locked_at || null,
      total_customer: parseInt(r.total_customer || 0, 10),
      apc: toNum(r.apc),
      omzet_gross: toNum(r.omzet_gross),
      pb1_amount: toNum(r.pb1_amount),
      pb1_notes: r.pb1_notes || '',
      pb1_app_amount: toNullableNum(r.pb1_app_amount),
      omzet_net: toNum(r.omzet_net),
      omzet_sales_app: toNullableNum(r.omzet_sales_app),
      omzet_sales_notes: r.omzet_sales_notes || '',
      cash_omzet: toNum(r.cash_omzet),
      endorse_entertaint_total: toNum(r.endorse_entertaint_total),
      admin_pesanan_total: toNum(r.admin_pesanan_total),
      notes_count: parseInt(r.notes_count || 0, 10),
      unresolved_notes_count: parseInt(r.unresolved_notes_count || 0, 10),
      unresolved_revisi_count: parseInt(r.unresolved_revisi_count || 0, 10),
      needs_revision: parseInt(r.unresolved_revisi_count || 0, 10) > 0,
      is_legacy_transaction: false
    }));

    const reportedDateSet = new Set(
      reportList.map((r) => sanitizeDateOnly(r.report_date)).filter(Boolean)
    );

    const legacyRows = await query(
      `SELECT
         MIN(t.id) as id,
         t.branch_id,
         DATE_FORMAT(DATE(t.transaction_date), '%Y-%m-%d') as report_date,
         COALESCE(MAX(u.name), MAX(u.email)) as created_by_names,
         'submitted' as status,
         COALESCE(SUM(t.total_customer), 0) as total_customer,
         COALESCE(SUM(t.amount), 0) as omzet_gross,
         COALESCE(SUM(COALESCE(t.pb1, 0)), 0) as pb1_amount,
         MIN(t.id) as omzet_transaction_id,
         MAX(t.updated_at) as updated_at,
         COALESCE(MAX(u.name), MAX(u.email)) as submitted_by_name
       FROM transactions t
       LEFT JOIN categories c ON t.category_id = c.id
       LEFT JOIN users u ON t.user_id = u.id
       WHERE t.branch_id = ?
         AND t.type = 'income'
         AND t.status_deleted = false
         AND (t.is_draft = false OR t.is_draft IS NULL)
         AND t.is_umum = 1
         AND LOWER(COALESCE(c.name, '')) LIKE '%omzet%'
         AND DATE(t.transaction_date) BETWEEN ? AND ?
         AND t.id NOT IN (
           SELECT omzet_transaction_id
           FROM cashier_daily_reports
           WHERE branch_id = ? AND omzet_transaction_id IS NOT NULL
         )
       GROUP BY t.branch_id, DATE(t.transaction_date)
       ORDER BY DATE(t.transaction_date) DESC`,
      [branchId, start, end, branchId]
    );

    for (const lr of legacyRows) {
      const dateKey = sanitizeDateOnly(lr.report_date);
      if (!dateKey) continue;
      const gross = toNum(lr.omzet_gross);
      const pb1 = toNum(lr.pb1_amount);
      const net = Math.max(0, round2(gross - pb1));
      const tc = parseInt(lr.total_customer || 0, 10);
      const apc = tc > 0 ? Math.round(net / tc) : 0;

      if (reportedDateSet.has(dateKey)) {
        const existingItem = reportList.find((r) => sanitizeDateOnly(r.report_date) === dateKey);
        if (
          existingItem &&
          existingItem.omzet_gross === 0 &&
          existingItem.omzet_net === 0 &&
          existingItem.total_customer === 0 &&
          !existingItem.omzet_transaction_id
        ) {
          existingItem.created_by_names = existingItem.created_by_names || lr.created_by_names || null;
          existingItem.submitted_by_name = existingItem.submitted_by_name || lr.submitted_by_name || null;
          existingItem.status = existingItem.status === 'draft' ? 'submitted' : existingItem.status;
          existingItem.total_customer = tc;
          existingItem.apc = apc;
          existingItem.omzet_gross = gross;
          existingItem.pb1_amount = pb1;
          existingItem.omzet_net = net;
          existingItem.omzet_transaction_id = Number(lr.omzet_transaction_id);
        }
        continue;
      }

      reportList.push({
        id: 0,
        branch_id: Number(lr.branch_id),
        report_date: dateKey,
        created_by_names: lr.created_by_names || null,
        status: 'submitted',
        is_locked: false,
        locked_by: null,
        locked_by_name: null,
        locked_at: null,
        total_customer: tc,
        apc,
        omzet_gross: gross,
        pb1_amount: pb1,
        omzet_net: net,
        cash_omzet: 0,
        endorse_entertaint_total: 0,
        admin_pesanan_total: 0,
        omzet_transaction_id: Number(lr.omzet_transaction_id),
        last_synced_at: null,
        updated_at: lr.updated_at,
        submitted_by_name: lr.submitted_by_name || null,
        notes_count: 0,
        unresolved_notes_count: 0,
        unresolved_revisi_count: 0,
        needs_revision: false,
        is_legacy_transaction: true
      });
    }

    reportList.sort((a, b) => String(b.report_date).localeCompare(String(a.report_date)));
    return reportList;
  }

  static async saveDailyReport({ branchId, reportDate, payload, user }) {
    const dateStr = sanitizeDateOnly(reportDate);
    if (!dateStr) {
      throw new Error('Tanggal laporan tidak valid');
    }

    await ensureReportLockColumns();
    await ensureOrderPaymentMethodColumns();
    await ensurePiutangDetailIdColumn();

    const manualReceipts = payload.manual_goods_receipts === undefined
      ? undefined
      : normalizeManualReceipts(payload.manual_goods_receipts, dateStr);

    const resultId = await dbTransaction(async (conn) => {
      const [existingRows] = await conn.execute(
        `SELECT id, omzet_transaction_id, status, is_locked, updated_at
         FROM cashier_daily_reports
         WHERE branch_id = ? AND report_date = ?
         LIMIT 1 FOR UPDATE`,
        [branchId, dateStr]
      );

      const isUpdate = existingRows.length > 0;
      if (isUpdate && Boolean(existingRows[0].is_locked) && String(user?.role || '').toLowerCase() === 'kasir') {
        const err = new Error('Laporan tanggal ini telah dikunci dan tidak dapat diubah oleh kasir.');
        err.statusCode = 403;
        throw err;
      }
      if (isUpdate && payload.expected_updated_at && !payload.force_overwrite && existingRows[0].updated_at) {
        const dbTime = new Date(existingRows[0].updated_at).getTime();
        const expectedTime = new Date(payload.expected_updated_at).getTime();
        if (Number.isFinite(dbTime) && Number.isFinite(expectedTime) && (dbTime - expectedTime) > 1000) {
          const err = new Error('Laporan tanggal ini baru saja disimpan oleh pengguna lain. Muat ulang data terbaru agar tidak saling menimpa.');
          err.statusCode = 409;
          err.code = 'VERSION_CONFLICT';
          throw err;
        }
      }
      const existingId = isUpdate ? existingRows[0].id : null;
      const existingOmzetTxId = isUpdate ? existingRows[0].omzet_transaction_id : null;
      const prevSnapshot = isUpdate ? await this.getReportSnapshotById(existingId, conn) : null;

      // Normalize entertainments & goods receipts & orders
      const entertainments = (Array.isArray(payload.entertainments) ? payload.entertainments : [])
        .filter((e) => e.taker_name || e.purpose || e.product_desc || toNum(e.total_price) > 0)
        .map((e, idx) => ({
          taker_name: String(e.taker_name || '').trim(),
          purpose: String(e.purpose || '').trim(),
          product_desc: String(e.product_desc || '').trim(),
          total_price: round2(e.total_price),
          sort_order: idx
        }));

      const goodsReceipts = (Array.isArray(payload.goods_receipts) ? payload.goods_receipts : [])
        .filter((g) => g.item_name || g.unit || toNum(g.qty) > 0)
        .map((g, idx) => ({
          item_name: String(g.item_name || '').trim(),
          unit: String(g.unit || '').trim(),
          qty: round2(g.qty),
          notes: g.notes ? String(g.notes).trim() : null,
          sort_order: idx
        }));

      const [branchBankRows] = await conn.execute(
        `SELECT ba.id, ba.name
         FROM bank_accounts ba
         WHERE ba.is_active = 1
           AND (
             ba.branch_id = ?
             OR (
               ba.type != 'savings'
               AND EXISTS (
                 SELECT 1 FROM bank_account_branches bab
                 WHERE bab.bank_account_id = ba.id AND bab.branch_id = ?
               )
             )
           )`,
        [branchId, branchId]
      );
      const [branchOrderPmRows] = await conn.execute(
        `SELECT pm.id, pm.name, pm.parent_id, pm.is_dp_settlement, pm.default_bank_account_id, ba.name as default_bank_account_name
         FROM payment_methods pm
         LEFT JOIN bank_accounts ba ON pm.default_bank_account_id = ba.id
         WHERE (pm.branch_id = ? OR pm.branch_id IS NULL) AND pm.is_active = 1
         ORDER BY pm.sort_order ASC, pm.name ASC, pm.id ASC`,
        [branchId]
      );

      const branchConfig = await this.getBranchConfig(branchId, conn);

      const normalizeOrders = (arr, section) =>
        (Array.isArray(arr) ? arr : [])
          .filter((o) => {
            const extra = o.extra_data && typeof o.extra_data === 'object' ? o.extra_data : {};
            const bcaC1 = toNum(extra.tf_bca_c1_amount !== undefined ? extra.tf_bca_c1_amount : o.tf_bca_c1_amount);
            const ongkirBcaC1 = toNum(
              extra.ongkir_bca_c1_amount !== undefined ? extra.ongkir_bca_c1_amount : o.ongkir_bca_c1_amount
            );
            const itemName = extra.item_name !== undefined ? extra.item_name : o.item_name;
            const orderChannel = extra.order_channel !== undefined ? extra.order_channel : o.order_channel;
            const accountHolderName =
              extra.account_holder_name !== undefined ? extra.account_holder_name : o.account_holder_name;
            return (
              o.customer_name ||
              accountHolderName ||
              o.planned_pickup_date ||
              toNum(o.product_total_amount) > 0 ||
              toNum(o.tf_bca_amount) > 0 ||
              bcaC1 > 0 ||
              toNum(o.tf_mandiri_amount) > 0 ||
              toNum(o.dp_amount) > 0 ||
              o.dp_transfer_date ||
              o.dp_channel ||
              o.dp_payment_method_id ||
              o.bank_account_id ||
              o.settlement_transfer_date ||
              o.settlement_channel ||
              o.settlement_payment_method_id ||
              o.settlement_bank_account_id ||
              toNum(o.settlement_amount) > 0 ||
              toNum(o.ongkir_bca_amount) > 0 ||
              toNum(o.ongkir_mandiri_amount) > 0 ||
              ongkirBcaC1 > 0 ||
              toNum(o.ongkir_amount) > 0 ||
              toNum(o.total_amount) > 0 ||
              o.pickup_date ||
              o.notes ||
              itemName ||
              orderChannel
            );
          })
          .map((o, idx) => {
            const rawExtra = o.extra_data && typeof o.extra_data === 'object' ? o.extra_data : {};
            const tfBcaC1 = round2(
              rawExtra.tf_bca_c1_amount !== undefined ? rawExtra.tf_bca_c1_amount : o.tf_bca_c1_amount
            );
            const ongkirBcaC1 = round2(
              rawExtra.ongkir_bca_c1_amount !== undefined
                ? rawExtra.ongkir_bca_c1_amount
                : o.ongkir_bca_c1_amount
            );
            const itemName = String(
              rawExtra.item_name !== undefined ? rawExtra.item_name : (o.item_name || '')
            ).trim();
            const orderChannel = String(
              rawExtra.order_channel !== undefined ? rawExtra.order_channel : (o.order_channel || '')
            ).trim();
            const accountHolderName = String(
              rawExtra.account_holder_name !== undefined ? rawExtra.account_holder_name : (o.account_holder_name || '')
            ).trim();
            const cleanExtra = {};
            if (tfBcaC1 > 0) cleanExtra.tf_bca_c1_amount = tfBcaC1;
            if (ongkirBcaC1 > 0) cleanExtra.ongkir_bca_c1_amount = ongkirBcaC1;
            if (itemName) cleanExtra.item_name = itemName;
            if (orderChannel) cleanExtra.order_channel = orderChannel;
            if (accountHolderName) cleanExtra.account_holder_name = accountHolderName;
            const extraDataJson = Object.keys(cleanExtra).length > 0 ? JSON.stringify(cleanExtra) : null;

            const productTotal = round2(o.product_total_amount);
            const bca = round2(o.tf_bca_amount);
            const mandiri = round2(o.tf_mandiri_amount);
            let ongkirBca = round2(o.ongkir_bca_amount);
            const ongkirMandiri = round2(o.ongkir_mandiri_amount);
            const isTokoOnlineAdminOrder =
              section === 'admin_pesanan' && branchConfig?.order_template === 'toko_online';
            let ongkirAmt;
            if (isTokoOnlineAdminOrder) {
              const providedOngkirAmount = round2(o.ongkir_amount);
              const hasOngkirComponents = ongkirBca > 0 || ongkirBcaC1 > 0 || ongkirMandiri > 0;
              if (!hasOngkirComponents && providedOngkirAmount > 0) {
                // Kompatibilitas data/klien lama: "Nominal Ongkir" lama = Nominal Ongkir TF BCA CV
                ongkirBca = providedOngkirAmount;
              }
              ongkirAmt = round2(ongkirBca + ongkirBcaC1 + ongkirMandiri);
            } else {
              ongkirAmt = round2(
                o.ongkir_amount !== undefined && o.ongkir_amount !== null
                  ? o.ongkir_amount
                  : (ongkirBca + ongkirMandiri)
              );
            }
            const computedTotal = section === 'dp_deposit'
              ? (productTotal + ongkirAmt)
              : section === 'offline_sales'
                ? round2(o.total_amount)
                : branchConfig?.order_template === 'toko_online'
                  ? round2(bca + tfBcaC1 + mandiri + ongkirAmt)
                  : round2(bca + mandiri + ongkirBca + ongkirMandiri);
            const totalAmt = toNum(o.total_amount) > 0 ? round2(o.total_amount) : computedTotal;

            const dpAmt = round2(o.dp_amount);
            const autoSettlement =
              section === 'admin_pesanan' && dpAmt > 0
                ? Math.max(0, round2(bca + mandiri - dpAmt))
                : 0;
            const settlementAmt =
              o.settlement_amount !== undefined && o.settlement_amount !== null
                ? round2(o.settlement_amount)
                : autoSettlement;

            let dpResolved = resolveOrderPaymentMethod({
              rawPaymentMethodId: o.dp_payment_method_id,
              rawBankAccountId: o.bank_account_id,
              rawChannelText: o.dp_channel,
              paymentMethods: branchOrderPmRows,
              bankAccounts: branchBankRows,
              context: section === 'offline_sales' ? 'general' : 'dp',
              allowKeywordFallback: false
            });
            if (section === 'dp_deposit' && !dpResolved.bank_account_id && (dpResolved.channel_name || o.dp_channel)) {
              const directDpBank = resolveOrderPaymentMethod({
                rawPaymentMethodId: null,
                rawBankAccountId: o.bank_account_id,
                rawChannelText: dpResolved.channel_name || o.dp_channel,
                paymentMethods: branchOrderPmRows,
                bankAccounts: branchBankRows,
                context: 'dp',
                allowKeywordFallback: true,
                preferDirectBank: true
              });
              if (directDpBank.bank_account_id) {
                dpResolved = {
                  ...dpResolved,
                  bank_account_id: directDpBank.bank_account_id,
                  bank_account_name: directDpBank.bank_account_name
                };
              }
            }
            let settlementResolved = resolveOrderPaymentMethod({
              rawPaymentMethodId: o.settlement_payment_method_id,
              rawBankAccountId: o.settlement_bank_account_id,
              rawChannelText: o.settlement_channel,
              paymentMethods: branchOrderPmRows,
              bankAccounts: branchBankRows,
              context: 'settlement',
              allowKeywordFallback: false
            });
            if (section === 'dp_deposit' && !settlementResolved.bank_account_id && (settlementResolved.channel_name || o.settlement_channel)) {
              const directSetBank = resolveOrderPaymentMethod({
                rawPaymentMethodId: null,
                rawBankAccountId: o.settlement_bank_account_id,
                rawChannelText: settlementResolved.channel_name || o.settlement_channel,
                paymentMethods: branchOrderPmRows,
                bankAccounts: branchBankRows,
                context: 'settlement',
                allowKeywordFallback: true,
                preferDirectBank: true
              });
              if (directSetBank.bank_account_id) {
                settlementResolved = {
                  ...settlementResolved,
                  bank_account_id: directSetBank.bank_account_id,
                  bank_account_name: directSetBank.bank_account_name
                };
              }
            }

            return {
              id: o.id ? Number(o.id) : null,
              order_section: section,
              customer_name: String(o.customer_name || '').trim(),
              planned_pickup_date: o.planned_pickup_date ? String(o.planned_pickup_date).trim() : null,
              product_total_amount: productTotal,
              tf_bca_amount: bca,
              tf_bca_c1_amount: tfBcaC1,
              tf_mandiri_amount: mandiri,
              dp_amount: dpAmt,
              dp_transfer_date: o.dp_transfer_date ? String(o.dp_transfer_date).trim() : null,
              dp_channel: dpResolved.channel_name,
              dp_payment_method_id: dpResolved.payment_method_id,
              bank_account_id: dpResolved.bank_account_id,
              settlement_amount: settlementAmt,
              settlement_transfer_date: o.settlement_transfer_date ? String(o.settlement_transfer_date).trim() : null,
              settlement_channel: settlementResolved.channel_name,
              settlement_payment_method_id: settlementResolved.payment_method_id,
              settlement_bank_account_id: settlementResolved.bank_account_id,
              ongkir_bca_amount: ongkirBca,
              ongkir_mandiri_amount: ongkirMandiri,
              ongkir_amount: ongkirAmt,
              total_amount: totalAmt,
              pickup_date: o.pickup_date ? String(o.pickup_date).trim() : null,
              notes: o.notes ? String(o.notes).trim() : null,
              extra_data: extraDataJson,
              external_reference_id: o.external_reference_id ? String(o.external_reference_id).trim() : null,
              external_source: o.external_source ? String(o.external_source).trim() : null,
              sort_order: idx,
              is_verified: Boolean(o.is_verified),
              verified_by: o.verified_by ? Number(o.verified_by) : null,
              verified_at: o.verified_at || null
            };
          });

      const dpOrders = normalizeOrders(payload.dp_orders, 'dp_deposit');
      const adminOrders = normalizeOrders(payload.admin_orders, 'admin_pesanan');
      const offlineOrders = normalizeOrders(payload.offline_orders, 'offline_sales');

      const entertainTotalFromRows = round2(
        entertainments.reduce((sum, e) => sum + e.total_price, 0)
      );
      const adminPesananFromRows = round2(
        adminOrders.reduce((sum, o) => sum + o.tf_bca_amount + (o.tf_bca_c1_amount || 0) + o.tf_mandiri_amount, 0)
      );

      // Load branch payment methods to enforce authoritative PB1, default bank account & parent grouping
      const [branchPmRows] = await conn.execute(
        `SELECT id, name, parent_id, is_taxable, default_bank_account_id FROM payment_methods WHERE branch_id = ? OR branch_id IS NULL`,
        [branchId]
      );
      const pmMap = new Map(branchPmRows.map((r) => [Number(r.id), r]));
      const adminParentIds = new Set(
        branchPmRows.filter((r) => String(r.name || '').toLowerCase().includes('admin pesanan')).map((r) => Number(r.id))
      );

      // Compute omzet items authoritatively
      const showPb1 = branchConfig.show_pb1 !== false;
      const rawOmzetItems = Array.isArray(payload.omzet_items) ? payload.omzet_items : [];
      const omzetItems = rawOmzetItems.map((item, idx) => {
        const pmId = item.payment_method_id ? parseInt(item.payment_method_id, 10) : null;
        const dbPm = pmId ? pmMap.get(pmId) : null;
        const channelName = String(dbPm?.name || item.channel_name || '').trim();
        const lowerName = channelName.toLowerCase();
        const isAdminPesananRow = lowerName.includes('admin pesanan');
        const isTaxable = showPb1
          ? (dbPm
              ? Boolean(dbPm.is_taxable)
              : (item.is_taxable !== undefined ? Boolean(item.is_taxable) : !isAdminPesananRow))
          : false;
        const appAmt = round2(item.amount_app);
        const cashierAmt = round2(item.amount_cashier);
        const pb1Amt = showPb1 && item.pb1_amount !== undefined && item.pb1_amount !== null
          ? round2(item.pb1_amount)
          : 0;
        const resolvedBankId = dbPm?.default_bank_account_id || (item.bank_account_id ? parseInt(item.bank_account_id, 10) : null);
        const lampiranList = parseLampiranArray(item.lampiran);
        const lampiranJson = lampiranList.length > 0 ? JSON.stringify(lampiranList) : null;

        return {
          payment_method_id: pmId,
          channel_name: channelName || `Channel ${idx + 1}`,
          bank_account_id: resolvedBankId,
          amount_app: appAmt,
          amount_cashier: cashierAmt,
          is_taxable: isTaxable ? 1 : 0,
          pb1_amount: pb1Amt,
          sort_order: idx,
          notes: item.notes ? String(item.notes).trim() : null,
          lampiran: lampiranList,
          lampiranJson
        };
      });

      const channelGross = round2(
        omzetItems.reduce((sum, i) => sum + getRecognizedOmzetRowAmount(i), 0)
      );
      const manualOmzetSalesCashier = toNullableNum(payload.omzet_sales_cashier);
      const omzetGross = channelGross > 0 ? channelGross : Math.max(0, manualOmzetSalesCashier || 0);
      const channelPb1Sum = showPb1
        ? round2(omzetItems.reduce((sum, i) => sum + i.pb1_amount, 0))
        : 0;
      const manualPb1 = payload.pb1_amount !== undefined && payload.pb1_amount !== null
        ? round2(payload.pb1_amount)
        : null;
      const pb1Amount = !showPb1 ? 0 : (manualPb1 !== null && manualPb1 >= 0 ? manualPb1 : channelPb1Sum);
      const omzetNet = Math.max(0, round2(omzetGross - pb1Amount));
      const totalCustomer = Math.max(0, parseInt(payload.total_customer || 0, 10) || 0);
      const computedApc = totalCustomer > 0 ? Math.round(omzetNet / totalCustomer) : 0;
      const manualApc = payload.apc !== undefined && payload.apc !== null ? round2(payload.apc) : null;
      const apc = manualApc !== null && manualApc >= 0 ? manualApc : computedApc;

      // Derive endorse & admin pesanan totals either from detail rows or matching omzet item (including Admin Pesanan sub-methods)
      const endorseFromOmzet = omzetItems
        .filter((i) => i.channel_name.toLowerCase().includes('endorse') || i.channel_name.toLowerCase().includes('entertain'))
        .reduce((s, i) => s + getRecognizedOmzetRowAmount(i), 0);
      const adminFromOmzet = omzetItems
        .filter((i) => {
          if (i.channel_name.toLowerCase().includes('admin pesanan')) return true;
          const dbPm = i.payment_method_id ? pmMap.get(Number(i.payment_method_id)) : null;
          return dbPm?.parent_id ? adminParentIds.has(Number(dbPm.parent_id)) : false;
        })
        .reduce((s, i) => s + getRecognizedOmzetRowAmount(i), 0);

      const endorseTotal = entertainments.length > 0 ? entertainTotalFromRows : (toNum(payload.endorse_entertaint_total) || endorseFromOmzet);
      const adminPesananTotal = adminOrders.length > 0 ? adminPesananFromRows : (adminFromOmzet || toNum(payload.admin_pesanan_total));

      const validStatuses = ['draft', 'submitted', 'reviewed'];
      const nextStatus = validStatuses.includes(payload.status) ? payload.status : (existingRows[0]?.status || 'submitted');
      const autoSyncOmzet = payload.auto_sync_omzet !== undefined ? Boolean(payload.auto_sync_omzet) : true;

      const { salesChannelItems } = await this._normalizeAndValidateSalesChannels(conn, {
        branchId,
        rawItems: payload.sales_channel_items,
        omzetItems,
        omzetGross,
        channelGross,
        pmMap,
        validateWhenPresentOnly: false,
        requireFullWhenOmzetPositive: nextStatus !== 'draft',
        requireActiveChannels: nextStatus !== 'draft'
      });

      const branchSoldMasters = branchConfig.show_sold_items
        ? await this.ensureBranchSoldItems(branchId, conn)
        : [];
      const soldMasterById = new Map(branchSoldMasters.map((m) => [Number(m.id), m]));
      const soldMasterByLegacy = new Map(
        branchSoldMasters.filter((m) => m.legacy_key).map((m) => [m.legacy_key, m])
      );

      let soldItems = [];
      if (Array.isArray(payload.sold_items)) {
        soldItems = payload.sold_items.map((s, idx) => {
          const masterId = s?.sold_item_id ? parseInt(s.sold_item_id, 10) : null;
          const m = masterId ? soldMasterById.get(masterId) : null;
          const u1 = m ? m.unit1_label : (String(s?.unit1_label || '').trim() || 'Ekor');
          const u2 = m
            ? m.unit2_label
            : (s?.unit2_label !== undefined && s?.unit2_label !== null && String(s.unit2_label).trim()
                ? String(s.unit2_label).trim()
                : null);
          const inputType = m
            ? normalizeSoldInputType(m.input_type)
            : normalizeSoldInputType(s?.input_type);
          const textVal =
            inputType === 'text' && s?.text_value !== undefined && s?.text_value !== null
              ? (String(s.text_value).trim() || null)
              : null;
          const textVal2 =
            inputType === 'text' && s?.text_value_2 !== undefined && s?.text_value_2 !== null
              ? (String(s.text_value_2).trim() || null)
              : null;
          return {
            sold_item_id: m ? m.id : (Number.isFinite(masterId) ? masterId : null),
            item_name: m ? m.name : (String(s?.item_name || '').trim() || `Item ${idx + 1}`),
            unit1_label: u1,
            unit2_label: u2,
            input_type: inputType,
            legacy_key: m?.legacy_key || s?.legacy_key || null,
            qty1: inputType === 'text' ? 0 : round2(s?.qty1),
            qty2: inputType === 'text' ? 0 : (u2 ? round2(s?.qty2) : 0),
            text_value: textVal,
            text_value_2: textVal2,
            sort_order: m ? m.sort_order : idx + 1
          };
        });

        // Recompute formula rows (Penjualan Fisik & Selisih) consistently on save
        const findSoldQty = (names, field) => {
          const match = soldItems.find((it) =>
            names.includes(String(it.item_name || '').trim().toLowerCase())
          );
          return match ? toNum(match[field]) : 0;
        };
        const stokAwal1 = findSoldQty(['stok awal'], 'qty1');
        const stokAwal2 = findSoldQty(['stok awal'], 'qty2');
        const beli1 = findSoldQty(['pembelian'], 'qty1');
        const beli2 = findSoldQty(['pembelian'], 'qty2');
        const akhir1 = findSoldQty(['stok akhir fisik', 'stok akhir'], 'qty1');
        const akhir2 = findSoldQty(['stok akhir fisik', 'stok akhir'], 'qty2');
        const kasir1 = findSoldQty(['data penjualan kasir', 'penjualan kasir'], 'qty1');
        const kasir2 = findSoldQty(['data penjualan kasir', 'penjualan kasir'], 'qty2');
        const fisik1 = round2(stokAwal1 + beli1 - akhir1);
        const fisik2 = round2(stokAwal2 + beli2 - akhir2);
        const selisih1 = round2(kasir1 - fisik1);
        const selisih2 = round2(kasir2 - fisik2);
        soldItems = soldItems.map((it) => {
          if (it.input_type === 'formula_penjualan_fisik') {
            return { ...it, qty1: fisik1, qty2: it.unit2_label ? fisik2 : 0 };
          }
          if (it.input_type === 'formula_selisih') {
            return { ...it, qty1: selisih1, qty2: it.unit2_label ? selisih2 : 0 };
          }
          return it;
        });
      } else {
        const legacyFieldMap = [
          { key: 'ayam_dioven', q1: payload.ayam_dioven_ekor, q2: payload.ayam_dioven_potong },
          { key: 'ayam_dijual', q1: payload.ayam_dijual_ekor, q2: payload.ayam_dijual_potong },
          { key: 'ayam_reject', q1: payload.ayam_reject_ekor, q2: payload.ayam_reject_potong },
          { key: 'kambing_presto', q1: payload.kambing_presto_ekor, q2: payload.kambing_presto_potong },
          { key: 'kambing_dijual', q1: payload.kambing_dijual_ekor, q2: payload.kambing_dijual_potong },
          { key: 'kambing_kecil', q1: payload.kambing_kecil_ekor, q2: payload.kambing_kecil_potong }
        ];
        soldItems = legacyFieldMap.map((lf, idx) => {
          const m = soldMasterByLegacy.get(lf.key);
          const def = DEFAULT_SOLD_ITEMS[idx];
          return {
            sold_item_id: m ? m.id : null,
            item_name: m ? m.name : def.name,
            unit1_label: m ? m.unit1_label : def.unit1_label,
            unit2_label: m ? m.unit2_label : def.unit2_label,
            legacy_key: lf.key,
            qty1: round2(lf.q1),
            qty2: round2(lf.q2),
            sort_order: m ? m.sort_order : idx + 1
          };
        });
      }

      const soldByLegacy = new Map(
        soldItems.filter((s) => s.legacy_key).map((s) => [s.legacy_key, s])
      );
      const getLegacyQty = (key, which, fallbackVal) => {
        if (!Array.isArray(payload.sold_items)) return round2(fallbackVal);
        const found = soldByLegacy.get(key);
        return found ? round2(which === 1 ? found.qty1 : found.qty2) : 0;
      };

      const hasOmzetSalesLampiranPayload = payload.omzet_sales_lampiran !== undefined;
      const omzetSalesLampiranList = hasOmzetSalesLampiranPayload
        ? parseLampiranArray(payload.omzet_sales_lampiran)
        : parseLampiranArray(prevSnapshot?.report?.omzet_sales_lampiran);
      const omzetSalesLampiranJson = omzetSalesLampiranList.length > 0 ? JSON.stringify(omzetSalesLampiranList) : null;

      const rawCreator = payload.created_by_names ? String(payload.created_by_names).trim() : '';
      const resolvedCreator = rawCreator && rawCreator !== 'Sync Pesan BosGil' ? rawCreator : (user?.name || null);
      const resolveOngkirBankFromPayload = async (rawId, existingId) => {
        if (rawId === undefined) return existingId ?? null;
        return resolveAdminOngkirBankAccountId(conn, branchId, rawId);
      };
      const adminOngkirBcaBankAccountId = await resolveOngkirBankFromPayload(
        payload.admin_ongkir_bca_bank_account_id,
        prevSnapshot?.report?.admin_ongkir_bca_bank_account_id ?? null
      );
      const adminOngkirBcaC1BankAccountId = await resolveOngkirBankFromPayload(
        payload.admin_ongkir_bca_c1_bank_account_id,
        prevSnapshot?.report?.admin_ongkir_bca_c1_bank_account_id ?? null
      );
      const adminOngkirMandiriBankAccountId = await resolveOngkirBankFromPayload(
        payload.admin_ongkir_mandiri_bank_account_id,
        prevSnapshot?.report?.admin_ongkir_mandiri_bank_account_id ?? null
      );
      const headerData = {
        created_by_names: resolvedCreator,
        submitted_by: user?.id || null,
        status: nextStatus,
        total_customer: totalCustomer,
        apc,
        omzet_gross: omzetGross,
        pb1_amount: pb1Amount,
        pb1_app_amount: showPb1 ? toNullableNum(payload.pb1_app_amount) : null,
        omzet_net: omzetNet,
        omzet_sales_app: toNullableNum(payload.omzet_sales_app),
        omzet_sales_cashier: manualOmzetSalesCashier,
        omzet_sales_notes: payload.omzet_sales_notes ? String(payload.omzet_sales_notes).trim() : null,
        pb1_notes: payload.pb1_notes ? String(payload.pb1_notes).trim() : null,
        omzet_sales_lampiran: omzetSalesLampiranJson,
        cash_omzet: round2(payload.cash_omzet),
        cash_shift1: round2(payload.cash_shift1),
        cash_shift2: round2(payload.cash_shift2),
        endorse_entertaint_total: round2(endorseTotal),
        admin_pesanan_total: round2(adminPesananTotal),
        admin_ongkir_bca_bank_account_id: adminOngkirBcaBankAccountId,
        admin_ongkir_bca_c1_bank_account_id: adminOngkirBcaC1BankAccountId,
        admin_ongkir_mandiri_bank_account_id: adminOngkirMandiriBankAccountId,
        hpp_daily_override: toNullableNum(payload.hpp_daily_override),
        operasional_daily_override: toNullableNum(payload.operasional_daily_override),
        ayam_dioven_ekor: getLegacyQty('ayam_dioven', 1, payload.ayam_dioven_ekor),
        ayam_dioven_potong: getLegacyQty('ayam_dioven', 2, payload.ayam_dioven_potong),
        ayam_dijual_ekor: getLegacyQty('ayam_dijual', 1, payload.ayam_dijual_ekor),
        ayam_dijual_potong: getLegacyQty('ayam_dijual', 2, payload.ayam_dijual_potong),
        ayam_reject_ekor: getLegacyQty('ayam_reject', 1, payload.ayam_reject_ekor),
        ayam_reject_potong: getLegacyQty('ayam_reject', 2, payload.ayam_reject_potong),
        kambing_presto_ekor: getLegacyQty('kambing_presto', 1, payload.kambing_presto_ekor),
        kambing_presto_potong: getLegacyQty('kambing_presto', 2, payload.kambing_presto_potong),
        kambing_dijual_ekor: getLegacyQty('kambing_dijual', 1, payload.kambing_dijual_ekor),
        kambing_dijual_potong: getLegacyQty('kambing_dijual', 2, payload.kambing_dijual_potong),
        kambing_kecil_ekor: getLegacyQty('kambing_kecil', 1, payload.kambing_kecil_ekor),
        kambing_kecil_potong: getLegacyQty('kambing_kecil', 2, payload.kambing_kecil_potong),
        kasir_notes: payload.kasir_notes ? String(payload.kasir_notes).trim() : null,
        auto_sync_omzet: autoSyncOmzet ? 1 : 0
      };

      let reportId = existingId;
      if (isUpdate) {
        await conn.execute(
          `UPDATE cashier_daily_reports SET
             created_by_names = ?, submitted_by = ?, status = ?,
             total_customer = ?, apc = ?, omzet_gross = ?, pb1_amount = ?, pb1_notes = ?, pb1_app_amount = ?, omzet_net = ?,
             omzet_sales_app = ?, omzet_sales_cashier = ?, omzet_sales_notes = ?, omzet_sales_lampiran = ?,
             cash_omzet = ?, cash_shift1 = ?, cash_shift2 = ?,
             endorse_entertaint_total = ?, admin_pesanan_total = ?,
             admin_ongkir_bca_bank_account_id = ?, admin_ongkir_bca_c1_bank_account_id = ?,
             admin_ongkir_mandiri_bank_account_id = ?,
             hpp_daily_override = ?, operasional_daily_override = ?,
             ayam_dioven_ekor = ?, ayam_dioven_potong = ?,
             ayam_dijual_ekor = ?, ayam_dijual_potong = ?,
             ayam_reject_ekor = ?, ayam_reject_potong = ?,
             kambing_presto_ekor = ?, kambing_presto_potong = ?,
             kambing_dijual_ekor = ?, kambing_dijual_potong = ?,
             kambing_kecil_ekor = ?, kambing_kecil_potong = ?,
             kasir_notes = ?, auto_sync_omzet = ?
           WHERE id = ?`,
          [
            headerData.created_by_names, headerData.submitted_by, headerData.status,
            headerData.total_customer, headerData.apc, headerData.omzet_gross, headerData.pb1_amount, headerData.pb1_notes, headerData.pb1_app_amount, headerData.omzet_net,
            headerData.omzet_sales_app, headerData.omzet_sales_cashier, headerData.omzet_sales_notes, headerData.omzet_sales_lampiran,
            headerData.cash_omzet, headerData.cash_shift1, headerData.cash_shift2,
            headerData.endorse_entertaint_total, headerData.admin_pesanan_total,
            headerData.admin_ongkir_bca_bank_account_id, headerData.admin_ongkir_bca_c1_bank_account_id,
            headerData.admin_ongkir_mandiri_bank_account_id,
            headerData.hpp_daily_override, headerData.operasional_daily_override,
            headerData.ayam_dioven_ekor, headerData.ayam_dioven_potong,
            headerData.ayam_dijual_ekor, headerData.ayam_dijual_potong,
            headerData.ayam_reject_ekor, headerData.ayam_reject_potong,
            headerData.kambing_presto_ekor, headerData.kambing_presto_potong,
            headerData.kambing_dijual_ekor, headerData.kambing_dijual_potong,
            headerData.kambing_kecil_ekor, headerData.kambing_kecil_potong,
            headerData.kasir_notes, headerData.auto_sync_omzet,
            reportId
          ]
        );
      } else {
        const [ins] = await conn.execute(
          `INSERT INTO cashier_daily_reports (
             branch_id, report_date, created_by_names, submitted_by, status,
             total_customer, apc, omzet_gross, pb1_amount, pb1_notes, pb1_app_amount, omzet_net,
             omzet_sales_app, omzet_sales_cashier, omzet_sales_notes, omzet_sales_lampiran,
             cash_omzet, cash_shift1, cash_shift2,
             endorse_entertaint_total, admin_pesanan_total,
             admin_ongkir_bca_bank_account_id, admin_ongkir_bca_c1_bank_account_id,
             admin_ongkir_mandiri_bank_account_id,
             hpp_daily_override, operasional_daily_override,
             ayam_dioven_ekor, ayam_dioven_potong,
             ayam_dijual_ekor, ayam_dijual_potong,
             ayam_reject_ekor, ayam_reject_potong,
             kambing_presto_ekor, kambing_presto_potong,
             kambing_dijual_ekor, kambing_dijual_potong,
             kambing_kecil_ekor, kambing_kecil_potong,
             kasir_notes, auto_sync_omzet
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          [
            branchId, dateStr, headerData.created_by_names, headerData.submitted_by, headerData.status,
            headerData.total_customer, headerData.apc, headerData.omzet_gross, headerData.pb1_amount, headerData.pb1_notes, headerData.pb1_app_amount, headerData.omzet_net,
            headerData.omzet_sales_app, headerData.omzet_sales_cashier, headerData.omzet_sales_notes, headerData.omzet_sales_lampiran,
            headerData.cash_omzet, headerData.cash_shift1, headerData.cash_shift2,
            headerData.endorse_entertaint_total, headerData.admin_pesanan_total,
            headerData.admin_ongkir_bca_bank_account_id, headerData.admin_ongkir_bca_c1_bank_account_id,
            headerData.admin_ongkir_mandiri_bank_account_id,
            headerData.hpp_daily_override, headerData.operasional_daily_override,
            headerData.ayam_dioven_ekor, headerData.ayam_dioven_potong,
            headerData.ayam_dijual_ekor, headerData.ayam_dijual_potong,
            headerData.ayam_reject_ekor, headerData.ayam_reject_potong,
            headerData.kambing_presto_ekor, headerData.kambing_presto_potong,
            headerData.kambing_dijual_ekor, headerData.kambing_dijual_potong,
            headerData.kambing_kecil_ekor, headerData.kambing_kecil_potong,
            headerData.kasir_notes, headerData.auto_sync_omzet
          ]
        );
        reportId = ins.insertId;
      }

      // Replace child tables atomically
      await conn.execute(`DELETE FROM cashier_report_omzet_items WHERE report_id = ?`, [reportId]);
      for (const item of omzetItems) {
        await conn.execute(
          `INSERT INTO cashier_report_omzet_items
           (report_id, payment_method_id, channel_name, bank_account_id, amount_app, amount_cashier, is_taxable, pb1_amount, sort_order, notes, lampiran)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          [
            reportId, item.payment_method_id, item.channel_name, item.bank_account_id,
            item.amount_app, item.amount_cashier, item.is_taxable, item.pb1_amount, item.sort_order, item.notes, item.lampiranJson
          ]
        );
      }

      if (salesChannelItems.length > 0) {
        await conn.execute(`DELETE FROM cashier_report_sales_channels WHERE report_id = ?`, [reportId]);
        for (const sc of salesChannelItems) {
          await conn.execute(
            `INSERT INTO cashier_report_sales_channels
             (report_id, sales_channel_id, sales_channel_name, payment_method_id, payment_method_name, omzet_item_index, amount, pb1_amount, sort_order)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            [
              reportId, sc.sales_channel_id, sc.sales_channel_name,
              sc.payment_method_id, sc.payment_method_name, sc.omzet_item_index,
              sc.amount, sc.pb1_amount, sc.sort_order
            ]
          );
        }
      }

      await conn.execute(`DELETE FROM cashier_report_entertainments WHERE report_id = ?`, [reportId]);
      for (const e of entertainments) {
        await conn.execute(
          `INSERT INTO cashier_report_entertainments (report_id, taker_name, purpose, product_desc, total_price, sort_order)
           VALUES (?, ?, ?, ?, ?, ?)`,
          [reportId, e.taker_name, e.purpose, e.product_desc, e.total_price, e.sort_order]
        );
      }

      if (manualReceipts !== undefined) {
        await conn.execute('UPDATE cashier_daily_reports SET manual_goods_receipts = ? WHERE id = ?', [
          JSON.stringify(manualReceipts), reportId
        ]);
      }

      await conn.execute(`DELETE FROM cashier_report_goods_receipts WHERE report_id = ?`, [reportId]);
      for (const g of goodsReceipts) {
        await conn.execute(
          `INSERT INTO cashier_report_goods_receipts (report_id, item_name, unit, qty, notes, sort_order)
           VALUES (?, ?, ?, ?, ?, ?)`,
          [reportId, g.item_name, g.unit, g.qty, g.notes, g.sort_order]
        );
      }

      await conn.execute(`DELETE FROM cashier_report_sold_items WHERE report_id = ?`, [reportId]);
      for (const s of soldItems) {
        await conn.execute(
          `INSERT INTO cashier_report_sold_items
           (report_id, sold_item_id, item_name, unit1_label, unit2_label, qty1, qty2, text_value, text_value_2, sort_order)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          [reportId, s.sold_item_id, s.item_name, s.unit1_label, s.unit2_label, s.qty1, s.qty2, s.text_value ?? null, s.text_value_2 ?? null, s.sort_order]
        );
      }

      const [existingOrderStates] = await conn.execute(
        `SELECT id, order_section, external_source, external_reference_id, is_verified, verified_by, verified_at
         FROM cashier_report_orders
         WHERE report_id = ?`,
        [reportId]
      );
      const verifyById = new Map();
      const verifyByExt = new Map();
      for (const eo of existingOrderStates || []) {
        if (eo.id) verifyById.set(Number(eo.id), eo);
        if (eo.external_source && eo.external_reference_id) {
          verifyByExt.set(`${eo.order_section}|${eo.external_source}|${eo.external_reference_id}`, eo);
        }
      }

      await conn.execute(`DELETE FROM cashier_report_orders WHERE report_id = ?`, [reportId]);
      for (const o of [...dpOrders, ...adminOrders, ...offlineOrders]) {
        const matchedVerify =
          (o.id ? verifyById.get(Number(o.id)) : null) ||
          (o.external_source && o.external_reference_id
            ? verifyByExt.get(`${o.order_section}|${o.external_source}|${o.external_reference_id}`)
            : null);
        const isVerifiedVal = matchedVerify ? (matchedVerify.is_verified ? 1 : 0) : (o.is_verified ? 1 : 0);
        const verifiedByVal = matchedVerify ? matchedVerify.verified_by : o.verified_by;
        const verifiedAtVal = matchedVerify ? matchedVerify.verified_at : o.verified_at;

        await conn.execute(
          `INSERT INTO cashier_report_orders
           (report_id, order_section, customer_name, planned_pickup_date, product_total_amount, tf_bca_amount, tf_mandiri_amount, dp_amount, dp_transfer_date, dp_channel, dp_payment_method_id, bank_account_id,
            settlement_amount, settlement_transfer_date, settlement_channel, settlement_payment_method_id, settlement_bank_account_id, ongkir_bca_amount, ongkir_mandiri_amount, ongkir_amount, total_amount, pickup_date, notes, extra_data, external_reference_id, external_source, sort_order, is_verified, verified_by, verified_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          [
            reportId, o.order_section, o.customer_name, o.planned_pickup_date, o.product_total_amount,
            o.tf_bca_amount, o.tf_mandiri_amount,
            o.dp_amount, o.dp_transfer_date, o.dp_channel, o.dp_payment_method_id, o.bank_account_id, o.settlement_amount, o.settlement_transfer_date,
            o.settlement_channel, o.settlement_payment_method_id, o.settlement_bank_account_id, o.ongkir_bca_amount, o.ongkir_mandiri_amount, o.ongkir_amount, o.total_amount,
            o.pickup_date, o.notes, o.extra_data, o.external_reference_id, o.external_source, o.sort_order,
            isVerifiedVal, verifiedByVal || null, verifiedAtVal || null
          ]
        );
      }

      // Sync Omzet Penjualan transaction to Kas if non-draft & auto_sync_omzet (or already linked)
      let linkedTxId = existingOmzetTxId;
      let syncLogNote = null;
      const shouldSyncKas = (autoSyncOmzet && nextStatus !== 'draft' && omzetGross > 0) || Boolean(existingOmzetTxId);

      if (shouldSyncKas) {
        const omzetCategoryId = await this.findOmzetCategoryId(conn, branchId);
        if (omzetCategoryId) {
          const txNote = `Omzet Harian Kasir (${dateStr})${headerData.created_by_names ? ` - ${headerData.created_by_names}` : ''}`;

          // Check if linked transaction still exists and is not deleted
          let existingTxValid = false;
          if (linkedTxId) {
            const [txRows] = await conn.execute(
              `SELECT id, status_deleted FROM transactions WHERE id = ? LIMIT 1`,
              [linkedTxId]
            );
            if (txRows.length > 0 && !txRows[0].status_deleted) {
              existingTxValid = true;
            } else {
              linkedTxId = null;
            }
          }

          const isTxDraft = nextStatus === 'draft' ? 1 : 0;

          if (existingTxValid && linkedTxId) {
            if (hasOmzetSalesLampiranPayload) {
              await conn.execute(
                `UPDATE transactions
                 SET amount = ?, total_customer = ?, apc = ?, pb1 = ?, note = ?, lampiran = ?, transaction_date = ?, is_draft = ?
                 WHERE id = ?`,
                [omzetGross, totalCustomer || null, apc || null, pb1Amount, txNote, omzetSalesLampiranJson, dateStr, isTxDraft, linkedTxId]
              );
            } else {
              await conn.execute(
                `UPDATE transactions
                 SET amount = ?, total_customer = ?, apc = ?, pb1 = ?, note = ?, transaction_date = ?, is_draft = ?
                 WHERE id = ?`,
                [omzetGross, totalCustomer || null, apc || null, pb1Amount, txNote, dateStr, isTxDraft, linkedTxId]
              );
            }
            await conn.execute(`DELETE FROM transaction_sales_channels WHERE transaction_id = ?`, [linkedTxId]);
            await conn.execute(`DELETE FROM transaction_income_details WHERE transaction_id = ?`, [linkedTxId]);
            syncLogNote = `Transaksi Omzet #${linkedTxId} diperbarui otomatis (${formatCurrencySimple(omzetGross)})`;
          } else if (omzetGross > 0 && nextStatus !== 'draft') {
            const extRef = `cashier_report_${branchId}_${dateStr}`;
            const [insTx] = await conn.execute(
              `INSERT INTO transactions (user_id, branch_id, type, category_id, amount, total_customer, apc, pb1, note, lampiran, transaction_date, is_umum, is_draft, external_reference_id, status_deleted)
               VALUES (?, ?, 'income', ?, ?, ?, ?, ?, ?, ?, ?, true, ?, ?, false)`,
              [user?.id || null, branchId, omzetCategoryId, omzetGross, totalCustomer || null, apc || null, pb1Amount, txNote, omzetSalesLampiranJson, dateStr, isTxDraft, extRef]
            );
            linkedTxId = insTx.insertId;
            syncLogNote = `Transaksi Omzet #${linkedTxId} dibuat otomatis (${formatCurrencySimple(omzetGross)})`;
          }

          if (linkedTxId) {
            const createdIncomeDetails = [];
            const useChannelPb1 = channelPb1Sum > 0 && pb1Amount === channelPb1Sum;
            for (let itemIdx = 0; itemIdx < omzetItems.length; itemIdx++) {
              const item = omzetItems[itemIdx];
              const effectiveAmt = getRecognizedOmzetRowAmount(item);
              if (effectiveAmt <= 0 && item.amount_app <= 0 && item.amount_cashier <= 0) continue;

              const pm = await this.resolvePaymentMethodId(conn, branchId, item);
              if (!pm) continue;
              // Opsi 1: Payment methods flagged `is_dp_settlement = 1` are recognized as sales omzet on pickup day,
              // while actual cash/bank balance is already credited from dp_deposit on transfer date.
              const isDpChannel = Boolean(pm.is_dp_settlement);
              const bankId = isDpChannel ? null : (item.bank_account_id || pm.default_bank_account_id || null);
              // Simpan Beepos apa adanya (0 tetap 0). Jangan fallback ke amount_app,
              // karena detail transaksi & mutasi kas harus ikut angka yang diakui.
              const persistedCashier = toNum(item.amount_cashier);
              // Avoid storing 0.00 across all rows when PB1 is set at summary level (pb1Amount > 0), so t.pb1 isn't shadowed
              const tidPb1 = useChannelPb1 ? item.pb1_amount : (pb1Amount > 0 ? null : 0);

              const [insTid] = await conn.execute(
                `INSERT INTO transaction_income_details (transaction_id, payment_method_id, bank_account_id, amount_app, amount_cashier, pb1_amount, lampiran)
                 VALUES (?, ?, ?, ?, ?, ?, ?)`,
                [linkedTxId, pm.id, bankId, item.amount_app, persistedCashier, tidPb1, item.lampiranJson]
              );
              createdIncomeDetails.push({
                id: insTid.insertId,
                payment_method_id: pm.id,
                channel_name: item.channel_name,
                omzet_item_index: itemIdx
              });
            }

            if (salesChannelItems.length > 0) {
              await this._syncTransactionSalesChannels(conn, {
                linkedTxId,
                salesChannelItems,
                createdIncomeDetails
              });
            }

            await conn.execute(
              `UPDATE cashier_daily_reports SET omzet_transaction_id = ?, last_synced_at = NOW() WHERE id = ?`,
              [linkedTxId, reportId]
            );

            // Attach any pending Input Piutang Mitra rows for this report onto the Omzet transaction
            await this._attachPendingPiutangItemsToOmzetTx(conn, {
              reportId,
              omzetTxId: linkedTxId
            });
          }
        }
      }

      // Compute diff and write audit log
      const nextSnapshot = {
        report: headerData,
        omzet_items: omzetItems,
        sales_channel_items: salesChannelItems,
        sold_items: soldItems,
        entertainments,
        goods_receipts: goodsReceipts,
        manual_goods_receipts: manualReceipts ?? prevSnapshot?.manual_goods_receipts ?? [],
        dp_orders: dpOrders,
        admin_orders: adminOrders,
        offline_orders: offlineOrders,
        refund_items: prevSnapshot?.refund_items || []
      };

      const changes = isUpdate ? computeReportDiff(prevSnapshot, nextSnapshot) : [
        { field: 'omzet_gross', label: 'Total Omzet Penjualan', oldValue: null, newValue: omzetGross },
        { field: 'total_customer', label: 'Total Customer (TC)', oldValue: null, newValue: totalCustomer },
        { field: 'status', label: 'Status Laporan', oldValue: null, newValue: nextStatus }
      ];

      if (syncLogNote) {
        changes.push({ field: 'omzet_transaction_id', label: 'Sinkronisasi Kas', oldValue: existingOmzetTxId || null, newValue: linkedTxId });
      }

      // Jika laporan final disimpan/diperbaiki (non-draft), tandai catatan minta revisi sebelumnya sebagai selesai
      let resolvedRevisionNote = '';
      if (isUpdate && nextStatus !== 'draft') {
        const [revRes] = await conn.execute(
          `UPDATE cashier_report_notes SET is_resolved = 1
           WHERE report_id = ? AND note_type = 'revisi' AND is_resolved = 0`,
          [reportId]
        );
        if (revRes.affectedRows > 0) {
          resolvedRevisionNote = `${revRes.affectedRows} catatan revisi ditandai selesai.`;
        }
      }

      const action = isUpdate ? 'update_report' : 'create_report';
      const baseSummary = isUpdate
        ? `Memperbarui laporan kasir tanggal ${dateStr} (${changes.length} perubahan)`
        : `Membuat laporan harian kasir tanggal ${dateStr} — Omzet ${formatCurrencySimple(omzetGross)}`;
      const extraNotes = [syncLogNote, resolvedRevisionNote].filter(Boolean).join(' ');
      const summary = extraNotes ? `${baseSummary}. ${extraNotes}` : baseSummary;

      await conn.execute(
        `INSERT INTO cashier_report_logs (report_id, branch_id, report_date, user_id, user_name, user_role, action, summary, changes)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          reportId,
          branchId,
          dateStr,
          user?.id || null,
          user?.name || user?.email || 'Sistem',
          user?.role || '',
          action,
          summary.slice(0, 500),
          JSON.stringify(changes)
        ]
      );

      return reportId;
    });

    return this.getReportSnapshotById(resultId);
  }

  static async isDateLocked(branchId, reportDate) {
    await ensureReportLockColumns();
    const dateStr = sanitizeDateOnly(reportDate);
    if (!dateStr) return { is_locked: false, locked_by_name: null, locked_at: null };
    const rows = await query(
      `SELECT cdr.is_locked, cdr.locked_at, COALESCE(ul.name, ul.email) as locked_by_name
       FROM cashier_daily_reports cdr
       LEFT JOIN users ul ON cdr.locked_by = ul.id
       WHERE cdr.branch_id = ? AND cdr.report_date = ?
       LIMIT 1`,
      [branchId, dateStr]
    );
    const row = rows && rows[0];
    return {
      is_locked: Boolean(row?.is_locked),
      locked_by_name: row?.locked_by_name || null,
      locked_at: row?.locked_at || null
    };
  }

  static async toggleDateLock({ branchId, reportDate, isLocked, user }) {
    await ensureReportLockColumns();
    const dateStr = sanitizeDateOnly(reportDate);
    if (!dateStr) {
      const err = new Error('Tanggal laporan tidak valid');
      err.statusCode = 400;
      throw err;
    }

    const nextLocked = Boolean(isLocked);

    await dbTransaction(async (conn) => {
      const [existingRows] = await conn.execute(
        `SELECT id, is_locked FROM cashier_daily_reports WHERE branch_id = ? AND report_date = ? LIMIT 1`,
        [branchId, dateStr]
      );

      let reportId;
      if (existingRows.length > 0) {
        reportId = existingRows[0].id;
        if (nextLocked) {
          await conn.execute(
            `UPDATE cashier_daily_reports SET is_locked = 1, locked_by = ?, locked_at = NOW() WHERE id = ?`,
            [user?.id || null, reportId]
          );
        } else {
          await conn.execute(
            `UPDATE cashier_daily_reports SET is_locked = 0, locked_by = NULL, locked_at = NULL WHERE id = ?`,
            [reportId]
          );
        }
      } else {
        const [ins] = await conn.execute(
          `INSERT INTO cashier_daily_reports (branch_id, report_date, status, is_locked, locked_by, locked_at, auto_sync_omzet)
           VALUES (?, ?, 'draft', ?, ?, ${nextLocked ? 'NOW()' : 'NULL'}, 1)`,
          [branchId, dateStr, nextLocked ? 1 : 0, nextLocked ? (user?.id || null) : null]
        );
        reportId = ins.insertId;
      }

      const action = nextLocked ? 'lock_report' : 'unlock_report';
      const summary = nextLocked
        ? `Mengunci laporan kasir tanggal ${dateStr} (kasir tidak dapat mengubah data)`
        : `Membuka kunci laporan kasir tanggal ${dateStr} (kasir dapat mengubah data kembali)`;

      await conn.execute(
        `INSERT INTO cashier_report_logs (report_id, branch_id, report_date, user_id, user_name, user_role, action, summary, changes)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          reportId,
          branchId,
          dateStr,
          user?.id || null,
          user?.name || user?.email || 'Admin',
          user?.role || '',
          action,
          summary.slice(0, 500),
          JSON.stringify([
            {
              field: 'is_locked',
              label: 'Kunci Tanggal Kasir',
              oldValue: existingRows.length > 0 ? Boolean(existingRows[0].is_locked) : false,
              newValue: nextLocked
            }
          ])
        ]
      );
    });

    return this.getDailyReport(branchId, dateStr);
  }

  static async _normalizeAndValidateSalesChannels(
    conn,
    { branchId, rawItems, omzetItems, omzetGross, channelGross = null, pmMap = new Map(), validateWhenPresentOnly = true, requireFullWhenOmzetPositive = false, requireActiveChannels = false }
  ) {
    const [branchScRows] = await conn.execute(
      `SELECT id, name FROM sales_channels WHERE branch_id = ? AND status_deleted = 0 AND is_active = 1`,
      [branchId]
    );
    const scMap = new Map(branchScRows.map((s) => [Number(s.id), s]));

    const rawSalesChannelItems = Array.isArray(rawItems) ? rawItems : [];
    const salesChannelItems = rawSalesChannelItems
      .filter((sc) => sc && sc.sales_channel_id && toNum(sc.amount) > 0)
      .map((sc, idx) => {
        const scId = parseInt(sc.sales_channel_id, 10);
        const dbSc = scMap.get(scId);
        const omzetIdx =
          sc.omzet_item_index !== undefined && sc.omzet_item_index !== null && sc.omzet_item_index !== ''
            ? parseInt(sc.omzet_item_index, 10)
            : null;
        const srcItem = Number.isFinite(omzetIdx) && omzetItems[omzetIdx] ? omzetItems[omzetIdx] : null;
        const pmId = srcItem
          ? srcItem.payment_method_id
          : (sc.payment_method_id ? parseInt(sc.payment_method_id, 10) : null);
        const pmName = srcItem
          ? srcItem.channel_name
          : (sc.payment_method_name ? String(sc.payment_method_name).trim() : (pmId && pmMap.get(pmId)?.name) || '');
        const scPb1 =
          sc.pb1_amount !== undefined && sc.pb1_amount !== null && sc.pb1_amount !== ''
            ? round2(sc.pb1_amount)
            : null;

        return {
          sales_channel_id: Number.isFinite(scId) ? scId : null,
          sales_channel_name: dbSc ? dbSc.name : String(sc.sales_channel_name || '').trim(),
          payment_method_id: pmId,
          payment_method_name: pmName,
          omzet_item_index: Number.isFinite(omzetIdx) ? omzetIdx : null,
          amount: round2(sc.amount),
          pb1_amount: scPb1,
          sort_order: idx
        };
      })
      .filter((sc) => sc.sales_channel_id);

    const effectiveChannelGross =
      channelGross !== null
        ? channelGross
        : round2(omzetItems.reduce((s, i) => s + getRecognizedOmzetRowAmount(i), 0));

    const shouldValidate =
      branchScRows.length > 0 &&
      omzetGross > 0 &&
      ((validateWhenPresentOnly && salesChannelItems.length > 0) || requireFullWhenOmzetPositive);

    if (requireActiveChannels && omzetGross > 0) {
      let message;
      if (branchScRows.length === 0) message = 'Aktifkan minimal satu Sales Channel untuk cabang ini sebelum mengirim laporan.';
      else if (salesChannelItems.length === 0) message = 'Isi Sales Channel sebelum mengirim laporan.';
      else if (salesChannelItems.some((item) => !scMap.has(item.sales_channel_id))) {
        message = 'Pilih Sales Channel yang aktif di cabang ini.';
      }
      if (message) {
        const error = new Error(message);
        error.statusCode = 400;
        throw error;
      }
    }

    if (shouldValidate) {
      const totalAllocated = round2(salesChannelItems.reduce((s, r) => s + r.amount, 0));
      if (Math.abs(totalAllocated - omzetGross) > 1) {
        const err = new Error(
          `Alokasi Rincian Sales Channel wajib sama 100% dengan Total Omzet (${formatCurrencySimple(totalAllocated)} / ${formatCurrencySimple(omzetGross)}).`
        );
        err.statusCode = 400;
        throw err;
      }

      if (effectiveChannelGross > 0) {
        for (let i = 0; i < omzetItems.length; i++) {
          const oi = omzetItems[i];
          const targetAmt = getRecognizedOmzetRowAmount(oi);
          if (targetAmt <= 0) continue;

          const srcAllocated = round2(
            salesChannelItems
              .filter((sc) => {
                if (sc.omzet_item_index !== null) return sc.omzet_item_index === i;
                if (sc.payment_method_id && oi.payment_method_id) {
                  return Number(sc.payment_method_id) === Number(oi.payment_method_id);
                }
                return (
                  sc.payment_method_name.toLowerCase().trim() ===
                  String(oi.channel_name || '').toLowerCase().trim()
                );
              })
              .reduce((s, r) => s + r.amount, 0)
          );

          if (Math.abs(srcAllocated - targetAmt) > 1) {
            const err = new Error(
              `Alokasi Sales Channel untuk "${oi.channel_name}" belum sesuai (${formatCurrencySimple(srcAllocated)} / ${formatCurrencySimple(targetAmt)}).`
            );
            err.statusCode = 400;
            throw err;
          }
        }
      }
    }

    return { salesChannelItems, branchScRows };
  }

  static async _syncTransactionSalesChannels(conn, { linkedTxId, salesChannelItems, createdIncomeDetails }) {
    await conn.execute(`DELETE FROM transaction_sales_channels WHERE transaction_id = ?`, [linkedTxId]);
    for (const sc of salesChannelItems) {
      const matchedTid =
        (sc.omzet_item_index !== null
          ? createdIncomeDetails.find((cid) => cid.omzet_item_index === sc.omzet_item_index)
          : null) ||
        (sc.payment_method_id
          ? createdIncomeDetails.find((cid) => Number(cid.payment_method_id) === Number(sc.payment_method_id))
          : null) ||
        createdIncomeDetails.find(
          (cid) =>
            String(cid.channel_name || '').toLowerCase().trim() ===
            String(sc.payment_method_name || '').toLowerCase().trim()
        ) ||
        (createdIncomeDetails.length === 1 ? createdIncomeDetails[0] : null);

      await conn.execute(
        `INSERT INTO transaction_sales_channels
         (transaction_id, sales_channel_id, payment_method_id, transaction_income_detail_id, amount, pb1_amount)
         VALUES (?, ?, ?, ?, ?, ?)`,
        [
          linkedTxId,
          sc.sales_channel_id,
          matchedTid ? matchedTid.payment_method_id : sc.payment_method_id,
          matchedTid ? matchedTid.id : null,
          sc.amount,
          sc.pb1_amount
        ]
      );
    }
  }

  /**
   * Update Rincian Sales Channel oleh Admin/Owner/Master langsung dari Rekap Laporan Kasir.
   * Menyimpan ke cashier_report_sales_channels sekaligus menyinkronkan transaction_sales_channels jika omzet_transaction_id tersedia.
   */
  static async updateReportSalesChannels({ reportId, branchId, salesChannelItems: rawItems, user }) {
    const prevSnapshot = await this.getReportSnapshotById(reportId);
    if (!prevSnapshot || Number(prevSnapshot.report.branch_id) !== Number(branchId)) {
      const err = new Error('Laporan kasir tidak ditemukan.');
      err.statusCode = 404;
      throw err;
    }

    const rep = prevSnapshot.report;
    const dateStr = sanitizeDateOnly(rep.report_date);

    await dbTransaction(async (conn) => {
      const [pmRows] = await conn.execute(
        `SELECT id, name, parent_id, default_bank_account_id, is_taxable FROM payment_methods WHERE branch_id = ? OR branch_id IS NULL`,
        [branchId]
      );
      const pmMap = new Map(pmRows.map((p) => [Number(p.id), p]));

      const omzetItems = (prevSnapshot.omzet_items || []).map((i) => ({
        payment_method_id: i.payment_method_id ? Number(i.payment_method_id) : null,
        channel_name: i.channel_name || 'Lainnya',
        amount_app: toNum(i.amount_app),
        amount_cashier: toNum(i.amount_cashier)
      }));

      const { salesChannelItems } = await this._normalizeAndValidateSalesChannels(conn, {
        branchId,
        rawItems,
        omzetItems,
        omzetGross: toNum(rep.omzet_gross),
        pmMap,
        validateWhenPresentOnly: false,
        requireFullWhenOmzetPositive: true
      });

      await conn.execute(`DELETE FROM cashier_report_sales_channels WHERE report_id = ?`, [reportId]);
      for (const sc of salesChannelItems) {
        await conn.execute(
          `INSERT INTO cashier_report_sales_channels
           (report_id, sales_channel_id, sales_channel_name, payment_method_id, payment_method_name, omzet_item_index, amount, pb1_amount, sort_order)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          [
            reportId,
            sc.sales_channel_id,
            sc.sales_channel_name,
            sc.payment_method_id,
            sc.payment_method_name,
            sc.omzet_item_index,
            sc.amount,
            sc.pb1_amount,
            sc.sort_order
          ]
        );
      }

      if (rep.omzet_transaction_id) {
        const [tidRows] = await conn.execute(
          `SELECT tid.id, tid.payment_method_id, pm.name as channel_name
           FROM transaction_income_details tid
           LEFT JOIN payment_methods pm ON tid.payment_method_id = pm.id
           WHERE tid.transaction_id = ?
           ORDER BY tid.id ASC`,
          [rep.omzet_transaction_id]
        );
        const createdIncomeDetails = tidRows.map((row) => ({
          id: row.id,
          payment_method_id: row.payment_method_id ? Number(row.payment_method_id) : null,
          channel_name: row.channel_name || '',
          omzet_item_index: null
        }));

        await this._syncTransactionSalesChannels(conn, {
          linkedTxId: rep.omzet_transaction_id,
          salesChannelItems,
          createdIncomeDetails
        });
      }

      const oldCount = (prevSnapshot.sales_channel_items || []).length;
      const summary = `Memperbarui Rincian Sales Channel tanggal ${dateStr} (${salesChannelItems.length} alokasi, total ${formatCurrencySimple(salesChannelItems.reduce((s, r) => s + r.amount, 0))})`;
      const changes = [
        {
          field: 'sales_channel_items',
          label: 'Rincian Sales Channel',
          oldValue: `${oldCount} baris`,
          newValue: `${salesChannelItems.length} baris`
        }
      ];

      await conn.execute(
        `INSERT INTO cashier_report_logs (report_id, branch_id, report_date, user_id, user_name, user_role, action, summary, changes)
         VALUES (?, ?, ?, ?, ?, ?, 'update_sales_channels', ?, ?)`,
        [
          reportId,
          branchId,
          dateStr,
          user?.id || null,
          user?.name || user?.email || 'Sistem',
          user?.role || '',
          summary.slice(0, 500),
          JSON.stringify(changes)
        ]
      );
    });

    return this.getReportSnapshotById(reportId);
  }

  static async addNote({ reportId, branchId, noteType, content, attachments = [], user }) {
    const allowedTypes = ['info', 'revisi', 'terverifikasi'];
    const safeType = allowedTypes.includes(noteType) ? noteType : 'info';
    const cleanAttachments = (Array.isArray(attachments) ? attachments : [])
      .map((u) => String(u || '').trim())
      .filter(Boolean);
    const attachmentsJson = cleanAttachments.length > 0 ? JSON.stringify(cleanAttachments) : null;

    return await dbTransaction(async (conn) => {
      const [reports] = await conn.execute(
        `SELECT id, branch_id, report_date, status FROM cashier_daily_reports WHERE id = ? AND branch_id = ? LIMIT 1`,
        [reportId, branchId]
      );
      if (reports.length === 0) {
        throw new Error('Laporan kasir tidak ditemukan');
      }
      const rep = reports[0];

      const [ins] = await conn.execute(
        `INSERT INTO cashier_report_notes (report_id, user_id, user_name, user_role, note_type, content, attachments, is_resolved)
         VALUES (?, ?, ?, ?, ?, ?, ?, 0)`,
        [reportId, user?.id || null, user?.name || user?.email || 'Admin', user?.role || 'admin', safeType, content || '', attachmentsJson]
      );

      if (safeType === 'revisi' && rep.status === 'reviewed') {
        await conn.execute(
          `UPDATE cashier_daily_reports SET status = 'submitted' WHERE id = ?`,
          [reportId]
        );
      } else if (safeType === 'terverifikasi') {
        await conn.execute(
          `UPDATE cashier_daily_reports SET status = 'reviewed' WHERE id = ?`,
          [reportId]
        );
        await conn.execute(
          `UPDATE cashier_report_notes SET is_resolved = 1
           WHERE report_id = ? AND note_type = 'revisi' AND is_resolved = 0`,
          [reportId]
        );
      }

      await conn.execute(
        `INSERT INTO cashier_report_logs (report_id, branch_id, report_date, user_id, user_name, user_role, action, summary, changes)
         VALUES (?, ?, ?, ?, ?, ?, 'add_note', ?, ?)`,
        [
          reportId,
          rep.branch_id,
          rep.report_date,
          user?.id || null,
          user?.name || user?.email || 'Admin',
          user?.role || 'admin',
          `Menambahkan catatan [${safeType}]: "${content.slice(0, 120)}${content.length > 120 ? '...' : ''}"`,
          JSON.stringify([{ field: 'note', label: `Catatan (${safeType})`, oldValue: null, newValue: content }])
        ]
      );

      const [noteRows] = await conn.execute(`SELECT * FROM cashier_report_notes WHERE id = ?`, [ins.insertId]);
      return {
        ...noteRows[0],
        attachments: parseJsonArraySafe(noteRows[0]?.attachments),
        is_resolved: Boolean(noteRows[0].is_resolved)
      };
    });
  }

  static async toggleNoteResolved({ noteId, branchId, isResolved, user }) {
    return await dbTransaction(async (conn) => {
      const [rows] = await conn.execute(
        `SELECT crn.*, cdr.branch_id, cdr.report_date
         FROM cashier_report_notes crn
         JOIN cashier_daily_reports cdr ON crn.report_id = cdr.id
         WHERE crn.id = ? AND cdr.branch_id = ?
         LIMIT 1`,
        [noteId, branchId]
      );
      if (rows.length === 0) {
        throw new Error('Catatan tidak ditemukan');
      }
      const note = rows[0];
      const nextResolved = isResolved ? 1 : 0;

      await conn.execute(`UPDATE cashier_report_notes SET is_resolved = ? WHERE id = ?`, [nextResolved, noteId]);

      await conn.execute(
        `INSERT INTO cashier_report_logs (report_id, branch_id, report_date, user_id, user_name, user_role, action, summary, changes)
         VALUES (?, ?, ?, ?, ?, ?, 'resolve_note', ?, ?)`,
        [
          note.report_id,
          note.branch_id,
          note.report_date,
          user?.id || null,
          user?.name || user?.email || 'User',
          user?.role || '',
          `${nextResolved ? 'Menandai catatan selesai' : 'Membuka kembali catatan'}: "${String(note.content).slice(0, 100)}"`,
          JSON.stringify([{ field: 'note_resolved', label: 'Status Catatan', oldValue: Boolean(note.is_resolved), newValue: Boolean(nextResolved) }])
        ]
      );

      return { id: Number(noteId), is_resolved: Boolean(nextResolved) };
    });
  }

  static async deleteNote({ noteId, branchId, user }) {
    return await dbTransaction(async (conn) => {
      const [rows] = await conn.execute(
        `SELECT crn.*, cdr.branch_id, cdr.report_date
         FROM cashier_report_notes crn
         JOIN cashier_daily_reports cdr ON crn.report_id = cdr.id
         WHERE crn.id = ? AND cdr.branch_id = ?
         LIMIT 1`,
        [noteId, branchId]
      );
      if (rows.length === 0) {
        throw new Error('Catatan tidak ditemukan');
      }
      const note = rows[0];
      await conn.execute(`DELETE FROM cashier_report_notes WHERE id = ?`, [noteId]);

      await conn.execute(
        `INSERT INTO cashier_report_logs (report_id, branch_id, report_date, user_id, user_name, user_role, action, summary, changes)
         VALUES (?, ?, ?, ?, ?, ?, 'delete_note', ?, ?)`,
        [
          note.report_id,
          note.branch_id,
          note.report_date,
          user?.id || null,
          user?.name || user?.email || 'User',
          user?.role || '',
          `Menghapus catatan [${note.note_type}]: "${String(note.content).slice(0, 100)}"`,
          JSON.stringify([{ field: 'note_deleted', label: 'Hapus Catatan', oldValue: note.content, newValue: null }])
        ]
      );

      return true;
    });
  }

  /**
   * Upsert/delete external order rows (e.g. from Pesan-BosGiL) into cashier_report_orders
   * idempotently by (report_id, order_section, external_source, external_reference_id)
   * without disturbing manual rows or other cashier report sections.
   */
  static async syncExternalOrders({
    branchId,
    reportDate,
    externalSource = 'pesan_bosgil',
    orders = [],
    deleteExternalRefs = [],
    user = null,
    preserveManualPaymentMethods = true
  }) {
    const dateStr = sanitizeDateOnly(reportDate);
    if (!dateStr) {
      const err = new Error('Format report_date tidak valid (wajib YYYY-MM-DD).');
      err.statusCode = 400;
      throw err;
    }

    await ensureOrderPaymentMethodColumns();

    return await dbTransaction(async (conn) => {
      const [existingRows] = await conn.execute(
        `SELECT id, status FROM cashier_daily_reports WHERE branch_id = ? AND report_date = ? LIMIT 1`,
        [branchId, dateStr]
      );

      let reportId;
      let createdReport = false;

      if (existingRows.length > 0) {
        reportId = existingRows[0].id;
      } else {
        // Skip creating an empty draft report if there is nothing to upsert
        if (!Array.isArray(orders) || orders.length === 0) {
          return {
            report_id: null,
            branch_id: Number(branchId),
            report_date: dateStr,
            created_report: false,
            upserted: 0,
            deleted: 0,
            admin_pesanan_total: 0
          };
        }

        const legacySnapshot = await this.getLegacyOmzetSnapshot(branchId, dateStr);
        if (legacySnapshot && legacySnapshot.report?.tx_count === 1) {
          const lr = legacySnapshot.report;
          const [ins] = await conn.execute(
            `INSERT INTO cashier_daily_reports (
               branch_id, report_date, created_by_names, submitted_by, status,
               total_customer, apc, omzet_gross, pb1_amount, omzet_net,
               omzet_sales_app, omzet_sales_cashier, omzet_sales_notes, omzet_sales_lampiran,
               cash_omzet, kasir_notes, omzet_transaction_id, auto_sync_omzet
             ) VALUES (?, ?, ?, ?, 'submitted', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1)`,
            [
              branchId,
              dateStr,
              lr.created_by_names || null,
              lr.submitted_by || user?.id || null,
              lr.total_customer || 0,
              lr.apc || 0,
              lr.omzet_gross || 0,
              lr.pb1_amount || 0,
              lr.omzet_net || 0,
              lr.omzet_sales_app ?? null,
              lr.omzet_sales_cashier ?? null,
              lr.omzet_sales_notes || null,
              Array.isArray(lr.omzet_sales_lampiran) && lr.omzet_sales_lampiran.length > 0
                ? JSON.stringify(lr.omzet_sales_lampiran)
                : null,
              lr.cash_omzet || 0,
              lr.kasir_notes || null,
              lr.omzet_transaction_id || null
            ]
          );
          reportId = ins.insertId;

          for (const oi of legacySnapshot.omzet_items || []) {
            await conn.execute(
              `INSERT INTO cashier_report_omzet_items
               (report_id, payment_method_id, channel_name, bank_account_id, amount_app, amount_cashier, is_taxable, pb1_amount, sort_order, notes, lampiran)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
              [
                reportId,
                oi.payment_method_id || null,
                oi.channel_name || 'Lainnya',
                oi.bank_account_id || null,
                toNum(oi.amount_app),
                toNum(oi.amount_cashier),
                oi.is_taxable ? 1 : 0,
                toNum(oi.pb1_amount),
                oi.sort_order || 0,
                oi.notes || '',
                JSON.stringify(Array.isArray(oi.lampiran) ? oi.lampiran : [])
              ]
            );
          }

          for (const sc of legacySnapshot.sales_channel_items || []) {
            await conn.execute(
              `INSERT INTO cashier_report_sales_channels
               (report_id, sales_channel_id, sales_channel_name, payment_method_id, payment_method_name, omzet_item_index, amount, pb1_amount, sort_order)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
              [
                reportId,
                sc.sales_channel_id || null,
                sc.sales_channel_name || '',
                sc.payment_method_id || null,
                sc.payment_method_name || '',
                sc.omzet_item_index ?? null,
                toNum(sc.amount),
                sc.pb1_amount !== null && sc.pb1_amount !== undefined ? toNum(sc.pb1_amount) : null,
                sc.sort_order || 0
              ]
            );
          }
        } else {
          const initialStatus = legacySnapshot ? 'submitted' : 'draft';
          const [ins] = await conn.execute(
            `INSERT INTO cashier_daily_reports (branch_id, report_date, created_by_names, submitted_by, status, auto_sync_omzet)
             VALUES (?, ?, ?, ?, ?, 1)`,
            [
              branchId,
              dateStr,
              legacySnapshot?.report?.created_by_names || null,
              legacySnapshot?.report?.submitted_by || user?.id || null,
              initialStatus
            ]
          );
          reportId = ins.insertId;
        }
        createdReport = true;
      }

      const [branchBankRows] = await conn.execute(
        `SELECT ba.id, ba.name, ba.type
         FROM bank_accounts ba
         WHERE ba.is_active = 1 AND ba.type != 'savings'
           AND (
             ba.branch_id = ?
             OR EXISTS (
               SELECT 1 FROM bank_account_branches bab
               WHERE bab.bank_account_id = ba.id AND bab.branch_id = ?
             )
           )
         ORDER BY ba.id ASC`,
        [branchId, branchId]
      );
      const [branchPaymentMethodRows] = await conn.execute(
        `SELECT pm.id, pm.name, pm.parent_id, pm.is_dp_settlement, pm.default_bank_account_id, ba.name as default_bank_account_name
         FROM payment_methods pm
         LEFT JOIN bank_accounts ba ON pm.default_bank_account_id = ba.id
         WHERE (pm.branch_id = ? OR pm.branch_id IS NULL) AND pm.is_active = 1
         ORDER BY pm.sort_order ASC, pm.name ASC, pm.id ASC`,
        [branchId]
      );
      const pmById = new Map(branchPaymentMethodRows.map((pm) => [Number(pm.id), pm]));

      let deletedCount = 0;
      const cleanDeleteRefs = (Array.isArray(deleteExternalRefs) ? deleteExternalRefs : [])
        .map((r) => String(r || '').trim())
        .filter(Boolean);

      if (cleanDeleteRefs.length > 0) {
        const placeholders = cleanDeleteRefs.map(() => '?').join(',');
        const [delRes] = await conn.execute(
          `DELETE FROM cashier_report_orders
           WHERE report_id = ? AND external_source = ? AND external_reference_id IN (${placeholders})`,
          [reportId, externalSource, ...cleanDeleteRefs]
        );
        deletedCount = delRes.affectedRows || 0;
      }

      const [maxOrderRows] = await conn.execute(
        `SELECT COALESCE(MAX(sort_order), -1) as max_sort FROM cashier_report_orders WHERE report_id = ?`,
        [reportId]
      );
      let nextSortOrder = Number(maxOrderRows[0]?.max_sort ?? -1) + 1;

      let upsertedCount = 0;
      for (const raw of Array.isArray(orders) ? orders : []) {
        const section = raw.order_section === 'dp_deposit' ? 'dp_deposit' : 'admin_pesanan';
        const extRef = raw.external_reference_id ? String(raw.external_reference_id).trim() : null;
        if (!extRef) continue;

        const productTotal = round2(raw.product_total_amount);
        const bca = round2(raw.tf_bca_amount);
        const mandiri = round2(raw.tf_mandiri_amount);
        const dpAmt = round2(raw.dp_amount);
        const settlementAmt = round2(raw.settlement_amount);
        const ongkirBca = round2(raw.ongkir_bca_amount);
        const ongkirMandiri = round2(raw.ongkir_mandiri_amount);
        const ongkirAmt = round2(
          raw.ongkir_amount !== undefined && raw.ongkir_amount !== null
            ? raw.ongkir_amount
            : (ongkirBca + ongkirMandiri)
        );
        const computedTotal = section === 'dp_deposit'
          ? (productTotal + ongkirAmt)
          : (bca + mandiri + ongkirBca + ongkirMandiri);
        const totalAmt = toNum(raw.total_amount) > 0 ? round2(raw.total_amount) : computedTotal;

        let dpResolved = resolveOrderPaymentMethod({
          rawPaymentMethodId: raw.dp_payment_method_id,
          rawBankAccountId: raw.bank_account_id,
          rawChannelText: raw.dp_channel,
          paymentMethods: branchPaymentMethodRows,
          bankAccounts: branchBankRows,
          context: 'dp',
          allowKeywordFallback: true,
          // Pakai method asli dari sumber (mis. "DP BCA CV Admin"), bukan dipaksa ke "TF ...".
          preferDirectBank: false
        });
        if (section === 'dp_deposit' && !dpResolved.bank_account_id) {
          // Method DP biasanya nggak punya rekening default. Ambil rekening dari
          // method transfer langsung supaya deposit tetap masuk ke rekening yang sama.
          const directBankResolved = resolveOrderPaymentMethod({
            rawPaymentMethodId: raw.dp_payment_method_id,
            rawBankAccountId: raw.bank_account_id,
            rawChannelText: raw.dp_channel,
            paymentMethods: branchPaymentMethodRows,
            bankAccounts: branchBankRows,
            context: 'dp',
            allowKeywordFallback: true,
            preferDirectBank: true
          });
          dpResolved = {
            ...dpResolved,
            bank_account_id: directBankResolved.bank_account_id,
            bank_account_name: directBankResolved.bank_account_name
          };
        }
        let settlementResolved = resolveOrderPaymentMethod({
          rawPaymentMethodId: raw.settlement_payment_method_id,
          rawBankAccountId: raw.settlement_bank_account_id,
          rawChannelText: raw.settlement_channel,
          paymentMethods: branchPaymentMethodRows,
          bankAccounts: branchBankRows,
          context: 'settlement',
          allowKeywordFallback: true
        });

        const [existingOrder] = await conn.execute(
          `SELECT id, dp_payment_method_id, settlement_payment_method_id, notes
           FROM cashier_report_orders
           WHERE report_id = ? AND order_section = ? AND external_source = ? AND external_reference_id = ?
           LIMIT 1`,
          [reportId, section, externalSource, extRef]
        );

        // Option A + toggle:
        // - If preserveManualPaymentMethods === false -> always overwrite from external source.
        // - If preserveManualPaymentMethods === true  -> only keep manual Cara Pembayaran when
        //   the incoming source has no explicit payment_method_id and uses a generic label
        //   (e.g. "TF BCA" without "admin"/"online"/"kasir"/"lama") in the same bank family.
        const isSpecificChannelText = (rawText) => {
          const lower = String(rawText || '').toLowerCase().replace(/\s+/g, ' ').trim();
          if (!lower) return false;
          return (
            /\b(admin|online|kasir|lama|edc|qris|livin|shopee|grab|cash|tunai)\b/.test(lower) ||
            lower.includes('go resto')
          );
        };

        if (preserveManualPaymentMethods && existingOrder.length > 0) {
          const ex = existingOrder[0];
          const existingDpPmId = ex.dp_payment_method_id ? Number(ex.dp_payment_method_id) : null;
          const hasExplicitIncomingDpPmId = Boolean(
            raw.dp_payment_method_id && pmById.has(Number(raw.dp_payment_method_id))
          );
          if (
            existingDpPmId &&
            pmById.has(existingDpPmId) &&
            !hasExplicitIncomingDpPmId &&
            !isSpecificChannelText(raw.dp_channel)
          ) {
            const existingDpPm = pmById.get(existingDpPmId);
            const incomingFamily = detectBankFamily(raw.dp_channel);
            const existingFamily = detectBankFamily(existingDpPm.name);
            if (incomingFamily && existingFamily && incomingFamily === existingFamily) {
              dpResolved = resolveOrderPaymentMethod({
                rawPaymentMethodId: existingDpPmId,
                paymentMethods: branchPaymentMethodRows,
                bankAccounts: branchBankRows,
                context: 'dp',
                allowKeywordFallback: false
              });
            }
          }

          const existingSetPmId = ex.settlement_payment_method_id ? Number(ex.settlement_payment_method_id) : null;
          const hasExplicitIncomingSetPmId = Boolean(
            raw.settlement_payment_method_id && pmById.has(Number(raw.settlement_payment_method_id))
          );
          if (
            existingSetPmId &&
            pmById.has(existingSetPmId) &&
            !hasExplicitIncomingSetPmId &&
            !isSpecificChannelText(raw.settlement_channel)
          ) {
            const existingSetPm = pmById.get(existingSetPmId);
            const incomingSetFamily = detectBankFamily(raw.settlement_channel);
            const existingSetFamily = detectBankFamily(existingSetPm.name);
            if (incomingSetFamily && existingSetFamily && incomingSetFamily === existingSetFamily) {
              settlementResolved = resolveOrderPaymentMethod({
                rawPaymentMethodId: existingSetPmId,
                paymentMethods: branchPaymentMethodRows,
                bankAccounts: branchBankRows,
                context: 'settlement',
                allowKeywordFallback: false
              });
            }
          }
        }

        if (section === 'dp_deposit' && !dpResolved.bank_account_id && (dpResolved.channel_name || raw.dp_channel)) {
          const directDpBank = resolveOrderPaymentMethod({
            rawPaymentMethodId: null,
            rawBankAccountId: raw.bank_account_id,
            rawChannelText: dpResolved.channel_name || raw.dp_channel,
            paymentMethods: branchPaymentMethodRows,
            bankAccounts: branchBankRows,
            context: 'dp',
            allowKeywordFallback: true,
            preferDirectBank: true
          });
          if (directDpBank.bank_account_id) {
            dpResolved = {
              ...dpResolved,
              bank_account_id: directDpBank.bank_account_id,
              bank_account_name: directDpBank.bank_account_name
            };
          }
        }
        if (section === 'dp_deposit' && !settlementResolved.bank_account_id && (settlementResolved.channel_name || raw.settlement_channel)) {
          const directSetBank = resolveOrderPaymentMethod({
            rawPaymentMethodId: null,
            rawBankAccountId: raw.settlement_bank_account_id,
            rawChannelText: settlementResolved.channel_name || raw.settlement_channel,
            paymentMethods: branchPaymentMethodRows,
            bankAccounts: branchBankRows,
            context: 'settlement',
            allowKeywordFallback: true,
            preferDirectBank: true
          });
          if (directSetBank.bank_account_id) {
            settlementResolved = {
              ...settlementResolved,
              bank_account_id: directSetBank.bank_account_id,
              bank_account_name: directSetBank.bank_account_name
            };
          }
        }

        const rawExtra = raw.extra_data && typeof raw.extra_data === 'object' ? raw.extra_data : {};
        const accountHolderName = String(
          raw.account_holder_name !== undefined
            ? raw.account_holder_name
            : (rawExtra.account_holder_name || '')
        ).trim();
        const cleanExtra = { ...rawExtra };
        if (accountHolderName) {
          cleanExtra.account_holder_name = accountHolderName;
        } else {
          delete cleanExtra.account_holder_name;
        }
        const extraDataJson = Object.keys(cleanExtra).length > 0 ? JSON.stringify(cleanExtra) : null;

        let resolvedNotes = raw.notes ? String(raw.notes).trim() : null;
        if (externalSource === 'pesan_bosgil') {
          if (preserveManualPaymentMethods && existingOrder.length > 0) {
            const existingNotes = existingOrder[0].notes ? String(existingOrder[0].notes).trim() : '';
            resolvedNotes = existingNotes && !existingNotes.startsWith('[BosGil #') ? existingNotes : null;
          } else {
            resolvedNotes = null;
          }
        }

        const rowParams = [
          String(raw.customer_name || '').trim(),
          raw.planned_pickup_date ? String(raw.planned_pickup_date).trim() : null,
          productTotal,
          bca,
          mandiri,
          dpAmt,
          raw.dp_transfer_date ? String(raw.dp_transfer_date).trim() : null,
          dpResolved.channel_name,
          dpResolved.payment_method_id,
          dpResolved.bank_account_id,
          settlementAmt,
          raw.settlement_transfer_date ? String(raw.settlement_transfer_date).trim() : null,
          settlementResolved.channel_name,
          settlementResolved.payment_method_id,
          settlementResolved.bank_account_id,
          ongkirBca,
          ongkirMandiri,
          ongkirAmt,
          totalAmt,
          raw.pickup_date ? String(raw.pickup_date).trim() : null,
          resolvedNotes,
          extraDataJson
        ];

        if (existingOrder.length > 0) {
          await conn.execute(
            `UPDATE cashier_report_orders SET
               customer_name = ?, planned_pickup_date = ?, product_total_amount = ?,
               tf_bca_amount = ?, tf_mandiri_amount = ?, dp_amount = ?, dp_transfer_date = ?, dp_channel = ?, dp_payment_method_id = ?, bank_account_id = ?,
               settlement_amount = ?, settlement_transfer_date = ?, settlement_channel = ?, settlement_payment_method_id = ?, settlement_bank_account_id = ?,
               ongkir_bca_amount = ?, ongkir_mandiri_amount = ?, ongkir_amount = ?, total_amount = ?, pickup_date = ?, notes = ?,
               extra_data = ?
             WHERE id = ?`,
            [...rowParams, existingOrder[0].id]
          );
        } else {
          await conn.execute(
            `INSERT INTO cashier_report_orders
             (report_id, order_section, customer_name, planned_pickup_date, product_total_amount,
              tf_bca_amount, tf_mandiri_amount, dp_amount, dp_transfer_date, dp_channel, dp_payment_method_id, bank_account_id,
              settlement_amount, settlement_transfer_date, settlement_channel, settlement_payment_method_id, settlement_bank_account_id,
              ongkir_bca_amount, ongkir_mandiri_amount, ongkir_amount, total_amount, pickup_date, notes, extra_data,
              external_reference_id, external_source, sort_order)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            [reportId, section, ...rowParams, extRef, externalSource, nextSortOrder++]
          );
        }
        upsertedCount += 1;
      }

      // Clean up stale duplicates of the same external_reference_id on other dates (e.g. when order date changed)
      const upsertedExtRefs = Array.from(
        new Set(
          (Array.isArray(orders) ? orders : [])
            .map((raw) => (raw?.external_reference_id ? String(raw.external_reference_id).trim() : ''))
            .filter(Boolean)
        )
      );
      if (upsertedExtRefs.length > 0) {
        const refPlaceholders = upsertedExtRefs.map(() => '?').join(',');
        const [staleOtherDateRows] = await conn.execute(
          `SELECT cro.id, cro.report_id
           FROM cashier_report_orders cro
           JOIN cashier_daily_reports cdr ON cro.report_id = cdr.id
           WHERE cdr.branch_id = ?
             AND cro.report_id != ?
             AND cro.external_source = ?
             AND cro.external_reference_id IN (${refPlaceholders})`,
          [branchId, reportId, externalSource, ...upsertedExtRefs]
        );
        if (staleOtherDateRows.length > 0) {
          const staleIds = staleOtherDateRows.map((r) => r.id);
          const staleReportIds = [...new Set(staleOtherDateRows.map((r) => r.report_id))];
          const idPlaceholders = staleIds.map(() => '?').join(',');
          await conn.execute(
            `DELETE FROM cashier_report_orders WHERE id IN (${idPlaceholders})`,
            staleIds
          );
          for (const staleReportId of staleReportIds) {
            const [staleSumRows] = await conn.execute(
              `SELECT COALESCE(SUM(tf_bca_amount + tf_mandiri_amount), 0) as total_admin
               FROM cashier_report_orders
               WHERE report_id = ? AND order_section = 'admin_pesanan'`,
              [staleReportId]
            );
            await conn.execute(
              `UPDATE cashier_daily_reports SET admin_pesanan_total = ? WHERE id = ?`,
              [round2(staleSumRows[0]?.total_admin || 0), staleReportId]
            );
          }
        }
      }

      // Recompute admin_pesanan_total from all admin_pesanan rows (synced + manual)
      const [sumRows] = await conn.execute(
        `SELECT COALESCE(SUM(tf_bca_amount + tf_mandiri_amount), 0) as total_admin
         FROM cashier_report_orders
         WHERE report_id = ? AND order_section = 'admin_pesanan'`,
        [reportId]
      );
      const adminPesananTotal = round2(sumRows[0]?.total_admin || 0);

      await conn.execute(
        `UPDATE cashier_daily_reports SET admin_pesanan_total = ? WHERE id = ?`,
        [adminPesananTotal, reportId]
      );

      if (upsertedCount > 0 || deletedCount > 0) {
        await conn.execute(
          `INSERT INTO cashier_report_logs (report_id, branch_id, report_date, user_id, user_name, user_role, action, summary, changes)
           VALUES (?, ?, ?, ?, ?, ?, 'external_sync', ?, ?)`,
          [
            reportId,
            branchId,
            dateStr,
            user?.id || null,
            user?.name || 'Sync Pesan BosGil',
            user?.role || 'system',
            `Sinkronisasi otomatis ${externalSource}: ${upsertedCount} data diperbarui/ditambahkan, ${deletedCount} dihapus (${preserveManualPaymentMethods ? 'pertahankan edit manual generik' : 'timpa penuh dari sumber'}).`,
            JSON.stringify([{ field: 'external_sync', label: 'Sync Pesan BosGil', oldValue: null, newValue: { upserted: upsertedCount, deleted: deletedCount, preserve_manual: preserveManualPaymentMethods } }])
          ]
        );
      }

      return {
        report_id: reportId,
        branch_id: Number(branchId),
        report_date: dateStr,
        created_report: createdReport,
        upserted: upsertedCount,
        deleted: deletedCount,
        admin_pesanan_total: adminPesananTotal
      };
    });
  }

  /**
   * Delete external synced order rows across reports (e.g., when an order is deleted or date changes).
   */
  static async deleteExternalOrdersByRef({
    branchId = null,
    reportDate = null,
    externalSource = 'pesan_bosgil',
    externalReferenceIds = []
  }) {
    const cleanRefs = (Array.isArray(externalReferenceIds) ? externalReferenceIds : [])
      .map((r) => String(r || '').trim())
      .filter(Boolean);
    if (cleanRefs.length === 0) return { deleted: 0 };

    return await dbTransaction(async (conn) => {
      const placeholders = cleanRefs.map(() => '?').join(',');
      let sql = `
        SELECT cro.id, cro.report_id
        FROM cashier_report_orders cro
        JOIN cashier_daily_reports cdr ON cro.report_id = cdr.id
        WHERE cro.external_source = ?
          AND cro.external_reference_id IN (${placeholders})
      `;
      const params = [externalSource, ...cleanRefs];

      if (branchId) {
        sql += ` AND cdr.branch_id = ?`;
        params.push(branchId);
      }
      if (reportDate) {
        const dateStr = sanitizeDateOnly(reportDate);
        if (dateStr) {
          sql += ` AND cdr.report_date = ?`;
          params.push(dateStr);
        }
      }

      const [targetRows] = await conn.execute(sql, params);
      if (targetRows.length === 0) return { deleted: 0 };

      const rowIds = targetRows.map((r) => r.id);
      const affectedReportIds = [...new Set(targetRows.map((r) => r.report_id))];
      const idPlaceholders = rowIds.map(() => '?').join(',');

      const [delRes] = await conn.execute(
        `DELETE FROM cashier_report_orders WHERE id IN (${idPlaceholders})`,
        rowIds
      );

      for (const rId of affectedReportIds) {
        const [sumRows] = await conn.execute(
          `SELECT COALESCE(SUM(tf_bca_amount + tf_mandiri_amount), 0) as total_admin
           FROM cashier_report_orders
           WHERE report_id = ? AND order_section = 'admin_pesanan'`,
          [rId]
        );
        await conn.execute(
          `UPDATE cashier_daily_reports SET admin_pesanan_total = ? WHERE id = ?`,
          [round2(sumRows[0]?.total_admin || 0), rId]
        );
      }

      return { deleted: delRes.affectedRows || 0 };
    });
  }

  /**
   * Lookup order row + owning branch_id for permission checks.
   */
  static async getOrderById(orderId) {
    const rows = await query(
      `SELECT cro.id, cro.report_id, cro.order_section, cro.is_verified, cro.verified_by, cro.verified_at,
              cdr.branch_id, cdr.report_date
       FROM cashier_report_orders cro
       INNER JOIN cashier_daily_reports cdr ON cro.report_id = cdr.id
       WHERE cro.id = ?
       LIMIT 1`,
      [orderId]
    );
    return rows[0] || null;
  }

  /**
   * Toggle AR/Admin verification checklist status on a cashier_report_orders row.
   */
  static async toggleOrderVerification({ orderId, isVerified, user }) {
    const nextVerified = isVerified ? 1 : 0;
    const verifiedBy = nextVerified ? (user?.id || null) : null;
    const verifiedAt = nextVerified ? new Date() : null;

    await query(
      `UPDATE cashier_report_orders
       SET is_verified = ?, verified_by = ?, verified_at = ?
       WHERE id = ?`,
      [nextVerified, verifiedBy, verifiedAt, orderId]
    );

    const updatedRows = await query(
      `SELECT cro.id, cro.report_id, cro.order_section, cro.is_verified, cro.verified_by, cro.verified_at,
              COALESCE(uv.name, uv.email) as verified_by_name
       FROM cashier_report_orders cro
       LEFT JOIN users uv ON cro.verified_by = uv.id
       WHERE cro.id = ?
       LIMIT 1`,
      [orderId]
    );

    const row = updatedRows[0];
    if (!row) return null;
    return {
      id: Number(row.id),
      report_id: Number(row.report_id),
      order_section: row.order_section,
      is_verified: Boolean(row.is_verified),
      verified_by: row.verified_by ? Number(row.verified_by) : null,
      verified_by_name: row.verified_by_name || null,
      verified_at: row.verified_at || null
    };
  }

  /**
   * Lookup refund row + owning branch_id for permission checks.
   */
  static async _loadBranchPaymentOptions(conn, branchId) {
    const [branchBankRows] = await conn.execute(
      `SELECT ba.id, ba.name
       FROM bank_accounts ba
       WHERE ba.is_active = 1
         AND (
           ba.branch_id = ?
           OR (
             ba.type != 'savings'
             AND EXISTS (
               SELECT 1 FROM bank_account_branches bab
               WHERE bab.bank_account_id = ba.id AND bab.branch_id = ?
             )
           )
         )`,
      [branchId, branchId]
    );
    const [branchOrderPmRows] = await conn.execute(
      `SELECT pm.id, pm.name, pm.parent_id, pm.is_dp_settlement, pm.default_bank_account_id, ba.name as default_bank_account_name
       FROM payment_methods pm
       LEFT JOIN bank_accounts ba ON pm.default_bank_account_id = ba.id
       WHERE (pm.branch_id = ? OR pm.branch_id IS NULL) AND pm.is_active = 1
       ORDER BY pm.sort_order ASC, pm.name ASC, pm.id ASC`,
      [branchId]
    );
    return { branchBankRows, branchOrderPmRows };
  }

  static _normalizeAdminRefundEntry(entry, { branchOrderPmRows, branchBankRows, fallbackDate, rowLabel = '' }) {
    const validStatuses = new Set(['belum_refund', 'proses', 'sudah_refund']);
    const validBranchBankIds = new Set((branchBankRows || []).map((b) => Number(b.id)));

    const customerName = String(entry?.customer_name || '').trim();
    const accountHolderName = String(entry?.account_holder_name || '').trim() || null;
    if (!customerName && !accountHolderName) {
      const err = new Error(`${rowLabel}Nama Konsumen atau Nama Rekening wajib diisi.`);
      err.statusCode = 400;
      throw err;
    }

    const refundAmount = round2(entry?.refund_amount);
    if (refundAmount <= 0) {
      const err = new Error(`${rowLabel}Nominal refund wajib lebih dari 0.`);
      err.statusCode = 400;
      throw err;
    }

    const refundDate = sanitizeDateOnly(entry?.refund_date) || sanitizeDateOnly(fallbackDate) || null;
    const pmResolved = resolveOrderPaymentMethod({
      rawPaymentMethodId: entry?.payment_method_id,
      rawBankAccountId: entry?.bank_account_id,
      rawChannelText: entry?.payment_channel,
      paymentMethods: branchOrderPmRows,
      bankAccounts: branchBankRows,
      context: 'general',
      allowKeywordFallback: false
    });
    const parsedExplicitBankId = entry?.bank_account_id ? parseInt(entry.bank_account_id, 10) : null;
    const resolvedBankId =
      pmResolved.bank_account_id ||
      (parsedExplicitBankId && validBranchBankIds.has(parsedExplicitBankId) ? parsedExplicitBankId : null);

    const rawStatus = String(entry?.refund_status || 'sudah_refund').trim().toLowerCase();
    const refundStatus = validStatuses.has(rawStatus) ? rawStatus : 'sudah_refund';
    const notes = String(entry?.notes || '').trim() || null;

    return {
      customer_name: customerName || accountHolderName || '',
      account_holder_name: accountHolderName,
      refund_date: refundDate,
      refund_amount: refundAmount,
      payment_method_id: pmResolved.payment_method_id,
      payment_channel: pmResolved.channel_name || null,
      bank_account_id: resolvedBankId,
      refund_status: refundStatus,
      notes
    };
  }

  /**
   * Create one or more manual refund items by Admin/Owner/Master.
   * Automatically creates/finds the daily report row when reportId === 0.
   */
  static async createRefundItem({ reportId, reportDate, branchId, payload, user }) {
    const rawEntries = Array.isArray(payload?.items) ? payload.items : [payload];
    if (rawEntries.length === 0) {
      const err = new Error('Minimal 1 data refund wajib diisi.');
      err.statusCode = 400;
      throw err;
    }

    return await dbTransaction(async (conn) => {
      const reportRow = await this._ensureReportRowForDate(conn, {
        reportId,
        branchId,
        reportDate,
        user
      });
      if (!reportRow) {
        const err = new Error('Laporan kasir tidak ditemukan atau tanggal laporan tidak valid.');
        err.statusCode = 404;
        throw err;
      }

      const resolvedReportId = Number(reportRow.id);
      const dateStr = sanitizeDateOnly(reportRow.report_date);
      const { branchBankRows, branchOrderPmRows } = await this._loadBranchPaymentOptions(conn, branchId);

      const normalizedEntries = rawEntries.map((entry, idx) =>
        this._normalizeAdminRefundEntry(entry, {
          branchOrderPmRows,
          branchBankRows,
          fallbackDate: dateStr,
          rowLabel: rawEntries.length > 1 ? `Baris #${idx + 1}: ` : ''
        })
      );

      const [maxRows] = await conn.execute(
        `SELECT COALESCE(MAX(sort_order), -1) as max_sort FROM cashier_report_refunds WHERE report_id = ?`,
        [resolvedReportId]
      );
      let nextSortOrder = Number(maxRows[0]?.max_sort ?? -1) + 1;

      const insertedIds = [];
      for (const item of normalizedEntries) {
        const [ins] = await conn.execute(
          `INSERT INTO cashier_report_refunds
           (report_id, customer_name, account_holder_name, refund_date, refund_amount, payment_method_id, payment_channel, bank_account_id, refund_status, notes, is_verified, sort_order)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?)`,
          [
            resolvedReportId,
            item.customer_name,
            item.account_holder_name,
            item.refund_date,
            item.refund_amount,
            item.payment_method_id,
            item.payment_channel,
            item.bank_account_id,
            item.refund_status,
            item.notes,
            nextSortOrder++
          ]
        );
        insertedIds.push(ins.insertId);
      }

      const totalAmount = round2(normalizedEntries.reduce((s, r) => s + r.refund_amount, 0));
      const summary =
        normalizedEntries.length === 1
          ? `Menambahkan Refund "${normalizedEntries[0].customer_name}" sebesar ${formatCurrencySimple(normalizedEntries[0].refund_amount)}${normalizedEntries[0].payment_channel ? ` (${normalizedEntries[0].payment_channel})` : ''}`
          : `Menambahkan ${normalizedEntries.length} data Refund dengan total ${formatCurrencySimple(totalAmount)}`;

      await conn.execute(
        `INSERT INTO cashier_report_logs (report_id, branch_id, report_date, user_id, user_name, user_role, action, summary, changes)
         VALUES (?, ?, ?, ?, ?, ?, 'create_refund', ?, ?)`,
        [
          resolvedReportId,
          branchId,
          dateStr,
          user?.id || null,
          user?.name || user?.email || 'Admin',
          user?.role || 'admin',
          truncateLogSummary(summary),
          JSON.stringify(
            normalizedEntries.map((item) => ({
              field: 'refund_items',
              label: `Tambah Refund (${item.customer_name})`,
              oldValue: null,
              newValue: `${formatCurrencySimple(item.refund_amount)}${item.payment_channel ? ` — ${item.payment_channel}` : ''}`
            }))
          )
        ]
      );

      return {
        report_id: resolvedReportId,
        report_date: dateStr,
        count: insertedIds.length,
        ids: insertedIds
      };
    });
  }

  /**
   * Update a manual refund item by Admin/Owner/Master.
   */
  static async updateRefundItem({ refundId, branchId, payload, user }) {
    return await dbTransaction(async (conn) => {
      const [rows] = await conn.execute(
        `SELECT crr.*, cdr.branch_id, DATE_FORMAT(cdr.report_date, '%Y-%m-%d') as report_date
         FROM cashier_report_refunds crr
         INNER JOIN cashier_daily_reports cdr ON crr.report_id = cdr.id
         WHERE crr.id = ? AND cdr.branch_id = ?
         LIMIT 1`,
        [refundId, branchId]
      );
      const existing = rows[0];
      if (!existing) {
        const err = new Error('Data refund tidak ditemukan.');
        err.statusCode = 404;
        throw err;
      }

      const dateStr = sanitizeDateOnly(existing.report_date);
      const { branchBankRows, branchOrderPmRows } = await this._loadBranchPaymentOptions(conn, branchId);
      const next = this._normalizeAdminRefundEntry(payload, {
        branchOrderPmRows,
        branchBankRows,
        fallbackDate: dateStr
      });

      await conn.execute(
        `UPDATE cashier_report_refunds
         SET customer_name = ?,
             account_holder_name = ?,
             refund_date = ?,
             refund_amount = ?,
             payment_method_id = ?,
             payment_channel = ?,
             bank_account_id = ?,
             refund_status = ?,
             notes = ?
         WHERE id = ?`,
        [
          next.customer_name,
          next.account_holder_name,
          next.refund_date,
          next.refund_amount,
          next.payment_method_id,
          next.payment_channel,
          next.bank_account_id,
          next.refund_status,
          next.notes,
          refundId
        ]
      );

      const summary = `Memperbarui Refund "${next.customer_name}" sebesar ${formatCurrencySimple(next.refund_amount)}${next.payment_channel ? ` (${next.payment_channel})` : ''}`;
      await conn.execute(
        `INSERT INTO cashier_report_logs (report_id, branch_id, report_date, user_id, user_name, user_role, action, summary, changes)
         VALUES (?, ?, ?, ?, ?, ?, 'update_refund', ?, ?)`,
        [
          existing.report_id,
          branchId,
          dateStr,
          user?.id || null,
          user?.name || user?.email || 'Admin',
          user?.role || 'admin',
          truncateLogSummary(summary),
          JSON.stringify([
            {
              field: 'refund_items',
              label: `Edit Refund (${next.customer_name})`,
              oldValue: `${existing.customer_name || '-'} (${formatCurrencySimple(existing.refund_amount)})`,
              newValue: `${next.customer_name} (${formatCurrencySimple(next.refund_amount)})`
            }
          ])
        ]
      );

      return {
        id: Number(refundId),
        report_id: Number(existing.report_id),
        report_date: dateStr
      };
    });
  }

  /**
   * Delete a manual refund item by Admin/Owner/Master.
   */
  static async deleteRefundItem({ refundId, branchId, user }) {
    return await dbTransaction(async (conn) => {
      const [rows] = await conn.execute(
        `SELECT crr.*, cdr.branch_id, DATE_FORMAT(cdr.report_date, '%Y-%m-%d') as report_date
         FROM cashier_report_refunds crr
         INNER JOIN cashier_daily_reports cdr ON crr.report_id = cdr.id
         WHERE crr.id = ? AND cdr.branch_id = ?
         LIMIT 1`,
        [refundId, branchId]
      );
      const existing = rows[0];
      if (!existing) {
        const err = new Error('Data refund tidak ditemukan.');
        err.statusCode = 404;
        throw err;
      }

      await conn.execute(`DELETE FROM cashier_report_refunds WHERE id = ?`, [refundId]);

      const dateStr = sanitizeDateOnly(existing.report_date);
      const summary = `Menghapus Refund "${existing.customer_name || '-'}" sebesar ${formatCurrencySimple(existing.refund_amount)}`;
      await conn.execute(
        `INSERT INTO cashier_report_logs (report_id, branch_id, report_date, user_id, user_name, user_role, action, summary, changes)
         VALUES (?, ?, ?, ?, ?, ?, 'delete_refund', ?, ?)`,
        [
          existing.report_id,
          branchId,
          dateStr,
          user?.id || null,
          user?.name || user?.email || 'Admin',
          user?.role || 'admin',
          truncateLogSummary(summary),
          JSON.stringify([
            {
              field: 'refund_items',
              label: 'Hapus Refund',
              oldValue: summary,
              newValue: null
            }
          ])
        ]
      );

      return {
        id: Number(refundId),
        report_id: Number(existing.report_id),
        report_date: dateStr
      };
    });
  }

  /**
   * Get single refund row with parent report branch/date for authorization.
   */
  static async getRefundById(refundId) {
    const rows = await query(
      `SELECT crr.id, crr.report_id, crr.customer_name, crr.refund_amount, crr.refund_status,
              crr.is_verified, crr.verified_by, crr.verified_at,
              cdr.branch_id, DATE_FORMAT(cdr.report_date, '%Y-%m-%d') as report_date
       FROM cashier_report_refunds crr
       INNER JOIN cashier_daily_reports cdr ON crr.report_id = cdr.id
       WHERE crr.id = ?
       LIMIT 1`,
      [refundId]
    );
    return rows[0] || null;
  }

  /**
   * Toggle AR/Admin verification checklist status on a cashier_report_refunds row.
   */
  static async toggleRefundVerification({ refundId, isVerified, user }) {
    const nextVerified = isVerified ? 1 : 0;
    const verifiedBy = nextVerified ? (user?.id || null) : null;
    const verifiedAt = nextVerified ? new Date() : null;

    await query(
      `UPDATE cashier_report_refunds
       SET is_verified = ?, verified_by = ?, verified_at = ?
       WHERE id = ?`,
      [nextVerified, verifiedBy, verifiedAt, refundId]
    );

    const updatedRows = await query(
      `SELECT crr.id, crr.report_id, crr.refund_status, crr.is_verified, crr.verified_by, crr.verified_at,
              COALESCE(uv.name, uv.email) as verified_by_name
       FROM cashier_report_refunds crr
       LEFT JOIN users uv ON crr.verified_by = uv.id
       WHERE crr.id = ?
       LIMIT 1`,
      [refundId]
    );

    const row = updatedRows[0];
    if (!row) return null;
    return {
      id: Number(row.id),
      report_id: Number(row.report_id),
      refund_status: row.refund_status,
      is_verified: Boolean(row.is_verified),
      verified_by: row.verified_by ? Number(row.verified_by) : null,
      verified_by_name: row.verified_by_name || null,
      verified_at: row.verified_at || null
    };
  }

  /**
   * Update refund_status on a cashier_report_refunds row (from Admin Recap / Tab Baru).
   */
  static async updateRefundStatus({ refundId, refundStatus, user }) {
    const validStatuses = new Set(['belum_refund', 'proses', 'sudah_refund']);
    if (!validStatuses.has(refundStatus)) {
      const err = new Error('Status refund tidak valid.');
      err.statusCode = 400;
      throw err;
    }

    const existing = await this.getRefundById(refundId);
    if (!existing) return null;

    await query(
      `UPDATE cashier_report_refunds
       SET refund_status = ?
       WHERE id = ?`,
      [refundStatus, refundId]
    );

    if (existing.refund_status !== refundStatus) {
      const statusLabelMap = {
        belum_refund: 'Belum Refund',
        proses: 'Proses',
        sudah_refund: 'Sudah Refund'
      };
      const oldLbl = statusLabelMap[existing.refund_status] || existing.refund_status;
      const newLbl = statusLabelMap[refundStatus] || refundStatus;
      const summary = `Mengubah status refund "${existing.customer_name || '-'}" dari ${oldLbl} menjadi ${newLbl}`;
      await query(
        `INSERT INTO cashier_report_logs (report_id, branch_id, report_date, user_id, user_name, user_role, action, summary, changes)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          existing.report_id,
          existing.branch_id,
          existing.report_date,
          user?.id || null,
          user?.name || user?.email || 'Sistem',
          user?.role || '',
          'update_refund_status',
          summary.slice(0, 500),
          JSON.stringify([
            {
              field: 'refund_status',
              label: `Status Refund (${existing.customer_name || '-'})`,
              oldValue: oldLbl,
              newValue: newLbl
            }
          ])
        ]
      );
    }

    const updatedRows = await query(
      `SELECT crr.id, crr.report_id, crr.refund_status, crr.is_verified, crr.verified_by, crr.verified_at,
              COALESCE(uv.name, uv.email) as verified_by_name
       FROM cashier_report_refunds crr
       LEFT JOIN users uv ON crr.verified_by = uv.id
       WHERE crr.id = ?
       LIMIT 1`,
      [refundId]
    );

    const row = updatedRows[0];
    if (!row) return null;
    return {
      id: Number(row.id),
      report_id: Number(row.report_id),
      refund_status: row.refund_status,
      is_verified: Boolean(row.is_verified),
      verified_by: row.verified_by ? Number(row.verified_by) : null,
      verified_by_name: row.verified_by_name || null,
      verified_at: row.verified_at || null
    };
  }

  /**
   * Compute active & recently released customer deposit balance (Saldo Deposit) for a branch as of `asOfDate` (Option A):
   * - Includes `dp_deposit` rows whose payment occurred on or before `cutoffDate`
   * - Deduplicates multi-day Pesan-BosGiL rows belonging to the same order (`_dep_dp`, `_dep_lunas`, `_dep`)
   * - Active if not explicitly picked up on/before `cutoffDate` AND (`planned_pickup_date` is empty OR `planned_pickup_date > cutoffDate`)
   * - Calculates actual cash received (`DP` only when unpaid/partially paid as of `cutoffDate`; full `TOTAL` when settled/paid upfront)
   */
  static async getDepositBalance({ branchId, asOfDate = null, month = null, year = null }) {
    await ensureOrderPaymentMethodColumns();

    const cutoffDate = sanitizeDateOnly(asOfDate) || getJakartaTodayDateOnly();
    const parsedMonth = Number.isFinite(Number(month)) ? parseInt(month, 10) : null;
    const parsedYear = Number.isFinite(Number(year)) ? parseInt(year, 10) : null;
    const hasMonthFilter = Boolean(
      parsedMonth && parsedMonth >= 1 && parsedMonth <= 12 && parsedYear && parsedYear >= 2000 && parsedYear <= 2100
    );
    let periodStart = null;
    let periodEnd = null;
    if (hasMonthFilter) {
      const mStr = String(parsedMonth).padStart(2, '0');
      const lastDay = new Date(parsedYear, parsedMonth, 0).getDate();
      periodStart = `${parsedYear}-${mStr}-01`;
      periodEnd = `${parsedYear}-${mStr}-${String(lastDay).padStart(2, '0')}`;
    }
    const branchConfig = await this.getBranchConfig(branchId);
    const isTokoOnline = branchConfig?.order_template === 'toko_online';

    const rows = await query(
      `SELECT cro.*,
              DATE_FORMAT(cdr.report_date, '%Y-%m-%d') AS report_date_str,
              pm_dp.name AS dp_payment_method_name,
              pm_set.name AS settlement_payment_method_name,
              COALESCE(ba_pm_dp.name, ba.name) AS bank_account_name,
              COALESCE(ba_pm_set.name, ba_set.name) AS settlement_bank_account_name
       FROM cashier_report_orders cro
       INNER JOIN cashier_daily_reports cdr ON cro.report_id = cdr.id
       LEFT JOIN payment_methods pm_dp ON cro.dp_payment_method_id = pm_dp.id
       LEFT JOIN payment_methods pm_set ON cro.settlement_payment_method_id = pm_set.id
       LEFT JOIN bank_accounts ba ON cro.bank_account_id = ba.id
       LEFT JOIN bank_accounts ba_pm_dp ON pm_dp.default_bank_account_id = ba_pm_dp.id
       LEFT JOIN bank_accounts ba_set ON cro.settlement_bank_account_id = ba_set.id
       LEFT JOIN bank_accounts ba_pm_set ON pm_set.default_bank_account_id = ba_pm_set.id
       WHERE cdr.branch_id = ?
         AND cdr.status != 'draft'
         AND cro.order_section IN ('dp_deposit', 'admin_pesanan')
       ORDER BY cdr.report_date ASC, cro.sort_order ASC, cro.id ASC`,
      [branchId]
    );

    const normalizeBosgilOrderKey = (extSource, extRef) => {
      if (extSource !== 'pesan_bosgil' || !extRef) return null;
      return String(extRef).trim().replace(/_(dep_dp|dep_lunas|dep)$/, '');
    };

    // Index BosGiL admin_pesanan pickup_date (actual picked_up_at synced from Pesan-BosGiL)
    const bosgilAdminMap = new Map();
    for (const r of rows) {
      if (r.order_section !== 'admin_pesanan') continue;
      const key = normalizeBosgilOrderKey(r.external_source, r.external_reference_id);
      if (!key) continue;
      const pickupD = sanitizeDateOnly(r.pickup_date);
      const reportD = sanitizeDateOnly(r.report_date_str);
      const prev = bosgilAdminMap.get(key);
      if (!prev || (pickupD && !prev.pickupDate)) {
        bosgilAdminMap.set(key, { pickupDate: pickupD, reportDate: reportD });
      }
    }

    // Filter & deduplicate dp_deposit candidates as of `cutoffDate`
    const candidateMap = new Map();
    for (const r of rows) {
      if (r.order_section !== 'dp_deposit') continue;

      const reportDate = sanitizeDateOnly(r.report_date_str);
      const dpDate = sanitizeDateOnly(r.dp_transfer_date);
      const settledDate = sanitizeDateOnly(r.settlement_transfer_date);

      const paidDates = [dpDate, settledDate].filter(Boolean).sort();
      const firstPaidDate = paidDates[0] || reportDate;
      if (firstPaidDate && firstPaidDate > cutoffDate) {
        // Payment happened after cutoff date
        continue;
      }

      const bosgilKey = normalizeBosgilOrderKey(r.external_source, r.external_reference_id);
      const dedupKey = bosgilKey ? `bosgil:${bosgilKey}` : `row:${r.id}`;

      const prev = candidateMap.get(dedupKey);
      if (!prev) {
        candidateMap.set(dedupKey, r);
      } else {
        const prevSettled = sanitizeDateOnly(prev.settlement_transfer_date);
        const curSettledValid = Boolean(settledDate && settledDate <= cutoffDate);
        const prevSettledValid = Boolean(prevSettled && prevSettled <= cutoffDate);
        if (curSettledValid && !prevSettledValid) {
          candidateMap.set(dedupKey, r);
        } else if (curSettledValid === prevSettledValid) {
          const prevReport = sanitizeDateOnly(prev.report_date_str) || '';
          if ((reportDate || '') >= prevReport) {
            candidateMap.set(dedupKey, r);
          }
        }
      }
    }

    const activeItems = [];
    const releasedItems = [];
    const channelStatsMap = new Map();
    const ledgerMasukEntries = [];

    const addChannelStat = (label, bankAccountName, amount) => {
      if (amount <= 0) return;
      const cleanLabel = String(label || '').trim() || 'Lainnya';
      const family = detectBankFamily(cleanLabel) || detectBankFamily(bankAccountName) || 'other';
      const key = cleanLabel.toLowerCase();
      if (!channelStatsMap.has(key)) {
        channelStatsMap.set(key, {
          channel_name: cleanLabel,
          bank_account_name: bankAccountName || null,
          bank_family: family,
          total_amount: 0,
          count: 0
        });
      }
      const entry = channelStatsMap.get(key);
      entry.total_amount = round2(entry.total_amount + amount);
      entry.count += 1;
    };

    for (const r of candidateMap.values()) {
      const extra = parseJsonObjectSafe(r.extra_data);
      const reportDate = sanitizeDateOnly(r.report_date_str);
      const dpDate = sanitizeDateOnly(r.dp_transfer_date);
      const settledDate = sanitizeDateOnly(r.settlement_transfer_date);
      const rawPlanned = sanitizeDateOnly(r.planned_pickup_date);
      const rawRowPickup = sanitizeDateOnly(r.pickup_date);
      const closedAtExtra = sanitizeDateOnly(extra.deposit_closed_at);

      const productTotal = round2(r.product_total_amount);
      const ongkir = round2(
        r.ongkir_amount !== undefined && r.ongkir_amount !== null && toNum(r.ongkir_amount) > 0
          ? r.ongkir_amount
          : toNum(r.ongkir_bca_amount) + toNum(r.ongkir_mandiri_amount)
      );
      const totalOrder = round2(toNum(r.total_amount) > 0 ? r.total_amount : productTotal + ongkir);
      if (totalOrder <= 0 && toNum(r.dp_amount) <= 0) continue;

      const dpAmt = round2(r.dp_amount);
      const settlementAmt = round2(r.settlement_amount);

      const dpPaidAsOf = dpAmt > 0 && (!dpDate || dpDate <= cutoffDate) ? dpAmt : 0;
      // Settlement is only considered paid when settlement_transfer_date is filled (and <= cutoffDate);
      // otherwise settlement_amount represents remaining unpaid balance ("SISA PELUNASAN").
      const settledDateAsOf = Boolean(settledDate && settledDate <= cutoffDate);

      let depositAmount = 0;
      let remainingToPay = 0;
      let paymentStatus = 'paid';

      if (dpPaidAsOf > 0 && !settledDateAsOf) {
        depositAmount = dpPaidAsOf;
        remainingToPay = Math.max(0, round2(totalOrder - depositAmount));
        paymentStatus = remainingToPay > 0 ? 'dp' : 'paid';
      } else if (dpPaidAsOf > 0 && settledDateAsOf) {
        depositAmount = settlementAmt > 0 ? Math.min(totalOrder, round2(dpPaidAsOf + settlementAmt)) : totalOrder;
        remainingToPay = Math.max(0, round2(totalOrder - depositAmount));
        paymentStatus = remainingToPay > 0 ? 'dp' : 'paid';
      } else {
        depositAmount = totalOrder;
        remainingToPay = 0;
        paymentStatus = 'paid';
      }

      if (depositAmount <= 0) continue;

      const bosgilKey = normalizeBosgilOrderKey(r.external_source, r.external_reference_id);
      const adminMatch = bosgilKey ? bosgilAdminMap.get(bosgilKey) : null;

      // Option A pickup / release date resolution
      const plannedDate = isTokoOnline ? (rawPlanned || rawRowPickup) : rawPlanned;
      const explicitPickupDate = isTokoOnline
        ? closedAtExtra
        : (rawRowPickup || adminMatch?.pickupDate || closedAtExtra);

      const isPickedUpManually = Boolean(explicitPickupDate && explicitPickupDate <= cutoffDate);
      const isPastPlannedDate = Boolean(!isPickedUpManually && plannedDate && plannedDate <= cutoffDate);
      const depositStatus = isPickedUpManually
        ? 'picked_up'
        : isPastPlannedDate
          ? 'auto_released'
          : 'active';

      const dpLabel =
        r.dp_payment_method_name || r.dp_channel || r.bank_account_name || '';
      const setLabel =
        r.settlement_payment_method_name || r.settlement_channel || r.settlement_bank_account_name || dpLabel;

      const primaryChannel = paymentStatus === 'paid' && !dpPaidAsOf ? setLabel : dpLabel;
      const primaryBank = paymentStatus === 'paid' && !dpPaidAsOf
        ? (r.settlement_bank_account_name || r.bank_account_name || null)
        : (r.bank_account_name || null);

      const formattedItem = {
        id: Number(r.id),
        report_id: Number(r.report_id),
        report_date: reportDate,
        customer_name: r.customer_name || '-',
        account_holder_name: extra.account_holder_name ? String(extra.account_holder_name).trim() : '',
        external_source: r.external_source || null,
        external_reference_id: r.external_reference_id || null,
        planned_pickup_date: plannedDate,
        actual_pickup_date: explicitPickupDate,
        dp_transfer_date: dpDate,
        settlement_transfer_date: settledDateAsOf ? settledDate : null,
        product_total_amount: productTotal,
        ongkir_amount: ongkir,
        total_amount: totalOrder,
        dp_amount: dpPaidAsOf,
        settlement_amount: paymentStatus === 'paid' && dpPaidAsOf > 0 ? Math.max(0, round2(depositAmount - dpPaidAsOf)) : 0,
        deposit_amount: depositAmount,
        remaining_to_pay: remainingToPay,
        payment_status: paymentStatus,
        deposit_status: depositStatus,
        channel_name: primaryChannel || '-',
        bank_account_name: primaryBank,
        settlement_channel_name: setLabel && setLabel !== dpLabel ? setLabel : null,
        item_name: extra.item_name ? String(extra.item_name) : '',
        order_channel: extra.order_channel ? String(extra.order_channel) : '',
        notes: r.notes || '',
        is_verified: Boolean(r.is_verified)
      };

      if (depositStatus === 'active') {
        activeItems.push(formattedItem);
        if (dpPaidAsOf > 0 && paymentStatus === 'paid' && dpLabel && setLabel && dpLabel !== setLabel) {
          const settledPortion = Math.max(0, round2(depositAmount - dpPaidAsOf));
          addChannelStat(dpLabel, r.bank_account_name || null, dpPaidAsOf);
          addChannelStat(setLabel, r.settlement_bank_account_name || null, settledPortion);
        } else {
          addChannelStat(primaryChannel, primaryBank, depositAmount);
        }
      } else {
        releasedItems.push(formattedItem);
      }

      // Build Ledger "Masuk" entries (DP / Lunas di muka into customer deposit)
      if (dpPaidAsOf > 0 && settledDateAsOf && dpDate && settledDate && dpDate !== settledDate) {
        ledgerMasukEntries.push({
          id: `cro_${r.id}_dp`,
          sort_order: Number(r.id) * 10,
          date: dpDate,
          direction: 'masuk',
          source_type: 'dp_deposit',
          sub_type: 'dp',
          customer_name: r.customer_name || '-',
          account_holder_name: formattedItem.account_holder_name,
          description: `DP Masuk — ${r.customer_name || '-'}`,
          notes: r.notes || '',
          channel_name: dpLabel || '-',
          bank_account_name: r.bank_account_name || null,
          amount: dpPaidAsOf,
          report_date: reportDate,
          report_id: Number(r.report_id),
          order_id: Number(r.id),
          planned_pickup_date: plannedDate
        });
        const settledPortion = Math.max(0, round2(depositAmount - dpPaidAsOf));
        if (settledPortion > 0) {
          ledgerMasukEntries.push({
            id: `cro_${r.id}_lunas`,
            sort_order: Number(r.id) * 10 + 1,
            date: settledDate,
            direction: 'masuk',
            source_type: 'dp_deposit',
            sub_type: 'lunas',
            customer_name: r.customer_name || '-',
            account_holder_name: formattedItem.account_holder_name,
            description: `Pelunasan Order — ${r.customer_name || '-'}`,
            notes: r.notes || '',
            channel_name: setLabel || '-',
            bank_account_name: r.settlement_bank_account_name || r.bank_account_name || null,
            amount: settledPortion,
            report_date: reportDate,
            report_id: Number(r.report_id),
            order_id: Number(r.id),
            planned_pickup_date: plannedDate
          });
        }
      } else {
        const entryDate = (dpPaidAsOf > 0 ? (dpDate || settledDate) : settledDate) || reportDate;
        const entrySubType = paymentStatus === 'dp' ? 'dp' : 'lunas';
        ledgerMasukEntries.push({
          id: `cro_${r.id}`,
          sort_order: Number(r.id) * 10,
          date: entryDate,
          direction: 'masuk',
          source_type: 'dp_deposit',
          sub_type: entrySubType,
          customer_name: r.customer_name || '-',
          account_holder_name: formattedItem.account_holder_name,
          description: `${entrySubType === 'dp' ? 'DP Masuk' : 'Lunas di muka'} — ${r.customer_name || '-'}`,
          notes: r.notes || '',
          channel_name: primaryChannel || '-',
          bank_account_name: primaryBank,
          amount: depositAmount,
          report_date: reportDate,
          report_id: Number(r.report_id),
          order_id: Number(r.id),
          planned_pickup_date: plannedDate
        });
      }
    }

    // Build Ledger "Keluar" entries (Counterpart: payment methods flagged is_dp_settlement = 1 recognized as omzet)
    const [croiKeluarRows, tidKeluarRows] = await Promise.all([
      query(
        `SELECT
           croi.id,
           croi.report_id,
           DATE_FORMAT(cdr.report_date, '%Y-%m-%d') AS report_date_str,
           COALESCE(pm.name, croi.channel_name) AS channel_name,
           COALESCE(ba_pm.name, ba_croi.name) AS bank_account_name,
           croi.amount_cashier AS amount,
           croi.notes
         FROM cashier_report_omzet_items croi
         INNER JOIN cashier_daily_reports cdr ON croi.report_id = cdr.id
         INNER JOIN payment_methods pm ON croi.payment_method_id = pm.id
         LEFT JOIN bank_accounts ba_pm ON pm.default_bank_account_id = ba_pm.id
         LEFT JOIN bank_accounts ba_croi ON croi.bank_account_id = ba_croi.id
         WHERE cdr.branch_id = ?
           AND cdr.status != 'draft'
           AND DATE(cdr.report_date) <= ?
           AND pm.is_dp_settlement = 1
           AND (croi.amount_cashier) > 0
         ORDER BY cdr.report_date ASC, croi.id ASC`,
        [branchId, cutoffDate]
      ),
      query(
        `SELECT
           tid.id,
           t.id AS transaction_id,
           DATE_FORMAT(t.transaction_date, '%Y-%m-%d') AS report_date_str,
           pm.name AS channel_name,
           COALESCE(ba_pm.name, ba_tid.name) AS bank_account_name,
           tid.amount_cashier AS amount,
           t.note AS notes
         FROM transaction_income_details tid
         INNER JOIN transactions t ON tid.transaction_id = t.id
         INNER JOIN payment_methods pm ON tid.payment_method_id = pm.id
         LEFT JOIN bank_accounts ba_pm ON pm.default_bank_account_id = ba_pm.id
         LEFT JOIN bank_accounts ba_tid ON tid.bank_account_id = ba_tid.id
         WHERE t.branch_id = ?
           AND t.status_deleted = false
           AND (t.is_draft = false OR t.is_draft IS NULL)
           AND DATE(t.transaction_date) <= ?
           AND pm.is_dp_settlement = 1
           AND (tid.amount_cashier) > 0
           AND t.id NOT IN (
             SELECT omzet_transaction_id
             FROM cashier_daily_reports
             WHERE branch_id = ? AND omzet_transaction_id IS NOT NULL
           )
         ORDER BY DATE(t.transaction_date) ASC, tid.id ASC`,
        [branchId, cutoffDate, branchId]
      )
    ]);

    const ledgerKeluarEntries = [
      ...croiKeluarRows.map((row) => ({
        id: `croi_${row.id}`,
        sort_order: Number(row.id),
        date: row.report_date_str,
        direction: 'keluar',
        source_type: 'dp_settlement',
        sub_type: 'settlement',
        customer_name: row.channel_name || 'Pelunasan DP',
        account_holder_name: '',
        description: `Pelunasan DP (Detail Omzet) — ${row.channel_name || '-'}`,
        notes: row.notes || '',
        channel_name: row.channel_name || '-',
        bank_account_name: row.bank_account_name || null,
        amount: round2(row.amount),
        report_date: row.report_date_str,
        report_id: Number(row.report_id),
        order_id: null,
        planned_pickup_date: null
      })),
      ...tidKeluarRows.map((row) => ({
        id: `tid_${row.id}`,
        sort_order: Number(row.id),
        date: row.report_date_str,
        direction: 'keluar',
        source_type: 'dp_settlement_tx',
        sub_type: 'settlement',
        customer_name: row.channel_name || 'Pelunasan DP',
        account_holder_name: '',
        description: `Pelunasan DP (Transaksi) — ${row.channel_name || '-'}`,
        notes: row.notes || '',
        channel_name: row.channel_name || '-',
        bank_account_name: row.bank_account_name || null,
        amount: round2(row.amount),
        report_date: row.report_date_str,
        report_id: null,
        order_id: null,
        planned_pickup_date: null
      }))
    ];

    const ledgerChrono = [...ledgerMasukEntries, ...ledgerKeluarEntries].sort((a, b) => {
      const dA = String(a.date || '');
      const dB = String(b.date || '');
      if (dA !== dB) return dA.localeCompare(dB);
      const rA = a.direction === 'masuk' ? 0 : 1;
      const rB = b.direction === 'masuk' ? 0 : 1;
      if (rA !== rB) return rA - rB;
      return (a.sort_order || 0) - (b.sort_order || 0);
    });

    let runningBalance = 0;
    let totalMasuk = 0;
    let totalKeluar = 0;
    let masukCount = 0;
    let keluarCount = 0;
    let openingBalance = 0;
    let periodMasuk = 0;
    let periodKeluar = 0;
    let periodMasukCount = 0;
    let periodKeluarCount = 0;
    const periodEntries = [];
    const ledgerBankMap = new Map();

    for (const entry of ledgerChrono) {
      const signedAmt = entry.direction === 'masuk' ? entry.amount : -entry.amount;
      runningBalance = round2(runningBalance + signedAmt);
      if (entry.direction === 'masuk') {
        totalMasuk = round2(totalMasuk + entry.amount);
        masukCount += 1;
      } else {
        totalKeluar = round2(totalKeluar + entry.amount);
        keluarCount += 1;
      }
      entry.running_balance = runningBalance;

      const entryDate = String(entry.date || '');
      const isBeforePeriod = Boolean(hasMonthFilter && periodStart && entryDate < periodStart);
      const isInPeriod = !hasMonthFilter || (Boolean(periodStart && periodEnd && entryDate >= periodStart && entryDate <= periodEnd));

      if (isBeforePeriod) {
        openingBalance = round2(openingBalance + signedAmt);
      } else if (isInPeriod) {
        periodEntries.push(entry);
        if (entry.direction === 'masuk') {
          periodMasuk = round2(periodMasuk + entry.amount);
          periodMasukCount += 1;
        } else {
          periodKeluar = round2(periodKeluar + entry.amount);
          periodKeluarCount += 1;
        }
      }

      const bankLabel = String(entry.bank_account_name || '').trim() || entry.channel_name || 'Lainnya';
      const bankKey = bankLabel.toLowerCase();
      if (!ledgerBankMap.has(bankKey)) {
        ledgerBankMap.set(bankKey, {
          bank_account_name: bankLabel,
          bank_family: detectBankFamily(bankLabel) || detectBankFamily(entry.channel_name) || 'other',
          masuk_amount: 0,
          keluar_amount: 0,
          balance: 0,
          masuk_count: 0,
          keluar_count: 0,
          opening_balance: 0,
          period_masuk: 0,
          period_keluar: 0,
          closing_balance: 0
        });
      }
      const bankStat = ledgerBankMap.get(bankKey);
      if (entry.direction === 'masuk') {
        bankStat.masuk_amount = round2(bankStat.masuk_amount + entry.amount);
        bankStat.masuk_count += 1;
      } else {
        bankStat.keluar_amount = round2(bankStat.keluar_amount + entry.amount);
        bankStat.keluar_count += 1;
      }
      bankStat.balance = round2(bankStat.masuk_amount - bankStat.keluar_amount);
      if (isBeforePeriod) {
        bankStat.opening_balance = round2(bankStat.opening_balance + signedAmt);
      } else if (isInPeriod) {
        if (entry.direction === 'masuk') {
          bankStat.period_masuk = round2(bankStat.period_masuk + entry.amount);
        } else {
          bankStat.period_keluar = round2(bankStat.period_keluar + entry.amount);
        }
      }
      bankStat.closing_balance = round2(bankStat.opening_balance + bankStat.period_masuk - bankStat.period_keluar);
    }

    const ledgerEntriesDesc = [...periodEntries].reverse();
    const ledgerSummary = {
      total_masuk: totalMasuk,
      total_keluar: totalKeluar,
      saldo_akhir: round2(totalMasuk - totalKeluar),
      masuk_count: masukCount,
      keluar_count: keluarCount,
      total_count: ledgerChrono.length,
      opening_balance: openingBalance,
      period_masuk: periodMasuk,
      period_keluar: periodKeluar,
      closing_balance: round2(openingBalance + periodMasuk - periodKeluar),
      period_masuk_count: periodMasukCount,
      period_keluar_count: periodKeluarCount,
      period_count: periodEntries.length
    };
    const ledgerByBank = Array.from(ledgerBankMap.values()).sort(
      (a, b) => Math.abs(b.balance) - Math.abs(a.balance) || b.masuk_amount - a.masuk_amount
    );

    activeItems.sort((a, b) => {
      const pA = a.planned_pickup_date || '9999-12-31';
      const pB = b.planned_pickup_date || '9999-12-31';
      if (pA !== pB) return pA.localeCompare(pB);
      return String(b.report_date || '').localeCompare(String(a.report_date || '')) || (b.id - a.id);
    });

    releasedItems.sort((a, b) => {
      const dA = a.actual_pickup_date || a.planned_pickup_date || a.report_date || '';
      const dB = b.actual_pickup_date || b.planned_pickup_date || b.report_date || '';
      if (dA !== dB) return dB.localeCompare(dA);
      return b.id - a.id;
    });

    const filteredReleasedItems = hasMonthFilter
      ? releasedItems.filter((item) => {
          const d = item.actual_pickup_date || item.planned_pickup_date || item.report_date || '';
          return Boolean(periodStart && periodEnd && d >= periodStart && d <= periodEnd);
        })
      : releasedItems.slice(0, 100);

    const activeDpItems = activeItems.filter((i) => i.payment_status === 'dp');
    const activePaidItems = activeItems.filter((i) => i.payment_status === 'paid');

    const summary = {
      active_count: activeItems.length,
      active_deposit_total: round2(activeItems.reduce((s, i) => s + i.deposit_amount, 0)),
      active_order_total: round2(activeItems.reduce((s, i) => s + i.total_amount, 0)),
      active_ongkir_total: round2(activeItems.reduce((s, i) => s + i.ongkir_amount, 0)),
      active_remaining_total: round2(activeItems.reduce((s, i) => s + i.remaining_to_pay, 0)),
      active_dp_only_count: activeDpItems.length,
      active_dp_only_amount: round2(activeDpItems.reduce((s, i) => s + i.deposit_amount, 0)),
      active_paid_count: activePaidItems.length,
      active_paid_amount: round2(activePaidItems.reduce((s, i) => s + i.deposit_amount, 0)),
      by_channel: Array.from(channelStatsMap.values()).sort((a, b) => b.total_amount - a.total_amount),
      released_count: hasMonthFilter ? filteredReleasedItems.length : releasedItems.length,
      released_total_count: releasedItems.length,
      released_deposit_total: round2(filteredReleasedItems.reduce((s, i) => s + i.deposit_amount, 0))
    };

    return {
      as_of_date: cutoffDate,
      month: hasMonthFilter ? parsedMonth : null,
      year: hasMonthFilter ? parsedYear : null,
      order_template: branchConfig?.order_template || 'outlet',
      summary,
      active_items: activeItems,
      released_items: filteredReleasedItems,
      ledger_summary: ledgerSummary,
      ledger_by_bank: ledgerByBank,
      ledger_entries: ledgerEntriesDesc
    };
  }

  /**
   * Mark a dp_deposit order row as picked up, reopen it, or extend its planned_pickup_date.
   */
  static async updateDepositPickupStatus({ orderId, action, pickupDate = null, plannedPickupDate = null, user = null }) {
    return await dbTransaction(async (conn) => {
      const [rows] = await conn.execute(
        `SELECT cro.*, DATE_FORMAT(cdr.report_date, '%Y-%m-%d') AS report_date_str,
                cdr.branch_id, b.cashier_order_template
         FROM cashier_report_orders cro
         INNER JOIN cashier_daily_reports cdr ON cro.report_id = cdr.id
         INNER JOIN branches b ON cdr.branch_id = b.id
         WHERE cro.id = ? AND cro.order_section = 'dp_deposit'
         LIMIT 1`,
        [orderId]
      );
      const order = rows[0];
      if (!order) {
        const err = new Error('Data DP / Deposit tidak ditemukan.');
        err.statusCode = 404;
        throw err;
      }

      const isTokoOnline = order.cashier_order_template === 'toko_online';
      const extra = parseJsonObjectSafe(order.extra_data);
      const todayStr = getJakartaTodayDateOnly();

      let nextPlanned = sanitizeDateOnly(order.planned_pickup_date);
      let nextPickup = sanitizeDateOnly(order.pickup_date);
      let summaryLog = '';

      if (action === 'mark_picked_up') {
        const effectiveDate = sanitizeDateOnly(pickupDate) || todayStr;
        if (isTokoOnline) {
          extra.deposit_closed_at = effectiveDate;
        } else {
          nextPickup = effectiveDate;
          delete extra.deposit_closed_at;
        }
        summaryLog = `Menandai deposit "${order.customer_name || '-'}" sudah diambil/selesai (${effectiveDate})`;
      } else if (action === 'extend_planned' || action === 'reopen') {
        const targetPlanned = sanitizeDateOnly(plannedPickupDate);
        if (action === 'extend_planned' && !targetPlanned) {
          const err = new Error('Tanggal rencana ambil/kirim baru wajib diisi.');
          err.statusCode = 400;
          throw err;
        }
        if (isTokoOnline) {
          if (targetPlanned) nextPickup = targetPlanned;
          delete extra.deposit_closed_at;
        } else {
          if (targetPlanned) nextPlanned = targetPlanned;
          nextPickup = null;
          delete extra.deposit_closed_at;
        }
        summaryLog = targetPlanned
          ? `Mengubah rencana ambil/kirim deposit "${order.customer_name || '-'}" ke ${targetPlanned}`
          : `Membuka kembali status deposit "${order.customer_name || '-'}"`;
      } else {
        const err = new Error('Aksi tidak dikenali.');
        err.statusCode = 400;
        throw err;
      }

      const nextExtraJson = Object.keys(extra).length > 0 ? JSON.stringify(extra) : null;
      await conn.execute(
        `UPDATE cashier_report_orders
         SET planned_pickup_date = ?, pickup_date = ?, extra_data = ?
         WHERE id = ?`,
        [nextPlanned, nextPickup, nextExtraJson, orderId]
      );

      await conn.execute(
        `INSERT INTO cashier_report_logs (report_id, branch_id, report_date, user_id, user_name, user_role, action, summary, changes)
         VALUES (?, ?, ?, ?, ?, ?, 'update', ?, ?)`,
        [
          order.report_id,
          order.branch_id,
          order.report_date_str || getJakartaTodayDateOnly(),
          user?.id || null,
          user?.name || user?.email || 'Admin',
          user?.role || 'admin',
          summaryLog,
          JSON.stringify([{ field: 'deposit_status', label: 'Status Saldo Deposit', oldValue: null, newValue: summaryLog }])
        ]
      );

      return {
        id: Number(orderId),
        branch_id: Number(order.branch_id),
        planned_pickup_date: nextPlanned,
        pickup_date: nextPickup
      };
    });
  }

  static async getPiutangItemById(itemId) {
    const rows = await query(
      `SELECT crpi.*, cdr.branch_id as report_branch_id, cdr.report_date
       FROM cashier_report_piutang_items crpi
       INNER JOIN cashier_daily_reports cdr ON crpi.report_id = cdr.id
       WHERE crpi.id = ?
       LIMIT 1`,
      [itemId]
    );
    return rows[0] || null;
  }

  static async _resolvePiutangCategory(conn, branchId, requestedCategoryId) {
    if (requestedCategoryId) {
      const [rows] = await conn.execute(
        `SELECT id, name FROM categories WHERE id = ? AND branch_id = ? AND status_deleted = false LIMIT 1`,
        [requestedCategoryId, branchId]
      );
      if (rows[0]) return rows[0];
    }
    const [fallbackRows] = await conn.execute(
      `SELECT id, name FROM categories
       WHERE branch_id = ? AND type IN ('income', 'both') AND status_deleted = false
         AND LOWER(name) NOT LIKE '%kas simpanan%'
         AND LOWER(name) != 'pajak pb1'
       ORDER BY (LOWER(name) LIKE '%piutang%') DESC, (LOWER(name) LIKE '%pendapatan lainnya%') DESC, (LOWER(name) LIKE '%omzet%') DESC, id ASC
       LIMIT 1`,
      [branchId]
    );
    if (fallbackRows[0]) return fallbackRows[0];

    const [anyCategoryRows] = await conn.execute(
      `SELECT id, name FROM categories
       WHERE branch_id = ? AND status_deleted = false
       ORDER BY id ASC
       LIMIT 1`,
      [branchId]
    );
    return anyCategoryRows[0] || null;
  }

  static async _ensureReportRowForDate(conn, { reportId, branchId, reportDate, user }) {
    if (reportId > 0) {
      const [reportRows] = await conn.execute(
        `SELECT id, branch_id, report_date FROM cashier_daily_reports WHERE id = ? AND branch_id = ? LIMIT 1`,
        [reportId, branchId]
      );
      return reportRows[0] || null;
    }

    const dateStr = sanitizeDateOnly(reportDate);
    if (!dateStr) return null;

    const [existingRows] = await conn.execute(
      `SELECT id, branch_id, report_date FROM cashier_daily_reports WHERE branch_id = ? AND report_date = ? LIMIT 1`,
      [branchId, dateStr]
    );
    if (existingRows[0]) return existingRows[0];

    const legacySnapshot = await this.getLegacyOmzetSnapshot(branchId, dateStr);
    if (legacySnapshot && legacySnapshot.report?.tx_count === 1) {
      const lr = legacySnapshot.report;
      const [ins] = await conn.execute(
        `INSERT INTO cashier_daily_reports (
           branch_id, report_date, created_by_names, submitted_by, status,
           total_customer, apc, omzet_gross, pb1_amount, omzet_net,
           omzet_sales_app, omzet_sales_cashier, omzet_sales_notes, omzet_sales_lampiran,
           cash_omzet, kasir_notes, omzet_transaction_id, auto_sync_omzet
         ) VALUES (?, ?, ?, ?, 'submitted', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1)`,
        [
          branchId,
          dateStr,
          lr.created_by_names || null,
          lr.submitted_by || user?.id || null,
          lr.total_customer || 0,
          lr.apc || 0,
          lr.omzet_gross || 0,
          lr.pb1_amount || 0,
          lr.omzet_net || 0,
          lr.omzet_sales_app ?? null,
          lr.omzet_sales_cashier ?? null,
          lr.omzet_sales_notes || null,
          Array.isArray(lr.omzet_sales_lampiran) && lr.omzet_sales_lampiran.length > 0
            ? JSON.stringify(lr.omzet_sales_lampiran)
            : null,
          lr.cash_omzet || 0,
          lr.kasir_notes || null,
          lr.omzet_transaction_id || null
        ]
      );
      const createdId = ins.insertId;

      for (const oi of legacySnapshot.omzet_items || []) {
        await conn.execute(
          `INSERT INTO cashier_report_omzet_items
           (report_id, payment_method_id, channel_name, bank_account_id, amount_app, amount_cashier, is_taxable, pb1_amount, sort_order, notes, lampiran)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          [
            createdId,
            oi.payment_method_id || null,
            oi.channel_name || 'Lainnya',
            oi.bank_account_id || null,
            toNum(oi.amount_app),
            toNum(oi.amount_cashier),
            oi.is_taxable ? 1 : 0,
            toNum(oi.pb1_amount),
            oi.sort_order || 0,
            oi.notes || '',
            JSON.stringify(Array.isArray(oi.lampiran) ? oi.lampiran : [])
          ]
        );
      }

      for (const sc of legacySnapshot.sales_channel_items || []) {
        await conn.execute(
          `INSERT INTO cashier_report_sales_channels
           (report_id, sales_channel_id, sales_channel_name, payment_method_id, payment_method_name, omzet_item_index, amount, pb1_amount, sort_order)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          [
            createdId,
            sc.sales_channel_id || null,
            sc.sales_channel_name || '',
            sc.payment_method_id || null,
            sc.payment_method_name || '',
            sc.omzet_item_index ?? null,
            toNum(sc.amount),
            sc.pb1_amount !== null && sc.pb1_amount !== undefined ? toNum(sc.pb1_amount) : null,
            sc.sort_order || 0
          ]
        );
      }

      return { id: createdId, branch_id: branchId, report_date: dateStr };
    }

    const [insEmpty] = await conn.execute(
      `INSERT INTO cashier_daily_reports (branch_id, report_date, created_by_names, submitted_by, status)
       VALUES (?, ?, ?, ?, 'submitted')`,
      [branchId, dateStr, user?.name || user?.email || null, user?.id || null]
    );
    return { id: insEmpty.insertId, branch_id: branchId, report_date: dateStr };
  }

  static async _resolveOmzetTransactionForReport(conn, { reportId, branchId, dateStr }) {
    if (reportId > 0) {
      const [repRows] = await conn.execute(
        `SELECT omzet_transaction_id FROM cashier_daily_reports WHERE id = ? LIMIT 1`,
        [reportId]
      );
      const linkedId = repRows[0]?.omzet_transaction_id ? Number(repRows[0].omzet_transaction_id) : null;
      if (linkedId) {
        const [txRows] = await conn.execute(
          `SELECT id FROM transactions WHERE id = ? AND status_deleted = false LIMIT 1`,
          [linkedId]
        );
        if (txRows[0]) return Number(txRows[0].id);
      }
    }

    if (!dateStr) return null;
    const expectedExtRef = `cashier_report_${branchId}_${dateStr}`;
    const [foundRows] = await conn.execute(
      `SELECT t.id
       FROM transactions t
       LEFT JOIN categories c ON t.category_id = c.id
       WHERE t.branch_id = ?
         AND t.type = 'income'
         AND t.status_deleted = false
         AND DATE(t.transaction_date) = ?
         AND (
           t.external_reference_id = ?
           OR (LOWER(COALESCE(c.name, '')) LIKE '%omzet%' OR LOWER(COALESCE(c.name, '')) LIKE '%omset%')
         )
       ORDER BY (t.external_reference_id = ?) DESC, t.id DESC
       LIMIT 1`,
      [branchId, dateStr, expectedExtRef, expectedExtRef]
    );
    const matchedTxId = foundRows[0]?.id ? Number(foundRows[0].id) : null;
    if (matchedTxId && reportId > 0) {
      await conn.execute(
        `UPDATE cashier_daily_reports SET omzet_transaction_id = ? WHERE id = ? AND omzet_transaction_id IS NULL`,
        [matchedTxId, reportId]
      );
    }
    return matchedTxId;
  }

  static async _recalculateTransactionMitraSummary(conn, transactionId) {
    if (!transactionId) return;
    const [rows] = await conn.execute(
      `SELECT id, mitra_piutang_id, amount, paid_amount, remaining_debt
       FROM transaction_mitra_details
       WHERE transaction_id = ?
       ORDER BY id ASC`,
      [transactionId]
    );
    if (rows && rows.length > 0) {
      const totalPaid = round2(rows.reduce((s, r) => s + toNum(r.paid_amount), 0));
      const totalRemaining = round2(rows.reduce((s, r) => s + toNum(r.remaining_debt), 0));
      const firstMitraId = Number(rows[0].mitra_piutang_id) || null;
      await conn.execute(
        `UPDATE transactions
         SET is_debt_payment = true, mitra_piutang_id = ?, paid_amount = ?, remaining_debt = ?
         WHERE id = ? AND status_deleted = false`,
        [firstMitraId, totalPaid, totalRemaining, transactionId]
      );
    } else {
      await conn.execute(
        `UPDATE transactions
         SET is_debt_payment = false, mitra_piutang_id = NULL, paid_amount = 0, remaining_debt = 0
         WHERE id = ? AND status_deleted = false`,
        [transactionId]
      );
    }
  }

  static async _attachPendingPiutangItemsToOmzetTx(conn, { reportId, omzetTxId }) {
    if (!reportId || !omzetTxId) return;
    const [pendingRows] = await conn.execute(
      `SELECT crpi.id, crpi.mitra_piutang_id, crpi.amount, crpi.paid_amount, crpi.remaining_debt,
              crpi.transaction_id, crpi.transaction_mitra_detail_id, t.external_reference_id as tx_ext_ref
       FROM cashier_report_piutang_items crpi
       LEFT JOIN transactions t ON crpi.transaction_id = t.id AND t.status_deleted = false
       WHERE crpi.report_id = ?
         AND crpi.transaction_mitra_detail_id IS NULL
       ORDER BY crpi.id ASC`,
      [reportId]
    );

    let attachedAny = false;
    for (const row of pendingRows || []) {
      const isLegacyStandalone =
        Boolean(row.transaction_id) &&
        String(row.tx_ext_ref || '') === `cashier_report_piutang_${row.id}`;
      if (isLegacyStandalone) continue;

      const amt = round2(row.amount);
      const paid = round2(row.paid_amount);
      const rem = Math.max(0, round2(amt - paid));
      const [insTmd] = await conn.execute(
        `INSERT INTO transaction_mitra_details (transaction_id, mitra_piutang_id, amount, paid_amount, remaining_debt)
         VALUES (?, ?, ?, ?, ?)`,
        [omzetTxId, row.mitra_piutang_id, amt, paid, rem]
      );
      await conn.execute(
        `UPDATE cashier_report_piutang_items
         SET transaction_id = ?, transaction_mitra_detail_id = ?
         WHERE id = ?`,
        [omzetTxId, insTmd.insertId, row.id]
      );
      attachedAny = true;
    }

    if (attachedAny) {
      await this._recalculateTransactionMitraSummary(conn, omzetTxId);
    }
  }

  static async createPiutangItem({ reportId, reportDate, branchId, payload, user }) {
    await ensurePiutangDetailIdColumn();

    const rawEntries = Array.isArray(payload?.items) ? payload.items : [payload];
    if (rawEntries.length === 0) {
      const err = new Error('Minimal 1 item Piutang Mitra wajib diisi.');
      err.statusCode = 400;
      throw err;
    }

    const validatedEntries = rawEntries.map((entry, idx) => {
      const rowLabel = rawEntries.length > 1 ? `Baris #${idx + 1}: ` : '';
      const mitraId = parseInt(entry?.mitra_piutang_id, 10);
      if (!Number.isFinite(mitraId) || mitraId <= 0) {
        const err = new Error(`${rowLabel}Mitra Piutang wajib dipilih.`);
        err.statusCode = 400;
        throw err;
      }

      const amount = round2(entry?.amount);
      const paidAmount = round2(entry?.paid_amount || 0);
      if (amount <= 0) {
        const err = new Error(`${rowLabel}Nominal piutang wajib lebih dari 0.`);
        err.statusCode = 400;
        throw err;
      }
      if (paidAmount < 0 || paidAmount > amount) {
        const err = new Error(`${rowLabel}DP / Sudah Dibayar tidak boleh negatif atau melebihi nominal piutang.`);
        err.statusCode = 400;
        throw err;
      }

      return {
        mitraId,
        amount,
        paidAmount,
        remainingDebt: Math.max(0, round2(amount - paidAmount)),
        notesText: String(entry?.notes || '').trim()
      };
    });

    return await dbTransaction(async (conn) => {
      const report = await this._ensureReportRowForDate(conn, {
        reportId: Number(reportId) || 0,
        branchId,
        reportDate: reportDate || payload?.report_date,
        user
      });
      if (!report) {
        const err = new Error('Laporan kasir tidak ditemukan.');
        err.statusCode = 404;
        throw err;
      }
      const targetReportId = Number(report.id);
      const dateStr = sanitizeDateOnly(report.report_date);

      // Attach directly to the day's Omzet Penjualan transaction (never create an extra Kas Berjalan transaction)
      const omzetTxId = await this._resolveOmzetTransactionForReport(conn, {
        reportId: targetReportId,
        branchId,
        dateStr
      });

      const distinctMitraIds = Array.from(new Set(validatedEntries.map((item) => item.mitraId)));
      const placeholders = distinctMitraIds.map(() => '?').join(',');
      const [mitraRows] = await conn.execute(
        `SELECT id, nama FROM mitra_piutang WHERE id IN (${placeholders}) AND branch_id = ? AND deleted_at IS NULL`,
        [...distinctMitraIds, branchId]
      );
      const mitraById = new Map((mitraRows || []).map((m) => [Number(m.id), m]));

      const createdItems = [];
      const logSummaries = [];
      let totalBatchAmount = 0;
      let totalBatchRemaining = 0;

      for (const item of validatedEntries) {
        const mitra = mitraById.get(item.mitraId);
        if (!mitra) {
          const err = new Error('Mitra Piutang tidak ditemukan di cabang ini.');
          err.statusCode = 404;
          throw err;
        }

        let tmdId = null;
        if (omzetTxId) {
          const [insTmd] = await conn.execute(
            `INSERT INTO transaction_mitra_details (transaction_id, mitra_piutang_id, amount, paid_amount, remaining_debt)
             VALUES (?, ?, ?, ?, ?)`,
            [omzetTxId, item.mitraId, item.amount, item.paidAmount, item.remainingDebt]
          );
          tmdId = insTmd.insertId;
        }

        const [insItem] = await conn.execute(
          `INSERT INTO cashier_report_piutang_items
           (report_id, branch_id, mitra_piutang_id, category_id, bank_account_id, transaction_id, transaction_mitra_detail_id, amount, paid_amount, remaining_debt, notes, created_by)
           VALUES (?, ?, ?, NULL, NULL, ?, ?, ?, ?, ?, ?, ?)`,
          [
            targetReportId,
            branchId,
            item.mitraId,
            omzetTxId || null,
            tmdId,
            item.amount,
            item.paidAmount,
            item.remainingDebt,
            item.notesText || null,
            user?.id || null
          ]
        );
        const itemId = insItem.insertId;

        createdItems.push({
          id: itemId,
          transaction_id: omzetTxId || null,
          transaction_mitra_detail_id: tmdId
        });
        totalBatchAmount = round2(totalBatchAmount + item.amount);
        totalBatchRemaining = round2(totalBatchRemaining + item.remainingDebt);
        logSummaries.push(
          `Piutang Mitra "${mitra.nama}" ${formatCurrencySimple(item.amount)} (Sisa: ${formatCurrencySimple(item.remainingDebt)}${omzetTxId ? `, Omzet #${omzetTxId}` : ', menunggu Omzet'})`
        );
      }

      if (omzetTxId) {
        await this._recalculateTransactionMitraSummary(conn, omzetTxId);
      }

      const fullLogText =
        createdItems.length === 1
          ? `Menambahkan ${logSummaries[0]}`
          : `Menambahkan ${createdItems.length} Piutang Mitra (Total ${formatCurrencySimple(totalBatchAmount)}, Sisa ${formatCurrencySimple(totalBatchRemaining)}): ${logSummaries.join('; ')}`;
      const logSummaryText = truncateLogSummary(fullLogText);

      await conn.execute(
        `INSERT INTO cashier_report_logs (report_id, branch_id, report_date, user_id, user_name, user_role, action, summary, changes)
         VALUES (?, ?, ?, ?, ?, ?, 'update', ?, ?)`,
        [
          targetReportId,
          branchId,
          dateStr,
          user?.id || null,
          user?.name || user?.email || 'Admin',
          user?.role || 'admin',
          logSummaryText,
          JSON.stringify([{ field: 'piutang_items', label: 'Input Piutang Mitra', oldValue: null, newValue: fullLogText }])
        ]
      );

      return {
        id: createdItems[0].id,
        count: createdItems.length,
        items: createdItems,
        report_id: targetReportId,
        report_date: dateStr,
        transaction_id: omzetTxId || null,
        attached_to_omzet: Boolean(omzetTxId)
      };
    });
  }

  static async updatePiutangItem({ itemId, branchId, payload, user }) {
    await ensurePiutangDetailIdColumn();

    const mitraId = parseInt(payload?.mitra_piutang_id, 10);
    if (!Number.isFinite(mitraId) || mitraId <= 0) {
      const err = new Error('Mitra Piutang wajib dipilih.');
      err.statusCode = 400;
      throw err;
    }

    const amount = round2(payload?.amount);
    const paidAmount = round2(payload?.paid_amount || 0);
    if (amount <= 0) {
      const err = new Error('Nominal piutang wajib lebih dari 0.');
      err.statusCode = 400;
      throw err;
    }
    if (paidAmount < 0 || paidAmount > amount) {
      const err = new Error('DP / Sudah Dibayar tidak boleh negatif atau melebihi nominal piutang.');
      err.statusCode = 400;
      throw err;
    }

    const notesText = String(payload?.notes || '').trim();

    return await dbTransaction(async (conn) => {
      const [itemRows] = await conn.execute(
        `SELECT crpi.*, cdr.report_date, cdr.omzet_transaction_id, t.external_reference_id as tx_ext_ref
         FROM cashier_report_piutang_items crpi
         INNER JOIN cashier_daily_reports cdr ON crpi.report_id = cdr.id
         LEFT JOIN transactions t ON crpi.transaction_id = t.id AND t.status_deleted = false
         WHERE crpi.id = ? AND crpi.branch_id = ?
         LIMIT 1`,
        [itemId, branchId]
      );
      const existing = itemRows[0];
      if (!existing) {
        const err = new Error('Data Piutang Mitra tidak ditemukan.');
        err.statusCode = 404;
        throw err;
      }

      const [mitraRows] = await conn.execute(
        `SELECT id, nama FROM mitra_piutang WHERE id = ? AND branch_id = ? AND deleted_at IS NULL LIMIT 1`,
        [mitraId, branchId]
      );
      const mitra = mitraRows[0];
      if (!mitra) {
        const err = new Error('Mitra Piutang tidak ditemukan di cabang ini.');
        err.statusCode = 404;
        throw err;
      }

      const dateStr = sanitizeDateOnly(existing.report_date);
      const isLegacyStandalone =
        Boolean(existing.transaction_id) &&
        !existing.transaction_mitra_detail_id &&
        String(existing.tx_ext_ref || '') === `cashier_report_piutang_${existing.id}`;

      let totalCashRepayments = 0;
      let totalWriteoffs = 0;
      if (existing.transaction_mitra_detail_id) {
        const [repayRows] = await conn.execute(
          `SELECT
             COALESCE(SUM(CASE WHEN COALESCE(is_writeoff, 0) = 0 THEN amount ELSE 0 END), 0) as total_cash_repaid,
             COALESCE(SUM(CASE WHEN COALESCE(is_writeoff, 0) = 1 THEN amount ELSE 0 END), 0) as total_writeoff
           FROM transaction_repayments
           WHERE (
             transaction_mitra_detail_id = ?
             OR (transaction_mitra_detail_id IS NULL AND transaction_id = ? AND mitra_piutang_id = ?)
           ) AND deleted_at IS NULL`,
          [existing.transaction_mitra_detail_id, existing.transaction_id || 0, existing.mitra_piutang_id]
        );
        totalCashRepayments = round2(repayRows[0]?.total_cash_repaid || 0);
        totalWriteoffs = round2(repayRows[0]?.total_writeoff || 0);
      } else if (isLegacyStandalone && existing.transaction_id) {
        const [repayRows] = await conn.execute(
          `SELECT
             COALESCE(SUM(CASE WHEN COALESCE(is_writeoff, 0) = 0 THEN amount ELSE 0 END), 0) as total_cash_repaid,
             COALESCE(SUM(CASE WHEN COALESCE(is_writeoff, 0) = 1 THEN amount ELSE 0 END), 0) as total_writeoff
           FROM transaction_repayments
           WHERE transaction_id = ? AND deleted_at IS NULL`,
          [existing.transaction_id]
        );
        totalCashRepayments = round2(repayRows[0]?.total_cash_repaid || 0);
        totalWriteoffs = round2(repayRows[0]?.total_writeoff || 0);
      }
      const totalRepayments = totalCashRepayments;

      // Enforce audit-piutang-kas formula: remaining_debt = Porsi Nominal - max(DP, Cash Repayments) - Write-offs
      const effectivePaid = Math.max(paidAmount, totalCashRepayments);
      const totalSettled = round2(effectivePaid + totalWriteoffs);
      if (amount < totalSettled) {
        const err = new Error(`Nominal piutang tidak boleh lebih kecil dari pembayaran & pemutihan yang sudah tercatat (${formatCurrencySimple(totalSettled)}).`);
        err.statusCode = 400;
        throw err;
      }
      const remainingDebt = Math.max(0, round2(amount - totalSettled));

      const omzetTxId = await this._resolveOmzetTransactionForReport(conn, {
        reportId: existing.report_id,
        branchId,
        dateStr
      });

      let finalTxId = existing.transaction_id ? Number(existing.transaction_id) : null;
      let finalTmdId = existing.transaction_mitra_detail_id ? Number(existing.transaction_mitra_detail_id) : null;

      if (finalTmdId && finalTxId) {
        const [updTmd] = await conn.execute(
          `UPDATE transaction_mitra_details
           SET mitra_piutang_id = ?, amount = ?, paid_amount = ?, remaining_debt = ?
           WHERE id = ?`,
          [mitraId, amount, effectivePaid, remainingDebt, finalTmdId]
        );
        if (!updTmd.affectedRows) {
          const targetTxId = omzetTxId || finalTxId;
          const [insTmd] = await conn.execute(
            `INSERT INTO transaction_mitra_details (transaction_id, mitra_piutang_id, amount, paid_amount, remaining_debt)
             VALUES (?, ?, ?, ?, ?)`,
            [targetTxId, mitraId, amount, effectivePaid, remainingDebt]
          );
          finalTxId = targetTxId;
          finalTmdId = insTmd.insertId;
        }
        if (Number(existing.mitra_piutang_id) !== mitraId) {
          await conn.execute(
            `UPDATE transaction_repayments
             SET mitra_piutang_id = ?
             WHERE transaction_mitra_detail_id = ?
                OR (transaction_mitra_detail_id IS NULL AND transaction_id = ? AND mitra_piutang_id = ?)`,
            [mitraId, finalTmdId, finalTxId, existing.mitra_piutang_id]
          );
        }
        await this._recalculateTransactionMitraSummary(conn, finalTxId);
      } else if (isLegacyStandalone && omzetTxId && totalRepayments === 0) {
        // Migrate legacy standalone PENDAPATAN LAINNYA transaction onto Omzet Penjualan allocation
        const nowSql = new Date().toISOString().slice(0, 19).replace('T', ' ');
        await conn.execute(
          `UPDATE transactions SET status_deleted = true, deleted_at = ? WHERE id = ?`,
          [nowSql, finalTxId]
        );
        const [insTmd] = await conn.execute(
          `INSERT INTO transaction_mitra_details (transaction_id, mitra_piutang_id, amount, paid_amount, remaining_debt)
           VALUES (?, ?, ?, ?, ?)`,
          [omzetTxId, mitraId, amount, effectivePaid, remainingDebt]
        );
        finalTxId = omzetTxId;
        finalTmdId = insTmd.insertId;
        await this._recalculateTransactionMitraSummary(conn, omzetTxId);
      } else if (isLegacyStandalone && finalTxId) {
        const txNote = notesText || `Piutang Mitra - ${mitra.nama} (Laporan Kasir ${dateStr})`;
        await conn.execute(
          `UPDATE transactions
           SET amount = ?, note = ?, paid_amount = ?, remaining_debt = ?, mitra_piutang_id = ?
           WHERE id = ? AND status_deleted = false`,
          [amount, txNote, effectivePaid, remainingDebt, mitraId, finalTxId]
        );
        await conn.execute(`DELETE FROM transaction_mitra_details WHERE transaction_id = ?`, [finalTxId]);
        await conn.execute(
          `INSERT INTO transaction_mitra_details (transaction_id, mitra_piutang_id, amount, paid_amount, remaining_debt)
           VALUES (?, ?, ?, ?, ?)`,
          [finalTxId, mitraId, amount, effectivePaid, remainingDebt]
        );
      } else if (!finalTxId && omzetTxId) {
        const [insTmd] = await conn.execute(
          `INSERT INTO transaction_mitra_details (transaction_id, mitra_piutang_id, amount, paid_amount, remaining_debt)
           VALUES (?, ?, ?, ?, ?)`,
          [omzetTxId, mitraId, amount, effectivePaid, remainingDebt]
        );
        finalTxId = omzetTxId;
        finalTmdId = insTmd.insertId;
        await this._recalculateTransactionMitraSummary(conn, omzetTxId);
      }

      await conn.execute(
        `UPDATE cashier_report_piutang_items
         SET mitra_piutang_id = ?, category_id = NULL, bank_account_id = NULL, transaction_id = ?, transaction_mitra_detail_id = ?, amount = ?, paid_amount = ?, remaining_debt = ?, notes = ?
         WHERE id = ?`,
        [mitraId, finalTxId, finalTmdId, amount, effectivePaid, remainingDebt, notesText || null, itemId]
      );

      const summary = `Memperbarui Piutang Mitra "${mitra.nama}" menjadi ${formatCurrencySimple(amount)} (Sisa: ${formatCurrencySimple(remainingDebt)})`;
      await conn.execute(
        `INSERT INTO cashier_report_logs (report_id, branch_id, report_date, user_id, user_name, user_role, action, summary, changes)
         VALUES (?, ?, ?, ?, ?, ?, 'update', ?, ?)`,
        [
          existing.report_id,
          branchId,
          dateStr,
          user?.id || null,
          user?.name || user?.email || 'Admin',
          user?.role || 'admin',
          truncateLogSummary(summary),
          JSON.stringify([{ field: 'piutang_items', label: 'Edit Piutang Mitra', oldValue: formatCurrencySimple(existing.amount), newValue: summary }])
        ]
      );

      return { id: itemId, transaction_id: finalTxId };
    });
  }

  static async deletePiutangItem({ itemId, branchId, user }) {
    await ensurePiutangDetailIdColumn();

    return await dbTransaction(async (conn) => {
      const [itemRows] = await conn.execute(
        `SELECT crpi.*, mp.nama as mitra_nama, cdr.report_date, t.external_reference_id as tx_ext_ref
         FROM cashier_report_piutang_items crpi
         INNER JOIN cashier_daily_reports cdr ON crpi.report_id = cdr.id
         LEFT JOIN mitra_piutang mp ON crpi.mitra_piutang_id = mp.id
         LEFT JOIN transactions t ON crpi.transaction_id = t.id AND t.status_deleted = false
         WHERE crpi.id = ? AND crpi.branch_id = ?
         LIMIT 1`,
        [itemId, branchId]
      );
      const existing = itemRows[0];
      if (!existing) {
        const err = new Error('Data Piutang Mitra tidak ditemukan.');
        err.statusCode = 404;
        throw err;
      }

      const isLegacyStandalone =
        Boolean(existing.transaction_id) &&
        !existing.transaction_mitra_detail_id &&
        String(existing.tx_ext_ref || '') === `cashier_report_piutang_${existing.id}`;

      if (existing.transaction_mitra_detail_id) {
        const [repayRows] = await conn.execute(
          `SELECT COUNT(*) as cnt
           FROM transaction_repayments
           WHERE (
             transaction_mitra_detail_id = ?
             OR (transaction_mitra_detail_id IS NULL AND transaction_id = ? AND mitra_piutang_id = ?)
           ) AND deleted_at IS NULL`,
          [existing.transaction_mitra_detail_id, existing.transaction_id || 0, existing.mitra_piutang_id]
        );
        if (Number(repayRows[0]?.cnt || 0) > 0) {
          const err = new Error('Piutang ini sudah memiliki riwayat cicilan/pelunasan. Hapus cicilan di menu Mitra Piutang terlebih dahulu.');
          err.statusCode = 400;
          throw err;
        }
        await conn.execute(`DELETE FROM transaction_mitra_details WHERE id = ?`, [existing.transaction_mitra_detail_id]);
        if (existing.transaction_id) {
          await this._recalculateTransactionMitraSummary(conn, existing.transaction_id);
        }
      } else if (isLegacyStandalone && existing.transaction_id) {
        const [repayRows] = await conn.execute(
          `SELECT COUNT(*) as cnt FROM transaction_repayments WHERE transaction_id = ? AND deleted_at IS NULL`,
          [existing.transaction_id]
        );
        if (Number(repayRows[0]?.cnt || 0) > 0) {
          const err = new Error('Piutang ini sudah memiliki riwayat cicilan/pelunasan. Hapus cicilan di menu Mitra Piutang terlebih dahulu.');
          err.statusCode = 400;
          throw err;
        }
        const nowSql = new Date().toISOString().slice(0, 19).replace('T', ' ');
        await conn.execute(
          `UPDATE transactions SET status_deleted = true, deleted_at = ? WHERE id = ?`,
          [nowSql, existing.transaction_id]
        );
      }

      await conn.execute(`DELETE FROM cashier_report_piutang_items WHERE id = ?`, [itemId]);

      const dateStr = sanitizeDateOnly(existing.report_date);
      const summary = `Menghapus Piutang Mitra "${existing.mitra_nama || '-'}" sebesar ${formatCurrencySimple(existing.amount)}`;
      await conn.execute(
        `INSERT INTO cashier_report_logs (report_id, branch_id, report_date, user_id, user_name, user_role, action, summary, changes)
         VALUES (?, ?, ?, ?, ?, ?, 'update', ?, ?)`,
        [
          existing.report_id,
          branchId,
          dateStr,
          user?.id || null,
          user?.name || user?.email || 'Admin',
          user?.role || 'admin',
          truncateLogSummary(summary),
          JSON.stringify([{ field: 'piutang_items', label: 'Hapus Piutang Mitra', oldValue: summary, newValue: null }])
        ]
      );

      return { id: itemId, report_id: Number(existing.report_id) };
    });
  }

  static async togglePiutangVerification({ itemId, isVerified, user }) {
    const nextVerified = isVerified ? 1 : 0;
    const verifiedBy = nextVerified ? (user?.id || null) : null;
    const verifiedAt = nextVerified ? new Date() : null;

    await query(
      `UPDATE cashier_report_piutang_items
       SET is_verified = ?, verified_by = ?, verified_at = ?
       WHERE id = ?`,
      [nextVerified, verifiedBy, verifiedAt, itemId]
    );

    const updatedRows = await query(
      `SELECT crpi.id, crpi.report_id, crpi.is_verified, crpi.verified_by, crpi.verified_at,
              COALESCE(uv.name, uv.email) as verified_by_name
       FROM cashier_report_piutang_items crpi
       LEFT JOIN users uv ON crpi.verified_by = uv.id
       WHERE crpi.id = ?
       LIMIT 1`,
      [itemId]
    );

    const row = updatedRows[0];
    if (!row) return null;
    return {
      id: Number(row.id),
      report_id: Number(row.report_id),
      is_verified: Boolean(row.is_verified),
      verified_by: row.verified_by ? Number(row.verified_by) : null,
      verified_by_name: row.verified_by_name || null,
      verified_at: row.verified_at || null
    };
  }
}

module.exports = CashierReport;
