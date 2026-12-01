const Branch = require('../../models/Branch');
const BranchReport = require('../../models/BranchReport');
const BranchReportLog = require('../../models/BranchReportLog');
const BagiHasilTemplate = require('../../models/BagiHasilTemplate');
const Category = require('../../models/Category');
const Transaction = require('../../models/Transaction');
const User = require('../../models/User');
const { query } = require('../../config/database');
const { computeBranchSystemSalesChannels } = require('../../utils/salesChannelHelper');
const {
    getTscAggJoinSql,
    getTscAggParams,
    getTransactionPb1SubquerySql,
    getTransactionTaxableAmountSubquerySql
} = require('../../utils/pb1Helper');

const INCOME_TSC_SCOPE_WHERE = `t_sub.branch_id = ? AND t_sub.type = 'income' AND t_sub.transaction_date BETWEEN ? AND ? AND t_sub.status_deleted = false AND (t_sub.is_draft = false OR t_sub.is_draft IS NULL) AND t_sub.is_umum = true`;

const normalizeBagiHasilArray = (arr) =>
    JSON.stringify(
        (Array.isArray(arr) ? arr : []).map(item => ({
            title: String(item?.title || item?.name || '').trim(),
            percentage: Number(item?.percentage) || 0,
            amount: Number(item?.amount) || 0,
            subItems: (Array.isArray(item?.subItems) ? item.subItems : []).map(sub => ({
                title: String(sub?.title || sub?.name || '').trim(),
                percentage: Number(sub?.percentage) || 0,
                amount: Number(sub?.amount) || 0,
                subsidi: Number(sub?.subsidi) || 0,
                is_active: sub?.is_active !== false,
            })),
        }))
    );

const parseTemplateNumber = (val) => {
    if (typeof val === 'number') return Number.isFinite(val) ? val : 0;
    if (val === null || val === undefined) return 0;
    const str = String(val).trim();
    if (!str) return 0;
    if (/^\d{1,3}(\.\d{3})+(,\d+)?$/.test(str)) {
        const num = parseFloat(str.replace(/\./g, '').replace(/,/g, '.'));
        return Number.isFinite(num) ? num : 0;
    }
    const num = parseFloat(str.replace(/,/g, '.'));
    return Number.isFinite(num) ? num : 0;
};

const normalizeBagiHasilTemplateSignature = (arr) =>
    JSON.stringify(
        (Array.isArray(arr) ? arr : []).map(item => ({
            title: String(item?.title || item?.name || '').trim(),
            percentage: Math.round(parseTemplateNumber(item?.percentage) * 1000) / 1000,
            subItems: (Array.isArray(item?.subItems) ? item.subItems : []).map(sub => ({
                title: String(sub?.title || sub?.name || '').trim(),
                percentage: Math.round(parseTemplateNumber(sub?.percentage) * 1000) / 1000,
                subsidi: Math.round(parseTemplateNumber(sub?.subsidi) * 100) / 100,
                is_active: sub?.is_active !== false,
            })),
        }))
    );

const fetchBagiHasilApprovalContext = async (branchId, month, year, fallbackUserId) => {
    await User.ensurePermissionColumns();
    const branchObj = await Branch.findById(branchId);
    const rootOwnerId = branchObj
        ? await User.resolveEcosystemOwnerId(branchObj.owner_id)
        : await User.resolveEcosystemOwnerId(fallbackUserId);

    let bagiHasilApprovers = {
        approver_1_user_id: null,
        approver_1_name: null,
        approver_2_user_id: null,
        approver_2_name: null,
        require_approval: true,
    };

    try {
        const approverRows = await query(
            `SELECT s.approver_1_user_id, u1.name as approver_1_name, u1.email as approver_1_email,
                    s.approver_2_user_id, u2.name as approver_2_name, u2.email as approver_2_email,
                    s.require_approval
             FROM bagi_hasil_approval_settings s
             LEFT JOIN users u1 ON s.approver_1_user_id = u1.id
             LEFT JOIN users u2 ON s.approver_2_user_id = u2.id
             WHERE s.owner_id = ?`,
            [rootOwnerId]
        );
        if (approverRows.length > 0) {
            const row = approverRows[0];
            bagiHasilApprovers = {
                approver_1_user_id: row.approver_1_user_id || null,
                approver_1_name: row.approver_1_name || row.approver_1_email || null,
                approver_2_user_id: row.approver_2_user_id || null,
                approver_2_name: row.approver_2_name || row.approver_2_email || null,
                require_approval:
                    row.require_approval === undefined || row.require_approval === null
                        ? true
                        : Boolean(row.require_approval),
            };
        }
    } catch (e) {
        console.warn('Error fetching bagi_hasil_approval_settings:', e.message);
    }

    let pendingRequest = null;
    try {
        const reqRows = await query(
            `SELECT r.*,
                    req_u.name as requested_by_name, req_u.email as requested_by_email,
                    app1_u.name as approved_1_by_name, app1_u.email as approved_1_by_email,
                    app2_u.name as approved_2_by_name, app2_u.email as approved_2_by_email,
                    rej_u.name as rejected_by_name, rej_u.email as rejected_by_email
             FROM bagi_hasil_requests r
             LEFT JOIN users req_u ON r.requested_by = req_u.id
             LEFT JOIN users app1_u ON r.approved_1_by = app1_u.id
             LEFT JOIN users app2_u ON r.approved_2_by = app2_u.id
             LEFT JOIN users rej_u ON r.rejected_by = rej_u.id
             WHERE r.branch_id = ? AND r.month = ? AND r.year = ?
               AND r.status IN ('pending_level_1', 'pending_level_2')
             ORDER BY r.id DESC
             LIMIT 1`,
            [branchId, month, year]
        );
        if (reqRows.length > 0) {
            const r = reqRows[0];
            let oldBh = [];
            let newBh = [];
            try { oldBh = r.old_bagi_hasil ? JSON.parse(r.old_bagi_hasil) : []; } catch {}
            try { newBh = r.new_bagi_hasil ? JSON.parse(r.new_bagi_hasil) : []; } catch {}
            pendingRequest = {
                id: r.id,
                branch_id: r.branch_id,
                month: r.month,
                year: r.year,
                requested_by: r.requested_by,
                requested_by_name: r.requested_by_name || r.requested_by_email || 'Co-Owner',
                old_bagi_hasil: oldBh,
                new_bagi_hasil: newBh,
                status: r.status,
                approver_1_id: r.approver_1_id || bagiHasilApprovers.approver_1_user_id,
                approved_1_by: r.approved_1_by,
                approved_1_by_name: r.approved_1_by_name || r.approved_1_by_email || null,
                approved_1_at: r.approved_1_at,
                approver_2_id: r.approver_2_id || bagiHasilApprovers.approver_2_user_id,
                approved_2_by: r.approved_2_by,
                approved_2_by_name: r.approved_2_by_name || r.approved_2_by_email || null,
                approved_2_at: r.approved_2_at,
                created_at: r.created_at,
                updated_at: r.updated_at,
            };
        }
    } catch (e) {
        console.warn('Error fetching bagi_hasil_requests:', e.message);
    }

    return { rootOwnerId, bagiHasilApprovers, pendingRequest };
};

/**
 * GET /api/branch-reports/:branchId?month=2&year=2026
 *
 * Ambil laporan untuk branch & periode.
 * - Hitung omzet & pengeluaran dari transaksi kas umum (is_umum = true)
 * - Ambil/buat record di branch_reports
 * - Return gabungan data otomatis + data manual
 */
const getReport = async (req, res, next) => {
    try {
        const { branchId } = req.params;
        const month = parseInt(req.query.month) || new Date().getMonth() + 1;
        const year = parseInt(req.query.year) || new Date().getFullYear();
        const customStart = typeof req.query.startDate === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(req.query.startDate) ? req.query.startDate : null;
        const customEnd = typeof req.query.endDate === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(req.query.endDate) ? req.query.endDate : null;
        const hasCustomRange = Boolean(customStart && customEnd);

        // Validasi akses
        const hasAccess = await Branch.userHasAccess(req.userId, parseInt(branchId), req.user.role);
        if (!hasAccess) {
            return res.status(403).json({ success: false, message: 'Akses ditolak' });
        }

        // Use transaction_date instead of created_at for better accounting accuracy
        const startDate = hasCustomRange ? customStart : `${year}-${String(month).padStart(2, '0')}-01`;
        const daysInMonth = new Date(year, month, 0).getDate();
        const endDate = hasCustomRange ? customEnd : `${year}-${String(month).padStart(2, '0')}-${String(daysInMonth).padStart(2, '0')}`;

        // Previous month for Pelunasan Piutang label
        const prevMonthDate = new Date(year, month - 2, 1);
        const prevMonthName = prevMonthDate.toLocaleDateString('id-ID', { month: 'long', year: 'numeric' });

        // 1. Omzet Total (Kas Umum) - Only include regular income (NOT debt payments)
        // SYNC WITH ADD/EDIT: Use (paid_amount if debt else amount) + pb1, AND filter is_umum = true

        // AUDIT LOG: Temukan transaksi yang kategorinya 'Kas Simpanan' tapi is_savings-nya FALSE
        const suspiciousSavings = await query(
            `SELECT t.id, t.amount, t.note, t.transaction_date, c.name as category_name
             FROM transactions t
             JOIN categories c ON t.category_id = c.id
             WHERE t.branch_id = ? 
               AND t.transaction_date BETWEEN ? AND ? 
               AND t.status_deleted = false AND (t.is_draft = false OR t.is_draft IS NULL)
               AND (t.is_savings = 0 OR t.is_savings IS NULL)
               AND c.name LIKE '%Kas Simpanan%'`,
            [branchId, startDate, endDate]
        );


        const incomeResult = await query(
            `SELECT 
                SUM(
                    CASE 
                        WHEN (t.is_debt_payment = 1 OR t.is_debt_payment = true) THEN COALESCE(t.paid_amount, 0) 
                        ELSE (t.amount + COALESCE(future_ref.amount, 0)) 
                    END
                ) as total_gross,
                SUM(
                    COALESCE(${getTransactionTaxableAmountSubquerySql('t')}, 0)
                ) as taxable_amount,
                SUM(
                    ${getTransactionPb1SubquerySql('t', 'tsc_agg')}
                ) as total_pb1
             FROM transactions t
             LEFT JOIN categories c ON t.category_id = c.id
             LEFT JOIN (
                 SELECT transaction_id, SUM(amount) as amount 
                 FROM transaction_refunds 
                 WHERE refund_date > ? 
                 GROUP BY transaction_id
             ) future_ref ON t.id = future_ref.transaction_id
             ${getTscAggJoinSql('tsc_agg', INCOME_TSC_SCOPE_WHERE, 't')}
             WHERE t.branch_id = ? 
               AND t.type = 'income' 
               AND t.transaction_date BETWEEN ? AND ? 
               AND t.status_deleted = false AND (t.is_draft = false OR t.is_draft IS NULL)
               AND t.is_umum = true
               AND (c.name NOT LIKE '%Kas Simpanan%' OR c.name IS NULL)`,
            [endDate, ...getTscAggParams([branchId, startDate, endDate]), branchId, startDate, endDate]
        );

        const pastIncomeRefundsResult = await query(
            `SELECT COALESCE(SUM(tr.amount), 0) as total_past_refunds
             FROM transaction_refunds tr
             JOIN transactions t ON tr.transaction_id = t.id
             WHERE t.branch_id = ?
               AND t.type = 'income'
               AND tr.refund_date BETWEEN ? AND ?
               AND t.transaction_date < ?
               AND t.status_deleted = false AND (t.is_draft = false OR t.is_draft IS NULL)
               AND t.is_umum = true`,
            [branchId, startDate, endDate, startDate]
        );
        const pastIncomeRefunds = parseFloat(pastIncomeRefundsResult[0]?.total_past_refunds || 0);

        const systemOmzetGross = (parseFloat(incomeResult[0].total_gross) || 0) - pastIncomeRefunds;
        const systemTaxable = parseFloat(incomeResult[0].taxable_amount) || 0;
        const systemPb1 = incomeResult[0]?.total_pb1 !== undefined && incomeResult[0]?.total_pb1 !== null
            ? parseFloat(incomeResult[0].total_pb1) || 0
            : Math.round((systemTaxable * 10) / 110);
        const systemOmzet = systemOmzetGross - systemPb1;

        // 2. Pengeluaran Breakdown (Net per Category, Period-Aware regarding refunds)
        // SYNC WITH ADD/EDIT: Use (paid_amount if debt else amount) + pb1 for regular expenses
        let expenseBreakdown = await query(
            `SELECT category_name, SUM(total) as total
             FROM (
                /* 1. Pengeluaran Reguler & Retur dalam periode */
                SELECT COALESCE(c.name, 'Lain-lain') as category_name, 
                       (CASE 
                            WHEN t.type = 'expense' THEN 
                                (CASE WHEN (t.is_debt_payment = 1 OR t.is_debt_payment = true) THEN COALESCE(t.paid_amount, 0) ELSE (t.amount + COALESCE(future_ref.amount, 0)) END) + COALESCE(t.pb1, 0)
                            ELSE 
                                -(t.amount + COALESCE(future_ref.amount, 0) + COALESCE(t.pb1, 0))
                        END) as total 
                FROM transactions t 
                LEFT JOIN categories c ON t.category_id = c.id 
                LEFT JOIN (
                    SELECT transaction_id, SUM(amount) as amount 
                    FROM transaction_refunds 
                    WHERE refund_date > ? 
                    GROUP BY transaction_id
                ) future_ref ON t.id = future_ref.transaction_id
                WHERE t.branch_id = ? 
                  AND t.transaction_date BETWEEN ? AND ? 
                  AND t.status_deleted = false AND (t.is_draft = false OR t.is_draft IS NULL)
                  AND t.is_umum = true
                  AND (t.is_savings = 0 OR t.is_savings IS NULL)
                  AND (
                    t.type = 'expense' 
                    OR (t.type = 'income' AND c.name IS NOT NULL AND UPPER(c.name) NOT LIKE '%OMZET%' AND UPPER(c.name) NOT LIKE '%OMSET%' AND t.category_id IN (
                       SELECT DISTINCT category_id FROM transactions WHERE branch_id = ? AND type = 'expense' AND status_deleted = false AND (is_draft = false OR is_draft IS NULL) AND category_id IS NOT NULL
                    ))
                  )

                UNION ALL

                /* 2. Rincian Simpanan (Diambil dari tabel detail simpanan) */
                SELECT c.name as category_name,
                       tsd.amount as total
                FROM transaction_savings_details tsd
                JOIN transactions t ON tsd.transaction_id = t.id
                JOIN categories c ON tsd.category_id = c.id
                WHERE t.branch_id = ? 
                  AND t.transaction_date BETWEEN ? AND ? 
                  AND t.status_deleted = false AND (t.is_draft = false OR t.is_draft IS NULL)
                  AND t.is_umum = true
                  AND t.type = 'expense'
                  AND t.is_savings = 1

                UNION ALL

                /* 3. Refund yang terjadi di periode ini untuk transaksi pengeluaran sebelum startDate */
                SELECT COALESCE(c.name, 'Lain-lain') as category_name,
                       -tr.amount as total
                FROM transaction_refunds tr
                JOIN transactions t ON tr.transaction_id = t.id
                LEFT JOIN categories c ON t.category_id = c.id
                WHERE t.branch_id = ?
                  AND t.type = 'expense'
                  AND tr.refund_date BETWEEN ? AND ?
                  AND t.transaction_date < ?
                  AND t.status_deleted = false AND (t.is_draft = false OR t.is_draft IS NULL)
                  AND t.is_umum = true
                  AND (t.is_savings = 0 OR t.is_savings IS NULL)
             ) as consolidated
             GROUP BY category_name
             HAVING SUM(total) != 0`,
            [endDate, branchId, startDate, endDate, branchId, branchId, startDate, endDate, branchId, startDate, endDate, startDate]
        );

        // Fetch product items (Rincian Kategori) for expense transactions (strictly at product level, not brand)
        try {
            const recordedProductItems = await query(
                `SELECT 
                    COALESCE(c.name, pc.name, 'Lain-lain') as category_name,
                    p.id as product_id,
                    p.name as product_name,
                    SUM(tpi.amount) as total_amount
                 FROM transaction_product_items tpi
                 JOIN products p ON tpi.product_id = p.id
                 JOIN transactions t ON tpi.transaction_id = t.id
                 LEFT JOIN categories c ON t.category_id = c.id
                 LEFT JOIN categories pc ON p.category_id = pc.id
                 WHERE t.branch_id = ?
                   AND t.transaction_date BETWEEN ? AND ?
                   AND t.status_deleted = false AND (t.is_draft = false OR t.is_draft IS NULL)
                   AND t.is_umum = true
                   AND t.type = 'expense'
                 GROUP BY category_name, p.id, p.name
                 HAVING total_amount > 0
                 ORDER BY total_amount DESC`,
                [branchId, startDate, endDate]
            );

            const branchProducts = await query(
                `SELECT p.id, p.name, p.category_id, c.name as category_name
                 FROM products p
                 JOIN categories c ON p.category_id = c.id
                 WHERE p.branch_id = ? AND p.status_deleted = 0 AND p.is_active = 1`,
                [branchId]
            );

            const categoryItemsMap = {};
            for (const item of recordedProductItems) {
                const catName = item.category_name;
                if (!categoryItemsMap[catName]) categoryItemsMap[catName] = {};
                const pName = item.product_name.trim();
                categoryItemsMap[catName][pName] = (categoryItemsMap[catName][pName] || 0) + (parseFloat(item.total_amount) || 0);
            }

            expenseBreakdown = expenseBreakdown.map(item => {
                const itemsObj = categoryItemsMap[item.category_name] || {};

                // Get all master products registered for this category
                const catMasterProducts = branchProducts.filter(p => 
                    p.category_name && item.category_name && 
                    p.category_name.toLowerCase().trim() === item.category_name.toLowerCase().trim()
                );

                // Build a combined map: all master products first, then any extra transaction items
                const fullItemsMap = {};

                // 1. Initialize all master products with their amount (or 0 if not transacted)
                for (const mp of catMasterProducts) {
                    const pName = mp.name.trim();
                    fullItemsMap[pName] = itemsObj[pName] !== undefined ? itemsObj[pName] : 0;
                }

                // 2. Add any items from transactions that might not be in master products
                for (const [pName, amt] of Object.entries(itemsObj)) {
                    if (fullItemsMap[pName] === undefined) {
                        fullItemsMap[pName] = amt;
                    }
                }

                const items = Object.entries(fullItemsMap)
                    .map(([pName, amt]) => ({
                        product_name: pName,
                        amount: amt
                    }))
                    .sort((a, b) => {
                        // Sort by amount DESC first, then alphabetical for items with same amount
                        if (b.amount !== a.amount) {
                            return b.amount - a.amount;
                        }
                        return a.product_name.localeCompare(b.product_name);
                    });

                return {
                    ...item,
                    total: parseFloat(item.total) || 0,
                    items: items
                };
            });
        } catch (err) {
            console.error('Error attaching category rincian items:', err);
        }

        // 3. Pengeluaran Total (MUST match the sum of breakdown items + Mitra Piutang)
        const folderPengeluaran = expenseBreakdown.reduce((sum, item) => sum + (parseFloat(item.total) || 0), 0);

        // Fetch Total Mitra Piutang
        const mitraPiutangResult = await query(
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
              ) as total_piutang`,
            [
              endDate + ' 23:59:59',
              branchId,
              startDate + ' 00:00:00',
              endDate + ' 23:59:59',
              endDate + ' 23:59:59',
              branchId,
              startDate + ' 00:00:00',
              endDate + ' 23:59:59'
            ]
        );
        const totalPiutangMitra = parseFloat(mitraPiutangResult[0].total_piutang) || 0;

        const systemPengeluaran = folderPengeluaran + totalPiutangMitra;

        // 4. Pelunasan Piutang Bulan Lalu
        const debtRepaymentResult = await query(
            `SELECT SUM(tr.amount) as total
             FROM transaction_repayments tr
             JOIN transactions t ON tr.transaction_id = t.id
             WHERE tr.payment_date BETWEEN ? AND ?
               AND tr.deleted_at IS NULL
               AND t.transaction_date < ?
               AND t.branch_id = ?
               AND t.status_deleted = false AND (t.is_draft = false OR t.is_draft IS NULL)`,
            [startDate, endDate, startDate, branchId]
        );
        const pelunasanPiutangBulanLalu = parseFloat(debtRepaymentResult[0].total) || 0;

        // 5. Pendapatan Breakdown (By Category) 
        // SYNC WITH ADD/EDIT: Include PB1 and filter is_umum = true
        const incomeBreakdownResult = await query(
            `SELECT 
                t.category_id,
                COALESCE(c.name, 'Lain-lain') as category_name,
                t.is_debt_payment,
                SUM(t.amount + COALESCE(future_ref.amount, 0)) as total_gross,
                SUM(
                    COALESCE(${getTransactionTaxableAmountSubquerySql('t')}, 0)
                ) as taxable_amount,
                SUM(
                    ${getTransactionPb1SubquerySql('t', 'tsc_agg')}
                ) as total_pb1,
                (SELECT COUNT(*) FROM transactions t2 WHERE t2.category_id = t.category_id AND t2.type = 'expense' AND t2.status_deleted = false AND t2.branch_id = t.branch_id) as has_expense
             FROM transactions t
             LEFT JOIN categories c ON t.category_id = c.id
             LEFT JOIN (
                 SELECT transaction_id, SUM(amount) as amount 
                 FROM transaction_refunds 
                 WHERE refund_date > ? 
                 GROUP BY transaction_id
             ) future_ref ON t.id = future_ref.transaction_id
             ${getTscAggJoinSql('tsc_agg', INCOME_TSC_SCOPE_WHERE, 't')}
             WHERE t.branch_id = ?
               AND t.type = 'income'
               AND t.transaction_date BETWEEN ? AND ?
               AND t.status_deleted = false AND (t.is_draft = false OR t.is_draft IS NULL)
               AND t.is_umum = true
               AND (c.name NOT LIKE '%Kas Simpanan%' OR c.name IS NULL)
             GROUP BY category_name, t.is_debt_payment, t.category_id`,
            [endDate, ...getTscAggParams([branchId, startDate, endDate]), branchId, startDate, endDate]
        );

        // Group them into the display format
        const groupedIncome = {
            'OMZET PENJUALAN': { total_net: 0, total_tax: 0, category_id: null },
            'Pendapatan Lain-lain': { total_net: 0, total_tax: 0, category_id: null }
        };
        
        incomeBreakdownResult.forEach(item => {
            const gross = parseFloat(item.total_gross) || 0;
            const taxable = parseFloat(item.taxable_amount) || 0;
            const tax = item.total_pb1 !== undefined && item.total_pb1 !== null
                ? parseFloat(item.total_pb1) || 0
                : Math.round((taxable * 10) / 110);
            const net = gross - tax;

            const nameUpper = item.category_name.toUpperCase();
            const hasExpense = parseInt(item.has_expense) > 0;

            // Check if it's an Omzet variation
            const isOmzet = nameUpper.includes('OMZET') || nameUpper.includes('OMSET');

            if (isOmzet) {
                groupedIncome['OMZET PENJUALAN'].total_net += net;
                groupedIncome['OMZET PENJUALAN'].total_tax += tax;
                if (!groupedIncome['OMZET PENJUALAN'].category_id && item.category_id) {
                    groupedIncome['OMZET PENJUALAN'].category_id = item.category_id;
                }
            } else {
                if ((!item.is_debt_payment || item.is_debt_payment == 0) && !hasExpense) {
                    groupedIncome['Pendapatan Lain-lain'].total_net += net;
                    groupedIncome['Pendapatan Lain-lain'].total_tax += tax;
                    if (!groupedIncome['Pendapatan Lain-lain'].category_id && item.category_id) {
                        groupedIncome['Pendapatan Lain-lain'].category_id = item.category_id;
                    }
                }
            }
        });

        const incomeBreakdown = Object.entries(groupedIncome).map(([name, data]) => ({
            category_id: data.category_id,
            category_name: name,
            total_net: data.total_net,
            total_tax: data.total_tax,
            total: data.total_net + data.total_tax // Gross for backward compatibility in some views if needed
        }));

        // Total Income = Folders (NET) + Previous Month Repayments
        const finalOmzetTotal = incomeBreakdown.reduce((sum, item) => sum + item.total_net, 0) + pelunasanPiutangBulanLalu;

        const existingInDb = await BranchReport.findByBranchAndPeriod(branchId, month, year);
        if (existingInDb && !req._returnReportOnly) {
            try {
                const sysChanges = BranchReportLog.computeSystemSyncChanges(existingInDb, {
                    omzetTotal: finalOmzetTotal,
                    pengeluaranTotal: systemPengeluaran,
                });
                if (sysChanges.length > 0) {
                    await BranchReportLog.create({
                        branchId,
                        month,
                        year,
                        userId: req.userId || null,
                        userName: req.user?.name || req.user?.email || 'Sistem',
                        userRole: req.user?.role || 'system',
                        actionType: 'system_sync',
                        summary: 'Pembaruan otomatis angka kas dari transaksi periode ini',
                        changes: sysChanges,
                    });
                }
            } catch (logErr) {
                console.error('Error logging system sync changes:', logErr.message);
            }
        }

        const report = await BranchReport.upsert(branchId, month, year, {
            omzetTotal: finalOmzetTotal,
            pengeluaranTotal: systemPengeluaran,
        });

        // Apply default expense order template if report has no expense order yet
        if ((!report.expense_order || report.expense_order.length === 0)) {
            try {
                const defaultTemplates = await query(
                    `SELECT template_data FROM expense_order_templates WHERE branch_id = ? AND is_default = 1 LIMIT 1`,
                    [branchId]
                );
                if (defaultTemplates.length > 0) {
                    const parsedTpl = typeof defaultTemplates[0].template_data === 'string'
                        ? JSON.parse(defaultTemplates[0].template_data)
                        : defaultTemplates[0].template_data;

                    if (Array.isArray(parsedTpl)) {
                        report.expense_order = parsedTpl;
                    } else if (parsedTpl && typeof parsedTpl === 'object') {
                        if (Array.isArray(parsedTpl.order)) {
                            report.expense_order = parsedTpl.order;
                        }
                        if (parsedTpl.savingsAllocations && typeof parsedTpl.savingsAllocations === 'object') {
                            const existingAdjs = Array.isArray(report.expense_adjustments) ? report.expense_adjustments : [];
                            const hasExistingSavingsMeta = existingAdjs.some(a => a && (a.is_savings_meta || a.name === '__SAVINGS_META__'));
                            if (!hasExistingSavingsMeta) {
                                const tplSavingsMeta = Object.entries(parsedTpl.savingsAllocations).map(([catName, val]) => {
                                    const savingsNote = typeof val === 'string'
                                        ? val.trim()
                                        : (val && typeof val === 'object'
                                            ? (typeof val.note === 'string'
                                                ? val.note.trim()
                                                : (val.amount && val.days ? `${val.amount} @ ${val.days} Hari` : (val.amount || '')))
                                            : '');
                                    return {
                                        parent_category: catName,
                                        name: '__SAVINGS_META__',
                                        amount: 0,
                                        is_savings_meta: true,
                                        savings_note: savingsNote
                                    };
                                });
                                report.expense_adjustments = [...existingAdjs, ...tplSavingsMeta];
                            }
                        }
                    }
                }
            } catch (e) {
                console.error('Error applying default expense order template:', e);
            }
        }

        const finalProfit = finalOmzetTotal - systemPengeluaran;

        // 6. Aggregate Sales Channels from recorded transactions in this period (NET after PB1, per-transaction reconciled)
        const systemSalesChannels = await computeBranchSystemSalesChannels(branchId, startDate, endDate);

        // Fetch active master sales channels for dropdown/selection
        const masterSalesChannelsResult = await query(
            `SELECT id, name, is_active FROM sales_channels
             WHERE branch_id = ?
               AND status_deleted = 0
               AND is_active = 1
             ORDER BY name ASC`,
            [branchId]
        );

        // Calculate omzet transactions without recorded sales channel details (NET after PB1)
        const omzetWithoutChannelsResult = await query(
            `SELECT 
                SUM(
                    CASE 
                        WHEN (t.is_debt_payment = 1 OR t.is_debt_payment = true) THEN COALESCE(t.paid_amount, 0) 
                        ELSE t.amount 
                    END
                ) as gross_without_channel,
                SUM(
                    COALESCE((
                        SELECT SUM(tid.amount_app)
                        FROM transaction_income_details tid
                        JOIN payment_methods pm ON tid.payment_method_id = pm.id
                        WHERE tid.transaction_id = t.id AND pm.is_taxable = 1
                    ), 0)
                ) as taxable_without_channel
             FROM transactions t
             LEFT JOIN categories c ON t.category_id = c.id
             WHERE t.branch_id = ?
               AND t.type = 'income'
               AND t.transaction_date BETWEEN ? AND ?
               AND t.status_deleted = false AND (t.is_draft = false OR t.is_draft IS NULL)
               AND t.is_umum = true
               AND (c.name LIKE '%OMZET%' OR c.name LIKE '%OMSET%')
               AND t.id NOT IN (
                   SELECT DISTINCT transaction_id FROM transaction_sales_channels
               )`,
            [branchId, startDate, endDate]
        );
        const grossWithoutChannels = parseFloat(omzetWithoutChannelsResult[0]?.gross_without_channel) || 0;
        const taxableWithoutChannels = parseFloat(omzetWithoutChannelsResult[0]?.taxable_without_channel) || 0;
        const taxWithoutChannels = Math.round((taxableWithoutChannels * 10) / 110);
        const omzetWithoutChannels = Math.max(0, grossWithoutChannels - taxWithoutChannels);

        if (Array.isArray(report.sales_channels) && report.sales_channels.length > 0) {
            report.sales_channels = [...report.sales_channels].sort((a, b) => {
                const diff = (Number(b.amount) || 0) - (Number(a.amount) || 0);
                if (diff !== 0) return diff;
                return String(a.name || a.channel_name || '').localeCompare(String(b.name || b.channel_name || ''));
            });
        }

        const { bagiHasilApprovers, pendingRequest } = await fetchBagiHasilApprovalContext(
            parseInt(branchId),
            month,
            year,
            req.userId
        );

        const fullReport = {
            ...report,
            omzet_total: finalOmzetTotal,
            pengeluaran_total: systemPengeluaran,
            profit: finalProfit,
            pelunasan_piutang_bulan_lalu: pelunasanPiutangBulanLalu,
            prev_month_label: prevMonthName,
            income_breakdown: incomeBreakdown,
            expense_breakdown: expenseBreakdown,
            system_sales_channels: systemSalesChannels,
            master_sales_channels: masterSalesChannelsResult,
            unallocated_omzet: omzetWithoutChannels,
            bagi_hasil_approvers: bagiHasilApprovers,
            pending_bagi_hasil_request: pendingRequest
        };

        if (req._returnReportOnly) {
            return fullReport;
        }

        return res.json({
            success: true,
            data: {
                report: fullReport,
            },
        });
    } catch (error) {
        if (req._returnReportOnly) throw error;
        next(error);
    }
};

/**
 * PUT /api/branch-reports/:branchId?month=2&year=2026
 *
 * Simpan input manual: sales_channels, bagi_hasil, stok_awal, stok_akhir
 */
const updateReport = async (req, res, next) => {
    try {
        if (req.user && req.user.role !== 'owner' && req.user.role !== 'master' && req.user.can_edit === false) {
            return res.status(403).json({
                success: false,
                message: 'Akses Ditolak: Akun Anda tidak memiliki izin untuk mengedit laporan keuangan (Edit).'
            });
        }

        const { branchId } = req.params;
        const month = parseInt(req.query.month) || new Date().getMonth() + 1;
        const year = parseInt(req.query.year) || new Date().getFullYear();

        // Validasi akses
        const hasAccess = await Branch.userHasAccess(req.userId, parseInt(branchId), req.user.role);
        if (!hasAccess) {
            return res.status(403).json({ success: false, message: 'Akses ditolak' });
        }

        const { sales_channels, bagi_hasil, expense_adjustments, expense_order, stok_awal, stok_akhir, working_days } = req.body;

        // Validasi format
        if (sales_channels !== undefined && !Array.isArray(sales_channels)) {
            return res.status(400).json({ success: false, message: 'sales_channels harus berupa array' });
        }
        if (bagi_hasil !== undefined && !Array.isArray(bagi_hasil)) {
            return res.status(400).json({ success: false, message: 'bagi_hasil harus berupa array' });
        }

        const oldReport = await BranchReport.findByBranchAndPeriod(branchId, month, year);
        const isBagiHasilChanged =
            bagi_hasil !== undefined &&
            normalizeBagiHasilArray(bagi_hasil) !== normalizeBagiHasilArray(oldReport?.bagi_hasil || []);

        const { bagiHasilApprovers } = await fetchBagiHasilApprovalContext(
            parseInt(branchId),
            month,
            year,
            req.userId
        );
        const isApprovalEnabled = bagiHasilApprovers.require_approval !== false;

        let isExactExistingTemplate = false;
        if (isBagiHasilChanged && Array.isArray(bagi_hasil) && bagi_hasil.length > 0) {
            try {
                const branchTemplates = await BagiHasilTemplate.findByBranchId(parseInt(branchId));
                const incomingSignature = normalizeBagiHasilTemplateSignature(bagi_hasil);
                isExactExistingTemplate = branchTemplates.some(
                    tpl => normalizeBagiHasilTemplateSignature(tpl.template_data) === incomingSignature
                );
            } catch (tplErr) {
                console.warn('Error checking bagi_hasil template match:', tplErr.message);
            }
        }

        const requiresTwoTierBagiHasilApproval =
            isApprovalEnabled &&
            req.user?.role === 'co-owner' &&
            isBagiHasilChanged &&
            !isExactExistingTemplate;

        const bodyForLog = requiresTwoTierBagiHasilApproval
            ? { ...req.body, bagi_hasil: oldReport?.bagi_hasil || [] }
            : req.body;
        const manualChanges = BranchReportLog.computeManualChanges(oldReport, bodyForLog);

        const updated = await BranchReport.updateManual(branchId, month, year, {
            salesChannels: sales_channels,
            bagiHasil: requiresTwoTierBagiHasilApproval ? undefined : bagi_hasil,
            expenseAdjustments: expense_adjustments,
            expenseOrder: expense_order,
            stokAwal: stok_awal !== undefined ? parseFloat(stok_awal) : undefined,
            stokAkhir: stok_akhir !== undefined ? parseFloat(stok_akhir) : undefined,
            workingDays: working_days !== undefined ? parseInt(working_days) : undefined,
        });

        if (!updated) {
            return res.status(404).json({ success: false, message: 'Laporan tidak ditemukan, fetch dulu' });
        }

        if (isBagiHasilChanged && !requiresTwoTierBagiHasilApproval) {
            // If Bagi Hasil was updated directly (owner, approval disabled, or exact template applied),
            // supersede any stale pending approval requests for this period.
            try {
                await query(
                    `UPDATE bagi_hasil_requests
                     SET status = 'superseded'
                     WHERE branch_id = ? AND month = ? AND year = ?
                       AND status IN ('pending_level_1', 'pending_level_2')`,
                    [branchId, month, year]
                );
            } catch (supErr) {
                console.warn('Error superseding stale bagi_hasil_requests:', supErr.message);
            }
        }

        if (requiresTwoTierBagiHasilApproval) {
            // Supersede any existing pending request for this branch/period
            await query(
                `UPDATE bagi_hasil_requests
                 SET status = 'superseded'
                 WHERE branch_id = ? AND month = ? AND year = ?
                   AND status IN ('pending_level_1', 'pending_level_2')`,
                [branchId, month, year]
            );

            await query(
                `INSERT INTO bagi_hasil_requests
                 (branch_id, month, year, requested_by, old_bagi_hasil, new_bagi_hasil, status, approver_1_id, approver_2_id)
                 VALUES (?, ?, ?, ?, ?, ?, 'pending_level_1', ?, ?)`,
                [
                    branchId,
                    month,
                    year,
                    req.userId,
                    JSON.stringify(oldReport?.bagi_hasil || []),
                    JSON.stringify(bagi_hasil),
                    bagiHasilApprovers.approver_1_user_id || null,
                    bagiHasilApprovers.approver_2_user_id || null,
                ]
            );

            try {
                await BranchReportLog.create({
                    branchId,
                    month,
                    year,
                    userId: req.userId,
                    userName: req.user?.name || req.user?.email || 'Co-Owner',
                    userRole: req.user?.role || 'co-owner',
                    actionType: 'request_bagi_hasil',
                    summary: 'Mengajukan perubahan Bagi Hasil (Menunggu Approval 2 Tingkat)',
                    changes: [{
                        section: 'bagi_hasil',
                        description: 'Pengajuan perubahan Bagi Hasil (Menunggu Approval Tingkat 1 & 2)',
                        old: oldReport?.bagi_hasil || [],
                        new: bagi_hasil,
                    }],
                });
            } catch (logErr) {
                console.error('Error logging bagi_hasil request:', logErr.message);
            }
        }

        if (manualChanges.length > 0) {
            try {
                const summary =
                    manualChanges.length === 1
                        ? manualChanges[0].description
                        : `Memperbarui ${manualChanges.length} bagian pada laporan keuangan`;
                await BranchReportLog.create({
                    branchId,
                    month,
                    year,
                    userId: req.userId,
                    userName: req.user?.name || req.user?.email || 'User',
                    userRole: req.user?.role || '',
                    actionType: 'update_report',
                    summary,
                    changes: manualChanges,
                });
            } catch (logErr) {
                console.error('Error logging branch report changes:', logErr.message);
            }
        }

        // Recalculate and return full report consistently with getReport
        const fakeReq = {
            ...req,
            params: { branchId },
            query: { ...req.query, month, year },
            _returnReportOnly: true
        };
        const fullUpdatedReport = await getReport(fakeReq, res, next);

        return res.json({
            success: true,
            message: requiresTwoTierBagiHasilApproval
                ? 'Perubahan Bagi Hasil berhasil diajukan dan menunggu Approval 2 Tingkat.'
                : 'Laporan berhasil disimpan',
            data: {
                report: fullUpdatedReport,
                bagi_hasil_pending_approval: requiresTwoTierBagiHasilApproval,
            },
        });
    } catch (error) {
        next(error);
    }
};

const getSingleBranchReportExportData = async (branchId, month, year, workingDays, req) => {
    // Reuse getReport logic but return file
    const branch = await Branch.findById(branchId);
    if (!branch) {
        const err = new Error('Branch not found');
        err.statusCode = 404;
        throw err;
    }

    // Validasi akses
    const hasAccess = await Branch.userHasAccess(req.userId, parseInt(branchId), req.user.role);
    if (!hasAccess) {
        const err = new Error('Akses ditolak');
        err.statusCode = 403;
        throw err;
    }

        // Logic replicate from getReport
        const startDate = `${year}-${String(month).padStart(2, '0')}-01`;
        const daysInMonth = new Date(year, month, 0).getDate();
        const endDate = `${year}-${String(month).padStart(2, '0')}-${String(daysInMonth).padStart(2, '0')}`;
        const prevMonthDate = new Date(year, month - 2, 1);
        const prevMonthName = prevMonthDate.toLocaleDateString('id-ID', { month: 'long', year: 'numeric' });
        const currentMonthDate = new Date(year, month - 1, 1);
        const currentMonthName = currentMonthDate.toLocaleDateString('id-ID', { month: 'long', year: 'numeric' });

        const incomeResult = await query(
            `SELECT 
                SUM(
                    CASE 
                        WHEN (t.is_debt_payment = 1 OR t.is_debt_payment = true) THEN COALESCE(t.paid_amount, 0) 
                        ELSE (t.amount + COALESCE(future_ref.amount, 0)) 
                    END
                ) as total_gross,
                SUM(
                    COALESCE(${getTransactionTaxableAmountSubquerySql('t')}, 0)
                ) as taxable_amount,
                SUM(
                    ${getTransactionPb1SubquerySql('t', 'tsc_agg')}
                ) as total_pb1
             FROM transactions t
             LEFT JOIN categories c ON t.category_id = c.id
             LEFT JOIN (
                 SELECT transaction_id, SUM(amount) as amount 
                 FROM transaction_refunds 
                 WHERE refund_date > ? 
                 GROUP BY transaction_id
             ) future_ref ON t.id = future_ref.transaction_id
             ${getTscAggJoinSql('tsc_agg', INCOME_TSC_SCOPE_WHERE, 't')}
             WHERE t.branch_id = ? 
               AND t.type = 'income' 
               AND t.transaction_date BETWEEN ? AND ? 
               AND t.status_deleted = false AND (t.is_draft = false OR t.is_draft IS NULL)
               AND t.is_umum = true
               AND (c.name NOT LIKE '%Kas Simpanan%' OR c.name IS NULL)`,
            [endDate, ...getTscAggParams([branchId, startDate, endDate]), branchId, startDate, endDate]
        );

        const pastIncomeRefundsResult = await query(
            `SELECT COALESCE(SUM(tr.amount), 0) as total_past_refunds
             FROM transaction_refunds tr
             JOIN transactions t ON tr.transaction_id = t.id
             WHERE t.branch_id = ?
               AND t.type = 'income'
               AND tr.refund_date BETWEEN ? AND ?
               AND t.transaction_date < ?
               AND t.status_deleted = false AND (t.is_draft = false OR t.is_draft IS NULL)
               AND t.is_umum = true`,
            [branchId, startDate, endDate, startDate]
        );
        const pastIncomeRefunds = parseFloat(pastIncomeRefundsResult[0]?.total_past_refunds || 0);

        const systemOmzetGross = (parseFloat(incomeResult[0].total_gross) || 0) - pastIncomeRefunds;
        const systemTaxable = parseFloat(incomeResult[0].taxable_amount) || 0;
        const systemPb1 = incomeResult[0]?.total_pb1 !== undefined && incomeResult[0]?.total_pb1 !== null
            ? parseFloat(incomeResult[0].total_pb1) || 0
            : Math.round((systemTaxable * 10) / 110);
        const systemOmzet = systemOmzetGross - systemPb1;

        let expenseBreakdown = await query(
            `SELECT category_name, SUM(total) as total
             FROM (
                /* 1. Pengeluaran Reguler & Retur dalam periode */
                SELECT COALESCE(c.name, 'Lain-lain') as category_name, 
                       (CASE 
                            WHEN t.type = 'expense' THEN 
                                (CASE WHEN (t.is_debt_payment = 1 OR t.is_debt_payment = true) THEN COALESCE(t.paid_amount, 0) ELSE (t.amount + COALESCE(future_ref.amount, 0)) END) + COALESCE(t.pb1, 0)
                            ELSE 
                                -(t.amount + COALESCE(future_ref.amount, 0) + COALESCE(t.pb1, 0))
                        END) as total 
                FROM transactions t 
                LEFT JOIN categories c ON t.category_id = c.id 
                LEFT JOIN (
                    SELECT transaction_id, SUM(amount) as amount 
                    FROM transaction_refunds 
                    WHERE refund_date > ? 
                    GROUP BY transaction_id
                ) future_ref ON t.id = future_ref.transaction_id
                WHERE t.branch_id = ? 
                  AND t.transaction_date BETWEEN ? AND ? 
                  AND t.status_deleted = false AND (t.is_draft = false OR t.is_draft IS NULL)
                  AND t.is_umum = true
                  AND (t.is_savings = 0 OR t.is_savings IS NULL)
                  AND (
                    t.type = 'expense' 
                    OR (t.type = 'income' AND c.name IS NOT NULL AND UPPER(c.name) NOT LIKE '%OMZET%' AND UPPER(c.name) NOT LIKE '%OMSET%' AND t.category_id IN (
                       SELECT DISTINCT category_id FROM transactions WHERE branch_id = ? AND type = 'expense' AND status_deleted = false AND (is_draft = false OR is_draft IS NULL) AND category_id IS NOT NULL
                    ))
                  )

                UNION ALL

                /* 2. Rincian Simpanan (Diambil dari tabel detail simpanan) */
                SELECT c.name as category_name,
                       tsd.amount as total
                FROM transaction_savings_details tsd
                JOIN transactions t ON tsd.transaction_id = t.id
                JOIN categories c ON tsd.category_id = c.id
                WHERE t.branch_id = ? 
                  AND t.transaction_date BETWEEN ? AND ? 
                  AND t.status_deleted = false AND (t.is_draft = false OR t.is_draft IS NULL)
                  AND t.is_umum = true
                  AND t.type = 'expense'
                  AND t.is_savings = 1

                UNION ALL

                /* 3. Refund yang terjadi di periode ini untuk transaksi pengeluaran sebelum startDate */
                SELECT COALESCE(c.name, 'Lain-lain') as category_name,
                       -tr.amount as total
                FROM transaction_refunds tr
                JOIN transactions t ON tr.transaction_id = t.id
                LEFT JOIN categories c ON t.category_id = c.id
                WHERE t.branch_id = ?
                  AND t.type = 'expense'
                  AND tr.refund_date BETWEEN ? AND ?
                  AND t.transaction_date < ?
                  AND t.status_deleted = false AND (t.is_draft = false OR t.is_draft IS NULL)
                  AND t.is_umum = true
                  AND (t.is_savings = 0 OR t.is_savings IS NULL)
             ) as consolidated
             GROUP BY category_name
             HAVING SUM(total) != 0`,
            [endDate, branchId, startDate, endDate, branchId, branchId, startDate, endDate, branchId, startDate, endDate, startDate]
        );

        // Fetch product items (Rincian Sub-Kategori) with amount > 0 for export
        try {
            const recordedProductItems = await query(
                `SELECT 
                    COALESCE(c.name, pc.name, 'Lain-lain') as category_name,
                    p.id as product_id,
                    p.name as product_name,
                    SUM(tpi.amount) as total_amount
                 FROM transaction_product_items tpi
                 JOIN products p ON tpi.product_id = p.id
                 JOIN transactions t ON tpi.transaction_id = t.id
                 LEFT JOIN categories c ON t.category_id = c.id
                 LEFT JOIN categories pc ON p.category_id = pc.id
                 WHERE t.branch_id = ?
                   AND t.transaction_date BETWEEN ? AND ?
                   AND t.status_deleted = false AND (t.is_draft = false OR t.is_draft IS NULL)
                   AND t.is_umum = true
                   AND t.type = 'expense'
                 GROUP BY category_name, p.id, p.name
                 HAVING total_amount > 0
                 ORDER BY total_amount DESC`,
                [branchId, startDate, endDate]
            );

            const categoryItemsMap = {};
            for (const item of recordedProductItems) {
                const catName = item.category_name;
                if (!categoryItemsMap[catName]) categoryItemsMap[catName] = {};
                const pName = item.product_name.trim();
                categoryItemsMap[catName][pName] = (categoryItemsMap[catName][pName] || 0) + (parseFloat(item.total_amount) || 0);
            }

            expenseBreakdown = expenseBreakdown.map(item => {
                const itemsObj = categoryItemsMap[item.category_name] || {};
                const items = Object.entries(itemsObj)
                    .map(([pName, amt]) => ({
                        product_name: pName,
                        amount: amt
                    }))
                    .filter(it => it.amount > 0)
                    .sort((a, b) => {
                        if (b.amount !== a.amount) return b.amount - a.amount;
                        return a.product_name.localeCompare(b.product_name);
                    });

                return {
                    ...item,
                    total: parseFloat(item.total) || 0,
                    items
                };
            });
        } catch (err) {
            console.error('Error attaching category rincian items for export:', err);
        }

        const folderPengeluaran = expenseBreakdown.reduce((sum, item) => sum + (parseFloat(item.total) || 0), 0);

        const mitraPiutangResult = await query(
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
              ) as total_piutang`,
            [
              endDate + ' 23:59:59',
              branchId,
              startDate + ' 00:00:00',
              endDate + ' 23:59:59',
              endDate + ' 23:59:59',
              branchId,
              startDate + ' 00:00:00',
              endDate + ' 23:59:59'
            ]
        );
        const totalPiutangMitra = parseFloat(mitraPiutangResult[0].total_piutang) || 0;
        const systemPengeluaran = folderPengeluaran + totalPiutangMitra;

        const debtRepaymentResult = await query(
            `SELECT SUM(tr.amount) as total FROM transaction_repayments tr JOIN transactions t ON tr.transaction_id = t.id WHERE tr.payment_date BETWEEN ? AND ? AND tr.deleted_at IS NULL AND t.transaction_date < ? AND t.branch_id = ? AND t.status_deleted = false AND (t.is_draft = false OR t.is_draft IS NULL)`,
            [startDate, endDate, startDate, branchId]
        );
        const pelunasanPiutangBulanLalu = parseFloat(debtRepaymentResult[0].total) || 0;

        const incomeBreakdownRaw = await query(
            `SELECT 
                COALESCE(c.name, 'Lain-lain') as category_name, 
                SUM(t.amount + COALESCE(future_ref.amount, 0)) as total_gross,
                SUM(
                    COALESCE(${getTransactionTaxableAmountSubquerySql('t')}, 0)
                ) as taxable_amount,
                SUM(
                    ${getTransactionPb1SubquerySql('t', 'tsc_agg')}
                ) as total_pb1,
                t.is_debt_payment,
                (SELECT COUNT(*) FROM transactions WHERE category_id = t.category_id AND type = 'expense' AND status_deleted = false) as has_expense
             FROM transactions t 
             LEFT JOIN categories c ON t.category_id = c.id 
             LEFT JOIN (
                 SELECT transaction_id, SUM(amount) as amount 
                 FROM transaction_refunds 
                 WHERE refund_date > ? 
                 GROUP BY transaction_id
             ) future_ref ON t.id = future_ref.transaction_id
             ${getTscAggJoinSql('tsc_agg', INCOME_TSC_SCOPE_WHERE, 't')}
             WHERE t.branch_id = ? 
               AND t.type = 'income' 
               AND t.transaction_date BETWEEN ? AND ? 
               AND t.status_deleted = false AND (t.is_draft = false OR t.is_draft IS NULL) 
               AND t.is_umum = true
               AND (c.name NOT LIKE '%Kas Simpanan%' OR c.name IS NULL)
             GROUP BY category_name, t.is_debt_payment, t.category_id`,
            [endDate, ...getTscAggParams([branchId, startDate, endDate]), branchId, startDate, endDate]
        );

        const groupedIncome = {
            'OMZET PENJUALAN': 0,
            'Pendapatan Lain-lain': 0
        };

        incomeBreakdownRaw.forEach(item => {
            const gross = parseFloat(item.total_gross) || 0;
            const taxable = parseFloat(item.taxable_amount) || 0;
            const tax = item.total_pb1 !== undefined && item.total_pb1 !== null
                ? parseFloat(item.total_pb1) || 0
                : Math.round((taxable * 10) / 110);
            const net = gross - tax;

            const nameUpper = item.category_name.toUpperCase();
            const hasExpense = parseInt(item.has_expense) > 0;

            // Check if it's an Omzet variation
            const isOmzet = nameUpper.includes('OMZET') || nameUpper.includes('OMSET');

            if (isOmzet) {
                groupedIncome['OMZET PENJUALAN'] += net;
            } else {
                // Original strict logic for Other items:
                if ((!item.is_debt_payment || item.is_debt_payment == 0) && !hasExpense) {
                    groupedIncome['Pendapatan Lain-lain'] += net;
                }
            }
        });

        const incomeBreakdown = Object.entries(groupedIncome).map(([name, total]) => ({
            category_name: name,
            total: total
        }));

        // Fetch existing manual report data
        const reportInDb = await BranchReport.findByBranchAndPeriod(branchId, month, year);
        const manualSalesTotal = (reportInDb?.sales_channels || []).reduce((sum, sc) => sum + (Number(sc.amount) || 0), 0);

        const finalOmzetTotal = incomeBreakdown.reduce((sum, item) => sum + item.total, 0) + pelunasanPiutangBulanLalu;
        const finalProfit = finalOmzetTotal - systemPengeluaran;

        const report = await BranchReport.upsert(branchId, month, year, {
            omzetTotal: finalOmzetTotal,
            pengeluaranTotal: systemPengeluaran
        });

        // APPLY EXPENSE ADJUSTMENTS AND SORTING FOR PDF
        const adjustmentsByParent = {};
        const savingsMetaByParent = {};
        const subItemsMetaByParent = {};
        if (report.expense_adjustments && report.expense_adjustments.length > 0) {
            report.expense_adjustments.forEach(adj => {
                if (adj.is_savings_meta || adj.name === '__SAVINGS_META__') {
                    let savingsNote = '';
                    if (typeof adj.savings_note === 'string') {
                        savingsNote = adj.savings_note.trim();
                    } else if (Number(adj.allocation_amount) > 0 && Number(adj.allocation_days) > 0) {
                        const formattedAmt = new Intl.NumberFormat('id-ID', { minimumFractionDigits: 0 }).format(Number(adj.allocation_amount));
                        savingsNote = `${formattedAmt} @ ${Number(adj.allocation_days)} Hari`;
                    }
                    savingsMetaByParent[adj.parent_category] = {
                        savings_note: savingsNote,
                        allocation_amount: Number(adj.allocation_amount) || 0,
                        allocation_days: Number(adj.allocation_days) || 0,
                        has_savings_meta: true
                    };
                    return;
                }
                if (adj.is_sub_items_meta || adj.name === '__SUB_ITEMS_META__') {
                    subItemsMetaByParent[adj.parent_category] = {
                        show_sub_items: adj.show_sub_items !== false,
                        disabled_items: Array.isArray(adj.disabled_items) ? adj.disabled_items : []
                    };
                    return;
                }
                if (!adjustmentsByParent[adj.parent_category]) {
                    adjustmentsByParent[adj.parent_category] = [];
                }
                adjustmentsByParent[adj.parent_category].push(adj);
            });
        }

        // Initialize processed layout
        let processedExpenseBreakdown = [];

        // 1. Sort the raw categories based on custom order if exists
        let sortedCategories = [...expenseBreakdown];

        // Piutang label (displayed in RINGKASAN section between Pengeluaran and Profit)
        const piutangLabel = `PIUTANG ${currentMonthName.toUpperCase()}`;

        if (report.expense_order && Array.isArray(report.expense_order)) {
            const normBase = (str) => String(str || '').toLowerCase().replace(/\([^)]*\)/g, ' ').replace(/[^a-z0-9\s]/g, ' ').replace(/\s+/g, ' ').trim();
            const actualCategoryNames = sortedCategories.map(c => c.category_name);
            const normalizedOrder = [...report.expense_order];

            actualCategoryNames.forEach(actualName => {
                if (!normalizedOrder.includes(actualName)) {
                    const actualBase = normBase(actualName);
                    const orphanIdx = normalizedOrder.findIndex(savedName => {
                        if (actualCategoryNames.includes(savedName)) return false;
                        const savedBase = normBase(savedName);
                        if (actualBase && savedBase && actualBase.length >= 4 && savedBase.length >= 4) {
                            return actualBase === savedBase || actualBase.startsWith(savedBase) || savedBase.startsWith(actualBase);
                        }
                        return false;
                    });
                    if (orphanIdx !== -1) {
                        normalizedOrder[orphanIdx] = actualName;
                    }
                }
            });

            const orderMap = {};
            normalizedOrder.forEach((name, idx) => { orderMap[name] = idx; });

            sortedCategories.sort((a, b) => {
                const orderA = orderMap[a.category_name] !== undefined ? orderMap[a.category_name] : 1000;
                const orderB = orderMap[b.category_name] !== undefined ? orderMap[b.category_name] : 1000;
                return orderA - orderB;
            });
        }

        // 2. Build the final flat list with sub-items and adjustments right after their parents
        sortedCategories.forEach(item => {
            const adjs = adjustmentsByParent[item.category_name] || [];
            const adjTotal = adjs.reduce((sum, a) => sum + (parseFloat(a.amount) || 0), 0);
            const parentTotal = (parseFloat(item.total) || 0) - adjTotal;
            const sMeta = savingsMetaByParent[item.category_name];
            const subMeta = subItemsMetaByParent[item.category_name];
            const showSubItems = subMeta ? subMeta.show_sub_items !== false : true;
            const disabledSubList = subMeta && Array.isArray(subMeta.disabled_items) ? subMeta.disabled_items : [];

            // Only add parent if it has value
            if (Math.abs(parentTotal) > 0.01) {
                processedExpenseBreakdown.push({
                    category_name: item.category_name,
                    total: parentTotal,
                    ...(sMeta ? {
                        savings_note: sMeta.savings_note,
                        allocation_amount: sMeta.allocation_amount,
                        allocation_days: sMeta.allocation_days,
                        has_savings_meta: true
                    } : {})
                });
            }

            // Add product sub-items (amount > 0 and ON) directly under the parent
            if (showSubItems && Array.isArray(item.items) && item.items.length > 0) {
                item.items.forEach(sub => {
                    const subAmt = parseFloat(sub.amount) || 0;
                    const isSubOff = disabledSubList.includes(sub.product_name);
                    if (!isSubOff && Math.abs(subAmt) > 0.01) {
                        processedExpenseBreakdown.push({
                            category_name: sub.product_name,
                            total: subAmt,
                            is_sub_item: true,
                            parent_category: item.category_name
                        });
                    }
                });
            }

            // Add adjustments directly under the parent
            adjs.forEach(adj => {
                if (Math.abs(parseFloat(adj.amount) || 0) > 0.01) {
                    processedExpenseBreakdown.push({
                        category_name: adj.name,
                        total: parseFloat(adj.amount) || 0,
                        is_adjustment: true
                    });
                }
            });
        });

        // Calculate attachment stats for PDF
        const txsForStats = await query(
            `SELECT t.id, t.lampiran, c.min_attachment as category_min_attachment
             FROM transactions t
             LEFT JOIN categories c ON t.category_id = c.id
             WHERE t.branch_id = ?
               AND t.transaction_date BETWEEN ? AND ?
               AND t.status_deleted = false AND (t.is_draft = false OR t.is_draft IS NULL)
               AND t.is_umum = true
               AND NOT EXISTS (SELECT 1 FROM transaction_repayments tr WHERE tr.income_transaction_id = t.id)`,
            [branchId, startDate, endDate]
        );

        let statTotal = 0;
        let statMerah = 0;
        let statKuning = 0;
        let statHijau = 0;
        let statAbu = 0;
        let statNormal = 0;

        const parseLampiranArray = (lampiranVal) => {
            if (!lampiranVal) return [];
            try {
                const parsed = JSON.parse(lampiranVal);
                if (Array.isArray(parsed)) return parsed;
                return [parsed];
            } catch (e) {
                return [lampiranVal];
            }
        };

        txsForStats.forEach(it => {
            statTotal++;
            const reqCount = it.category_min_attachment || 0;
            const parsedFiles = parseLampiranArray(it.lampiran);
            const filesCount = parsedFiles ? parsedFiles.length : 0;

            if (reqCount > 0) {
                if (filesCount === 0) {
                    statMerah++;
                } else if (filesCount < reqCount) {
                    statKuning++;
                } else {
                    statHijau++;
                }
            } else {
                if (filesCount > 0) {
                    statAbu++;
                } else {
                    statNormal++;
                }
            }
        });

        const systemSalesChannelsResult = await computeBranchSystemSalesChannels(branchId, startDate, endDate);

        const sysNetMap = new Map(systemSalesChannelsResult.map(s => [s.name.toLowerCase().trim(), parseFloat(s.amount) || 0]));

        let exportSalesChannels = report.sales_channels;
        if (!exportSalesChannels || exportSalesChannels.length === 0) {
            if (systemSalesChannelsResult.length > 0) {
                exportSalesChannels = systemSalesChannelsResult.map(s => ({ name: s.name, amount: parseFloat(s.amount) || 0 }));
            }
        } else {
            exportSalesChannels = exportSalesChannels.map(sc => {
                const key = (sc.name || sc.channel_name || '').toLowerCase().trim();
                const sysNet = sysNetMap.get(key);
                if (sysNet !== undefined && sysNet > 0) {
                    return { ...sc, amount: sysNet };
                }
                return sc;
            });
            systemSalesChannelsResult.forEach(s => {
                const key = s.name.toLowerCase().trim();
                if (!exportSalesChannels.some(ec => (ec.name || ec.channel_name || '').toLowerCase().trim() === key)) {
                    exportSalesChannels.push({ name: s.name, amount: parseFloat(s.amount) || 0 });
                }
            });
        }

        if (Array.isArray(exportSalesChannels)) {
            exportSalesChannels = [...exportSalesChannels].sort((a, b) => {
                const diff = (Number(b.amount) || 0) - (Number(a.amount) || 0);
                if (diff !== 0) return diff;
                return String(a.name || a.channel_name || '').localeCompare(String(b.name || b.channel_name || ''));
            });
        }

        const dataForPdf = {
            ...report,
            sales_channels: exportSalesChannels,
            omzet_total: finalOmzetTotal,
            pengeluaran_total: folderPengeluaran,
            pure_pengeluaran: folderPengeluaran,
            piutang_mitra: totalPiutangMitra,
            total_piutang_mitra: totalPiutangMitra,
            piutang_label: piutangLabel,
            profit: finalProfit,
            pelunasan_piutang_bulan_lalu: pelunasanPiutangBulanLalu,
            prev_month_label: prevMonthName,
            income_breakdown: incomeBreakdown,
            expense_breakdown: processedExpenseBreakdown,
            attachment_stats: {
                total: statTotal,
                merah: statMerah,
                kuning: statKuning,
                hijau: statHijau,
                abu: statAbu,
                normal: statNormal
            }
        };

        return {
            branch,
            report,
            workingDays: workingDays || report.working_days || 25,
            dataForPdf,
            branchCodeOrName: (branch.code && branch.code.trim()) ? branch.code.trim() : branch.name,
            selectedMonthDate: new Date(year, month - 1, 1)
        };
};

const getReportLogs = async (req, res, next) => {
    try {
        const { branchId } = req.params;
        const month = parseInt(req.query.month) || new Date().getMonth() + 1;
        const year = parseInt(req.query.year) || new Date().getFullYear();

        const hasAccess = await Branch.userHasAccess(req.userId, parseInt(branchId), req.user.role);
        if (!hasAccess) {
            return res.status(403).json({ success: false, message: 'Akses ditolak' });
        }

        const logs = await BranchReportLog.findByBranchPeriod(branchId, month, year, 100);
        return res.json({
            success: true,
            data: { logs },
        });
    } catch (error) {
        next(error);
    }
};

/**
 * POST /api/branch-reports/:branchId/bagi-hasil-requests/:requestId/approve
 */
const approveBagiHasilRequest = async (req, res, next) => {
    try {
        const { branchId, requestId } = req.params;
        const hasAccess = await Branch.userHasAccess(req.userId, parseInt(branchId), req.user.role);
        if (!hasAccess) {
            return res.status(403).json({ success: false, message: 'Akses ditolak' });
        }

        await User.ensurePermissionColumns();
        const rows = await query(
            'SELECT * FROM bagi_hasil_requests WHERE id = ? AND branch_id = ?',
            [requestId, branchId]
        );
        if (rows.length === 0) {
            return res.status(404).json({ success: false, message: 'Pengajuan perubahan Bagi Hasil tidak ditemukan' });
        }

        const reqData = rows[0];
        const { bagiHasilApprovers } = await fetchBagiHasilApprovalContext(
            parseInt(branchId),
            reqData.month,
            reqData.year,
            req.userId
        );

        const approver1Id = bagiHasilApprovers.approver_1_user_id || reqData.approver_1_id;
        const approver2Id = bagiHasilApprovers.approver_2_user_id || reqData.approver_2_id;
        const isPrimaryOwner = req.user.role === 'owner';

        const now = new Date().toISOString().slice(0, 19).replace('T', ' ');

        if (reqData.status === 'pending_level_1') {
            const canApproveLevel1 =
                isPrimaryOwner ||
                (approver1Id && req.userId === parseInt(approver1Id)) ||
                (!approver1Id && req.user.role === 'co-owner' && req.userId !== reqData.requested_by);

            if (!canApproveLevel1) {
                return res.status(403).json({
                    success: false,
                    message: 'Hanya Approver Tingkat 1 yang ditunjuk atau Owner utama yang dapat menyetujui tahap ini.'
                });
            }

            await query(
                `UPDATE bagi_hasil_requests
                 SET status = 'pending_level_2', approved_1_by = ?, approved_1_at = ?
                 WHERE id = ?`,
                [req.userId, now, reqData.id]
            );

            try {
                await BranchReportLog.create({
                    branchId: reqData.branch_id,
                    month: reqData.month,
                    year: reqData.year,
                    userId: req.userId,
                    userName: req.user?.name || req.user?.email || 'Approver 1',
                    userRole: req.user?.role || '',
                    actionType: 'approve_bagi_hasil_1',
                    summary: 'Menyetujui perubahan Bagi Hasil (Tingkat 1)',
                    changes: [],
                });
            } catch (e) {}

            const fakeReq = {
                ...req,
                params: { branchId },
                query: { ...req.query, month: reqData.month, year: reqData.year },
                _returnReportOnly: true
            };
            const fullUpdatedReport = await getReport(fakeReq, res, next);

            return res.json({
                success: true,
                message: 'Approval Tingkat 1 berhasil disetujui. Menunggu Approval Tingkat 2.',
                data: { report: fullUpdatedReport }
            });
        } else if (reqData.status === 'pending_level_2') {
            const canApproveLevel2 =
                isPrimaryOwner ||
                (approver2Id && req.userId === parseInt(approver2Id));

            if (!canApproveLevel2) {
                return res.status(403).json({
                    success: false,
                    message: 'Hanya Approver Tingkat 2 yang ditunjuk atau Owner utama yang dapat menyetujui tahap akhir ini.'
                });
            }

            let newBagiHasil = [];
            try {
                newBagiHasil = JSON.parse(reqData.new_bagi_hasil || '[]');
            } catch {}

            let oldBagiHasil = [];
            try {
                oldBagiHasil = JSON.parse(reqData.old_bagi_hasil || '[]');
            } catch {}

            await BranchReport.updateManual(reqData.branch_id, reqData.month, reqData.year, {
                bagiHasil: newBagiHasil
            });

            await query(
                `UPDATE bagi_hasil_requests
                 SET status = 'approved', approved_2_by = ?, approved_2_at = ?
                 WHERE id = ?`,
                [req.userId, now, reqData.id]
            );

            try {
                await BranchReportLog.create({
                    branchId: reqData.branch_id,
                    month: reqData.month,
                    year: reqData.year,
                    userId: req.userId,
                    userName: req.user?.name || req.user?.email || 'Approver 2',
                    userRole: req.user?.role || '',
                    actionType: 'approve_bagi_hasil_2',
                    summary: 'Menyetujui perubahan Bagi Hasil (Tingkat 2 - Diterapkan)',
                    changes: [{
                        section: 'bagi_hasil',
                        description: 'Perubahan Bagi Hasil telah disetujui 2 Tingkat dan diterapkan',
                        old: oldBagiHasil,
                        new: newBagiHasil,
                    }],
                });
            } catch (e) {}

            const fakeReq = {
                ...req,
                params: { branchId },
                query: { ...req.query, month: reqData.month, year: reqData.year },
                _returnReportOnly: true
            };
            const fullUpdatedReport = await getReport(fakeReq, res, next);

            return res.json({
                success: true,
                message: 'Approval Tingkat 2 disetujui! Perubahan Bagi Hasil kini telah diterapkan.',
                data: { report: fullUpdatedReport }
            });
        } else {
            return res.status(400).json({
                success: false,
                message: `Pengajuan ini sudah berstatus "${reqData.status}".`
            });
        }
    } catch (error) {
        next(error);
    }
};

/**
 * POST /api/branch-reports/:branchId/bagi-hasil-requests/:requestId/reject
 */
const rejectBagiHasilRequest = async (req, res, next) => {
    try {
        const { branchId, requestId } = req.params;
        const { note } = req.body || {};

        const hasAccess = await Branch.userHasAccess(req.userId, parseInt(branchId), req.user.role);
        if (!hasAccess) {
            return res.status(403).json({ success: false, message: 'Akses ditolak' });
        }

        await User.ensurePermissionColumns();
        const rows = await query(
            'SELECT * FROM bagi_hasil_requests WHERE id = ? AND branch_id = ?',
            [requestId, branchId]
        );
        if (rows.length === 0) {
            return res.status(404).json({ success: false, message: 'Pengajuan perubahan Bagi Hasil tidak ditemukan' });
        }

        const reqData = rows[0];
        if (!['pending_level_1', 'pending_level_2'].includes(reqData.status)) {
            return res.status(400).json({
                success: false,
                message: `Pengajuan ini sudah berstatus "${reqData.status}".`
            });
        }

        const { bagiHasilApprovers } = await fetchBagiHasilApprovalContext(
            parseInt(branchId),
            reqData.month,
            reqData.year,
            req.userId
        );

        const approver1Id = bagiHasilApprovers.approver_1_user_id || reqData.approver_1_id;
        const approver2Id = bagiHasilApprovers.approver_2_user_id || reqData.approver_2_id;
        const isPrimaryOwner = req.user.role === 'owner';
        const isApprover =
            isPrimaryOwner ||
            (approver1Id && req.userId === parseInt(approver1Id)) ||
            (approver2Id && req.userId === parseInt(approver2Id)) ||
            req.userId === reqData.requested_by;

        if (!isApprover) {
            return res.status(403).json({
                success: false,
                message: 'Hanya Approver Tingkat 1/2, Owner, atau pengaju yang dapat menolak/membatalkan pengajuan ini.'
            });
        }

        const now = new Date().toISOString().slice(0, 19).replace('T', ' ');
        await query(
            `UPDATE bagi_hasil_requests
             SET status = 'rejected', rejected_by = ?, rejected_at = ?, rejection_note = ?
             WHERE id = ?`,
            [req.userId, now, note || null, reqData.id]
        );

        try {
            await BranchReportLog.create({
                branchId: reqData.branch_id,
                month: reqData.month,
                year: reqData.year,
                userId: req.userId,
                userName: req.user?.name || req.user?.email || 'User',
                userRole: req.user?.role || '',
                actionType: 'reject_bagi_hasil',
                summary: note ? `Menolak pengajuan Bagi Hasil: ${note}` : 'Menolak/membatalkan pengajuan perubahan Bagi Hasil',
                changes: [],
            });
        } catch (e) {}

        const fakeReq = {
            ...req,
            params: { branchId },
            query: { ...req.query, month: reqData.month, year: reqData.year },
            _returnReportOnly: true
        };
        const fullUpdatedReport = await getReport(fakeReq, res, next);

        return res.json({
            success: true,
            message: 'Pengajuan perubahan Bagi Hasil telah ditolak/dibatalkan.',
            data: { report: fullUpdatedReport }
        });
    } catch (error) {
        next(error);
    }
};

module.exports = {
    getReport,
    updateReport,
    getReportLogs,
    approveBagiHasilRequest,
    rejectBagiHasilRequest,
    getSingleBranchReportExportData
};
