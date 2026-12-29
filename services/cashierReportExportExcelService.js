const { goodsReceiptRows } = require('./cashierGoodsReceiptService');
const ExcelJS = require('exceljs');

const toNum = (val) => {
  const n = Number(val);
  return Number.isFinite(n) ? n : 0;
};

const round2 = (val) => Math.round((toNum(val) + Number.EPSILON) * 100) / 100;

const fmtDate = (val) => {
  if (!val) return '-';
  if (val instanceof Date && !Number.isNaN(val.getTime())) {
    return val.toISOString().slice(0, 10);
  }
  const s = String(val).trim();
  if (/^\d{4}-\d{2}-\d{2}/.test(s)) return s.slice(0, 10);
  return s || '-';
};

const isNumericCellVal = (val) =>
  typeof val === 'number' || (val !== null && typeof val === 'object' && typeof val.result === 'number');

const BLACK_BORDER = {
  top: { style: 'thin', color: { argb: 'FF000000' } },
  left: { style: 'thin', color: { argb: 'FF000000' } },
  bottom: { style: 'thin', color: { argb: 'FF000000' } },
  right: { style: 'thin', color: { argb: 'FF000000' } }
};

const GRAY_TITLE_FILL = {
  type: 'pattern',
  pattern: 'solid',
  fgColor: { argb: 'FFD9D9D9' }
};

const YELLOW_HEADER_FILL = {
  type: 'pattern',
  pattern: 'solid',
  fgColor: { argb: 'FFFFFF00' }
};

const ORANGE_HEADER_FILL = {
  type: 'pattern',
  pattern: 'solid',
  fgColor: { argb: 'FFFFC000' }
};

const PEACH_HEADER_FILL = {
  type: 'pattern',
  pattern: 'solid',
  fgColor: { argb: 'FFFCE4D6' }
};

const TOTAL_GRAY_FILL = {
  type: 'pattern',
  pattern: 'solid',
  fgColor: { argb: 'FFF2F2F2' }
};

const RP_FMT = '_("Rp"* #,##0_);_("Rp"* (#,##0);_("Rp"* "-"_);_(@_)';
const INT_FMT = '#,##0;(#,##0);"-"';
const DEC_FMT = '#,##0.##;(#,##0.##);"-"';

function styleRowCells(
  row,
  colCount,
  {
    fill = null,
    bold = false,
    border = true,
    centerCols = [],
    rpCols = [],
    intCols = [],
    decCols = [],
    pctCols = [],
    wrapCols = []
  } = {}
) {
  const centerSet = new Set(centerCols);
  const rpSet = new Set(rpCols);
  const intSet = new Set(intCols);
  const decSet = new Set(decCols);
  const pctSet = new Set(pctCols);
  const wrapSet = new Set(wrapCols);

  for (let c = 1; c <= colCount; c += 1) {
    const cell = row.getCell(c);
    if (fill) cell.fill = fill;
    cell.font = { name: 'Calibri', size: 10, bold: Boolean(bold), color: { argb: 'FF000000' } };
    if (border) cell.border = BLACK_BORDER;

    const numeric = isNumericCellVal(cell.value);
    if (rpSet.has(c) && numeric) {
      cell.numFmt = RP_FMT;
      cell.alignment = { horizontal: 'right', vertical: 'middle', wrapText: wrapSet.has(c) };
    } else if (intSet.has(c) && numeric) {
      cell.numFmt = INT_FMT;
      cell.alignment = { horizontal: 'right', vertical: 'middle', wrapText: wrapSet.has(c) };
    } else if (decSet.has(c) && numeric) {
      cell.numFmt = DEC_FMT;
      cell.alignment = { horizontal: 'center', vertical: 'middle', wrapText: wrapSet.has(c) };
    } else if (pctSet.has(c) && numeric) {
      cell.numFmt = '0%';
      cell.alignment = { horizontal: 'right', vertical: 'middle', wrapText: wrapSet.has(c) };
    } else if (centerSet.has(c)) {
      cell.alignment = { horizontal: 'center', vertical: 'middle', wrapText: wrapSet.has(c) };
    } else {
      cell.alignment = { horizontal: 'left', vertical: 'middle', wrapText: wrapSet.has(c) };
    }
  }
}

function addMergedTitleBar(ws, title, colSpan) {
  const row = ws.addRow([title]);
  if (colSpan > 1) {
    ws.mergeCells(row.number, 1, row.number, colSpan);
  }
  row.height = 20;
  for (let c = 1; c <= colSpan; c += 1) {
    const cell = row.getCell(c);
    cell.fill = GRAY_TITLE_FILL;
    cell.font = { name: 'Calibri', size: 10, bold: true, color: { argb: 'FF000000' } };
    cell.alignment = { horizontal: 'center', vertical: 'middle' };
    cell.border = BLACK_BORDER;
  }
  return row;
}

function addTableHeaderRow(ws, headers, fill = YELLOW_HEADER_FILL) {
  const row = ws.addRow(headers);
  row.height = 24;
  for (let c = 1; c <= headers.length; c += 1) {
    const cell = row.getCell(c);
    cell.fill = fill;
    cell.font = { name: 'Calibri', size: 10, bold: true, color: { argb: 'FF000000' } };
    cell.alignment = { horizontal: 'center', vertical: 'middle', wrapText: true };
    cell.border = BLACK_BORDER;
  }
  return row;
}

function buildChannelMtdMap(liveMetrics) {
  const byId = new Map();
  const byName = new Map();
  for (const ch of liveMetrics?.channel_mtd || []) {
    const info = {
      mtd_amount: toNum(ch.mtd_amount),
      prior_mtd_amount: toNum(ch.prior_mtd_amount)
    };
    if (ch.payment_method_id) byId.set(Number(ch.payment_method_id), info);
    if (ch.channel_name) byName.set(String(ch.channel_name).toLowerCase().trim(), info);
  }
  return { byId, byName };
}

function resolveChannelMtdInfo(item, { byId, byName }) {
  if (item.payment_method_id && byId.has(Number(item.payment_method_id))) {
    return byId.get(Number(item.payment_method_id));
  }
  const nameKey = String(item.channel_name || '').toLowerCase().trim();
  if (nameKey && byName.has(nameKey)) {
    return byName.get(nameKey);
  }
  const dayAmt = toNum(item.amount_cashier) > 0 ? toNum(item.amount_cashier) : toNum(item.amount_app);
  return { mtd_amount: dayAmt, prior_mtd_amount: 0 };
}

function appendDailyBlock(ws, dailyData, branchName) {
  const report = dailyData.report || {};
  const target = dailyData.target || {};
  const live = dailyData.live_metrics || {};
  const branchConfig = dailyData.branch_config || {};
  const dateStr = dailyData.report_date || fmtDate(report.report_date);

  const targetSales = toNum(target.target_sales);
  const targetTc = toNum(target.target_tc);
  const targetApc = targetTc > 0 ? Math.round(targetSales / targetTc) : toNum(target.target_apc);

  const dailyTc = toNum(report.total_customer);
  const dailyGross = toNum(report.omzet_gross);
  const dailyPb1 = toNum(report.pb1_amount);
  const dailyNet = toNum(report.omzet_net) || Math.max(0, round2(dailyGross - dailyPb1));
  const dailyApc = dailyTc > 0 ? round2(dailyNet / dailyTc) : toNum(report.apc);

  const mtdTc = toNum(live.mtd_tc);
  const priorMtdTc = Math.max(0, toNum(live.prior_mtd_tc));
  const mtdOmzetGross = toNum(live.mtd_omzet_gross);
  const priorMtdGross = Math.max(0, toNum(live.prior_mtd_omzet_gross));
  const mtdOmzetNet = toNum(live.mtd_omzet_net);
  const priorMtdNet = Math.max(0, toNum(live.prior_mtd_omzet_net));
  const mtdApc = mtdTc > 0 ? round2(mtdOmzetNet / mtdTc) : toNum(live.mtd_apc);
  const monthulized = toNum(live.monthulized_omzet_net);

  // 1. Top Identity Header (BOSGIL GROUP / DATA LAPORAN KASIR)
  const rTitle1 = ws.addRow(['BOSGIL GROUP']);
  ws.mergeCells(rTitle1.number, 1, rTitle1.number, 4);
  rTitle1.getCell(1).font = { name: 'Calibri', size: 11, bold: true, color: { argb: 'FF000000' } };
  rTitle1.getCell(1).alignment = { horizontal: 'center', vertical: 'middle' };

  const rTitle2 = ws.addRow(['DATA LAPORAN KASIR']);
  ws.mergeCells(rTitle2.number, 1, rTitle2.number, 4);
  rTitle2.getCell(1).font = { name: 'Calibri', size: 10, bold: true, color: { argb: 'FF000000' } };
  rTitle2.getCell(1).alignment = { horizontal: 'center', vertical: 'middle' };

  const rOutlet = ws.addRow(['NAMA OUTLET', '', '=', branchName || '-']);
  ws.mergeCells(rOutlet.number, 1, rOutlet.number, 2);
  styleRowCells(rOutlet, 4, { border: false, centerCols: [3] });

  const rDate = ws.addRow(['TANGGAL', '', '=', dateStr]);
  ws.mergeCells(rDate.number, 1, rDate.number, 2);
  styleRowCells(rDate, 4, { border: false, centerCols: [3] });

  const rBy = ws.addRow(['DIBUAT OLEH', '', '=', report.created_by_names || report.submitted_by_name || '-']);
  ws.mergeCells(rBy.number, 1, rBy.number, 2);
  styleRowCells(rBy, 4, { border: false, centerCols: [3] });

  ws.addRow([]);

  // TARGET SALES & MONTHULIZED (formula wired after Omzet Total row is created)
  const rTarget = ws.addRow(['TARGET SALES', '', '', targetSales]);
  ws.mergeCells(rTarget.number, 1, rTarget.number, 3);
  styleRowCells(rTarget, 4, { bold: true, fill: GRAY_TITLE_FILL, centerCols: [1], rpCols: [4] });

  const rMonthulized = ws.addRow(['MONTHULIZED', '', '', monthulized]);
  ws.mergeCells(rMonthulized.number, 1, rMonthulized.number, 3);
  styleRowCells(rMonthulized, 4, { bold: true, fill: YELLOW_HEADER_FILL, centerCols: [1], rpCols: [4] });

  ws.addRow([]);

  // 2. LAPORAN TC & APC BULANAN
  addMergedTitleBar(ws, 'LAPORAN TC & APC BULANAN', 4);
  addTableHeaderRow(ws, ['KETERANGAN', 'TARGET', 'JUMLAH YANG TERCAPAI', 'JUMLAH YANG BELUM TERCAPAI'], YELLOW_HEADER_FILL);

  const rTcBulan = ws.addRow(['TC', targetTc, mtdTc, targetTc - mtdTc]);
  const rApcBulan = ws.addRow(['APC', targetApc, mtdApc, targetApc - mtdApc]);

  ws.addRow([]);

  // 3. LAPORAN TC & APC HARIAN
  addMergedTitleBar(ws, 'LAPORAN TC & APC HARIAN', 4);
  const tcHarHead = ws.addRow(['KETERANGAN', '', 'JUMLAH', 'TOTAL']);
  ws.mergeCells(tcHarHead.number, 1, tcHarHead.number, 2);
  tcHarHead.height = 22;
  for (let c = 1; c <= 4; c += 1) {
    const cell = tcHarHead.getCell(c);
    cell.fill = YELLOW_HEADER_FILL;
    cell.font = { name: 'Calibri', size: 10, bold: true, color: { argb: 'FF000000' } };
    cell.alignment = { horizontal: 'center', vertical: 'middle' };
    cell.border = BLACK_BORDER;
  }

  const rTcHar = ws.addRow([
    1,
    'Jumlah Transaksi / TC',
    dailyTc,
    { formula: `${priorMtdTc}+C${tcHarHead.number + 1}`, result: mtdTc }
  ]);
  styleRowCells(rTcHar, 4, { centerCols: [1], intCols: [3, 4] });

  const rApcHar = ws.addRow([
    2,
    'Rata - Rata Per Transaksi / APC',
    dailyApc,
    mtdApc
  ]);

  // Wire TC & APC Bulanan formulas referencing Daily/MTD rows
  rTcBulan.getCell(3).value = { formula: `D${rTcHar.number}`, result: mtdTc };
  rTcBulan.getCell(4).value = { formula: `B${rTcBulan.number}-C${rTcBulan.number}`, result: targetTc - mtdTc };
  styleRowCells(rTcBulan, 4, { centerCols: [1], intCols: [2, 3, 4] });

  rApcBulan.getCell(2).value = {
    formula: `IF(B${rTcBulan.number}>0,D${rTarget.number}/B${rTcBulan.number},0)`,
    result: targetApc
  };
  rApcBulan.getCell(3).value = { formula: `D${rApcHar.number}`, result: mtdApc };
  rApcBulan.getCell(4).value = { formula: `B${rApcBulan.number}-C${rApcBulan.number}`, result: targetApc - mtdApc };
  styleRowCells(rApcBulan, 4, { centerCols: [1], rpCols: [2, 3, 4] });

  ws.addRow([]);

  // 4. LAPORAN OMZET
  addMergedTitleBar(ws, 'LAPORAN OMZET', 7);
  addTableHeaderRow(
    ws,
    ['NO', 'KETERANGAN', 'NOMINAL APK. PIHAK KE-3', 'NOMINAL INPUTAN KASIR (BEEPOS)', 'MONTH DATE', 'SELISIH', 'KETERANGAN LAIN-LAINNYA'],
    YELLOW_HEADER_FILL
  );

  const omzItems = Array.isArray(dailyData.omzet_items) ? dailyData.omzet_items : [];
  const omzetAppTotal =
    report.omzet_sales_app !== null && report.omzet_sales_app !== undefined
      ? toNum(report.omzet_sales_app)
      : omzItems.reduce((s, it) => s + toNum(it.amount_app), 0);
  const omzetCashierTotal =
    omzItems.length > 0
      ? omzItems.reduce((s, it) => s + toNum(it.amount_cashier), 0)
      : dailyGross;
  const omzetSelisih = round2(omzetCashierTotal - omzetAppTotal);

  const rOmz1 = ws.addRow([
    1,
    'Omzet Penjualan',
    omzetAppTotal,
    omzetCashierTotal,
    mtdOmzetGross,
    omzetSelisih,
    report.omzet_sales_notes || '-'
  ]);

  const rOmzSub = ws.addRow(['', 'Omzet Masuk :', '', '', '', '', '']);
  styleRowCells(rOmzSub, 7, { bold: true });

  const mtdMap = buildChannelMtdMap(live);
  let omzNo = 2;
  const topLevelOmzRowNumbers = [];
  let currentAdminParentRow = null;
  let adminSubRowNumbers = [];

  const flushAdminParentFormula = () => {
    if (currentAdminParentRow && adminSubRowNumbers.length > 0) {
      const firstSub = adminSubRowNumbers[0];
      const lastSub = adminSubRowNumbers[adminSubRowNumbers.length - 1];
      const pNum = currentAdminParentRow.number;
      currentAdminParentRow.getCell(3).value = {
        formula: `SUM(C${firstSub}:C${lastSub})`,
        result: toNum(currentAdminParentRow.getCell(3).value)
      };
      currentAdminParentRow.getCell(4).value = {
        formula: `SUM(D${firstSub}:D${lastSub})`,
        result: toNum(currentAdminParentRow.getCell(4).value)
      };
      currentAdminParentRow.getCell(6).value = {
        formula: `D${pNum}-C${pNum}`,
        result: round2(toNum(currentAdminParentRow.getCell(4).value?.result) - toNum(currentAdminParentRow.getCell(3).value?.result))
      };
      styleRowCells(currentAdminParentRow, 7, {
        centerCols: [1],
        rpCols: [3, 4, 5, 6],
        wrapCols: [7]
      });
      currentAdminParentRow.getCell(1).fill = YELLOW_HEADER_FILL;
      currentAdminParentRow.getCell(2).fill = YELLOW_HEADER_FILL;
    }
    currentAdminParentRow = null;
    adminSubRowNumbers = [];
  };

  for (const item of omzItems) {
    const appAmt = toNum(item.amount_app);
    const cashierAmt = toNum(item.amount_cashier);
    const { mtd_amount: mtdAmt, prior_mtd_amount: priorAmt } = resolveChannelMtdInfo(item, mtdMap);
    const diff = round2(cashierAmt - appAmt);
    const nameStr = String(item.payment_method_name || item.channel_name || 'Lainnya');
    const isSub = nameStr.startsWith('  ') || Boolean(item.parent_id);
    const isAdminHeader = nameStr.toLowerCase().includes('admin pesanan') && !isSub;

    if (!isSub) {
      flushAdminParentFormula();
    }

    const rItem = ws.addRow([
      isSub ? '' : omzNo++,
      nameStr,
      appAmt,
      cashierAmt,
      0,
      0,
      item.notes || '-'
    ]);
    rItem.getCell(5).value = {
      formula: `${priorAmt}+IF(D${rItem.number}>0,D${rItem.number},C${rItem.number})`,
      result: mtdAmt
    };
    rItem.getCell(6).value = {
      formula: `D${rItem.number}-C${rItem.number}`,
      result: diff
    };

    styleRowCells(rItem, 7, {
      centerCols: [1],
      rpCols: [3, 4, 5, 6],
      wrapCols: [7]
    });
    if (isAdminHeader) {
      rItem.getCell(1).fill = YELLOW_HEADER_FILL;
      rItem.getCell(2).fill = YELLOW_HEADER_FILL;
      currentAdminParentRow = rItem;
    }
    if (isSub && currentAdminParentRow) {
      adminSubRowNumbers.push(rItem.number);
    } else {
      topLevelOmzRowNumbers.push(rItem.number);
    }
    if (item.notes && String(item.notes).trim() !== '' && String(item.notes).trim() !== '-') {
      rItem.getCell(7).fill = YELLOW_HEADER_FILL;
    }
  }
  flushAdminParentFormula();

  // Wire rOmz1 formulas from top-level omzet items
  if (topLevelOmzRowNumbers.length > 0) {
    if (report.omzet_sales_app === null || report.omzet_sales_app === undefined) {
      const appRefs = topLevelOmzRowNumbers.map((n) => `C${n}`).join('+');
      rOmz1.getCell(3).value = { formula: appRefs, result: omzetAppTotal };
    }
    const kasirRefs = topLevelOmzRowNumbers.map((n) => `D${n}`).join('+');
    rOmz1.getCell(4).value = { formula: kasirRefs, result: omzetCashierTotal };
  }
  rOmz1.getCell(5).value = { formula: `${priorMtdGross}+D${rOmz1.number}`, result: mtdOmzetGross };
  rOmz1.getCell(6).value = { formula: `D${rOmz1.number}-C${rOmz1.number}`, result: omzetSelisih };
  styleRowCells(rOmz1, 7, {
    centerCols: [1],
    rpCols: [3, 4, 5, 6],
    wrapCols: [7]
  });

  let rPb1 = null;
  if (branchConfig.show_pb1 !== false || dailyPb1 > 0 || toNum(report.pb1_app_amount) > 0) {
    const pb1App = toNum(report.pb1_app_amount);
    rPb1 = ws.addRow([
      omzNo++,
      'PB1 10%',
      pb1App,
      dailyPb1,
      '',
      0,
      report.pb1_notes || '-'
    ]);
    rPb1.getCell(6).value = {
      formula: `D${rPb1.number}-C${rPb1.number}`,
      result: round2(dailyPb1 - pb1App)
    };
    styleRowCells(rPb1, 7, {
      centerCols: [1],
      rpCols: [3, 4, 6],
      wrapCols: [7]
    });
  }

  const netApp = round2(omzetAppTotal - toNum(report.pb1_app_amount));
  const netCashier = round2(omzetCashierTotal - dailyPb1);
  const rOmzTotal = ws.addRow(['', 'TOTAL OMZET', 0, 0, 0, 0, '']);
  rOmzTotal.getCell(3).value = {
    formula: rPb1 ? `C${rOmz1.number}-C${rPb1.number}` : `C${rOmz1.number}`,
    result: netApp
  };
  rOmzTotal.getCell(4).value = {
    formula: rPb1 ? `D${rOmz1.number}-D${rPb1.number}` : `D${rOmz1.number}`,
    result: netCashier
  };
  rOmzTotal.getCell(5).value = {
    formula: `${priorMtdNet}+D${rOmzTotal.number}`,
    result: mtdOmzetNet
  };
  rOmzTotal.getCell(6).value = {
    formula: `D${rOmzTotal.number}-C${rOmzTotal.number}`,
    result: round2(netCashier - netApp)
  };
  styleRowCells(rOmzTotal, 7, {
    fill: TOTAL_GRAY_FILL,
    bold: true,
    centerCols: [2],
    rpCols: [3, 4, 5, 6]
  });

  // Now wire APC Harian & MONTHULIZED formulas using rOmzTotal!
  rApcHar.getCell(3).value = {
    formula: `IF(C${rTcHar.number}>0,D${rOmzTotal.number}/C${rTcHar.number},0)`,
    result: dailyApc
  };
  rApcHar.getCell(4).value = {
    formula: `IF(D${rTcHar.number}>0,E${rOmzTotal.number}/D${rTcHar.number},0)`,
    result: mtdApc
  };
  styleRowCells(rApcHar, 4, { centerCols: [1], rpCols: [3, 4] });

  rMonthulized.getCell(4).value = {
    formula: `IF(D${rTarget.number}>0,D${rTarget.number}-E${rOmzTotal.number},0)`,
    result: monthulized
  };
  styleRowCells(rMonthulized, 4, { bold: true, fill: YELLOW_HEADER_FILL, centerCols: [1], rpCols: [4] });

  ws.addRow([]);

  // 5. LAPORAN HPP HARIAN & BULANAN
  const exp = live.expenses || {};
  const hppDaily = toNum(exp.hpp_daily);
  const opsDaily = toNum(exp.operasional_daily);
  const hppMtd = toNum(exp.hpp_mtd);
  const opsMtd = toNum(exp.operasional_mtd);
  const priorHppMtd = toNum(exp.prior_hpp_mtd);
  const priorOpsMtd = toNum(exp.prior_operasional_mtd);

  addMergedTitleBar(ws, 'LAPORAN HPP HARIAN & BULANAN', 6);
  addTableHeaderRow(ws, ['NO', 'KETERANGAN', 'HARIAN', '%', 'BULANAN', '%'], YELLOW_HEADER_FILL);

  const rHpp1 = ws.addRow([1, 'HPP / BAHAN BAKU', hppDaily, 0, hppMtd, 0]);
  rHpp1.getCell(4).value = {
    formula: `IF(D${rOmzTotal.number}>0,C${rHpp1.number}/D${rOmzTotal.number},0)`,
    result: dailyNet > 0 ? hppDaily / dailyNet : 0
  };
  rHpp1.getCell(5).value = {
    formula: `${priorHppMtd}+C${rHpp1.number}`,
    result: hppMtd
  };
  rHpp1.getCell(6).value = {
    formula: `IF(E${rOmzTotal.number}>0,E${rHpp1.number}/E${rOmzTotal.number},0)`,
    result: mtdOmzetNet > 0 ? hppMtd / mtdOmzetNet : 0
  };
  styleRowCells(rHpp1, 6, { bold: true, centerCols: [1], rpCols: [3, 5], pctCols: [4, 6] });

  const rHpp2 = ws.addRow([2, 'OPERASIONAL', opsDaily, 0, opsMtd, 0]);
  rHpp2.getCell(4).value = {
    formula: `IF(D${rOmzTotal.number}>0,C${rHpp2.number}/D${rOmzTotal.number},0)`,
    result: dailyNet > 0 ? opsDaily / dailyNet : 0
  };
  rHpp2.getCell(5).value = {
    formula: `${priorOpsMtd}+C${rHpp2.number}`,
    result: opsMtd
  };
  rHpp2.getCell(6).value = {
    formula: `IF(E${rOmzTotal.number}>0,E${rHpp2.number}/E${rOmzTotal.number},0)`,
    result: mtdOmzetNet > 0 ? opsMtd / mtdOmzetNet : 0
  };
  styleRowCells(rHpp2, 6, { bold: true, centerCols: [1], rpCols: [3, 5], pctCols: [4, 6] });

  ws.addRow([]);

  // 6. LAPORAN SINKRONISASI PENJUALAN (Ayam & Kambing Terjual + Rumus Excel)
  const soldItems = Array.isArray(dailyData.sold_items) ? dailyData.sold_items : [];
  if (branchConfig.show_sold_items || soldItems.length > 0) {
    const col1Header = soldItems[0]?.unit1_label || 'AYAM BOSGIL / EKOR';
    const col2Header = soldItems[0]?.unit2_label || 'KAMBING / BKS';

    addMergedTitleBar(ws, 'LAPORAN SINKRONISASI PENJUALAN', 4);
    addTableHeaderRow(ws, ['NO.', 'KETERANGAN', col1Header, col2Header], YELLOW_HEADER_FILL);

    if (soldItems.length === 0) {
      const rEmpty = ws.addRow([1, '-', 0, 0]);
      styleRowCells(rEmpty, 4, { centerCols: [1, 3, 4] });
    } else {
      let stokAwalRow = null;
      let pembelianRow = null;
      let stokAkhirRow = null;
      let penjualanFisikRow = null;
      let penjualanKasirRow = null;

      soldItems.forEach((si, idx) => {
        const inputType = si.input_type || 'number';
        const isFisik = inputType === 'formula_penjualan_fisik';
        const isSelisih = inputType === 'formula_selisih';
        const isText = inputType === 'text';

        if (isFisik || isSelisih || isText) {
          const rBlank = ws.addRow(['', '', '', '']);
          styleRowCells(rBlank, 4);
        }

        const raw1 = si.qty1 !== undefined && si.qty1 !== null ? si.qty1 : si.qty_sold;
        const raw2 = si.qty2 !== undefined && si.qty2 !== null ? si.qty2 : si.qty_sold_2;
        const v1 = isText ? (si.text_value || '-') : toNum(raw1);
        const v2 = isText ? (si.text_value_2 || '-') : toNum(raw2);
        const rSold = ws.addRow([idx + 1, si.item_name || '-', v1, v2]);

        const lowerName = String(si.item_name || '').toLowerCase();
        if (lowerName.includes('stok awal')) stokAwalRow = rSold.number;
        else if (lowerName.includes('pembelian')) pembelianRow = rSold.number;
        else if (lowerName.includes('stok akhir')) stokAkhirRow = rSold.number;
        else if (isFisik || lowerName.includes('penjualan fisik')) penjualanFisikRow = rSold.number;
        else if (lowerName.includes('penjualan kasir')) penjualanKasirRow = rSold.number;

        if (isFisik && stokAwalRow && pembelianRow && stokAkhirRow) {
          rSold.getCell(3).value = {
            formula: `C${stokAwalRow}+C${pembelianRow}-C${stokAkhirRow}`,
            result: v1
          };
          rSold.getCell(4).value = {
            formula: `D${stokAwalRow}+D${pembelianRow}-D${stokAkhirRow}`,
            result: v2
          };
        } else if (isSelisih && penjualanKasirRow && penjualanFisikRow) {
          rSold.getCell(3).value = {
            formula: `C${penjualanKasirRow}-C${penjualanFisikRow}`,
            result: v1
          };
          rSold.getCell(4).value = {
            formula: `D${penjualanKasirRow}-D${penjualanFisikRow}`,
            result: v2
          };
        }

        styleRowCells(rSold, 4, {
          bold: isSelisih || isFisik,
          centerCols: [1, 3, 4],
          decCols: isText ? [] : [3, 4]
        });
      });
    }
    ws.addRow([]);
  }

  // 7. RINCIAN ENTERTAINT & DATA PENERIMAAN BARANG
  const entertainments = Array.isArray(dailyData.entertainments) ? dailyData.entertainments : [];
  const goods = goodsReceiptRows(dailyData);

  if (branchConfig.show_entertain_goods || entertainments.length > 0) {
    addMergedTitleBar(ws, 'RINCIAN ENTERTAINT', 5);
    addTableHeaderRow(ws, ['NO', 'NAMA PENGAMBIL', 'KEPERLUAN', 'PRODUK', 'TOTAL HARGA'], YELLOW_HEADER_FILL);

    let entTotal = 0;
    const entRowNumbers = [];
    if (entertainments.length === 0) {
      const rEmpty = ws.addRow([1, '-', '-', '-', 0]);
      styleRowCells(rEmpty, 5, { centerCols: [1], rpCols: [5] });
      entRowNumbers.push(rEmpty.number);
    } else {
      entertainments.forEach((ent, idx) => {
        const amt = toNum(ent.total_price);
        entTotal += amt;
        const rEnt = ws.addRow([
          idx + 1,
          ent.taker_name || '-',
          ent.purpose || '-',
          ent.product_desc || ent.product_name || '-',
          amt
        ]);
        styleRowCells(rEnt, 5, { centerCols: [1], rpCols: [5], wrapCols: [3, 4] });
        entRowNumbers.push(rEnt.number);
      });
    }
    const rEntTotal = ws.addRow(['TOTAL ENTERTAINT', '', '', '', entTotal]);
    ws.mergeCells(rEntTotal.number, 1, rEntTotal.number, 4);
    rEntTotal.getCell(5).value = {
      formula: `SUM(E${entRowNumbers[0]}:E${entRowNumbers[entRowNumbers.length - 1]})`,
      result: entTotal
    };
    styleRowCells(rEntTotal, 5, { fill: TOTAL_GRAY_FILL, bold: true, centerCols: [1], rpCols: [5] });
    ws.addRow([]);
  }

  if (branchConfig.show_entertain_goods || goods.length > 0) {
    addMergedTitleBar(ws, 'DATA PENERIMAAN BARANG', 4);
    addTableHeaderRow(ws, ['NO', 'NAMA BARANG', 'SATUAN', 'QTY'], ORANGE_HEADER_FILL);

    if (goods.length === 0) {
      const rEmpty = ws.addRow([1, '-', '-', 0]);
      styleRowCells(rEmpty, 4, { centerCols: [1, 3, 4] });
    } else {
      goods.forEach((g, idx) => {
        const rG = ws.addRow([idx + 1, g.item_name || '-', g.unit || '-', toNum(g.qty)]);
        styleRowCells(rG, 4, { centerCols: [1, 3, 4], decCols: [4] });
      });
    }
    ws.addRow([]);
  }

  // 8. LAPORAN DP/DEPOSIT & LAPORAN ADMIN PESANAN
  const dpOrders = Array.isArray(dailyData.dp_orders) ? dailyData.dp_orders : [];
  const adminOrders = Array.isArray(dailyData.admin_orders) ? dailyData.admin_orders : [];

  if (branchConfig.show_pesan_bosgil !== false || dpOrders.length > 0 || adminOrders.length > 0) {
    addMergedTitleBar(ws, 'LAPORAN DP/DEPOSIT PENJUALAN OUTLET', 14);
    addTableHeaderRow(
      ws,
      [
        'NO',
        'NAMA KONSUMEN',
        'NAMA REKENING',
        'RENCANA TGL PENGAMBILAN',
        'TOTAL HARGA PRODUK',
        'TANGGAL TF DEPOSIT / DP',
        'DP/DEPOSIT',
        'TANGGAL TF PELUNASAN',
        'SISA PELUNASAN',
        'ONGKIR',
        'TOTAL',
        'PEMBAYARAN VIA',
        'TGL PENGAMBILAN AKHIR',
        'KETERANGAN'
      ],
      PEACH_HEADER_FILL
    );

    if (dpOrders.length === 0) {
      const rEmpty = ws.addRow([1, '-', '-', '-', 0, '-', 0, '-', 0, 0, 0, '-', '-', '-']);
      rEmpty.getCell(11).value = { formula: `E${rEmpty.number}+J${rEmpty.number}`, result: 0 };
      styleRowCells(rEmpty, 14, {
        centerCols: [1, 4, 6, 8, 12, 13],
        rpCols: [5, 7, 9, 10, 11],
        wrapCols: [3, 14]
      });
    } else {
      dpOrders.forEach((o, idx) => {
        const prodAmt = toNum(o.product_total_amount);
        const ongkirAmt = toNum(o.ongkir_amount);
        const dpTotal = toNum(o.total_amount) || round2(prodAmt + ongkirAmt);
        const accountHolder = String(o.account_holder_name || o.extra_data?.account_holder_name || '').trim() || '-';
        const rDp = ws.addRow([
          idx + 1,
          o.customer_name || '-',
          accountHolder,
          fmtDate(o.planned_pickup_date),
          prodAmt,
          fmtDate(o.dp_transfer_date),
          toNum(o.dp_amount),
          fmtDate(o.settlement_transfer_date),
          toNum(o.settlement_amount),
          ongkirAmt,
          dpTotal,
          o.dp_channel || o.settlement_channel || '-',
          fmtDate(o.pickup_date),
          o.notes || '-'
        ]);
        rDp.getCell(11).value = {
          formula: `E${rDp.number}+J${rDp.number}`,
          result: dpTotal
        };
        styleRowCells(rDp, 14, {
          centerCols: [1, 4, 6, 8, 12, 13],
          rpCols: [5, 7, 9, 10, 11],
          wrapCols: [3, 14]
        });
      });
    }
    ws.addRow([]);

    addMergedTitleBar(ws, 'LAPORAN ADMIN PESANAN PENJUALAN HARI INI', 15);
    addTableHeaderRow(
      ws,
      [
        'NO',
        'NAMA KONSUMEN',
        'NAMA REKENING',
        'PEMBAYARAN TF BCA',
        'PEMBAYARAN TF MANDIRI',
        'DP',
        'TANGGAL TF DP',
        'PEMBAYARAN DP LEWAT',
        'SISA PELUNASAN',
        'TANGGAL TF PELUNASAN',
        'PEMBAYARAN PELUNASAN LEWAT',
        'ONGKIR BCA',
        'ONGKIR MANDIRI',
        'TOTAL',
        'KETERANGAN LAIN LAIN'
      ],
      PEACH_HEADER_FILL
    );

    let sumBca = 0;
    let sumMandiri = 0;
    let sumDp = 0;
    let sumSisa = 0;
    let sumOngkirBca = 0;
    let sumOngkirMandiri = 0;
    let sumTotal = 0;
    const admRowNumbers = [];

    if (adminOrders.length === 0) {
      const rEmpty = ws.addRow([1, '-', '-', 0, 0, 0, '-', '-', 0, '-', '-', 0, 0, 0, '-']);
      rEmpty.getCell(14).value = {
        formula: `D${rEmpty.number}+E${rEmpty.number}+L${rEmpty.number}+M${rEmpty.number}`,
        result: 0
      };
      styleRowCells(rEmpty, 15, {
        centerCols: [1, 7, 8, 10, 11],
        rpCols: [4, 5, 6, 9, 12, 13, 14],
        wrapCols: [3, 15]
      });
      admRowNumbers.push(rEmpty.number);
    } else {
      adminOrders.forEach((o, idx) => {
        const bca = toNum(o.tf_bca_amount);
        const mandiri = toNum(o.tf_mandiri_amount);
        const dp = toNum(o.dp_amount);
        const sisa = toNum(o.settlement_amount);
        const oBca = toNum(o.ongkir_bca_amount);
        const oMandiri = toNum(o.ongkir_mandiri_amount);
        const tot = toNum(o.total_amount) || round2(bca + mandiri + oBca + oMandiri);
        const accountHolder = String(o.account_holder_name || o.extra_data?.account_holder_name || '').trim() || '-';

        sumBca += bca;
        sumMandiri += mandiri;
        sumDp += dp;
        sumSisa += sisa;
        sumOngkirBca += oBca;
        sumOngkirMandiri += oMandiri;
        sumTotal += tot;

        const rAdm = ws.addRow([
          idx + 1,
          o.customer_name || '-',
          accountHolder,
          bca,
          mandiri,
          dp,
          fmtDate(o.dp_transfer_date),
          o.dp_channel || '-',
          sisa,
          fmtDate(o.settlement_transfer_date),
          o.settlement_channel || '-',
          oBca,
          oMandiri,
          tot,
          o.notes || '-'
        ]);
        rAdm.getCell(14).value = {
          formula: `D${rAdm.number}+E${rAdm.number}+L${rAdm.number}+M${rAdm.number}`,
          result: tot
        };
        styleRowCells(rAdm, 15, {
          centerCols: [1, 7, 8, 10, 11],
          rpCols: [4, 5, 6, 9, 12, 13, 14],
          wrapCols: [3, 15]
        });
        admRowNumbers.push(rAdm.number);
      });
    }

    const firstAdm = admRowNumbers[0];
    const lastAdm = admRowNumbers[admRowNumbers.length - 1];
    const rAdmTotal = ws.addRow([
      'TOTAL',
      '',
      '',
      { formula: `SUM(D${firstAdm}:D${lastAdm})`, result: sumBca },
      { formula: `SUM(E${firstAdm}:E${lastAdm})`, result: sumMandiri },
      { formula: `SUM(F${firstAdm}:F${lastAdm})`, result: sumDp },
      '-',
      '-',
      { formula: `SUM(I${firstAdm}:I${lastAdm})`, result: sumSisa },
      '-',
      '-',
      { formula: `SUM(L${firstAdm}:L${lastAdm})`, result: sumOngkirBca },
      { formula: `SUM(M${firstAdm}:M${lastAdm})`, result: sumOngkirMandiri },
      { formula: `SUM(N${firstAdm}:N${lastAdm})`, result: sumTotal },
      '-'
    ]);
    ws.mergeCells(rAdmTotal.number, 1, rAdmTotal.number, 3);
    styleRowCells(rAdmTotal, 15, {
      fill: TOTAL_GRAY_FILL,
      bold: true,
      centerCols: [1, 7, 8, 10, 11, 15],
      rpCols: [4, 5, 6, 9, 12, 13, 14]
    });
  }
}

async function buildCashierReportExcelBuffer({ dailyReports = [], branchName = 'Outlet', scope = 'daily', label = '' }) {
  const workbook = new ExcelJS.Workbook();
  workbook.creator = 'VerKas Bosgil Group';
  workbook.created = new Date();
  workbook.calcProperties.fullCalcOnLoad = true;

  const defaultWidths = [6, 30, 22, 22, 22, 18, 18, 22, 18, 18, 22, 16, 16, 18, 28];
  const usedSheetNames = new Set();

  const resolveSheetName = (dailyData, index) => {
    const rawDate = String(dailyData?.report_date || '').slice(0, 10);
    let baseName = scope === 'monthly'
      ? (rawDate ? String(parseInt(rawDate.split('-')[2], 10)) : String(index + 1))
      : (rawDate || label || 'Laporan Kasir');
    baseName = baseName.slice(0, 31);
    let candidate = baseName;
    let suffix = 2;
    while (usedSheetNames.has(candidate)) {
      const sfx = `_${suffix++}`;
      candidate = `${baseName.slice(0, 31 - sfx.length)}${sfx}`;
    }
    usedSheetNames.add(candidate);
    return candidate;
  };

  dailyReports.forEach((dailyData, index) => {
    const sheetTitle = resolveSheetName(dailyData, index);
    const ws = workbook.addWorksheet(sheetTitle);
    ws.views = [{ showGridLines: true }];
    appendDailyBlock(ws, dailyData, branchName);
    defaultWidths.forEach((w, idx) => {
      ws.getColumn(idx + 1).width = w;
    });
  });

  const buffer = await workbook.xlsx.writeBuffer();
  return Buffer.from(buffer);
}

module.exports = {
  buildCashierReportExcelBuffer
};
