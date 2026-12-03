const MitraPiutang = require('../models/MitraPiutang');
const LogService = require('../services/logService');
const Branch = require('../models/Branch');

// Get all mitra piutang
const getAll = async (req, res, next) => {
  try {
    const { include_deleted = false, startDate, endDate, group_name, branch_ids } = req.query;

    let validBranchId;
    let targetBranchIds = null;

    if (group_name || branch_ids) {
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
          data: { mitra_piutang: [] }
        });
      }
    } else {
      const branchId = req.branchId || req.headers['x-branch-id'];

      if (!branchId) {
        return res.status(400).json({
          success: false,
          message: 'Branch ID is required. Please provide X-Branch-Id header.'
        });
      }

      validBranchId = parseInt(branchId, 10);
      // Verify branch access
      const hasAccess = await Branch.userHasAccess(req.userId, validBranchId, req.user.role);
      if (!hasAccess) {
        return res.status(403).json({
          success: false,
          message: 'No access to this branch'
        });
      }
    }

    const mitraPiutang = await MitraPiutang.findAll({
      branchId: validBranchId,
      branchIds: targetBranchIds,
      includeDeleted: include_deleted === 'true',
      startDate,
      endDate
    });

    res.json({
      success: true,
      data: { mitra_piutang: mitraPiutang }
    });
  } catch (error) {
    next(error);
  }
};

// Get mitra piutang by ID
const getById = async (req, res, next) => {
  try {
    const { id } = req.params;
    const branchId = req.branchId || req.headers['x-branch-id'];

    if (!branchId) {
      return res.status(400).json({
        success: false,
        message: 'Branch ID is required. Please provide X-Branch-Id header.'
      });
    }

    // Verify branch access
    const hasAccess = await Branch.userHasAccess(req.userId, parseInt(branchId), req.user.role);
    if (!hasAccess) {
      return res.status(403).json({
        success: false,
        message: 'No access to this branch'
      });
    }

    const mitraPiutang = await MitraPiutang.findById(parseInt(id), parseInt(branchId));

    if (!mitraPiutang) {
      return res.status(404).json({
        success: false,
        message: 'Mitra Piutang not found'
      });
    }

    res.json({
      success: true,
      data: { mitra_piutang: mitraPiutang }
    });
  } catch (error) {
    next(error);
  }
};

// Create mitra piutang
const create = async (req, res, next) => {
  try {
    const { nama, initial_balance, initial_balance_date, initial_balance_note } = req.body;
    const branchId = req.branchId || req.headers['x-branch-id'];

    if (!branchId) {
      return res.status(400).json({
        success: false,
        message: 'Branch ID is required. Please provide X-Branch-Id header.'
      });
    }

    if (!nama || !nama.trim()) {
      return res.status(400).json({
        success: false,
        message: 'Nama is required'
      });
    }

    // Verify branch access
    const hasAccess = await Branch.userHasAccess(req.userId, parseInt(branchId), req.user.role);
    if (!hasAccess) {
      return res.status(403).json({
        success: false,
        message: 'No access to this branch'
      });
    }

    const mitraPiutang = await MitraPiutang.create({
      branchId: parseInt(branchId),
      nama: nama.trim(),
      createdBy: req.userId,
      initialBalance: initial_balance,
      initialBalanceDate: initial_balance_date,
      initialBalanceNote: initial_balance_note
    });

    // Log activity
    LogService.logActivity({
      userId: req.userId,
      action: 'create_mitra_piutang',
      entityType: 'mitra_piutang',
      entityId: mitraPiutang.id,
      branchId: parseInt(branchId),
      newValues: {
        nama: mitraPiutang.nama,
        initial_balance: mitraPiutang.initial_balance
      },
      ipAddress: req.ip,
      userAgent: req.get('user-agent'),
      requestMethod: req.method,
      requestPath: req.path,
    });

    res.status(201).json({
      success: true,
      message: 'Mitra Piutang created successfully',
      data: { mitra_piutang: mitraPiutang }
    });
  } catch (error) {
    next(error);
  }
};

// Update mitra piutang
const update = async (req, res, next) => {
  try {
    const { id } = req.params;
    const { nama, initial_balance, initial_balance_date, initial_balance_note } = req.body;
    const branchId = req.branchId || req.headers['x-branch-id'];

    if (!branchId) {
      return res.status(400).json({
        success: false,
        message: 'Branch ID is required. Please provide X-Branch-Id header.'
      });
    }

    // Verify branch access
    const hasAccess = await Branch.userHasAccess(req.userId, parseInt(branchId), req.user.role);
    if (!hasAccess) {
      return res.status(403).json({
        success: false,
        message: 'No access to this branch'
      });
    }

    const existing = await MitraPiutang.findById(parseInt(id), parseInt(branchId));
    if (!existing) {
      return res.status(404).json({
        success: false,
        message: 'Mitra Piutang not found'
      });
    }

    const mitraPiutang = await MitraPiutang.update(parseInt(id), parseInt(branchId), {
      nama: nama ? nama.trim() : undefined,
      initialBalance: initial_balance,
      initialBalanceDate: initial_balance_date,
      initialBalanceNote: initial_balance_note
    });

    // Log activity
    LogService.logActivity({
      userId: req.userId,
      action: 'update_mitra_piutang',
      entityType: 'mitra_piutang',
      entityId: mitraPiutang.id,
      branchId: parseInt(branchId),
      oldValues: {
        nama: existing.nama,
        initial_balance: existing.initial_balance
      },
      newValues: {
        nama: mitraPiutang.nama,
        initial_balance: mitraPiutang.initial_balance
      },
      ipAddress: req.ip,
      userAgent: req.get('user-agent'),
      requestMethod: req.method,
      requestPath: req.path,
    });

    res.json({
      success: true,
      message: 'Mitra Piutang updated successfully',
      data: { mitra_piutang: mitraPiutang }
    });
  } catch (error) {
    next(error);
  }
};

// Delete mitra piutang (soft delete)
const deleteMitraPiutang = async (req, res, next) => {
  try {
    const { id } = req.params;
    const branchId = req.branchId || req.headers['x-branch-id'];

    if (!branchId) {
      return res.status(400).json({
        success: false,
        message: 'Branch ID is required. Please provide X-Branch-Id header.'
      });
    }

    // Verify branch access
    const hasAccess = await Branch.userHasAccess(req.userId, parseInt(branchId), req.user.role);
    if (!hasAccess) {
      return res.status(403).json({
        success: false,
        message: 'No access to this branch'
      });
    }

    const existing = await MitraPiutang.findById(parseInt(id), parseInt(branchId));
    if (!existing) {
      return res.status(404).json({
        success: false,
        message: 'Mitra Piutang not found'
      });
    }

    await MitraPiutang.delete(parseInt(id), parseInt(branchId));

    // Log activity
    LogService.logActivity({
      userId: req.userId,
      action: 'delete_mitra_piutang',
      entityType: 'mitra_piutang',
      entityId: parseInt(id),
      branchId: parseInt(branchId),
      oldValues: {
        nama: existing.nama
      },
      ipAddress: req.ip,
      userAgent: req.get('user-agent'),
      requestMethod: req.method,
      requestPath: req.path,
    });

    res.json({
      success: true,
      message: 'Mitra Piutang deleted successfully'
    });
  } catch (error) {
    next(error);
  }
};

// Restore mitra piutang
const restore = async (req, res, next) => {
  try {
    const { id } = req.params;
    const branchId = req.branchId || req.headers['x-branch-id'];

    if (!branchId) {
      return res.status(400).json({
        success: false,
        message: 'Branch ID is required. Please provide X-Branch-Id header.'
      });
    }

    // Verify branch access
    const hasAccess = await Branch.userHasAccess(req.userId, parseInt(branchId), req.user.role);
    if (!hasAccess) {
      return res.status(403).json({
        success: false,
        message: 'No access to this branch'
      });
    }

    const mitraPiutang = await MitraPiutang.restore(parseInt(id), parseInt(branchId));

    if (!mitraPiutang) {
      return res.status(404).json({
        success: false,
        message: 'Mitra Piutang not found'
      });
    }

    // Log activity
    LogService.logActivity({
      userId: req.userId,
      action: 'restore_mitra_piutang',
      entityType: 'mitra_piutang',
      entityId: mitraPiutang.id,
      branchId: parseInt(branchId),
      newValues: {
        nama: mitraPiutang.nama
      },
      ipAddress: req.ip,
      userAgent: req.get('user-agent'),
      requestMethod: req.method,
      requestPath: req.path,
    });

    res.json({
      success: true,
      message: 'Mitra Piutang restored successfully',
      data: { mitra_piutang: mitraPiutang }
    });
  } catch (error) {
    next(error);
  }
};

// Bulk / Lump-sum Repayment for Mitra Piutang (FIFO or Manual Allocation)
const bulkRepayment = async (req, res, next) => {
  const { transaction: dbTransaction } = require('../config/database');
  try {
    const { id } = req.params;
    const { amount, date, bank_account_id, note, lampiran, manual_allocations, is_writeoff } = req.body;
    const branchId = req.branchId || req.headers['x-branch-id'];
    const isWriteoff = is_writeoff === true || is_writeoff === 'true' || is_writeoff === 1 || is_writeoff === '1';

    if (!branchId) {
      return res.status(400).json({
        success: false,
        message: 'Branch ID is required. Please provide X-Branch-Id header.'
      });
    }

    const repaymentAmount = parseFloat(amount);
    if (!repaymentAmount || repaymentAmount <= 0) {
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

    const paymentDate = date || new Date().toISOString().split('T')[0];

    // Verify branch access
    const hasAccess = await Branch.userHasAccess(req.userId, parseInt(branchId), req.user.role);
    if (!hasAccess) {
      return res.status(403).json({
        success: false,
        message: 'No access to this branch'
      });
    }

    const mitraId = parseInt(id);
    const existingMitra = await MitraPiutang.findById(mitraId, parseInt(branchId));
    if (!existingMitra) {
      return res.status(404).json({
        success: false,
        message: 'Mitra Piutang not found'
      });
    }

    const currentTotalPiutang = parseFloat(existingMitra.total_piutang || 0);
    if (repaymentAmount > currentTotalPiutang) {
      return res.status(400).json({
        success: false,
        message: `Nominal pelunasan (Rp ${repaymentAmount.toLocaleString('id-ID')}) melebihi total piutang mitra (Rp ${currentTotalPiutang.toLocaleString('id-ID')})`
      });
    }

    let lampiranValue = null;
    if (lampiran) {
      lampiranValue = Array.isArray(lampiran) ? JSON.stringify(lampiran) : lampiran;
    }

    const bulkRepaymentId = `BLK-${Date.now()}-${Math.random().toString(36).substring(2, 7)}`;
    const allocations = [];
    const paidFactor = isWriteoff ? 0 : 1;

    await dbTransaction(async (conn) => {
      // Lock mitra_piutang row for initial_balance consistency
      const [mitraRows] = await conn.execute(
        `SELECT id, initial_balance, initial_balance_paid, initial_balance_date
         FROM mitra_piutang
         WHERE id = ? AND branch_id = ? AND deleted_at IS NULL
         FOR UPDATE`,
        [mitraId, parseInt(branchId)]
      );
      const lockedMitra = mitraRows[0];
      if (!lockedMitra) {
        const err = new Error('Mitra Piutang not found');
        err.statusCode = 404;
        throw err;
      }

      let remainingToAllocate = repaymentAmount;

      // Ambil daftar piutang transaksi (FIFO: tanggal paling lama -> ID paling lama)
      const [debtRows] = await conn.execute(
        `SELECT t.id as transaction_id, t.branch_id, DATE_FORMAT(t.transaction_date, '%Y-%m-%d') as tx_date_str, t.transaction_date, t.note as transaction_note,
                t.remaining_debt as trans_remaining, t.paid_amount as trans_paid,
                tmd.id as tmd_id, tmd.remaining_debt as tmd_remaining, tmd.paid_amount as tmd_paid
         FROM transactions t
         LEFT JOIN transaction_mitra_details tmd ON tmd.transaction_id = t.id AND tmd.mitra_piutang_id = ?
         WHERE (t.mitra_piutang_id = ? OR tmd.mitra_piutang_id = ?)
           AND t.branch_id = ?
           AND t.status_deleted = false
           AND (t.is_draft = false OR t.is_draft IS NULL)
           AND (
             (tmd.id IS NOT NULL AND tmd.remaining_debt > 0)
             OR (tmd.id IS NULL AND NOT EXISTS (SELECT 1 FROM transaction_mitra_details WHERE transaction_id = t.id) AND t.remaining_debt > 0)
           )
         ORDER BY DATE(t.transaction_date) ASC, t.created_at ASC, t.id ASC
         FOR UPDATE`,
        [mitraId, mitraId, mitraId, parseInt(branchId)]
      );

      // Gabungkan Saldo Awal (jika ada) & Transaksi Piutang berdasarkan urutan tanggal terlama (FIFO murni)
      const initialBalance = parseFloat(lockedMitra.initial_balance || 0);
      const initialBalancePaid = parseFloat(lockedMitra.initial_balance_paid || 0);
      const remainingInitial = Math.max(0, initialBalance - initialBalancePaid);
      const initDateStr = lockedMitra.initial_balance_date
        ? (typeof lockedMitra.initial_balance_date === 'string'
            ? lockedMitra.initial_balance_date.split('T')[0]
            : new Date(lockedMitra.initial_balance_date).toISOString().split('T')[0])
        : '0000-01-01';

      const fifoQueue = [];
      if (remainingInitial > 0) {
        fifoQueue.push({
          itemType: 'initial_balance',
          sortDate: initDateStr,
          sortId: 0,
          remaining: remainingInitial
        });
      }

      for (const row of debtRows) {
        const isMultiMitra = !!row.tmd_id;
        const currentDebt = isMultiMitra ? parseFloat(row.tmd_remaining) : parseFloat(row.trans_remaining);
        if (currentDebt > 0) {
          fifoQueue.push({
            itemType: 'transaction',
            sortDate: row.tx_date_str || '9999-12-31',
            sortId: row.transaction_id,
            remaining: currentDebt,
            row
          });
        }
      }

      const lockedTotalPiutang = fifoQueue.reduce((sum, item) => sum + item.remaining, 0);
      if (repaymentAmount > lockedTotalPiutang) {
        const err = new Error(
          `Nominal ${isWriteoff ? 'pemutihan' : 'pelunasan'} (Rp ${repaymentAmount.toLocaleString('id-ID')}) melebihi total piutang mitra (Rp ${lockedTotalPiutang.toLocaleString('id-ID')})`
        );
        err.statusCode = 400;
        throw err;
      }

      fifoQueue.sort((a, b) => {
        if (a.sortDate !== b.sortDate) return a.sortDate.localeCompare(b.sortDate);
        return a.sortId - b.sortId;
      });

      for (const item of fifoQueue) {
        if (remainingToAllocate <= 0) break;

        if (item.itemType === 'initial_balance') {
          const allocInit = Math.min(remainingToAllocate, item.remaining);
          await conn.execute(
            `UPDATE mitra_piutang 
             SET initial_balance_paid = initial_balance_paid + ?, updated_at = CURRENT_TIMESTAMP
             WHERE id = ? AND branch_id = ?`,
            [allocInit, mitraId, parseInt(branchId)]
          );

          await conn.execute(
            `INSERT INTO transaction_repayments (transaction_id, mitra_piutang_id, user_id, amount, payment_date, note, lampiran, bulk_repayment_id, is_writeoff)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            [
              null,
              mitraId,
              req.userId,
              allocInit,
              paymentDate,
              note || `${isWriteoff ? 'Pemutihan' : 'Pelunasan'} Saldo Awal: ${existingMitra.nama}`,
              lampiranValue,
              bulkRepaymentId,
              isWriteoff ? 1 : 0
            ]
          );

          remainingToAllocate -= allocInit;
          allocations.push({
            type: 'initial_balance',
            allocated_amount: allocInit
          });
        } else {
          const row = item.row;
          const isMultiMitra = !!row.tmd_id;
          const alloc = Math.min(remainingToAllocate, item.remaining);
          const paidAlloc = alloc * paidFactor;

          if (isMultiMitra) {
            await conn.execute(
              `UPDATE transaction_mitra_details 
               SET paid_amount = paid_amount + ?, remaining_debt = GREATEST(0, remaining_debt - ?) 
               WHERE id = ?`,
              [paidAlloc, alloc, row.tmd_id]
            );
          }

          await conn.execute(
            `UPDATE transactions 
             SET paid_amount = paid_amount + ?, remaining_debt = GREATEST(0, remaining_debt - ?) 
             WHERE id = ?`,
            [paidAlloc, alloc, row.transaction_id]
          );

          await conn.execute(
            `INSERT INTO transaction_repayments (transaction_id, mitra_piutang_id, transaction_mitra_detail_id, user_id, amount, payment_date, note, lampiran, bulk_repayment_id, is_writeoff)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            [
              row.transaction_id,
              mitraId,
              row.tmd_id || null,
              req.userId,
              alloc,
              paymentDate,
              note || `${isWriteoff ? 'Pemutihan' : 'Pelunasan'} Piutang: ${existingMitra.nama} (Ref: #${row.transaction_id})`,
              lampiranValue,
              bulkRepaymentId,
              isWriteoff ? 1 : 0
            ]
          );

          remainingToAllocate -= alloc;
          allocations.push({
            type: 'transaction',
            transaction_id: row.transaction_id,
            allocated_amount: alloc
          });
        }
      }

      // 3. Create notification / cash record in transactions ONLY for actual cash repayments (NOT write-offs)
      if (!isWriteoff) {
        const repaymentNote = note || `Pelunasan Piutang Gelondongan: ${existingMitra.nama}`;
        const [incResult] = await conn.execute(
          `INSERT INTO transactions (user_id, branch_id, type, amount, note, transaction_date, lampiran, is_umum, is_debt_payment, paid_amount, remaining_debt, status_deleted, category_id, bank_account_id)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1, ?, 0, false, NULL, ?)`,
          [req.userId, parseInt(branchId), 'income', repaymentAmount, repaymentNote, paymentDate, lampiranValue, true, repaymentAmount, bank_account_id ? parseInt(bank_account_id) : null]
        );

        if (incResult?.insertId) {
          await conn.execute(
            `UPDATE transaction_repayments SET income_transaction_id = ? WHERE bulk_repayment_id = ?`,
            [incResult.insertId, bulkRepaymentId]
          );
        }
      }
    });

    // Log activity
    LogService.logActivity({
      userId: req.userId,
      branchId: parseInt(branchId),
      action: isWriteoff ? 'Pemutihan Piutang Gelondongan' : 'Pelunasan Gelondongan',
      entityType: 'MitraPiutang',
      entityId: mitraId,
      metadata: {
        description: `Mencatat ${isWriteoff ? 'pemutihan piutang' : 'pelunasan gelondongan'} Rp ${repaymentAmount.toLocaleString('id-ID')} untuk mitra ${existingMitra.nama}`,
        bulk_repayment_id: bulkRepaymentId,
        is_writeoff: isWriteoff,
        allocations_count: allocations.length
      }
    });

    const updatedMitra = await MitraPiutang.findById(mitraId, parseInt(branchId));

    res.status(201).json({
      success: true,
      message: `${isWriteoff ? 'Pemutihan piutang' : 'Pelunasan gelondongan'} sebesar Rp ${repaymentAmount.toLocaleString('id-ID')} berhasil dicatat`,
      data: {
        mitra_piutang: updatedMitra,
        bulk_repayment_id: bulkRepaymentId,
        is_writeoff: isWriteoff,
        allocations
      }
    });
  } catch (error) {
    if (error.statusCode) {
      return res.status(error.statusCode).json({ success: false, message: error.message });
    }
    console.error('=== BULK REPAYMENT ERROR ===', error);
    next(error);
  }
};

module.exports = {
  getAll,
  getById,
  create,
  update,
  delete: deleteMitraPiutang,
  restore,
  bulkRepayment
};

