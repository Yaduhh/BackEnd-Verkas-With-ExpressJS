const axios = require('axios');
const CashierReport = require('../models/CashierReport');
const Branch = require('../models/Branch');
const LockedPeriod = require('../models/LockedPeriod');
const { query } = require('../config/database');
const { parseOrderExcelPreview, buildOrderExcelTemplate } = require('../services/cashierOrderExcelService');
const { buildCashierReportExcelBuffer } = require('../services/cashierReportExportExcelService');
const { buildCashierReportImageBuffer } = require('../services/cashierReportExportImageService');
const cashierRealtime = require('../services/cashierRealtimeService');

const REVIEWER_ROLES = new Set(['admin', 'owner', 'co-owner', 'master']);
const TOP_ROLES = new Set(['owner', 'co-owner', 'master']);
const AR_ADMIN_DIVISIONS = new Set(['ar', 'ar_ap']);

/**
 * Only Master, Owner, Co-Owner, or Admin with division AR / AR & AP
 * may perform cashier report verification checklists and manage refund items.
 */
function hasArCashierAccess(user) {
  if (!user) return false;
  if (TOP_ROLES.has(user.role)) return true;
  if (user.role === 'admin') {
    const division = String(user.admin_division || 'general').trim().toLowerCase();
    return AR_ADMIN_DIVISIONS.has(division);
  }
  return false;
}

function resolveBranchId(req) {
  const raw = req.query.branch_id || req.body?.branch_id || req.branchId || req.headers['x-branch-id'];
  const parsed = parseInt(raw, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : null;
}

/**
 * Enforce monthly period lock (all roles) and admin per-date lock (kasir role).
 */
async function ensurePeriodAndDateUnlocked(req, res, branchId, dateOnly, actionLabel = 'mengubah data') {
  const [yStr, mStr] = dateOnly.split('-');
  const isLocked = await LockedPeriod.isLocked(branchId, parseInt(mStr, 10), parseInt(yStr, 10));
  if (isLocked) {
    res.status(403).json({
      success: false,
      message: 'Pembukuan untuk periode tanggal ini sudah dikunci.'
    });
    return false;
  }

  if (String(req.user?.role || '').toLowerCase() === 'kasir') {
    const dateLock = await CashierReport.isDateLocked(branchId, dateOnly);
    if (dateLock.is_locked) {
      res.status(403).json({
        success: false,
        message: `Laporan tanggal ini telah dikunci dan tidak dapat digunakan untuk ${actionLabel}.`
      });
      return false;
    }
  }

  return true;
}

async function authorizePiutangItemAction(req, res, { mode = 'edit' } = {}) {
  if (!REVIEWER_ROLES.has(req.user.role)) {
    res.status(403).json({
      success: false,
      message: 'Hanya Admin, Co-Owner, Owner, atau Master yang dapat mengelola Piutang Mitra.'
    });
    return null;
  }

  if (req.user.role === 'admin') {
    if (mode === 'delete' && req.user.can_delete === false) {
      res.status(403).json({
        success: false,
        message: 'Akses Ditolak: Akun Admin Anda tidak memiliki izin hapus.'
      });
      return null;
    }
    if (mode !== 'delete' && req.user.can_edit === false) {
      res.status(403).json({
        success: false,
        message: 'Akses Ditolak: Akun Admin Anda tidak memiliki izin edit/verifikasi.'
      });
      return null;
    }
  }

  const itemId = parseInt(req.params.itemId, 10);
  if (!Number.isFinite(itemId) || itemId <= 0) {
    res.status(400).json({ success: false, message: 'ID item piutang tidak valid.' });
    return null;
  }

  const item = await CashierReport.getPiutangItemById(itemId);
  if (!item) {
    res.status(404).json({ success: false, message: 'Data Piutang Mitra tidak ditemukan.' });
    return null;
  }

  const branchId = Number(item.report_branch_id);
  const hasAccess = await Branch.userHasAccess(req.userId, branchId, req.user.role);
  if (!hasAccess) {
    res.status(403).json({ success: false, message: 'Anda tidak memiliki akses ke cabang ini.' });
    return null;
  }

  const dateOnly = item.report_date ? String(item.report_date).slice(0, 10) : '';
  if (/^\d{4}-\d{2}-\d{2}$/.test(dateOnly)) {
    const [yStr, mStr] = dateOnly.split('-');
    if (await LockedPeriod.isLocked(branchId, parseInt(mStr, 10), parseInt(yStr, 10))) {
      res.status(403).json({ success: false, message: 'Pembukuan untuk periode tanggal ini sudah dikunci.' });
      return null;
    }
  }

  return { itemId, item, branchId, dateOnly };
}

async function authorizeRefundItemAction(req, res, { mode = 'edit' } = {}) {
  if (!hasArCashierAccess(req.user)) {
    res.status(403).json({
      success: false,
      message: 'Hanya Admin divisi AR / AR & AP, Co-Owner, Owner, atau Master yang dapat mengelola Laporan Refund.'
    });
    return null;
  }

  if (req.user.role === 'admin') {
    if (mode === 'delete' && req.user.can_delete === false) {
      res.status(403).json({
        success: false,
        message: 'Akses Ditolak: Akun Admin Anda tidak memiliki izin menghapus data refund.'
      });
      return null;
    }
    if (mode !== 'delete' && req.user.can_edit === false) {
      res.status(403).json({
        success: false,
        message: 'Akses Ditolak: Akun Admin Anda tidak memiliki izin mengubah/memverifikasi data refund.'
      });
      return null;
    }
  }

  const refundId = parseInt(req.params.refundId, 10);
  if (!Number.isFinite(refundId) || refundId <= 0) {
    res.status(400).json({ success: false, message: 'ID refund tidak valid.' });
    return null;
  }

  const refundRow = await CashierReport.getRefundById(refundId);
  if (!refundRow) {
    res.status(404).json({ success: false, message: 'Data refund tidak ditemukan.' });
    return null;
  }

  const branchId = Number(refundRow.branch_id);
  const hasAccess = await Branch.userHasAccess(req.userId, branchId, req.user.role);
  if (!hasAccess) {
    res.status(403).json({ success: false, message: 'Anda tidak memiliki akses ke cabang ini.' });
    return null;
  }

  const dateOnly = refundRow.report_date ? String(refundRow.report_date).slice(0, 10) : '';
  if (/^\d{4}-\d{2}-\d{2}$/.test(dateOnly)) {
    const [yStr, mStr] = dateOnly.split('-');
    if (await LockedPeriod.isLocked(branchId, parseInt(mStr, 10), parseInt(yStr, 10))) {
      res.status(403).json({ success: false, message: 'Pembukuan untuk periode tanggal ini sudah dikunci.' });
      return null;
    }
  }

  return { refundId, refundRow, branchId, dateOnly };
}

const cashierReportController = {
  // GET /api/cashier-reports/daily?date=YYYY-MM-DD
  getDaily: async (req, res, next) => {
    try {
      const branchId = resolveBranchId(req);
      if (!branchId) {
        return res.status(400).json({ success: false, message: 'Branch ID wajib dipilih.' });
      }

      const hasAccess = await Branch.userHasAccess(req.userId, branchId, req.user.role);
      if (!hasAccess) {
        return res.status(403).json({ success: false, message: 'Anda tidak memiliki akses ke cabang ini.' });
      }

      const date = req.query.date || new Date().toISOString().split('T')[0];
      const data = await CashierReport.getDailyReport(branchId, date, { includeBosgil: true });
      return res.json({ success: true, data });
    } catch (error) {
      if (error.statusCode) {
        return res.status(error.statusCode).json({ success: false, message: error.message });
      }
      next(error);
    }
  },

  // GET /api/cashier-reports/monthly?month=11&year=2026
  listMonthly: async (req, res, next) => {
    try {
      const branchId = resolveBranchId(req);
      if (!branchId) {
        return res.status(400).json({ success: false, message: 'Branch ID wajib dipilih.' });
      }

      const hasAccess = await Branch.userHasAccess(req.userId, branchId, req.user.role);
      if (!hasAccess) {
        return res.status(403).json({ success: false, message: 'Anda tidak memiliki akses ke cabang ini.' });
      }

      const now = new Date();
      const month = parseInt(req.query.month, 10) || (now.getMonth() + 1);
      const year = parseInt(req.query.year, 10) || now.getFullYear();

      const [items, target, branch_config] = await Promise.all([
        CashierReport.listByMonth({ branchId, month, year }),
        CashierReport.getBranchTarget(branchId, month, year),
        CashierReport.getBranchConfig(branchId)
      ]);

      return res.json({ success: true, data: { items, target, branch_config, month, year } });
    } catch (error) {
      if (error.statusCode) {
        return res.status(error.statusCode).json({ success: false, message: error.message });
      }
      next(error);
    }
  },

  // PUT /api/cashier-reports/daily
  saveDaily: async (req, res, next) => {
    try {
      const branchId = resolveBranchId(req);
      if (!branchId) {
        return res.status(400).json({ success: false, message: 'Branch ID wajib dipilih.' });
      }

      const hasAccess = await Branch.userHasAccess(req.userId, branchId, req.user.role);
      if (!hasAccess) {
        return res.status(403).json({ success: false, message: 'Anda tidak memiliki akses ke cabang ini.' });
      }

      // Check role capability (kasir always allowed on assigned outlet; admin checks can_create/can_edit if not master/owner)
      if (req.user.role === 'admin' && req.user.can_create === false && req.user.can_edit === false) {
        return res.status(403).json({
          success: false,
          message: 'Akses Ditolak: Akun Admin Anda tidak memiliki izin input/edit laporan.'
        });
      }

      const reportDate = req.body.report_date || req.query.date;
      if (!reportDate || !/^\d{4}-\d{2}-\d{2}/.test(String(reportDate))) {
        return res.status(400).json({ success: false, message: 'Format tanggal laporan harus YYYY-MM-DD.' });
      }

      const dateOnly = String(reportDate).slice(0, 10);
      const canModify = await ensurePeriodAndDateUnlocked(req, res, branchId, dateOnly, 'melakukan perubahan');
      if (!canModify) return;

      const savedSnapshot = await CashierReport.saveDailyReport({
        branchId,
        reportDate: dateOnly,
        payload: req.body,
        user: req.user
      });

      const fullData = await CashierReport.getDailyReport(branchId, dateOnly, { includeBosgil: true });

      cashierRealtime.broadcastReportSaved(branchId, dateOnly, {
        savedBy: {
          id: req.user.id,
          name: req.user.name || req.user.email || 'User',
          role: req.user.role
        },
        report: fullData
      });

      return res.json({
        success: true,
        message: savedSnapshot.report?.omzet_transaction_id
          ? 'Laporan harian kasir tersimpan & omzet kas berhasil disinkronkan.'
          : 'Laporan harian kasir berhasil disimpan.',
        data: fullData
      });
    } catch (error) {
      if (error.statusCode) {
        return res.status(error.statusCode).json({
          success: false,
          code: error.code || undefined,
          message: error.message
        });
      }
      next(error);
    }
  },

  // POST /api/cashier-reports/pull-pesan-bosgil
  // Tarik data order terbaru langsung dari Pesan-BosGiL backend lalu sinkronkan ke 2 tabel order saja
  pullPesanBosgilOrders: async (req, res, next) => {
    try {
      const branchId = resolveBranchId(req);
      if (!branchId) {
        return res.status(400).json({ success: false, message: 'Branch ID wajib dipilih.' });
      }

      const hasAccess = await Branch.userHasAccess(req.userId, branchId, req.user.role);
      if (!hasAccess) {
        return res.status(403).json({ success: false, message: 'Anda tidak memiliki akses ke cabang ini.' });
      }

      if (req.user.role === 'admin' && req.user.can_create === false && req.user.can_edit === false) {
        return res.status(403).json({
          success: false,
          message: 'Akses Ditolak: Akun Admin Anda tidak memiliki izin menarik/memperbarui data order.'
        });
      }

      const reportDate = req.body?.report_date || req.body?.date || req.query?.date;
      if (!reportDate || !/^\d{4}-\d{2}-\d{2}/.test(String(reportDate))) {
        return res.status(400).json({ success: false, message: 'Format tanggal laporan harus YYYY-MM-DD.' });
      }

      const dateOnly = String(reportDate).slice(0, 10);
      const canModify = await ensurePeriodAndDateUnlocked(req, res, branchId, dateOnly, 'melakukan perubahan');
      if (!canModify) return;

      const branch = await Branch.findById(branchId);
      if (!branch) {
        return res.status(404).json({ success: false, message: 'Cabang VerKas tidak ditemukan.' });
      }

      // Resolve shared secret / active VerKas API key so Pesan-BosGiL recognizes VerKas backend
      let syncSecret = String(
        process.env.PESAN_BOSGIL_SYNC_SECRET || process.env.PESAN_BOSGIL_API_KEY || ''
      ).trim();
      if (!syncSecret) {
        try {
          const keyRows = await query(
            `SELECT api_key FROM api_keys
             WHERE is_active = 1
               AND (expires_at IS NULL OR expires_at > NOW())
               AND (branch_id = ? OR branch_id IS NULL)
             ORDER BY (branch_id = ?) DESC, id DESC
             LIMIT 1`,
            [branchId, branchId]
          );
          if (keyRows && keyRows[0]?.api_key) {
            syncSecret = String(keyRows[0].api_key).trim();
          }
        } catch (keyErr) {
          console.warn('[CashierReport pullPesanBosgilOrders] Lookup api_keys gagal:', keyErr.message);
        }
      }

      const pesanBosgilBaseUrl = String(
        process.env.PESAN_BOSGIL_API_URL || 'http://127.0.0.1:3002'
      ).replace(/\/+$/, '');

      const headers = { 'Content-Type': 'application/json' };
      if (syncSecret) {
        headers['X-API-Key'] = syncSecret;
        headers['X-Verkas-Sync-Secret'] = syncSecret;
      }

      let pulledData;
      try {
        const response = await axios.post(
          `${pesanBosgilBaseUrl}/verkas-sync/pull-orders`,
          {
            report_date: dateOnly,
            branch_id: branch.id,
            branch_code: branch.code || '',
            branch_key: req.body?.branch_key || '',
            branch_name: branch.name || ''
          },
          { headers, timeout: 15000 }
        );
        pulledData = response.data?.data;
      } catch (pullErr) {
        const remoteStatus = pullErr.response?.status;
        const remoteMsg = pullErr.response?.data?.message;
        if (remoteStatus) {
          return res.status(remoteStatus >= 400 && remoteStatus < 500 ? remoteStatus : 502).json({
            success: false,
            message: remoteMsg || `Gagal menarik data dari Pesan-BosGiL (HTTP ${remoteStatus}).`
          });
        }
        return res.status(502).json({
          success: false,
          message: `Server Pesan-BosGiL tidak dapat dihubungi (${pesanBosgilBaseUrl}): ${pullErr.message}`
        });
      }

      const pulledOrders = Array.isArray(pulledData?.orders) ? pulledData.orders : [];
      const fetchedRefsSet = new Set(
        pulledOrders.map((o) => String(o?.external_reference_id || '').trim()).filter(Boolean)
      );

      // Clean up stale pesan_bosgil rows that were previously synced for this date but no longer exist/match
      const existingReport = await CashierReport.getDailyReport(branchId, dateOnly);
      const existingBosgilRefs = [
        ...(existingReport?.dp_orders || []),
        ...(existingReport?.admin_orders || [])
      ]
        .filter((o) => o?.external_source === 'pesan_bosgil' && o?.external_reference_id)
        .map((o) => String(o.external_reference_id).trim());

      const missingFromFreshPull = existingBosgilRefs.filter((ref) => !fetchedRefsSet.has(ref));
      const mergedDeleteRefs = Array.from(
        new Set([
          ...(Array.isArray(pulledData?.delete_external_refs) ? pulledData.delete_external_refs : []),
          ...missingFromFreshPull
        ])
      );

      const preserveManual =
        req.body?.preserve_manual !== undefined
          ? Boolean(req.body.preserve_manual)
          : true;

      const synced = await CashierReport.syncExternalOrders({
        branchId,
        reportDate: dateOnly,
        externalSource: 'pesan_bosgil',
        orders: pulledOrders,
        deleteExternalRefs: mergedDeleteRefs,
        preserveManualPaymentMethods: preserveManual,
        user: {
          id: req.user?.id || req.userId || null,
          name: req.user?.name ? `${req.user.name} (Sinkron Pesan-BosGiL)` : 'Sinkron Pesan-BosGiL',
          role: req.user?.role || 'kasir'
        }
      });

      const fullData = await CashierReport.getDailyReport(branchId, dateOnly);
      const dpCount = Number(pulledData?.dp_deposit_count || 0);
      const adminCount = Number(pulledData?.admin_pesanan_count || 0);

      cashierRealtime.broadcastOrdersSynced(branchId, dateOnly, {
        syncedBy: {
          id: req.user.id,
          name: req.user.name || req.user.email || 'User',
          role: req.user.role
        },
        report: fullData
      });

      return res.json({
        success: true,
        message: `Sinkron Pesan-BosGiL selesai (${dpCount} DP/Deposit, ${adminCount} Admin Pesanan).`,
        data: {
          ...fullData,
          sync_result: {
            ...synced,
            fetched_orders: pulledOrders.length,
            dp_deposit_count: dpCount,
            admin_pesanan_count: adminCount,
            bosgil_branch: pulledData?.branch_key || null
          }
        }
      });
    } catch (error) {
      if (error.statusCode) {
        return res.status(error.statusCode).json({ success: false, message: error.message });
      }
      next(error);
    }
  },

  // PUT /api/cashier-reports/targets
  upsertTarget: async (req, res, next) => {
    try {
      const branchId = resolveBranchId(req);
      if (!branchId) {
        return res.status(400).json({ success: false, message: 'Branch ID wajib dipilih.' });
      }

      if (!REVIEWER_ROLES.has(req.user.role)) {
        return res.status(403).json({
          success: false,
          message: 'Hanya Admin, Co-Owner, atau Owner yang dapat mengubah target bulanan.'
        });
      }

      const hasAccess = await Branch.userHasAccess(req.userId, branchId, req.user.role);
      if (!hasAccess) {
        return res.status(403).json({ success: false, message: 'Anda tidak memiliki akses ke cabang ini.' });
      }

      const month = parseInt(req.body.month, 10);
      const year = parseInt(req.body.year, 10);
      if (!month || month < 1 || month > 12 || !year || year < 2000) {
        return res.status(400).json({ success: false, message: 'Bulan dan tahun target tidak valid.' });
      }

      const target = await CashierReport.upsertBranchTarget({
        branchId,
        month,
        year,
        target_sales: req.body.target_sales,
        target_tc: req.body.target_tc,
        target_apc: req.body.target_apc,
        user: req.user
      });

      return res.json({
        success: true,
        message: 'Target bulanan outlet berhasil disimpan.',
        data: target
      });
    } catch (error) {
      if (error.statusCode) {
        return res.status(error.statusCode).json({ success: false, message: error.message });
      }
      next(error);
    }
  },

  // PUT /api/cashier-reports/:reportId/sales-channels
  updateSalesChannels: async (req, res, next) => {
    try {
      const branchId = resolveBranchId(req);
      if (!branchId) {
        return res.status(400).json({ success: false, message: 'Branch ID wajib dipilih.' });
      }

      if (!REVIEWER_ROLES.has(req.user.role)) {
        return res.status(403).json({
          success: false,
          message: 'Hanya Admin, Co-Owner, atau Owner yang dapat mengisi/mengedit Rincian Sales Channel.'
        });
      }

      const hasAccess = await Branch.userHasAccess(req.userId, branchId, req.user.role);
      if (!hasAccess) {
        return res.status(403).json({ success: false, message: 'Anda tidak memiliki akses ke cabang ini.' });
      }

      const reportId = parseInt(req.params.reportId, 10);
      if (!Number.isFinite(reportId) || reportId <= 0) {
        return res.status(400).json({ success: false, message: 'ID laporan tidak valid.' });
      }

      const existing = await CashierReport.getReportSnapshotById(reportId);
      if (!existing || Number(existing.report.branch_id) !== Number(branchId)) {
        return res.status(404).json({ success: false, message: 'Laporan kasir tidak ditemukan.' });
      }

      const hasExistingSalesChannels = Array.isArray(existing.sales_channel_items) && existing.sales_channel_items.length > 0;
      if (req.user.role === 'admin') {
        if (hasExistingSalesChannels && req.user.can_edit === false) {
          return res.status(403).json({
            success: false,
            message: 'Akses Ditolak: Akun Admin Anda tidak memiliki izin edit.'
          });
        }
        if (!hasExistingSalesChannels && req.user.can_create === false && req.user.can_edit === false) {
          return res.status(403).json({
            success: false,
            message: 'Akses Ditolak: Akun Admin Anda tidak memiliki izin input/edit Sales Channel.'
          });
        }
      }

      const dateOnly = String(existing.report.report_date).slice(0, 10);
      if (/^\d{4}-\d{2}-\d{2}$/.test(dateOnly)) {
        const [yStr, mStr] = dateOnly.split('-');
        const isLocked = await LockedPeriod.isLocked(branchId, parseInt(mStr, 10), parseInt(yStr, 10));
        if (isLocked) {
          return res.status(403).json({
            success: false,
            message: 'Pembukuan untuk periode tanggal ini sudah dikunci.'
          });
        }
      }

      await CashierReport.updateReportSalesChannels({
        reportId,
        branchId,
        salesChannelItems: req.body.sales_channel_items,
        user: req.user
      });

      const fullData = await CashierReport.getDailyReport(branchId, dateOnly);

      return res.json({
        success: true,
        message: existing.report.omzet_transaction_id
          ? 'Rincian Sales Channel berhasil disimpan & disinkronkan ke Transaksi Omzet.'
          : 'Rincian Sales Channel berhasil disimpan.',
        data: fullData
      });
    } catch (error) {
      if (error.statusCode) {
        return res.status(error.statusCode).json({ success: false, message: error.message });
      }
      next(error);
    }
  },

  // POST /api/cashier-reports/:reportId/notes
  addNote: async (req, res, next) => {
    try {
      const branchId = resolveBranchId(req);
      if (!branchId) {
        return res.status(400).json({ success: false, message: 'Branch ID wajib dipilih.' });
      }

      if (!REVIEWER_ROLES.has(req.user.role) && req.user.role !== 'kasir') {
        return res.status(403).json({
          success: false,
          message: 'Anda tidak memiliki izin mengirim pesan catatan laporan.'
        });
      }

      const hasAccess = await Branch.userHasAccess(req.userId, branchId, req.user.role);
      if (!hasAccess) {
        return res.status(403).json({ success: false, message: 'Anda tidak memiliki akses ke cabang ini.' });
      }

      const reportId = parseInt(req.params.reportId, 10);
      const content = String(req.body.content || '').trim();
      const attachments = Array.isArray(req.body.attachments)
        ? req.body.attachments.map((u) => String(u || '').trim()).filter(Boolean)
        : [];
      if (!reportId || (!content && attachments.length === 0)) {
        return res.status(400).json({ success: false, message: 'Isi pesan atau lampiran wajib diisi.' });
      }

      const requestedType = req.body.note_type || 'info';
      const noteType = req.user.role === 'kasir' ? 'info' : requestedType;

      const note = await CashierReport.addNote({
        reportId,
        branchId,
        noteType,
        content,
        attachments,
        user: req.user
      });

      try {
        const [repRow] = await query(
          `SELECT DATE_FORMAT(report_date, '%Y-%m-%d') as report_date FROM cashier_daily_reports WHERE id = ? LIMIT 1`,
          [reportId]
        );
        if (repRow?.report_date) {
          cashierRealtime.broadcastNotesUpdated(branchId, repRow.report_date, {
            updatedBy: {
              id: req.user.id,
              name: req.user.name || req.user.email || 'User',
              role: req.user.role
            },
            action: 'add',
            note
          });
        }
      } catch (rtErr) {
        console.warn('[CashierRealtime addNote broadcast skipped]', rtErr.message);
      }

      return res.status(201).json({
        success: true,
        message: 'Catatan review berhasil ditambahkan.',
        data: note
      });
    } catch (error) {
      if (error.message === 'Laporan kasir tidak ditemukan') {
        return res.status(404).json({ success: false, message: error.message });
      }
      next(error);
    }
  },

  // PUT /api/cashier-reports/notes/:noteId/resolve
  toggleNoteResolved: async (req, res, next) => {
    try {
      const branchId = resolveBranchId(req);
      if (!branchId) {
        return res.status(400).json({ success: false, message: 'Branch ID wajib dipilih.' });
      }

      const hasAccess = await Branch.userHasAccess(req.userId, branchId, req.user.role);
      if (!hasAccess) {
        return res.status(403).json({ success: false, message: 'Anda tidak memiliki akses ke cabang ini.' });
      }

      const noteId = parseInt(req.params.noteId, 10);
      const result = await CashierReport.toggleNoteResolved({
        noteId,
        branchId,
        isResolved: Boolean(req.body.is_resolved),
        user: req.user
      });

      try {
        const [repRow] = await query(
          `SELECT DATE_FORMAT(cdr.report_date, '%Y-%m-%d') as report_date
           FROM cashier_report_notes crn
           JOIN cashier_daily_reports cdr ON crn.report_id = cdr.id
           WHERE crn.id = ? LIMIT 1`,
          [noteId]
        );
        if (repRow?.report_date) {
          cashierRealtime.broadcastNotesUpdated(branchId, repRow.report_date, {
            updatedBy: {
              id: req.user.id,
              name: req.user.name || req.user.email || 'User',
              role: req.user.role
            },
            action: 'resolve',
            noteId,
            isResolved: result.is_resolved
          });
        }
      } catch (rtErr) {
        console.warn('[CashierRealtime toggleNoteResolved broadcast skipped]', rtErr.message);
      }

      return res.json({
        success: true,
        message: result.is_resolved ? 'Catatan ditandai selesai.' : 'Catatan dibuka kembali.',
        data: result
      });
    } catch (error) {
      if (error.message === 'Catatan tidak ditemukan') {
        return res.status(404).json({ success: false, message: error.message });
      }
      next(error);
    }
  },

  // DELETE /api/cashier-reports/notes/:noteId
  deleteNote: async (req, res, next) => {
    try {
      const branchId = resolveBranchId(req);
      if (!branchId) {
        return res.status(400).json({ success: false, message: 'Branch ID wajib dipilih.' });
      }

      if (!REVIEWER_ROLES.has(req.user.role)) {
        return res.status(403).json({
          success: false,
          message: 'Hanya Admin, Co-Owner, atau Owner yang dapat menghapus catatan review.'
        });
      }

      const hasAccess = await Branch.userHasAccess(req.userId, branchId, req.user.role);
      if (!hasAccess) {
        return res.status(403).json({ success: false, message: 'Anda tidak memiliki akses ke cabang ini.' });
      }

      const noteId = parseInt(req.params.noteId, 10);
      let noteReportDate = null;
      try {
        const [repRow] = await query(
          `SELECT DATE_FORMAT(cdr.report_date, '%Y-%m-%d') as report_date
           FROM cashier_report_notes crn
           JOIN cashier_daily_reports cdr ON crn.report_id = cdr.id
           WHERE crn.id = ? LIMIT 1`,
          [noteId]
        );
        noteReportDate = repRow?.report_date || null;
      } catch {
        // ignore
      }
      await CashierReport.deleteNote({ noteId, branchId, user: req.user });

      if (noteReportDate) {
        cashierRealtime.broadcastNotesUpdated(branchId, noteReportDate, {
          updatedBy: {
            id: req.user.id,
            name: req.user.name || req.user.email || 'User',
            role: req.user.role
          },
          action: 'delete',
          noteId
        });
      }

      return res.json({
        success: true,
        message: 'Catatan review berhasil dihapus.'
      });
    } catch (error) {
      if (error.message === 'Catatan tidak ditemukan') {
        return res.status(404).json({ success: false, message: error.message });
      }
      next(error);
    }
  },

  // GET /api/cashier-reports/sold-items
  getSoldItemMasters: async (req, res, next) => {
    try {
      const branchId = resolveBranchId(req);
      if (!branchId) {
        return res.status(400).json({ success: false, message: 'Branch ID wajib dipilih.' });
      }
      const hasAccess = await Branch.userHasAccess(req.userId, branchId, req.user.role);
      if (!hasAccess) {
        return res.status(403).json({ success: false, message: 'Anda tidak memiliki akses ke cabang ini.' });
      }
      const includeInactive = req.query.include_inactive !== '0';
      const items = await CashierReport.getSoldItemMasters(branchId, { includeInactive });
      return res.json({ success: true, data: items });
    } catch (error) {
      next(error);
    }
  },

  // POST /api/cashier-reports/sold-items
  createSoldItemMaster: async (req, res, next) => {
    try {
      const branchId = resolveBranchId(req);
      if (!branchId) {
        return res.status(400).json({ success: false, message: 'Branch ID wajib dipilih.' });
      }
      if (!REVIEWER_ROLES.has(req.user.role)) {
        return res.status(403).json({
          success: false,
          message: 'Hanya Admin, Co-Owner, atau Owner yang dapat menambah item terjual.'
        });
      }
      if (req.user.role === 'admin' && req.user.can_edit === false) {
        return res.status(403).json({ success: false, message: 'Akses Ditolak: Akun Admin tidak memiliki izin edit.' });
      }
      const hasAccess = await Branch.userHasAccess(req.userId, branchId, req.user.role);
      if (!hasAccess) {
        return res.status(403).json({ success: false, message: 'Anda tidak memiliki akses ke cabang ini.' });
      }

      const created = await CashierReport.createSoldItemMaster({
        branchId,
        name: req.body.name,
        unit1_label: req.body.unit1_label,
        unit2_label: req.body.unit2_label,
        input_type: req.body.input_type
      });
      return res.status(201).json({
        success: true,
        message: 'Item laporan terjual berhasil ditambahkan.',
        data: created
      });
    } catch (error) {
      if (error.statusCode) {
        return res.status(error.statusCode).json({ success: false, message: error.message });
      }
      next(error);
    }
  },

  // PUT /api/cashier-reports/sold-items/reorder
  reorderSoldItemMasters: async (req, res, next) => {
    try {
      const branchId = resolveBranchId(req);
      if (!branchId) {
        return res.status(400).json({ success: false, message: 'Branch ID wajib dipilih.' });
      }
      if (!REVIEWER_ROLES.has(req.user.role)) {
        return res.status(403).json({
          success: false,
          message: 'Hanya Admin, Co-Owner, atau Owner yang dapat mengubah urutan item.'
        });
      }
      if (req.user.role === 'admin' && req.user.can_edit === false) {
        return res.status(403).json({ success: false, message: 'Akses Ditolak: Akun Admin tidak memiliki izin edit.' });
      }
      const hasAccess = await Branch.userHasAccess(req.userId, branchId, req.user.role);
      if (!hasAccess) {
        return res.status(403).json({ success: false, message: 'Anda tidak memiliki akses ke cabang ini.' });
      }

      const items = await CashierReport.reorderSoldItemMasters({
        branchId,
        orderedIds: req.body.ordered_ids
      });
      return res.json({ success: true, message: 'Urutan item berhasil diperbarui.', data: items });
    } catch (error) {
      if (error.statusCode) {
        return res.status(error.statusCode).json({ success: false, message: error.message });
      }
      next(error);
    }
  },

  // PUT /api/cashier-reports/sold-items/:itemId
  updateSoldItemMaster: async (req, res, next) => {
    try {
      const branchId = resolveBranchId(req);
      if (!branchId) {
        return res.status(400).json({ success: false, message: 'Branch ID wajib dipilih.' });
      }
      if (!REVIEWER_ROLES.has(req.user.role)) {
        return res.status(403).json({
          success: false,
          message: 'Hanya Admin, Co-Owner, atau Owner yang dapat mengubah item terjual.'
        });
      }
      if (req.user.role === 'admin' && req.user.can_edit === false) {
        return res.status(403).json({ success: false, message: 'Akses Ditolak: Akun Admin tidak memiliki izin edit.' });
      }
      const hasAccess = await Branch.userHasAccess(req.userId, branchId, req.user.role);
      if (!hasAccess) {
        return res.status(403).json({ success: false, message: 'Anda tidak memiliki akses ke cabang ini.' });
      }

      const itemId = parseInt(req.params.itemId, 10);
      const updated = await CashierReport.updateSoldItemMaster({
        branchId,
        itemId,
        name: req.body.name,
        unit1_label: req.body.unit1_label,
        unit2_label: req.body.unit2_label,
        input_type: req.body.input_type,
        is_active: req.body.is_active
      });
      return res.json({ success: true, message: 'Item laporan terjual berhasil diperbarui.', data: updated });
    } catch (error) {
      if (error.statusCode) {
        return res.status(error.statusCode).json({ success: false, message: error.message });
      }
      next(error);
    }
  },

  // DELETE /api/cashier-reports/sold-items/:itemId
  deleteSoldItemMaster: async (req, res, next) => {
    try {
      const branchId = resolveBranchId(req);
      if (!branchId) {
        return res.status(400).json({ success: false, message: 'Branch ID wajib dipilih.' });
      }
      if (!REVIEWER_ROLES.has(req.user.role)) {
        return res.status(403).json({
          success: false,
          message: 'Hanya Admin, Co-Owner, atau Owner yang dapat menghapus item terjual.'
        });
      }
      if (req.user.role === 'admin' && req.user.can_edit === false) {
        return res.status(403).json({ success: false, message: 'Akses Ditolak: Akun Admin tidak memiliki izin edit.' });
      }
      const hasAccess = await Branch.userHasAccess(req.userId, branchId, req.user.role);
      if (!hasAccess) {
        return res.status(403).json({ success: false, message: 'Anda tidak memiliki akses ke cabang ini.' });
      }

      const itemId = parseInt(req.params.itemId, 10);
      await CashierReport.deleteSoldItemMaster({ branchId, itemId });
      return res.json({ success: true, message: 'Item laporan terjual berhasil dihapus.' });
    } catch (error) {
      if (error.statusCode) {
        return res.status(error.statusCode).json({ success: false, message: error.message });
      }
      next(error);
    }
  },

  // PUT /api/cashier-reports/orders/:orderId/verify
  toggleOrderVerification: async (req, res, next) => {
    try {
      if (!hasArCashierAccess(req.user)) {
        return res.status(403).json({
          success: false,
          message: 'Hanya Admin divisi AR / AR & AP, Co-Owner, Owner, atau Master yang dapat memverifikasi data order.'
        });
      }

      if (req.user.role === 'admin' && req.user.can_edit === false) {
        return res.status(403).json({
          success: false,
          message: 'Akses Ditolak: Akun Admin Anda tidak memiliki izin verifikasi.'
        });
      }

      const orderId = parseInt(req.params.orderId, 10);
      if (!Number.isFinite(orderId) || orderId <= 0) {
        return res.status(400).json({ success: false, message: 'ID order tidak valid.' });
      }

      const order = await CashierReport.getOrderById(orderId);
      if (!order) {
        return res.status(404).json({ success: false, message: 'Data order tidak ditemukan.' });
      }

      const hasAccess = await Branch.userHasAccess(req.userId, order.branch_id, req.user.role);
      if (!hasAccess) {
        return res.status(403).json({ success: false, message: 'Anda tidak memiliki akses ke cabang ini.' });
      }

      const dateOnly = order.report_date ? String(order.report_date).slice(0, 10) : '';
      if (/^\d{4}-\d{2}-\d{2}$/.test(dateOnly)) {
        const [yStr, mStr] = dateOnly.split('-');
        const isLocked = await LockedPeriod.isLocked(order.branch_id, parseInt(mStr, 10), parseInt(yStr, 10));
        if (isLocked) {
          return res.status(403).json({
            success: false,
            message: 'Pembukuan untuk periode tanggal ini sudah dikunci.'
          });
        }
      }

      const nextVerified =
        typeof req.body?.is_verified === 'boolean'
          ? req.body.is_verified
          : !Boolean(order.is_verified);

      const updated = await CashierReport.toggleOrderVerification({
        orderId,
        isVerified: nextVerified,
        user: req.user
      });

      return res.json({
        success: true,
        message: nextVerified ? 'Order ditandai sudah dicek/benar.' : 'Verifikasi order dibatalkan.',
        data: updated
      });
    } catch (error) {
      if (error.statusCode) {
        return res.status(error.statusCode).json({ success: false, message: error.message });
      }
      next(error);
    }
  },

  // POST /api/cashier-reports/:reportId/refunds
  createRefundItem: async (req, res, next) => {
    try {
      const branchId = resolveBranchId(req);
      if (!branchId) {
        return res.status(400).json({ success: false, message: 'Branch ID wajib dipilih.' });
      }

      if (!hasArCashierAccess(req.user)) {
        return res.status(403).json({
          success: false,
          message: 'Hanya Admin divisi AR / AR & AP, Co-Owner, Owner, atau Master yang dapat menginput Laporan Refund.'
        });
      }

      if (req.user.role === 'admin' && req.user.can_create === false && req.user.can_edit === false) {
        return res.status(403).json({
          success: false,
          message: 'Akses Ditolak: Akun Admin Anda tidak memiliki izin input Laporan Refund.'
        });
      }

      const hasAccess = await Branch.userHasAccess(req.userId, branchId, req.user.role);
      if (!hasAccess) {
        return res.status(403).json({ success: false, message: 'Anda tidak memiliki akses ke cabang ini.' });
      }

      const reportId = parseInt(req.params.reportId, 10);
      if (!Number.isFinite(reportId) || reportId < 0) {
        return res.status(400).json({ success: false, message: 'ID laporan tidak valid.' });
      }

      let dateOnly = '';
      if (reportId > 0) {
        const existing = await CashierReport.getReportSnapshotById(reportId);
        if (!existing || Number(existing.report.branch_id) !== Number(branchId)) {
          return res.status(404).json({ success: false, message: 'Laporan kasir tidak ditemukan.' });
        }
        dateOnly = String(existing.report.report_date).slice(0, 10);
      } else {
        const rawDate = String(req.body?.report_date || '').slice(0, 10);
        if (!/^\d{4}-\d{2}-\d{2}$/.test(rawDate)) {
          return res.status(400).json({ success: false, message: 'Tanggal laporan (report_date) wajib disertakan.' });
        }
        dateOnly = rawDate;
      }

      if (/^\d{4}-\d{2}-\d{2}$/.test(dateOnly)) {
        const [yStr, mStr] = dateOnly.split('-');
        if (await LockedPeriod.isLocked(branchId, parseInt(mStr, 10), parseInt(yStr, 10))) {
          return res.status(403).json({ success: false, message: 'Pembukuan untuk periode tanggal ini sudah dikunci.' });
        }
      }

      const created = await CashierReport.createRefundItem({
        reportId,
        reportDate: dateOnly,
        branchId,
        payload: req.body,
        user: req.user
      });

      const fullData = await CashierReport.getDailyReport(branchId, created.report_date || dateOnly, {
        includeBosgil: true
      });
      return res.status(201).json({
        success: true,
        message:
          created.count > 1
            ? `${created.count} data refund berhasil disimpan.`
            : 'Data refund berhasil disimpan.',
        data: fullData
      });
    } catch (error) {
      if (error.statusCode) {
        return res.status(error.statusCode).json({ success: false, message: error.message });
      }
      next(error);
    }
  },

  // PUT /api/cashier-reports/refunds/:refundId
  updateRefundItem: async (req, res, next) => {
    try {
      const ctx = await authorizeRefundItemAction(req, res, { mode: 'edit' });
      if (!ctx) return;

      await CashierReport.updateRefundItem({
        refundId: ctx.refundId,
        branchId: ctx.branchId,
        payload: req.body,
        user: req.user
      });

      const fullData = await CashierReport.getDailyReport(ctx.branchId, ctx.dateOnly, { includeBosgil: true });
      return res.json({
        success: true,
        message: 'Data refund berhasil diperbarui.',
        data: fullData
      });
    } catch (error) {
      if (error.statusCode) {
        return res.status(error.statusCode).json({ success: false, message: error.message });
      }
      next(error);
    }
  },

  // DELETE /api/cashier-reports/refunds/:refundId
  deleteRefundItem: async (req, res, next) => {
    try {
      const ctx = await authorizeRefundItemAction(req, res, { mode: 'delete' });
      if (!ctx) return;

      await CashierReport.deleteRefundItem({
        refundId: ctx.refundId,
        branchId: ctx.branchId,
        user: req.user
      });

      const fullData = await CashierReport.getDailyReport(ctx.branchId, ctx.dateOnly, { includeBosgil: true });
      return res.json({
        success: true,
        message: 'Data refund berhasil dihapus.',
        data: fullData
      });
    } catch (error) {
      if (error.statusCode) {
        return res.status(error.statusCode).json({ success: false, message: error.message });
      }
      next(error);
    }
  },

  // PUT /api/cashier-reports/refunds/:refundId/verify
  toggleRefundVerification: async (req, res, next) => {
    try {
      const ctx = await authorizeRefundItemAction(req, res, { mode: 'edit' });
      if (!ctx) return;

      const nextVerified =
        typeof req.body?.is_verified === 'boolean'
          ? req.body.is_verified
          : !Boolean(ctx.refundRow.is_verified);

      const updated = await CashierReport.toggleRefundVerification({
        refundId: ctx.refundId,
        isVerified: nextVerified,
        user: req.user
      });

      return res.json({
        success: true,
        message: nextVerified ? 'Refund ditandai sudah dicek/benar.' : 'Verifikasi refund dibatalkan.',
        data: updated
      });
    } catch (error) {
      if (error.statusCode) {
        return res.status(error.statusCode).json({ success: false, message: error.message });
      }
      next(error);
    }
  },

  // PUT /api/cashier-reports/refunds/:refundId/status
  updateRefundStatus: async (req, res, next) => {
    try {
      const ctx = await authorizeRefundItemAction(req, res, { mode: 'edit' });
      if (!ctx) return;

      const nextStatus = String(req.body?.refund_status || '').trim().toLowerCase();
      if (!['belum_refund', 'proses', 'sudah_refund'].includes(nextStatus)) {
        return res.status(400).json({ success: false, message: 'Status refund tidak valid.' });
      }

      const updated = await CashierReport.updateRefundStatus({
        refundId: ctx.refundId,
        refundStatus: nextStatus,
        user: req.user
      });

      return res.json({
        success: true,
        message: 'Status refund berhasil diperbarui.',
        data: updated
      });
    } catch (error) {
      if (error.statusCode) {
        return res.status(error.statusCode).json({ success: false, message: error.message });
      }
      next(error);
    }
  },

  // POST /api/cashier-reports/:reportId/piutang
  createPiutangItem: async (req, res, next) => {
    try {
      const branchId = resolveBranchId(req);
      if (!branchId) {
        return res.status(400).json({ success: false, message: 'Branch ID wajib dipilih.' });
      }

      if (!REVIEWER_ROLES.has(req.user.role)) {
        return res.status(403).json({
          success: false,
          message: 'Hanya Admin, Co-Owner, Owner, atau Master yang dapat menginput Piutang Mitra.'
        });
      }

      if (req.user.role === 'admin' && req.user.can_create === false && req.user.can_edit === false) {
        return res.status(403).json({
          success: false,
          message: 'Akses Ditolak: Akun Admin Anda tidak memiliki izin input Piutang Mitra.'
        });
      }

      const hasAccess = await Branch.userHasAccess(req.userId, branchId, req.user.role);
      if (!hasAccess) {
        return res.status(403).json({ success: false, message: 'Anda tidak memiliki akses ke cabang ini.' });
      }

      const reportId = parseInt(req.params.reportId, 10);
      if (!Number.isFinite(reportId) || reportId < 0) {
        return res.status(400).json({ success: false, message: 'ID laporan tidak valid.' });
      }

      let dateOnly = '';
      if (reportId > 0) {
        const existing = await CashierReport.getReportSnapshotById(reportId);
        if (!existing || Number(existing.report.branch_id) !== Number(branchId)) {
          return res.status(404).json({ success: false, message: 'Laporan kasir tidak ditemukan.' });
        }
        dateOnly = String(existing.report.report_date).slice(0, 10);
      } else {
        const rawDate = String(req.body?.report_date || '').slice(0, 10);
        if (!/^\d{4}-\d{2}-\d{2}$/.test(rawDate)) {
          return res.status(400).json({ success: false, message: 'Tanggal laporan (report_date) wajib disertakan.' });
        }
        dateOnly = rawDate;
      }

      if (/^\d{4}-\d{2}-\d{2}$/.test(dateOnly)) {
        const [yStr, mStr] = dateOnly.split('-');
        if (await LockedPeriod.isLocked(branchId, parseInt(mStr, 10), parseInt(yStr, 10))) {
          return res.status(403).json({ success: false, message: 'Pembukuan untuk periode tanggal ini sudah dikunci.' });
        }
      }

      const created = await CashierReport.createPiutangItem({
        reportId,
        reportDate: dateOnly,
        branchId,
        payload: req.body,
        user: req.user
      });

      const fullData = await CashierReport.getDailyReport(branchId, created.report_date || dateOnly);
      return res.status(201).json({
        success: true,
        message: created.attached_to_omzet
          ? created.count > 1
            ? `${created.count} Alokasi Piutang Mitra berhasil ditempelkan ke Omzet #${created.transaction_id} dan saldo Mitra Piutang.`
            : `Alokasi Piutang Mitra berhasil ditempelkan ke Omzet #${created.transaction_id} dan saldo Mitra Piutang.`
          : 'Piutang Mitra tersimpan di laporan kasir dan akan otomatis masuk ke Alokasi Piutang Mitra setelah Transaksi Omzet tanggal ini dibuat.',
        data: fullData
      });
    } catch (error) {
      if (error.statusCode) {
        return res.status(error.statusCode).json({ success: false, message: error.message });
      }
      next(error);
    }
  },

  // PUT /api/cashier-reports/piutang/:itemId
  updatePiutangItem: async (req, res, next) => {
    try {
      const ctx = await authorizePiutangItemAction(req, res, { mode: 'edit' });
      if (!ctx) return;

      await CashierReport.updatePiutangItem({
        itemId: ctx.itemId,
        branchId: ctx.branchId,
        payload: req.body,
        user: req.user
      });

      const fullData = await CashierReport.getDailyReport(ctx.branchId, ctx.dateOnly);
      return res.json({
        success: true,
        message: 'Piutang Mitra berhasil diperbarui.',
        data: fullData
      });
    } catch (error) {
      if (error.statusCode) {
        return res.status(error.statusCode).json({ success: false, message: error.message });
      }
      next(error);
    }
  },

  // DELETE /api/cashier-reports/piutang/:itemId
  deletePiutangItem: async (req, res, next) => {
    try {
      const ctx = await authorizePiutangItemAction(req, res, { mode: 'delete' });
      if (!ctx) return;

      await CashierReport.deletePiutangItem({
        itemId: ctx.itemId,
        branchId: ctx.branchId,
        user: req.user
      });

      const fullData = await CashierReport.getDailyReport(ctx.branchId, ctx.dateOnly);
      return res.json({
        success: true,
        message: 'Piutang Mitra berhasil dihapus.',
        data: fullData
      });
    } catch (error) {
      if (error.statusCode) {
        return res.status(error.statusCode).json({ success: false, message: error.message });
      }
      next(error);
    }
  },

  // PUT /api/cashier-reports/piutang/:itemId/verify
  togglePiutangVerification: async (req, res, next) => {
    try {
      const ctx = await authorizePiutangItemAction(req, res, { mode: 'edit' });
      if (!ctx) return;

      const nextVerified =
        typeof req.body?.is_verified === 'boolean'
          ? req.body.is_verified
          : !Boolean(ctx.item.is_verified);

      const updated = await CashierReport.togglePiutangVerification({
        itemId: ctx.itemId,
        isVerified: nextVerified,
        user: req.user
      });

      return res.json({
        success: true,
        message: nextVerified ? 'Piutang Mitra ditandai sudah dicek/benar.' : 'Verifikasi Piutang Mitra dibatalkan.',
        data: updated
      });
    } catch (error) {
      if (error.statusCode) {
        return res.status(error.statusCode).json({ success: false, message: error.message });
      }
      next(error);
    }
  },

  // PUT /api/cashier-reports/branch-config
  updateBranchConfig: async (req, res, next) => {
    try {
      const branchId = resolveBranchId(req);
      if (!branchId) {
        return res.status(400).json({ success: false, message: 'Branch ID wajib dipilih.' });
      }

      if (!REVIEWER_ROLES.has(req.user.role)) {
        return res.status(403).json({
          success: false,
          message: 'Hanya Admin, Co-Owner, Owner, atau Master yang dapat mengubah template laporan kasir.'
        });
      }

      const hasAccess = await Branch.userHasAccess(req.userId, branchId, req.user.role);
      if (!hasAccess) {
        return res.status(403).json({ success: false, message: 'Anda tidak memiliki akses ke cabang ini.' });
      }

      const {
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
      } = req.body || {};
      const updated = await CashierReport.updateBranchConfig(branchId, {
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
      });

      return res.json({
        success: true,
        message: 'Pengaturan template laporan kasir berhasil disimpan.',
        data: updated
      });
    } catch (error) {
      if (error.statusCode) {
        return res.status(error.statusCode).json({ success: false, message: error.message });
      }
      next(error);
    }
  },

  // GET /api/cashier-reports/deposits?as_of_date=YYYY-MM-DD
  getDepositBalance: async (req, res, next) => {
    try {
      const branchId = resolveBranchId(req);
      if (!branchId) {
        return res.status(400).json({ success: false, message: 'Branch ID wajib dipilih.' });
      }

      const hasAccess = await Branch.userHasAccess(req.userId, branchId, req.user.role);
      if (!hasAccess) {
        return res.status(403).json({ success: false, message: 'Anda tidak memiliki akses ke cabang ini.' });
      }

      const asOfDate = req.query.as_of_date ? String(req.query.as_of_date).trim() : null;
      const month = req.query.month ? parseInt(String(req.query.month), 10) : null;
      const year = req.query.year ? parseInt(String(req.query.year), 10) : null;
      const data = await CashierReport.getDepositBalance({ branchId, asOfDate, month, year });
      return res.json({ success: true, data });
    } catch (error) {
      if (error.statusCode) {
        return res.status(error.statusCode).json({ success: false, message: error.message });
      }
      next(error);
    }
  },

  // PUT /api/cashier-reports/deposits/:orderId/pickup
  updateDepositPickupStatus: async (req, res, next) => {
    try {
      if (!REVIEWER_ROLES.has(req.user.role)) {
        return res.status(403).json({
          success: false,
          message: 'Hanya Admin, Co-Owner, Owner, atau Master yang dapat memperbarui status deposit.'
        });
      }

      if (req.user.role === 'admin' && req.user.can_edit === false) {
        return res.status(403).json({
          success: false,
          message: 'Akses Ditolak: Akun Admin Anda tidak memiliki izin edit.'
        });
      }

      const orderId = parseInt(req.params.orderId, 10);
      if (!Number.isFinite(orderId) || orderId <= 0) {
        return res.status(400).json({ success: false, message: 'ID order tidak valid.' });
      }

      const order = await CashierReport.getOrderById(orderId);
      if (!order) {
        return res.status(404).json({ success: false, message: 'Data order tidak ditemukan.' });
      }

      const hasAccess = await Branch.userHasAccess(req.userId, order.branch_id, req.user.role);
      if (!hasAccess) {
        return res.status(403).json({ success: false, message: 'Anda tidak memiliki akses ke cabang ini.' });
      }

      const dateOnly = order.report_date ? String(order.report_date).slice(0, 10) : '';
      if (/^\d{4}-\d{2}-\d{2}$/.test(dateOnly)) {
        const [yStr, mStr] = dateOnly.split('-');
        const isLocked = await LockedPeriod.isLocked(order.branch_id, parseInt(mStr, 10), parseInt(yStr, 10));
        if (isLocked) {
          return res.status(403).json({
            success: false,
            message: 'Pembukuan untuk periode tanggal laporan order ini sudah dikunci.'
          });
        }
      }

      const { action, pickup_date, planned_pickup_date } = req.body || {};
      const result = await CashierReport.updateDepositPickupStatus({
        orderId,
        action: action || 'mark_picked_up',
        pickupDate: pickup_date || null,
        plannedPickupDate: planned_pickup_date || null,
        user: req.user
      });

      return res.json({
        success: true,
        message: 'Status Saldo Deposit berhasil diperbarui.',
        data: result
      });
    } catch (error) {
      if (error.statusCode) {
        return res.status(error.statusCode).json({ success: false, message: error.message });
      }
      next(error);
    }
  },

  // POST /api/cashier-reports/orders/preview-excel
  previewOrderExcel: async (req, res, next) => {
    try {
      const branchId = resolveBranchId(req);
      if (!branchId) {
        return res.status(400).json({ success: false, message: 'Branch ID wajib dipilih.' });
      }

      const hasAccess = await Branch.userHasAccess(req.userId, branchId, req.user.role);
      if (!hasAccess) {
        return res.status(403).json({ success: false, message: 'Anda tidak memiliki akses ke cabang ini.' });
      }

      if (!req.file || !req.file.buffer) {
        return res.status(400).json({ success: false, message: 'File Excel (.xlsx / .xls / .csv) wajib diunggah.' });
      }

      const tableType = String(req.body?.table_type || req.query.table_type || '').trim();
      const requestedSheetName = req.body?.sheet_name || req.query.sheet_name || null;

      const data = await parseOrderExcelPreview({
        buffer: req.file.buffer,
        branchId,
        tableType,
        requestedSheetName: requestedSheetName ? String(requestedSheetName) : null
      });

      return res.json({ success: true, data });
    } catch (error) {
      if (error.statusCode) {
        return res.status(error.statusCode).json({ success: false, message: error.message });
      }
      next(error);
    }
  },

  // GET /api/cashier-reports/orders/template-excel?table_type=...&branch_name=...
  downloadOrderExcelTemplate: async (req, res, next) => {
    try {
      const tableType = String(req.query.table_type || '').trim();
      const branchName = String(req.query.branch_name || '').trim();
      const { buffer, fileName } = await buildOrderExcelTemplate({ tableType, branchName });

      res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
      res.setHeader('Content-Disposition', `attachment; filename="${fileName}"`);
      return res.send(Buffer.from(buffer));
    } catch (error) {
      if (error.statusCode) {
        return res.status(error.statusCode).json({ success: false, message: error.message });
      }
      next(error);
    }
  },

  // GET /api/cashier-reports/export-excel?date=YYYY-MM-DD&scope=daily|monthly|range&start_date=YYYY-MM-DD&end_date=YYYY-MM-DD&branch_id=...
  exportExcel: async (req, res, next) => {
    try {
      const branchId = resolveBranchId(req);
      if (!branchId) {
        return res.status(400).json({ success: false, message: 'Branch ID wajib dipilih.' });
      }

      const hasAccess = await Branch.userHasAccess(req.userId, branchId, req.user.role);
      if (!hasAccess) {
        return res.status(403).json({ success: false, message: 'Anda tidak memiliki akses ke cabang ini.' });
      }

      const rawScope = String(req.query.scope || 'daily').toLowerCase();
      const scope = rawScope === 'monthly' ? 'monthly' : rawScope === 'range' ? 'range' : 'daily';

      const dateParam = String(req.query.date || new Date().toISOString().slice(0, 10)).slice(0, 10);
      if (scope !== 'range' && !/^\d{4}-\d{2}-\d{2}$/.test(dateParam)) {
        return res.status(400).json({ success: false, message: 'Format tanggal tidak valid (YYYY-MM-DD).' });
      }

      const branch = await Branch.findById(branchId);
      const branchName = branch?.name || `Cabang ${branchId}`;
      const safeSlug = String(branchName).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'outlet';

      const fetchReportsInBatches = async (dates, batchSize = 5) => {
        const results = [];
        for (let i = 0; i < dates.length; i += batchSize) {
          const slice = dates.slice(i, i + batchSize);
          const chunk = await Promise.all(
            slice.map((d) => CashierReport.getDailyReport(branchId, d, { includeBosgil: true }))
          );
          results.push(...chunk);
        }
        return results;
      };

      let dailyReports = [];
      let label = dateParam;

      if (scope === 'range') {
        const startDate = String(req.query.start_date || '').slice(0, 10);
        const endDate = String(req.query.end_date || '').slice(0, 10);
        if (!/^\d{4}-\d{2}-\d{2}$/.test(startDate) || !/^\d{4}-\d{2}-\d{2}$/.test(endDate)) {
          return res.status(400).json({ success: false, message: 'Format rentang tanggal tidak valid (YYYY-MM-DD).' });
        }
        if (startDate > endDate) {
          return res.status(400).json({ success: false, message: 'Tanggal awal tidak boleh lebih besar dari tanggal akhir.' });
        }
        const diffDays = Math.floor((new Date(endDate).getTime() - new Date(startDate).getTime()) / 86400000) + 1;
        if (diffDays > 93) {
          return res.status(400).json({ success: false, message: 'Rentang tanggal maksimal 93 hari per export.' });
        }

        const rangeRows = await query(
          `SELECT report_date
           FROM cashier_daily_reports
           WHERE branch_id = ?
             AND report_date >= ?
             AND report_date <= ?
           ORDER BY report_date ASC`,
          [branchId, startDate, endDate]
        );
        const dates = Array.from(
          new Set(
            (rangeRows || [])
              .map((r) => (r.report_date ? String(r.report_date).slice(0, 10) : ''))
              .filter((d) => /^\d{4}-\d{2}-\d{2}$/.test(d))
          )
        ).sort((a, b) => a.localeCompare(b));

        if (dates.length === 0) {
          return res.status(404).json({ success: false, message: 'Tidak ada laporan kasir pada rentang tanggal tersebut.' });
        }

        label = startDate === endDate ? startDate : `${startDate}_sd_${endDate}`;
        dailyReports = await fetchReportsInBatches(dates);
      } else if (scope === 'monthly') {
        const [yStr, mStr] = dateParam.split('-');
        const year = parseInt(yStr, 10);
        const month = parseInt(mStr, 10);
        label = `${yStr}-${mStr}`;
        const monthlyRows = await CashierReport.listByMonth({ branchId, month, year });
        const dates = Array.from(
          new Set(
            (monthlyRows || [])
              .map((r) => (r.report_date ? String(r.report_date).slice(0, 10) : ''))
              .filter((d) => /^\d{4}-\d{2}-\d{2}$/.test(d))
          )
        ).sort((a, b) => a.localeCompare(b));

        if (dates.length === 0) {
          dates.push(dateParam);
        }

        dailyReports = await fetchReportsInBatches(dates);
      } else {
        const single = await CashierReport.getDailyReport(branchId, dateParam, { includeBosgil: true });
        dailyReports = [single];
      }

      const buffer = await buildCashierReportExcelBuffer({
        dailyReports,
        branchName,
        scope,
        label
      });

      const fileName = `laporan-kasir-${safeSlug}-${label}.xlsx`;
      res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
      res.setHeader('Content-Disposition', `attachment; filename="${fileName}"`);
      return res.send(buffer);
    } catch (error) {
      if (error.statusCode) {
        return res.status(error.statusCode).json({ success: false, message: error.message });
      }
      next(error);
    }
  },

  exportImage: async (req, res, next) => {
    try {
      const branchId = resolveBranchId(req);
      if (!branchId) {
        return res.status(400).json({ success: false, message: 'Branch ID wajib dipilih.' });
      }

      const hasAccess = await Branch.userHasAccess(req.userId, branchId, req.user.role);
      if (!hasAccess) {
        return res.status(403).json({ success: false, message: 'Anda tidak memiliki akses ke cabang ini.' });
      }

      const dateParam = String(req.query.date || new Date().toISOString().slice(0, 10)).slice(0, 10);
      if (!/^\d{4}-\d{2}-\d{2}$/.test(dateParam)) {
        return res.status(400).json({ success: false, message: 'Format tanggal tidak valid (YYYY-MM-DD).' });
      }

      const branch = await Branch.findById(branchId);
      const branchName = branch?.name || `Cabang ${branchId}`;
      const safeSlug = String(branchName).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'outlet';

      const dailyReport = await CashierReport.getDailyReport(branchId, dateParam, { includeBosgil: true });
      const buffer = await buildCashierReportImageBuffer({
        dailyReport,
        branchName,
        dateParam
      });

      const fileName = `laporan-kasir-${safeSlug}-${dateParam}.jpg`;
      res.setHeader('Content-Type', 'image/jpeg');
      res.setHeader('Content-Disposition', `attachment; filename="${fileName}"`);
      return res.send(buffer);
    } catch (error) {
      if (error.statusCode) {
        return res.status(error.statusCode).json({ success: false, message: error.message });
      }
      next(error);
    }
  },

  // PUT /api/cashier-reports/lock
  toggleDateLock: async (req, res, next) => {
    try {
      if (!REVIEWER_ROLES.has(req.user.role)) {
        return res.status(403).json({
          success: false,
          message: 'Hanya Admin / Owner / Co-Owner yang dapat mengunci atau membuka kunci laporan kasir.'
        });
      }

      if (req.user.role === 'admin' && req.user.can_edit === false) {
        return res.status(403).json({
          success: false,
          message: 'Akses Ditolak: Akun Admin Anda tidak memiliki izin mengunci/membuka laporan kasir.'
        });
      }

      const branchId = resolveBranchId(req);
      if (!branchId) {
        return res.status(400).json({ success: false, message: 'Branch ID wajib dipilih.' });
      }

      const hasAccess = await Branch.userHasAccess(req.userId, branchId, req.user.role);
      if (!hasAccess) {
        return res.status(403).json({ success: false, message: 'Anda tidak memiliki akses ke cabang ini.' });
      }

      const { report_date: reportDate, is_locked: isLocked } = req.body || {};
      const dateOnly = reportDate ? String(reportDate).slice(0, 10) : '';
      if (!/^\d{4}-\d{2}-\d{2}$/.test(dateOnly)) {
        return res.status(400).json({ success: false, message: 'Format tanggal laporan tidak valid (YYYY-MM-DD).' });
      }

      const data = await CashierReport.toggleDateLock({
        branchId,
        reportDate: dateOnly,
        isLocked: Boolean(isLocked),
        user: req.user
      });

      cashierRealtime.broadcastLockChanged(branchId, dateOnly, {
        changedBy: {
          id: req.user.id,
          name: req.user.name || req.user.email || 'User',
          role: req.user.role
        },
        isLocked: Boolean(isLocked),
        lockedByName: req.user.name || req.user.email || 'User'
      });

      return res.json({
        success: true,
        message: Boolean(isLocked)
          ? `Laporan tanggal ${dateOnly} dikunci. Kasir tidak dapat mengubah data pada tanggal ini.`
          : `Kunci laporan tanggal ${dateOnly} dibuka.`,
        data
      });
    } catch (error) {
      if (error.statusCode) {
        return res.status(error.statusCode).json({ success: false, message: error.message });
      }
      next(error);
    }
  }
};

module.exports = cashierReportController;
