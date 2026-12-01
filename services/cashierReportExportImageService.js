const fs = require('fs');
const os = require('os');
const path = require('path');
const PDFDocument = require('pdfkit');
const { exportPDFToJPEG } = require('../utils/exportHelper');

const toNum = (val) => {
  const n = Number(val);
  return Number.isFinite(n) ? n : 0;
};

const round2 = (val) => Math.round((toNum(val) + Number.EPSILON) * 100) / 100;

const MONTH_NAMES_SHORT_ID = [
  'Jan', 'Feb', 'Mar', 'Apr', 'Mei', 'Jun',
  'Jul', 'Agu', 'Sep', 'Okt', 'Nov', 'Des'
];

const rpCell = (val) => ({ __rp: true, value: toNum(val) });

const isRpCell = (cell) => Boolean(cell && typeof cell === 'object' && cell.__rp);

const fmtRpNum = (val) => {
  const n = Math.round(toNum(val));
  if (n < 0) return `-${Math.abs(n).toLocaleString('id-ID')}`;
  return n.toLocaleString('id-ID');
};

const fmtInt = (val) => Math.round(toNum(val)).toLocaleString('id-ID');

const fmtDec = (val) =>
  round2(val).toLocaleString('id-ID', {
    minimumFractionDigits: 0,
    maximumFractionDigits: 2
  });

const fmtPct = (ratio) => `${(toNum(ratio) * 100).toFixed(1)}%`;

const fmtDate = (val) => {
  if (!val) return '-';
  let iso = '';
  if (val instanceof Date && !Number.isNaN(val.getTime())) {
    iso = val.toISOString().slice(0, 10);
  } else {
    const s = String(val).trim();
    if (/^\d{4}-\d{2}-\d{2}/.test(s)) iso = s.slice(0, 10);
    else return s || '-';
  }
  const [yStr, mStr, dStr] = iso.split('-');
  const mIdx = parseInt(mStr, 10) - 1;
  const day = parseInt(dStr, 10);
  if (!Number.isFinite(day) || mIdx < 0 || mIdx > 11) return iso;
  return `${day} ${MONTH_NAMES_SHORT_ID[mIdx]} ${yStr}`;
};

function buildChannelMtdMap(live) {
  const byId = new Map();
  const byName = new Map();
  const list = Array.isArray(live?.channel_mtd)
    ? live.channel_mtd
    : (Array.isArray(live?.omzet_mtd_by_channel) ? live.omzet_mtd_by_channel : []);
  list.forEach((row) => {
    const amt = toNum(row.mtd_amount);
    if (row.payment_method_id) {
      byId.set(Number(row.payment_method_id), amt);
    }
    const key = String(row.channel_name || '').trim().toLowerCase();
    if (key) {
      byName.set(key, amt);
    }
  });
  return { byId, byName };
}

function resolveChannelMtd(item, { byId, byName }) {
  if (item.payment_method_id && byId.has(Number(item.payment_method_id))) {
    return byId.get(Number(item.payment_method_id));
  }
  const rawName = String(item.channel_name || '').trim().toLowerCase();
  if (rawName && byName.has(rawName)) {
    return byName.get(rawName);
  }
  const cashierAmt = toNum(item.amount_cashier);
  return cashierAmt > 0 ? cashierAmt : toNum(item.amount_app);
}

/**
 * Group & sort omzet_items identically to CashierAdminRecapView (singles + parent groups with children kept together).
 */
function buildGroupedOmzetEntries(omzetItems = [], paymentMethods = []) {
  const pmById = new Map(
    (Array.isArray(paymentMethods) ? paymentMethods : []).map((pm) => [Number(pm.id), pm])
  );
  const childrenByParent = new Map();
  const rawSingles = [];

  (Array.isArray(omzetItems) ? omzetItems : []).forEach((item) => {
    const pmId = item.payment_method_id ? Number(item.payment_method_id) : null;
    const pid =
      (item.parent_id ? Number(item.parent_id) : null) ??
      (pmId ? (pmById.get(pmId)?.parent_id ? Number(pmById.get(pmId).parent_id) : null) : null);

    if (pid && pmById.has(pid)) {
      const list = childrenByParent.get(pid) || [];
      list.push(item);
      childrenByParent.set(pid, list);
    } else {
      rawSingles.push(item);
    }
  });

  // Avoid duplicating a stored parent row alongside its grouped children
  const parentRowNotes = new Map();
  const singles = rawSingles.filter((item) => {
    const pmId = item.payment_method_id ? Number(item.payment_method_id) : null;
    if (pmId && childrenByParent.has(pmId)) {
      if (item.notes) parentRowNotes.set(pmId, item.notes);
      return false;
    }
    return true;
  });

  const getItemSortOrder = (item) =>
    item?.payment_method_id
      ? (pmById.get(Number(item.payment_method_id))?.sort_order ?? 999999)
      : 999999;

  const entries = [
    ...singles.map((item) => ({ kind: 'single', item })),
    ...Array.from(childrenByParent.entries()).map(([pid, children]) => ({
      kind: 'group',
      parentId: pid,
      parentName: pmById.get(pid)?.name || 'Admin Pesanan',
      isTaxable: Boolean(pmById.get(pid)?.is_taxable),
      notes: parentRowNotes.get(pid) || '-',
      children: children.slice().sort((a, b) => {
        const orderA = getItemSortOrder(a);
        const orderB = getItemSortOrder(b);
        if (orderA !== orderB) return orderA - orderB;
        return String(a.channel_name || '').localeCompare(String(b.channel_name || ''), 'id');
      })
    }))
  ];

  const getEntrySortOrder = (entry) => {
    if (entry.kind === 'group') {
      const childOrders = entry.children.map((c) => getItemSortOrder(c));
      const minChildOrder = childOrders.length > 0 ? Math.min(...childOrders) : 999999;
      return minChildOrder < 999999 ? minChildOrder : (pmById.get(entry.parentId)?.sort_order ?? 999999);
    }
    return getItemSortOrder(entry.item);
  };

  entries.sort((a, b) => {
    const orderA = getEntrySortOrder(a);
    const orderB = getEntrySortOrder(b);
    if (orderA !== orderB) return orderA - orderB;
    const nameA = a.kind === 'group' ? a.parentName : String(a.item.channel_name || '');
    const nameB = b.kind === 'group' ? b.parentName : String(b.item.channel_name || '');
    return nameA.localeCompare(nameB, 'id');
  });

  return entries;
}

/**
 * Render a structured single-date Cashier Report PDF and convert it to a crisp JPEG Buffer.
 * @param {Object} params
 * @param {Object} params.dailyReport - Response object from CashierReport.getDailyReport
 * @param {string} params.branchName
 * @param {string} params.dateParam - YYYY-MM-DD
 * @returns {Promise<Buffer>}
 */
async function buildCashierReportImageBuffer({ dailyReport, branchName, dateParam }) {
  const tmpDir = os.tmpdir();
  const tmpPdfPath = path.join(tmpDir, `cashier-report-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.pdf`);

  // Generous vertical page size (still crisp 841.89pt landscape width) so medium tables never split unnecessarily
  const PAGE_W = 841.89;
  const PAGE_H = 1120;
  const MARGIN = 28;
  const CONTENT_W = PAGE_W - MARGIN * 2;
  const MAX_Y = PAGE_H - MARGIN;

  const doc = new PDFDocument({
    size: [PAGE_W, PAGE_H],
    margin: MARGIN,
    autoFirstPage: false
  });

  const writeStream = fs.createWriteStream(tmpPdfPath);
  doc.pipe(writeStream);

  let y = MARGIN;

  const newPage = () => {
    doc.addPage({ size: [PAGE_W, PAGE_H], margin: MARGIN });
    y = MARGIN;
  };

  const ensureSpace = (heightNeeded) => {
    if (y + heightNeeded > MAX_Y) {
      newPage();
      return true;
    }
    return false;
  };

  const drawSectionBar = (title, bgColor = '#D9D9D9') => {
    ensureSpace(24);
    doc.save();
    doc.rect(MARGIN, y, CONTENT_W, 18).fillAndStroke(bgColor, '#000000');
    doc.fillColor('#000000').font('Helvetica-Bold').fontSize(9);
    doc.text(title, MARGIN + 6, y + 4.5, { width: CONTENT_W - 12, align: 'left' });
    doc.restore();
    y += 18;
  };

  const measureRowHeight = (cols, widths, { bold = false, fontSize = 7.5, rowHeight = 16 } = {}) => {
    doc.font(bold ? 'Helvetica-Bold' : 'Helvetica').fontSize(fontSize);
    let maxTextH = 0;
    cols.forEach((cell, i) => {
      if (isRpCell(cell)) {
        const h = doc.heightOfString(`Rp ${fmtRpNum(cell.value)}`, { width: Math.max(10, widths[i] - 8) });
        if (h > maxTextH) maxTextH = h;
      } else {
        const h = doc.heightOfString(String(cell ?? ''), { width: Math.max(10, widths[i] - 8) });
        if (h > maxTextH) maxTextH = h;
      }
    });
    return Math.max(rowHeight, Math.ceil(maxTextH) + 7);
  };

  const drawTableRow = (cols, widths, { fill = null, bold = false, fontSize = 7.5, rowHeight = 16, aligns = [], onPageBreak = null } = {}) => {
    const actualH = measureRowHeight(cols, widths, { bold, fontSize, rowHeight });
    const wrapped = ensureSpace(actualH);
    if (wrapped && typeof onPageBreak === 'function') {
      onPageBreak();
    }

    let x = MARGIN;
    cols.forEach((cell, i) => {
      const w = widths[i];
      doc.save();
      if (fill) {
        doc.rect(x, y, w, actualH).fillAndStroke(fill, '#334155');
      } else {
        doc.rect(x, y, w, actualH).stroke('#334155');
      }
      doc.fillColor('#000000').font(bold ? 'Helvetica-Bold' : 'Helvetica').fontSize(fontSize);
      if (isRpCell(cell)) {
        const innerW = Math.max(8, w - 8);
        doc.text('Rp', x + 4, y + 4, { width: 16, align: 'left' });
        doc.text(fmtRpNum(cell.value), x + 4, y + 4, { width: innerW, align: 'right' });
      } else {
        const align = aligns[i] || 'left';
        doc.text(String(cell ?? ''), x + 4, y + 4, {
          width: Math.max(8, w - 8),
          align
        });
      }
      doc.restore();
      x += w;
    });

    y += actualH;
    return wrapped;
  };

  // Start first page
  newPage();

  const report = dailyReport?.report || {};
  const target = dailyReport?.target || {};
  const live = dailyReport?.live_metrics || {};
  const branchConfig = dailyReport?.branch_config || {};

  const targetSales = toNum(target.target_sales);
  const targetTc = toNum(target.target_tc);
  const targetApc = targetTc > 0 ? round2(targetSales / targetTc) : toNum(target.target_apc);

  const dailyTc = toNum(report.total_customer ?? report.tc);
  const dailyGross = toNum(report.omzet_gross);
  const dailyPb1 = toNum(report.pb1_amount);
  const dailyNet = toNum(report.omzet_net) || Math.max(0, round2(dailyGross - dailyPb1));
  const dailyApc = dailyTc > 0 ? round2(dailyNet / dailyTc) : toNum(report.apc);

  const mtdTc = toNum(live.mtd_tc);
  const mtdOmzetGross = toNum(live.mtd_omzet_gross);
  const mtdOmzetNet = toNum(live.mtd_omzet_net);
  const mtdPb1 = Math.max(0, round2(mtdOmzetGross - mtdOmzetNet));
  const mtdApc = mtdTc > 0 ? round2(mtdOmzetNet / mtdTc) : toNum(live.mtd_apc);
  const monthulized = toNum(live.monthulized_omzet_net);

  // 1. Title & Identity
  doc.font('Helvetica-Bold').fontSize(13).fillColor('#000000').text('BOSGIL GROUP', MARGIN, y, { width: CONTENT_W, align: 'center' });
  y += 16;
  doc.font('Helvetica-Bold').fontSize(10).text('DATA LAPORAN HARIAN KASIR', MARGIN, y, { width: CONTENT_W, align: 'center' });
  y += 16;

  doc.font('Helvetica').fontSize(8.5);
  const metaLeft = [
    ['NAMA OUTLET', branchName || '-'],
    ['TANGGAL', fmtDate(report.report_date || dateParam)],
    ['DIBUAT OLEH', report.created_by_names || report.submitted_by_name || '-']
  ];
  metaLeft.forEach(([k, v]) => {
    doc.font('Helvetica-Bold').text(k, MARGIN, y, { width: 95 });
    doc.font('Helvetica').text(`: ${v}`, MARGIN + 95, y, { width: 320 });
    y += 12;
  });
  y += 6;

  // Target & Monthulized summary bar
  const sumW = [196.47, 196.47, 196.47, 196.48];
  drawTableRow(['TARGET SALES', '', '', rpCell(targetSales)], sumW, {
    fill: '#D9D9D9',
    bold: true,
    aligns: ['left', 'left', 'left', 'right']
  });
  drawTableRow(['MONTHULIZED', '', '', rpCell(monthulized)], sumW, {
    fill: '#FFFF00',
    bold: true,
    aligns: ['left', 'left', 'left', 'right']
  });
  y += 8;

  // 2. TC & APC Bulanan + Harian
  drawSectionBar('LAPORAN TC & APC BULANAN');
  drawTableRow(['KETERANGAN', 'TARGET', 'JUMLAH YANG TERCAPAI', 'BELUM TERCAPAI'], sumW, {
    fill: '#FFFF00',
    bold: true,
    aligns: ['center', 'center', 'center', 'center']
  });
  drawTableRow(['TC', fmtInt(targetTc), fmtInt(mtdTc), fmtInt(targetTc - mtdTc)], sumW, {
    aligns: ['center', 'right', 'right', 'right']
  });
  drawTableRow(['APC', rpCell(targetApc), rpCell(mtdApc), rpCell(targetApc - mtdApc)], sumW, {
    aligns: ['center', 'right', 'right', 'right']
  });
  y += 8;

  drawSectionBar('LAPORAN TC & APC HARIAN');
  const tcHarW = [40, 352.94, 196.47, 196.48];
  drawTableRow(['NO', 'KETERANGAN', 'HARIAN', 'BULANAN (MTD)'], tcHarW, {
    fill: '#FFFF00',
    bold: true,
    aligns: ['center', 'left', 'center', 'center']
  });
  drawTableRow([1, 'Jumlah Transaksi / TC', fmtInt(dailyTc), fmtInt(mtdTc)], tcHarW, {
    aligns: ['center', 'left', 'right', 'right']
  });
  drawTableRow([2, 'Rata - Rata Per Transaksi / APC', rpCell(dailyApc), rpCell(mtdApc)], tcHarW, {
    aligns: ['center', 'left', 'right', 'right']
  });
  y += 8;

  // 3. LAPORAN OMZET
  const omzW = [32, 165, 115, 115, 115, 100, 143.89];
  const omzHeaders = ['NO', 'KETERANGAN', 'APK. PIHAK KE-3', 'INPUTAN KASIR', 'MONTH DATE', 'SELISIH', 'KETERANGAN LAIN'];
  const drawOmzetHeader = () => {
    drawTableRow(omzHeaders, omzW, {
      fill: '#FFFF00',
      bold: true,
      aligns: ['center', 'left', 'center', 'center', 'center', 'center', 'left']
    });
  };

  const omzItems = Array.isArray(dailyReport?.omzet_items) ? dailyReport.omzet_items : [];
  const groupedEntries = buildGroupedOmzetEntries(omzItems, dailyReport?.payment_methods || []);
  const mtdMap = buildChannelMtdMap(live);

  const omzetAppTotal =
    report.omzet_sales_app !== null && report.omzet_sales_app !== undefined
      ? toNum(report.omzet_sales_app)
      : omzItems.reduce((s, it) => s + toNum(it.amount_app), 0);
  const omzetCashierTotal =
    omzItems.length > 0
      ? omzItems.reduce((s, it) => s + (toNum(it.amount_cashier) > 0 ? toNum(it.amount_cashier) : toNum(it.amount_app)), 0)
      : dailyGross;

  drawSectionBar('LAPORAN OMZET');
  drawOmzetHeader();

  drawTableRow(
    [1, 'Omzet Penjualan', rpCell(omzetAppTotal), rpCell(omzetCashierTotal), rpCell(mtdOmzetGross), rpCell(omzetCashierTotal - omzetAppTotal), report.omzet_sales_notes || '-'],
    omzW,
    { bold: true, aligns: ['center', 'left', 'right', 'right', 'right', 'right', 'left'], onPageBreak: drawOmzetHeader }
  );

  let omzNo = 2;
  let sumApp = 0;
  let sumCashier = 0;

  groupedEntries.forEach((entry) => {
    if (entry.kind === 'single') {
      const item = entry.item;
      const appAmt = toNum(item.amount_app);
      const cashierAmt = toNum(item.amount_cashier);
      const mtdAmt = resolveChannelMtd(item, mtdMap);
      const diff = round2(cashierAmt - appAmt);
      sumApp += appAmt;
      sumCashier += cashierAmt > 0 ? cashierAmt : appAmt;

      drawTableRow(
        [omzNo++, String(item.channel_name || 'Lainnya'), rpCell(appAmt), rpCell(cashierAmt), rpCell(mtdAmt), rpCell(diff), item.notes || '-'],
        omzW,
        { aligns: ['center', 'left', 'right', 'right', 'right', 'right', 'left'], onPageBreak: drawOmzetHeader }
      );
      return;
    }

    const gApp = entry.children.reduce((s, c) => s + toNum(c.amount_app), 0);
    const gCashierRaw = entry.children.reduce((s, c) => s + toNum(c.amount_cashier), 0);
    const gCashierEff = entry.children.reduce(
      (s, c) => s + (toNum(c.amount_cashier) > 0 ? toNum(c.amount_cashier) : toNum(c.amount_app)),
      0
    );
    const gMtd = entry.children.reduce((s, c) => s + resolveChannelMtd(c, mtdMap), 0);
    const gDiff = round2(gCashierRaw - gApp);
    sumApp += gApp;
    sumCashier += gCashierEff;

    // Keep parent + children block from splitting awkwardly if close to page bottom
    const groupEstimatedH = (1 + entry.children.length) * 16;
    if (ensureSpace(Math.min(groupEstimatedH, MAX_Y - MARGIN - 20))) {
      drawOmzetHeader();
    }

    drawTableRow(
      [omzNo++, entry.parentName, rpCell(gApp), rpCell(gCashierRaw), rpCell(gMtd), rpCell(gDiff), entry.notes || '-'],
      omzW,
      { fill: '#FFFDE7', bold: true, aligns: ['center', 'left', 'right', 'right', 'right', 'right', 'left'], onPageBreak: drawOmzetHeader }
    );

    entry.children.forEach((child) => {
      const cApp = toNum(child.amount_app);
      const cCashier = toNum(child.amount_cashier);
      const cMtd = resolveChannelMtd(child, mtdMap);
      const cDiff = round2(cCashier - cApp);
      const childName = String(child.channel_name || 'Sub-Metode').trim();
      drawTableRow(
        ['', `  • ${childName}`, rpCell(cApp), rpCell(cCashier), rpCell(cMtd), rpCell(cDiff), child.notes || '-'],
        omzW,
        { fill: '#FAFAFA', aligns: ['center', 'left', 'right', 'right', 'right', 'right', 'left'], onPageBreak: drawOmzetHeader }
      );
    });
  });

  const displaySumApp = sumApp > 0 ? sumApp : omzetAppTotal;
  const displaySumCashier = sumCashier > 0 ? sumCashier : omzetCashierTotal;
  const pb1AppAmt = report.pb1_app_amount !== null && report.pb1_app_amount !== undefined ? toNum(report.pb1_app_amount) : null;
  const showDailyPb1 = branchConfig.show_pb1 !== false || dailyPb1 > 0 || toNum(pb1AppAmt) > 0;

  ensureSpace(showDailyPb1 ? 52 : 20);
  drawTableRow(
    ['', 'TOTAL OMZET', rpCell(displaySumApp), rpCell(displaySumCashier), rpCell(mtdOmzetGross), rpCell(displaySumCashier - displaySumApp), ''],
    omzW,
    { fill: '#F2F2F2', bold: true, aligns: ['center', 'left', 'right', 'right', 'right', 'right', 'left'] }
  );
  if (showDailyPb1) {
    drawTableRow(
      ['', 'PB1 10% (Terkumpul)', pb1AppAmt !== null ? rpCell(pb1AppAmt) : '', rpCell(dailyPb1), rpCell(mtdPb1), pb1AppAmt !== null ? rpCell(dailyPb1 - pb1AppAmt) : '', report.pb1_notes || ''],
      omzW,
      { fill: '#F2F2F2', aligns: ['center', 'left', 'right', 'right', 'right', 'right', 'left'] }
    );
    drawTableRow(
      ['', 'TOTAL OMZET NET', pb1AppAmt !== null ? rpCell(Math.max(0, displaySumApp - pb1AppAmt)) : '', rpCell(dailyNet), rpCell(mtdOmzetNet), '', ''],
      omzW,
      { fill: '#E2E8F0', bold: true, aligns: ['center', 'left', 'right', 'right', 'right', 'right', 'left'] }
    );
  }
  y += 8;

  // 4. HPP & OPERASIONAL
  const exp = live.expenses || {};
  const hppDaily = toNum(exp.hpp_daily);
  const opsDaily = toNum(exp.operasional_daily);
  const hppMtd = toNum(exp.hpp_mtd);
  const opsMtd = toNum(exp.operasional_mtd);
  const hppW = [36, 250, 145, 95, 165, 94.89];

  ensureSpace(75);
  drawSectionBar('LAPORAN HPP HARIAN & BULANAN');
  drawTableRow(['NO', 'KETERANGAN', 'HARIAN', '%', 'BULANAN', '%'], hppW, {
    fill: '#FFFF00',
    bold: true,
    aligns: ['center', 'left', 'center', 'center', 'center', 'center']
  });
  drawTableRow([1, 'HPP / BAHAN BAKU', rpCell(hppDaily), fmtPct(dailyNet > 0 ? hppDaily / dailyNet : 0), rpCell(hppMtd), fmtPct(mtdOmzetNet > 0 ? hppMtd / mtdOmzetNet : 0)], hppW, {
    bold: true,
    aligns: ['center', 'left', 'right', 'right', 'right', 'right']
  });
  drawTableRow([2, 'OPERASIONAL', rpCell(opsDaily), fmtPct(dailyNet > 0 ? opsDaily / dailyNet : 0), rpCell(opsMtd), fmtPct(mtdOmzetNet > 0 ? opsMtd / mtdOmzetNet : 0)], hppW, {
    bold: true,
    aligns: ['center', 'left', 'right', 'right', 'right', 'right']
  });
  y += 8;

  // 5. SINKRONISASI PENJUALAN (if any)
  const soldItems = Array.isArray(dailyReport?.sold_items) ? dailyReport.sold_items : [];
  if (branchConfig.show_sold_items || soldItems.length > 0) {
    const col1Header = soldItems[0]?.unit1_label || 'AYAM BOSGIL / EKOR';
    const col2Header = soldItems[0]?.unit2_label || 'KAMBING / BKS';
    const soldW = [40, 395.89, 175, 175];

    ensureSpace(36 + soldItems.length * 16);
    drawSectionBar('LAPORAN SINKRONISASI PENJUALAN');
    const drawSoldHeader = () => {
      drawTableRow(['NO', 'KETERANGAN', col1Header, col2Header], soldW, {
        fill: '#FFFF00',
        bold: true,
        aligns: ['center', 'left', 'center', 'center']
      });
    };
    drawSoldHeader();
    soldItems.forEach((si, idx) => {
      const isText = si.input_type === 'text';
      const isFormula = si.input_type === 'formula_penjualan_fisik' || si.input_type === 'formula_selisih';
      const raw1 = si.qty1 !== undefined && si.qty1 !== null ? si.qty1 : si.qty_sold;
      const raw2 = si.qty2 !== undefined && si.qty2 !== null ? si.qty2 : si.qty_sold_2;
      const v1 = isText ? (si.text_value || '-') : fmtDec(raw1);
      const v2 = isText ? (si.text_value_2 || '-') : (si.unit2_label === null ? '-' : fmtDec(raw2));
      drawTableRow([idx + 1, si.item_name || '-', v1, v2], soldW, {
        bold: isFormula,
        fill: isFormula ? '#F8FAFC' : null,
        aligns: ['center', 'left', isText ? 'left' : 'right', isText ? 'left' : 'right'],
        onPageBreak: drawSoldHeader
      });
    });
    y += 8;
  }

  // 6. ENTERTAINMENTS & GOODS RECEIPTS (if any)
  const entertainments = Array.isArray(dailyReport?.entertainments) ? dailyReport.entertainments : [];
  if (entertainments.length > 0) {
    const entW = [32, 165, 200, 250, 138.89];
    ensureSpace(54 + entertainments.length * 16);
    drawSectionBar('RINCIAN ENTERTAINT');
    const drawEntHeader = () => {
      drawTableRow(['NO', 'NAMA PENGAMBIL', 'KEPERLUAN', 'PRODUK', 'TOTAL HARGA'], entW, {
        fill: '#FFFF00',
        bold: true,
        aligns: ['center', 'left', 'left', 'left', 'right']
      });
    };
    drawEntHeader();
    let entTotal = 0;
    entertainments.forEach((ent, idx) => {
      const amt = toNum(ent.total_price);
      entTotal += amt;
      drawTableRow(
        [idx + 1, ent.taker_name || '-', ent.purpose || '-', ent.product_desc || ent.product_name || '-', rpCell(amt)],
        entW,
        { aligns: ['center', 'left', 'left', 'left', 'right'], onPageBreak: drawEntHeader }
      );
    });
    drawTableRow(['', 'TOTAL ENTERTAINT', '', '', rpCell(entTotal)], entW, {
      fill: '#F2F2F2',
      bold: true,
      aligns: ['center', 'left', 'left', 'left', 'right']
    });
    y += 8;
  }

  const goodsReceipts = Array.isArray(dailyReport?.goods_receipts) ? dailyReport.goods_receipts : [];
  if (goodsReceipts.length > 0) {
    const grW = [36, 360, 120, 110, 159.89];
    ensureSpace(36 + goodsReceipts.length * 16);
    drawSectionBar('DATA PENERIMAAN BARANG');
    const drawGrHeader = () => {
      drawTableRow(['NO', 'NAMA BARANG', 'SATUAN', 'QTY', 'KETERANGAN'], grW, {
        fill: '#FFC000',
        bold: true,
        aligns: ['center', 'left', 'center', 'right', 'left']
      });
    };
    drawGrHeader();
    goodsReceipts.forEach((g, idx) => {
      drawTableRow(
        [idx + 1, g.item_name || '-', g.unit || '-', fmtDec(g.qty), g.notes || '-'],
        grW,
        { aligns: ['center', 'left', 'center', 'right', 'left'], onPageBreak: drawGrHeader }
      );
    });
    y += 8;
  }

  // 7. DP / DEPOSIT ORDERS (if rows exist)
  const dpOrders = Array.isArray(dailyReport?.dp_orders) ? dailyReport.dp_orders : [];
  if (dpOrders.length > 0) {
    const dpW = [26, 120, 68, 78, 68, 75, 68, 75, 65, 78, 64.89];
    const drawDpHeader = () => {
      drawTableRow(
        ['NO', 'KONSUMEN', 'TGL AMBIL', 'HARGA PRODUK', 'TGL DP', 'DP/DEPOSIT', 'TGL LUNAS', 'SISA LUNAS', 'ONGKIR', 'TOTAL', 'VIA'],
        dpW,
        { fill: '#FCE4D6', bold: true, fontSize: 6.5, aligns: ['center', 'left', 'center', 'right', 'center', 'right', 'center', 'right', 'right', 'right', 'center'] }
      );
    };
    ensureSpace(54);
    drawSectionBar('LAPORAN DP / DEPOSIT PENJUALAN OUTLET');
    drawDpHeader();
    dpOrders.forEach((o, idx) => {
      const prod = toNum(o.product_total_amount);
      const ongkir = toNum(o.ongkir_amount);
      const total = toNum(o.total_amount) || round2(prod + ongkir);
      drawTableRow(
        [
          idx + 1,
          o.customer_name || '-',
          fmtDate(o.planned_pickup_date),
          rpCell(prod),
          fmtDate(o.dp_transfer_date),
          rpCell(o.dp_amount),
          fmtDate(o.settlement_transfer_date),
          rpCell(o.settlement_amount),
          rpCell(ongkir),
          rpCell(total),
          o.dp_channel || o.settlement_channel || '-'
        ],
        dpW,
        { fontSize: 6.5, aligns: ['center', 'left', 'center', 'right', 'center', 'right', 'center', 'right', 'right', 'right', 'center'], onPageBreak: drawDpHeader }
      );
    });
    y += 8;
  }

  // 8. ADMIN PESANAN (if rows exist)
  const adminOrders = Array.isArray(dailyReport?.admin_orders) ? dailyReport.admin_orders : [];
  if (adminOrders.length > 0) {
    const admW = [26, 130, 82, 82, 75, 68, 80, 68, 75, 99.89];
    const drawAdmHeader = () => {
      drawTableRow(
        ['NO', 'KONSUMEN', 'TF BCA', 'TF MANDIRI', 'DP', 'TGL DP', 'SISA LUNAS', 'TGL LUNAS', 'ONGKIR', 'TOTAL'],
        admW,
        { fill: '#FCE4D6', bold: true, fontSize: 6.5, aligns: ['center', 'left', 'right', 'right', 'right', 'center', 'right', 'center', 'right', 'right'] }
      );
    };
    ensureSpace(54);
    drawSectionBar('LAPORAN ADMIN PESANAN PENJUALAN HARI INI');
    drawAdmHeader();
    let sumAdmBca = 0;
    let sumAdmMandiri = 0;
    let sumAdmDp = 0;
    let sumAdmSisa = 0;
    let sumAdmOngkir = 0;
    let sumAdmTotal = 0;
    adminOrders.forEach((o, idx) => {
      const bca = toNum(o.tf_bca_amount) + toNum(o.extra_data?.tf_bca_c1_amount);
      const mandiri = toNum(o.tf_mandiri_amount);
      const dp = toNum(o.dp_amount);
      const sisa = toNum(o.settlement_amount);
      const ongkir = toNum(o.ongkir_amount) || round2(toNum(o.ongkir_bca_amount) + toNum(o.ongkir_mandiri_amount));
      const total = toNum(o.total_amount) || round2(bca + mandiri + ongkir);
      sumAdmBca += bca;
      sumAdmMandiri += mandiri;
      sumAdmDp += dp;
      sumAdmSisa += sisa;
      sumAdmOngkir += ongkir;
      sumAdmTotal += total;

      drawTableRow(
        [
          idx + 1,
          o.customer_name || '-',
          rpCell(bca),
          rpCell(mandiri),
          rpCell(dp),
          fmtDate(o.dp_transfer_date),
          rpCell(sisa),
          fmtDate(o.settlement_transfer_date),
          rpCell(ongkir),
          rpCell(total)
        ],
        admW,
        { fontSize: 6.5, aligns: ['center', 'left', 'right', 'right', 'right', 'center', 'right', 'center', 'right', 'right'], onPageBreak: drawAdmHeader }
      );
    });
    drawTableRow(
      ['', 'TOTAL ADMIN PESANAN', rpCell(sumAdmBca), rpCell(sumAdmMandiri), rpCell(sumAdmDp), '', rpCell(sumAdmSisa), '', rpCell(sumAdmOngkir), rpCell(sumAdmTotal)],
      admW,
      { fill: '#F2F2F2', bold: true, fontSize: 6.5, aligns: ['center', 'left', 'right', 'right', 'right', 'center', 'right', 'center', 'right', 'right'] }
    );
    y += 8;
  }

  // 9. CATATAN KASIR (if present)
  if (report.kasir_notes && String(report.kasir_notes).trim()) {
    ensureSpace(40);
    drawSectionBar('CATATAN KASIR');
    drawTableRow([String(report.kasir_notes).trim()], [CONTENT_W], {
      aligns: ['left']
    });
  }

  doc.end();

  await new Promise((resolve, reject) => {
    writeStream.on('finish', resolve);
    writeStream.on('error', reject);
    doc.on('error', reject);
  });

  try {
    return await exportPDFToJPEG(tmpPdfPath);
  } finally {
    fs.unlink(tmpPdfPath, () => {});
  }
}

module.exports = {
  buildCashierReportImageBuffer
};
