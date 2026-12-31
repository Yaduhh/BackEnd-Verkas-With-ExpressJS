// TRACER: 2026-02-28 11:26
const Transaction = require('../models/Transaction');
const TransactionRepayment = require('../models/TransactionRepayment');
const TransactionRefund = require('../models/TransactionRefund');
const TransactionEdit = require('../models/TransactionEdit');
const Category = require('../models/Category');
const LockedPeriod = require('../models/LockedPeriod');
const LogService = require('../services/logService');
const config = require('../config/config');
const { query } = require('../config/database');
const axios = require('axios');
const { bosgilIntegrationHeaders } = require('../utils/bosgilIntegrationAuth');

// Helper: Notify Bosgil Backend when a PO-linked transaction's refund is created/updated/deleted in VerKas
const notifyBosgilRefundSync = (transaction) => {
  try {
    const extRef = transaction?.external_reference_id;
    if (!extRef || !String(extRef).startsWith('po_')) return;

    const bosgilBaseUrl = (process.env.BOSGIL_API_BASE_URL || 'http://localhost:3001').replace(/\/+$/, '');
    axios
      .post(
        `${bosgilBaseUrl}/api/verkas-integration/webhook/refund-sync`,
        {
          external_reference_id: extRef,
          transaction_id: transaction.id
        },
        { timeout: 8000, headers: bosgilIntegrationHeaders() }
      )
      .catch((err) => {
        console.error('[Bosgil Refund Sync Webhook Warning]:', err.message);
      });
  } catch (e) {
    console.error('[Bosgil Refund Sync Webhook Error]:', e.message);
  }
};

// Helper: Two-Way Sync — Notify Bosgil Backend when a PO-linked transaction is updated/deleted/restored,
// or when a manual Kas Berjalan Expense explicitly opts in (forceSync = true / sync_to_bosgil checkbox).
const notifyBosgilTransactionSync = async (action, txOrId, { forceSync = false } = {}) => {
  try {
    const txId = typeof txOrId === 'object' ? txOrId?.id : txOrId;
    const freshTx = txId ? await Transaction.findById(txId, true) : null;
    const tx = freshTx || (typeof txOrId === 'object' ? txOrId : null);

    if (!tx) return;

    const isLinkedPo =
      (tx.external_reference_id && String(tx.external_reference_id).startsWith('po_')) ||
      tx.source_app === 'bosgil';
    const isKasBerjalanExpense =
      (tx.type === 'expense' || tx.type === 'pengeluaran') &&
      Boolean(tx.is_umum) &&
      !Boolean(tx.is_pb1_payment) &&
      !Boolean(tx.is_draft);

    if (!isLinkedPo && !(forceSync && isKasBerjalanExpense)) return;

    const bosgilBaseUrl = (process.env.BOSGIL_API_BASE_URL || 'http://localhost:3001').replace(/\/+$/, '');
    const res = await axios.post(
      `${bosgilBaseUrl}/api/verkas-integration/webhook/transaction-sync`,
      {
        action,
        transaction: tx
      },
      { timeout: 10000, headers: bosgilIntegrationHeaders() }
    );

    const newExtRef = res.data?.data?.external_reference_id;
    if (newExtRef && !tx.external_reference_id && action !== 'delete') {
      await query('UPDATE transactions SET external_reference_id = ? WHERE id = ?', [
        newExtRef,
        tx.id
      ]);
    }
  } catch (err) {
    console.error('[Bosgil Transaction Sync Webhook Warning]:', err.message);
  }
};

// Helper: Convert lampiran paths to full URLs using BASE_URL from config
const formatLampiran = (lampiran, req) => {
  if (!lampiran) return null;

  // Get base URL from config (prioritize config over req)
  const baseUrl = config.baseUrl || `${req.protocol}://${req.get('host')}`;

  const formatSingleUrl = (path) => {
    if (!path || typeof path !== 'string') return path;
    if (path.startsWith('http://') || path.startsWith('https://')) {
      try {
        const urlObj = new URL(path);
        const urlPath = urlObj.pathname;
        return `${baseUrl}${urlPath}`;
      } catch (e) {
        return path;
      }
    }
    return `${baseUrl}${path.startsWith('/') ? path : '/' + path}`;
  };

  const processItem = (item) => {
    if (!item) return item;
    if (typeof item === 'object' && item.url) {
      return {
        ...item,
        url: formatSingleUrl(item.url)
      };
    }
    if (typeof item === 'string') {
      return formatSingleUrl(item);
    }
    return item;
  };

  try {
    // Try to parse as JSON
    const parsed = JSON.parse(lampiran);
    if (Array.isArray(parsed)) {
      return parsed.map(processItem);
    } else {
      return [processItem(parsed)];
    }
  } catch (e) {
    return [processItem(lampiran)];
  }
};

// Helper: Strip base URL from lampiran paths before saving to DB
const stripBaseUrl = (lampiran, baseUrl) => {
  if (!lampiran) return null;

  const cleanPath = (p) => {
    if (!p || p === '[object Object]') return null;
    if (typeof p === 'object' && p.url) {
      const cleanedUrl = cleanPath(p.url);
      if (!cleanedUrl) return null;
      return {
        ...p,
        url: cleanedUrl
      };
    }
    if (typeof p !== 'string') return null;
    if (p.startsWith('http://') || p.startsWith('https://')) {
      try {
        const url = new URL(p);
        return url.pathname;
      } catch (e) {
        return p;
      }
    }
    return p;
  };

  if (Array.isArray(lampiran)) {
    return lampiran.map(cleanPath).filter(Boolean);
  }

  try {
    const parsed = JSON.parse(lampiran);
    if (Array.isArray(parsed)) {
      return parsed.map(cleanPath).filter(Boolean);
    }
    return cleanPath(parsed);
  } catch (e) {
    return cleanPath(lampiran);
  }
};

// Get all transactions
const getAll = async (req, res, next) => {
  try {
    const {
      type,
      category,
      start_date,
      end_date,
      sort = 'terbaru',
      include_deleted = false,
      only_deleted = false,
      exclude_folders = false,
      only_folders = false,
      is_umum,
      page = 1,
      limit = 20,
      mitra_piutang_id,
      is_pb1_payment,
      has_pb1,
      payment_method_id,
      payment_method_category_id,
      include_income_details,
      include_product_items,
      is_draft,
      group_name,
      branch_ids
    } = req.query;

    // Ensure page and limit are valid integers
    const validPage = parseInt(page);
    const validLimit = parseInt(limit);
    const finalPage = (!isNaN(validPage) && validPage > 0) ? validPage : 1;
    const finalLimit = (!isNaN(validLimit) && validLimit > 0) ? validLimit : 20;

    let validBranchId;
    let targetBranchIds = null;

    if (group_name || branch_ids) {
      const Branch = require('../models/Branch');
      const accessibleBranches = await Branch.findByUserAccess(req.userId, req.user.role);
      const accessibleIds = accessibleBranches.map(b => b.id);
      let targetBranches = [];

      if (branch_ids) {
        const ids = (typeof branch_ids === 'string' ? branch_ids.split(',') : branch_ids)
          .map(id => parseInt(String(id).trim(), 10))
          .filter(id => !isNaN(id) && accessibleIds.includes(id));
        targetBranches = accessibleBranches.filter(b => ids.includes(b.id));
      } else if (group_name && group_name !== 'Semua' && group_name !== 'ALL') {
        targetBranches = accessibleBranches.filter(
          b => b.group_name && b.group_name.toLowerCase() === String(group_name).toLowerCase()
        );
      } else {
        targetBranches = accessibleBranches;
      }

      targetBranchIds = targetBranches.map(b => b.id);
      if (targetBranchIds.length === 0) {
        return res.json({
          success: true,
          data: {
            transactions: [],
            pagination: { page: finalPage, limit: finalLimit, total: 0 }
          }
        });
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

      // Ensure branchId is valid integer
      validBranchId = parseInt(branchId);
      if (isNaN(validBranchId)) {
        return res.status(400).json({
          success: false,
          message: 'Invalid Branch ID. Please provide a valid X-Branch-Id header.'
        });
      }
    }

    const isDraftFilter = is_draft !== undefined ? (is_draft === 'true' || is_draft === true) : undefined;
    const filterUserId = isDraftFilter ? req.userId : undefined;

    const transactions = await Transaction.findAll({
      userId: filterUserId,
      branchId: validBranchId,
      branchIds: targetBranchIds,
      type: type || undefined,
      category: category || undefined,
      startDate: start_date || undefined,
      endDate: end_date || undefined,
      sort: sort || 'terbaru',
      includeDeleted: include_deleted === 'true',
      onlyDeleted: only_deleted === 'true',
      excludeFolders: exclude_folders === 'true',
      onlyFolders: only_folders === 'true',
      isUmum: is_umum,
      page: finalPage,
      limit: finalLimit,
      mitraPiutangId: mitra_piutang_id || undefined,
      isPb1Payment: is_pb1_payment !== undefined ? (is_pb1_payment === 'true') : undefined,
      hasPb1: has_pb1 === 'true',
      paymentMethodId: payment_method_id || undefined,
      paymentMethodCategoryId: payment_method_category_id || undefined,
      includeIncomeDetails: include_income_details === 'true',
      includeProductItems: include_product_items === 'true',
      isDraft: isDraftFilter
    });

    const total = await Transaction.count({
      userId: filterUserId,
      branchId: validBranchId,
      branchIds: targetBranchIds,
      type,
      category,
      startDate: start_date,
      endDate: end_date,
      includeDeleted: include_deleted === 'true',
      onlyDeleted: only_deleted === 'true',
      excludeFolders: exclude_folders === 'true',
      onlyFolders: only_folders === 'true',
      isUmum: is_umum,
      mitraPiutangId: mitra_piutang_id || undefined,
      paymentMethodId: payment_method_id || undefined,
      paymentMethodCategoryId: payment_method_category_id || undefined,
      isDraft: isDraftFilter
    });

    // Format lampiran paths to full URLs for all transactions
    const formattedTransactions = transactions.map(t => ({
      ...t,
      lampiran: formatLampiran(t.lampiran, req),
      income_details: t.income_details ? t.income_details.map(id => ({
        ...id,
        lampiran: formatLampiran(id.lampiran, req)
      })) : [],
      product_items: t.product_items || []
    }));

    res.json({
      success: true,
      data: {
        transactions: formattedTransactions,
        pagination: {
          page: validPage,
          limit: validLimit,
          total,
          totalPages: Math.ceil(total / validLimit)
        }
      }
    });
  } catch (error) {
    next(error);
  }
};

// Get transaction by ID
const getById = async (req, res, next) => {
  try {
    const { id } = req.params;
    const transaction = await Transaction.findById(id, true);

    if (!transaction) {
      return res.status(404).json({
        success: false,
        message: 'Transaction not found'
      });
    }

    // Verify branch access
    const Branch = require('../models/Branch');
    const hasAccess = await Branch.userHasAccess(req.userId, transaction.branch_id, req.user.role);
    if (!hasAccess) {
      return res.status(403).json({
        success: false,
        message: 'Access denied'
      });
    }

    // Format lampiran paths to full URLs
    const formattedTransaction = {
      ...transaction,
      lampiran: formatLampiran(transaction.lampiran, req),
      income_details: transaction.income_details ? transaction.income_details.map(id => ({
        ...id,
        lampiran: formatLampiran(id.lampiran, req)
      })) : []
    };

    res.json({
      success: true,
      data: { transaction: formattedTransaction }
    });
  } catch (error) {
    next(error);
  }
};

const create = async (req, res, next) => {
  try {
    if (req.user && req.user.role !== 'master' && req.user.can_create === false) {
      return res.status(403).json({
        success: false,
        message: 'Akses Ditolak: Akun Anda tidak memiliki izin untuk membuat data baru (Create).'
      });
    }

    const { type, category, amount, pb1, note, date, lampiran, is_debt_payment, paid_amount, remaining_debt, mitra_piutang_id, bank_account_id, is_savings, is_petty_cash, mitra_details, savings_details, petty_cash_details, income_details, sales_channel_details, product_items, is_pb1_payment, is_draft, total_customer, tc, apc, sync_to_bosgil } = req.body;
    const shouldSyncToBosgil = sync_to_bosgil === true || sync_to_bosgil === 'true' || sync_to_bosgil === 1 || sync_to_bosgil === '1';

    const isDraft = is_draft === true || is_draft === 'true' || is_draft === 1;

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
    const hasAccess = await Branch.userHasAccess(req.userId, parseInt(branchId), req.user.role);
    if (!hasAccess) {
      return res.status(403).json({
        success: false,
        message: 'No access to this branch'
      });
    }

    const branchData = await Branch.findById(branchId);
    if (!branchData) {
      return res.status(404).json({
        success: false,
        message: 'Branch not found'
      });
    }

    // Check if attachment is required (skipped for drafts)
    const isLampiranEmpty = !lampiran || 
      (Array.isArray(lampiran) && lampiran.length === 0) || 
      (typeof lampiran === 'string' && (lampiran.trim() === '' || lampiran === '[]'));
      
    if (!isDraft && branchData.require_attachment === 1 && isLampiranEmpty) {
      return res.status(400).json({
        success: false,
        message: 'Bukti transaksi (lampiran) wajib diunggah untuk cabang ini.'
      });
    }

    // Check if the period is locked (only if date is valid)
    const txDate = date || new Date().toISOString().split('T')[0];
    const transactionDateObj = new Date(txDate);
    const txMonth = transactionDateObj.getMonth() + 1;
    const txYear = transactionDateObj.getFullYear();
    const isLocked = await LockedPeriod.isLocked(branchId, txMonth, txYear);
    
    if (isLocked) {
      return res.status(403).json({
        success: false,
        message: 'Akses Ditolak: Pembukuan untuk periode transaksi ini sudah dikunci.'
      });
    }

    // Find category by name (optional for drafts)
    let foundCategoryId = null;
    if (category) {
      const categoryRecord = await Category.findAll({
        type: type || 'pengeluaran',
        userId: req.userId,
        branchId: parseInt(branchId)
      });
      const foundCategory = categoryRecord.find(c => c.name === category);

      if (foundCategory) {
        foundCategoryId = foundCategory.id;
      } else if (!isDraft) {
        return res.status(404).json({
          success: false,
          message: 'Category not found'
        });
      }
    } else if (!isDraft) {
      return res.status(400).json({
        success: false,
        message: 'Kategori wajib diisi'
      });
    }

    // Handle lampiran - convert array to JSON string if needed
    let lampiranValue = null;
    if (lampiran) {
      if (Array.isArray(lampiran)) {
        // Store as JSON string
        lampiranValue = JSON.stringify(lampiran);
      } else {
        // Single value - store as string
        lampiranValue = lampiran;
      }
    }

    // Every transaction made through the app should show up in the dashboard by default,
    // unless explicitly specified otherwise (e.g., Savings/Kas Simpanan transactions)
    const isUmum = req.body.is_umum !== undefined ?
      (req.body.is_umum === true || req.body.is_umum === 'true' || req.body.is_umum === 1) :
      true;

    // Handle debt payment fields
    const isDebtPayment = is_debt_payment === true || is_debt_payment === 'true' || is_debt_payment === 1;
    let paidAmount = null;
    let remainingDebt = null;
    let mitraPiutangId = null;

    if (isDebtPayment) {
      if (paid_amount !== undefined && paid_amount !== null) {
        paidAmount = parseFloat(paid_amount);
        // Validate: paid_amount should not exceed amount (skip strict validation on draft if amount is 0 or unset)
        if (!isDraft && paidAmount > parseFloat(amount || 0)) {
          return res.status(400).json({
            success: false,
            message: 'Jumlah yang dibayar tidak boleh lebih dari nominal'
          });
        }
      }
      if (remaining_debt !== undefined && remaining_debt !== null) {
        remainingDebt = parseFloat(remaining_debt);
      }
      // Parse mitra_piutang_id (nullable, only for debt payments)
      if (mitra_piutang_id !== undefined && mitra_piutang_id !== null && mitra_piutang_id !== '') {
        mitraPiutangId = parseInt(mitra_piutang_id);
        if (isNaN(mitraPiutangId)) {
          return res.status(400).json({
            success: false,
            message: 'Invalid mitra_piutang_id'
          });
        }
      }
    }

    const finalAmount = amount !== undefined && amount !== null && amount !== '' ? parseFloat(amount) : 0;
    const parsedPb1 = (pb1 !== undefined && pb1 !== null && pb1 !== '' && !isNaN(parseFloat(pb1))) ? parseFloat(pb1) : 0;

    const parsedTc = (total_customer !== undefined && total_customer !== null && total_customer !== '') 
      ? parseInt(total_customer) 
      : ((tc !== undefined && tc !== null && tc !== '') ? parseInt(tc) : null);

    let parsedApc = (apc !== undefined && apc !== null && apc !== '') ? parseFloat(apc) : null;
    if (parsedTc && parsedTc > 0 && finalAmount > 0) {
      const netAmountForApc = Math.max(0, finalAmount - parsedPb1);
      parsedApc = Math.round(netAmountForApc / parsedTc);
    }

    // Create transaction
    const transaction = await Transaction.create({
      userId: req.userId,
      branchId: parseInt(branchId),
      type: type || 'pengeluaran',
      categoryId: foundCategoryId,
      amount: isNaN(finalAmount) ? 0 : finalAmount,
      totalCustomer: parsedTc,
      apc: parsedApc,
      pb1: pb1 ? parseFloat(pb1) : null,
      note: note || null,
      transactionDate: txDate,
      lampiran: lampiranValue,
      isUmum: (is_pb1_payment === true || is_pb1_payment === 'true' || is_pb1_payment === 1) ? false : isUmum,
      isDebtPayment,
      isSavings: is_savings === true || is_savings === 'true' || is_savings === 1,
      isPettyCash: is_petty_cash === true || is_petty_cash === 'true' || is_petty_cash === 1,
      paidAmount,
      remainingDebt,
      mitraPiutangId,
      bankAccountId: bank_account_id ? parseInt(bank_account_id) : null,
      mitraDetails: mitra_details || [],
      savingsDetails: savings_details || [],
      pettyCashDetails: petty_cash_details || [],
      incomeDetails: income_details || [],
      salesChannelDetails: sales_channel_details || [],
      productItems: product_items || [],
      isPb1Payment: is_pb1_payment === true || is_pb1_payment === 'true' || is_pb1_payment === 1,
      isDraft
    });

    // Log to history table (Audit Trail) - Non-blocking
    TransactionEdit.create({
      transactionId: transaction.id,
      requesterId: req.userId,
      reason: isDraft ? 'Draft Transaksi Dibuat' : 'Transaksi Dibuat',
      oldData: {},
      newData: {
        type: transaction.type,
        amount: transaction.amount,
        pb1: transaction.pb1,
        category: category,
        note: transaction.note,
        date: transaction.transaction_date,
        lampiran: transaction.lampiran,
        is_umum: transaction.is_umum,
        is_debt_payment: transaction.is_debt_payment,
        paid_amount: transaction.paid_amount,
        remaining_debt: transaction.remaining_debt,
        savings_details: transaction.savings_details,
        income_details: transaction.income_details,
        sales_channel_details: transaction.sales_channel_details,
        product_items: transaction.product_items,
        is_draft: isDraft
      },
      status: 'approved'
    }).catch(err => console.error('Error creating creation history:', err));

    // Log activity (non-blocking, fire and forget)
    LogService.logActivity({
      userId: req.userId,
      action: 'create_transaction',
      entityType: 'transaction',
      entityId: transaction.id,
      branchId: parseInt(branchId),
      newValues: {
        ...transaction,
        category: category, // Include category name
      },
      ipAddress: req.ip,
      userAgent: req.get('user-agent'),
      requestMethod: req.method,
      requestPath: req.path,
    });

    // Format lampiran paths to full URLs
    const formattedTransaction = {
      ...transaction,
      lampiran: formatLampiran(transaction.lampiran, req),
      income_details: transaction.income_details ? transaction.income_details.map(id => ({
        ...id,
        lampiran: formatLampiran(id.lampiran, req)
      })) : []
    };

    // Two-Way Sync: Only notify Bosgil if user explicitly opted in (sync_to_bosgil)
    if (!isDraft && shouldSyncToBosgil) {
      notifyBosgilTransactionSync('create', transaction.id, { forceSync: true });
    }

    res.status(201).json({
      success: true,
      message: 'Transaction created successfully',
      data: { transaction: formattedTransaction }
    });
  } catch (error) {
    next(error);
  }
};

// Update transaction
const update = async (req, res, next) => {
  try {
    if (req.user && req.user.role !== 'master' && req.user.can_edit === false) {
      return res.status(403).json({
        success: false,
        message: 'Akses Ditolak: Akun Anda tidak memiliki izin untuk mengedit data (Edit).'
      });
    }

    const { id } = req.params;
    const { type, category, amount, pb1, note, date, transaction_date, lampiran, reason, is_umum, is_debt_payment, paid_amount, remaining_debt, mitra_piutang_id, bank_account_id, is_petty_cash, mitra_details, savings_details, petty_cash_details, income_details, sales_channel_details, product_items, is_pb1_payment, is_draft, total_customer, tc, apc, sync_to_bosgil } = req.body;
    const shouldSyncToBosgil = sync_to_bosgil === true || sync_to_bosgil === 'true' || sync_to_bosgil === 1 || sync_to_bosgil === '1';

    // Check if transaction exists and belongs to user
    const existing = await Transaction.findById(id);
    if (!existing) {
      return res.status(404).json({
        success: false,
        message: 'Transaction not found'
      });
    }

    // Verify branch access
    const Branch = require('../models/Branch');
    const hasAccess = await Branch.userHasAccess(req.userId, existing.branch_id, req.user.role);
    if (!hasAccess) {
      return res.status(403).json({
        success: false,
        message: 'Access denied'
      });
    }

    const branchData = await Branch.findById(existing.branch_id);
    if (!branchData) {
      return res.status(404).json({
        success: false,
        message: 'Branch not found'
      });
    }

    const targetIsDraft = is_draft !== undefined 
      ? (is_draft === true || is_draft === 'true' || is_draft === 1) 
      : Boolean(existing.is_draft);

    // 1. Approval requirement for Admin/Kasir (skipped if editing an unpublished draft)
    if (!existing.is_draft && (req.user.role === 'admin' || req.user.role === 'kasir') && branchData.require_edit_approval === 1) {
      if (existing.edit_accepted !== 2) {
        return res.status(403).json({
          success: false,
          message: 'Akses Ditolak: Perubahan transaksi ini memerlukan persetujuan Owner terlebih dahulu.'
        });
      }
    }

    // 2. Attachment requirement (skipped for drafts)
    const finalLampiran = lampiran !== undefined ? lampiran : existing.lampiran;
    const isLampiranEmpty = !finalLampiran || 
      (Array.isArray(finalLampiran) && finalLampiran.length === 0) || 
      (typeof finalLampiran === 'string' && (finalLampiran.trim() === '' || finalLampiran === '[]'));
      
    if (!targetIsDraft && branchData.require_attachment === 1 && isLampiranEmpty) {
      return res.status(400).json({
        success: false,
        message: 'Bukti transaksi (lampiran) wajib diunggah untuk cabang ini.'
      });
    }

    // Check if existing transaction's period is locked (only for published transactions)
    if (!existing.is_draft) {
      const oldDateObj = new Date(existing.transaction_date);
      const oldMonth = oldDateObj.getMonth() + 1;
      const oldYear = oldDateObj.getFullYear();
      const isOldLocked = await LockedPeriod.isLocked(existing.branch_id, oldMonth, oldYear);
      
      if (isOldLocked) {
        return res.status(403).json({
          success: false,
          message: 'Akses Ditolak: Transaksi ini berada di periode yang sudah dikunci.'
        });
      }
    }

    // Check if new transaction's period is locked
    const finalReqDate = transaction_date || date;
    if (finalReqDate && !targetIsDraft) {
      const newDateObj = new Date(finalReqDate);
      const newMonth = newDateObj.getMonth() + 1;
      const newYear = newDateObj.getFullYear();
      const oldDateObj = new Date(existing.transaction_date);
      const oldMonth = oldDateObj.getMonth() + 1;
      const oldYear = oldDateObj.getFullYear();
      if (newMonth !== oldMonth || newYear !== oldYear) {
        const isNewLocked = await LockedPeriod.isLocked(existing.branch_id, newMonth, newYear);
        if (isNewLocked) {
          return res.status(403).json({
            success: false,
            message: 'Akses Ditolak: Anda tidak dapat memindahkan transaksi ke periode yang sudah dikunci.'
          });
        }
      }
    }

    // Prepare update data
    const updateData = {};
    if (type !== undefined) updateData.type = type;
    if (amount !== undefined) {
      const parsedAmount = parseFloat(amount);
      if (!isNaN(parsedAmount)) {
        updateData.amount = parsedAmount;
      }
    }
    if (note !== undefined) updateData.note = note;
    if (pb1 !== undefined) {
      // Sama persis dengan logika create: pb1 ? parseFloat(pb1) : null
      updateData.pb1 = (pb1 && !isNaN(parseFloat(pb1)) && parseFloat(pb1) !== 0) ? parseFloat(pb1) : null;
    }
    if (is_umum !== undefined) updateData.isUmum = is_umum === true || is_umum === 'true' || is_umum === 1;

    // Handle date property (handle both 'date' and 'transaction_date')
    const finalDate = transaction_date || date;
    if (finalDate !== undefined) updateData.transactionDate = finalDate;

    // Handle lampiran update (ensure it's stringified if it's an array)
    if (lampiran !== undefined) {
      const baseUrl = config.baseUrl || `${req.protocol}://${req.get('host')}`;
      const cleanedLampiran = stripBaseUrl(lampiran, baseUrl);

      if (Array.isArray(cleanedLampiran)) {
        updateData.lampiran = JSON.stringify(cleanedLampiran);
      } else {
        updateData.lampiran = cleanedLampiran || null;
      }
    }

    // Handle category update
    if (category !== undefined) {
      const categoryRecord = await Category.findAll({
        type: type || existing.type,
        userId: req.userId,
        branchId: existing.branch_id
      });
      const foundCategory = categoryRecord.find(c => c.name === category);

      if (!foundCategory && !targetIsDraft) {
        return res.status(404).json({
          success: false,
          message: 'Category not found'
        });
      }

      updateData.categoryId = foundCategory ? foundCategory.id : null;
    }

    if (mitra_details !== undefined) {
      updateData.mitraDetails = mitra_details;
    }

    if (savings_details !== undefined) {
      updateData.savingsDetails = savings_details;
    }

    if (is_petty_cash !== undefined) {
      updateData.isPettyCash = is_petty_cash;
    }

    if (petty_cash_details !== undefined) {
      updateData.pettyCashDetails = petty_cash_details;
    }

    if (income_details !== undefined) {
      updateData.incomeDetails = income_details;
    }

    if (sales_channel_details !== undefined) {
      updateData.salesChannelDetails = sales_channel_details;
    }

    if (product_items !== undefined) {
      updateData.productItems = product_items;
    }

    // Pass debt payment fields to model
    if (is_debt_payment !== undefined) {
      updateData.isDebtPayment = is_debt_payment === true || is_debt_payment === 'true' || is_debt_payment === 1;
    }
    if (paid_amount !== undefined) {
      updateData.paidAmount = parseFloat(paid_amount);
    }
    if (remaining_debt !== undefined) {
      updateData.remainingDebt = parseFloat(remaining_debt);
    }
    if (mitra_piutang_id !== undefined) {
      updateData.mitraPiutangId = (mitra_piutang_id === null || mitra_piutang_id === '') ? null : parseInt(mitra_piutang_id);
    }

    if (bank_account_id !== undefined) {
      updateData.bankAccountId = (bank_account_id === null || bank_account_id === '') ? null : parseInt(bank_account_id);
    }

    if (is_pb1_payment !== undefined) {
      updateData.isPb1Payment = is_pb1_payment === true || is_pb1_payment === 'true' || is_pb1_payment === 1;
    }

    if (is_draft !== undefined) {
      updateData.isDraft = is_draft === true || is_draft === 'true' || is_draft === 1;
    }

    if (total_customer !== undefined || tc !== undefined) {
      const rawTc = total_customer !== undefined ? total_customer : tc;
      updateData.totalCustomer = (rawTc !== null && rawTc !== '' && !isNaN(parseInt(rawTc))) ? parseInt(rawTc) : null;
    }

    if (apc !== undefined) {
      updateData.apc = (apc !== null && apc !== '' && !isNaN(parseFloat(apc))) ? parseFloat(apc) : null;
    } else if (updateData.totalCustomer !== undefined) {
      const currentAmount = updateData.amount !== undefined ? updateData.amount : existing.amount;
      const currentPb1 = updateData.pb1 !== undefined ? (updateData.pb1 || 0) : (parseFloat(existing.pb1) || 0);
      if (updateData.totalCustomer && updateData.totalCustomer > 0 && currentAmount) {
        const netAmountForApc = Math.max(0, parseFloat(currentAmount) - currentPb1);
        updateData.apc = Math.round(netAmountForApc / updateData.totalCustomer);
      } else if (!updateData.totalCustomer) {
        updateData.apc = null;
      }
    }

    // Guarantee PB1 setoran payments NEVER get saved with is_umum = true (Kas Berjalan)
    const isFinalPb1Payment = updateData.isPb1Payment !== undefined 
      ? updateData.isPb1Payment 
      : (existing.is_pb1_payment === 1 || existing.is_pb1_payment === true);

    if (isFinalPb1Payment) {
      updateData.isUmum = false;
    }

    const transaction = await Transaction.update(id, updateData);

    // Calculate changes for logging and automatic reason
    const changes = {};
    const changedFields = [];
    if (type !== undefined && existing.type !== type) {
      changes.type = { old: existing.type, new: type };
      changedFields.push('Tipe');
    }
    if (amount !== undefined && existing.amount !== parseFloat(amount)) {
      const newAmount = parseFloat(amount);
      changes.amount = { old: existing.amount, new: newAmount };
      changedFields.push('Nominal');
    }
    if (pb1 !== undefined && existing.pb1 !== (pb1 === null ? null : parseFloat(pb1))) {
      const newPb1 = pb1 === null ? null : parseFloat(pb1);
      changes.pb1 = { old: existing.pb1, new: newPb1 };
      changedFields.push('PB1');
    }
    if (category !== undefined && existing.category_name !== category) {
      changes.category = { old: existing.category_name, new: category };
      changedFields.push('Kategori');
    }
    if (note !== undefined && existing.note !== note) {
      changes.note = { old: existing.note, new: note };
      changedFields.push('Catatan');
    }
    if (finalReqDate !== undefined) {
      const oldD = existing.transaction_date instanceof Date ? existing.transaction_date.toISOString().split('T')[0] : existing.transaction_date;
      const newD = finalReqDate.split(' ')[0]; // Ambil YYYY-MM-DD saja
      if (oldD !== newD) {
        changes.date = { old: oldD, new: finalReqDate };
        changedFields.push('Tanggal');
      }
    }
    if (lampiran !== undefined) {
      const oldL = existing.lampiran;
      const newL = transaction.lampiran;
      if (oldL !== newL) {
        changes.lampiran = { old: oldL, new: newL };
        changedFields.push('Lampiran');
      }
    }

    if (income_details !== undefined) {
      const oldI = JSON.stringify(existing.income_details || []);
      const newI = JSON.stringify(transaction.income_details || []);
      if (oldI !== newI) {
        changes.income_details = { old: existing.income_details, new: transaction.income_details };
        changedFields.push('Rincian Pemasukan');
      }
    }

    const autoGeneratedReason = changedFields.length > 0
      ? `Update ${changedFields.join(', ')} oleh ${req.user.role === 'admin' ? 'Admin' : 'Owner'}`
      : `Update data oleh ${req.user.role === 'admin' ? 'Admin' : 'Owner'}`;

    // Log to history table for all roles (Owner/Admin)
    await TransactionEdit.create({
      transactionId: id,
      requesterId: req.userId,
      reason: reason ? reason.trim() : autoGeneratedReason,
      oldData: {
        type: existing.type,
        amount: existing.amount,
        category: existing.category_name,
        note: existing.note,
        date: existing.transaction_date,
        lampiran: existing.lampiran,
        pb1: existing.pb1,
        is_umum: existing.is_umum,
        is_debt_payment: existing.is_debt_payment,
        paid_amount: existing.paid_amount,
        remaining_debt: existing.remaining_debt,
        mitra_piutang_id: existing.mitra_piutang_id,
        is_pb1_payment: existing.is_pb1_payment,
        savings_details: existing.savings_details,
        income_details: existing.income_details,
        sales_channel_details: existing.sales_channel_details,
        product_items: existing.product_items
      },
      newData: {
        type: transaction.type,
        amount: transaction.amount,
        category: transaction.category_name,
        note: transaction.note,
        date: transaction.transaction_date,
        lampiran: transaction.lampiran,
        pb1: transaction.pb1,
        is_umum: transaction.is_umum,
        is_debt_payment: transaction.is_debt_payment,
        paid_amount: transaction.paid_amount,
        remaining_debt: transaction.remaining_debt,
        mitra_piutang_id: transaction.mitra_piutang_id,
        is_pb1_payment: transaction.is_pb1_payment,
        savings_details: transaction.savings_details,
        income_details: transaction.income_details,
        sales_channel_details: transaction.sales_channel_details,
        product_items: transaction.product_items
      },
      status: 'approved'
    });

    // If it was an approved request or any old request, clear it
    if (existing.edit_accepted !== 0) {
      await Transaction.clearEditRequest(id);
    }

    // Log activity
    LogService.logActivity({
      userId: req.userId,
      action: 'update_transaction',
      entityType: 'transaction',
      entityId: transaction.id,
      branchId: existing.branch_id,
      oldValues: {
        ...existing,
        category: existing.category_name,
      },
      newValues: {
        ...transaction,
        category: transaction.category_name,
      },
      changes: Object.keys(changes).length > 0 ? changes : null,
      ipAddress: req.ip,
      userAgent: req.get('user-agent'),
      requestMethod: req.method,
      requestPath: req.path,
    });

    // Format lampiran paths to full URLs
    const formattedTransaction = {
      ...transaction,
      lampiran: formatLampiran(transaction.lampiran, req),
      income_details: transaction.income_details ? transaction.income_details.map(id => ({
        ...id,
        lampiran: formatLampiran(id.lampiran, req)
      })) : []
    };

    // Two-Way Sync: Notify Bosgil if linked to a PO or user explicitly opted in
    notifyBosgilTransactionSync('update', transaction, { forceSync: shouldSyncToBosgil });

    res.json({
      success: true,
      message: 'Transaction updated successfully',
      data: { transaction: formattedTransaction }
    });
  } catch (error) {
    next(error);
  }
};

// Soft delete transaction
const softDelete = async (req, res, next) => {
  try {
    if (req.user && req.user.role !== 'master' && req.user.can_delete === false) {
      return res.status(403).json({
        success: false,
        message: 'Akses Ditolak: Akun Anda tidak memiliki izin untuk menghapus data (Delete).'
      });
    }

    const { id } = req.params;

    const existing = await Transaction.findById(id);
    if (!existing) {
      return res.status(404).json({
        success: false,
        message: 'Transaction not found'
      });
    }

    // Verify branch access
    const Branch = require('../models/Branch');
    const hasAccess = await Branch.userHasAccess(req.userId, existing.branch_id, req.user.role);
    if (!hasAccess) {
      return res.status(403).json({
        success: false,
        message: 'Access denied'
      });
    }

    const branchData = await Branch.findById(existing.branch_id);
    if (!branchData) {
      return res.status(404).json({
        success: false,
        message: 'Branch not found'
      });
    }

    // Check if delete approval is required for Admin/Kasir role (skipped for drafts)
    if (!existing.is_draft && (req.user.role === 'admin' || req.user.role === 'kasir') && branchData.require_delete_approval === 1) {
      if (existing.delete_accepted !== 2) {
        return res.status(403).json({
          success: false,
          message: 'Akses Ditolak: Penghapusan transaksi ini memerlukan persetujuan Owner terlebih dahulu.'
        });
      }
    }

    // Check if existing transaction's period is locked (skipped for drafts)
    if (!existing.is_draft) {
      const txDateObj = new Date(existing.transaction_date);
      const txMonth = txDateObj.getMonth() + 1;
      const txYear = txDateObj.getFullYear();
      const isLocked = await LockedPeriod.isLocked(existing.branch_id, txMonth, txYear);
      
      if (isLocked) {
        return res.status(403).json({
          success: false,
          message: 'Akses Ditolak: Transaksi ini berada di periode yang sudah dikunci.'
        });
      }
    }

    const result = await Transaction.softDelete(id);

    // Two-Way Sync: Notify Bosgil on soft delete
    notifyBosgilTransactionSync('delete', existing);

    // Log activity
    LogService.logActivity({
      userId: req.userId,
      action: 'delete_transaction',
      entityType: 'transaction',
      entityId: existing.id,
      branchId: existing.branch_id,
      oldValues: {
        ...existing,
        category: existing.category_name,
      },
      ipAddress: req.ip,
      userAgent: req.get('user-agent'),
      requestMethod: req.method,
      requestPath: req.path,
    });

    res.json({
      success: true,
      message: 'Transaction deleted successfully',
      data: result
    });
  } catch (error) {
    next(error);
  }
};

// Restore transaction
const restore = async (req, res, next) => {
  try {
    const { id } = req.params;

    const existing = await Transaction.findById(id, true);
    if (!existing) {
      return res.status(404).json({
        success: false,
        message: 'Transaction not found'
      });
    }

    // Verify branch access
    const Branch = require('../models/Branch');
    const hasAccess = await Branch.userHasAccess(req.userId, existing.branch_id, req.user.role);
    if (!hasAccess) {
      return res.status(403).json({
        success: false,
        message: 'Access denied'
      });
    }

    // Check if existing transaction's period is locked
    const txDateObj = new Date(existing.transaction_date);
    const txMonth = txDateObj.getMonth() + 1;
    const txYear = txDateObj.getFullYear();
    const isLocked = await LockedPeriod.isLocked(existing.branch_id, txMonth, txYear);
    
    if (isLocked) {
      return res.status(403).json({
        success: false,
        message: 'Akses Ditolak: Transaksi ini berada di periode yang sudah dikunci.'
      });
    }

    const result = await Transaction.restore(id);

    // Reload transaction to get updated data
    const restoredTransaction = await Transaction.findById(id);

    // Two-Way Sync: Notify Bosgil on restore
    notifyBosgilTransactionSync('restore', restoredTransaction);

    // Log activity
    LogService.logActivity({
      userId: req.userId,
      action: 'restore_transaction',
      entityType: 'transaction',
      entityId: existing.id,
      branchId: existing.branch_id,
      newValues: {
        type: restoredTransaction.type,
        amount: restoredTransaction.amount,
        category: restoredTransaction.category_name,
        note: restoredTransaction.note,
        date: restoredTransaction.transaction_date,
      },
      ipAddress: req.ip,
      userAgent: req.get('user-agent'),
      requestMethod: req.method,
      requestPath: req.path,
    });

    // Format lampiran paths to full URLs
    const formattedRestoredTransaction = {
      ...restoredTransaction,
      lampiran: formatLampiran(restoredTransaction.lampiran, req)
    };

    res.json({
      success: true,
      message: 'Transaction restored successfully',
      data: { transaction: formattedRestoredTransaction }
    });
  } catch (error) {
    next(error);
  }
};

// Hard delete (permanent, admin only)
const hardDelete = async (req, res, next) => {
  try {
    if (req.user && req.user.role !== 'master' && req.user.can_delete === false) {
      return res.status(403).json({
        success: false,
        message: 'Akses Ditolak: Akun Anda tidak memiliki izin untuk menghapus data (Delete).'
      });
    }

    const { id } = req.params;

    const existing = await Transaction.findById(id);
    if (!existing) {
      return res.status(404).json({
        success: false,
        message: 'Transaction not found'
      });
    }

    // Verify branch access
    const Branch = require('../models/Branch');
    const hasAccess = await Branch.userHasAccess(req.userId, existing.branch_id, req.user.role);
    if (!hasAccess) {
      return res.status(403).json({
        success: false,
        message: 'Access denied'
      });
    }

    const result = await Transaction.hardDelete(id);

    // Two-Way Sync: Notify Bosgil on hard delete
    notifyBosgilTransactionSync('delete', existing);

    res.json({
      success: true,
      message: 'Transaction permanently deleted',
      data: result
    });
  } catch (error) {
    next(error);
  }
};

// Request edit (admin only)
const requestEdit = async (req, res, next) => {
  try {
    if (req.user && req.user.role !== 'master' && req.user.can_edit === false) {
      return res.status(403).json({
        success: false,
        message: 'Akses Ditolak: Akun Anda tidak memiliki izin untuk mengedit data (Edit).'
      });
    }

    const { id } = req.params;
    const { reason } = req.body;

    // Only admin/kasir can request edit
    if (req.user.role !== 'admin' && req.user.role !== 'kasir') {
      return res.status(403).json({
        success: false,
        message: 'Hanya admin yang dapat mengajukan permintaan edit'
      });
    }

    if (!reason || reason.trim().length === 0) {
      return res.status(400).json({
        success: false,
        message: 'Alasan edit wajib diisi'
      });
    }

    // Check if transaction exists
    const existing = await Transaction.findById(id);
    if (!existing) {
      return res.status(404).json({
        success: false,
        message: 'Transaction not found'
      });
    }

    // Verify branch access
    const Branch = require('../models/Branch');
    const hasAccess = await Branch.userHasAccess(req.userId, existing.branch_id, req.user.role);
    if (!hasAccess) {
      return res.status(403).json({
        success: false,
        message: 'Access denied'
      });
    }

    // Check if already has pending request (edit_accepted = 1)
    if (existing.edit_requested_by && existing.edit_requested_by === req.userId && existing.edit_accepted === 1) {
      return res.status(400).json({
        success: false,
        message: 'Anda sudah memiliki permintaan edit yang sedang menunggu persetujuan'
      });
    }

    const transaction = await Transaction.requestEdit(id, req.userId, reason.trim());

    // Log request to history
    await TransactionEdit.create({
      transactionId: id,
      requesterId: req.userId,
      reason: reason.trim(),
      oldData: {
        amount: existing.amount,
        category: existing.category_name,
        note: existing.note,
        date: existing.transaction_date,
        lampiran: existing.lampiran
      },
      newData: null, // Data baru belum diinput
      status: 'pending'
    });

    // Send notification to branch owner + team owners (if branch belongs to a team) - NON-BLOCKING
    setImmediate(async () => {
      try {
        const notificationQueue = require('../services/notificationQueue');
        const Branch = require('../models/Branch');
        const OwnerTeam = require('../models/OwnerTeam');
        const branch = await Branch.findById(existing.branch_id);
        const User = require('../models/User');
        const admin = await User.findById(req.userId);

        // Target users:
        // - Jika branch punya team: kirim ke owner-owner aktif di team
        // - Jika tidak punya team: kirim ke owner branch
        const targetUserIds = new Set();
        if (branch?.team_id) {
          const members = await OwnerTeam.getMembers(branch.team_id);
          members
            .filter((m) => m.role === 'owner' && m.status === 'active')
            .forEach((m) => targetUserIds.add(m.user_id));
        } else if (branch?.owner_id) {
          targetUserIds.add(branch.owner_id);
        }

        if (targetUserIds.size > 0) {
          const amount = new Intl.NumberFormat('id-ID', {
            style: 'currency',
            currency: 'IDR',
            minimumFractionDigits: 0
          }).format(existing.amount);

          // Queue notification (non-blocking)
          notificationQueue.enqueue({
            userId: [...targetUserIds],
            title: 'Edit Request',
            body: `Admin ${admin?.name || admin?.email || 'Admin'} meminta izin untuk mengedit transaksi ${amount}`,
            data: {
              screen: 'requests',
              transactionId: parseInt(id),
              branchId: existing.branch_id,
              type: 'edit_request',
            },
          });
        }
      } catch (notifError) {
        // Don't fail the request if notification fails
        console.error('❌ Error queuing notification:', notifError);
      }
    });

    // Format lampiran paths to full URLs
    const formattedTransaction = {
      ...transaction,
      lampiran: formatLampiran(transaction.lampiran, req)
    };

    res.json({
      success: true,
      message: 'Permintaan edit berhasil diajukan. Menunggu persetujuan owner.',
      data: { transaction: formattedTransaction }
    });
  } catch (error) {
    next(error);
  }
};

// Approve edit request (owner and co-owner only)
const approveEdit = async (req, res, next) => {
  try {
    const { id } = req.params;

    // Only owner and co-owner can approve
    if (req.user.role !== 'owner' && req.user.role !== 'co-owner') {
      return res.status(403).json({
        success: false,
        message: 'Hanya owner dan co-owner yang dapat menyetujui permintaan edit'
      });
    }

    // Check if transaction exists
    const existing = await Transaction.findById(id);
    if (!existing) {
      return res.status(404).json({
        success: false,
        message: 'Transaction not found'
      });
    }

    // Verify branch access
    const Branch = require('../models/Branch');
    const hasAccess = await Branch.userHasAccess(req.userId, existing.branch_id, req.user.role);
    if (!hasAccess) {
      return res.status(403).json({
        success: false,
        message: 'Access denied'
      });
    }

    // Check if there's a pending request (edit_accepted = 1)
    if (!existing.edit_requested_by || existing.edit_accepted !== 1) {
      return res.status(400).json({
        success: false,
        message: 'Tidak ada permintaan edit yang menunggu persetujuan'
      });
    }

    const transaction = await Transaction.approveEdit(id);

    // Update history status
    await TransactionEdit.updateStatus(id, 'approved', req.userId);

    // Sync approved edit back to Bosgil if linked
    notifyBosgilTransactionSync('update', id);

    // Log activity
    LogService.logActivity({
      userId: req.userId,
      action: 'approve_edit_transaction',
      entityType: 'transaction',
      entityId: existing.id,
      branchId: existing.branch_id,
      newValues: {
        edit_accepted: 2,
        edit_requested_by: existing.edit_requested_by,
      },
      ipAddress: req.ip,
      userAgent: req.get('user-agent'),
      requestMethod: req.method,
      requestPath: req.path,
    });

    // Send notification to admin who requested edit - NON-BLOCKING
    if (existing.edit_requested_by) {
      setImmediate(async () => {
        try {
          const notificationQueue = require('../services/notificationQueue');
          const amount = new Intl.NumberFormat('id-ID', {
            style: 'currency',
            currency: 'IDR',
            minimumFractionDigits: 0
          }).format(existing.amount);

          // Queue notification (non-blocking)
          notificationQueue.enqueue({
            userId: existing.edit_requested_by,
            title: 'Edit Request Disetujui',
            body: `Permintaan edit untuk transaksi ${amount} telah disetujui`,
            data: {
              screen: 'transaction_detail',
              transactionId: parseInt(id),
              branchId: existing.branch_id,
              type: 'edit_approved',
            },
          });
        } catch (notifError) {
          console.error('Error queuing notification:', notifError);
        }
      });
    }

    // Format lampiran paths to full URLs
    const formattedTransaction = {
      ...transaction,
      lampiran: formatLampiran(transaction.lampiran, req)
    };

    res.json({
      success: true,
      message: 'Permintaan edit berhasil disetujui',
      data: { transaction: formattedTransaction }
    });
  } catch (error) {
    next(error);
  }
};

// Reject edit request (owner and co-owner only)
const rejectEdit = async (req, res, next) => {
  try {
    const { id } = req.params;

    // Only owner and co-owner can reject
    if (req.user.role !== 'owner' && req.user.role !== 'co-owner') {
      return res.status(403).json({
        success: false,
        message: 'Hanya owner dan co-owner yang dapat menolak permintaan edit'
      });
    }

    // Check if transaction exists
    const existing = await Transaction.findById(id);
    if (!existing) {
      return res.status(404).json({
        success: false,
        message: 'Transaction not found'
      });
    }

    // Verify branch access
    const Branch = require('../models/Branch');
    const hasAccess = await Branch.userHasAccess(req.userId, existing.branch_id, req.user.role);
    if (!hasAccess) {
      return res.status(403).json({
        success: false,
        message: 'Access denied'
      });
    }

    // Check if there's a pending request (edit_accepted = 1)
    if (!existing.edit_requested_by || existing.edit_accepted !== 1) {
      return res.status(400).json({
        success: false,
        message: 'Tidak ada permintaan edit yang menunggu persetujuan'
      });
    }

    const transaction = await Transaction.rejectEdit(id);

    // Update history status
    await TransactionEdit.updateStatus(id, 'rejected', req.userId);

    // Log activity
    LogService.logActivity({
      userId: req.userId,
      action: 'reject_edit_transaction',
      entityType: 'transaction',
      entityId: existing.id,
      branchId: existing.branch_id,
      newValues: {
        edit_accepted: 3,
        edit_requested_by: existing.edit_requested_by,
      },
      ipAddress: req.ip,
      userAgent: req.get('user-agent'),
      requestMethod: req.method,
      requestPath: req.path,
    });

    // Send notification to admin who requested edit - NON-BLOCKING
    if (existing.edit_requested_by) {
      setImmediate(async () => {
        try {
          const notificationQueue = require('../services/notificationQueue');
          const amount = new Intl.NumberFormat('id-ID', {
            style: 'currency',
            currency: 'IDR',
            minimumFractionDigits: 0
          }).format(existing.amount);

          // Queue notification (non-blocking)
          notificationQueue.enqueue({
            userId: existing.edit_requested_by,
            title: 'Edit Request Ditolak',
            body: `Permintaan edit untuk transaksi ${amount} telah ditolak`,
            data: {
              screen: 'transaction_detail',
              transactionId: parseInt(id),
              branchId: existing.branch_id,
              type: 'edit_rejected',
            },
          });
        } catch (notifError) {
          console.error('Error queuing notification:', notifError);
        }
      });
    }

    // Format lampiran paths to full URLs
    const formattedTransaction = {
      ...transaction,
      lampiran: formatLampiran(transaction.lampiran, req)
    };

    res.json({
      success: true,
      message: 'Permintaan edit ditolak',
      data: { transaction: formattedTransaction }
    });
  } catch (error) {
    next(error);
  }
};

// Get edit requests
const getEditRequests = async (req, res, next) => {
  try {
    const { status } = req.query; // Don't default to 'pending', allow 'all' or undefined

    // Get branch_id from header or middleware (optional for owner - can get from all branches)
    let branchId = req.branchId || req.headers['x-branch-id'];

    // For owner and co-owner: if no branchId provided, get from all branches they have access to
    // For admin: if no branchId, get from their assigned branch(es)
    if (!branchId) {
      if (req.user.role === 'owner' || req.user.role === 'co-owner') {
        // Owner and co-owner: get from all their accessible branches (pass null to getEditRequests)
        branchId = null;
      } else if (req.user.role === 'admin' || req.user.role === 'kasir') {
        // Admin: get from their assigned branch(es)
        const Branch = require('../models/Branch');
        const adminBranch = await Branch.findByPIC(req.userId);
        if (!adminBranch) {
          // Admin has no assigned branch, return empty array
          return res.json({
            success: true,
            data: { transactions: [] }
          });
        }
        // Admin has assigned branch, but we'll pass null to get from all branches they have access to
        branchId = null;
      } else {
        return res.status(400).json({
          success: false,
          message: 'Branch ID is required. Please provide X-Branch-Id header.'
        });
      }
    } else {
      branchId = parseInt(branchId);
    }

    // If status is 'all' or undefined, pass undefined to get all statuses
    const statusFilter = status === 'all' || !status ? undefined : status;

    const transactions = await Transaction.getEditRequests({
      userId: req.userId,
      branchId: branchId,
      userRole: req.user.role,
      status: statusFilter
    });

    // Format lampiran paths to full URLs for all transactions
    const formattedTransactions = transactions.map(t => ({
      ...t,
      lampiran: formatLampiran(t.lampiran, req)
    }));

    res.json({
      success: true,
      data: { transactions: formattedTransactions }
    });
  } catch (error) {
    next(error);
  }
};

// Get transaction edit history
const getHistory = async (req, res, next) => {
  try {
    const { id } = req.params;
    const history = await TransactionEdit.getHistory(id);

    // Format lampiran paths in old_data and new_data
    const formattedHistory = history.map(item => {
      let old_data = item.old_data;
      let new_data = item.new_data;

      try {
        if (typeof old_data === 'string') old_data = JSON.parse(old_data);
        if (typeof new_data === 'string') new_data = JSON.parse(new_data);
      } catch (e) { }

      if (old_data && old_data.lampiran) {
        old_data.lampiran = formatLampiran(old_data.lampiran, req);
      }
      if (new_data && new_data.lampiran) {
        new_data.lampiran = formatLampiran(new_data.lampiran, req);
      }

      return {
        ...item,
        old_data,
        new_data
      };
    });

    res.json({
      success: true,
      data: { history: formattedHistory }
    });
  } catch (error) {
    next(error);
  }
};

// Get transaction summary
const getSummary = async (req, res, next) => {
  try {
    const {
      start_date,
      end_date,
      category_id,
      sub_category_id,
      is_umum
    } = req.query;

    const branchId = req.branchId || req.headers['x-branch-id'];

    if (!branchId) {
      return res.status(400).json({
        success: false,
        message: 'Branch ID is required. Please provide X-Branch-Id header.'
      });
    }

    // Verify branch access
    const Branch = require('../models/Branch');
    const hasAccess = await Branch.userHasAccess(req.userId, parseInt(branchId), req.user.role);
    if (!hasAccess) {
      return res.status(403).json({
        success: false,
        message: 'Access denied'
      });
    }

    const summary = await Transaction.getSummary({
      branchId: parseInt(branchId),
      categoryId: category_id ? parseInt(category_id) : undefined,
      subCategoryId: sub_category_id ? parseInt(sub_category_id) : undefined,
      startDate: start_date || undefined,
      endDate: end_date || undefined,
      isUmum: is_umum !== undefined ? (is_umum === 'true' || is_umum === '1') : undefined
    });

    res.json({
      success: true,
      data: summary
    });
  } catch (error) {
    next(error);
  }
};

// Get aggregated Kas Simpanan summary per subcategory (single lightweight query)
const getSavingsSummary = async (req, res, next) => {
  try {
    const { start_date, end_date } = req.query;
    const branchId = req.branchId || req.headers['x-branch-id'];

    if (!branchId) {
      return res.status(400).json({
        success: false,
        message: 'Branch ID is required. Please provide X-Branch-Id header.'
      });
    }

    const validBranchId = parseInt(branchId);
    if (isNaN(validBranchId) || validBranchId <= 0) {
      return res.status(400).json({
        success: false,
        message: 'Invalid Branch ID. Please provide a valid X-Branch-Id header.'
      });
    }

    const Branch = require('../models/Branch');
    const hasAccess = await Branch.userHasAccess(req.userId, validBranchId, req.user.role);
    if (!hasAccess) {
      return res.status(403).json({
        success: false,
        message: 'Access denied'
      });
    }

    const data = await Transaction.getSavingsSummary({
      branchId: validBranchId,
      startDate: start_date || undefined,
      endDate: end_date || undefined
    });

    res.json({
      success: true,
      message: 'Ringkasan kas simpanan berhasil dimuat',
      data
    });
  } catch (error) {
    next(error);
  }
};

const createRepayment = async (req, res, next) => {
  const { transaction: dbTransaction } = require('../config/database');
  try {
    const { id } = req.params; // ID Transaksi Piutang Induk
    const { mitra_piutang_id, transaction_mitra_detail_id, amount, date, note, lampiran, bank_account_id, is_writeoff } = req.body;
    const isWriteoff = is_writeoff === true || is_writeoff === 'true' || is_writeoff === 1 || is_writeoff === '1';

    if (!mitra_piutang_id || amount === undefined || amount === null || !date) {
      return res.status(400).json({
        success: false,
        message: 'Mitra, nominal, dan tanggal wajib diisi'
      });
    }

    const repaymentAmount = parseFloat(amount);
    if (!Number.isFinite(repaymentAmount) || repaymentAmount <= 0) {
      return res.status(400).json({
        success: false,
        message: isWriteoff ? 'Nominal pemutihan harus lebih dari 0' : 'Nominal pelunasan harus lebih dari 0'
      });
    }

    if (isWriteoff && (!note || !String(note).trim())) {
      return res.status(400).json({
        success: false,
        message: 'Alasan / catatan pemutihan wajib diisi'
      });
    }

    const transaction = await Transaction.findById(id);
    if (!transaction) {
      return res.status(404).json({ success: false, message: 'Transaksi tidak ditemukan' });
    }

    if (!transaction.is_debt_payment) {
      return res.status(400).json({ success: false, message: 'Transaksi ini bukan piutang' });
    }

    // Verify branch access
    const Branch = require('../models/Branch');
    const hasAccess = await Branch.userHasAccess(req.userId, transaction.branch_id, req.user.role);
    if (!hasAccess) {
      return res.status(403).json({ success: false, message: 'Akses ditolak' });
    }

    const mitraId = parseInt(mitra_piutang_id, 10);
    const tmdId = transaction_mitra_detail_id ? parseInt(transaction_mitra_detail_id, 10) : null;

    // Get specific mitra detail for metadata/validation
    let mitraDetail;
    if (tmdId) {
      mitraDetail = transaction.mitra_details.find(m => m.id === tmdId);
    } else {
      mitraDetail = transaction.mitra_details.find(m => m.mitra_piutang_id === mitraId);
    }

    if (!mitraDetail) {
      return res.status(404).json({ success: false, message: 'Data mitra tidak ditemukan di transaksi ini' });
    }

    // Handle lampiran - convert array to JSON string if needed
    let lampiranValue = null;
    if (lampiran) {
      lampiranValue = Array.isArray(lampiran) ? JSON.stringify(lampiran) : lampiran;
    }

    const paidDelta = isWriteoff ? 0 : repaymentAmount;
    let auditOldPaid = parseFloat(transaction.paid_amount || 0);
    let auditOldRemaining = parseFloat(transaction.remaining_debt || 0);
    let newTotalPaid = auditOldPaid + paidDelta;
    let newTotalRemaining = Math.max(0, auditOldRemaining - repaymentAmount);

    // PROCESS REPAYMENT IN DB TRANSACTION WITH ROW LOCKING
    await dbTransaction(async (conn) => {
      const [txRows] = await conn.execute(
        `SELECT id, paid_amount, remaining_debt FROM transactions WHERE id = ? AND status_deleted = false FOR UPDATE`,
        [id]
      );
      const lockedTx = txRows[0];
      if (!lockedTx) {
        const err = new Error('Transaksi tidak ditemukan');
        err.statusCode = 404;
        throw err;
      }

      let lockedMitraRemaining = parseFloat(lockedTx.remaining_debt || 0);
      let lockedTmdId = tmdId;

      if (lockedTmdId) {
        const [tmdRows] = await conn.execute(
          `SELECT id, paid_amount, remaining_debt FROM transaction_mitra_details WHERE id = ? AND transaction_id = ? FOR UPDATE`,
          [lockedTmdId, id]
        );
        if (!tmdRows[0]) {
          const err = new Error('Data mitra tidak ditemukan di transaksi ini');
          err.statusCode = 404;
          throw err;
        }
        lockedMitraRemaining = parseFloat(tmdRows[0].remaining_debt || 0);
      } else {
        const [tmdRows] = await conn.execute(
          `SELECT id, paid_amount, remaining_debt FROM transaction_mitra_details WHERE transaction_id = ? AND mitra_piutang_id = ? FOR UPDATE`,
          [id, mitraId]
        );
        if (tmdRows[0]) {
          lockedTmdId = tmdRows[0].id;
          lockedMitraRemaining = parseFloat(tmdRows[0].remaining_debt || 0);
        }
      }

      if (repaymentAmount > lockedMitraRemaining) {
        const err = new Error(
          `Nominal ${isWriteoff ? 'pemutihan' : 'pelunasan'} (${repaymentAmount}) melebihi sisa hutang mitra (${lockedMitraRemaining})`
        );
        err.statusCode = 400;
        throw err;
      }

      auditOldPaid = parseFloat(lockedTx.paid_amount || 0);
      auditOldRemaining = parseFloat(lockedTx.remaining_debt || 0);
      newTotalPaid = auditOldPaid + paidDelta;
      newTotalRemaining = Math.max(0, auditOldRemaining - repaymentAmount);

      // 1. Update transaction_mitra_details (write-off only reduces remaining_debt, does NOT inflate cash paid_amount)
      if (lockedTmdId) {
        await conn.execute(
          `UPDATE transaction_mitra_details 
           SET paid_amount = paid_amount + ?, remaining_debt = GREATEST(0, remaining_debt - ?) 
           WHERE id = ?`,
          [paidDelta, repaymentAmount, lockedTmdId]
        );
      }

      // 2. Update main transactions record
      await conn.execute(
        `UPDATE transactions 
         SET paid_amount = paid_amount + ?, remaining_debt = GREATEST(0, remaining_debt - ?) 
         WHERE id = ?`,
        [paidDelta, repaymentAmount, id]
      );

      // 3. Create automatic notification record in transactions ONLY for cash repayment (NOT write-offs)
      let incomeTransactionId = null;
      if (!isWriteoff) {
        const repaymentNote = note || `Pelunasan Piutang: ${mitraDetail.mitra_nama} (Ref: #${id})`;
        const [incomeResult] = await conn.execute(
          `INSERT INTO transactions (user_id, branch_id, type, amount, note, transaction_date, lampiran, is_umum, is_debt_payment, paid_amount, remaining_debt, status_deleted, category_id, bank_account_id)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1, ?, 0, false, NULL, ?)`,
          [req.userId, transaction.branch_id, 'income', repaymentAmount, repaymentNote, date, lampiranValue, true, repaymentAmount, bank_account_id ? parseInt(bank_account_id, 10) : null]
        );
        incomeTransactionId = incomeResult.insertId;
      }

      // 4. Insert into transaction_repayments
      await conn.execute(
        `INSERT INTO transaction_repayments (transaction_id, mitra_piutang_id, transaction_mitra_detail_id, user_id, amount, payment_date, note, lampiran, income_transaction_id, is_writeoff)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [id, mitraId, lockedTmdId || null, req.userId, repaymentAmount, date, note || null, lampiranValue, incomeTransactionId, isWriteoff ? 1 : 0]
      );
    });

    // 5. Create log
    await LogService.logActivity({
      userId: req.userId,
      branchId: transaction.branch_id,
      action: isWriteoff ? 'Pemutihan Piutang' : 'Pelunasan Baru',
      entityType: 'Transaction',
      entityId: id,
      metadata: {
        description: `Mencatat ${isWriteoff ? 'pemutihan piutang' : 'pelunasan'} Rp ${repaymentAmount.toLocaleString('id-ID')} untuk mitra ${mitraDetail.mitra_nama}`,
        is_writeoff: isWriteoff
      }
    });

    // 6. Add to transaction history (Audit Trail)
    await TransactionEdit.create({
      transactionId: id,
      requesterId: req.userId,
      reason: isWriteoff ? 'Pemutihan Piutang' : 'Pelunasan Baru',
      oldData: { paid_amount: auditOldPaid, remaining_debt: auditOldRemaining },
      newData: {
        paid_amount: newTotalPaid,
        remaining_debt: newTotalRemaining,
        repayment_amount: repaymentAmount,
        is_writeoff: isWriteoff,
        mitra: mitraDetail.mitra_nama
      },
      status: 'approved'
    });

    res.status(201).json({
      success: true,
      message: isWriteoff ? 'Pemutihan piutang berhasil dicatat' : 'Pelunasan berhasil dicatat'
    });
  } catch (error) {
    if (error.statusCode) {
      return res.status(error.statusCode).json({ success: false, message: error.message });
    }
    console.error('=== CREATE REPAYMENT ERROR ===', error);
    next(error);
  }
};

const updateRepayment = async (req, res, next) => {
  const { transaction: dbTransaction } = require('../config/database');
  try {
    const { id, repaymentId } = req.params;
    const { amount, date, note, lampiran, bank_account_id } = req.body;

    const newAmount = parseFloat(amount);
    if (!Number.isFinite(newAmount) || newAmount <= 0) {
      return res.status(400).json({ success: false, message: 'Nominal harus lebih dari 0' });
    }

    const repayment = await TransactionRepayment.findById(repaymentId);
    if (!repayment || String(repayment.transaction_id) !== String(id)) {
      return res.status(404).json({ success: false, message: 'Data pelunasan tidak ditemukan' });
    }

    const isWriteoff = Boolean(repayment.is_writeoff);
    const effectiveNote = note !== undefined ? note : repayment.note;
    if (isWriteoff && (!effectiveNote || !String(effectiveNote).trim())) {
      return res.status(400).json({ success: false, message: 'Alasan / catatan pemutihan wajib diisi' });
    }

    const transaction = await Transaction.findById(id);
    if (!transaction) {
      return res.status(404).json({ success: false, message: 'Transaksi tidak ditemukan' });
    }

    const Branch = require('../models/Branch');
    const hasAccess = await Branch.userHasAccess(req.userId, transaction.branch_id, req.user.role);
    if (!hasAccess) {
      return res.status(403).json({ success: false, message: 'Akses ditolak' });
    }

    let mitraDetail;
    if (repayment.transaction_mitra_detail_id) {
      mitraDetail = transaction.mitra_details.find(m => m.id === repayment.transaction_mitra_detail_id);
    } else {
      mitraDetail = transaction.mitra_details.find(m => m.mitra_piutang_id === repayment.mitra_piutang_id);
    }

    let lampiranValue = lampiran !== undefined ? lampiran : repayment.lampiran;
    if (Array.isArray(lampiranValue)) lampiranValue = JSON.stringify(lampiranValue);

    let oldAmount = parseFloat(repayment.amount);

    await dbTransaction(async (conn) => {
      const [repRows] = await conn.execute(
        `SELECT * FROM transaction_repayments WHERE id = ? AND deleted_at IS NULL FOR UPDATE`,
        [repaymentId]
      );
      const lockedRep = repRows[0];
      if (!lockedRep) {
        const err = new Error('Data pelunasan tidak ditemukan');
        err.statusCode = 404;
        throw err;
      }

      oldAmount = parseFloat(lockedRep.amount);
      const diff = newAmount - oldAmount;
      const paidDelta = isWriteoff ? 0 : diff;

      const [txRows] = await conn.execute(
        `SELECT id, remaining_debt FROM transactions WHERE id = ? AND status_deleted = false FOR UPDATE`,
        [id]
      );
      const lockedTx = txRows[0];
      let currentRemaining = lockedTx ? parseFloat(lockedTx.remaining_debt || 0) : 0;

      if (lockedRep.transaction_mitra_detail_id) {
        const [tmdRows] = await conn.execute(
          `SELECT id, remaining_debt FROM transaction_mitra_details WHERE id = ? FOR UPDATE`,
          [lockedRep.transaction_mitra_detail_id]
        );
        if (tmdRows[0]) currentRemaining = parseFloat(tmdRows[0].remaining_debt || 0);
      } else {
        const [tmdRows] = await conn.execute(
          `SELECT id, remaining_debt FROM transaction_mitra_details WHERE transaction_id = ? AND mitra_piutang_id = ? FOR UPDATE`,
          [id, lockedRep.mitra_piutang_id]
        );
        if (tmdRows[0]) currentRemaining = parseFloat(tmdRows[0].remaining_debt || 0);
      }

      if (diff > currentRemaining) {
        const err = new Error(`Nominal baru melebihi sisa hutang (Maks: ${currentRemaining + oldAmount})`);
        err.statusCode = 400;
        throw err;
      }

      // 1. Update mitra detail (write-off does NOT touch paid_amount)
      if (lockedRep.transaction_mitra_detail_id) {
        await conn.execute(
          `UPDATE transaction_mitra_details 
           SET paid_amount = GREATEST(0, paid_amount + ?), remaining_debt = GREATEST(0, remaining_debt - ?) 
           WHERE id = ?`,
          [paidDelta, diff, lockedRep.transaction_mitra_detail_id]
        );
      } else {
        await conn.execute(
          `UPDATE transaction_mitra_details 
           SET paid_amount = GREATEST(0, paid_amount + ?), remaining_debt = GREATEST(0, remaining_debt - ?) 
           WHERE transaction_id = ? AND mitra_piutang_id = ?`,
          [paidDelta, diff, id, lockedRep.mitra_piutang_id]
        );
      }

      // 2. Update main transaction
      await conn.execute(
        `UPDATE transactions SET paid_amount = GREATEST(0, paid_amount + ?), remaining_debt = GREATEST(0, remaining_debt - ?) WHERE id = ?`,
        [paidDelta, diff, id]
      );

      // 3. Update associated income transaction ONLY for cash repayments
      if (!isWriteoff && lockedRep.income_transaction_id) {
        if (lockedRep.bulk_repayment_id) {
          await conn.execute(
            `UPDATE transactions SET amount = GREATEST(0, amount + ?), paid_amount = GREATEST(0, paid_amount + ?) WHERE id = ?`,
            [diff, diff, lockedRep.income_transaction_id]
          );
        } else {
          const incomeNote = (effectiveNote && String(effectiveNote).trim())
            ? effectiveNote
            : `Pelunasan Piutang (Update): ${mitraDetail ? mitraDetail.mitra_nama : ''} (Ref: #${id})`;
          if (bank_account_id !== undefined) {
            const bankIdVal = bank_account_id ? parseInt(bank_account_id, 10) : null;
            await conn.execute(
              `UPDATE transactions SET amount = ?, paid_amount = ?, note = ?, transaction_date = ?, lampiran = ?, bank_account_id = ? WHERE id = ?`,
              [newAmount, newAmount, incomeNote, date, lampiranValue, bankIdVal, lockedRep.income_transaction_id]
            );
          } else {
            await conn.execute(
              `UPDATE transactions SET amount = ?, paid_amount = ?, note = ?, transaction_date = ?, lampiran = ? WHERE id = ?`,
              [newAmount, newAmount, incomeNote, date, lampiranValue, lockedRep.income_transaction_id]
            );
          }
        }
      }

      // 4. Update repayment record inside the same DB transaction
      await conn.execute(
        `UPDATE transaction_repayments
         SET amount = ?, payment_date = ?, note = ?, lampiran = ?
         WHERE id = ? AND deleted_at IS NULL`,
        [newAmount, date, effectiveNote || null, lampiranValue || null, repaymentId]
      );
    });

    const mitraLabel = mitraDetail ? mitraDetail.mitra_nama : repayment.mitra_nama;
    await LogService.logActivity({
      userId: req.userId,
      branchId: transaction.branch_id,
      action: isWriteoff ? 'Update Pemutihan' : 'Update Pelunasan',
      entityType: 'Transaction',
      entityId: id,
      metadata: {
        description: `Memperbarui ${isWriteoff ? 'pemutihan piutang' : 'pelunasan'} mitra ${mitraLabel} dari Rp ${oldAmount.toLocaleString('id-ID')} menjadi Rp ${newAmount.toLocaleString('id-ID')}`,
        is_writeoff: isWriteoff
      }
    });

    // 6. Add to transaction history (Audit Trail)
    await TransactionEdit.create({
      transactionId: id,
      requesterId: req.userId,
      reason: isWriteoff ? 'Update Pemutihan' : 'Update Pelunasan',
      oldData: {
        repayment_amount: oldAmount,
        note: repayment.note,
        date: repayment.payment_date,
        lampiran: repayment.lampiran
      },
      newData: {
        repayment_amount: newAmount,
        mitra: mitraLabel,
        note: effectiveNote,
        date: date,
        lampiran: lampiranValue,
        is_writeoff: isWriteoff
      },
      status: 'approved'
    });

    res.json({
      success: true,
      message: isWriteoff ? 'Pemutihan piutang berhasil diperbarui' : 'Pelunasan berhasil diperbarui'
    });
  } catch (error) {
    if (error.statusCode) {
      return res.status(error.statusCode).json({ success: false, message: error.message });
    }
    next(error);
  }
};

const deleteRepayment = async (req, res, next) => {
  const { transaction: dbTransaction } = require('../config/database');
  try {
    const { id, repaymentId } = req.params;

    const repayment = await TransactionRepayment.findById(repaymentId);
    if (!repayment || String(repayment.transaction_id) !== String(id)) {
      return res.status(404).json({ success: false, message: 'Data pelunasan tidak ditemukan' });
    }

    const transaction = await Transaction.findById(id);
    if (!transaction) {
      return res.status(404).json({ success: false, message: 'Transaksi tidak ditemukan' });
    }

    const Branch = require('../models/Branch');
    const hasAccess = await Branch.userHasAccess(req.userId, transaction.branch_id, req.user.role);
    if (!hasAccess) {
      return res.status(403).json({ success: false, message: 'Akses ditolak' });
    }

    let mitraDetail;
    if (repayment.transaction_mitra_detail_id) {
      mitraDetail = transaction.mitra_details.find(m => m.id === repayment.transaction_mitra_detail_id);
    } else {
      mitraDetail = transaction.mitra_details.find(m => m.mitra_piutang_id === repayment.mitra_piutang_id);
    }

    let amount = parseFloat(repayment.amount);
    const isWriteoff = Boolean(repayment.is_writeoff);

    await dbTransaction(async (conn) => {
      const [repRows] = await conn.execute(
        `SELECT * FROM transaction_repayments WHERE id = ? AND deleted_at IS NULL FOR UPDATE`,
        [repaymentId]
      );
      const lockedRep = repRows[0];
      if (!lockedRep) {
        const err = new Error('Data pelunasan tidak ditemukan atau sudah dihapus');
        err.statusCode = 404;
        throw err;
      }

      amount = parseFloat(lockedRep.amount);
      const paidRevert = lockedRep.is_writeoff ? 0 : amount;

      // 1. Revert balances (write-off never touched paid_amount)
      if (lockedRep.transaction_mitra_detail_id) {
        await conn.execute(
          `UPDATE transaction_mitra_details 
           SET paid_amount = GREATEST(0, paid_amount - ?), remaining_debt = remaining_debt + ? 
           WHERE id = ?`,
          [paidRevert, amount, lockedRep.transaction_mitra_detail_id]
        );
      } else {
        await conn.execute(
          `UPDATE transaction_mitra_details 
           SET paid_amount = GREATEST(0, paid_amount - ?), remaining_debt = remaining_debt + ? 
           WHERE transaction_id = ? AND mitra_piutang_id = ?`,
          [paidRevert, amount, id, lockedRep.mitra_piutang_id]
        );
      }

      await conn.execute(
        `UPDATE transactions SET paid_amount = GREATEST(0, paid_amount - ?), remaining_debt = remaining_debt + ? WHERE id = ?`,
        [paidRevert, amount, id]
      );

      // 2. Revert income transaction ONLY for cash repayments (proportionally if part of bulk)
      if (!lockedRep.is_writeoff && lockedRep.income_transaction_id) {
        if (lockedRep.bulk_repayment_id) {
          const [incRows] = await conn.execute(
            `SELECT id, amount FROM transactions WHERE id = ? AND status_deleted = false FOR UPDATE`,
            [lockedRep.income_transaction_id]
          );
          if (incRows[0]) {
            const newIncAmount = Math.max(0, (parseFloat(incRows[0].amount) || 0) - amount);
            if (newIncAmount <= 0) {
              await conn.execute(`UPDATE transactions SET status_deleted = 1, amount = 0, paid_amount = 0 WHERE id = ?`, [incRows[0].id]);
            } else {
              await conn.execute(`UPDATE transactions SET amount = ?, paid_amount = ? WHERE id = ?`, [newIncAmount, newIncAmount, incRows[0].id]);
            }
          }
        } else {
          await conn.execute(`UPDATE transactions SET status_deleted = 1 WHERE id = ?`, [lockedRep.income_transaction_id]);
        }
      }

      // 3. Soft delete repayment record
      await conn.execute(
        `UPDATE transaction_repayments SET deleted_at = NOW(), deleted_by = ? WHERE id = ?`,
        [req.userId, repaymentId]
      );
    });

    const mitraLabel = mitraDetail ? mitraDetail.mitra_nama : (repayment.mitra_nama || 'Tidak diketahui');
    await LogService.logActivity({
      userId: req.userId,
      branchId: transaction.branch_id,
      action: isWriteoff ? 'Hapus Pemutihan' : 'Hapus Pelunasan',
      entityType: 'Transaction',
      entityId: id,
      metadata: {
        description: `Menghapus ${isWriteoff ? 'pemutihan piutang' : 'pelunasan'} Rp ${amount.toLocaleString('id-ID')} milik mitra ${mitraLabel}`,
        is_writeoff: isWriteoff
      }
    });

    // 4. Add to transaction history (Audit Trail)
    await TransactionEdit.create({
      transactionId: id,
      requesterId: req.userId,
      reason: isWriteoff ? 'Hapus Pemutihan' : 'Hapus Pelunasan',
      oldData: { repayment_amount: amount, mitra: mitraLabel, is_writeoff: isWriteoff },
      newData: { status: 'deleted' },
      status: 'approved'
    });

    res.json({
      success: true,
      message: isWriteoff ? 'Pemutihan piutang berhasil dihapus' : 'Pelunasan berhasil dihapus'
    });
  } catch (error) {
    if (error.statusCode) {
      return res.status(error.statusCode).json({ success: false, message: error.message });
    }
    next(error);
  }
};

// Request delete (admin only)
const requestDelete = async (req, res, next) => {
  try {
    if (req.user && req.user.role !== 'owner' && req.user.role !== 'master' && req.user.can_delete === false) {
      return res.status(403).json({
        success: false,
        message: 'Akses Ditolak: Akun Anda tidak memiliki izin untuk menghapus data (Delete).'
      });
    }

    const { id } = req.params;
    const { reason } = req.body;

    if (req.user.role !== 'admin' && req.user.role !== 'kasir') {
      return res.status(403).json({
        success: false,
        message: 'Hanya admin yang dapat mengajukan permintaan hapus'
      });
    }

    if (!reason || reason.trim().length === 0) {
      return res.status(400).json({
        success: false,
        message: 'Alasan hapus wajib diisi'
      });
    }

    const existing = await Transaction.findById(id);
    if (!existing) {
      return res.status(404).json({
        success: false,
        message: 'Transaction not found'
      });
    }

    const Branch = require('../models/Branch');
    const hasAccess = await Branch.userHasAccess(req.userId, existing.branch_id, req.user.role);
    if (!hasAccess) {
      return res.status(403).json({
        success: false,
        message: 'Access denied'
      });
    }

    if (existing.delete_requested_by && existing.delete_requested_by === req.userId && existing.delete_accepted === 1) {
      return res.status(400).json({
        success: false,
        message: 'Anda sudah memiliki permintaan hapus yang sedang menunggu persetujuan'
      });
    }

    const transaction = await Transaction.requestDelete(id, req.userId, reason.trim());

    // Log delete request to history
    await TransactionEdit.create({
      transactionId: id,
      requesterId: req.userId,
      reason: reason.trim(),
      oldData: {
        amount: existing.amount,
        category: existing.category_name,
        note: existing.note,
        date: existing.transaction_date,
        lampiran: existing.lampiran
      },
      newData: { action: 'delete' },
      status: 'pending'
    });

    // Send notification to branch owner + team owners - NON-BLOCKING
    setImmediate(async () => {
      try {
        const notificationQueue = require('../services/notificationQueue');
        const branch = await Branch.findById(existing.branch_id);
        const User = require('../models/User');
        const admin = await User.findById(req.userId);

        const targetUserIds = new Set();
        if (branch?.team_id) {
          const OwnerTeam = require('../models/OwnerTeam');
          const members = await OwnerTeam.getMembers(branch.team_id);
          members
            .filter((m) => m.role === 'owner' && m.status === 'active')
            .forEach((m) => targetUserIds.add(m.user_id));
        } else if (branch?.owner_id) {
          targetUserIds.add(branch.owner_id);
        }

        if (targetUserIds.size > 0) {
          const amount = new Intl.NumberFormat('id-ID', {
            style: 'currency',
            currency: 'IDR',
            minimumFractionDigits: 0
          }).format(existing.amount);

          notificationQueue.enqueue({
            userId: [...targetUserIds],
            title: 'Delete Request',
            body: `Admin ${admin?.name || admin?.email || 'Admin'} meminta izin untuk menghapus transaksi ${amount}`,
            data: {
              screen: 'requests',
              transactionId: parseInt(id),
              branchId: existing.branch_id,
              type: 'delete_request',
            },
          });
        }
      } catch (notifError) {
        console.error('❌ Error queuing delete notification:', notifError);
      }
    });

    const formattedTransaction = {
      ...transaction,
      lampiran: formatLampiran(transaction.lampiran, req)
    };

    res.json({
      success: true,
      message: 'Permintaan hapus berhasil diajukan. Menunggu persetujuan owner.',
      data: { transaction: formattedTransaction }
    });
  } catch (error) {
    next(error);
  }
};

// Approve delete request (owner and co-owner only)
const approveDelete = async (req, res, next) => {
  try {
    const { id } = req.params;

    if (req.user.role !== 'owner' && req.user.role !== 'co-owner') {
      return res.status(403).json({
        success: false,
        message: 'Hanya owner dan co-owner yang dapat menyetujui permintaan hapus'
      });
    }

    const existing = await Transaction.findById(id);
    if (!existing) {
      return res.status(404).json({
        success: false,
        message: 'Transaction not found'
      });
    }

    const Branch = require('../models/Branch');
    const hasAccess = await Branch.userHasAccess(req.userId, existing.branch_id, req.user.role);
    if (!hasAccess) {
      return res.status(403).json({
        success: false,
        message: 'Access denied'
      });
    }

    if (!existing.delete_requested_by || existing.delete_accepted !== 1) {
      return res.status(400).json({
        success: false,
        message: 'Tidak ada permintaan hapus yang menunggu persetujuan'
      });
    }

    // Approve request
    await Transaction.approveDelete(id);

    // Update history status
    await TransactionEdit.updateStatus(id, 'approved', req.userId);

    // Call softDelete logic directly to perform the actual deletion
    const result = await Transaction.softDelete(id);

    // Two-Way Sync: Notify Bosgil on soft delete
    notifyBosgilTransactionSync('delete', existing);

    // Log activity
    LogService.logActivity({
      userId: req.userId,
      action: 'approve_delete_transaction',
      entityType: 'transaction',
      entityId: existing.id,
      branchId: existing.branch_id,
      ipAddress: req.ip,
      userAgent: req.get('user-agent'),
      requestMethod: req.method,
      requestPath: req.path,
    });

    // Send notification to admin who requested delete - NON-BLOCKING
    if (existing.delete_requested_by) {
      setImmediate(async () => {
        try {
          const notificationQueue = require('../services/notificationQueue');
          const amount = new Intl.NumberFormat('id-ID', {
            style: 'currency',
            currency: 'IDR',
            minimumFractionDigits: 0
          }).format(existing.amount);

          notificationQueue.enqueue({
            userId: existing.delete_requested_by,
            title: 'Delete Request Disetujui',
            body: `Permintaan hapus untuk transaksi ${amount} telah disetujui`,
            data: {
              screen: 'dashboard',
              branchId: existing.branch_id,
              type: 'delete_approved',
            },
          });
        } catch (notifError) {
          console.error('Error queuing delete approved notification:', notifError);
        }
      });
    }

    res.json({
      success: true,
      message: 'Permintaan hapus berhasil disetujui dan transaksi telah dihapus',
      data: result
    });
  } catch (error) {
    next(error);
  }
};

// Reject delete request (owner and co-owner only)
const rejectDelete = async (req, res, next) => {
  try {
    const { id } = req.params;

    if (req.user.role !== 'owner' && req.user.role !== 'co-owner') {
      return res.status(403).json({
        success: false,
        message: 'Hanya owner dan co-owner yang dapat menolak permintaan hapus'
      });
    }

    const existing = await Transaction.findById(id);
    if (!existing) {
      return res.status(404).json({
        success: false,
        message: 'Transaction not found'
      });
    }

    const Branch = require('../models/Branch');
    const hasAccess = await Branch.userHasAccess(req.userId, existing.branch_id, req.user.role);
    if (!hasAccess) {
      return res.status(403).json({
        success: false,
        message: 'Access denied'
      });
    }

    if (!existing.delete_requested_by || existing.delete_accepted !== 1) {
      return res.status(400).json({
        success: false,
        message: 'Tidak ada permintaan hapus yang menunggu persetujuan'
      });
    }

    const transaction = await Transaction.rejectDelete(id);

    // Update history status
    await TransactionEdit.updateStatus(id, 'rejected', req.userId);

    // Send notification to admin who requested delete - NON-BLOCKING
    if (existing.delete_requested_by) {
      setImmediate(async () => {
        try {
          const notificationQueue = require('../services/notificationQueue');
          const amount = new Intl.NumberFormat('id-ID', {
            style: 'currency',
            currency: 'IDR',
            minimumFractionDigits: 0
          }).format(existing.amount);

          notificationQueue.enqueue({
            userId: existing.delete_requested_by,
            title: 'Delete Request Ditolak',
            body: `Permintaan hapus untuk transaksi ${amount} telah ditolak`,
            data: {
              screen: 'transaction_detail',
              transactionId: parseInt(id),
              branchId: existing.branch_id,
              type: 'delete_rejected',
            },
          });
        } catch (notifError) {
          console.error('Error queuing delete rejected notification:', notifError);
        }
      });
    }

    const formattedTransaction = {
      ...transaction,
      lampiran: formatLampiran(transaction.lampiran, req)
    };

    res.json({
      success: true,
      message: 'Permintaan hapus ditolak',
      data: { transaction: formattedTransaction }
    });
  } catch (error) {
    next(error);
  }
};

const createRefund = async (req, res, next) => {
  try {
    const { id } = req.params;
    const { amount, refund_date, date, note, lampiran } = req.body;
    const finalDate = refund_date || date;

    if (!amount || !finalDate) {
      return res.status(400).json({
        success: false,
        message: 'Nominal dan tanggal refund wajib diisi'
      });
    }

    const refundAmount = parseFloat(amount);
    if (isNaN(refundAmount) || refundAmount <= 0) {
      return res.status(400).json({
        success: false,
        message: 'Nominal refund harus lebih besar dari 0'
      });
    }

    const transaction = await Transaction.findById(id);
    if (!transaction) {
      return res.status(404).json({ success: false, message: 'Transaksi tidak ditemukan' });
    }

    // Verify branch access
    const Branch = require('../models/Branch');
    const hasAccess = await Branch.userHasAccess(req.userId, transaction.branch_id, req.user.role);
    if (!hasAccess) {
      return res.status(403).json({ success: false, message: 'Akses ditolak' });
    }

    // Check locked period for transaction and refund date
    const txDate = new Date(transaction.date);
    const isTxLocked = await LockedPeriod.isLocked(transaction.branch_id, txDate.getMonth() + 1, txDate.getFullYear());
    if (isTxLocked) {
      return res.status(403).json({
        success: false,
        message: 'Tidak dapat melakukan refund: Periode bulan transaksi asli sudah ditutup buku (Locked)'
      });
    }

    const refDateObj = new Date(finalDate);
    const isRefundLocked = await LockedPeriod.isLocked(transaction.branch_id, refDateObj.getMonth() + 1, refDateObj.getFullYear());
    if (isRefundLocked) {
      return res.status(403).json({
        success: false,
        message: 'Tidak dapat melakukan refund: Periode tanggal refund sudah ditutup buku (Locked)'
      });
    }

    // Check capping against remaining amount in transaction
    const currentAmount = Math.abs(parseFloat(transaction.amount || 0));
    const maxRefundable = currentAmount;

    const existingRefunds = await TransactionRefund.findByTransactionId(id);
    const totalExistingRefund = existingRefunds.reduce((sum, r) => sum + parseFloat(r.amount || 0), 0);

    if (refundAmount > maxRefundable + 0.01) {
      return res.status(400).json({
        success: false,
        message: `Nominal refund (Rp ${refundAmount.toLocaleString('id-ID')}) melebihi sisa nominal transaksi yang dapat di-refund (Rp ${maxRefundable.toLocaleString('id-ID')})`
      });
    }

    const lampiranValue = Array.isArray(lampiran) ? JSON.stringify(lampiran) : (typeof lampiran === 'string' ? lampiran : null);

    const refundId = await TransactionRefund.create({
      transactionId: id,
      userId: req.userId,
      amount: refundAmount,
      refundDate: finalDate,
      note: note || null,
      lampiran: lampiranValue
    });

    // Update transactions.amount directly in DB
    const newAmount = Math.max(0, currentAmount - refundAmount);
    await query('UPDATE transactions SET amount = ? WHERE id = ?', [newAmount, id]);

    const createdRefund = await TransactionRefund.findById(refundId);

    // Log activity
    try {
      LogService.logActivity({
        userId: req.userId,
        branchId: transaction.branch_id,
        action: 'TRANSACTION_REFUND_CREATE',
        entityType: 'transaction_refund',
        entityId: refundId,
        metadata: {
          transaction_id: id,
          amount: refundAmount,
          refund_date: finalDate,
          description: `Mencatat refund Rp ${refundAmount.toLocaleString('id-ID')} pada transaksi #${id}`
        }
      });
    } catch (e) {
      console.error('Error logging refund create:', e);
    }

    // Add to transaction history (Audit Trail)
    try {
      await TransactionEdit.create({
        transactionId: id,
        requesterId: req.userId,
        reason: 'Refund Baru',
        oldData: { total_refund: totalExistingRefund, net_amount: maxRefundable },
        newData: {
          refund_id: refundId,
          refund_amount: refundAmount,
          refund_date: finalDate,
          total_refund: totalExistingRefund + refundAmount,
          net_amount: maxRefundable - refundAmount,
          note: note || null,
          lampiran: lampiranValue
        },
        status: 'approved'
      });
    } catch (e) {
      console.error('Error creating edit history:', e);
    }

    const updatedTransaction = await Transaction.findById(id);
    notifyBosgilRefundSync(updatedTransaction || transaction);

    return res.status(201).json({
      success: true,
      message: 'Refund berhasil dicatat',
      data: {
        refund: createdRefund,
        transaction: updatedTransaction
      }
    });
  } catch (error) {
    next(error);
  }
};

const updateRefund = async (req, res, next) => {
  try {
    const { id, refundId } = req.params;
    const { amount, refund_date, date, note, lampiran } = req.body;
    const finalDate = refund_date || date;

    if (!amount || !finalDate) {
      return res.status(400).json({
        success: false,
        message: 'Nominal dan tanggal refund wajib diisi'
      });
    }

    const newRefundAmount = parseFloat(amount);
    if (isNaN(newRefundAmount) || newRefundAmount <= 0) {
      return res.status(400).json({
        success: false,
        message: 'Nominal refund harus lebih besar dari 0'
      });
    }

    const transaction = await Transaction.findById(id);
    if (!transaction) {
      return res.status(404).json({ success: false, message: 'Transaksi tidak ditemukan' });
    }

    // Verify branch access
    const Branch = require('../models/Branch');
    const hasAccess = await Branch.userHasAccess(req.userId, transaction.branch_id, req.user.role);
    if (!hasAccess) {
      return res.status(403).json({ success: false, message: 'Akses ditolak' });
    }

    const refund = await TransactionRefund.findById(refundId);
    if (!refund) {
      return res.status(404).json({ success: false, message: 'Data refund tidak ditemukan' });
    }

    // User check: Only the refund creator or owner/co-owner can edit this refund
    const isOwner = req.user.role === 'owner' || req.user.role === 'co-owner' || req.user.role === 'master';
    if (!isOwner && refund.user_id !== req.userId) {
      return res.status(403).json({
        success: false,
        message: 'Akses ditolak: Anda hanya dapat mengedit refund yang Anda buat sendiri'
      });
    }

    // Check locked period for transaction and refund dates
    const txDate = new Date(transaction.date);
    const isTxLocked = await LockedPeriod.isLocked(transaction.branch_id, txDate.getMonth() + 1, txDate.getFullYear());
    if (isTxLocked) {
      return res.status(403).json({
        success: false,
        message: 'Tidak dapat mengedit refund: Periode bulan transaksi asli sudah ditutup buku (Locked)'
      });
    }

    const oldRefDateObj = new Date(refund.refund_date);
    const isOldRefundLocked = await LockedPeriod.isLocked(transaction.branch_id, oldRefDateObj.getMonth() + 1, oldRefDateObj.getFullYear());
    if (isOldRefundLocked) {
      return res.status(403).json({
        success: false,
        message: 'Tidak dapat mengedit refund: Periode tanggal refund sebelumnya sudah ditutup buku (Locked)'
      });
    }

    const newRefDateObj = new Date(finalDate);
    const isNewRefundLocked = await LockedPeriod.isLocked(transaction.branch_id, newRefDateObj.getMonth() + 1, newRefDateObj.getFullYear());
    if (isNewRefundLocked) {
      return res.status(403).json({
        success: false,
        message: 'Tidak dapat mengedit refund: Periode tanggal refund baru sudah ditutup buku (Locked)'
      });
    }

    const oldRefundAmount = parseFloat(refund.amount || 0);
    const currentAmount = Math.abs(parseFloat(transaction.amount || 0));
    const maxRefundable = currentAmount + oldRefundAmount;

    if (newRefundAmount > maxRefundable + 0.01) {
      return res.status(400).json({
        success: false,
        message: `Nominal refund (Rp ${newRefundAmount.toLocaleString('id-ID')}) melebihi sisa nominal transaksi yang dapat di-refund (Rp ${maxRefundable.toLocaleString('id-ID')})`
      });
    }

    let lampiranValue = lampiran !== undefined ? lampiran : refund.lampiran;
    if (Array.isArray(lampiranValue)) lampiranValue = JSON.stringify(lampiranValue);

    await TransactionRefund.update(refundId, {
      amount: newRefundAmount,
      refundDate: finalDate,
      note: note || null,
      lampiran: lampiranValue
    });

    const diff = newRefundAmount - oldRefundAmount;
    const newTxAmount = Math.max(0, currentAmount - diff);
    await query('UPDATE transactions SET amount = ? WHERE id = ?', [newTxAmount, id]);

    const updatedRefund = await TransactionRefund.findById(refundId);

    // Log activity
    try {
      LogService.logActivity({
        userId: req.userId,
        branchId: transaction.branch_id,
        action: 'TRANSACTION_REFUND_UPDATE',
        entityType: 'transaction_refund',
        entityId: refundId,
        metadata: {
          transaction_id: id,
          old_amount: oldRefundAmount,
          new_amount: newRefundAmount,
          refund_date: finalDate,
          description: `Memperbarui refund Rp ${newRefundAmount.toLocaleString('id-ID')} pada transaksi #${id}`
        }
      });
    } catch (e) {
      console.error('Error logging refund update:', e);
    }

    // Add to transaction history (Audit Trail)
    try {
      await TransactionEdit.create({
        transactionId: id,
        requesterId: req.userId,
        reason: 'Edit Refund',
        oldData: {
          refund_id: refundId,
          refund_amount: oldRefundAmount,
          refund_date: refund.refund_date,
          note: refund.note,
          lampiran: refund.lampiran
        },
        newData: {
          refund_id: refundId,
          refund_amount: newRefundAmount,
          refund_date: finalDate,
          note: note || null,
          lampiran: lampiranValue
        },
        status: 'approved'
      });
    } catch (e) {
      console.error('Error creating edit refund history:', e);
    }

    const updatedTransaction = await Transaction.findById(id);
    notifyBosgilRefundSync(updatedTransaction || transaction);

    return res.json({
      success: true,
      message: 'Refund berhasil diperbarui',
      data: {
        refund: updatedRefund,
        transaction: updatedTransaction
      }
    });
  } catch (error) {
    next(error);
  }
};

const deleteRefund = async (req, res, next) => {
  try {
    const { id, refundId } = req.params;

    const transaction = await Transaction.findById(id);
    if (!transaction) {
      return res.status(404).json({ success: false, message: 'Transaksi tidak ditemukan' });
    }

    // Verify branch access
    const Branch = require('../models/Branch');
    const hasAccess = await Branch.userHasAccess(req.userId, transaction.branch_id, req.user.role);
    if (!hasAccess) {
      return res.status(403).json({ success: false, message: 'Akses ditolak' });
    }

    const refund = await TransactionRefund.findById(refundId);
    if (!refund) {
      return res.status(404).json({ success: false, message: 'Data refund tidak ditemukan' });
    }

    // User check: Only the refund creator or owner/co-owner can delete this refund
    const isOwner = req.user.role === 'owner' || req.user.role === 'co-owner' || req.user.role === 'master';
    if (!isOwner && refund.user_id !== req.userId) {
      return res.status(403).json({
        success: false,
        message: 'Akses ditolak: Anda hanya dapat menghapus refund yang Anda buat sendiri'
      });
    }

    // Check locked period
    const refDateObj = new Date(refund.refund_date);
    const isRefundLocked = await LockedPeriod.isLocked(transaction.branch_id, refDateObj.getMonth() + 1, refDateObj.getFullYear());
    if (isRefundLocked) {
      return res.status(403).json({
        success: false,
        message: 'Tidak dapat menghapus refund: Periode tanggal refund sudah ditutup buku (Locked)'
      });
    }

    const refundAmount = parseFloat(refund.amount || 0);
    // Restore transactions.amount directly in DB
    await query('UPDATE transactions SET amount = amount + ? WHERE id = ?', [refundAmount, id]);
    await TransactionRefund.delete(refundId);

    // Log activity
    try {
      LogService.logActivity({
        userId: req.userId,
        branchId: transaction.branch_id,
        action: 'TRANSACTION_REFUND_DELETE',
        entityType: 'transaction_refund',
        entityId: refundId,
        metadata: {
          transaction_id: id,
          amount: refund.amount,
          refund_date: refund.refund_date,
          description: `Menghapus refund Rp ${parseFloat(refund.amount).toLocaleString('id-ID')} pada transaksi #${id}`
        }
      });
    } catch (e) {
      console.error('Error logging refund delete:', e);
    }

    // Add to transaction history (Audit Trail)
    try {
      await TransactionEdit.create({
        transactionId: id,
        requesterId: req.userId,
        reason: 'Hapus Refund',
        oldData: {
          refund_id: refundId,
          refund_amount: refund.amount,
          refund_date: refund.refund_date
        },
        newData: {
          action: 'delete_refund',
          deleted_refund_id: refundId
        },
        status: 'approved'
      });
    } catch (e) {
      console.error('Error creating delete refund history:', e);
    }

    const updatedTransaction = await Transaction.findById(id);
    notifyBosgilRefundSync(updatedTransaction || transaction);

    return res.json({
      success: true,
      message: 'Refund berhasil dibatalkan/dihapus',
      data: {
        transaction: updatedTransaction
      }
    });
  } catch (error) {
    next(error);
  }
};

// Parse POS Excel / CSV file for Omzet Penjualan import
const parsePosFile = async (req, res, next) => {
  try {
    if (!req.file || !req.file.buffer) {
      return res.status(400).json({
        success: false,
        message: 'File Excel/CSV wajib diunggah'
      });
    }

    const branchId = parseInt(req.branchId || req.headers['x-branch-id'] || req.body.branch_id);
    const xlsx = require('xlsx');
    const workbook = xlsx.read(req.file.buffer, { type: 'buffer', raw: true });
    const firstSheetName = workbook.SheetNames[0];
    if (!firstSheetName) {
      return res.status(400).json({
        success: false,
        message: 'File Excel/CSV kosong atau tidak memiliki sheet'
      });
    }

    const sheet = workbook.Sheets[firstSheetName];
    const rows = xlsx.utils.sheet_to_json(sheet, { header: 1, defval: '' });

    if (!rows || rows.length < 2) {
      return res.status(400).json({
        success: false,
        message: 'Data transaksi tidak ditemukan di dalam file'
      });
    }

    const parsePosNumber = (val) => {
      if (typeof val === 'number') return isNaN(val) ? 0 : val;
      if (val === null || val === undefined) return 0;
      const str = String(val).trim().replace(/^Rp\.?\s*/i, '').trim();
      if (!str) return 0;
      // Indonesian thousands format e.g. 1.234.567 or 1.234.567,89
      if (/^-?\d{1,3}(\.\d{3})+(\,\d+)?$/.test(str)) {
        return parseFloat(str.replace(/\./g, '').replace(',', '.')) || 0;
      }
      // US thousands format e.g. 1,234,567 or 1,234,567.89
      if (/^-?\d{1,3}(\,\d{3})+(\.\d+)?$/.test(str)) {
        return parseFloat(str.replace(/,/g, '')) || 0;
      }
      const cleaned = str.replace(/[^0-9.-]/g, '');
      return parseFloat(cleaned) || 0;
    };

    const normalizePosDate = (val) => {
      if (!val && val !== 0) return null;
      if (typeof val === 'number' && val > 20000 && val < 80000) {
        // Excel serial date
        const utcDays = Math.floor(val - 25569);
        const d = new Date(utcDays * 86400 * 1000);
        if (!isNaN(d.getTime())) {
          return d.toISOString().split('T')[0];
        }
      }
      const str = String(val).trim();
      if (/^\d{4}-\d{2}-\d{2}/.test(str)) {
        return str.slice(0, 10);
      }
      const dmyMatch = str.match(/^(\d{1,2})[\/\-](\d{1,2})[\/\-](\d{4})/);
      if (dmyMatch) {
        const [, d, m, y] = dmyMatch;
        return `${y}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
      }
      return null;
    };

    // Find header row index
    let headerRowIdx = -1;
    let colMap = {};

    for (let i = 0; i < Math.min(rows.length, 20); i++) {
      const r = rows[i].map(c => String(c || '').trim().toLowerCase());
      const hasTotal = r.some(c => c === 'total' || c === 'bayar' || c === 'subtotal');
      const hasChannelOrNo = r.some(c => c.includes('penjualan') || c.includes('channel') || c.includes('customer') || c === 'pajak');
      if (hasTotal && hasChannelOrNo) {
        headerRowIdx = i;
        r.forEach((colName, idx) => {
          if (colName === 'tanggal' || colName === 'tgl' || colName === 'date') colMap.tanggal = idx;
          else if (colName.includes('no penjualan') || colName.includes('no. penjualan') || colName.includes('no transaksi') || colName.includes('no nota') || colName === 'faktur') colMap.noPenjualan = idx;
          else if (colName === 'kode' || colName === 'code') colMap.kode = idx;
          else if (colName.includes('customer') || colName.includes('pelanggan') || colName === 'sumber') colMap.customer = idx;
          else if (colName.includes('channel') || colName === 'saluran') colMap.channel = idx;
          else if (colName === 'qty' || colName === 'jumlah' || colName === 'kuantitas') colMap.qty = idx;
          else if (colName === 'subtotal' || colName === 'sub total') colMap.subtotal = idx;
          else if (colName === 'dpp') colMap.dpp = idx;
          else if (colName === 'pajak' || colName === 'pb1' || colName === 'tax' || colName === 'ppn') colMap.pajak = idx;
          else if (colName === 'total') colMap.total = idx;
          else if (colName === 'bayar') colMap.bayar = idx;
          else if (colName.includes('sisa')) colMap.sisaBayar = idx;
        });
        break;
      }
    }

    if (headerRowIdx === -1) {
      return res.status(400).json({
        success: false,
        message: 'Format kolom header Excel/CSV tidak dikenali. Pastikan terdapat kolom Tanggal, No Penjualan, Nama Customer, Channel, Pajak, dan Total.'
      });
    }

    // Load active payment methods & sales channels for this branch to help auto-matching
    let branchPaymentMethods = [];
    let branchSalesChannels = [];
    if (!isNaN(branchId) && branchId > 0) {
      branchPaymentMethods = await query(
        `SELECT id, name, category_id, parent_id, is_taxable
         FROM payment_methods
         WHERE (branch_id = ? OR branch_id IS NULL) AND is_active = 1`,
        [branchId]
      );
      branchSalesChannels = await query(
        `SELECT id, name, category_id, is_active
         FROM sales_channels
         WHERE branch_id = ? AND status_deleted = 0 AND is_active = 1`,
        [branchId]
      );
    }

    const leafPaymentMethods = branchPaymentMethods.filter(
      pm => !branchPaymentMethods.some(child => child.parent_id === pm.id)
    );

    const normalizeKey = (s) => String(s || '').toUpperCase().replace(/[^A-Z0-9]/g, '');

    const usedPmIds = new Set();

    const matchPaymentMethod = (kode, customerName) => {
      const kNorm = normalizeKey(kode);
      const cNorm = normalizeKey(customerName);
      const availablePms = leafPaymentMethods.filter(pm => !usedPmIds.has(pm.id));

      // 1. Exact or code match on leaf payment methods
      for (const pm of availablePms) {
        const pmNorm = normalizeKey(pm.name);
        if (pmNorm === cNorm || (kNorm && pmNorm === kNorm)) {
          usedPmIds.add(pm.id);
          return pm;
        }
        if (kNorm && kNorm.length >= 4 && pmNorm.includes(kNorm)) {
          usedPmIds.add(pm.id);
          return pm;
        }
      }

      // 2. Alias / substring match
      const aliases = [];
      if (cNorm.includes('GOJEK') || cNorm.includes('GOFOOD')) aliases.push('GOFOOD', 'GOJEK');
      if (cNorm.includes('GRAB') || cNorm.includes('GRABFOOD')) aliases.push('GRABFOOD', 'GRAB');
      if (cNorm.includes('SHOPEE')) aliases.push('SHOPEEFOOD', 'SHOPEE');
      if (cNorm.includes('ADMINPESANAN') || cNorm.includes('PESANAN')) aliases.push('ADMINPESANAN', 'PESANAN');
      if (cNorm === 'CASH') aliases.push('CASH', 'TUNAI');
      if (cNorm === 'TUNAI') aliases.push('TUNAI', 'QRIS', 'EDC', 'BCA', 'CASH');

      for (const alias of aliases) {
        const found = availablePms.find(pm => normalizeKey(pm.name) === alias) ||
                      availablePms.find(pm => normalizeKey(pm.name).includes(alias));
        if (found) {
          usedPmIds.add(found.id);
          return found;
        }
      }

      // 3. Fallback substring match
      if (cNorm) {
        const subMatch = availablePms.find(pm => {
          const pmNorm = normalizeKey(pm.name);
          return pmNorm.includes(cNorm) || cNorm.includes(pmNorm);
        });
        if (subMatch) {
          usedPmIds.add(subMatch.id);
          return subMatch;
        }
      }
      return null;
    };

    const matchSalesChannel = (channelName) => {
      const chNorm = normalizeKey(channelName);
      if (!chNorm) return null;
      return (
        branchSalesChannels.find(sc => normalizeKey(sc.name) === chNorm) ||
        branchSalesChannels.find(sc => {
          const scNorm = normalizeKey(sc.name);
          return scNorm.includes(chNorm) || chNorm.includes(scNorm);
        }) ||
        null
      );
    };

    let detectedDate = null;
    let totalTransactions = 0;
    let totalQty = 0;
    let totalSubtotal = 0;
    let totalDpp = 0;
    let totalPb1 = 0;
    let totalGross = 0;

    // Group by source (Kode + Nama Customer)
    const sourceGroupsMap = new Map();
    // Group by (sourceKey + Channel)
    const channelGroupsMap = new Map();

    for (let i = headerRowIdx + 1; i < rows.length; i++) {
      const r = rows[i];
      if (!r || r.length === 0) continue;

      const rawTanggal = colMap.tanggal !== undefined ? r[colMap.tanggal] : '';
      const rawNoPenjualan = colMap.noPenjualan !== undefined ? String(r[colMap.noPenjualan] || '').trim() : '';
      const rawKode = colMap.kode !== undefined ? String(r[colMap.kode] || '').trim() : '';
      const rawCustomer = colMap.customer !== undefined ? String(r[colMap.customer] || '').trim() : '';
      const rawChannel = colMap.channel !== undefined ? String(r[colMap.channel] || '').trim() : '';

      // Skip Grand Total or summary rows
      const joinedLabels = `${rawTanggal} ${rawNoPenjualan} ${rawKode} ${rawCustomer} ${rawChannel}`.toLowerCase();
      if (joinedLabels.includes('grand total') || joinedLabels.includes('sub total') || joinedLabels.includes('total keseluruhan')) {
        continue;
      }

      const rowTotal = colMap.total !== undefined ? parsePosNumber(r[colMap.total]) : (colMap.bayar !== undefined ? parsePosNumber(r[colMap.bayar]) : 0);
      const rowSubtotal = colMap.subtotal !== undefined ? parsePosNumber(r[colMap.subtotal]) : 0;
      const rowDpp = colMap.dpp !== undefined ? parsePosNumber(r[colMap.dpp]) : 0;
      const rowQty = colMap.qty !== undefined ? parsePosNumber(r[colMap.qty]) : 0;

      let rowPajak = 0;
      if (colMap.pajak !== undefined && String(r[colMap.pajak] ?? '').trim() !== '') {
        rowPajak = parsePosNumber(r[colMap.pajak]);
      } else if (rowTotal > 0 && rowSubtotal > 0 && rowTotal >= rowSubtotal) {
        rowPajak = rowTotal - rowSubtotal;
      }

      // Skip empty non-transaction rows
      if (!rawNoPenjualan && !rawCustomer && !rawChannel && rowTotal === 0) {
        continue;
      }
      if (!rawNoPenjualan && (rawChannel.toLowerCase() === 'total' || rawCustomer.toLowerCase() === 'total')) {
        continue;
      }

      if (!detectedDate && rawTanggal) {
        detectedDate = normalizePosDate(rawTanggal);
      }

      totalTransactions += 1;
      totalQty += rowQty;
      totalSubtotal += rowSubtotal;
      totalDpp += rowDpp;
      totalPb1 += rowPajak;
      totalGross += rowTotal;

      const sourceName = rawCustomer || rawKode || 'UMUM';
      const sourceCode = rawKode || '';
      const sourceKey = `${sourceCode.toUpperCase()}__${sourceName.toUpperCase()}`;
      const sourceLabel = sourceCode && sourceCode.toUpperCase() !== sourceName.toUpperCase()
        ? `${sourceCode} - ${sourceName}`
        : sourceName;

      if (!sourceGroupsMap.has(sourceKey)) {
        const matchedPm = matchPaymentMethod(sourceCode, sourceName);
        sourceGroupsMap.set(sourceKey, {
          source_key: sourceKey,
          pos_source_code: sourceCode,
          pos_source_name: sourceName,
          pos_source_label: sourceLabel,
          payment_method_id: matchedPm ? matchedPm.id : 0,
          payment_method_name: matchedPm ? matchedPm.name : '',
          is_taxable: matchedPm ? Boolean(matchedPm.is_taxable) : rowPajak > 0,
          tx_count: 0,
          qty: 0,
          amount_gross: 0,
          amount_subtotal: 0,
          amount_dpp: 0,
          pb1_amount: 0
        });
      }

      const srcGroup = sourceGroupsMap.get(sourceKey);
      srcGroup.tx_count += 1;
      srcGroup.qty += rowQty;
      srcGroup.amount_gross += rowTotal;
      srcGroup.amount_subtotal += rowSubtotal;
      srcGroup.amount_dpp += rowDpp;
      srcGroup.pb1_amount += rowPajak;
      if (rowPajak > 0) {
        srcGroup.is_taxable = true;
      }

      const channelName = rawChannel || sourceName || 'LAINNYA';
      const channelKey = `${sourceKey}:::${channelName.toUpperCase()}`;

      if (!channelGroupsMap.has(channelKey)) {
        const matchedSc = matchSalesChannel(channelName);
        channelGroupsMap.set(channelKey, {
          source_key: sourceKey,
          pos_source_label: sourceLabel,
          pos_channel_name: channelName,
          sales_channel_id: matchedSc ? matchedSc.id : 0,
          sales_channel_name: matchedSc ? matchedSc.name : '',
          tx_count: 0,
          qty: 0,
          amount_gross: 0,
          amount_subtotal: 0,
          pb1_amount: 0
        });
      }

      const chGroup = channelGroupsMap.get(channelKey);
      chGroup.tx_count += 1;
      chGroup.qty += rowQty;
      chGroup.amount_gross += rowTotal;
      chGroup.amount_subtotal += rowSubtotal;
      chGroup.pb1_amount += rowPajak;
    }

    if (totalTransactions === 0) {
      return res.status(400).json({
        success: false,
        message: 'Tidak ada baris transaksi valid yang ditemukan dalam file'
      });
    }

    const incomeDetails = Array.from(sourceGroupsMap.values()).map((src, idx) => ({
      income_detail_index: idx,
      source_key: src.source_key,
      pos_source_code: src.pos_source_code,
      pos_source_name: src.pos_source_name,
      pos_source_label: src.pos_source_label,
      payment_method_id: src.payment_method_id,
      payment_method_name: src.payment_method_name,
      is_taxable: src.is_taxable,
      tx_count: src.tx_count,
      qty: src.qty,
      amount_app: Math.round(src.amount_gross),
      amount_cashier: Math.round(src.amount_gross),
      pb1_amount: Math.round(src.pb1_amount),
      amount_net: Math.round(src.amount_gross - src.pb1_amount)
    }));

    const sourceIndexByKey = new Map(incomeDetails.map(d => [d.source_key, d.income_detail_index]));

    const salesChannelDetails = Array.from(channelGroupsMap.values()).map(ch => {
      const srcIdx = sourceIndexByKey.get(ch.source_key) ?? 0;
      const parentSrc = incomeDetails[srcIdx];
      return {
        income_detail_index: srcIdx,
        payment_method_id: parentSrc ? parentSrc.payment_method_id : 0,
        payment_method_name: parentSrc ? (parentSrc.payment_method_name || parentSrc.pos_source_label) : ch.pos_source_label,
        payment_method_is_taxable: parentSrc ? parentSrc.is_taxable : ch.pb1_amount > 0,
        pos_source_label: ch.pos_source_label,
        pos_channel_name: ch.pos_channel_name,
        sales_channel_id: ch.sales_channel_id,
        sales_channel_name: ch.sales_channel_name,
        tx_count: ch.tx_count,
        qty: ch.qty,
        amount: Math.round(ch.amount_gross),
        pb1_amount: Math.round(ch.pb1_amount),
        net_amount: Math.round(ch.amount_gross - ch.pb1_amount)
      };
    });

    const finalGross = Math.round(totalGross);
    const finalPb1 = Math.round(totalPb1);
    const finalNet = Math.round(finalGross - finalPb1);
    const finalApc = totalTransactions > 0 ? Math.round(finalNet / totalTransactions) : 0;

    return res.json({
      success: true,
      message: `Berhasil membaca ${totalTransactions} transaksi dari file POS`,
      data: {
        transaction_date: detectedDate,
        total_customer: totalTransactions,
        total_qty: Math.round(totalQty),
        amount_gross: finalGross,
        amount_subtotal: Math.round(totalSubtotal),
        amount_dpp: Math.round(totalDpp),
        pb1_amount: finalPb1,
        amount_net: finalNet,
        apc: finalApc,
        income_details: incomeDetails,
        sales_channel_details: salesChannelDetails
      }
    });
  } catch (error) {
    next(error);
  }
};

const exportExpenseReportExcel = async (req, res, next) => {
  try {
    const ExcelJS = require('exceljs');
    const {
      branchName = 'Cabang',
      periodLabel = '',
      isGroupMode = false,
      filters = {},
      transactions = [],
      categories = []
    } = req.body || {};

    const workbook = new ExcelJS.Workbook();
    workbook.creator = 'VerKas';
    workbook.created = new Date();

    // --- SHEET 1: Rincian Transaksi ---
    const wsTrx = workbook.addWorksheet('Rincian Transaksi');
    const colCount = isGroupMode ? 9 : 8;

    wsTrx.mergeCells(1, 1, 1, colCount);
    const titleCell = wsTrx.getCell(1, 1);
    titleCell.value = 'LAPORAN PENGELUARAN';
    titleCell.font = { bold: true, size: 14, color: { argb: 'FF1E293B' } };

    wsTrx.mergeCells(2, 1, 2, colCount);
    wsTrx.getCell(2, 1).value = `Buku Kas / Grup: ${branchName}  |  Periode: ${periodLabel || '-'}`;
    wsTrx.getCell(2, 1).font = { size: 10, color: { argb: 'FF475569' } };

    const activeFilterParts = [];
    if (filters.category) activeFilterParts.push(`Kategori: ${filters.category}`);
    if (filters.product) activeFilterParts.push(`Rincian: ${filters.product}`);
    if (filters.searchQuery) activeFilterParts.push(`Cari: "${filters.searchQuery}"`);
    activeFilterParts.push(`Urutan: ${filters.sortOrder === 'terlama' ? 'Terlama' : 'Terbaru'}`);

    wsTrx.mergeCells(3, 1, 3, colCount);
    wsTrx.getCell(3, 1).value = `Filter Aktif: ${activeFilterParts.join('  •  ')}`;
    wsTrx.getCell(3, 1).font = { size: 10, italic: true, color: { argb: 'FF64748B' } };

    const headers = isGroupMode
      ? ['No', 'Tanggal', 'Waktu', 'Buku Kas', 'Kategori', 'Rincian Item', 'Catatan', 'Pembuat', 'Nominal (Rp)']
      : ['No', 'Tanggal', 'Waktu', 'Kategori', 'Rincian Item', 'Catatan', 'Pembuat', 'Nominal (Rp)'];

    const headerRow = wsTrx.getRow(5);
    headers.forEach((h, idx) => {
      const cell = headerRow.getCell(idx + 1);
      cell.value = h;
      cell.font = { bold: true, size: 10, color: { argb: 'FFFFFFFF' } };
      cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF4F46E5' } };
      cell.alignment = { vertical: 'middle', horizontal: idx === headers.length - 1 ? 'right' : (idx === 0 ? 'center' : 'left') };
      cell.border = {
        top: { style: 'thin', color: { argb: 'FFE2E8F0' } },
        bottom: { style: 'thin', color: { argb: 'FFE2E8F0' } }
      };
    });
    headerRow.height = 24;

    const getRpNumFmt = (val) => {
      const hasDecimals = Math.abs(Number(val || 0) % 1) > 0.0001;
      return hasDecimals
        ? '_("Rp"* #,##0.00_);_("Rp"* -#,##0.00_);_("Rp"* "-"??_);_(@_)'
        : '_("Rp"* #,##0_);_("Rp"* -#,##0_);_("Rp"* "-"??_);_(@_)';
    };

    let totalNominal = 0;
    transactions.forEach((tx, idx) => {
      const dt = tx.transaction_date ? new Date(tx.transaction_date) : null;
      const dateStr = dt && !isNaN(dt.getTime())
        ? dt.toLocaleDateString('id-ID', { day: '2-digit', month: 'short', year: 'numeric' })
        : '-';
      const timeStr = dt && !isNaN(dt.getTime())
        ? `${String(dt.getHours()).padStart(2, '0')}.${String(dt.getMinutes()).padStart(2, '0')} WIB`
        : '-';
      const amountNum = Number(tx.amount || 0);
      totalNominal += amountNum;

      const rowValues = isGroupMode
        ? [idx + 1, dateStr, timeStr, tx.branch_name || '-', tx.category_name || 'Tanpa Kategori', tx.product_detail || '-', tx.note || '-', tx.user_name || '-', amountNum]
        : [idx + 1, dateStr, timeStr, tx.category_name || 'Tanpa Kategori', tx.product_detail || '-', tx.note || '-', tx.user_name || '-', amountNum];

      const row = wsTrx.getRow(6 + idx);
      rowValues.forEach((val, cIdx) => {
        const cell = row.getCell(cIdx + 1);
        cell.value = val;
        cell.font = { size: 10, color: { argb: 'FF1E293B' } };
        if (cIdx === 0) cell.alignment = { horizontal: 'center', vertical: 'middle' };
        else if (cIdx === rowValues.length - 1) {
          cell.alignment = { vertical: 'middle' };
          cell.numFmt = getRpNumFmt(amountNum);
          cell.font = { size: 10, bold: true, color: { argb: 'FFBE123C' } };
        } else {
          cell.alignment = { horizontal: 'left', vertical: 'middle', wrapText: true };
        }
        cell.border = { bottom: { style: 'thin', color: { argb: 'FFF1F5F9' } } };
      });
    });

    const totalRowIdx = 6 + transactions.length;
    const totalRow = wsTrx.getRow(totalRowIdx);
    wsTrx.mergeCells(totalRowIdx, 1, totalRowIdx, colCount - 1);
    totalRow.getCell(1).value = `TOTAL PENGELUARAN (${transactions.length} Transaksi)`;
    totalRow.getCell(1).font = { bold: true, size: 10, color: { argb: 'FF881337' } };
    totalRow.getCell(1).alignment = { horizontal: 'right', vertical: 'middle' };
    const totalValCell = totalRow.getCell(colCount);
    totalValCell.value = totalNominal;
    totalValCell.numFmt = getRpNumFmt(totalNominal);
    totalValCell.font = { bold: true, size: 11, color: { argb: 'FF881337' } };
    totalValCell.alignment = { vertical: 'middle' };
    for (let c = 1; c <= colCount; c++) {
      totalRow.getCell(c).fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFFFF1F2' } };
      totalRow.getCell(c).border = {
        top: { style: 'medium', color: { argb: 'FFFDA4AF' } },
        bottom: { style: 'medium', color: { argb: 'FFFDA4AF' } }
      };
    }
    totalRow.height = 24;

    const widths = isGroupMode
      ? [6, 15, 12, 18, 22, 28, 38, 18, 18]
      : [6, 15, 12, 22, 28, 38, 18, 18];
    widths.forEach((w, i) => {
      wsTrx.getColumn(i + 1).width = w;
    });

    // --- SHEET 2: Ringkasan Kategori ---
    const wsCat = workbook.addWorksheet('Ringkasan Kategori');
    wsCat.mergeCells(1, 1, 1, 5);
    wsCat.getCell(1, 1).value = 'RINGKASAN PENGELUARAN PER KATEGORI';
    wsCat.getCell(1, 1).font = { bold: true, size: 13, color: { argb: 'FF1E293B' } };
    wsCat.mergeCells(2, 1, 2, 5);
    wsCat.getCell(2, 1).value = `${branchName}  |  Periode: ${periodLabel || '-'}`;
    wsCat.getCell(2, 1).font = { size: 10, color: { argb: 'FF475569' } };

    const catHeaders = ['No', 'Kategori / Rincian', 'Transaksi', 'Nominal (Rp)', 'Persentase (%)'];
    const catHeaderRow = wsCat.getRow(4);
    catHeaders.forEach((h, idx) => {
      const cell = catHeaderRow.getCell(idx + 1);
      cell.value = h;
      cell.font = { bold: true, size: 10, color: { argb: 'FFFFFFFF' } };
      cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFBE123C' } };
      cell.alignment = { vertical: 'middle', horizontal: idx >= 3 ? 'right' : (idx === 0 || idx === 2 ? 'center' : 'left') };
    });
    catHeaderRow.height = 22;

    let rIdx = 5;
    categories.forEach((cat, idx) => {
      const row = wsCat.getRow(rIdx++);
      row.getCell(1).value = idx + 1;
      row.getCell(1).alignment = { horizontal: 'center' };
      row.getCell(2).value = cat.categoryName || '-';
      row.getCell(3).value = `${cat.count || 0} Trx`;
      row.getCell(3).alignment = { horizontal: 'center' };
      row.getCell(4).value = Number(cat.total || 0);
      row.getCell(4).numFmt = getRpNumFmt(cat.total);
      row.getCell(4).alignment = { vertical: 'middle' };
      row.getCell(5).value = `${Number(cat.percentage || 0).toFixed(1)}%`;
      row.getCell(5).alignment = { horizontal: 'right' };
      for (let c = 1; c <= 5; c++) {
        row.getCell(c).font = { bold: true, size: 10, color: { argb: 'FF1E293B' } };
        row.getCell(c).fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFF8FAFC' } };
      }

      (cat.items || []).forEach((sub) => {
        const subRow = wsCat.getRow(rIdx++);
        subRow.getCell(1).value = '•';
        subRow.getCell(1).alignment = { horizontal: 'center' };
        subRow.getCell(2).value = `   ↳ ${sub.productName || '-'}`;
        subRow.getCell(3).value = `${sub.count || 0} Trx`;
        subRow.getCell(3).alignment = { horizontal: 'center' };
        subRow.getCell(4).value = Number(sub.total || 0);
        subRow.getCell(4).numFmt = getRpNumFmt(sub.total);
        subRow.getCell(4).alignment = { vertical: 'middle' };
        subRow.getCell(5).value = `${Number(sub.percentageOfCategory || 0).toFixed(1)}%`;
        subRow.getCell(5).alignment = { horizontal: 'right' };
        for (let c = 1; c <= 5; c++) {
          subRow.getCell(c).font = { size: 9.5, color: { argb: 'FF475569' } };
        }
      });
    });

    [6, 42, 14, 20, 16].forEach((w, i) => {
      wsCat.getColumn(i + 1).width = w;
    });

    const buffer = await workbook.xlsx.writeBuffer();
    const safeName = String(branchName || 'Laporan').replace(/[^a-zA-Z0-9_-]/g, '_');
    const safePeriod = String(periodLabel || 'Periode').replace(/[^a-zA-Z0-9_-]/g, '_');
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.setHeader('Content-Disposition', `attachment; filename="Laporan_Pengeluaran_${safeName}_${safePeriod}.xlsx"`);
    res.send(Buffer.from(buffer));
  } catch (error) {
    next(error);
  }
};

module.exports = {
  getAll,
  getSummary,
  getSavingsSummary,
  getById,
  create,
  update,
  softDelete,
  restore,
  hardDelete,
  requestEdit,
  approveEdit,
  rejectEdit,
  requestDelete,
  approveDelete,
  rejectDelete,
  getEditRequests,
  getHistory,
  createRepayment,
  updateRepayment,
  deleteRepayment,
  createRefund,
  updateRefund,
  deleteRefund,
  parsePosFile,
  exportExpenseReportExcel
};


