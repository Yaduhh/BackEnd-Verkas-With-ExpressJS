const Transaction = require('../models/Transaction');
const Category = require('../models/Category');
const { query } = require('../config/database');
const {
  exportToExcel,
  exportToCSV,
  exportToPDF,
  exportBukuKasToPDF,
  generateFilename,
  getMimeType
} = require('../utils/exportHelper');
const fs = require('fs');

// Export report
const exportReport = async (req, res, next) => {
  try {
    // Support both GET (query params) and POST (body)
    const source = req.method === 'GET' ? req.query : req.body;

    const {
      title = 'Laporan Keuangan',
      from_date,
      to_date,
      category,
      format = 'XLS',
      include_deleted = false,
      group_name,
      branchIds,
      branch_ids
    } = source;

    const userId = req.userId;
    const Branch = require('../models/Branch');

    const rawBranchIds = branchIds ?? branch_ids;
    const isMultiBranchScope = Boolean(rawBranchIds || group_name);

    const queryParams = {
      startDate: from_date,
      endDate: to_date,
      includeDeleted: include_deleted === true || include_deleted === 'true'
    };

    let branchName = 'Branch';
    let targetBranchIds = [];
    let showBranchColumn = false;

    if (isMultiBranchScope) {
      const accessibleBranches = await Branch.findByUserAccess(userId, req.user.role);
      const accessibleIds = accessibleBranches.map(b => b.id);

      let targetBranches = [];
      if (rawBranchIds) {
        const ids = (typeof rawBranchIds === 'string' ? rawBranchIds.split(',') : Array.isArray(rawBranchIds) ? rawBranchIds : [rawBranchIds])
          .map(id => parseInt(typeof id === 'string' ? id.trim() : id, 10))
          .filter(id => !isNaN(id) && accessibleIds.includes(id));
        targetBranches = accessibleBranches.filter(b => ids.includes(b.id));
      } else if (group_name && group_name !== 'Semua' && group_name !== 'ALL') {
        targetBranches = accessibleBranches.filter(
          b => b.group_name && b.group_name.toLowerCase() === String(group_name).toLowerCase()
        );
      } else {
        targetBranches = accessibleBranches;
      }

      if (targetBranches.length === 0) {
        return res.status(403).json({
          success: false,
          message: 'No access to requested branches or group'
        });
      }

      targetBranchIds = targetBranches.map(b => b.id);
      queryParams.branchIds = targetBranchIds;
      showBranchColumn = targetBranches.length > 1;

      if (targetBranches.length === 1) {
        branchName = targetBranches[0].name;
      } else if (group_name && group_name !== 'ALL' && group_name !== 'Semua') {
        branchName = String(group_name);
      } else {
        branchName = 'Semua Buku Kas';
      }
    } else {
      // Get branch_id from header or middleware
      const branchId = req.branchId || req.headers['x-branch-id'];

      if (!branchId) {
        return res.status(400).json({
          success: false,
          message: 'Branch ID is required. Please provide X-Branch-Id header.'
        });
      }

      // Verify branch access
      const hasAccess = await Branch.userHasAccess(userId, parseInt(branchId), req.user.role);
      if (!hasAccess) {
        return res.status(403).json({
          success: false,
          message: 'No access to this branch'
        });
      }

      const parsedBranchId = parseInt(branchId, 10);
      targetBranchIds = [parsedBranchId];
      queryParams.branchId = parsedBranchId;
      const branch = await Branch.findById(parsedBranchId);
      branchName = branch ? branch.name : 'Branch';
    }

    // Build query params - JANGAN filter berdasarkan userId karena admin bisa input transaksi
    // Filter berdasarkan branchId / branchIds untuk mengambil transaksi di scope tersebut
    if (category && category !== 'Semua Kategori') {
      queryParams.category = category;
    } else if (source.is_umum !== undefined) {
      queryParams.isUmum = source.is_umum === 'all' ? undefined : (source.is_umum === 'false' || source.is_umum === false ? false : true);
    } else {
      queryParams.isUmum = true;
    }

    // Get transactions - semua transaksi di branch/grup, bukan hanya yang dibuat oleh user tertentu
    const rawTransactions = await Transaction.findAll({
      ...queryParams,
      sort: 'terlama',
      page: 1,
      limit: 10000 // Large limit for export
    });

    // Deduplicate by transaction ID (LEFT JOINs such as tr_notif can duplicate rows)
    const seenIds = new Set();
    const dedupedTransactions = [];
    for (const tx of rawTransactions) {
      if (tx.id && seenIds.has(tx.id)) continue;
      if (tx.id) seenIds.add(tx.id);

      // Exclude repayment notification rows & Kas Simpanan income rows to match Dashboard summary
      const isDebtNotif =
        ((tx.is_debt_payment === true || tx.is_debt_payment === 1 || tx.is_debt_payment === '1') && !tx.category_id) ||
        (tx.parent_transaction_id !== null && tx.parent_transaction_id !== undefined);
      if (isDebtNotif) continue;

      if (tx.type === 'income' && /kas simpanan/i.test(tx.category_name || '')) continue;

      dedupedTransactions.push({ ...tx });
    }

    let finalTransactions = dedupedTransactions;

    const isFullKasBerjalan = !category || category === 'Semua Kategori';
    if (isFullKasBerjalan && from_date && to_date && targetBranchIds.length > 0) {
      const startDateOnly = String(from_date).trim().split(' ')[0].split('T')[0];
      const endDateOnly = String(to_date).trim().split(' ')[0].split('T')[0];
      const endDtWithTime = `${endDateOnly} 23:59:59`;
      const branchPlaceholders = targetBranchIds.map(() => '?').join(',');

      const incomeTxIds = finalTransactions
        .filter(t => t.type === 'income' && t.id)
        .map(t => t.id);

      const singleMitraDebtPromise = incomeTxIds.length > 0
        ? query(
            `SELECT t.id as transaction_id,
                    (t.remaining_debt + COALESCE((
                      SELECT SUM(tr.amount)
                      FROM transaction_repayments tr
                      WHERE tr.transaction_id = t.id
                        AND (tr.payment_date > ? OR COALESCE(tr.is_writeoff, 0) = 1)
                        AND tr.deleted_at IS NULL
                    ), 0)) as eff_rem_debt
             FROM transactions t
             JOIN mitra_piutang mp ON t.mitra_piutang_id = mp.id
             WHERE t.id IN (${incomeTxIds.map(() => '?').join(',')})
               AND mp.deleted_at IS NULL
               AND NOT EXISTS (SELECT 1 FROM transaction_mitra_details WHERE transaction_id = t.id)`,
            [endDtWithTime, ...incomeTxIds]
          )
        : Promise.resolve([]);

      const multiMitraDebtPromise = incomeTxIds.length > 0
        ? query(
            `SELECT tmd.transaction_id,
                    SUM(tmd.remaining_debt + COALESCE((
                      SELECT SUM(tr.amount)
                      FROM transaction_repayments tr
                      WHERE tr.transaction_id = tmd.transaction_id
                        AND (tr.transaction_mitra_detail_id = tmd.id OR (tr.transaction_mitra_detail_id IS NULL AND tr.mitra_piutang_id = mp.id))
                        AND (tr.payment_date > ? OR COALESCE(tr.is_writeoff, 0) = 1)
                        AND tr.deleted_at IS NULL
                    ), 0)) as eff_rem_debt
             FROM transaction_mitra_details tmd
             JOIN mitra_piutang mp ON tmd.mitra_piutang_id = mp.id
             WHERE tmd.transaction_id IN (${incomeTxIds.map(() => '?').join(',')})
               AND mp.deleted_at IS NULL
             GROUP BY tmd.transaction_id`,
            [endDtWithTime, ...incomeTxIds]
          )
        : Promise.resolve([]);

      const expenseCatsPromise = query(
        `SELECT DISTINCT branch_id, category_id
         FROM transactions
         WHERE branch_id IN (${branchPlaceholders})
           AND type = 'expense'
           AND status_deleted = false
           AND (is_draft = false OR is_draft IS NULL)
           AND category_id IS NOT NULL`,
        targetBranchIds
      );

      const priorRepaymentsPromise = query(
        `SELECT tr.id, tr.amount, tr.payment_date, tr.note,
                COALESCE(t.branch_id, mp.branch_id) as branch_id,
                b.name as branch_name,
                mp.nama as mitra_nama
         FROM transaction_repayments tr
         LEFT JOIN transactions t ON tr.transaction_id = t.id
         LEFT JOIN mitra_piutang mp ON tr.mitra_piutang_id = mp.id
         LEFT JOIN branches b ON COALESCE(t.branch_id, mp.branch_id) = b.id
         WHERE DATE(tr.payment_date) BETWEEN ? AND ?
           AND tr.deleted_at IS NULL
           AND (tr.is_writeoff = 0 OR tr.is_writeoff IS NULL)
           AND (
             (
               tr.transaction_id IS NOT NULL
               AND DATE(t.transaction_date) < ?
               AND t.branch_id IN (${branchPlaceholders})
               AND t.status_deleted = false
               AND (t.is_draft = false OR t.is_draft IS NULL)
             )
             OR (
               tr.transaction_id IS NULL
               AND tr.mitra_piutang_id IS NOT NULL
               AND mp.branch_id IN (${branchPlaceholders})
               AND mp.deleted_at IS NULL
               AND (mp.initial_balance_date IS NULL OR DATE(mp.initial_balance_date) < ?)
             )
           )`,
        [
          startDateOnly,
          endDateOnly,
          startDateOnly,
          ...targetBranchIds,
          ...targetBranchIds,
          startDateOnly
        ]
      );

      const pastExpenseRefundsPromise = query(
        `SELECT tr.id, tr.amount, tr.refund_date, tr.note, t.branch_id, b.name as branch_name
         FROM transaction_refunds tr
         JOIN transactions t ON tr.transaction_id = t.id
         LEFT JOIN branches b ON t.branch_id = b.id
         WHERE t.branch_id IN (${branchPlaceholders})
           AND t.type = 'expense'
           AND tr.refund_date BETWEEN ? AND ?
           AND t.transaction_date < ?
           AND t.status_deleted = false
           AND (t.is_draft = false OR t.is_draft IS NULL)
           AND t.is_umum = true
           AND (t.is_savings = 0 OR t.is_savings IS NULL)`,
        [...targetBranchIds, startDateOnly, endDateOnly, startDateOnly]
      );

      const pastIncomeRefundsPromise = query(
        `SELECT tr.id, tr.amount, tr.refund_date, tr.note, t.branch_id, b.name as branch_name
         FROM transaction_refunds tr
         JOIN transactions t ON tr.transaction_id = t.id
         LEFT JOIN branches b ON t.branch_id = b.id
         WHERE t.branch_id IN (${branchPlaceholders})
           AND t.type = 'income'
           AND tr.refund_date BETWEEN ? AND ?
           AND t.transaction_date < ?
           AND t.status_deleted = false
           AND (t.is_draft = false OR t.is_draft IS NULL)
           AND t.is_umum = true`,
        [...targetBranchIds, startDateOnly, endDateOnly, startDateOnly]
      );

      const [
        singleDebtRows,
        multiDebtRows,
        expenseCatRows,
        priorRepayments,
        pastExpenseRefunds,
        pastIncomeRefunds
      ] = await Promise.all([
        singleMitraDebtPromise,
        multiMitraDebtPromise,
        expenseCatsPromise,
        priorRepaymentsPromise,
        pastExpenseRefundsPromise,
        pastIncomeRefundsPromise
      ]);

      const remDebtMap = new Map();
      for (const row of singleDebtRows) {
        remDebtMap.set(row.transaction_id, (remDebtMap.get(row.transaction_id) || 0) + parseFloat(row.eff_rem_debt || 0));
      }
      for (const row of multiDebtRows) {
        remDebtMap.set(row.transaction_id, (remDebtMap.get(row.transaction_id) || 0) + parseFloat(row.eff_rem_debt || 0));
      }

      const expenseCatSet = new Set(
        expenseCatRows.map(r => `${r.branch_id}:${r.category_id}`)
      );

      for (const tx of finalTransactions) {
        if (tx.type === 'income') {
          tx.effective_remaining_debt = remDebtMap.get(tx.id) || 0;
          if (
            tx.category_id !== null &&
            tx.category_id !== undefined &&
            !/omzet|omset/i.test(tx.category_name || '') &&
            expenseCatSet.has(`${tx.branch_id}:${tx.category_id}`)
          ) {
            tx.is_expense_retur = true;
          }
        }
      }

      const extraRows = [];
      for (const tr of priorRepayments) {
        extraRows.push({
          id: 1000000000 + tr.id,
          type: 'income',
          category_name: 'Pelunasan Piutang',
          category_code: 'PTG',
          note: tr.note || (tr.mitra_nama ? `Pelunasan Piutang: ${tr.mitra_nama}` : 'Pelunasan Piutang Periode Lalu'),
          amount: parseFloat(tr.amount || 0),
          pb1: 0,
          total_refund: 0,
          future_refund: 0,
          effective_remaining_debt: 0,
          transaction_date: tr.payment_date,
          branch_id: tr.branch_id,
          branch_name: tr.branch_name || '',
          is_prior_repayment: true
        });
      }

      for (const r of pastExpenseRefunds) {
        extraRows.push({
          id: 2000000000 + r.id,
          type: 'expense',
          category_name: 'Refund',
          category_code: 'RFD',
          note: r.note || 'Refund Pengeluaran Periode Lalu',
          amount: parseFloat(r.amount || 0),
          pb1: 0,
          total_refund: 0,
          future_refund: 0,
          transaction_date: r.refund_date,
          branch_id: r.branch_id,
          branch_name: r.branch_name || '',
          is_past_expense_refund: true
        });
      }

      for (const r of pastIncomeRefunds) {
        extraRows.push({
          id: 3000000000 + r.id,
          type: 'income',
          category_name: 'Refund',
          category_code: 'RFD',
          note: r.note || 'Refund Pemasukan Periode Lalu',
          amount: parseFloat(r.amount || 0),
          pb1: 0,
          total_refund: 0,
          future_refund: 0,
          transaction_date: r.refund_date,
          branch_id: r.branch_id,
          branch_name: r.branch_name || '',
          is_past_income_refund: true
        });
      }

      if (extraRows.length > 0) {
        finalTransactions = [...finalTransactions, ...extraRows];
      }
    }

    if (finalTransactions.length === 0) {
      return res.status(400).json({
        success: false,
        message: 'No transactions found for the selected period'
      });
    }

    // Generate filename
    const filename = generateFilename(format, title);

    // Export based on format
    let filepath;
    switch (format.toUpperCase()) {
      case 'XLS':
        filepath = await exportToExcel(finalTransactions, filename, title, branchName, {
          fromDate: from_date,
          toDate: to_date,
          category,
          title,
          showBranchColumn
        });
        break;
      case 'CSV':
        filepath = await exportToCSV(finalTransactions, filename, { showBranchColumn });
        break;
      case 'PDF':
        filepath = await exportToPDF(finalTransactions, filename, title, branchName, {
          fromDate: from_date,
          toDate: to_date,
          category,
          title,
          showBranchColumn
        });
        break;
      default:
        return res.status(400).json({
          success: false,
          message: 'Invalid format. Must be XLS, CSV, or PDF'
        });
    }

    // Send file
    res.setHeader('Content-Type', getMimeType(format));
    res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);

    const fileStream = fs.createReadStream(filepath);
    fileStream.pipe(res);

    // Clean up file after sending
    fileStream.on('end', () => {
      setTimeout(() => {
        fs.unlink(filepath, (err) => {
          if (err) console.error('Error deleting export file:', err);
        });
      }, 5000); // Delete after 5 seconds
    });
  } catch (error) {
    next(error);
  }
};

// Calculate financial report (same logic as BukuKasScreen)
function calculateReport(transactions, categories, workingDays) {
  // Calculate Omzet (Income)
  const incomeTransactions = transactions.filter(t => t.type === 'income');
  const totalOmzet = incomeTransactions.reduce((sum, t) => sum + parseFloat(t.amount.toString()), 0);

  // Group income transactions by category
  const salesChannelByCategory = {};
  incomeTransactions.forEach(t => {
    const categoryName = t.category_name || 'Lain-Lain';
    salesChannelByCategory[categoryName] = (salesChannelByCategory[categoryName] || 0) + parseFloat(t.amount.toString());
  });

  // Convert to array and sort by amount (descending)
  const salesChannel = Object.entries(salesChannelByCategory)
    .map(([name, amount]) => ({
      name,
      amount,
      percentage: totalOmzet > 0 ? (amount / totalOmzet) * 100 : 0,
    }))
    .sort((a, b) => b.amount - a.amount);

  const pendapatanLain = 0; // Can be calculated from specific categories

  // Calculate Pengeluaran (Expenses)
  const expenseTransactions = transactions.filter(t => t.type === 'expense');
  const totalPengeluaran = expenseTransactions.reduce((sum, t) => sum + parseFloat(t.amount.toString()), 0);

  // Group expenses by category
  const expenseByCategory = {};
  expenseTransactions.forEach(t => {
    const categoryName = t.category_name || 'Lain-Lain';
    expenseByCategory[categoryName] = (expenseByCategory[categoryName] || 0) + parseFloat(t.amount.toString());
  });

  const expenseBreakdown = Object.entries(expenseByCategory).map(([name, amount]) => ({
    name,
    amount,
    percentage: totalPengeluaran > 0 ? (amount / totalPengeluaran) * 100 : 0,
  })).sort((a, b) => b.amount - a.amount);

  // Calculate Profit
  const profit = totalOmzet - totalPengeluaran;

  // Calculate Bagi Hasil (30% Pusat, 70% Mitra)
  const bagiHasil = {
    pusat: profit * 0.3,
    mitra: profit * 0.7,
  };

  // Stok Persediaan (placeholder - you may need to implement inventory tracking)
  const stokPersediaan = {
    awal: 0,
    akhir: 0,
  };

  return {
    omzet: {
      total: totalOmzet,
      pendapatanLain,
      salesChannel,
    },
    pengeluaran: {
      total: totalPengeluaran,
      breakdown: expenseBreakdown,
    },
    profit,
    bagiHasil,
    stokPersediaan,
  };
}

// Export BukuKas report
const exportBukuKas = async (req, res, next) => {
  try {
    // Support both GET (query params) and POST (body)
    const source = req.method === 'GET' ? req.query : req.body;

    const {
      title = 'Kesimpulan Kas',
      month, // Format: YYYY-MM (e.g., "2024-01")
      year, // Format: YYYY
    } = source;

    const userId = req.userId;

    // Get branch_id from header or middleware
    const branchId = req.branchId || req.headers['x-branch-id'];

    if (!branchId) {
      return res.status(400).json({
        success: false,
        message: 'Branch ID is required. Please provide X-Branch-Id header.'
      });
    }

    // Verify branch access
    const Branch = require('../models/Branch');
    const hasAccess = await Branch.userHasAccess(userId, parseInt(branchId), req.user.role);
    if (!hasAccess) {
      return res.status(403).json({
        success: false,
        message: 'No access to this branch'
      });
    }

    // Get branch info
    const branch = await Branch.findById(parseInt(branchId));
    if (!branch) {
      return res.status(404).json({
        success: false,
        message: 'Branch not found'
      });
    }

    // Calculate date range for selected month
    let selectedYear, selectedMonth;
    if (month && year) {
      // If month and year provided separately
      selectedYear = parseInt(year);
      selectedMonth = parseInt(month) - 1; // month is 0-indexed in JS Date
    } else if (month) {
      // If month format is YYYY-MM
      const parts = month.split('-');
      selectedYear = parseInt(parts[0]);
      selectedMonth = parseInt(parts[1]) - 1;
    } else {
      // Default to current month
      const now = new Date();
      selectedYear = now.getFullYear();
      selectedMonth = now.getMonth();
    }

    const startDate = `${selectedYear}-${String(selectedMonth + 1).padStart(2, '0')}-01`;
    const daysInMonth = new Date(selectedYear, selectedMonth + 1, 0).getDate();
    const endDate = `${selectedYear}-${String(selectedMonth + 1).padStart(2, '0')}-${String(daysInMonth).padStart(2, '0')}`;

    // Get transactions - semua transaksi di branch, bukan hanya yang dibuat oleh user tertentu
    const transactions = await Transaction.findAll({
      branchId: parseInt(branchId),
      startDate,
      endDate,
      sort: 'terbaru',
      page: 1,
      limit: 10000 // Large limit for export
    });

    // Get categories (for future use if needed)
    const allCategories = await Category.findAll({ branchId: parseInt(branchId) });

    // Calculate report
    const reportData = calculateReport(transactions, allCategories, daysInMonth);

    // Generate filename
    const filename = generateFilename('PDF', title);

    // Create Date object for selected month
    const selectedMonthDate = new Date(selectedYear, selectedMonth, 1);

    // Export to PDF
    const filepath = await exportBukuKasToPDF(reportData, filename, branch.name, selectedMonthDate);

    // Send file
    res.setHeader('Content-Type', getMimeType('PDF'));
    res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);

    const fileStream = fs.createReadStream(filepath);
    fileStream.pipe(res);

    // Clean up file after sending
    fileStream.on('end', () => {
      setTimeout(() => {
        fs.unlink(filepath, (err) => {
          if (err) console.error('Error deleting export file:', err);
        });
      }, 5000); // Delete after 5 seconds
    });
  } catch (error) {
    next(error);
  }
};

module.exports = {
  exportReport,
  exportBukuKas
};

