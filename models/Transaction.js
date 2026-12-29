const { query, transaction: dbTransaction } = require('../config/database');
const {
  getTidAggPb1SelectSql,
  getTscAggJoinSql,
  getTscAggParams,
  getOuterAggPb1SelectSql,
  getTransactionPb1SubquerySql,
  getTransactionTaxableAmountSubquerySql
} = require('../utils/pb1Helper');
const { ensurePerformanceIndexesOnce } = require('../utils/performanceIndexes');

class Transaction {
  // Find by ID
  static async findById(id, includeDeleted = false) {
    const results = await query(
      `SELECT t.*, c.name as category_name, c.min_attachment as category_min_attachment, COALESCE(u.name, u.email) as user_name,
              mp.nama as mitra_piutang_nama, ba.name as bank_account_name, ba.type as bank_account_type
       FROM transactions t
       LEFT JOIN categories c ON t.category_id = c.id
       LEFT JOIN users u ON t.user_id = u.id
       LEFT JOIN mitra_piutang mp ON t.mitra_piutang_id = mp.id
       LEFT JOIN bank_accounts ba ON t.bank_account_id = ba.id
       WHERE t.id = ? ${includeDeleted ? '' : 'AND t.status_deleted = false'}`,
      [id]
    );

    if (results.length === 0) return null;

    const transaction = results[0];

    // Fetch multi-mitra details
    const mitraDetails = await query(
      `SELECT tmd.*, mp.nama as mitra_nama
       FROM transaction_mitra_details tmd
       JOIN mitra_piutang mp ON tmd.mitra_piutang_id = mp.id
       WHERE tmd.transaction_id = ?`,
      [id]
    );

    transaction.mitra_details = mitraDetails;

    // Fetch savings details
    const savingsDetails = await query(
      `SELECT tsd.*, c.name as category_name
       FROM transaction_savings_details tsd
       JOIN categories c ON tsd.category_id = c.id
       WHERE tsd.transaction_id = ?`,
      [id]
    );
    transaction.savings_details = savingsDetails;

    // Fetch petty cash top-up details
    const pettyCashDetails = await query(
      `SELECT pct.id, pct.petty_cash_id, pct.amount, pc.name as petty_cash_name
       FROM petty_cash_transactions pct
       JOIN petty_cashes pc ON pct.petty_cash_id = pc.id
       WHERE pct.source_transaction_id = ? AND pct.status_deleted = 0`,
      [id]
    );
    transaction.petty_cash_details = pettyCashDetails;

    // Fetch income details
    const incomeDetails = await query(
      `SELECT tid.*, pm.name as payment_method_name, pm.is_taxable as is_taxable, pm.is_taxable as payment_method_is_taxable, ba.name as bank_account_name, ba.type as bank_account_type
       FROM transaction_income_details tid
       JOIN payment_methods pm ON tid.payment_method_id = pm.id
       LEFT JOIN bank_accounts ba ON tid.bank_account_id = ba.id
       WHERE tid.transaction_id = ?`,
      [id]
    );
    transaction.income_details = incomeDetails;

    if (transaction.type === 'income') {
      const hasPositiveExactPb1 = incomeDetails.some(
        item => item.pb1_amount !== null && item.pb1_amount !== undefined && parseFloat(item.pb1_amount) > 0
      );
      if (hasPositiveExactPb1) {
        transaction.pb1 = Math.round(incomeDetails.reduce((sum, item) => {
          if (item.pb1_amount !== null && item.pb1_amount !== undefined) {
            return sum + (parseFloat(item.pb1_amount) || 0);
          }
          if (item.is_taxable === 1 || item.is_taxable === true) {
            const rowBase = parseFloat(item.amount_app) > 0 ? parseFloat(item.amount_app) : parseFloat(item.amount_cashier || 0);
            return sum + Math.round((rowBase * 10) / 110);
          }
          return sum;
        }, 0));
      } else if (!(parseFloat(transaction.pb1) > 0)) {
        const hasTaxableWithNullPb1 = incomeDetails.some(
          item => (item.is_taxable === 1 || item.is_taxable === true) && (item.pb1_amount === null || item.pb1_amount === undefined)
        );
        const hasAnyExplicitPb1 = incomeDetails.some(
          item => item.pb1_amount !== null && item.pb1_amount !== undefined
        );
        if (!hasAnyExplicitPb1 || hasTaxableWithNullPb1) {
          const taxableBase = incomeDetails.reduce((sum, item) => {
            if (item.is_taxable === 1 || item.is_taxable === true) {
              const rowBase = parseFloat(item.amount_app) > 0 ? parseFloat(item.amount_app) : parseFloat(item.amount_cashier || 0);
              return sum + rowBase;
            }
            return sum;
          }, 0);
          if (taxableBase > 0) {
            transaction.pb1 = Math.round((taxableBase * 10) / 110);
          }
        } else {
          transaction.pb1 = 0;
        }
      }
      if (transaction.total_customer && Number(transaction.total_customer) > 0) {
        const effPb1 = parseFloat(transaction.pb1 || 0);
        const netAmt = Math.max(0, Math.abs(parseFloat(transaction.amount || 0)) - effPb1);
        transaction.apc = Math.round(netAmt / Number(transaction.total_customer));
      }
    }

    // Fetch sales channel details (prioritize linked transaction_income_details payment_method_id as single source of truth)
    const salesChannelDetails = await query(
      `SELECT tsc.id, tsc.transaction_id, tsc.sales_channel_id,
              COALESCE(tid_direct.payment_method_id, tsc.payment_method_id) as payment_method_id,
              tsc.transaction_income_detail_id, tsc.amount, tsc.pb1_amount, tsc.created_at, tsc.updated_at,
              sc.name as sales_channel_name, pm.name as payment_method_name, pm.is_taxable as payment_method_is_taxable
       FROM transaction_sales_channels tsc
       JOIN sales_channels sc ON tsc.sales_channel_id = sc.id
       LEFT JOIN transaction_income_details tid_direct ON tsc.transaction_income_detail_id = tid_direct.id
       LEFT JOIN payment_methods pm ON COALESCE(tid_direct.payment_method_id, tsc.payment_method_id) = pm.id
       WHERE tsc.transaction_id = ?`,
      [id]
    );
    transaction.sales_channel_details = salesChannelDetails;

    // Align transaction.pb1 & apc with Sales Channel breakdown when sales_channel_details exist
    if (transaction.type === 'income' && salesChannelDetails.length > 0) {
      const groupedScMap = new Map();
      const singleTidPmTaxable =
        incomeDetails.length === 1
          ? (incomeDetails[0].is_taxable === 1 || incomeDetails[0].is_taxable === true)
          : false;

      for (const sc of salesChannelDetails) {
        const chId = sc.sales_channel_id;
        const rawAmount = parseFloat(sc.amount || 0) || 0;
        const hasExact = sc.pb1_amount !== null && sc.pb1_amount !== undefined && sc.pb1_amount !== '';
        const exactPb1 = hasExact ? (parseFloat(sc.pb1_amount) || 0) : 0;
        const isTax =
          sc.payment_method_id || sc.transaction_income_detail_id
            ? (sc.payment_method_is_taxable === 1 || sc.payment_method_is_taxable === true)
            : singleTidPmTaxable;

        if (!groupedScMap.has(chId)) {
          groupedScMap.set(chId, {
            has_exact_pb1: false,
            exact_pb1_sum: 0,
            taxable_gross: 0
          });
        }
        const g = groupedScMap.get(chId);
        if (hasExact) {
          g.has_exact_pb1 = true;
          g.exact_pb1_sum += exactPb1;
          if (exactPb1 > 0 || isTax) g.taxable_gross += rawAmount;
        } else if (isTax) {
          g.taxable_gross += rawAmount;
          g.exact_pb1_sum += Math.round((rawAmount * 10) / 110);
        }
      }

      const scGroups = Array.from(groupedScMap.values());
      const txHasAnyExactPb1 = scGroups.some((g) => g.has_exact_pb1);
      const scPb1Sum = scGroups.reduce((sum, g) => {
        if (txHasAnyExactPb1) return sum + Math.round(g.exact_pb1_sum);
        return sum + (g.taxable_gross > 0 ? Math.round((g.taxable_gross * 10) / 110) : 0);
      }, 0);

      const curPb1 = parseFloat(transaction.pb1 || 0) || 0;
      if (txHasAnyExactPb1 || !(curPb1 > 0) || Math.abs(curPb1 - scPb1Sum) > 5) {
        transaction.pb1 = scPb1Sum;
      }

      if (transaction.total_customer && Number(transaction.total_customer) > 0) {
        const effPb1 = parseFloat(transaction.pb1 || 0);
        const netAmt = Math.max(0, Math.abs(parseFloat(transaction.amount || 0)) - effPb1);
        transaction.apc = Math.round(netAmt / Number(transaction.total_customer));
      }
    }

    // Fetch product items
    const productItems = await query(
      `SELECT tpi.*, p.name as product_name, pb.name as brand_name
       FROM transaction_product_items tpi
       JOIN products p ON tpi.product_id = p.id
       LEFT JOIN product_brands pb ON tpi.brand_id = pb.id
       WHERE tpi.transaction_id = ?
       ORDER BY tpi.id ASC`,
      [id]
    );
    transaction.product_items = productItems;

    // SYNC: If it's a debt payment but has no multi-mitra details,
    // synthesize a virtual detail from the main transaction fields
    // to ensure Repayment (Pelunasan) and UI logic work as expected.
    if (transaction.is_debt_payment && transaction.mitra_piutang_id && mitraDetails.length === 0) {
      transaction.mitra_details = [{
        transaction_id: transaction.id,
        mitra_piutang_id: transaction.mitra_piutang_id,
        mitra_nama: transaction.mitra_piutang_nama,
        amount: transaction.amount,
        paid_amount: transaction.paid_amount || 0,
        remaining_debt: transaction.remaining_debt || 0
      }];
    }

    // Fetch repayments
    const repayments = await query(
      `SELECT tr.*, mp.nama as mitra_nama, COALESCE(u.name, u.email) as user_name,
              t_inc.bank_account_id, ba.name as bank_account_name
       FROM transaction_repayments tr
       JOIN mitra_piutang mp ON tr.mitra_piutang_id = mp.id
       LEFT JOIN users u ON tr.user_id = u.id
       LEFT JOIN transactions t_inc ON tr.income_transaction_id = t_inc.id
       LEFT JOIN bank_accounts ba ON t_inc.bank_account_id = ba.id
       WHERE tr.transaction_id = ? AND tr.deleted_at IS NULL
       ORDER BY tr.payment_date DESC, tr.created_at DESC`,
      [id]
    );
    transaction.repayments = repayments.map((r) => ({
      ...r,
      is_writeoff: Boolean(r.is_writeoff)
    }));

    // Fetch refunds
    const refunds = await query(
      `SELECT tr.*, COALESCE(u.name, u.email) as user_name
       FROM transaction_refunds tr
       LEFT JOIN users u ON tr.user_id = u.id
       WHERE tr.transaction_id = ?
       ORDER BY tr.refund_date DESC, tr.created_at DESC`,
      [id]
    );
    transaction.refunds = refunds;
    const totalRefund = refunds.reduce((sum, r) => sum + parseFloat(r.amount || 0), 0);
    transaction.total_refund = totalRefund;
    transaction.original_amount = parseFloat(transaction.amount || 0) + totalRefund;
    transaction.net_amount = parseFloat(transaction.amount || 0);

    return transaction;
  }

  // Find by External Reference ID (Idempotency)
  static async findByExternalReference(externalReferenceId) {
    if (!externalReferenceId) return null;
    const results = await query(
      `SELECT t.*, c.name as category_name, ba.name as bank_account_name, ba.type as bank_account_type
       FROM transactions t
       LEFT JOIN categories c ON t.category_id = c.id
       LEFT JOIN bank_accounts ba ON t.bank_account_id = ba.id
       WHERE t.external_reference_id = ? AND t.status_deleted = false
       LIMIT 1`,
      [externalReferenceId]
    );
    return results[0] || null;
  }

  // Find all (with filters)
  static async findAll({
    userId,
    branchId,  // Required for branch isolation (single)
    branchIds = null, // Optional array of branch IDs for multi-branch consolidation
    type,
    category,
    categories = null,
    search = null,
    lampiranStatus = null,
    startDate,
    endDate,
    sort = 'terbaru',
    includeDeleted = false,
    onlyDeleted = false,
    page = 1,
    limit = 20,
    offset: explicitOffset = null,
    excludeFolders = false,
    onlyFolders = false,
    isUmum = undefined,
    mitraPiutangId = null,
    hasPb1 = false,
    isPb1Payment = undefined,
    paymentMethodId = null,
    paymentMethodCategoryId = null,
    includeIncomeDetails = false,
    includeProductItems = false,
    isDraft = undefined,
    includeDraft = false
  } = {}) {
    await ensurePerformanceIndexesOnce();

    let selectFields = `
      SELECT t.*, b.name as branch_name, b.code as branch_code,
             c.name as category_name, c.min_attachment as category_min_attachment, COALESCE(u.name, u.email) as user_name,
             mp.nama as mitra_piutang_nama,
             COALESCE(ba.name, tid_agg.bank_account_names) as bank_account_name,
             COALESCE(ba.type, tid_agg.bank_account_type) as bank_account_type,
             tr_notif.transaction_id as parent_transaction_id,
             COALESCE(t_parent.transaction_date, mp_notif.initial_balance_date) as parent_transaction_date,
             COALESCE(tr_sum.total_repayment, 0) as total_repayment,
             COALESCE(t_ref.total_refund, 0) as total_refund,
             COALESCE(t_future_ref.total_future_refund, 0) as future_refund,
             (ABS(t.amount) + COALESCE(t_ref.total_refund, 0)) as original_amount,
             (ABS(t.amount) + COALESCE(t_future_ref.total_future_refund, 0)) as net_amount,
             /* Standardized dynamic PB1 calculation (matches Sales Channel rules when tsc exists) */
             ${getOuterAggPb1SelectSql('t', 'tid_agg', 'tsc_agg')}
    `;
    let joinDetails = '';
    const joinDetailsParams = [];

    // Validate Branch ID / Branch IDs upfront so subqueries are also branch-scoped
    let validBranchParams = [];
    let mainBranchClause = '';
    let subBranchClause = '';

    if (branchIds && Array.isArray(branchIds) && branchIds.length > 0) {
      const validIds = branchIds.map(id => parseInt(id)).filter(id => !isNaN(id) && id > 0);
      if (validIds.length === 0) {
        throw new Error('Valid Branch IDs required');
      }
      const placeholders = validIds.map(() => '?').join(',');
      validBranchParams = validIds;
      mainBranchClause = `t.branch_id IN (${placeholders})`;
      subBranchClause = `t_sub.branch_id IN (${placeholders})`;
    } else if (branchId !== undefined && branchId !== null) {
      const validBranchId = parseInt(branchId);
      if (isNaN(validBranchId) || validBranchId <= 0) {
        throw new Error(`Invalid Branch ID: ${branchId}`);
      }
      validBranchParams = [validBranchId];
      mainBranchClause = 't.branch_id = ?';
      subBranchClause = 't_sub.branch_id = ?';
    } else {
      throw new Error('Branch ID or branchIds is required for Transaction.findAll');
    }

    const categoryName = (category && typeof category === 'string' && category.trim() !== '') ? category.trim() : null;

    if (categoryName) {
      selectFields += `, 
             /* If filtered by category, use the specific amount from savings details if available */
             CASE 
               WHEN tsd.amount IS NOT NULL THEN tsd.amount 
               ELSE t.amount 
             END as amount`;

      joinDetails += ` LEFT JOIN transaction_savings_details tsd ON t.id = tsd.transaction_id AND EXISTS (SELECT 1 FROM categories c2 WHERE c2.id = tsd.category_id AND (c2.name = ? OR c2.parent_id IN (SELECT id FROM categories WHERE name = ?)))`;
      joinDetailsParams.push(categoryName, categoryName);
    }

    if (mitraPiutangId !== null && mitraPiutangId !== undefined) {
      const validMitraId = parseInt(mitraPiutangId);
      selectFields += `, 
             /* If filtered by mitra piutang, use the specific amount and remaining debt for this mitra */
             CASE 
               WHEN tmd_filter.id IS NOT NULL THEN tmd_filter.amount 
               ELSE t.amount 
             END as amount,
             CASE 
               WHEN tmd_filter.id IS NOT NULL THEN tmd_filter.remaining_debt 
               ELSE t.remaining_debt 
             END as remaining_debt,
             CASE 
               WHEN tmd_filter.id IS NOT NULL THEN tmd_filter.paid_amount 
               ELSE t.paid_amount 
             END as paid_amount`;

      joinDetails += ` LEFT JOIN transaction_mitra_details tmd_filter ON t.id = tmd_filter.transaction_id AND tmd_filter.mitra_piutang_id = ?`;
      joinDetailsParams.push(validMitraId);
    }

    // Match parent date/status/draft filters inside derived tables so MySQL aggregates only the active window instead of full branch history
    let subExtraClause = '';
    const subExtraParams = [];
    if (!includeDeleted && !onlyDeleted) {
      subExtraClause += ' AND t_sub.status_deleted = false';
    } else if (onlyDeleted) {
      subExtraClause += ' AND t_sub.status_deleted = true';
    }
    if (isDraft === true || isDraft === 'true') {
      subExtraClause += ' AND t_sub.is_draft = true';
    } else if (!includeDraft) {
      subExtraClause += ' AND (t_sub.is_draft = false OR t_sub.is_draft IS NULL)';
    }
    if (startDate && typeof startDate === 'string' && startDate.trim() !== '') {
      subExtraClause += ' AND t_sub.transaction_date >= ?';
      subExtraParams.push(startDate.trim() + ' 00:00:00');
    }
    if (endDate && typeof endDate === 'string' && endDate.trim() !== '') {
      subExtraClause += ' AND t_sub.transaction_date <= ?';
      subExtraParams.push(endDate.trim() + ' 23:59:59');
    }

    let joinFutureRefund = '';
    const futureRefundParams = [];
    if (endDate && typeof endDate === 'string' && endDate.trim() !== '') {
      const parsedEnd = endDate.trim().split(' ')[0].split('T')[0];
      joinFutureRefund = `
        LEFT JOIN (
          SELECT tref.transaction_id, SUM(tref.amount) as total_future_refund 
          FROM transaction_refunds tref
          JOIN transactions t_sub ON t_sub.id = tref.transaction_id
          WHERE tref.refund_date > ? AND ${subBranchClause}${subExtraClause}
          GROUP BY tref.transaction_id
        ) t_future_ref ON t.id = t_future_ref.transaction_id
      `;
      futureRefundParams.push(parsedEnd, ...validBranchParams, ...subExtraParams);
    } else {
      joinFutureRefund = `
        LEFT JOIN (
          SELECT NULL as transaction_id, 0 as total_future_refund
        ) t_future_ref ON 1=0
      `;
    }

    const tscScopeWhere = `${subBranchClause}${subExtraClause}`;
    const tscParams = getTscAggParams([...validBranchParams, ...subExtraParams]);

    const params = [
      ...validBranchParams, ...subExtraParams, // tid_agg
      ...tscParams, // tsc_agg
      ...validBranchParams, ...subExtraParams, // tr_sum
      ...validBranchParams, ...subExtraParams, // t_ref
      ...joinDetailsParams, // joinDetails
      ...futureRefundParams, // joinFutureRefund
      ...validBranchParams  // main WHERE branch filter
    ];

    let sql = `
      ${selectFields}
      FROM transactions t
      LEFT JOIN branches b ON t.branch_id = b.id
      LEFT JOIN categories c ON t.category_id = c.id
      LEFT JOIN users u ON t.user_id = u.id
      LEFT JOIN mitra_piutang mp ON t.mitra_piutang_id = mp.id
      LEFT JOIN bank_accounts ba ON t.bank_account_id = ba.id
      LEFT JOIN (
        SELECT tid.transaction_id,
               GROUP_CONCAT(DISTINCT ba_sub.name SEPARATOR ', ') as bank_account_names,
               MAX(ba_sub.type) as bank_account_type,
               ${getTidAggPb1SelectSql('tid', 'pm')}
        FROM transaction_income_details tid
        JOIN transactions t_sub ON t_sub.id = tid.transaction_id
        LEFT JOIN bank_accounts ba_sub ON tid.bank_account_id = ba_sub.id
        LEFT JOIN payment_methods pm ON tid.payment_method_id = pm.id
        WHERE ${subBranchClause}${subExtraClause}
        GROUP BY tid.transaction_id
      ) tid_agg ON t.id = tid_agg.transaction_id
      ${getTscAggJoinSql('tsc_agg', tscScopeWhere, 't')}
      LEFT JOIN transaction_repayments tr_notif ON t.id = tr_notif.income_transaction_id AND tr_notif.deleted_at IS NULL
      LEFT JOIN transactions t_parent ON tr_notif.transaction_id = t_parent.id
      LEFT JOIN mitra_piutang mp_notif ON tr_notif.transaction_id IS NULL AND tr_notif.mitra_piutang_id = mp_notif.id
      LEFT JOIN (
        SELECT tr.transaction_id, SUM(tr.amount) as total_repayment 
        FROM transaction_repayments tr
        JOIN transactions t_sub ON t_sub.id = tr.transaction_id
        WHERE ${subBranchClause}${subExtraClause} AND tr.deleted_at IS NULL
        GROUP BY tr.transaction_id
      ) tr_sum ON t.id = tr_sum.transaction_id
      LEFT JOIN (
        SELECT tref.transaction_id, SUM(tref.amount) as total_refund 
        FROM transaction_refunds tref
        JOIN transactions t_sub ON t_sub.id = tref.transaction_id
        WHERE ${subBranchClause}${subExtraClause}
        GROUP BY tref.transaction_id
      ) t_ref ON t.id = t_ref.transaction_id
      ${joinDetails}
      ${joinFutureRefund}
      WHERE 1=1 AND ${mainBranchClause}
    `;

    if (userId !== undefined && userId !== null) {
      const validUserId = parseInt(userId);
      if (!isNaN(validUserId)) {
        sql += ' AND t.user_id = ?';
        params.push(validUserId);
      }
    }

    if (!includeDeleted && !onlyDeleted) {
      sql += ' AND t.status_deleted = false';
    } else if (onlyDeleted) {
      sql += ' AND t.status_deleted = true';
    }

    if (isDraft === true || isDraft === 'true') {
      sql += ' AND t.is_draft = true';
    } else if (!includeDraft) {
      sql += ' AND (t.is_draft = false OR t.is_draft IS NULL)';
    }

    if (type && typeof type === 'string' && type.trim() !== '') {
      sql += ' AND t.type = ?';
      params.push(type.trim());
    }

    if (category && typeof category === 'string' && category.trim() !== '') {
      sql += ` AND (
        c.name = ? 
        OR c.parent_id IN (SELECT id FROM categories WHERE name = ?)
        OR EXISTS (SELECT 1 FROM transaction_savings_details tsd JOIN categories c2 ON tsd.category_id = c2.id WHERE tsd.transaction_id = t.id AND (c2.name = ? OR c2.parent_id IN (SELECT id FROM categories WHERE name = ?)))
      )`;
      params.push(category.trim(), category.trim(), category.trim(), category.trim());
    }

    if (Array.isArray(categories) && categories.length > 0) {
      const cleanCats = categories.map(c => String(c).trim()).filter(Boolean);
      if (cleanCats.length > 0) {
        const placeholders = cleanCats.map(() => '?').join(',');
        sql += ` AND (
          c.name IN (${placeholders})
          OR c.parent_id IN (SELECT id FROM categories WHERE name IN (${placeholders}))
          OR EXISTS (
            SELECT 1 FROM transaction_savings_details tsd
            JOIN categories c2 ON tsd.category_id = c2.id
            WHERE tsd.transaction_id = t.id
              AND (c2.name IN (${placeholders}) OR c2.parent_id IN (SELECT id FROM categories WHERE name IN (${placeholders})))
          )
        )`;
        params.push(...cleanCats, ...cleanCats, ...cleanCats, ...cleanCats);
      }
    }

    if (search && typeof search === 'string' && search.trim() !== '') {
      const likeTerm = `%${search.trim()}%`;
      sql += ` AND (
        c.name LIKE ?
        OR t.note LIKE ?
        OR COALESCE(u.name, u.email) LIKE ?
        OR b.name LIKE ?
        OR b.code LIKE ?
        OR COALESCE(ba.name, tid_agg.bank_account_names) LIKE ?
      )`;
      params.push(likeTerm, likeTerm, likeTerm, likeTerm, likeTerm, likeTerm);
    }

    if (lampiranStatus === 'Merah') {
      sql += ` AND c.min_attachment > 0 AND tr_notif.transaction_id IS NULL AND (t.lampiran IS NULL OR t.lampiran = '' OR t.lampiran = '[]')`;
    } else if (lampiranStatus === 'Kuning') {
      sql += ` AND c.min_attachment > 0 AND tr_notif.transaction_id IS NULL AND t.lampiran IS NOT NULL AND t.lampiran != '' AND t.lampiran != '[]' AND (CASE WHEN JSON_VALID(t.lampiran) AND JSON_TYPE(t.lampiran) = 'ARRAY' THEN JSON_LENGTH(t.lampiran) ELSE 1 END) < c.min_attachment`;
    } else if (lampiranStatus === 'Hijau') {
      sql += ` AND c.min_attachment > 0 AND tr_notif.transaction_id IS NULL AND t.lampiran IS NOT NULL AND t.lampiran != '' AND t.lampiran != '[]' AND (CASE WHEN JSON_VALID(t.lampiran) AND JSON_TYPE(t.lampiran) = 'ARRAY' THEN JSON_LENGTH(t.lampiran) ELSE 1 END) >= c.min_attachment`;
    }

    if (startDate && typeof startDate === 'string' && startDate.trim() !== '') {
      // Use simple date comparison without CAST for better compatibility
      sql += ' AND t.transaction_date >= ?';
      params.push(startDate.trim() + ' 00:00:00');
    }

    if (endDate && typeof endDate === 'string' && endDate.trim() !== '') {
      // Use simple date comparison without CAST for better compatibility
      sql += ' AND t.transaction_date <= ?';
      params.push(endDate.trim() + ' 23:59:59');
    }

    if (isUmum !== undefined) {
      sql += ' AND t.is_umum = ?';
      params.push(isUmum === 'true' || isUmum === true || isUmum === 1);
    } else if (excludeFolders) {
      // User requested everything in dashboard, including internal folder transactions
      // So we don't apply the is_umum = true filter here anymore
    } else if (onlyFolders) {
      sql += ' AND t.is_umum = false';
    }

    if (mitraPiutangId !== null && mitraPiutangId !== undefined) {
      sql += ` AND (t.mitra_piutang_id = ? OR tmd_filter.id IS NOT NULL)`;
      params.push(mitraPiutangId);
    }

    if (hasPb1) {
      sql += ` AND (
        t.pb1 > 0 
        OR t.is_pb1_payment = true 
        OR EXISTS (
          SELECT 1 FROM transaction_income_details tid
          JOIN payment_methods pm ON tid.payment_method_id = pm.id
          WHERE tid.transaction_id = t.id AND pm.is_taxable = 1
        )
      )`;
    }

    if (isPb1Payment !== undefined) {
      sql += ' AND t.is_pb1_payment = ?';
      params.push(isPb1Payment === 'true' || isPb1Payment === true || isPb1Payment === 1);
    }

    if (paymentMethodId) {
      sql += ` AND EXISTS (SELECT 1 FROM transaction_income_details tid WHERE tid.transaction_id = t.id AND tid.payment_method_id = ?)`;
      params.push(paymentMethodId);
    }

    if (paymentMethodCategoryId) {
      if (paymentMethodCategoryId === 'null') {
        sql += ` AND EXISTS (
          SELECT 1 FROM transaction_income_details tid 
          JOIN payment_methods pm ON tid.payment_method_id = pm.id 
          WHERE tid.transaction_id = t.id AND pm.category_id IS NULL
        )`;
      } else {
        sql += ` AND EXISTS (
          SELECT 1 FROM transaction_income_details tid 
          JOIN payment_methods pm ON tid.payment_method_id = pm.id 
          WHERE tid.transaction_id = t.id AND pm.category_id = ?
        )`;
        params.push(paymentMethodCategoryId);
      }
    }

    // Sort
    if (sort === 'terbaru') {
      sql += ' ORDER BY t.transaction_date DESC, t.created_at DESC';
    } else {
      sql += ' ORDER BY t.transaction_date ASC, t.created_at ASC';
    }

    // Pagination - ensure limit and offset are valid integers
    const validLimit = parseInt(limit);
    const validPage = parseInt(page);
    const parsedOffset = explicitOffset !== null && explicitOffset !== undefined ? parseInt(explicitOffset) : NaN;
    const finalLimit = (!isNaN(validLimit) && validLimit > 0) ? validLimit : 20;
    const finalPage = (!isNaN(validPage) && validPage > 0) ? validPage : 1;
    const offset = (!isNaN(parsedOffset) && parsedOffset >= 0) ? parsedOffset : (finalPage - 1) * finalLimit;

    // Use string interpolation for LIMIT/OFFSET since they're validated integers
    // This avoids issues with prepared statements and LIMIT/OFFSET in some MySQL versions
    sql += ` LIMIT ${finalLimit} OFFSET ${offset}`;

    // Ensure params array matches number of placeholders
    const placeholderCount = (sql.match(/\?/g) || []).length;
    if (params.length !== placeholderCount) {
      console.error('❌ Parameter mismatch!', {
        sql: sql.replace(/\s+/g, ' ').trim(),
        params,
        paramsCount: params.length,
        placeholderCount
      });
      throw new Error(`Parameter count mismatch: ${params.length} params but ${placeholderCount} placeholders`);
    }

    const hasInvalidParams = params.some(p => p === undefined || p === null);
    if (hasInvalidParams) {
      console.error('❌ Invalid parameters detected!', params);
      throw new Error('Invalid parameters: undefined or null values detected');
    }

    const transactions = await query(sql, params);

    if (includeIncomeDetails && transactions.length > 0) {
      const transactionIds = transactions.map(t => t.id);
      const placeholders = transactionIds.map(() => '?').join(',');
      const incomeSql = `
        SELECT tid.*, pm.name as payment_method_name, pm.category_id, pm.is_taxable as is_taxable, pm.is_taxable as payment_method_is_taxable, ba.name as bank_account_name, ba.type as bank_account_type
        FROM transaction_income_details tid
        LEFT JOIN payment_methods pm ON tid.payment_method_id = pm.id
        LEFT JOIN bank_accounts ba ON tid.bank_account_id = ba.id
        WHERE tid.transaction_id IN (${placeholders})
      `;
      const allIncomeDetails = await query(incomeSql, transactionIds);

      transactions.forEach(t => {
        t.income_details = allIncomeDetails.filter(d => d.transaction_id === t.id);
      });
    }

    if (includeProductItems && transactions.length > 0) {
      const transactionIds = transactions.map(t => t.id);
      const placeholders = transactionIds.map(() => '?').join(',');
      const productSql = `
        SELECT tpi.*, p.name as product_name, pb.name as brand_name
        FROM transaction_product_items tpi
        JOIN products p ON tpi.product_id = p.id
        LEFT JOIN product_brands pb ON tpi.brand_id = pb.id
        WHERE tpi.transaction_id IN (${placeholders})
        ORDER BY tpi.id ASC
      `;
      const allProductItems = await query(productSql, transactionIds);

      transactions.forEach(t => {
        t.product_items = allProductItems.filter(pi => pi.transaction_id === t.id);
      });
    }

    transactions.forEach(t => {
      if (t.type === 'income' && t.total_customer && Number(t.total_customer) > 0) {
        const effPb1 = parseFloat(t.pb1 || 0);
        const netAmt = Math.max(0, Math.abs(parseFloat(t.amount || 0)) - effPb1);
        t.apc = Math.round(netAmt / Number(t.total_customer));
      }
    });

    return transactions;
  }

  // Fast 2-phase cursor-paginated ledger query (avoids full-table GROUP BY subqueries & deep OFFSET scans)
  static async findLedgerPage({
    branchIds = [],
    type,
    fundSource = null,
    categories = null,
    excludeCategories = null,
    search = null,
    lampiranStatus = null,
    startDate,
    endDate,
    sort = 'terbaru',
    limit = 100,
    cursor = null
  } = {}) {
    await ensurePerformanceIndexesOnce();

    const validIds = Array.isArray(branchIds)
      ? branchIds.map(id => parseInt(id)).filter(id => !isNaN(id) && id > 0)
      : [];
    if (validIds.length === 0) {
      return { transactions: [], hasMore: false, nextCursor: null };
    }

    const branchPlaceholders = validIds.map(() => '?').join(',');
    const finalLimit = Math.min(500, Math.max(10, parseInt(limit) || 100));
    const isAsc = sort === 'terlama';

    // Phase 1: Lightweight ID + cursor query (no derived-table GROUP BY scans)
    let idSql = `
      SELECT t.id,
             DATE_FORMAT(t.transaction_date, '%Y-%m-%d %H:%i:%s') as cursor_date,
             DATE_FORMAT(t.created_at, '%Y-%m-%d %H:%i:%s') as cursor_created_at
      FROM transactions t
    `;
    const idParams = [];

    if (categories?.length || excludeCategories?.length || lampiranStatus || (search && search.trim())) {
      idSql += ` LEFT JOIN categories c ON t.category_id = c.id`;
    }
    if (lampiranStatus) {
      idSql += ` LEFT JOIN transaction_repayments tr_notif ON t.id = tr_notif.income_transaction_id AND tr_notif.deleted_at IS NULL`;
    }
    if (search && search.trim()) {
      idSql += `
        LEFT JOIN branches b ON t.branch_id = b.id
        LEFT JOIN users u ON t.user_id = u.id
        LEFT JOIN bank_accounts ba ON t.bank_account_id = ba.id
      `;
    }

    idSql += ` WHERE t.branch_id IN (${branchPlaceholders}) AND t.status_deleted = false AND (t.is_draft = false OR t.is_draft IS NULL)`;
    idParams.push(...validIds);

    if (fundSource === 'kas_berjalan') {
      idSql += ` AND t.is_umum = true AND (t.is_savings = 0 OR t.is_savings IS NULL)`;
    } else if (fundSource === 'kas_simpanan') {
      idSql += ` AND (t.is_umum = false OR t.is_savings = 1 OR EXISTS (SELECT 1 FROM transaction_savings_details tsd_f WHERE tsd_f.transaction_id = t.id))`;
    } else if (fundSource === 'kas_kecil') {
      idSql += ` AND (t.is_petty_cash = 1 OR EXISTS (SELECT 1 FROM petty_cash_transactions pct_f WHERE pct_f.source_transaction_id = t.id))`;
    }

    if (type && typeof type === 'string' && type.trim() !== '') {
      idSql += ' AND t.type = ?';
      idParams.push(type.trim());
    }

    if (startDate && typeof startDate === 'string' && startDate.trim() !== '') {
      idSql += ' AND t.transaction_date >= ?';
      idParams.push(startDate.trim() + ' 00:00:00');
    }

    if (endDate && typeof endDate === 'string' && endDate.trim() !== '') {
      idSql += ' AND t.transaction_date <= ?';
      idParams.push(endDate.trim() + ' 23:59:59');
    }

    if (Array.isArray(categories) && categories.length > 0) {
      const cleanCats = categories.map(c => String(c).trim()).filter(Boolean);
      if (cleanCats.length > 0) {
        const placeholders = cleanCats.map(() => '?').join(',');
        idSql += ` AND (
          c.name IN (${placeholders})
          OR c.parent_id IN (SELECT id FROM categories WHERE name IN (${placeholders}))
          OR EXISTS (
            SELECT 1 FROM transaction_savings_details tsd
            JOIN categories c2 ON tsd.category_id = c2.id
            WHERE tsd.transaction_id = t.id
              AND (c2.name IN (${placeholders}) OR c2.parent_id IN (SELECT id FROM categories WHERE name IN (${placeholders})))
          )
        )`;
        idParams.push(...cleanCats, ...cleanCats, ...cleanCats, ...cleanCats);
      }
    }

    if (Array.isArray(excludeCategories) && excludeCategories.length > 0) {
      const cleanExcl = excludeCategories.map(c => String(c).trim()).filter(Boolean);
      if (cleanExcl.length > 0) {
        const placeholders = cleanExcl.map(() => '?').join(',');
        idSql += ` AND (
          t.category_id IS NULL
          OR (
            c.name NOT IN (${placeholders})
            AND (c.parent_id IS NULL OR c.parent_id NOT IN (SELECT id FROM categories WHERE name IN (${placeholders})))
          )
        )`;
        idParams.push(...cleanExcl, ...cleanExcl);
      }
    }

    if (search && typeof search === 'string' && search.trim() !== '') {
      const likeTerm = `%${search.trim()}%`;
      idSql += ` AND (
        c.name LIKE ?
        OR t.note LIKE ?
        OR COALESCE(u.name, u.email) LIKE ?
        OR b.name LIKE ?
        OR b.code LIKE ?
        OR ba.name LIKE ?
        OR EXISTS (
          SELECT 1 FROM transaction_income_details tid_s
          JOIN bank_accounts ba_s ON tid_s.bank_account_id = ba_s.id
          WHERE tid_s.transaction_id = t.id AND ba_s.name LIKE ?
        )
      )`;
      idParams.push(likeTerm, likeTerm, likeTerm, likeTerm, likeTerm, likeTerm, likeTerm);
    }

    if (lampiranStatus === 'Merah') {
      idSql += ` AND c.min_attachment > 0 AND tr_notif.transaction_id IS NULL AND (t.lampiran IS NULL OR t.lampiran = '' OR t.lampiran = '[]')`;
    } else if (lampiranStatus === 'Kuning') {
      idSql += ` AND c.min_attachment > 0 AND tr_notif.transaction_id IS NULL AND t.lampiran IS NOT NULL AND t.lampiran != '' AND t.lampiran != '[]' AND (CASE WHEN JSON_VALID(t.lampiran) AND JSON_TYPE(t.lampiran) = 'ARRAY' THEN JSON_LENGTH(t.lampiran) ELSE 1 END) < c.min_attachment`;
    } else if (lampiranStatus === 'Hijau') {
      idSql += ` AND c.min_attachment > 0 AND tr_notif.transaction_id IS NULL AND t.lampiran IS NOT NULL AND t.lampiran != '' AND t.lampiran != '[]' AND (CASE WHEN JSON_VALID(t.lampiran) AND JSON_TYPE(t.lampiran) = 'ARRAY' THEN JSON_LENGTH(t.lampiran) ELSE 1 END) >= c.min_attachment`;
    }

    if (cursor && cursor.date && cursor.created_at && cursor.id) {
      const op = isAsc ? '>' : '<';
      idSql += ` AND (t.transaction_date ${op} ? OR (t.transaction_date = ? AND (t.created_at ${op} ? OR (t.created_at = ? AND t.id ${op} ?))))`;
      idParams.push(cursor.date, cursor.date, cursor.created_at, cursor.created_at, parseInt(cursor.id));
    }

    idSql += isAsc
      ? ` ORDER BY t.transaction_date ASC, t.created_at ASC, t.id ASC`
      : ` ORDER BY t.transaction_date DESC, t.created_at DESC, t.id DESC`;
    idSql += ` LIMIT ${finalLimit + 1}`;

    const idRows = await query(idSql, idParams);
    const hasMore = idRows.length > finalLimit;
    const pageIdRows = hasMore ? idRows.slice(0, finalLimit) : idRows;

    if (pageIdRows.length === 0) {
      return { transactions: [], hasMore: false, nextCursor: null };
    }

    const lastRow = pageIdRows[pageIdRows.length - 1];
    const nextCursor = hasMore
      ? { date: lastRow.cursor_date, created_at: lastRow.cursor_created_at, id: lastRow.id }
      : null;

    // Phase 2: Hydrate full details ONLY for the <= 100 matched IDs
    const pageIds = pageIdRows.map(r => r.id);
    const idPlaceholders = pageIds.map(() => '?').join(',');
    const tscScopeWhere = `t_sub.id IN (${idPlaceholders})`;
    const tscParams = getTscAggParams(pageIds);

    let futureRefundJoin = `LEFT JOIN (SELECT NULL as transaction_id, 0 as total_future_refund) t_future_ref ON 1=0`;
    const hydrateParams = [
      ...pageIds,     // tid_agg
      ...tscParams,   // tsc_agg
      ...pageIds,     // tr_sum
      ...pageIds,     // t_ref
      ...pageIds,     // tsd_agg
      ...pageIds      // pct_agg
    ];
    if (endDate && typeof endDate === 'string' && endDate.trim() !== '') {
      const parsedEnd = endDate.trim().split(' ')[0].split('T')[0];
      futureRefundJoin = `
        LEFT JOIN (
          SELECT tref.transaction_id, SUM(tref.amount) as total_future_refund
          FROM transaction_refunds tref
          WHERE tref.transaction_id IN (${idPlaceholders}) AND tref.refund_date > ?
          GROUP BY tref.transaction_id
        ) t_future_ref ON t.id = t_future_ref.transaction_id
      `;
      hydrateParams.push(...pageIds, parsedEnd);
    }
    hydrateParams.push(...pageIds);

    const hydrateSql = `
      SELECT t.*, b.name as branch_name, b.code as branch_code,
             c.name as category_name, c.min_attachment as category_min_attachment, COALESCE(u.name, u.email) as user_name,
             mp.nama as mitra_piutang_nama,
             COALESCE(ba.name, tid_agg.bank_account_names) as bank_account_name,
             COALESCE(ba.type, tid_agg.bank_account_type) as bank_account_type,
             tr_notif.transaction_id as parent_transaction_id,
             COALESCE(t_parent.transaction_date, mp_notif.initial_balance_date) as parent_transaction_date,
             COALESCE(tr_sum.total_repayment, 0) as total_repayment,
             COALESCE(t_ref.total_refund, 0) as total_refund,
             COALESCE(t_future_ref.total_future_refund, 0) as future_refund,
             tsd_agg.savings_names,
             COALESCE(tsd_agg.total_savings_amount, 0) as total_savings_amount,
             pct_agg.petty_cash_names,
             (ABS(t.amount) + COALESCE(t_ref.total_refund, 0)) as original_amount,
             (ABS(t.amount) + COALESCE(t_future_ref.total_future_refund, 0)) as net_amount,
             ${getOuterAggPb1SelectSql('t', 'tid_agg', 'tsc_agg')}
      FROM transactions t
      LEFT JOIN branches b ON t.branch_id = b.id
      LEFT JOIN categories c ON t.category_id = c.id
      LEFT JOIN users u ON t.user_id = u.id
      LEFT JOIN mitra_piutang mp ON t.mitra_piutang_id = mp.id
      LEFT JOIN bank_accounts ba ON t.bank_account_id = ba.id
      LEFT JOIN (
        SELECT tid.transaction_id,
               GROUP_CONCAT(DISTINCT ba_sub.name SEPARATOR ', ') as bank_account_names,
               MAX(ba_sub.type) as bank_account_type,
               ${getTidAggPb1SelectSql('tid', 'pm')}
        FROM transaction_income_details tid
        LEFT JOIN bank_accounts ba_sub ON tid.bank_account_id = ba_sub.id
        LEFT JOIN payment_methods pm ON tid.payment_method_id = pm.id
        WHERE tid.transaction_id IN (${idPlaceholders})
        GROUP BY tid.transaction_id
      ) tid_agg ON t.id = tid_agg.transaction_id
      ${getTscAggJoinSql('tsc_agg', tscScopeWhere, 't')}
      LEFT JOIN transaction_repayments tr_notif ON t.id = tr_notif.income_transaction_id AND tr_notif.deleted_at IS NULL
      LEFT JOIN transactions t_parent ON tr_notif.transaction_id = t_parent.id
      LEFT JOIN mitra_piutang mp_notif ON tr_notif.transaction_id IS NULL AND tr_notif.mitra_piutang_id = mp_notif.id
      LEFT JOIN (
        SELECT tr.transaction_id, SUM(tr.amount) as total_repayment
        FROM transaction_repayments tr
        WHERE tr.transaction_id IN (${idPlaceholders}) AND tr.deleted_at IS NULL
        GROUP BY tr.transaction_id
      ) tr_sum ON t.id = tr_sum.transaction_id
      LEFT JOIN (
        SELECT tref.transaction_id, SUM(tref.amount) as total_refund
        FROM transaction_refunds tref
        WHERE tref.transaction_id IN (${idPlaceholders})
        GROUP BY tref.transaction_id
      ) t_ref ON t.id = t_ref.transaction_id
      LEFT JOIN (
        SELECT tsd.transaction_id,
               GROUP_CONCAT(DISTINCT c_sav.name ORDER BY c_sav.name SEPARATOR ', ') as savings_names,
               SUM(tsd.amount) as total_savings_amount
        FROM transaction_savings_details tsd
        LEFT JOIN categories c_sav ON tsd.category_id = c_sav.id
        WHERE tsd.transaction_id IN (${idPlaceholders})
        GROUP BY tsd.transaction_id
      ) tsd_agg ON t.id = tsd_agg.transaction_id
      LEFT JOIN (
        SELECT pct.source_transaction_id as transaction_id,
               GROUP_CONCAT(DISTINCT pc.name ORDER BY pc.name SEPARATOR ', ') as petty_cash_names
        FROM petty_cash_transactions pct
        JOIN petty_cashes pc ON pct.petty_cash_id = pc.id
        WHERE pct.source_transaction_id IN (${idPlaceholders})
        GROUP BY pct.source_transaction_id
      ) pct_agg ON t.id = pct_agg.transaction_id
      ${futureRefundJoin}
      WHERE t.id IN (${idPlaceholders})
    `;

    const hydratedRows = await query(hydrateSql, hydrateParams);
    const byId = new Map(hydratedRows.map(r => [r.id, r]));
    const transactions = pageIds.map(id => byId.get(id)).filter(Boolean);

    return { transactions, hasMore, nextCursor };
  }

  // Count total (for pagination)
  static async count({
    userId,
    branchId,  // Required for branch isolation
    branchIds = null,
    type,
    category,
    startDate,
    endDate,
    includeDeleted = false,
    onlyDeleted = false,
    excludeFolders = false,
    onlyFolders = false,
    isUmum = undefined,
    mitraPiutangId = null,
    hasPb1 = false,
    isPb1Payment = undefined,
    paymentMethodId = null,
    paymentMethodCategoryId = null,
    isDraft = undefined,
    includeDraft = false
  } = {}) {
    let sql = `
      SELECT COUNT(*) as total
      FROM transactions t
      LEFT JOIN categories c ON t.category_id = c.id
      WHERE 1=1
    `;
    const params = [];

    // Branch ID / Branch IDs is required for data isolation
    if (branchIds && Array.isArray(branchIds) && branchIds.length > 0) {
      const validIds = branchIds.map(id => parseInt(id)).filter(id => !isNaN(id) && id > 0);
      if (validIds.length > 0) {
        sql += ` AND t.branch_id IN (${validIds.map(() => '?').join(',')})`;
        params.push(...validIds);
      }
    } else if (branchId) {
      sql += ' AND t.branch_id = ?';
      params.push(branchId);
    }

    if (userId) {
      sql += ' AND t.user_id = ?';
      params.push(userId);
    }

    if (!includeDeleted && !onlyDeleted) {
      sql += ' AND t.status_deleted = false';
    } else if (onlyDeleted) {
      sql += ' AND t.status_deleted = true';
    }

    if (isDraft === true || isDraft === 'true') {
      sql += ' AND t.is_draft = true';
    } else if (!includeDraft) {
      sql += ' AND (t.is_draft = false OR t.is_draft IS NULL)';
    }

    if (type) {
      sql += ' AND t.type = ?';
      params.push(type);
    }

    if (category) {
      sql += ` AND (c.name = ? OR EXISTS (SELECT 1 FROM transaction_savings_details tsd JOIN categories c2 ON tsd.category_id = c2.id WHERE tsd.transaction_id = t.id AND c2.name = ?))`;
      params.push(category, category);
    }

    if (startDate) {
      sql += ' AND DATE(t.transaction_date) >= ?';
      params.push(startDate);
    }

    if (endDate) {
      sql += ' AND DATE(t.transaction_date) <= ?';
      params.push(endDate);
    }

    if (isUmum !== undefined) {
      sql += ' AND t.is_umum = ?';
      params.push(isUmum === 'true' || isUmum === true || isUmum === 1);
    } else if (excludeFolders) {
      // User requested everything in dashboard
    } else if (onlyFolders) {
      sql += ' AND t.is_umum = false';
    }

    if (mitraPiutangId !== null && mitraPiutangId !== undefined) {
      sql += ` AND (t.mitra_piutang_id = ? OR EXISTS (SELECT 1 FROM transaction_mitra_details tmd WHERE tmd.transaction_id = t.id AND tmd.mitra_piutang_id = ?))`;
      params.push(mitraPiutangId, mitraPiutangId);
    }

    if (paymentMethodId) {
      sql += ` AND EXISTS (SELECT 1 FROM transaction_income_details tid WHERE tid.transaction_id = t.id AND tid.payment_method_id = ?)`;
      params.push(paymentMethodId);
    }

    if (paymentMethodCategoryId) {
      if (paymentMethodCategoryId === 'null') {
        sql += ` AND EXISTS (
          SELECT 1 FROM transaction_income_details tid 
          JOIN payment_methods pm ON tid.payment_method_id = pm.id 
          WHERE tid.transaction_id = t.id AND pm.category_id IS NULL
        )`;
      } else {
        sql += ` AND EXISTS (
          SELECT 1 FROM transaction_income_details tid 
          JOIN payment_methods pm ON tid.payment_method_id = pm.id 
          WHERE tid.transaction_id = t.id AND pm.category_id = ?
        )`;
        params.push(paymentMethodCategoryId);
      }
    }

    if (hasPb1) {
      sql += ` AND (
        t.pb1 > 0 
        OR t.is_pb1_payment = true 
        OR EXISTS (
          SELECT 1 FROM transaction_income_details tid
          JOIN payment_methods pm ON tid.payment_method_id = pm.id
          WHERE tid.transaction_id = t.id AND pm.is_taxable = 1
        )
      )`;
    }

    if (isPb1Payment !== undefined) {
      sql += ' AND t.is_pb1_payment = ?';
      params.push(isPb1Payment === 'true' || isPb1Payment === true || isPb1Payment === 1);
    }

    const results = await query(sql, params);
    return results[0].total;
  }

  static async create({ userId, branchId, type, categoryId, amount, totalCustomer = null, apc = null, pb1 = null, note, transactionDate, lampiran, isUmum = true, isDebtPayment = false, isSavings = false, isPettyCash = false, paidAmount = null, remainingDebt = null, mitraPiutangId = null, bankAccountId = null, mitraDetails = [], savingsDetails = [], pettyCashDetails = [], incomeDetails = [], salesChannelDetails = [], productItems = [], isPb1Payment = false, isDraft = false, externalReferenceId = null }) {
    const transactionId = await dbTransaction(async (conn) => {
      const hasPettyCash = Boolean(isPettyCash || (pettyCashDetails && pettyCashDetails.length > 0));
      const [result] = await conn.execute(
        `INSERT INTO transactions (user_id, branch_id, type, category_id, amount, total_customer, apc, pb1, note, transaction_date, lampiran, is_umum, is_debt_payment, is_savings, is_petty_cash, paid_amount, remaining_debt, mitra_piutang_id, is_pb1_payment, bank_account_id, is_draft, external_reference_id, status_deleted)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, false)`,
        [userId, branchId, type, categoryId, amount, totalCustomer || null, apc || null, pb1, note || null, transactionDate, lampiran || null, isUmum, isDebtPayment, isSavings || (savingsDetails && savingsDetails.length > 0) || false, hasPettyCash, paidAmount, remainingDebt, mitraPiutangId, isPb1Payment, bankAccountId, isDraft ? 1 : 0, externalReferenceId || null]
      );

      const newId = result.insertId;

      // Automatically adjust savings allocations if this is a savings transaction with a bank account (only if not a draft)
      if (!isDraft && (isSavings || (savingsDetails && savingsDetails.length > 0)) && bankAccountId) {
        await this.adjustSavingsAllocation(conn, categoryId, bankAccountId, type, amount, 1);
      }

      // Insert multi-mitra details
      if ((isDebtPayment === true || isDebtPayment === 1) && mitraDetails && mitraDetails.length > 0) {
        for (const detail of mitraDetails) {
          await conn.execute(
            `INSERT INTO transaction_mitra_details (transaction_id, mitra_piutang_id, amount, paid_amount, remaining_debt)
             VALUES (?, ?, ?, ?, ?)`,
            [newId, detail.mitra_piutang_id, detail.amount, detail.paid_amount || 0, detail.remaining_debt || 0]
          );
        }
      }

      // Insert savings details
      if (savingsDetails && savingsDetails.length > 0) {
        for (const detail of savingsDetails) {
          await conn.execute(
            `INSERT INTO transaction_savings_details (transaction_id, category_id, amount)
             VALUES (?, ?, ?)`,
            [newId, detail.category_id, detail.amount]
          );
        }
      }

      // Insert petty cash top-up details (if not draft)
      if (!isDraft && pettyCashDetails && pettyCashDetails.length > 0) {
        for (const detail of pettyCashDetails) {
          if (detail.petty_cash_id && parseFloat(detail.amount) > 0) {
            const detailBankId = detail.bank_account_id ? parseInt(detail.bank_account_id, 10) : null;
            const detailDesc = detail.description ? String(detail.description).trim() : (note || 'Top-up dari Kas Berjalan');
            await conn.execute(
              `INSERT INTO petty_cash_transactions (petty_cash_id, branch_id, type, amount, description, transaction_date, bank_account_id, source_transaction_id, created_by)
               VALUES (?, ?, 'topup', ?, ?, ?, ?, ?, ?)`,
              [detail.petty_cash_id, branchId, detail.amount, detailDesc, transactionDate, detailBankId, newId, userId || null]
            );
          }
        }
      }

      // Insert income details
      const createdIncomeDetails = [];
      if (incomeDetails && incomeDetails.length > 0) {
        for (let i = 0; i < incomeDetails.length; i++) {
          const detail = incomeDetails[i];
          const rowLampiran = detail.lampiran ? (Array.isArray(detail.lampiran) ? JSON.stringify(detail.lampiran) : detail.lampiran) : null;
          const rowPb1 = detail.pb1_amount !== undefined && detail.pb1_amount !== null && detail.pb1_amount !== ''
            ? parseFloat(detail.pb1_amount)
            : null;
          const [res] = await conn.execute(
            `INSERT INTO transaction_income_details (transaction_id, payment_method_id, bank_account_id, amount_app, amount_cashier, pb1_amount, lampiran)
             VALUES (?, ?, ?, ?, ?, ?, ?)`,
            [newId, detail.payment_method_id, detail.bank_account_id || null, detail.amount_app || 0, detail.amount_cashier || 0, !isNaN(rowPb1) ? rowPb1 : null, rowLampiran]
          );
          createdIncomeDetails.push({
            id: res.insertId,
            payment_method_id: detail.payment_method_id,
            index: i
          });
        }
      }

      // Insert sales channel details
      if (salesChannelDetails && salesChannelDetails.length > 0) {
        for (const detail of salesChannelDetails) {
          if (detail.sales_channel_id && parseFloat(detail.amount || 0) > 0) {
            let matchedIncomeDetailId = detail.transaction_income_detail_id || null;
            let matchedPaymentMethodId = detail.payment_method_id || null;

            if (detail.income_detail_index !== undefined && detail.income_detail_index !== null && createdIncomeDetails[detail.income_detail_index]) {
              matchedIncomeDetailId = createdIncomeDetails[detail.income_detail_index].id;
              matchedPaymentMethodId = createdIncomeDetails[detail.income_detail_index].payment_method_id;
            } else if (!matchedIncomeDetailId && matchedPaymentMethodId) {
              const matchingByPm = createdIncomeDetails.filter(cid => Number(cid.payment_method_id) === Number(matchedPaymentMethodId));
              if (matchingByPm.length === 1) {
                matchedIncomeDetailId = matchingByPm[0].id;
              }
            } else if (!matchedPaymentMethodId && createdIncomeDetails.length === 1) {
              matchedIncomeDetailId = createdIncomeDetails[0].id;
              matchedPaymentMethodId = createdIncomeDetails[0].payment_method_id;
            }

            const scPb1 = detail.pb1_amount !== undefined && detail.pb1_amount !== null && detail.pb1_amount !== ''
              ? parseFloat(detail.pb1_amount)
              : null;

            await conn.execute(
              `INSERT INTO transaction_sales_channels (transaction_id, sales_channel_id, payment_method_id, transaction_income_detail_id, amount, pb1_amount)
               VALUES (?, ?, ?, ?, ?, ?)`,
              [newId, parseInt(detail.sales_channel_id), matchedPaymentMethodId, matchedIncomeDetailId, parseFloat(detail.amount || 0), !isNaN(scPb1) ? scPb1 : null]
            );
          }
        }
      }

      // Insert product items
      if (productItems && productItems.length > 0) {
        for (const item of productItems) {
          if (item.product_id && parseFloat(item.amount || 0) > 0) {
            await conn.execute(
              `INSERT INTO transaction_product_items (transaction_id, product_id, brand_id, amount, notes)
               VALUES (?, ?, ?, ?, ?)`,
              [newId, parseInt(item.product_id), item.brand_id ? parseInt(item.brand_id) : null, parseFloat(item.amount || 0), item.notes || null]
            );
          }
        }
      }

      return newId;
    });

    return await this.findById(transactionId);
  }

  // Update transaction
  static async update(id, { branchId, type, categoryId, amount, totalCustomer, apc, pb1, note, transactionDate, lampiran, isUmum, isDebtPayment, isSavings, isPettyCash, paidAmount, remainingDebt, mitraPiutangId, bankAccountId, mitraDetails, savingsDetails, pettyCashDetails, incomeDetails, salesChannelDetails, productItems, isPb1Payment, isDraft }) {
    await dbTransaction(async (conn) => {
      // Get old transaction data first to reverse allocation
      const [oldRows] = await conn.execute(
        'SELECT branch_id, category_id, bank_account_id, type, amount, is_savings, is_draft, transaction_date, note, user_id FROM transactions WHERE id = ?',
        [id]
      );
      const oldTx = oldRows[0];

      if (oldTx && !oldTx.is_draft && oldTx.is_savings && oldTx.bank_account_id) {
        await this.adjustSavingsAllocation(conn, oldTx.category_id, oldTx.bank_account_id, oldTx.type, oldTx.amount, -1);
      }

      const updates = [];
      const params = [];

      if (branchId !== undefined && branchId !== null) {
        updates.push('branch_id = ?');
        params.push(parseInt(branchId));
      }
      if (type !== undefined) {
        updates.push('type = ?');
        params.push(type);
      }
      if (categoryId !== undefined) {
        updates.push('category_id = ?');
        params.push(categoryId);
      }
      if (amount !== undefined) {
        updates.push('amount = ?');
        params.push(amount);
      }
      if (pb1 !== undefined) {
        updates.push('pb1 = ?');
        params.push(pb1);
      }
      if (note !== undefined) {
        updates.push('note = ?');
        params.push(note);
      }
      if (transactionDate !== undefined) {
        updates.push('transaction_date = ?');
        params.push(transactionDate);
      }
      if (lampiran !== undefined) {
        updates.push('lampiran = ?');
        params.push(lampiran || null);
      }
      const isPb1 = isPb1Payment !== undefined 
        ? (isPb1Payment === true || isPb1Payment === 'true' || isPb1Payment === 1) 
        : (oldTx && (oldTx.is_pb1_payment === 1 || oldTx.is_pb1_payment === true));

      if (isUmum !== undefined || isPb1) {
        updates.push('is_umum = ?');
        params.push(isPb1 ? false : (isUmum === true || isUmum === 'true' || isUmum === 1));
      }
      if (isDebtPayment !== undefined) {
        updates.push('is_debt_payment = ?');
        params.push(isDebtPayment === true || isDebtPayment === 'true' || isDebtPayment === 1);
      }
      if (paidAmount !== undefined) {
        updates.push('paid_amount = ?');
        params.push(paidAmount);
      }
      if (remainingDebt !== undefined) {
        updates.push('remaining_debt = ?');
        params.push(remainingDebt);
      }
      if (mitraPiutangId !== undefined) {
        updates.push('mitra_piutang_id = ?');
        params.push(mitraPiutangId);
      }
      if (bankAccountId !== undefined) {
        updates.push('bank_account_id = ?');
        params.push(bankAccountId);
      }
      if (isSavings !== undefined) {
        updates.push('is_savings = ?');
        params.push(Boolean(isSavings === true || isSavings === 'true' || isSavings === 1 || (savingsDetails && savingsDetails.length > 0)));
      } else if (savingsDetails !== undefined) {
        updates.push('is_savings = ?');
        params.push(Boolean(savingsDetails && savingsDetails.length > 0));
      }
      if (isPettyCash !== undefined) {
        updates.push('is_petty_cash = ?');
        params.push(Boolean(isPettyCash === true || isPettyCash === 'true' || isPettyCash === 1 || (pettyCashDetails && pettyCashDetails.length > 0)));
      } else if (pettyCashDetails !== undefined) {
        updates.push('is_petty_cash = ?');
        params.push(Boolean(pettyCashDetails && pettyCashDetails.length > 0));
      }
      if (isPb1Payment !== undefined) {
        updates.push('is_pb1_payment = ?');
        params.push(isPb1Payment === true || isPb1Payment === 'true' || isPb1Payment === 1);
      }
      if (totalCustomer !== undefined) {
        updates.push('total_customer = ?');
        params.push(totalCustomer || null);
      }
      if (apc !== undefined) {
        updates.push('apc = ?');
        params.push(apc || null);
      }
      if (isDraft !== undefined) {
        updates.push('is_draft = ?');
        params.push(isDraft === true || isDraft === 'true' || isDraft === 1 ? 1 : 0);
      }

      if (updates.length > 0) {
        params.push(id);
        await conn.execute(
          `UPDATE transactions SET ${updates.join(', ')} WHERE id = ? AND status_deleted = false`,
          params
        );
      }

      // Re-apply savings allocation with updated data
      const [newRows] = await conn.execute(
        'SELECT category_id, bank_account_id, type, amount, is_savings, is_draft FROM transactions WHERE id = ?',
        [id]
      );
      const newTx = newRows[0];
      if (newTx && !newTx.is_draft && newTx.is_savings && newTx.bank_account_id) {
        await this.adjustSavingsAllocation(conn, newTx.category_id, newTx.bank_account_id, newTx.type, newTx.amount, 1);
      }

      // Handle multi-mitra details
      if (mitraDetails !== undefined) {
        // 1. Get old details to check if partner has changed or to align old/new rows
        const [oldMitraRows] = await conn.execute(
          `SELECT id, mitra_piutang_id FROM transaction_mitra_details WHERE transaction_id = ? ORDER BY id ASC`,
          [id]
        );

        // 2. Map old partner IDs to new partner IDs if they have changed
        if (oldMitraRows.length > 0 && mitraDetails && mitraDetails.length > 0) {
          if (oldMitraRows.length === 1 && mitraDetails.length === 1) {
            const oldPartnerId = oldMitraRows[0].mitra_piutang_id;
            const newPartnerId = mitraDetails[0].mitra_piutang_id;
            if (oldPartnerId !== newPartnerId && oldPartnerId && newPartnerId) {
              await conn.execute(
                `UPDATE transaction_repayments SET mitra_piutang_id = ? WHERE transaction_id = ? AND mitra_piutang_id = ?`,
                [newPartnerId, id, oldPartnerId]
              );
            }
          } else {
            // Match by index for multi-mitra
            const minLen = Math.min(oldMitraRows.length, mitraDetails.length);
            for (let i = 0; i < minLen; i++) {
              const oldPartnerId = oldMitraRows[i].mitra_piutang_id;
              const newPartnerId = mitraDetails[i].mitra_piutang_id;
              if (oldPartnerId !== newPartnerId && oldPartnerId && newPartnerId) {
                await conn.execute(
                  `UPDATE transaction_repayments SET mitra_piutang_id = ? WHERE transaction_id = ? AND mitra_piutang_id = ?`,
                  [newPartnerId, id, oldPartnerId]
                );
              }
            }
          }
        }

        // Delete old details
        await conn.execute(`DELETE FROM transaction_mitra_details WHERE transaction_id = ?`, [id]);

        // Insert new details if isDebtPayment is true
        if ((isDebtPayment === true || isDebtPayment === 1) && mitraDetails && mitraDetails.length > 0) {
          let updatedPaidAmount = 0;
          let updatedRemainingDebt = 0;

          for (const detail of mitraDetails) {
            // Recalculate based on actual cash repayments vs non-cash write-offs for this (possibly new) partner
            const [repaymentSumRows] = await conn.execute(
              `SELECT
                 COALESCE(SUM(CASE WHEN COALESCE(is_writeoff, 0) = 0 THEN amount ELSE 0 END), 0) as cash_repayment,
                 COALESCE(SUM(CASE WHEN COALESCE(is_writeoff, 0) = 1 THEN amount ELSE 0 END), 0) as writeoff_repayment
               FROM transaction_repayments
               WHERE transaction_id = ? AND mitra_piutang_id = ? AND deleted_at IS NULL`,
              [id, detail.mitra_piutang_id]
            );
            const cashRepayment = parseFloat(repaymentSumRows[0].cash_repayment || 0);
            const writeoffRepayment = parseFloat(repaymentSumRows[0].writeoff_repayment || 0);

            // paid_amount tracks actual cash paid only; remaining_debt deducts both cash paid and non-cash write-offs
            const paid = Math.max(detail.paid_amount || 0, cashRepayment);
            const remaining = Math.max(0, detail.amount - paid - writeoffRepayment);

            updatedPaidAmount += paid;
            updatedRemainingDebt += remaining;

            await conn.execute(
              `INSERT INTO transaction_mitra_details (transaction_id, mitra_piutang_id, amount, paid_amount, remaining_debt)
               VALUES (?, ?, ?, ?, ?)`,
              [id, detail.mitra_piutang_id, detail.amount, paid, remaining]
            );
          }

          // Also update the main transactions table columns to remain in sync with the sum of all portions
          await conn.execute(
            `UPDATE transactions SET paid_amount = ?, remaining_debt = ? WHERE id = ?`,
            [updatedPaidAmount, updatedRemainingDebt, id]
          );
        }
      }

      // Handle savings details
      if (savingsDetails !== undefined) {
        // Delete old details
        await conn.execute(`DELETE FROM transaction_savings_details WHERE transaction_id = ?`, [id]);

        // Insert new details
        if (savingsDetails && savingsDetails.length > 0) {
          for (const detail of savingsDetails) {
            await conn.execute(
              `INSERT INTO transaction_savings_details (transaction_id, category_id, amount)
               VALUES (?, ?, ?)`,
              [id, detail.category_id, detail.amount]
            );
          }
        }
      }

      // Handle petty cash top-up details
      if (pettyCashDetails !== undefined) {
        await conn.execute(`DELETE FROM petty_cash_transactions WHERE source_transaction_id = ?`, [id]);
        const effectiveDraft = isDraft !== undefined ? (isDraft === true || isDraft === 'true' || isDraft === 1) : Boolean(oldTx?.is_draft);
        if (!effectiveDraft && pettyCashDetails && pettyCashDetails.length > 0) {
          const effectiveBranchId = branchId !== undefined && branchId !== null ? parseInt(branchId) : oldTx?.branch_id;
          const effectiveDate = transactionDate !== undefined ? transactionDate : oldTx?.transaction_date;
          const effectiveNote = note !== undefined ? note : oldTx?.note;
          for (const detail of pettyCashDetails) {
            if (detail.petty_cash_id && parseFloat(detail.amount) > 0) {
              const detailBankId = detail.bank_account_id ? parseInt(detail.bank_account_id, 10) : null;
              const detailDesc = detail.description ? String(detail.description).trim() : (effectiveNote || 'Top-up dari Kas Berjalan');
              await conn.execute(
                `INSERT INTO petty_cash_transactions (petty_cash_id, branch_id, type, amount, description, transaction_date, bank_account_id, source_transaction_id, created_by)
                 VALUES (?, ?, 'topup', ?, ?, ?, ?, ?, ?)`,
                [detail.petty_cash_id, effectiveBranchId, detail.amount, detailDesc, effectiveDate, detailBankId, id, oldTx?.user_id || null]
              );
            }
          }
        }
      }

      // Handle income details
      const createdIncomeDetails = [];
      if (incomeDetails !== undefined) {
        // Delete old details
        await conn.execute(`DELETE FROM transaction_income_details WHERE transaction_id = ?`, [id]);

        // Insert new details
        if (incomeDetails && incomeDetails.length > 0) {
          for (let i = 0; i < incomeDetails.length; i++) {
            const detail = incomeDetails[i];
            const rowLampiran = detail.lampiran ? (Array.isArray(detail.lampiran) ? JSON.stringify(detail.lampiran) : detail.lampiran) : null;
            const rowPb1 = detail.pb1_amount !== undefined && detail.pb1_amount !== null && detail.pb1_amount !== ''
              ? parseFloat(detail.pb1_amount)
              : null;
            const [res] = await conn.execute(
              `INSERT INTO transaction_income_details (transaction_id, payment_method_id, bank_account_id, amount_app, amount_cashier, pb1_amount, lampiran)
               VALUES (?, ?, ?, ?, ?, ?, ?)`,
              [id, detail.payment_method_id, detail.bank_account_id || null, detail.amount_app || 0, detail.amount_cashier || 0, !isNaN(rowPb1) ? rowPb1 : null, rowLampiran]
            );
            createdIncomeDetails.push({
              id: res.insertId,
              payment_method_id: detail.payment_method_id,
              index: i
            });
          }
        }
      }

      // Handle sales channel details
      if (salesChannelDetails !== undefined) {
        await conn.execute(`DELETE FROM transaction_sales_channels WHERE transaction_id = ?`, [id]);
        if (salesChannelDetails && salesChannelDetails.length > 0) {
          let effectiveIncomeDetails = createdIncomeDetails.length > 0 ? createdIncomeDetails : [];
          if (effectiveIncomeDetails.length === 0) {
            const [existingTids] = await conn.execute(
              `SELECT id, payment_method_id FROM transaction_income_details WHERE transaction_id = ? ORDER BY id ASC`,
              [id]
            );
            effectiveIncomeDetails = (existingTids || []).map((row, idx) => ({
              id: row.id,
              payment_method_id: row.payment_method_id,
              index: idx
            }));
          }

          for (const detail of salesChannelDetails) {
            if (detail.sales_channel_id && parseFloat(detail.amount || 0) > 0) {
              let matchedIncomeDetailId = detail.transaction_income_detail_id || null;
              let matchedPaymentMethodId = detail.payment_method_id || null;

              if (detail.income_detail_index !== undefined && detail.income_detail_index !== null && effectiveIncomeDetails[detail.income_detail_index]) {
                matchedIncomeDetailId = effectiveIncomeDetails[detail.income_detail_index].id;
                matchedPaymentMethodId = effectiveIncomeDetails[detail.income_detail_index].payment_method_id;
              } else if (matchedIncomeDetailId) {
                const matchedExisting = effectiveIncomeDetails.find(eid => Number(eid.id) === Number(matchedIncomeDetailId));
                if (matchedExisting) {
                  matchedPaymentMethodId = matchedExisting.payment_method_id;
                } else {
                  matchedIncomeDetailId = null;
                }
              }

              if (!matchedIncomeDetailId && matchedPaymentMethodId) {
                const matchingByPm = effectiveIncomeDetails.filter(eid => Number(eid.payment_method_id) === Number(matchedPaymentMethodId));
                if (matchingByPm.length === 1) {
                  matchedIncomeDetailId = matchingByPm[0].id;
                }
              } else if (!matchedPaymentMethodId && effectiveIncomeDetails.length === 1) {
                matchedIncomeDetailId = effectiveIncomeDetails[0].id;
                matchedPaymentMethodId = effectiveIncomeDetails[0].payment_method_id;
              }

              const scPb1 = detail.pb1_amount !== undefined && detail.pb1_amount !== null && detail.pb1_amount !== ''
                ? parseFloat(detail.pb1_amount)
                : null;

              await conn.execute(
                `INSERT INTO transaction_sales_channels (transaction_id, sales_channel_id, payment_method_id, transaction_income_detail_id, amount, pb1_amount)
                 VALUES (?, ?, ?, ?, ?, ?)`,
                [id, parseInt(detail.sales_channel_id), matchedPaymentMethodId, matchedIncomeDetailId, parseFloat(detail.amount || 0), !isNaN(scPb1) ? scPb1 : null]
              );
            }
          }
        }
      }

      // Handle product items
      if (productItems !== undefined) {
        await conn.execute(`DELETE FROM transaction_product_items WHERE transaction_id = ?`, [id]);
        if (productItems && productItems.length > 0) {
          for (const item of productItems) {
            if (item.product_id && parseFloat(item.amount || 0) > 0) {
              await conn.execute(
                `INSERT INTO transaction_product_items (transaction_id, product_id, brand_id, amount, notes)
                 VALUES (?, ?, ?, ?, ?)`,
                [id, parseInt(item.product_id), item.brand_id ? parseInt(item.brand_id) : null, parseFloat(item.amount || 0), item.notes || null]
              );
            }
          }
        }
      }
    });

    return await this.findById(id);
  }

  // Request edit (admin only) - set edit_reason and edit_requested_by, edit_accepted = 1 (pengajuan)
  static async requestEdit(id, userId, reason) {
    await query(
      `UPDATE transactions 
       SET edit_reason = ?, edit_requested_by = ?, edit_accepted = 1 
       WHERE id = ? AND status_deleted = false`,
      [reason, userId, id]
    );
    return await this.findById(id);
  }

  // Approve edit request (owner only) - set edit_accepted = 2 (disetujui)
  static async approveEdit(id) {
    await query(
      `UPDATE transactions 
       SET edit_accepted = 2 
       WHERE id = ? AND status_deleted = false`,
      [id]
    );
    return await this.findById(id);
  }

  // Reject edit request (owner only) - set edit_accepted = 3 (ditolak), tetap simpan reason untuk history
  static async rejectEdit(id) {
    await query(
      `UPDATE transactions 
       SET edit_accepted = 3 
       WHERE id = ? AND status_deleted = false`,
      [id]
    );
    return await this.findById(id);
  }

  // Clear edit request after successful edit - reset ke 0 (default)
  static async clearEditRequest(id) {
    await query(
      `UPDATE transactions 
       SET edit_accepted = 0, edit_reason = NULL, edit_requested_by = NULL 
       WHERE id = ? AND status_deleted = false`,
      [id]
    );
    return await this.findById(id);
  }

  // Request delete (admin only) - set delete_reason and delete_requested_by, delete_accepted = 1 (pengajuan)
  static async requestDelete(id, userId, reason) {
    await query(
      `UPDATE transactions 
       SET delete_reason = ?, delete_requested_by = ?, delete_accepted = 1 
       WHERE id = ? AND status_deleted = false`,
      [reason, userId, id]
    );
    return await this.findById(id);
  }

  // Approve delete request (owner only) - set delete_accepted = 2 (disetujui)
  static async approveDelete(id) {
    await query(
      `UPDATE transactions 
       SET delete_accepted = 2 
       WHERE id = ? AND status_deleted = false`,
      [id]
    );
    return await this.findById(id);
  }

  // Reject delete request (owner only) - set delete_accepted = 3 (ditolak)
  static async rejectDelete(id) {
    await query(
      `UPDATE transactions 
       SET delete_accepted = 3 
       WHERE id = ? AND status_deleted = false`,
      [id]
    );
    return await this.findById(id);
  }

  // Clear delete request
  static async clearDeleteRequest(id) {
    await query(
      `UPDATE transactions 
       SET delete_accepted = 0, delete_reason = NULL, delete_requested_by = NULL 
       WHERE id = ? AND status_deleted = false`,
      [id]
    );
    return await this.findById(id);
  }

  // Soft delete
  static async softDelete(id) {
    const now = new Date().toISOString().slice(0, 19).replace('T', ' ');
    return await dbTransaction(async (conn) => {
      // Get transaction data to reverse allocation
      const [rows] = await conn.execute(
        'SELECT category_id, bank_account_id, type, amount, is_savings FROM transactions WHERE id = ?',
        [id]
      );
      const tx = rows[0];
      if (tx && tx.is_savings && tx.bank_account_id) {
        await this.adjustSavingsAllocation(conn, tx.category_id, tx.bank_account_id, tx.type, tx.amount, -1);
      }

      // 1. Get related income transaction IDs from repayments
      const [repayments] = await conn.execute(
        'SELECT income_transaction_id FROM transaction_repayments WHERE transaction_id = ? AND income_transaction_id IS NOT NULL',
        [id]
      );
      const incomeIds = repayments.map(r => r.income_transaction_id);

      // 2. Soft delete the main transaction
      await conn.execute(
        'UPDATE transactions SET status_deleted = true, deleted_at = ? WHERE id = ?',
        [now, id]
      );

      // 2b. Soft delete any linked petty cash top-ups
      await conn.execute(
        'UPDATE petty_cash_transactions SET status_deleted = 1, deleted_at = ? WHERE source_transaction_id = ?',
        [now, id]
      );

      // 3. Soft delete related income transactions (notifications)
      if (incomeIds.length > 0) {
        // Validation: ensure IDs are numbers before joining to prevent SQL injection
        const validIds = incomeIds.filter(id => !isNaN(parseInt(id)));
        if (validIds.length > 0) {
          await conn.execute(
            `UPDATE transactions SET status_deleted = true, deleted_at = ? WHERE id IN (${validIds.join(',')})`,
            [now]
          );
        }
      }

      return { id, deleted_at: now };
    });
  }

  // Restore
  static async restore(id) {
    return await dbTransaction(async (conn) => {
      // Get transaction data to re-apply allocation
      const [rows] = await conn.execute(
        'SELECT category_id, bank_account_id, type, amount, is_savings FROM transactions WHERE id = ?',
        [id]
      );
      const tx = rows[0];
      if (tx && tx.is_savings && tx.bank_account_id) {
        await this.adjustSavingsAllocation(conn, tx.category_id, tx.bank_account_id, tx.type, tx.amount, 1);
      }

      // 1. Get related income transaction IDs from repayments
      const [repayments] = await conn.execute(
        'SELECT income_transaction_id FROM transaction_repayments WHERE transaction_id = ? AND income_transaction_id IS NOT NULL',
        [id]
      );
      const incomeIds = repayments.map(r => r.income_transaction_id);

      // 2. Restore main transaction
      await conn.execute(
        'UPDATE transactions SET status_deleted = false, deleted_at = NULL WHERE id = ?',
        [id]
      );

      // 2b. Restore any linked petty cash top-ups
      await conn.execute(
        'UPDATE petty_cash_transactions SET status_deleted = 0, deleted_at = NULL WHERE source_transaction_id = ?',
        [id]
      );

      // 3. Restore related income transactions (notifications)
      if (incomeIds.length > 0) {
        const validIds = incomeIds.filter(id => !isNaN(parseInt(id)));
        if (validIds.length > 0) {
          await conn.execute(
            `UPDATE transactions SET status_deleted = false, deleted_at = NULL WHERE id IN (${validIds.join(',')})`
          );
        }
      }

      return await this.findById(id);
    });
  }

  // Hard delete (permanent)
  static async hardDelete(id) {
    return await dbTransaction(async (conn) => {
      // Get transaction data to reverse allocation
      const [rows] = await conn.execute(
        'SELECT category_id, bank_account_id, type, amount, is_savings FROM transactions WHERE id = ?',
        [id]
      );
      const tx = rows[0];
      if (tx && tx.is_savings && tx.bank_account_id) {
        await this.adjustSavingsAllocation(conn, tx.category_id, tx.bank_account_id, tx.type, tx.amount, -1);
      }

      // 1. Get related income transaction IDs from repayments
      const [repayments] = await conn.execute(
        'SELECT income_transaction_id FROM transaction_repayments WHERE transaction_id = ? AND income_transaction_id IS NOT NULL',
        [id]
      );
      const incomeIds = repayments.map(r => r.income_transaction_id);

      // 2. Delete main transaction
      // Note: fk_tr_transaction will automatically clean up transaction_repayments records due to ON DELETE CASCADE
      await conn.execute('DELETE FROM transactions WHERE id = ?', [id]);

      // 3. Delete related income transactions (notifications)
      if (incomeIds.length > 0) {
        const validIds = incomeIds.filter(id => !isNaN(parseInt(id)));
        if (validIds.length > 0) {
          await conn.execute(`DELETE FROM transactions WHERE id IN (${validIds.join(',')})`);
        }
      }

      return { id, deleted: true };
    });
  }

  // Get edit requests (for owner: pending requests, for admin: their own requests)
  static async getEditRequests({ userId, branchId, userRole, status }) {
    let sql = `
      SELECT t.*, c.name as category_name,
             COALESCE(ue.name, ud.name) as requester_name, 
             COALESCE(ue.email, ud.email) as requester_email
      FROM transactions t
      LEFT JOIN categories c ON t.category_id = c.id
      LEFT JOIN users ue ON t.edit_requested_by = ue.id
      LEFT JOIN users ud ON t.delete_requested_by = ud.id
      WHERE t.status_deleted = false
      AND (t.edit_requested_by IS NOT NULL OR t.delete_requested_by IS NOT NULL)
    `;
    const params = [];

    // Branch ID filter - if null, filter by user's accessible branches
    if (branchId) {
      sql += ' AND t.branch_id = ?';
      params.push(branchId);
    } else {
      // Retrieve all branches this user has access to (works for owner, co-owner, and admin)
      const Branch = require('./Branch');
      const accessibleBranches = await Branch.findByUserAccess(userId, userRole);
      if (accessibleBranches.length > 0) {
        const branchIds = accessibleBranches.map(b => b.id);
        sql += ` AND t.branch_id IN (${branchIds.map(() => '?').join(',')})`;
        params.push(...branchIds);
      } else {
        // No accessible branches, force empty result
        sql += ' AND 1=0';
      }
    }

    // Filter by status
    // 0 = default, 1 = pengajuan (pending), 2 = disetujui (approved), 3 = ditolak (rejected)
    if (status === 'pending') {
      sql += ' AND (t.edit_accepted = 1 OR t.delete_accepted = 1)';
    } else if (status === 'approved') {
      sql += ' AND (t.edit_accepted = 2 OR t.delete_accepted = 2)';
    } else if (status === 'rejected') {
      sql += ' AND (t.edit_accepted = 3 OR t.delete_accepted = 3)';
    }

    // Role-based filtering
    if (userRole === 'admin') {
      // Admin: only see their own requests
      sql += ' AND (t.edit_requested_by = ? OR t.delete_requested_by = ?)';
      params.push(userId, userId);
    } else if (userRole === 'owner' || userRole === 'co-owner') {
      // Owner and Co-owner: see all requests for their branches (already filtered by branch above)
    }

    // Sort by request date (newest first)
    sql += ' ORDER BY t.updated_at DESC, t.created_at DESC';

    const results = await query(sql, params);

    return results;
  }

  // Get summary for date range
  static async getSummary({ userId, branchId, branchIds = null, categoryId, subCategoryId, startDate, endDate, includeDeleted = false, excludeFolders = false, onlyFolders = false, isUmum = undefined }) {
    await ensurePerformanceIndexesOnce();

    const runLegacySummary = async () => {
      const params = [];

      // Conditionally build portions of the query
      let joinDetails = '';
      let categoryConditionForExpense = `TRUE`;

      const selectParams = [];
      if (startDate && typeof startDate === 'string' && startDate.includes('-')) {
        const parts = startDate.split('-');
        const startOfMonth = `${parts[0]}-${parts[1]}-01 00:00:00`;
        selectParams.push(startOfMonth);
      }

      if (categoryId) {
        joinDetails = `
          LEFT JOIN (
            /* Virtual detail amount for specific category summary */
            SELECT transaction_id, category_id, amount FROM transaction_savings_details
          ) tsd_active ON t.id = tsd_active.transaction_id AND (tsd_active.category_id = ? OR EXISTS (SELECT 1 FROM categories c_sub WHERE c_sub.id = tsd_active.category_id AND c_sub.parent_id = ?))
        `;
        params.push(categoryId, categoryId);
        categoryConditionForExpense = `FALSE`;
      }

      // Scope derived subqueries by branch/date when available so fallback doesn't aggregate unrelated history
      let subScopeClause = 'WHERE 1=1';
      const subScopeParams = [];
      if (branchIds && Array.isArray(branchIds) && branchIds.length > 0) {
        const validIds = branchIds.map(id => parseInt(id)).filter(id => !isNaN(id) && id > 0);
        if (validIds.length > 0) {
          subScopeClause += ` AND t_sub.branch_id IN (${validIds.map(() => '?').join(',')})`;
          subScopeParams.push(...validIds);
        }
      } else if (branchId) {
        subScopeClause += ' AND t_sub.branch_id = ?';
        subScopeParams.push(branchId);
      }
      if (!includeDeleted) {
        subScopeClause += ' AND t_sub.status_deleted = false';
      }
      subScopeClause += ' AND (t_sub.is_draft = false OR t_sub.is_draft IS NULL)';
      if (startDate && typeof startDate === 'string' && startDate.trim() !== '') {
        const sOnly = startDate.trim().split(' ')[0].split('T')[0];
        subScopeClause += ' AND t_sub.transaction_date >= ?';
        subScopeParams.push(`${sOnly} 00:00:00`);
      }
      if (endDate && typeof endDate === 'string' && endDate.trim() !== '') {
        const eOnly = endDate.trim().split(' ')[0].split('T')[0];
        subScopeClause += ' AND t_sub.transaction_date <= ?';
        subScopeParams.push(`${eOnly} 23:59:59`);
      }

      let joinFutureRefund = '';
      const futureRefundParams = [];
      if (endDate && typeof endDate === 'string' && endDate.trim() !== '') {
        const parsedEnd = endDate.trim().split(' ')[0].split('T')[0];
        joinFutureRefund = `
          LEFT JOIN (
            SELECT tref.transaction_id, SUM(tref.amount) as total_future_refund 
            FROM transaction_refunds tref
            JOIN transactions t_sub ON t_sub.id = tref.transaction_id
            ${subScopeClause} AND tref.refund_date > ?
            GROUP BY tref.transaction_id
          ) t_future_ref ON t.id = t_future_ref.transaction_id
        `;
        futureRefundParams.push(...subScopeParams, parsedEnd);
      } else {
        joinFutureRefund = `
          LEFT JOIN (
            SELECT NULL as transaction_id, 0 as total_future_refund
          ) t_future_ref ON 1=0
        `;
      }

      const legacyTscWhere = subScopeClause.replace(/^WHERE\s+/i, '');
      const legacyTscParams = getTscAggParams(subScopeParams);

      const preJoinParams = [
        ...subScopeParams,  // tr_sum
        ...subScopeParams,  // t_ref
        ...params,          // tsd_active (if categoryId)
        ...futureRefundParams,
        ...legacyTscParams  // tsc_agg
      ];
      params.length = 0;
      params.push(...preJoinParams);

      let sql = `
        SELECT 
          COALESCE(SUM(CASE 
            WHEN t.type = 'income' AND (c.name LIKE '%omzet%' OR c.name LIKE '%omset%') AND (c.name NOT LIKE '%Kas Simpanan%' OR c.name IS NULL) THEN
              (t.amount + COALESCE(t_future_ref.total_future_refund, 0))
            ELSE 0 
          END), 0) as omzet_gross,

          COALESCE(SUM(CASE 
            WHEN t.type = 'income' AND (c.name LIKE '%omzet%' OR c.name LIKE '%omset%') AND (c.name NOT LIKE '%Kas Simpanan%' OR c.name IS NULL) THEN
              COALESCE(
                ${getTransactionTaxableAmountSubquerySql('t')},
                0
              )
            ELSE 0 
          END), 0) as omzet_taxable,

          COALESCE(SUM(CASE 
            WHEN t.type = 'income' AND (c.name LIKE '%omzet%' OR c.name LIKE '%omset%') AND (c.name NOT LIKE '%Kas Simpanan%' OR c.name IS NULL) THEN
              ${getTransactionPb1SubquerySql('t', 'tsc_agg')}
            ELSE 0 
          END), 0) as omzet_pb1,

          COALESCE(SUM(CASE 
            WHEN t.type = 'income' AND (c.name NOT LIKE '%omzet%' AND c.name NOT LIKE '%omset%') AND (t.is_debt_payment IS NULL OR t.is_debt_payment = 0 OR t.category_id IS NOT NULL) AND (c.name NOT LIKE '%Kas Simpanan%' OR c.name IS NULL) THEN
              (t.amount + COALESCE(t_future_ref.total_future_refund, 0)) 
            ELSE 0 
          END), 0) as lain_gross,

          COALESCE(SUM(CASE 
            WHEN t.type = 'income' AND (c.name NOT LIKE '%omzet%' AND c.name NOT LIKE '%omset%') AND (t.is_debt_payment IS NULL OR t.is_debt_payment = 0 OR t.category_id IS NOT NULL) AND (c.name NOT LIKE '%Kas Simpanan%' OR c.name IS NULL) THEN
              COALESCE(
                ${getTransactionTaxableAmountSubquerySql('t')},
                0
              )
            ELSE 0 
          END), 0) as lain_taxable,

          COALESCE(SUM(CASE 
            WHEN t.type = 'income' AND (c.name NOT LIKE '%omzet%' AND c.name NOT LIKE '%omset%') AND (t.is_debt_payment IS NULL OR t.is_debt_payment = 0 OR t.category_id IS NOT NULL) AND (c.name NOT LIKE '%Kas Simpanan%' OR c.name IS NULL) THEN
              ${getTransactionPb1SubquerySql('t', 'tsc_agg')}
            ELSE 0 
          END), 0) as lain_pb1,

          COALESCE(SUM(CASE 
            WHEN t.type = 'income' AND (t.is_debt_payment = 1 OR t.is_debt_payment = true) AND t.category_id IS NULL AND ${startDate ? '(COALESCE(t_parent.transaction_date, mp_notif.initial_balance_date) < ? OR (tr_notif.transaction_id IS NULL AND tr_notif.mitra_piutang_id IS NOT NULL AND mp_notif.initial_balance_date IS NULL))' : 'FALSE'} THEN t.amount
            ELSE 0
          END), 0) as pelunasan_piutang_lalu,

          COALESCE(SUM(CASE 
            WHEN t.type = 'expense' AND (t.is_umum = false OR ${categoryConditionForExpense}) AND (c.name NOT LIKE '%Kas Simpanan%' OR c.name IS NULL) THEN (t.amount + COALESCE(t_future_ref.total_future_refund, 0)) + COALESCE(t.pb1, 0)
            ELSE 0 
          END), 0) as pengeluaran,

          COALESCE(SUM(CASE 
            WHEN t.type = 'income' AND (c.name NOT LIKE '%Kas Simpanan%' OR c.name IS NULL) THEN
              COALESCE(
                ${getTransactionTaxableAmountSubquerySql('t')},
                t.pb1 * 11,
                0
              )
            ELSE 0 
          END), 0) as total_taxable,

          COALESCE(SUM(CASE WHEN t.type = 'expense' AND t.is_pb1_payment = true THEN t.amount ELSE 0 END), 0) as total_pb1_paid
        FROM transactions t
        LEFT JOIN categories c ON t.category_id = c.id
        /* Join untuk dapet total pelunasan per transaksi */
        LEFT JOIN (
          SELECT tr.transaction_id, SUM(tr.amount) as total_repayment 
          FROM transaction_repayments tr
          JOIN transactions t_sub ON t_sub.id = tr.transaction_id
          ${subScopeClause} AND tr.deleted_at IS NULL
          GROUP BY tr.transaction_id
        ) tr_sum ON t.id = tr_sum.transaction_id
        LEFT JOIN transaction_repayments tr_notif ON t.id = tr_notif.income_transaction_id AND tr_notif.deleted_at IS NULL
        LEFT JOIN transactions t_parent ON tr_notif.transaction_id = t_parent.id
        LEFT JOIN mitra_piutang mp_notif ON tr_notif.transaction_id IS NULL AND tr_notif.mitra_piutang_id = mp_notif.id
        LEFT JOIN (
          SELECT tref.transaction_id, SUM(tref.amount) as total_refund 
          FROM transaction_refunds tref
          JOIN transactions t_sub ON t_sub.id = tref.transaction_id
          ${subScopeClause}
          GROUP BY tref.transaction_id
        ) t_ref ON t.id = t_ref.transaction_id
        ${joinDetails}
        ${joinFutureRefund}
        ${getTscAggJoinSql('tsc_agg', legacyTscWhere, 't')}
        WHERE 1=1
      `;

      // User ID
      if (userId) {
        sql += ' AND t.user_id = ?';
        params.push(userId);
      }

      // Branch ID or Branch IDs
      if (branchIds && Array.isArray(branchIds) && branchIds.length > 0) {
        const validIds = branchIds.map(id => parseInt(id)).filter(id => !isNaN(id) && id > 0);
        if (validIds.length > 0) {
          const placeholders = validIds.map(() => '?').join(',');
          sql += ` AND t.branch_id IN (${placeholders})`;
          params.push(...validIds);
        }
      } else if (branchId) {
        sql += ' AND t.branch_id = ?';
        params.push(branchId);
      }

      // Category Filter in WHERE clause
      if (categoryId) {
        if (subCategoryId) {
          sql += ` AND (t.category_id = ? OR tsd_active.category_id = ?)`;
          params.push(subCategoryId, subCategoryId);
        } else {
          sql += ` AND (t.category_id = ? OR c.parent_id = ? OR tsd_active.category_id = ? OR EXISTS (SELECT 1 FROM categories c2 WHERE c2.id = tsd_active.category_id AND c2.parent_id = ?))`;
          params.push(categoryId, categoryId, categoryId, categoryId);
        }
      }

      if (!includeDeleted) {
        sql += ' AND t.status_deleted = false';
      }

      // Always exclude drafts from financial summary calculations
      sql += ' AND (t.is_draft = false OR t.is_draft IS NULL)';

      if (startDate && typeof startDate === 'string' && startDate.trim() !== '') {
        const startOnly = startDate.trim().split(' ')[0].split('T')[0];
        sql += ' AND t.transaction_date >= ?';
        params.push(`${startOnly} 00:00:00`);
      }

      if (endDate && typeof endDate === 'string' && endDate.trim() !== '') {
        const endOnly = endDate.trim().split(' ')[0].split('T')[0];
        sql += ' AND t.transaction_date <= ?';
        params.push(`${endOnly} 23:59:59`);
      }

      if (isUmum !== undefined) {
        sql += ' AND t.is_umum = ?';
        params.push(isUmum === 'true' || isUmum === true || isUmum === 1);
      } else if (excludeFolders) {
        sql += ' AND t.is_umum = true';
      } else if (onlyFolders) {
        sql += ' AND t.is_umum = false';
      }

      const results = await query(sql, [...selectParams, ...params]);
      return results[0];
    };

    const buildLegacyResponse = (row) => {
      const {
        omzet_gross,
        omzet_taxable,
        omzet_pb1,
        lain_gross,
        lain_taxable,
        lain_pb1,
        pelunasan_piutang_lalu,
        pengeluaran,
        total_taxable,
        total_pb1_paid
      } = row;
      const totalPb1Paid = Number(total_pb1_paid);
      const fallbackOmzetTax =
        omzet_pb1 !== undefined && omzet_pb1 !== null
          ? Number(omzet_pb1)
          : Math.round((Number(omzet_taxable) * 10) / 110);
      const fallbackTotalOmzetNet = Number(omzet_gross) - fallbackOmzetTax;
      const fallbackLainTax =
        lain_pb1 !== undefined && lain_pb1 !== null
          ? Number(lain_pb1)
          : Math.round((Number(lain_taxable) * 10) / 110);
      const fallbackTotalPemasukanLainNet = Number(lain_gross) - fallbackLainTax;
      const fallbackTotalPelunasanLalu = Number(pelunasan_piutang_lalu);
      const fallbackTotalPb1 =
        omzet_pb1 !== undefined && lain_pb1 !== undefined
          ? fallbackOmzetTax + fallbackLainTax
          : Math.round((Number(total_taxable) * 10) / 110);
      const fallbackSaldoPb1 = fallbackTotalPb1 - totalPb1Paid;
      const fallbackTotalPemasukan = fallbackTotalOmzetNet + fallbackTotalPemasukanLainNet + fallbackTotalPelunasanLalu;
      const fallbackTotalPengeluaran = Number(pengeluaran);
      const fallbackSaldo = fallbackTotalPemasukan - fallbackTotalPengeluaran;

      return {
        pemasukan: fallbackTotalPemasukan,
        total_omzet: fallbackTotalOmzetNet,
        pemasukan_lain: fallbackTotalPemasukanLainNet,
        pelunasan_piutang_lalu: fallbackTotalPelunasanLalu,
        pengeluaran: fallbackTotalPengeluaran,
        saldo: fallbackSaldo,
        total_pb1: fallbackTotalPb1,
        total_pb1_paid: totalPb1Paid,
        saldo_pb1: fallbackSaldoPb1
      };
    };

    // Fast unified path: skip the expensive legacy full-scan query and execute lightweight indexed queries in parallel
    if (branchId && startDate && endDate) {
      const canUseLightweightPb1Query =
        !userId &&
        !categoryId &&
        !subCategoryId &&
        (!branchIds || !Array.isArray(branchIds) || branchIds.length === 0) &&
        !includeDeleted;

      try {
        const startDateOnly = startDate.split(' ')[0].split('T')[0];
        const endDateOnly = endDate.split(' ')[0].split('T')[0];
        const startDtWithTime = `${startDateOnly} 00:00:00`;
        const endDtWithTime = `${endDateOnly} 23:59:59`;

        let pb1PaidPromise;
        if (canUseLightweightPb1Query) {
          let pb1Sql = `
            SELECT COALESCE(SUM(t.amount), 0) as total_pb1_paid
            FROM transactions t
            WHERE t.branch_id = ?
              AND t.type = 'expense'
              AND t.is_pb1_payment = true
              AND t.status_deleted = false
              AND (t.is_draft = false OR t.is_draft IS NULL)
              AND t.transaction_date >= ?
              AND t.transaction_date <= ?
          `;
          const pb1Params = [branchId, startDtWithTime, endDtWithTime];
          if (isUmum !== undefined) {
            pb1Sql += ' AND t.is_umum = ?';
            pb1Params.push(isUmum === 'true' || isUmum === true || isUmum === 1);
          } else if (excludeFolders) {
            pb1Sql += ' AND t.is_umum = true';
          } else if (onlyFolders) {
            pb1Sql += ' AND t.is_umum = false';
          }
          pb1PaidPromise = query(pb1Sql, pb1Params).then((rows) => Number(rows[0]?.total_pb1_paid || 0));
        } else {
          pb1PaidPromise = runLegacySummary().then((row) => Number(row?.total_pb1_paid || 0));
        }

        // Preload branch expense category IDs once instead of running a correlated subquery per income category group
        const expenseCatsPromise = query(
          `SELECT DISTINCT category_id
           FROM transactions
           WHERE branch_id = ?
             AND type = 'expense'
             AND status_deleted = false
             AND (is_draft = false OR is_draft IS NULL)
             AND category_id IS NOT NULL`,
          [branchId]
        );

        // 1. Pelunasan Piutang Bulan Lalu (exact match with branchReportController.js)
        const debtRepaymentPromise = query(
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
          [startDateOnly, endDateOnly, startDateOnly, branchId, branchId, startDateOnly]
        );

        // 2. Income Breakdown & Net Calculation (exact match with branchReportController.js & salesChannelController.js)
        const incomeTscScopeWhere = `t_sub.branch_id = ? AND t_sub.type = 'income' AND t_sub.transaction_date BETWEEN ? AND ? AND t_sub.status_deleted = false AND (t_sub.is_draft = false OR t_sub.is_draft IS NULL) AND t_sub.is_umum = true`;
        const incomeBreakdownPromise = query(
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
              ) as total_pb1
           FROM transactions t
           LEFT JOIN categories c ON t.category_id = c.id
           LEFT JOIN (
               SELECT tref.transaction_id, SUM(tref.amount) as amount 
               FROM transaction_refunds tref
               JOIN transactions t_sub ON t_sub.id = tref.transaction_id
               WHERE tref.refund_date > ?
                 AND t_sub.branch_id = ?
                 AND t_sub.type = 'income'
                 AND t_sub.transaction_date BETWEEN ? AND ?
                 AND t_sub.status_deleted = false
                 AND (t_sub.is_draft = false OR t_sub.is_draft IS NULL)
                 AND t_sub.is_umum = true
               GROUP BY tref.transaction_id
           ) future_ref ON t.id = future_ref.transaction_id
           ${getTscAggJoinSql('tsc_agg', incomeTscScopeWhere, 't')}
           WHERE t.branch_id = ?
             AND t.type = 'income'
             AND t.transaction_date BETWEEN ? AND ?
             AND t.status_deleted = false
             AND (t.is_draft = false OR t.is_draft IS NULL)
             AND t.is_umum = true
             AND (c.name NOT LIKE '%Kas Simpanan%' OR c.name IS NULL)
           GROUP BY category_name, t.is_debt_payment, t.category_id`,
          [
            endDateOnly, branchId, startDateOnly, endDateOnly,
            ...getTscAggParams([branchId, startDateOnly, endDateOnly]),
            branchId, startDateOnly, endDateOnly
          ]
        );

        const pastIncomeRefundsPromise = query(
          `SELECT COALESCE(SUM(tr.amount), 0) as total_past_refunds
           FROM transaction_refunds tr
           JOIN transactions t ON tr.transaction_id = t.id
           WHERE t.branch_id = ?
             AND t.type = 'income'
             AND tr.refund_date BETWEEN ? AND ?
             AND t.transaction_date < ?
             AND t.status_deleted = false AND (t.is_draft = false OR t.is_draft IS NULL)
             AND t.is_umum = true`,
          [branchId, startDateOnly, endDateOnly, startDateOnly]
        );

        // 3. Expense Breakdown & System Pengeluaran (exact match with branchReportController.js)
        const expenseBreakdownPromise = query(
          `SELECT COALESCE(SUM(total), 0) as folder_pengeluaran
           FROM (
              /* 1. Pengeluaran Reguler & Retur dalam periode */
              SELECT (CASE 
                          WHEN t.type = 'expense' THEN 
                              (CASE WHEN (t.is_debt_payment = 1 OR t.is_debt_payment = true) THEN COALESCE(t.paid_amount, 0) ELSE (t.amount + COALESCE(future_ref.amount, 0)) END) + COALESCE(t.pb1, 0)
                          ELSE 
                              -(t.amount + COALESCE(future_ref.amount, 0) + COALESCE(t.pb1, 0))
                      END) as total 
              FROM transactions t 
              LEFT JOIN categories c ON t.category_id = c.id 
              LEFT JOIN (
                  SELECT tref.transaction_id, SUM(tref.amount) as amount 
                  FROM transaction_refunds tref
                  JOIN transactions t_sub ON t_sub.id = tref.transaction_id
                  WHERE tref.refund_date > ?
                    AND t_sub.branch_id = ?
                    AND t_sub.transaction_date BETWEEN ? AND ?
                    AND t_sub.status_deleted = false
                    AND (t_sub.is_draft = false OR t_sub.is_draft IS NULL)
                    AND t_sub.is_umum = true
                    AND (t_sub.is_savings = 0 OR t_sub.is_savings IS NULL)
                  GROUP BY tref.transaction_id
              ) future_ref ON t.id = future_ref.transaction_id
              WHERE t.branch_id = ? 
                AND t.transaction_date BETWEEN ? AND ? 
                AND t.status_deleted = false
                AND (t.is_draft = false OR t.is_draft IS NULL)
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
              SELECT tsd.amount as total
              FROM transaction_savings_details tsd
              JOIN transactions t ON tsd.transaction_id = t.id
              JOIN categories c ON tsd.category_id = c.id
              WHERE t.branch_id = ? 
                AND t.transaction_date BETWEEN ? AND ? 
                AND t.status_deleted = false
                AND (t.is_draft = false OR t.is_draft IS NULL)
                AND t.is_umum = true
                AND t.type = 'expense'
                AND t.is_savings = 1

              UNION ALL

              /* 3. Refund yang terjadi di periode ini untuk transaksi pengeluaran sebelum startDate */
              SELECT -tr.amount as total
              FROM transaction_refunds tr
              JOIN transactions t ON tr.transaction_id = t.id
              WHERE t.branch_id = ?
                AND t.type = 'expense'
                AND tr.refund_date BETWEEN ? AND ?
                AND t.transaction_date < ?
                AND t.status_deleted = false AND (t.is_draft = false OR t.is_draft IS NULL)
                AND t.is_umum = true
                AND (t.is_savings = 0 OR t.is_savings IS NULL)
           ) as consolidated`,
          [
            endDateOnly, branchId, startDateOnly, endDateOnly,
            branchId, startDateOnly, endDateOnly,
            branchId,
            branchId, startDateOnly, endDateOnly,
            branchId, startDateOnly, endDateOnly, startDateOnly
          ]
        );

        const mitraPiutangPromise = query(
          `SELECT (
              SELECT COALESCE(SUM(t.remaining_debt + COALESCE((
                SELECT SUM(tr.amount)
                FROM transaction_repayments tr
                WHERE tr.transaction_id = t.id
                  AND (tr.payment_date > ? OR COALESCE(tr.is_writeoff, 0) = 1)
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
                  AND (tr.payment_date > ? OR COALESCE(tr.is_writeoff, 0) = 1)
                  AND tr.deleted_at IS NULL
              ), 0)), 0)
              FROM transaction_mitra_details tmd
              JOIN transactions t ON tmd.transaction_id = t.id
              JOIN mitra_piutang mp ON tmd.mitra_piutang_id = mp.id
              WHERE mp.branch_id = ? AND t.status_deleted = false AND (t.is_draft = false OR t.is_draft IS NULL) AND mp.deleted_at IS NULL
              AND t.transaction_date BETWEEN ? AND ?
            ) as total_piutang`,
          [
            endDtWithTime,
            branchId,
            startDtWithTime,
            endDtWithTime,
            endDtWithTime,
            branchId,
            startDtWithTime,
            endDtWithTime
          ]
        );

        const extraFolderPb1Promise =
          (isUmum === undefined && !excludeFolders) || onlyFolders
            ? query(
                `SELECT COALESCE(SUM(COALESCE(t.pb1, 0)), 0) as extra_pb1
                 FROM transactions t
                 WHERE t.branch_id = ?
                   AND t.type = 'income'
                   AND t.is_umum = false
                   AND t.status_deleted = false
                   AND (t.is_draft = false OR t.is_draft IS NULL)
                   AND t.transaction_date >= ?
                   AND t.transaction_date <= ?`,
                [branchId, startDtWithTime, endDtWithTime]
              ).then((rows) => Number(rows[0]?.extra_pb1 || 0))
            : Promise.resolve(0);

        const [
          totalPb1Paid,
          extraFolderPb1,
          expenseCatsRows,
          debtRepaymentResult,
          incomeBreakdownResult,
          pastIncomeRefundsResult,
          expenseBreakdownRes,
          mitraPiutangRes
        ] = await Promise.all([
          pb1PaidPromise,
          extraFolderPb1Promise,
          expenseCatsPromise,
          debtRepaymentPromise,
          incomeBreakdownPromise,
          pastIncomeRefundsPromise,
          expenseBreakdownPromise,
          mitraPiutangPromise
        ]);

        const expenseCategoryIds = new Set(expenseCatsRows.map((r) => r.category_id));
        const pelunasanPiutangBulanLalu = parseFloat(debtRepaymentResult[0]?.total || 0);
        const pastIncomeRefunds = parseFloat(pastIncomeRefundsResult[0]?.total_past_refunds || 0);

        let omzetNetSum = 0;
        let omzetTaxSum = 0;
        let lainNetSum = 0;
        let lainTaxSum = 0;

        incomeBreakdownResult.forEach(item => {
          const gross = parseFloat(item.total_gross) || 0;
          const taxable = parseFloat(item.taxable_amount) || 0;
          const tax = item.total_pb1 !== undefined && item.total_pb1 !== null
            ? parseFloat(item.total_pb1) || 0
            : Math.round((taxable * 10) / 110);
          const net = gross - tax;

          const nameUpper = item.category_name.toUpperCase();
          const isOmzet = nameUpper.includes('OMZET') || nameUpper.includes('OMSET');
          const hasExpense = item.category_id !== null && item.category_id !== undefined && expenseCategoryIds.has(item.category_id);

          if (isOmzet) {
            omzetNetSum += net;
            omzetTaxSum += tax;
          } else {
            if ((!item.is_debt_payment || item.is_debt_payment == 0) && !hasExpense) {
              lainNetSum += net;
              lainTaxSum += tax;
            }
          }
        });

        omzetNetSum = Math.max(0, omzetNetSum - pastIncomeRefunds);

        const folderPengeluaran = parseFloat(expenseBreakdownRes[0]?.folder_pengeluaran || 0);
        const totalPiutangMitra = parseFloat(mitraPiutangRes[0]?.total_piutang || 0);

        const totalPemasukan = omzetNetSum + lainNetSum + pelunasanPiutangBulanLalu;
        const totalPengeluaran = folderPengeluaran;
        const saldo = totalPemasukan - totalPengeluaran - totalPiutangMitra;
        const totalPb1 = omzetTaxSum + lainTaxSum + extraFolderPb1;

        return {
          pemasukan: totalPemasukan,
          total_omzet: omzetNetSum,
          pemasukan_lain: lainNetSum,
          pelunasan_piutang_lalu: pelunasanPiutangBulanLalu,
          pengeluaran: totalPengeluaran,
          folder_pengeluaran: folderPengeluaran,
          total_piutang_mitra: totalPiutangMitra,
          saldo: saldo,
          total_pb1: totalPb1,
          total_pb1_paid: totalPb1Paid,
          saldo_pb1: totalPb1 - totalPb1Paid
        };
      } catch (err) {
        console.error('Error in getSummary unified calculation:', err);
      }
    }

    const legacyRow = await runLegacySummary();
    return buildLegacyResponse(legacyRow);
  }

  // Lightweight single-pass PB1 summary (returns cumulative, before, period, and periodEnd balances)
  static async getPb1Summary({ branchId, startDate, endDate } = {}) {
    const validBranchId = parseInt(branchId, 10);
    if (isNaN(validBranchId) || validBranchId <= 0) {
      throw new Error(`Invalid Branch ID: ${branchId}`);
    }

    const startDateOnly = startDate
      ? String(startDate).trim().split(' ')[0].split('T')[0]
      : '2000-01-01';
    const endDateOnly = endDate
      ? String(endDate).trim().split(' ')[0].split('T')[0]
      : '2099-12-31';

    const pb1Expr = getTransactionPb1SubquerySql('t', 'tsc_agg');
    const incomeTscScopeWhere = `t_sub.branch_id = ? AND t_sub.type = 'income' AND t_sub.status_deleted = false AND (t_sub.is_draft = false OR t_sub.is_draft IS NULL) AND t_sub.is_umum = true`;

    const [expenseCatsRows, paidRows, incomeRows] = await Promise.all([
      query(
        `SELECT DISTINCT category_id
         FROM transactions
         WHERE branch_id = ?
           AND type = 'expense'
           AND status_deleted = false
           AND (is_draft = false OR is_draft IS NULL)
           AND category_id IS NOT NULL`,
        [validBranchId]
      ),
      query(
        `SELECT
           COALESCE(SUM(t.amount), 0) AS cum_paid,
           COALESCE(SUM(CASE WHEN t.transaction_date <= ? THEN t.amount ELSE 0 END), 0) AS end_paid,
           COALESCE(SUM(CASE WHEN t.transaction_date < ? THEN t.amount ELSE 0 END), 0) AS before_paid,
           COALESCE(SUM(CASE WHEN t.transaction_date >= ? AND t.transaction_date <= ? THEN t.amount ELSE 0 END), 0) AS period_paid
         FROM transactions t
         WHERE t.branch_id = ?
           AND t.type = 'expense'
           AND t.is_pb1_payment = true
           AND t.status_deleted = false
           AND (t.is_draft = false OR t.is_draft IS NULL)`,
        [endDateOnly, startDateOnly, startDateOnly, endDateOnly, validBranchId]
      ),
      query(
        `SELECT
           COALESCE(c.name, 'Lain-lain') AS category_name,
           t.category_id,
           t.is_debt_payment,
           t.is_umum,
           SUM(CASE WHEN t.is_umum = true THEN ${pb1Expr} ELSE COALESCE(t.pb1, 0) END) AS cum_pb1,
           SUM(CASE WHEN t.transaction_date <= ? THEN (CASE WHEN t.is_umum = true THEN ${pb1Expr} ELSE COALESCE(t.pb1, 0) END) ELSE 0 END) AS end_pb1,
           SUM(CASE WHEN t.transaction_date < ? THEN (CASE WHEN t.is_umum = true THEN ${pb1Expr} ELSE COALESCE(t.pb1, 0) END) ELSE 0 END) AS before_pb1,
           SUM(CASE WHEN t.transaction_date >= ? AND t.transaction_date <= ? THEN (CASE WHEN t.is_umum = true THEN ${pb1Expr} ELSE COALESCE(t.pb1, 0) END) ELSE 0 END) AS period_pb1
         FROM transactions t
         LEFT JOIN categories c ON t.category_id = c.id
         ${getTscAggJoinSql('tsc_agg', incomeTscScopeWhere, 't')}
         WHERE t.branch_id = ?
           AND t.type = 'income'
           AND t.status_deleted = false
           AND (t.is_draft = false OR t.is_draft IS NULL)
           AND (t.is_umum = false OR (c.name NOT LIKE '%Kas Simpanan%' OR c.name IS NULL))
         GROUP BY category_name, t.category_id, t.is_debt_payment, t.is_umum`,
        [
          endDateOnly,
          startDateOnly,
          startDateOnly,
          endDateOnly,
          ...getTscAggParams([validBranchId]),
          validBranchId
        ]
      )
    ]);

    const expenseCategoryIds = new Set(expenseCatsRows.map((r) => r.category_id));
    let cumPb1 = 0;
    let endPb1 = 0;
    let beforePb1 = 0;
    let periodPb1 = 0;

    incomeRows.forEach((item) => {
      const isUmum = item.is_umum === 1 || item.is_umum === true;
      let include = true;
      if (isUmum) {
        const nameUpper = String(item.category_name || '').toUpperCase();
        const isOmzet = nameUpper.includes('OMZET') || nameUpper.includes('OMSET');
        const hasExpense =
          item.category_id !== null &&
          item.category_id !== undefined &&
          expenseCategoryIds.has(item.category_id);
        if (!isOmzet) {
          include = (!item.is_debt_payment || item.is_debt_payment == 0) && !hasExpense;
        }
      }
      if (!include) return;

      cumPb1 += parseFloat(item.cum_pb1 || 0);
      endPb1 += parseFloat(item.end_pb1 || 0);
      beforePb1 += parseFloat(item.before_pb1 || 0);
      periodPb1 += parseFloat(item.period_pb1 || 0);
    });

    const paid = paidRows[0] || {};
    const cumPaid = parseFloat(paid.cum_paid || 0);
    const endPaid = parseFloat(paid.end_paid || 0);
    const beforePaid = parseFloat(paid.before_paid || 0);
    const periodPaid = parseFloat(paid.period_paid || 0);

    return {
      cumulative: {
        total_pb1: cumPb1,
        total_pb1_paid: cumPaid,
        saldo_pb1: cumPb1 - cumPaid
      },
      before: {
        total_pb1: beforePb1,
        total_pb1_paid: beforePaid,
        saldo_pb1: beforePb1 - beforePaid
      },
      period: {
        total_pb1: periodPb1,
        total_pb1_paid: periodPaid,
        saldo_pb1: periodPb1 - periodPaid
      },
      periodEnd: {
        total_pb1: endPb1,
        total_pb1_paid: endPaid,
        saldo_pb1: endPb1 - endPaid
      }
    };
  }

  // Get aggregated balance and transaction count per Kas Simpanan subcategory in a single query
  static async getSavingsSummary({ branchId, startDate, endDate } = {}) {
    const validBranchId = parseInt(branchId);
    if (isNaN(validBranchId) || validBranchId <= 0) {
      throw new Error(`Invalid Branch ID: ${branchId}`);
    }

    let dateClause = '';
    const dateParams = [];
    if (startDate && typeof startDate === 'string' && startDate.trim() !== '') {
      const parsedStart = startDate.trim().split(' ')[0].split('T')[0];
      dateClause += ' AND t.transaction_date >= ?';
      dateParams.push(`${parsedStart} 00:00:00`);
    }
    if (endDate && typeof endDate === 'string' && endDate.trim() !== '') {
      const parsedEnd = endDate.trim().split(' ')[0].split('T')[0];
      dateClause += ' AND t.transaction_date <= ?';
      dateParams.push(`${parsedEnd} 23:59:59`);
    }

    const sql = `
      SELECT
        matched.sub_category_id AS category_id,
        COUNT(*) AS tx_count,
        COALESCE(SUM(CASE WHEN matched.is_umum = 1 AND matched.type = 'expense' THEN ABS(matched.eff_amount) ELSE 0 END), 0) AS total_allocation,
        COALESCE(SUM(CASE WHEN matched.type = 'income' THEN ABS(matched.eff_amount) ELSE 0 END), 0) AS total_income,
        COALESCE(SUM(CASE WHEN (matched.is_umum = 0 OR matched.is_umum IS NULL) AND matched.type = 'expense' THEN ABS(matched.eff_amount) ELSE 0 END), 0) AS total_spending
      FROM (
        SELECT
          sub_c.id AS sub_category_id,
          t.id AS transaction_id,
          t.type,
          t.is_umum,
          tsd.amount AS eff_amount
        FROM transactions t
        JOIN transaction_savings_details tsd ON tsd.transaction_id = t.id
        JOIN categories tsd_cat ON tsd_cat.id = tsd.category_id
        JOIN categories sub_c ON (
          sub_c.parent_id IS NOT NULL
          AND sub_c.status_deleted = false
          AND (sub_c.branch_id = ? OR sub_c.branch_id IS NULL)
          AND (
            tsd_cat.id = sub_c.id
            OR tsd_cat.name = sub_c.name
            OR tsd_cat.parent_id = sub_c.id
          )
        )
        WHERE t.branch_id = ?
          AND t.status_deleted = false
          AND (t.is_draft = false OR t.is_draft IS NULL)
          ${dateClause}

        UNION ALL

        SELECT
          sub_c.id AS sub_category_id,
          t.id AS transaction_id,
          t.type,
          t.is_umum,
          t.amount AS eff_amount
        FROM transactions t
        JOIN categories c ON c.id = t.category_id
        JOIN categories sub_c ON (
          sub_c.parent_id IS NOT NULL
          AND sub_c.status_deleted = false
          AND (sub_c.branch_id = ? OR sub_c.branch_id IS NULL)
          AND (
            c.id = sub_c.id
            OR c.name = sub_c.name
            OR c.parent_id = sub_c.id
          )
        )
        WHERE t.branch_id = ?
          AND t.status_deleted = false
          AND (t.is_draft = false OR t.is_draft IS NULL)
          ${dateClause}
          AND NOT EXISTS (
            SELECT 1
            FROM transaction_savings_details tsd2
            JOIN categories c2 ON c2.id = tsd2.category_id
            WHERE tsd2.transaction_id = t.id
              AND (c2.id = sub_c.id OR c2.name = sub_c.name OR c2.parent_id = sub_c.id)
          )
      ) AS matched
      GROUP BY matched.sub_category_id
    `;

    const params = [
      validBranchId,
      validBranchId,
      ...dateParams,
      validBranchId,
      validBranchId,
      ...dateParams
    ];

    const rows = await query(sql, params);
    return rows.map((r) => {
      const totalAllocation = parseFloat(r.total_allocation || 0);
      const totalIncome = parseFloat(r.total_income || 0);
      const totalSpending = parseFloat(r.total_spending || 0);
      return {
        category_id: Number(r.category_id),
        tx_count: Number(r.tx_count || 0),
        total_allocation: totalAllocation,
        total_income: totalIncome,
        total_spending: totalSpending,
        balance: totalAllocation + totalIncome - totalSpending
      };
    });
  }

  static async adjustSavingsAllocation(conn, categoryId, bankAccountId, type, amount, multiplier = 1) {
    if (!bankAccountId || !categoryId) return;

    // Calculate the amount to adjust
    // multiplier = 1 for adding a transaction, -1 for removing/reversing it
    const change = parseFloat(amount) * multiplier;
    if (isNaN(change) || change === 0) return;

    // For expense: decreases allocation
    // For income: increases allocation
    const adjustValue = type === 'expense' ? -change : change;

    // Check if allocation exists
    const [existing] = await conn.execute(
      'SELECT id, allocated_amount FROM savings_account_allocations WHERE category_id = ? AND bank_account_id = ?',
      [categoryId, bankAccountId]
    );

    if (existing.length > 0) {
      await conn.execute(
        'UPDATE savings_account_allocations SET allocated_amount = allocated_amount + ? WHERE id = ?',
        [adjustValue, existing[0].id]
      );
    } else {
      await conn.execute(
        'INSERT INTO savings_account_allocations (category_id, bank_account_id, allocated_amount) VALUES (?, ?, ?)',
        [categoryId, bankAccountId, adjustValue]
      );
    }
  }
}

module.exports = Transaction;
