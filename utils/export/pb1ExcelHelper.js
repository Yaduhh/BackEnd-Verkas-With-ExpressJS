const ExcelJS = require('exceljs');

const MONTHS_FULL_ID = [
  'Januari', 'Februari', 'Maret', 'April', 'Mei', 'Juni',
  'Juli', 'Agustus', 'September', 'Oktober', 'November', 'Desember'
];

const MONTHS_SHORT_ID = [
  'Jan', 'Feb', 'Mar', 'Apr', 'Mei', 'Jun',
  'Jul', 'Agu', 'Sep', 'Okt', 'Nov', 'Des'
];

const FONT_NAME = 'Arial';
const BLACK = 'FF000000';
const MUTED = 'FF595959';
const HEADER_FILL = 'FFEDEDED';
const TOTAL_FILL = 'FFF5F5F5';

const ACCOUNTING_FMT = '#,##0;(#,##0);"-"';
const PCT_FMT = '0.0%';

const THIN_BORDER = {
  top: { style: 'thin', color: { argb: 'FFBFBFBF' } },
  left: { style: 'thin', color: { argb: 'FFBFBFBF' } },
  bottom: { style: 'thin', color: { argb: 'FFBFBFBF' } },
  right: { style: 'thin', color: { argb: 'FFBFBFBF' } }
};

const HEADER_BORDER = {
  top: { style: 'thin', color: { argb: BLACK } },
  left: { style: 'thin', color: { argb: 'FFBFBFBF' } },
  bottom: { style: 'medium', color: { argb: BLACK } },
  right: { style: 'thin', color: { argb: 'FFBFBFBF' } }
};

const TOTAL_BORDER = {
  top: { style: 'thin', color: { argb: BLACK } },
  left: { style: 'thin', color: { argb: 'FFBFBFBF' } },
  bottom: { style: 'double', color: { argb: BLACK } },
  right: { style: 'thin', color: { argb: 'FFBFBFBF' } }
};

function formatDateID(rawDate) {
  if (!rawDate) return '-';
  if (rawDate instanceof Date) {
    const d = String(rawDate.getDate()).padStart(2, '0');
    const m = String(rawDate.getMonth() + 1).padStart(2, '0');
    const y = rawDate.getFullYear();
    return `${d}/${m}/${y}`;
  }
  const str = String(rawDate).trim();
  const match = str.match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (match) {
    return `${match[3]}/${match[2]}/${match[1]}`;
  }
  const parsed = new Date(str);
  if (!isNaN(parsed.getTime())) {
    const d = String(parsed.getDate()).padStart(2, '0');
    const m = String(parsed.getMonth() + 1).padStart(2, '0');
    const y = parsed.getFullYear();
    return `${d}/${m}/${y}`;
  }
  return str;
}

function getMonthIndexFromDate(rawDate) {
  if (!rawDate) return null;
  if (rawDate instanceof Date) return rawDate.getMonth();
  const match = String(rawDate).trim().match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (match) return parseInt(match[2], 10) - 1;
  const parsed = new Date(rawDate);
  return isNaN(parsed.getTime()) ? null : parsed.getMonth();
}

function formatPrintedAtWIB() {
  try {
    return new Intl.DateTimeFormat('id-ID', {
      timeZone: 'Asia/Jakarta',
      day: '2-digit',
      month: '2-digit',
      year: 'numeric',
      hour: '2-digit',
      minute: '2-digit'
    }).format(new Date()) + ' WIB';
  } catch {
    return new Date().toISOString();
  }
}

function styleRow(row, startCol, endCol, { border = THIN_BORDER, fill = null } = {}) {
  for (let c = startCol; c <= endCol; c++) {
    const cell = row.getCell(c);
    cell.border = border;
    if (fill) {
      cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: fill } };
    }
  }
}

function buildPb1Workbook({
  branchName,
  year,
  month = null,
  search = '',
  printedBy = '-',
  cumulativeSummary,
  openingBalance = 0,
  prevEndDateLabel = '',
  periodSummary,
  allocations = [],
  transactions = []
}) {
  const workbook = new ExcelJS.Workbook();
  workbook.creator = 'VerKas';
  workbook.created = new Date();

  const isSingleMonth = month !== null && month >= 1 && month <= 12;
  const periodLabel = isSingleMonth
    ? `${MONTHS_FULL_ID[month - 1].toUpperCase()} ${year}`
    : `TAHUN ${year} (SEMUA BULAN)`;
  const outletLabel = String(branchName || 'CABANG').toUpperCase();
  const printedAt = formatPrintedAtWIB();

  // Normalize PB1 ledger rows
  const pb1Rows = transactions
    .map((t) => {
      const isPayment = t.type === 'expense' && (t.is_pb1_payment === true || t.is_pb1_payment === 1 || t.is_pb1_payment === '1');
      const pb1Value = t.type === 'income' ? Math.max(0, Number(t.pb1 || 0)) : 0;
      const isIncomePb1 = t.type === 'income' && pb1Value > 0;
      if (!isPayment && !isIncomePb1) return null;

      const grossAmount = isIncomePb1 ? Math.abs(Number(t.amount || 0)) : null;
      const paymentAmount = isPayment ? Math.abs(Number(t.amount || 0)) : 0;
      const catLower = String(t.category_name || '').toLowerCase();
      const noteLower = String(t.note || '').toLowerCase();

      let jenis = 'Pungutan PB1';
      if (isPayment) {
        jenis = 'Setoran PB1';
      } else if (
        (catLower === 'pajak pb1' || catLower === 'pajak') &&
        (noteLower.includes('saldo awal') || Math.abs((grossAmount || 0) - pb1Value) < 1)
      ) {
        jenis = 'Saldo Awal PB1';
      }

      return {
        id: t.id,
        rawDate: t.transaction_date,
        dateDisplay: formatDateID(t.transaction_date),
        monthIdx: getMonthIndexFromDate(t.transaction_date),
        category: t.category_name || '-',
        jenis,
        note: String(t.note || (isPayment ? 'Setoran Pajak PB1' : '-')).replace(/[\r\n]+/g, ' ').trim(),
        bankAccount: t.bank_account_name || '-',
        grossAmount,
        pb1In: pb1Value,
        pb1Out: paymentAmount,
        userName: t.user_name || '-'
      };
    })
    .filter(Boolean)
    .sort((a, b) => {
      const dA = String(a.rawDate || '');
      const dB = String(b.rawDate || '');
      if (dA !== dB) return dA.localeCompare(dB);
      return (a.id || 0) - (b.id || 0);
    });

  // =========================================================================
  // SHEET 1: RINGKASAN PB1
  // =========================================================================
  const wsSummary = workbook.addWorksheet('Ringkasan PB1', {
    views: [{ showGridLines: true }]
  });

  wsSummary.columns = [
    { width: 32 },
    { width: 14 },
    { width: 18 },
    { width: 18 },
    { width: 18 },
    { width: 18 },
    { width: 18 }
  ];

  // Clean Metadata Block (classic accounting style, matching VerKas excelHelper.js)
  const metaRows = [
    ['BUKU KAS', 'BUKU KAS PB1', true],
    ['NAMA OUTLET', outletLabel, false],
    ['PERIODE', periodLabel, false],
    ['DICETAK', `${printedAt} (${printedBy})`, false]
  ];
  if (search) {
    metaRows.push(['FILTER CARI', `"${search}"`, false]);
  }

  metaRows.forEach(([label, val, boldVal], idx) => {
    const row = wsSummary.getRow(idx + 1);
    row.height = idx === 0 ? 20 : 17;
    const lc = row.getCell(1);
    lc.value = label;
    lc.font = { name: FONT_NAME, size: 10, bold: true, color: { argb: BLACK } };
    lc.alignment = { vertical: 'middle', horizontal: 'left' };

    wsSummary.mergeCells(idx + 1, 2, idx + 1, 5);
    const vc = row.getCell(2);
    vc.value = `: ${val}`;
    vc.font = { name: FONT_NAME, size: 10, bold: boldVal, color: { argb: BLACK } };
    vc.alignment = { vertical: 'middle', horizontal: 'left' };
  });

  let r = metaRows.length + 2;

  // --- Ringkasan Saldo ---
  const addSectionTitle = (text, endCol = 3) => {
    wsSummary.mergeCells(r, 1, r, endCol);
    const cell = wsSummary.getCell(r, 1);
    cell.value = text;
    cell.font = { name: FONT_NAME, size: 10, bold: true, color: { argb: BLACK } };
    cell.alignment = { vertical: 'middle', horizontal: 'left' };
    wsSummary.getRow(r).height = 20;
    r++;
  };

  addSectionTitle('A. RINGKASAN SALDO PB1', 3);

  const secAHead = wsSummary.getRow(r);
  wsSummary.mergeCells(r, 1, r, 2);
  secAHead.getCell(1).value = 'Keterangan';
  secAHead.getCell(3).value = 'Jumlah (Rp)';
  secAHead.getCell(1).font = { name: FONT_NAME, size: 10, bold: true, color: { argb: BLACK } };
  secAHead.getCell(3).font = { name: FONT_NAME, size: 10, bold: true, color: { argb: BLACK } };
  secAHead.getCell(1).alignment = { vertical: 'middle', horizontal: 'left' };
  secAHead.getCell(3).alignment = { vertical: 'middle', horizontal: 'right' };
  styleRow(secAHead, 1, 3, { border: HEADER_BORDER, fill: HEADER_FILL });
  secAHead.height = 22;
  r++;

  const cumSaldo = Number(cumulativeSummary?.saldo_pb1 || 0);
  const cumTerkumpul = Number(cumulativeSummary?.total_pb1 || 0);
  const cumDisetor = Number(cumulativeSummary?.total_pb1_paid || 0);
  const openBal = Number(openingBalance || 0);
  const perTerkumpul = Number(periodSummary?.total_pb1 || 0);
  const perDisetor = Number(periodSummary?.total_pb1_paid || 0);
  const perNet = perTerkumpul - perDisetor;
  const perEnd = openBal + perNet;

  const addSummaryRow = (label, value, { bold = false, border = THIN_BORDER, fill = null, italic = false } = {}) => {
    const row = wsSummary.getRow(r);
    wsSummary.mergeCells(r, 1, r, 2);
    row.getCell(1).value = label;
    row.getCell(1).font = { name: FONT_NAME, size: 10, bold, italic, color: { argb: BLACK } };
    row.getCell(1).alignment = { vertical: 'middle', horizontal: 'left' };
    row.getCell(3).value = value;
    row.getCell(3).numFmt = ACCOUNTING_FMT;
    row.getCell(3).font = { name: FONT_NAME, size: 10, bold, italic, color: { argb: BLACK } };
    row.getCell(3).alignment = { vertical: 'middle', horizontal: 'right' };
    styleRow(row, 1, 3, { border, fill });
    row.height = 19;
    const idx = r;
    r++;
    return idx;
  };

  const cumSaldoRowIdx = addSummaryRow('Saldo PB1 Tersedia (Kumulatif)', cumSaldo, { bold: true, fill: TOTAL_FILL });
  addSummaryRow('Total Terkumpul (Kumulatif)', cumTerkumpul);
  addSummaryRow('Total Disetor (Kumulatif)', cumDisetor);

  const subPeriodHead = wsSummary.getRow(r);
  wsSummary.mergeCells(r, 1, r, 3);
  subPeriodHead.getCell(1).value = `Periode Filter: ${periodLabel}`;
  subPeriodHead.getCell(1).font = { name: FONT_NAME, size: 9, italic: true, color: { argb: MUTED } };
  subPeriodHead.getCell(1).alignment = { vertical: 'middle', horizontal: 'left' };
  styleRow(subPeriodHead, 1, 3, { border: THIN_BORDER, fill: HEADER_FILL });
  subPeriodHead.height = 18;
  r++;

  const openRowIdx = addSummaryRow(
    prevEndDateLabel ? `Saldo Awal (s/d ${prevEndDateLabel})` : 'Saldo Awal Sebelum Periode',
    openBal
  );
  const perInRowIdx = addSummaryRow('Pungutan PB1 Periode Ini', perTerkumpul);
  const perOutRowIdx = addSummaryRow('Setoran PB1 Periode Ini', perDisetor);
  addSummaryRow('Mutasi Bersih Periode Ini', { formula: `C${perInRowIdx}-C${perOutRowIdx}`, result: perNet });
  addSummaryRow(
    'Saldo Akhir s/d Akhir Periode',
    { formula: `C${openRowIdx}+C${perInRowIdx}-C${perOutRowIdx}`, result: perEnd },
    { bold: true, border: TOTAL_BORDER, fill: TOTAL_FILL }
  );

  // --- Penyimpanan Rekening PB1 ---
  const hasAlloc = Array.isArray(allocations) && allocations.length > 0;
  if (hasAlloc) {
    r += 1;
    addSectionTitle('B. PENYIMPANAN REKENING PB1', 3);

    const allocHead = wsSummary.getRow(r);
    allocHead.getCell(1).value = 'Nama Rekening';
    allocHead.getCell(2).value = 'Porsi';
    allocHead.getCell(3).value = 'Saldo (Rp)';
    allocHead.getCell(1).alignment = { vertical: 'middle', horizontal: 'left' };
    allocHead.getCell(2).alignment = { vertical: 'middle', horizontal: 'center' };
    allocHead.getCell(3).alignment = { vertical: 'middle', horizontal: 'right' };
    for (let c = 1; c <= 3; c++) {
      allocHead.getCell(c).font = { name: FONT_NAME, size: 10, bold: true, color: { argb: BLACK } };
    }
    styleRow(allocHead, 1, 3, { border: HEADER_BORDER, fill: HEADER_FILL });
    allocHead.height = 22;
    r++;

    const allocStart = r;
    let totalAlloc = 0;
    allocations.forEach((a) => {
      const amt = Number(a.allocated_amount || 0);
      totalAlloc += amt;
      const row = wsSummary.getRow(r);
      row.getCell(1).value = a.bank_account_name || '-';
      row.getCell(1).alignment = { vertical: 'middle', horizontal: 'left' };
      row.getCell(2).value = cumSaldo !== 0
        ? { formula: `IF($C$${cumSaldoRowIdx}=0,0,C${r}/$C$${cumSaldoRowIdx})`, result: amt / cumSaldo }
        : 0;
      row.getCell(2).numFmt = PCT_FMT;
      row.getCell(2).alignment = { vertical: 'middle', horizontal: 'center' };
      row.getCell(3).value = amt;
      row.getCell(3).numFmt = ACCOUNTING_FMT;
      row.getCell(3).alignment = { vertical: 'middle', horizontal: 'right' };
      for (let c = 1; c <= 3; c++) {
        row.getCell(c).font = { name: FONT_NAME, size: 10, color: { argb: BLACK } };
      }
      styleRow(row, 1, 3);
      row.height = 19;
      r++;
    });
    const allocEnd = r - 1;

    const totalAllocRow = wsSummary.getRow(r);
    totalAllocRow.getCell(1).value = 'Total Dialokasikan';
    totalAllocRow.getCell(1).alignment = { vertical: 'middle', horizontal: 'left' };
    totalAllocRow.getCell(2).value = cumSaldo !== 0
      ? { formula: `IF($C$${cumSaldoRowIdx}=0,0,C${r}/$C$${cumSaldoRowIdx})`, result: totalAlloc / cumSaldo }
      : 0;
    totalAllocRow.getCell(2).numFmt = PCT_FMT;
    totalAllocRow.getCell(2).alignment = { vertical: 'middle', horizontal: 'center' };
    totalAllocRow.getCell(3).value = { formula: `SUM(C${allocStart}:C${allocEnd})`, result: totalAlloc };
    totalAllocRow.getCell(3).numFmt = ACCOUNTING_FMT;
    totalAllocRow.getCell(3).alignment = { vertical: 'middle', horizontal: 'right' };
    for (let c = 1; c <= 3; c++) {
      totalAllocRow.getCell(c).font = { name: FONT_NAME, size: 10, bold: true, color: { argb: BLACK } };
    }
    styleRow(totalAllocRow, 1, 3, { fill: TOTAL_FILL });
    totalAllocRow.height = 19;
    const totalAllocRowIdx = r;
    r++;

    const diffVal = cumSaldo - totalAlloc;
    addSummaryRow(
      'Belum Dialokasikan (Selisih)',
      { formula: `C${cumSaldoRowIdx}-C${totalAllocRowIdx}`, result: diffVal },
      { bold: true, border: TOTAL_BORDER }
    );
  }

  // --- Rekapitulasi Per Bulan (full-year export) ---
  if (!isSingleMonth) {
    r += 1;
    addSectionTitle(`${hasAlloc ? 'C.' : 'B.'} REKAPITULASI PER BULAN (${year})`, 7);

    const mHeaders = [
      'Bulan',
      'Transaksi',
      'Saldo Awal',
      'Pungutan PB1',
      'Setoran PB1',
      'Mutasi Bersih',
      'Saldo Akhir'
    ];
    const mHeadRow = wsSummary.getRow(r);
    mHeaders.forEach((lbl, i) => {
      const cell = mHeadRow.getCell(i + 1);
      cell.value = lbl;
      cell.font = { name: FONT_NAME, size: 10, bold: true, color: { argb: BLACK } };
      cell.alignment = {
        vertical: 'middle',
        horizontal: i === 0 ? 'left' : i === 1 ? 'center' : 'right'
      };
    });
    styleRow(mHeadRow, 1, 7, { border: HEADER_BORDER, fill: HEADER_FILL });
    mHeadRow.height = 22;
    r++;

    const buckets = Array.from({ length: 12 }, () => ({ count: 0, pb1In: 0, pb1Out: 0 }));
    pb1Rows.forEach((item) => {
      if (item.monthIdx !== null && item.monthIdx >= 0 && item.monthIdx < 12) {
        buckets[item.monthIdx].count += 1;
        buckets[item.monthIdx].pb1In += item.pb1In;
        buckets[item.monthIdx].pb1Out += item.pb1Out;
      }
    });

    const mStart = r;
    let running = openBal;
    let sumCount = 0;
    let sumIn = 0;
    let sumOut = 0;

    for (let m = 0; m < 12; m++) {
      const b = buckets[m];
      const net = b.pb1In - b.pb1Out;
      const startM = running;
      running += net;
      sumCount += b.count;
      sumIn += b.pb1In;
      sumOut += b.pb1Out;

      const row = wsSummary.getRow(r);
      row.getCell(1).value = `${MONTHS_FULL_ID[m]} ${year}`;
      row.getCell(1).alignment = { vertical: 'middle', horizontal: 'left' };

      row.getCell(2).value = b.count;
      row.getCell(2).numFmt = '#,##0;"-"';
      row.getCell(2).alignment = { vertical: 'middle', horizontal: 'center' };

      row.getCell(3).value = m === 0 ? startM : { formula: `G${r - 1}`, result: startM };
      row.getCell(3).numFmt = ACCOUNTING_FMT;
      row.getCell(3).alignment = { vertical: 'middle', horizontal: 'right' };

      row.getCell(4).value = b.pb1In;
      row.getCell(4).numFmt = ACCOUNTING_FMT;
      row.getCell(4).alignment = { vertical: 'middle', horizontal: 'right' };

      row.getCell(5).value = b.pb1Out;
      row.getCell(5).numFmt = ACCOUNTING_FMT;
      row.getCell(5).alignment = { vertical: 'middle', horizontal: 'right' };

      row.getCell(6).value = { formula: `D${r}-E${r}`, result: net };
      row.getCell(6).numFmt = ACCOUNTING_FMT;
      row.getCell(6).alignment = { vertical: 'middle', horizontal: 'right' };

      row.getCell(7).value = { formula: `C${r}+D${r}-E${r}`, result: running };
      row.getCell(7).numFmt = ACCOUNTING_FMT;
      row.getCell(7).alignment = { vertical: 'middle', horizontal: 'right' };

      for (let c = 1; c <= 7; c++) {
        row.getCell(c).font = {
          name: FONT_NAME,
          size: 10,
          color: { argb: b.count > 0 || c >= 3 ? BLACK : MUTED }
        };
      }
      styleRow(row, 1, 7);
      row.height = 19;
      r++;
    }
    const mEnd = r - 1;

    const totRow = wsSummary.getRow(r);
    totRow.getCell(1).value = `TOTAL ${year}`;
    totRow.getCell(1).alignment = { vertical: 'middle', horizontal: 'left' };
    totRow.getCell(2).value = { formula: `SUM(B${mStart}:B${mEnd})`, result: sumCount };
    totRow.getCell(2).numFmt = '#,##0';
    totRow.getCell(2).alignment = { vertical: 'middle', horizontal: 'center' };
    totRow.getCell(3).value = openBal;
    totRow.getCell(3).numFmt = ACCOUNTING_FMT;
    totRow.getCell(3).alignment = { vertical: 'middle', horizontal: 'right' };
    totRow.getCell(4).value = { formula: `SUM(D${mStart}:D${mEnd})`, result: sumIn };
    totRow.getCell(4).numFmt = ACCOUNTING_FMT;
    totRow.getCell(4).alignment = { vertical: 'middle', horizontal: 'right' };
    totRow.getCell(5).value = { formula: `SUM(E${mStart}:E${mEnd})`, result: sumOut };
    totRow.getCell(5).numFmt = ACCOUNTING_FMT;
    totRow.getCell(5).alignment = { vertical: 'middle', horizontal: 'right' };
    totRow.getCell(6).value = { formula: `D${r}-E${r}`, result: sumIn - sumOut };
    totRow.getCell(6).numFmt = ACCOUNTING_FMT;
    totRow.getCell(6).alignment = { vertical: 'middle', horizontal: 'right' };
    totRow.getCell(7).value = { formula: `C${r}+D${r}-E${r}`, result: openBal + sumIn - sumOut };
    totRow.getCell(7).numFmt = ACCOUNTING_FMT;
    totRow.getCell(7).alignment = { vertical: 'middle', horizontal: 'right' };
    for (let c = 1; c <= 7; c++) {
      totRow.getCell(c).font = { name: FONT_NAME, size: 10, bold: true, color: { argb: BLACK } };
    }
    styleRow(totRow, 1, 7, { border: TOTAL_BORDER, fill: TOTAL_FILL });
    totRow.height = 21;
  }

  wsSummary.pageSetup = { orientation: 'landscape', fitToPage: true, fitToWidth: 1, fitToHeight: 1 };

  // =========================================================================
  // SHEET 2: RINCIAN TRANSAKSI PB1
  // =========================================================================
  const wsDetail = workbook.addWorksheet('Rincian Transaksi PB1', {
    views: [{ state: 'frozen', ySplit: 6, showGridLines: true }]
  });

  wsDetail.columns = [
    { width: 6 },  // No
    { width: 12 }, // Tanggal
    { width: 20 }, // Kategori
    { width: 15 }, // Jenis
    { width: 42 }, // Keterangan
    { width: 22 }, // Rekening
    { width: 17 }, // Nilai Bruto
    { width: 17 }, // Masuk (PB1)
    { width: 17 }, // Keluar (Setor)
    { width: 18 }, // Saldo
    { width: 16 }  // User
  ];

  // Top Metadata Block (matching Sheet 1 & VerKas excelHelper.js)
  const dMeta = [
    ['NAMA OUTLET', outletLabel, false],
    ['NAMA LAMPIRAN', 'RINCIAN BUKU KAS PB1', false],
    ['PERIODE', periodLabel, false],
    ['JUMLAH DATA', search ? `${pb1Rows.length} transaksi (pencarian: "${search}")` : `${pb1Rows.length} transaksi`, false]
  ];

  dMeta.forEach(([label, val, boldVal], idx) => {
    const row = wsDetail.getRow(idx + 1);
    row.height = 17;
    const lc = row.getCell(1);
    wsDetail.mergeCells(idx + 1, 1, idx + 1, 2);
    lc.value = label;
    lc.font = { name: FONT_NAME, size: 10, bold: true, color: { argb: BLACK } };
    lc.alignment = { vertical: 'middle', horizontal: 'left' };

    wsDetail.mergeCells(idx + 1, 3, idx + 1, 8);
    const vc = row.getCell(3);
    vc.value = `: ${val}`;
    vc.font = { name: FONT_NAME, size: 10, bold: boldVal, color: { argb: BLACK } };
    vc.alignment = { vertical: 'middle', horizontal: 'left' };
  });

  wsDetail.getRow(5).height = 8;

  const headers = [
    'No',
    'Tanggal',
    'Kategori',
    'Jenis',
    'Keterangan',
    'Rekening',
    'Nilai Bruto',
    'PB1 Masuk',
    'Setoran PB1',
    'Saldo',
    'User'
  ];
  const headerRow = wsDetail.getRow(6);
  headers.forEach((h, i) => {
    const cell = headerRow.getCell(i + 1);
    cell.value = h;
    cell.font = { name: FONT_NAME, size: 10, bold: true, color: { argb: BLACK } };
    cell.alignment = {
      vertical: 'middle',
      horizontal: i <= 1 || i === 3 ? 'center' : i >= 6 && i <= 9 ? 'right' : 'left'
    };
  });
  styleRow(headerRow, 1, 11, { border: HEADER_BORDER, fill: HEADER_FILL });
  headerRow.height = 24;

  let dr = 7;
  const effectiveOpening = search ? 0 : openBal;

  // Saldo Awal Row
  const openRow = wsDetail.getRow(dr);
  openRow.getCell(1).value = '';
  openRow.getCell(2).value = prevEndDateLabel || '';
  openRow.getCell(2).alignment = { vertical: 'middle', horizontal: 'center' };
  openRow.getCell(3).value = '';
  openRow.getCell(4).value = '';
  openRow.getCell(5).value = prevEndDateLabel ? `Saldo Awal s/d ${prevEndDateLabel}` : 'Saldo Awal';
  openRow.getCell(6).value = '';
  openRow.getCell(7).value = null;
  openRow.getCell(8).value = null;
  openRow.getCell(9).value = null;
  openRow.getCell(10).value = effectiveOpening;
  openRow.getCell(10).numFmt = ACCOUNTING_FMT;
  openRow.getCell(10).alignment = { vertical: 'middle', horizontal: 'right' };
  openRow.getCell(11).value = '';
  for (let c = 1; c <= 11; c++) {
    openRow.getCell(c).font = { name: FONT_NAME, size: 10, bold: c === 5 || c === 10, color: { argb: BLACK } };
  }
  styleRow(openRow, 1, 11, { fill: TOTAL_FILL });
  openRow.height = 19;
  const openDetailRowIdx = dr;
  dr++;

  const firstTxRow = dr;
  let runSaldo = effectiveOpening;
  let totalIn = 0;
  let totalOut = 0;

  if (pb1Rows.length === 0) {
    wsDetail.mergeCells(dr, 1, dr, 11);
    const ec = wsDetail.getCell(dr, 1);
    ec.value = 'Tidak ada transaksi PB1 pada periode ini.';
    ec.font = { name: FONT_NAME, size: 10, italic: true, color: { argb: MUTED } };
    ec.alignment = { vertical: 'middle', horizontal: 'center' };
    styleRow(wsDetail.getRow(dr), 1, 11);
    wsDetail.getRow(dr).height = 24;
    dr++;
  } else {
    pb1Rows.forEach((item, idx) => {
      const row = wsDetail.getRow(dr);
      totalIn += item.pb1In;
      totalOut += item.pb1Out;
      runSaldo += item.pb1In - item.pb1Out;

      row.getCell(1).value = idx + 1;
      row.getCell(1).alignment = { vertical: 'middle', horizontal: 'center' };

      row.getCell(2).value = item.dateDisplay;
      row.getCell(2).numFmt = '@';
      row.getCell(2).alignment = { vertical: 'middle', horizontal: 'center' };

      row.getCell(3).value = item.category;
      row.getCell(3).alignment = { vertical: 'middle', horizontal: 'left', wrapText: true };

      row.getCell(4).value = item.jenis;
      row.getCell(4).alignment = { vertical: 'middle', horizontal: 'center' };

      row.getCell(5).value = item.note;
      row.getCell(5).alignment = { vertical: 'middle', horizontal: 'left', wrapText: true };

      row.getCell(6).value = item.bankAccount;
      row.getCell(6).alignment = { vertical: 'middle', horizontal: 'left', wrapText: true };

      if (item.grossAmount !== null) {
        row.getCell(7).value = item.grossAmount;
        row.getCell(7).numFmt = ACCOUNTING_FMT;
      } else {
        row.getCell(7).value = null;
      }
      row.getCell(7).alignment = { vertical: 'middle', horizontal: 'right' };

      row.getCell(8).value = item.pb1In > 0 ? item.pb1In : null;
      row.getCell(8).numFmt = ACCOUNTING_FMT;
      row.getCell(8).alignment = { vertical: 'middle', horizontal: 'right' };

      row.getCell(9).value = item.pb1Out > 0 ? item.pb1Out : null;
      row.getCell(9).numFmt = ACCOUNTING_FMT;
      row.getCell(9).alignment = { vertical: 'middle', horizontal: 'right' };

      row.getCell(10).value = { formula: `J${dr - 1}+N(H${dr})-N(I${dr})`, result: runSaldo };
      row.getCell(10).numFmt = ACCOUNTING_FMT;
      row.getCell(10).alignment = { vertical: 'middle', horizontal: 'right' };

      row.getCell(11).value = item.userName;
      row.getCell(11).alignment = { vertical: 'middle', horizontal: 'left' };

      for (let c = 1; c <= 11; c++) {
        row.getCell(c).font = { name: FONT_NAME, size: 10, color: { argb: BLACK } };
      }
      styleRow(row, 1, 11);
      row.height = item.note.length > 48 ? 28 : 19;
      dr++;
    });
  }

  const lastTxRow = pb1Rows.length > 0 ? dr - 1 : firstTxRow;

  // Total Footer Row
  const totDetailRow = wsDetail.getRow(dr);
  wsDetail.mergeCells(dr, 1, dr, 7);
  totDetailRow.getCell(1).value = 'TOTAL';
  totDetailRow.getCell(1).alignment = { vertical: 'middle', horizontal: 'right' };
  totDetailRow.getCell(8).value = pb1Rows.length > 0 ? { formula: `SUM(H${firstTxRow}:H${lastTxRow})`, result: totalIn } : 0;
  totDetailRow.getCell(8).numFmt = ACCOUNTING_FMT;
  totDetailRow.getCell(8).alignment = { vertical: 'middle', horizontal: 'right' };
  totDetailRow.getCell(9).value = pb1Rows.length > 0 ? { formula: `SUM(I${firstTxRow}:I${lastTxRow})`, result: totalOut } : 0;
  totDetailRow.getCell(9).numFmt = ACCOUNTING_FMT;
  totDetailRow.getCell(9).alignment = { vertical: 'middle', horizontal: 'right' };
  totDetailRow.getCell(10).value = { formula: `J${openDetailRowIdx}+H${dr}-I${dr}`, result: runSaldo };
  totDetailRow.getCell(10).numFmt = ACCOUNTING_FMT;
  totDetailRow.getCell(10).alignment = { vertical: 'middle', horizontal: 'right' };
  totDetailRow.getCell(11).value = '';
  for (let c = 1; c <= 11; c++) {
    totDetailRow.getCell(c).font = { name: FONT_NAME, size: 10, bold: true, color: { argb: BLACK } };
  }
  styleRow(totDetailRow, 1, 11, { border: TOTAL_BORDER, fill: TOTAL_FILL });
  totDetailRow.height = 21;

  if (pb1Rows.length > 0) {
    wsDetail.autoFilter = {
      from: { row: 6, column: 1 },
      to: { row: lastTxRow, column: 11 }
    };
  }

  wsDetail.pageSetup = {
    orientation: 'landscape',
    fitToPage: true,
    fitToWidth: 1,
    fitToHeight: 0,
    printTitlesRow: '6:6'
  };

  return workbook;
}

module.exports = {
  buildPb1Workbook,
  MONTHS_FULL_ID,
  MONTHS_SHORT_ID
};
