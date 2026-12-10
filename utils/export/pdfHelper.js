const PDFDocument = require('pdfkit');
const fs = require('fs');
const path = require('path');
const { EXPORTS_DIR, formatCurrency, getMonthName } = require('./commonHelper');
const sharp = require('sharp');


const PDF_INDONESIAN_MONTHS = [
    'JANUARI', 'FEBRUARI', 'MARET', 'APRIL', 'MEI', 'JUNI',
    'JULI', 'AGUSTUS', 'SEPTEMBER', 'OKTOBER', 'NOVEMBER', 'DESEMBER'
];

function formatKasPeriodText(fromDate, toDate, items) {
    if (fromDate && toDate) {
        const d1 = new Date(fromDate);
        const d2 = new Date(toDate);
        if (!isNaN(d1.getTime()) && !isNaN(d2.getTime())) {
            const day1 = String(d1.getDate()).padStart(2, '0');
            const day2 = String(d2.getDate()).padStart(2, '0');
            const m1 = PDF_INDONESIAN_MONTHS[d1.getMonth()];
            const m2 = PDF_INDONESIAN_MONTHS[d2.getMonth()];
            const y1 = d1.getFullYear();
            const y2 = d2.getFullYear();

            if (y1 === y2 && m1 === m2) {
                if (day1 === day2) return `${day1} ${m1} ${y1}`;
                return `${day1} - ${day2} ${m1} ${y1}`;
            } else if (y1 === y2) {
                return `${day1} ${m1} - ${day2} ${m2} ${y1}`;
            } else {
                return `${day1} ${m1} ${y1} - ${day2} ${m2} ${y2}`;
            }
        }
    }
    if (items && items.length > 0) {
        const dates = items.map(d => new Date(d.transaction_date)).filter(d => !isNaN(d.getTime())).sort((a, b) => a - b);
        if (dates.length > 0) {
            const first = dates[0];
            const last = dates[dates.length - 1];
            const day1 = String(first.getDate()).padStart(2, '0');
            const day2 = String(last.getDate()).padStart(2, '0');
            const m1 = PDF_INDONESIAN_MONTHS[first.getMonth()];
            const m2 = PDF_INDONESIAN_MONTHS[last.getMonth()];
            const y1 = first.getFullYear();
            const y2 = last.getFullYear();
            if (y1 === y2 && m1 === m2) {
                if (day1 === day2) return `${day1} ${m1} ${y1}`;
                return `${day1} - ${day2} ${m1} ${y1}`;
            }
            return `${day1} ${m1} ${y1} - ${day2} ${m2} ${y2}`;
        }
    }
    const now = new Date();
    const lastDay = new Date(now.getFullYear(), now.getMonth() + 1, 0).getDate();
    return `01 - ${String(lastDay).padStart(2, '0')} ${PDF_INDONESIAN_MONTHS[now.getMonth()]} ${now.getFullYear()}`;
}

function resolvePdfCategoryKode(categoryName, categoryCode, note = '', type = '') {
    const name = String(categoryName || '').toLowerCase().trim();
    const noteLower = String(note || '').toLowerCase().trim();

    if (name.includes('omzet') || name.includes('omset')) return 'OZ';
    if (name.includes('operasional') || name === 'ops') return 'OPS';
    if (name.includes('simpanan')) return 'SP';
    if (name.includes('komisi') || noteLower.startsWith('komisi ')) return 'KMS';
    if (name.includes('biaya lain') || (type === 'expense' && name.includes('lain'))) return 'BL';
    if (name.includes('pendapatan lain') || name.includes('pemasukan lain') || (type === 'income' && name.includes('lain'))) return 'PL';
    if (name.includes('bahan baku') || name === 'bb') return 'BB';
    if (name.includes('packaging') || name.includes('kemasan') || name === 'pkg') return 'PKG';
    if (name.includes('gaji') || name.includes('upah')) return 'GJ';
    if (name.includes('sewa')) return 'SW';
    if (name.includes('pajak') || name.includes('pb1')) return 'PJ';
    if (name.includes('piutang')) return 'PTG';
    if (name.includes('listrik') || name.includes('air') || name.includes('internet') || name.includes('utilitas') || name.includes('wifi') || name.includes('pln') || name.includes('pdam')) return 'UTL';
    if (name.includes('maintenance') || name.includes('perbaikan') || name.includes('service')) return 'MTC';
    if (name.includes('marketing') || name.includes('promosi') || name.includes('iklan')) return 'MKT';
    if (name.includes('atk') || name.includes('alat tulis')) return 'ATK';
    if (name.includes('refund')) return 'RFD';

    if (categoryCode && /[A-Za-z]/.test(String(categoryCode))) {
        return String(categoryCode).trim().toUpperCase();
    }

    const cleanWords = String(categoryName || '')
        .replace(/\(.*?\)/g, '')
        .replace(/[^A-Za-z0-9\s]/g, ' ')
        .trim()
        .split(/\s+/)
        .filter(w => w && !['DAN', 'ATAU', 'DI', 'KE', 'DARI', 'UNTUK', 'YANG', 'DLL'].includes(w.toUpperCase()));

    if (cleanWords.length === 1) {
        return cleanWords[0].substring(0, 3).toUpperCase();
    }
    if (cleanWords.length > 1) {
        return cleanWords.slice(0, 3).map(w => w[0].toUpperCase()).join('');
    }
    return type === 'income' ? 'IN' : 'OUT';
}

function sanitizeKasText(text) {
    if (!text) return '-';
    return String(text)
        .replace(/\r\n/g, ' ')
        .replace(/\r/g, ' ')
        .replace(/\n/g, ' ')
        .replace(/\t/g, ' ')
        .replace(/[\u2018\u2019]/g, "'")
        .replace(/[\u201C\u201D]/g, '"')
        .replace(/\u00A0/g, ' ')
        .replace(/[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/g, '')
        .replace(/\s+/g, ' ')
        .trim();
}

function toPdfDateStr(val) {
    if (!val) return '';
    if (val instanceof Date) {
        if (isNaN(val.getTime())) return '';
        const y = val.getFullYear();
        const m = String(val.getMonth() + 1).padStart(2, '0');
        const d = String(val.getDate()).padStart(2, '0');
        return `${y}-${m}-${d}`;
    }
    const str = String(val).trim();
    if (/^\d{4}-\d{2}-\d{2}/.test(str)) {
        return str.slice(0, 10);
    }
    const d = new Date(str);
    if (!isNaN(d.getTime())) {
        const y = d.getFullYear();
        const m = String(d.getMonth() + 1).padStart(2, '0');
        const day = String(d.getDate()).padStart(2, '0');
        return `${y}-${m}-${day}`;
    }
    return str.split('T')[0].split(' ')[0];
}

function computePdfKasRowAmounts(item) {
    const refundAmt = Math.abs(parseFloat(item.total_refund || 0));
    const futureRef = Math.abs(parseFloat(item.future_refund || 0));
    const pb1Val = parseFloat(item.pb1 || 0);

    if (item.is_expense_retur) {
        return {
            drVal: null,
            crVal: null,
            refVal: Math.abs(parseFloat(item.amount || 0)) + futureRef + pb1Val
        };
    }

    if (item.is_past_expense_refund) {
        return {
            drVal: null,
            crVal: null,
            refVal: Math.abs(parseFloat(item.amount || 0))
        };
    }

    if (item.is_past_income_refund) {
        return {
            drVal: null,
            crVal: Math.abs(parseFloat(item.amount || 0)),
            refVal: null
        };
    }

    if (item.type === 'income') {
        const rawIncome = Math.abs(parseFloat(item.amount || 0)) + futureRef;
        const effRemDebt = Math.max(0, parseFloat(item.effective_remaining_debt || 0));
        return {
            drVal: Math.max(0, rawIncome - pb1Val - effRemDebt),
            crVal: null,
            refVal: null
        };
    }

    const isExpDebt = item.is_debt_payment === true || item.is_debt_payment === 1 || item.is_debt_payment === '1';
    const netExpense = (isExpDebt
        ? Math.abs(parseFloat(item.paid_amount || 0))
        : (Math.abs(parseFloat(item.amount || 0)) + futureRef)) + pb1Val;
    const inPeriodRefund = Math.max(0, refundAmt - futureRef);

    return {
        drVal: null,
        crVal: inPeriodRefund > 0 ? (netExpense + inPeriodRefund) : netExpense,
        refVal: inPeriodRefund > 0 ? inPeriodRefund : null
    };
}

// Export Kas Berjalan / Kertas Kerja to PDF (Matching Excel Kertas Kerja Format)
async function exportToPDF(data, filename, title = 'KERTAS KERJA', branchName = 'OUTLET', options = {}) {
    const filepath = path.join(EXPORTS_DIR, filename);
    const doc = new PDFDocument({
        margin: 24,
        size: 'A4',
        info: {
            Title: title || 'Kertas Kerja Kas Berjalan',
            Author: 'VERKAS',
            Subject: 'Kertas Kerja Kas Berjalan',
            Creator: 'VERKAS Financial App'
        }
    });

    doc.pipe(fs.createWriteStream(filepath));

    const pageWidth = doc.page.width; // 595.28
    const pageHeight = doc.page.height; // 841.89
    const margin = 24;
    const contentWidth = pageWidth - 2 * margin; // 547.28
    let y = margin;

    const fontRegular = 'Times-Roman';
    const fontBold = 'Times-Bold';
    const roseColor = '#DFA7A6';
    const showBranchCol = Boolean(options.showBranchColumn);

    // Column widths (total = 547.28)
    const colWidths = showBranchCol
        ? {
            tgl: 32,
            buku: 66,
            kode: 42,
            ket: 119.28,
            dr: 76,
            cr: 76,
            refund: 60,
            saldo: 76
        }
        : {
            tgl: 38,
            buku: 0,
            kode: 58,
            ket: 143.28,
            dr: 80,
            cr: 80,
            refund: 66,
            saldo: 82
        };

    const xTgl = margin;
    const xBuku = xTgl + colWidths.tgl;
    const xKode = xBuku + colWidths.buku;
    const xKet = xKode + colWidths.kode;
    const xDr = xKet + colWidths.ket;
    const xCr = xDr + colWidths.dr;
    const xRef = xCr + colWidths.cr;
    const xSaldo = xRef + colWidths.refund;

    const colDividers = showBranchCol
        ? [xBuku, xKode, xKet, xDr, xCr, xRef, xSaldo]
        : [xKode, xKet, xDr, xCr, xRef, xSaldo];

    // Filter & sort transactions chronologically (01 -> 31, income/Omzet first on each day)
    const rawItems = Array.isArray(data) ? [...data] : [];
    const sortedItems = rawItems
        .filter(item => {
            if (item.parent_transaction_id && options.fromDate && item.parent_transaction_date) {
                const parentDateStr = toPdfDateStr(item.parent_transaction_date);
                const fromDateStr = toPdfDateStr(options.fromDate);
                if (parentDateStr && fromDateStr && parentDateStr >= fromDateStr) return false;
            }
            return true;
        })
        .sort((a, b) => {
            const dateStrA = toPdfDateStr(a.transaction_date);
            const dateStrB = toPdfDateStr(b.transaction_date);
            if (dateStrA !== dateStrB) {
                return dateStrA.localeCompare(dateStrB);
            }
            const isIncA = a.type === 'income' ? 0 : 1;
            const isIncB = b.type === 'income' ? 0 : 1;
            if (isIncA !== isIncB) return isIncA - isIncB;

            const isOzA = /omzet|omset/i.test(a.category_name || '') ? 0 : 1;
            const isOzB = /omzet|omset/i.test(b.category_name || '') ? 0 : 1;
            if (isOzA !== isOzB) return isOzA - isOzB;

            return (a.id || 0) - (b.id || 0);
        });

    const periodText = formatKasPeriodText(options.fromDate, options.toDate, sortedItems);
    const outletLabel = String(branchName || options.branchName || 'OUTLET').toUpperCase();
    const kasLabel = (options.category && options.category !== 'Semua Kategori')
        ? String(options.category).toUpperCase()
        : 'KAS BERJALAN';

    const formatAccountingNum = (num) => {
        const val = Number(num) || 0;
        if (Math.abs(val) < 0.005) return '-';
        const formatted = new Intl.NumberFormat('id-ID', {
            minimumFractionDigits: 2,
            maximumFractionDigits: 2
        }).format(Math.abs(val));
        return val < 0 ? `(${formatted})` : formatted;
    };

    const drawAccountingCell = (val, cellX, cellY, cellW, isBold = false) => {
        if (val === null || val === undefined) return;
        const fontToUse = isBold ? fontBold : fontRegular;
        const numStr = formatAccountingNum(val);
        doc.font(fontToUse).fontSize(8.5).fillColor('#000000');
        doc.text('Rp', cellX + 4, cellY, { lineBreak: false });
        doc.text(numStr, cellX + 16, cellY, { width: cellW - 20, align: 'right', lineBreak: false });
    };

    // Top Metadata Block (Rows 1 - 4)
    const metaRows = [
        { label: showBranchCol ? 'NAMA GRUP' : 'NAMA OUTLET', value: `: ${outletLabel}`, boldVal: false, highlight: false },
        { label: 'NAMA LAMPIRAN', value: ': KERTAS KERJA', boldVal: false, highlight: false },
        { label: 'TANGGAL', value: `: ${periodText}`, boldVal: false, highlight: false },
        { label: 'NAMA KAS', value: `: ${kasLabel}`, boldVal: true, highlight: true }
    ];

    const metaRowHeight = 16;
    const highlightWidth = xDr - margin;

    metaRows.forEach(meta => {
        if (meta.highlight) {
            doc.rect(margin, y, highlightWidth, metaRowHeight + 2).fillColor(roseColor).fill();
        }
        const textY = y + (meta.highlight ? 4 : 3);
        doc.font(fontBold).fontSize(9).fillColor('#000000');
        doc.text(meta.label, xTgl + 2, textY, { width: colWidths.tgl + colWidths.buku + colWidths.kode - 4, lineBreak: false });

        doc.font(meta.boldVal ? fontBold : fontRegular).fontSize(9).fillColor('#000000');
        doc.text(meta.value, xKet + 2, textY, { width: contentWidth - (xKet - margin) - 2, lineBreak: false });

        y += meta.highlight ? (metaRowHeight + 2) : metaRowHeight;
    });

    const tableHeaderHeight = 22;

    const drawTableHeader = (curY) => {
        // White background for header row
        doc.rect(margin, curY, contentWidth, tableHeaderHeight).fillColor('#FFFFFF').fill();
        // Dusty rose background for REFUND column header
        doc.rect(xRef, curY, colWidths.refund, tableHeaderHeight).fillColor(roseColor).fill();

        // Outer border & column dividers
        doc.strokeColor('#000000').lineWidth(0.6).rect(margin, curY, contentWidth, tableHeaderHeight).stroke();
        colDividers.forEach(xPos => {
            doc.moveTo(xPos, curY).lineTo(xPos, curY + tableHeaderHeight).stroke();
        });

        const textY = curY + 6.5;
        doc.font(fontBold).fontSize(9).fillColor('#000000');
        doc.text('TGL', xTgl, textY, { width: colWidths.tgl, align: 'center', lineBreak: false });
        if (showBranchCol) {
            doc.text('Buku Kas', xBuku, textY, { width: colWidths.buku, align: 'center', lineBreak: false });
        }
        doc.text('Kode', xKode, textY, { width: colWidths.kode, align: 'center', lineBreak: false });
        doc.text('Keterangan', xKet, textY, { width: colWidths.ket, align: 'center', lineBreak: false });
        doc.text('Dr', xDr, textY, { width: colWidths.dr, align: 'center', lineBreak: false });
        doc.text('Cr', xCr, textY, { width: colWidths.cr, align: 'center', lineBreak: false });

        doc.font(fontBold).fontSize(9).fillColor('#FF0000');
        doc.text('REFUND', xRef, textY, { width: colWidths.refund, align: 'center', lineBreak: false });

        doc.font(fontBold).fontSize(9).fillColor('#000000');
        doc.text('Saldo', xSaldo, textY, { width: colWidths.saldo, align: 'center', lineBreak: false });

        return curY + tableHeaderHeight;
    };

    y = drawTableHeader(y);

    let runningSaldo = 0;
    let totalDr = 0;
    let totalCr = 0;
    let totalRef = 0;

    sortedItems.forEach((item) => {
        let dayStr = '01';
        const txDateStr = toPdfDateStr(item.transaction_date);
        if (txDateStr) {
            const parts = txDateStr.split('-');
            if (parts.length === 3) {
                dayStr = String(parseInt(parts[2], 10)).padStart(2, '0');
            }
        }

        const kode = resolvePdfCategoryKode(item.category_name, item.category_code, item.note, item.type);
        let keterangan = sanitizeKasText(item.note || '');
        if (!keterangan || keterangan === '-') {
            if (kode === 'OZ') keterangan = 'Omzet';
            else if (kode === 'SP') keterangan = 'Simpanan Wajib';
            else keterangan = sanitizeKasText(item.category_name || '-');
        }

        const bukuStr = showBranchCol ? sanitizeKasText(item.branch_name || '-') : '';
        const { drVal, crVal, refVal } = computePdfKasRowAmounts(item);

        const drNum = drVal !== null ? drVal : 0;
        const crNum = crVal !== null ? crVal : 0;
        const refNum = refVal !== null ? refVal : 0;

        totalDr += drNum;
        totalCr += crNum;
        totalRef += refNum;
        runningSaldo += (drNum - crNum + refNum);

        doc.font(fontRegular).fontSize(8.5);
        const ketHeight = doc.heightOfString(keterangan, { width: colWidths.ket - 8 });
        const bukuHeight = showBranchCol ? doc.heightOfString(bukuStr, { width: colWidths.buku - 6 }) : 0;
        const rowHeight = Math.max(17, ketHeight + 6, bukuHeight + 6);

        if (y + rowHeight > pageHeight - margin - 20) {
            doc.addPage();
            y = margin;
            y = drawTableHeader(y);
        }

        // Draw row borders and vertical column lines
        doc.strokeColor('#000000').lineWidth(0.5).rect(margin, y, contentWidth, rowHeight).stroke();
        colDividers.forEach(xPos => {
            doc.moveTo(xPos, y).lineTo(xPos, y + rowHeight).stroke();
        });

        const textY = y + (rowHeight - 8.5) / 2;
        const ketTextY = y + Math.max(3.5, (rowHeight - ketHeight) / 2);

        doc.font(fontRegular).fontSize(8.5).fillColor('#000000');
        doc.text(dayStr, xTgl, textY, { width: colWidths.tgl, align: 'center', lineBreak: false });
        if (showBranchCol) {
            const bukuTextY = y + Math.max(3.5, (rowHeight - bukuHeight) / 2);
            doc.text(bukuStr, xBuku + 3, bukuTextY, { width: colWidths.buku - 6, align: 'left' });
        }
        doc.text(kode, xKode, textY, { width: colWidths.kode, align: 'center', lineBreak: false });
        doc.text(keterangan, xKet + 4, ketTextY, { width: colWidths.ket - 8, align: 'left' });

        drawAccountingCell(drVal, xDr, textY, colWidths.dr, false);
        drawAccountingCell(crVal, xCr, textY, colWidths.cr, false);
        drawAccountingCell(refVal, xRef, textY, colWidths.refund, false);
        drawAccountingCell(runningSaldo, xSaldo, textY, colWidths.saldo, false);

        y += rowHeight;
    });

    // Total Summary Row
    if (sortedItems.length > 0) {
        const totalRowHeight = 20;
        if (y + totalRowHeight > pageHeight - margin - 10) {
            doc.addPage();
            y = margin;
            y = drawTableHeader(y);
        }

        doc.strokeColor('#000000').lineWidth(0.6).rect(margin, y, contentWidth, totalRowHeight).stroke();
        [xDr, xCr, xRef, xSaldo].forEach(xPos => {
            doc.moveTo(xPos, y).lineTo(xPos, y + totalRowHeight).stroke();
        });

        const textY = y + 5.5;
        doc.font(fontBold).fontSize(9).fillColor('#000000');
        doc.text('TOTAL', xTgl, textY, { width: xDr - margin, align: 'center', lineBreak: false });

        drawAccountingCell(totalDr, xDr, textY, colWidths.dr, true);
        drawAccountingCell(totalCr, xCr, textY, colWidths.cr, true);
        drawAccountingCell(totalRef > 0 ? totalRef : null, xRef, textY, colWidths.refund, true);
        drawAccountingCell(runningSaldo, xSaldo, textY, colWidths.saldo, true);

        y += totalRowHeight;
    }

    doc.end();

    return new Promise((resolve, reject) => {
        doc.on('end', () => resolve(filepath));
        doc.on('error', reject);
    });
}

// Export BukuKas to PDF
async function exportBukuKasToPDF(reportData, filename, branchName, selectedMonth, options = {}) {
    const filepath = path.join(EXPORTS_DIR, filename);
    const doc = new PDFDocument({
        margin: 40,
        size: 'A4',
        info: {
            Title: options.title || 'Kesimpulan Kas',
            Author: 'VERKAS',
            Subject: 'Laporan Keuangan',
            Creator: 'VERKAS Financial App'
        }
    });

    doc.pipe(fs.createWriteStream(filepath));

    const pageWidth = doc.page.width;
    const margin = 40;
    const contentWidth = pageWidth - 2 * margin;
    let y = margin;

    // Helper function to check if need new page
    const checkNewPage = (requiredHeight) => {
        if (y + requiredHeight > doc.page.height - 40) {
            doc.addPage();
            y = margin;
            return true;
        }
        return false;
    };

    const calculateFormatDateRange = () => {
        if (options.fromDate && options.toDate) {
            const from = new Date(options.fromDate);
            const to = new Date(options.toDate);
            const fromStr = `${String(from.getDate()).padStart(2, '0')} ${getMonthName(from.getMonth())} ${from.getFullYear()}`;
            const toStr = `${String(to.getDate()).padStart(2, '0')} ${getMonthName(to.getMonth())} ${to.getFullYear()}`;
            return `${fromStr} - ${toStr}`;
        }
        const month = selectedMonth.getMonth();
        const year = selectedMonth.getFullYear();
        const daysInMonth = new Date(year, month + 1, 0).getDate();
        return `01 - ${String(daysInMonth).padStart(2, '0')} ${getMonthName(month)} ${year}`;
    };

    const getDaysInMonth = () => {
        if (options.fromDate && options.toDate) {
            return Math.ceil((new Date(options.toDate) - new Date(options.fromDate)) / (1000 * 60 * 60 * 24)) + 1;
        }
        const month = selectedMonth.getMonth();
        const year = selectedMonth.getFullYear();
        return new Date(year, month + 1, 0).getDate();
    };

    const formatPercentage = (value) => `${value.toFixed(2)}%`;

    // Try to register Poppins font
    let fontRegular = 'Helvetica';
    let fontBold = 'Helvetica-Bold';
    let fontMedium = 'Helvetica-Bold';

    const fontsDir = path.join(__dirname, '../fonts');
    const poppinsRegular = path.join(fontsDir, 'Poppins-Regular.ttf');
    const poppinsBold = path.join(fontsDir, 'Poppins-Bold.ttf');
    const poppinsMedium = path.join(fontsDir, 'Poppins-Medium.ttf');

    if (fs.existsSync(poppinsRegular)) {
        doc.registerFont('Poppins', poppinsRegular);
        fontRegular = 'Poppins';
    }
    if (fs.existsSync(poppinsBold)) {
        doc.registerFont('Poppins-Bold', poppinsBold);
        fontBold = 'Poppins-Bold';
    }
    if (fs.existsSync(poppinsMedium)) {
        doc.registerFont('Poppins-Medium', poppinsMedium);
        fontMedium = 'Poppins-Medium';
    }

    // ===== HEADER SECTION =====
    doc.fillColor('#000000').fontSize(20).font(fontBold);
    doc.text('LAPORAN KEUANGAN', margin, y, { align: 'center', width: contentWidth });
    y += 24;

    doc.fontSize(13).font(fontRegular).fillColor('#000000');
    doc.text(branchName.toUpperCase(), margin, y, { align: 'center', width: contentWidth });
    y += 18;

    doc.fontSize(9).font(fontRegular).fillColor('#666666');
    doc.text(calculateFormatDateRange(), margin, y, { align: 'center', width: contentWidth });
    y += 12;
    doc.text(`${getDaysInMonth()} Hari Kerja`, margin, y, { align: 'center', width: contentWidth });
    y += 28;

    // ===== OMZET SECTION =====
    checkNewPage(150);
    doc.fillColor('#000000').fontSize(12).font(fontBold);
    doc.text('OMZET', margin, y);
    y += 18;

    const omzetBoxY = y;
    doc.rect(margin, omzetBoxY, contentWidth, 36).fillColor('#f8f9fa').fill();
    doc.strokeColor('#e5e7eb').lineWidth(1).rect(margin, omzetBoxY, contentWidth, 36).stroke();
    doc.fontSize(11).font(fontMedium).fillColor('#666666').text('Total Omzet', margin + 12, omzetBoxY + 10);
    doc.font(fontBold).fontSize(16).fillColor('#000000').text(formatCurrency(reportData.omzet.total), margin + 12, omzetBoxY + 10, { align: 'right', width: contentWidth - 24 });
    y = omzetBoxY + 44;

    if (reportData.omzet.salesChannel.length > 0) {
        doc.fontSize(10).font(fontMedium).fillColor('#000000').text('Sales Channel', margin, y);
        y += 16;
        const col1Width = contentWidth * 0.60;
        const col2Width = contentWidth * 0.25;
        const col3Width = contentWidth * 0.15;

        reportData.omzet.salesChannel.forEach((channel, index) => {
            checkNewPage(22);
            const rowY = y;
            if (index > 0) {
                doc.strokeColor('#f0f0f0').lineWidth(0.5).moveTo(margin + 8, rowY - 2).lineTo(pageWidth - margin - 8, rowY - 2).stroke();
            }
            doc.fontSize(10).font(fontRegular).fillColor('#000000').text(channel.name, margin + 8, rowY, { width: col1Width - 8 });
            doc.font(fontMedium).fontSize(10).text(formatCurrency(channel.amount), margin + col1Width, rowY, { width: col2Width, align: 'right' });
            doc.fontSize(9).font(fontRegular).fillColor('#666666').text(formatPercentage(channel.percentage), margin + col1Width + col2Width, rowY, { width: col3Width, align: 'right' });
            y += 20;
        });
        y += 12;
    }
    y += 24;

    // ===== PENGELUARAN SECTION =====
    checkNewPage(150);
    doc.fillColor('#000000').fontSize(12).font(fontBold).text('PENGELUARAN', margin, y);
    y += 18;

    const pengeluaranBoxY = y;
    doc.rect(margin, pengeluaranBoxY, contentWidth, 36).fillColor('#fef2f2').fill();
    doc.strokeColor('#fee2e2').lineWidth(1).rect(margin, pengeluaranBoxY, contentWidth, 36).stroke();
    doc.fontSize(11).font(fontMedium).fillColor('#666666').text('Total Pengeluaran', margin + 12, pengeluaranBoxY + 10);
    doc.font(fontBold).fontSize(16).fillColor('#000000').text(formatCurrency(reportData.pengeluaran.total), margin + 12, pengeluaranBoxY + 10, { align: 'right', width: contentWidth - 24 });
    y = pengeluaranBoxY + 44;

    if (reportData.pengeluaran.breakdown.length > 0) {
        const col1Width = contentWidth * 0.60;
        const col2Width = contentWidth * 0.25;
        const col3Width = contentWidth * 0.15;

        reportData.pengeluaran.breakdown.forEach((item, index) => {
            checkNewPage(22);
            const rowY = y;
            if (index > 0) {
                doc.strokeColor('#f0f0f0').lineWidth(0.5).moveTo(margin + 8, rowY - 2).lineTo(pageWidth - margin - 8, rowY - 2).stroke();
            }
            doc.fontSize(10).font(fontRegular).fillColor('#000000').text(item.name, margin + 8, rowY, { width: col1Width - 8 });
            doc.font(fontMedium).fontSize(10).text(formatCurrency(item.amount), margin + col1Width, rowY, { width: col2Width, align: 'right' });
            doc.fontSize(9).font(fontRegular).fillColor('#666666').text(formatPercentage(item.percentage), margin + col1Width + col2Width, rowY, { width: col3Width, align: 'right' });
            y += 20;
        });
        y += 12;
    }
    y += 24;

    // ===== PROFIT SECTION =====
    checkNewPage(80);
    const profitBoxY = y;
    const profitBgColor = reportData.profit < 0 ? '#fef2f2' : '#f0fdf4';
    const profitBorderColor = reportData.profit < 0 ? '#fee2e2' : '#dcfce7';
    const profitTextColor = reportData.profit < 0 ? '#dc2626' : '#16a34a';

    doc.rect(margin, profitBoxY, contentWidth, 36).fillColor(profitBgColor).fill();
    doc.strokeColor(profitBorderColor).lineWidth(1.5).rect(margin, profitBoxY, contentWidth, 36).stroke();
    doc.fontSize(11).font(fontMedium).fillColor('#666666').text('PROFIT', margin + 12, profitBoxY + 10);
    doc.font(fontBold).fontSize(16).fillColor(profitTextColor).text(formatCurrency(reportData.profit), margin + 12, profitBoxY + 10, { align: 'right', width: contentWidth - 24 });
    y = profitBoxY + 44;

    // ===== BAGI HASIL SECTION =====
    checkNewPage(120);
    doc.fillColor('#000000').fontSize(12).font(fontBold).text('PEMBAGIAN HASIL', margin, y);
    y += 22;

    const rowH = 32;
    const drawBagiHasil = (label, amount) => {
        checkNewPage(rowH + 5);
        const boxY = y;
        doc.rect(margin, boxY, contentWidth, rowH).fillColor('#f8f9fa').fill();
        doc.strokeColor('#e5e7eb').lineWidth(1).rect(margin, boxY, contentWidth, rowH).stroke();
        doc.fontSize(10).font(fontRegular).fillColor('#666666').text(label, margin + 12, boxY + 8);
        doc.font(fontBold).fontSize(15).fillColor('#000000').text(formatCurrency(amount), margin + 12, boxY + 8, { align: 'right', width: contentWidth - 24 });
        y += rowH + 8;
    };

    drawBagiHasil('Pusat (30%)', reportData.bagiHasil.pusat);
    drawBagiHasil('Mitra (70%)', reportData.bagiHasil.mitra);

    // ===== FOOTER =====
    const footerY = doc.page.height - 30;
    doc.fillColor('#999999').fontSize(8).font(fontRegular).text(`Dibuat pada: ${new Date().toLocaleString('id-ID')}`, margin, footerY, { align: 'center', width: contentWidth });

    doc.end();
    return new Promise((resolve, reject) => {
        doc.on('end', () => resolve(filepath));
        doc.on('error', reject);
    });
}

// Export Category to PDF (Visual Report matching reference template with thin printable margin)
function sanitizePDFText(text) {
    if (!text) return '-';
    const clean = String(text)
        .replace(/\r\n/g, '\n')
        .replace(/\r/g, '\n')
        .replace(/\t/g, '   ') // Replace tab with spaces so it does not render as corrupted glyphs
        .replace(/[\u2018\u2019]/g, "'") // Smart single quotes
        .replace(/[\u201C\u201D]/g, '"') // Smart double quotes
        .replace(/\u00A0/g, ' ') // Non-breaking space
        .replace(/[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/g, ''); // Control characters except \n
    return clean.trim();
}

async function exportCategoryToPDF(data, filename, branchName, options = {}) {
    const filepath = path.join(EXPORTS_DIR, filename);
    const margin = 18; // Thin printable margin (approx 6.35mm / 0.25 in)
    const doc = new PDFDocument({
        margin: margin,
        size: 'A4',
        info: {
            Title: options.title || `Laporan ${options.categoryName || 'Kategori'}`,
            Author: 'VERKAS',
            Subject: 'Laporan Kategori',
            Creator: 'VERKAS Financial App'
        }
    });

    const writeStream = fs.createWriteStream(filepath);
    doc.pipe(writeStream);

    // Filter out zero amount transactions
    const validData = (data || []).filter(item => {
        const val = Math.abs(parseFloat(item.net_amount !== undefined ? item.net_amount : item.amount || 0));
        return val > 0.001;
    });

    // Sort transactions chronologically (oldest first: 1 -> 31)
    validData.sort((a, b) => {
        const d1 = new Date(a.transaction_date).getTime();
        const d2 = new Date(b.transaction_date).getTime();
        if (d1 !== d2) return d1 - d2;
        return (a.id || 0) - (b.id || 0);
    });

    const pageWidth = doc.page.width;
    const pageHeight = doc.page.height;
    const contentWidth = pageWidth - 2 * margin;
    let y = margin;

    let fontBold = 'Helvetica-Bold';
    let fontRegular = 'Helvetica';
    const arialRegPath = path.join(__dirname, 'fonts', 'Arial.ttf');
    const arialBoldPath = path.join(__dirname, 'fonts', 'Arial-Bold.ttf');
    if (fs.existsSync(arialRegPath) && fs.existsSync(arialBoldPath)) {
        doc.registerFont('EmbeddedSans-Regular', arialRegPath);
        doc.registerFont('EmbeddedSans-Bold', arialBoldPath);
        fontRegular = 'EmbeddedSans-Regular';
        fontBold = 'EmbeddedSans-Bold';
    }

    const INDONESIAN_MONTHS = [
        'JANUARI', 'FEBRUARI', 'MARET', 'APRIL', 'MEI', 'JUNI',
        'JULI', 'AGUSTUS', 'SEPTEMBER', 'OKTOBER', 'NOVEMBER', 'DESEMBER'
    ];
    const INDONESIAN_DAYS = ['Minggu', 'Senin', 'Selasa', 'Rabu', 'Kamis', 'Jumat', 'Sabtu'];

    const formatPeriodText = (fromDate, toDate, items) => {
        if (fromDate && toDate) {
            const d1 = new Date(fromDate);
            const d2 = new Date(toDate);
            if (!isNaN(d1.getTime()) && !isNaN(d2.getTime())) {
                const day1 = String(d1.getDate()).padStart(2, '0');
                const day2 = String(d2.getDate()).padStart(2, '0');
                const m1 = INDONESIAN_MONTHS[d1.getMonth()];
                const m2 = INDONESIAN_MONTHS[d2.getMonth()];
                const y1 = d1.getFullYear();
                const y2 = d2.getFullYear();

                if (y1 === y2 && m1 === m2) {
                    if (day1 === day2) return `${day1} ${m1} ${y1}`;
                    return `${day1} - ${day2} ${m1} ${y1}`;
                } else if (y1 === y2) {
                    return `${day1} ${m1} - ${day2} ${m2} ${y1}`;
                } else {
                    return `${day1} ${m1} ${y1} - ${day2} ${m2} ${y2}`;
                }
            }
        }
        if (items && items.length > 0) {
            const dates = items.map(d => new Date(d.transaction_date)).filter(d => !isNaN(d.getTime())).sort((a, b) => a - b);
            if (dates.length > 0) {
                const first = dates[0];
                const last = dates[dates.length - 1];
                const day1 = String(first.getDate()).padStart(2, '0');
                const day2 = String(last.getDate()).padStart(2, '0');
                const m1 = INDONESIAN_MONTHS[first.getMonth()];
                const m2 = INDONESIAN_MONTHS[last.getMonth()];
                const y1 = first.getFullYear();
                const y2 = last.getFullYear();
                if (y1 === y2 && m1 === m2) {
                    if (day1 === day2) return `${day1} ${m1} ${y1}`;
                    return `${day1} - ${day2} ${m1} ${y1}`;
                }
                return `${day1} ${m1} ${y1} - ${day2} ${m2} ${y2}`;
            }
        }
        const now = new Date();
        const lastDay = new Date(now.getFullYear(), now.getMonth() + 1, 0).getDate();
        return `01 - ${String(lastDay).padStart(2, '0')} ${INDONESIAN_MONTHS[now.getMonth()]} ${now.getFullYear()}`;
    };

    const formatIndoNominal = (num) => {
        const val = Math.abs(Number(num) || 0);
        return new Intl.NumberFormat('id-ID', {
            minimumFractionDigits: 2,
            maximumFractionDigits: 2
        }).format(val);
    };

    const formatIndoHeaderTotal = (num) => {
        const val = Math.abs(Number(num) || 0);
        return new Intl.NumberFormat('id-ID', {
            minimumFractionDigits: 0,
            maximumFractionDigits: 0
        }).format(val);
    };

    const formatIndoPercent = (val) => {
        if (val === null || val === undefined || isNaN(val)) return '0,00%';
        return Number(val).toFixed(2).replace('.', ',') + '%';
    };

    // Determine if sales channels are present
    const hasSalesChannels = !!(options.hasSalesChannels && options.salesChannels && options.salesChannels.length > 0);

    // Determine Type / Lampiran Name
    let lampiranType = 'PENGELUARAN';
    if (hasSalesChannels || options.type === 'income') {
        lampiranType = 'PEMASUKAN';
    } else if (options.type === 'expense') {
        lampiranType = 'PENGELUARAN';
    } else {
        const incomeCount = validData.filter(t => t.type === 'income').length;
        const expenseCount = validData.filter(t => t.type === 'expense').length;
        if (expenseCount > 0 && incomeCount === 0) {
            lampiranType = 'PENGELUARAN';
        } else if (incomeCount > 0 && expenseCount === 0) {
            lampiranType = 'PEMASUKAN';
        } else if (incomeCount > 0 && expenseCount > 0) {
            lampiranType = 'PEMASUKAN & PENGELUARAN';
        }
    }

    const isExpense = lampiranType === 'PENGELUARAN';
    const softBg = isExpense ? '#FDECEB' : '#EEF4E8';

    const rawCategoryName = (options.categoryName || 'SEMUA KATEGORI').toUpperCase();
    let categoryTitle = (options.categoryTitle || (options.categoryCode ? `${options.categoryCode}. ${rawCategoryName}` : rawCategoryName)).toUpperCase();

    if (hasSalesChannels) {
        const channelCount = options.salesChannels.length;
        const nums = [];
        for (let i = 1; i <= channelCount; i++) {
            nums.push(i + '.');
        }
        let prefix = '';
        if (nums.length === 1) {
            prefix = nums[0];
        } else {
            prefix = nums.slice(0, -1).join(' ') + ' & ' + nums[nums.length - 1];
        }
        const cleanCat = rawCategoryName.replace(/^(\d+[\.\s\-]+|&|\s)+/i, '').trim();
        categoryTitle = `${prefix} ${cleanCat}`.toUpperCase();
    }

    const periodText = formatPeriodText(options.fromDate, options.toDate, validData);
    const workingDays = options.workingDays || 26;

    // Resolve Total column header (e.g. "Total BB" for Bahan Baku, "Total Oz" for Omzet)
    function resolveTotalColHeader(title, name) {
        const full = `${title || ''} ${name || ''}`.toUpperCase();
        if (hasSalesChannels || full.includes('OMZET') || full.includes('OMSET')) {
            return 'Total Oz';
        }
        if (full.includes('BAHAN BAKU') || full.includes('BB')) {
            return 'Total BB';
        }
        if (full.includes('OPERASIONAL') || full.includes('OPS')) {
            return 'Total Ops';
        }
        if (full.includes('GAJI')) {
            return 'Total Gaji';
        }
        if (full.includes('PACKAGING') || full.includes('PKG')) {
            return 'Total PKG';
        }
        if (full.includes('MARKETPLACE')) {
            return 'Total Market';
        }
        const clean = (name || '').trim();
        if (clean && clean.length <= 10 && clean !== 'Semua Kategori' && clean !== 'SEMUA KATEGORI') {
            return `Total ${clean}`;
        }
        return 'Total Harian';
    }

    const totalColHeader = resolveTotalColHeader(categoryTitle, options.categoryName);

    // Group transactions by Date
    const parseDateComponents = (dateVal) => {
        if (!dateVal) return { key: 'unknown', dayNumber: 1, dayName: 'Senin' };
        const s = String(dateVal).split('T')[0];
        const parts = s.split('-');
        let year = 2026, month = 0, day = 1;
        if (parts.length === 3) {
            year = parseInt(parts[0], 10);
            month = parseInt(parts[1], 10) - 1;
            day = parseInt(parts[2], 10);
        }
        const d = new Date(year, month, day);
        return {
            key: `${year}-${String(month + 1).padStart(2, '0')}-${String(day).padStart(2, '0')}`,
            dayNumber: day,
            dayName: INDONESIAN_DAYS[d.getDay()] || 'Senin'
        };
    };

    const groups = [];
    const groupMap = new Map();

    for (const item of validData) {
        const dateInfo = parseDateComponents(item.transaction_date);
        let group = groupMap.get(dateInfo.key);
        if (!group) {
            group = {
                key: dateInfo.key,
                dayNumber: dateInfo.dayNumber,
                dayName: dateInfo.dayName,
                rawItems: [],
                items: [],
                dayTotal: 0
            };
            groupMap.set(dateInfo.key, group);
            groups.push(group);
        }
        const itemAmt = Math.abs(parseFloat(item.net_amount !== undefined ? item.net_amount : item.amount || 0));
        group.rawItems.push(item);
        group.dayTotal += itemAmt;
    }

    if (hasSalesChannels) {
        const catPrefix = (options.categoryCode || '1').trim();
        for (const group of groups) {
            const channelSums = new Map();
            let totalFromDetails = 0;

            for (const t of group.rawItems) {
                if (t.sales_channel_details && Array.isArray(t.sales_channel_details)) {
                    for (const scd of t.sales_channel_details) {
                        const scId = scd.sales_channel_id;
                        const amt = Math.abs(parseFloat(scd.amount || 0));
                        channelSums.set(scId, (channelSums.get(scId) || 0) + amt);
                        totalFromDetails += amt;
                    }
                }
            }

            const fallbackToFirst = (totalFromDetails === 0 && group.dayTotal > 0);

            group.items = options.salesChannels.map((channel, idx) => {
                let amt = channelSums.get(channel.id) || 0;
                if (fallbackToFirst && idx === 0) {
                    amt = group.dayTotal;
                }
                const cleanName = (channel.name || '').replace(/^[\d\.\s\-]+/, '').trim();
                const note = `${catPrefix}.${idx + 1} ${cleanName}`;
                return {
                    id: channel.id,
                    note: note,
                    amount: amt,
                    channel_name: channel.name,
                    is_sales_channel: true
                };
            });

            const recalculatedDayTotal = group.items.reduce((s, it) => s + it.amount, 0);
            if (recalculatedDayTotal > 0 || group.dayTotal === 0) {
                group.dayTotal = recalculatedDayTotal;
            }
        }
    } else {
        for (const group of groups) {
            group.items = group.rawItems;
        }
    }

    // Calculate grand total across the whole report
    const grandTotal = groups.reduce((sum, g) => sum + g.dayTotal, 0);

    // Column Widths (A4 Portrait content width: 559.28)
    const colWidths = {
        tgl: 46,
        note: 205,
        nominalAmount: 98,
        itemPerc: 42,
        totalDay: 116,
        dayPerc: 52.28
    };

    // Header dimensions
    const headerHeight = 92;
    const headerBg = '#001b54'; // Deep navy blue
    const headerTextColor = '#FFFFFF'; // Clean white

    // 1. Draw Navy Header Container
    doc.rect(margin, y, contentWidth, headerHeight).fillColor(headerBg).fill();

    // Top accent bar
    const accentBarColor = isExpense ? '#991b1b' : (lampiranType === 'PEMASUKAN' ? '#004b23' : '#1e3a8a');
    doc.rect(margin, y, contentWidth, 2.5).fillColor(accentBarColor).fill();

    // 2. Left side Header Texts
    doc.fillColor(headerTextColor).font(fontBold).fontSize(10.5);
    const leftPadding = margin + 12;
    doc.text(`NAMA LAMPIRAN : ${lampiranType}`, leftPadding, y + 10);
    doc.text(`NAMA KATEGORI : ${categoryTitle}`, leftPadding, y + 29);
    doc.text(`TANGGAL : ${periodText}`, leftPadding, y + 48);
    doc.text(`BUKA : ${workingDays} HARI`, leftPadding, y + 67);

    // 3. Right side Total Box (Seamlessly aligned with Total BB/Oz & % columns)
    const totalBoxX = margin + colWidths.tgl + colWidths.note + colWidths.nominalAmount + colWidths.itemPerc;
    const totalBoxY = y + 58;
    const totalBoxWidth = colWidths.totalDay + colWidths.dayPerc;
    const totalBoxHeight = headerHeight - 58;

    // Draw total box border with white outline
    doc.rect(totalBoxX, totalBoxY, totalBoxWidth, totalBoxHeight)
        .strokeColor('#FFFFFF')
        .lineWidth(1.2)
        .stroke();

    // Vertical divider between Total Oz and %
    const dividerX = totalBoxX + colWidths.totalDay;
    doc.moveTo(dividerX, totalBoxY).lineTo(dividerX, totalBoxY + totalBoxHeight)
        .strokeColor('#FFFFFF')
        .lineWidth(1.2)
        .stroke();

    // Left sub-box: Rp & Grand Total
    doc.font(fontBold).fontSize(11).fillColor('#FFFFFF').text('Rp', totalBoxX + 6, totalBoxY + 11);
    doc.font(fontBold).fontSize(11.5).fillColor('#FFFFFF').text(
        formatIndoHeaderTotal(grandTotal),
        totalBoxX + 22,
        totalBoxY + 10,
        { width: colWidths.totalDay - 28, align: 'right' }
    );

    // Right sub-box: 100%
    doc.font(fontBold).fontSize(12).fillColor('#FFFFFF').text(
        '100%',
        dividerX,
        totalBoxY + 10,
        { width: colWidths.dayPerc, align: 'center' }
    );

    y += headerHeight;

    const tableHeaderHeight = 25;

    // Function to draw Table Header
    const drawTableHeader = (curY) => {
        // Background
        doc.rect(margin, curY, contentWidth, tableHeaderHeight).fillColor('#FFFFFF').fill();

        // Border around header
        doc.strokeColor('#000000').lineWidth(0.8).rect(margin, curY, contentWidth, tableHeaderHeight).stroke();

        // Column Dividers
        const x1 = margin + colWidths.tgl;
        const x2 = x1 + colWidths.note;
        const x3 = x2 + colWidths.nominalAmount + colWidths.itemPerc;
        const x4 = x3 + colWidths.totalDay;

        doc.moveTo(x1, curY).lineTo(x1, curY + tableHeaderHeight).stroke();
        doc.moveTo(x2, curY).lineTo(x2, curY + tableHeaderHeight).stroke();
        doc.moveTo(x3, curY).lineTo(x3, curY + tableHeaderHeight).stroke();
        doc.moveTo(x4, curY).lineTo(x4, curY + tableHeaderHeight).stroke();

        // Header Texts
        doc.fillColor('#000000').font(fontBold).fontSize(10);
        doc.text('TGL', margin, curY + 7.5, { width: colWidths.tgl, align: 'center' });
        doc.text('Keterangan', x1, curY + 7.5, { width: colWidths.note, align: 'center' });
        doc.text('Nominal', x2, curY + 7.5, { width: colWidths.nominalAmount + colWidths.itemPerc, align: 'center' });
        doc.text(totalColHeader, x3, curY + 7.5, { width: colWidths.totalDay, align: 'center' });
        doc.text('%', x4, curY + 7.5, { width: colWidths.dayPerc, align: 'center' });

        return curY + tableHeaderHeight;
    };

    y = drawTableHeader(y);

    // Draw Data Rows grouped by date with smooth pagination
    for (const group of groups) {
        const isSingleItemInGroup = group.items.length === 1;
        const itemHeights = group.items.map(item => {
            const rawNote = item.note || item.category_name || '-';
            const noteText = sanitizePDFText(rawNote);
            doc.font(fontRegular).fontSize(9);
            const textHeight = doc.heightOfString(noteText, { width: colWidths.note - 12 });
            const minH = isSingleItemInGroup ? 29 : 20;
            return Math.max(minH, textHeight + 8);
        });

        let itemIndex = 0;
        const totalItemsInGroup = group.items.length;
        const totalGroupHeight = itemHeights.reduce((a, b) => a + b, 0);

        while (itemIndex < totalItemsInGroup) {
            // Check remaining space on current page
            const remainingPageSpace = (pageHeight - margin - 20) - y;

            // If the entire group can fit on a clean page, and doesn't fit on current page, break page cleanly
            if (itemIndex === 0 && totalGroupHeight <= (pageHeight - 2 * margin - 50) && remainingPageSpace < totalGroupHeight) {
                doc.addPage({ margin: margin, size: 'A4' });
                y = margin;
                y = drawTableHeader(y);
            } else if (remainingPageSpace < 25) {
                doc.addPage({ margin: margin, size: 'A4' });
                y = margin;
                y = drawTableHeader(y);
            }

            // Determine how many items fit in the current page
            const chunkItems = [];
            const chunkHeights = [];
            let chunkHeight = 0;

            while (itemIndex < totalItemsInGroup) {
                const h = itemHeights[itemIndex];
                if (y + chunkHeight + h > pageHeight - margin - 20 && chunkItems.length > 0) {
                    break;
                }
                chunkItems.push(group.items[itemIndex]);
                chunkHeights.push(h);
                chunkHeight += h;
                itemIndex++;
            }

            const groupStartY = y;
            const middleX = margin + colWidths.tgl;
            const middleW = colWidths.note + colWidths.nominalAmount + colWidths.itemPerc;

            // Draw middle columns per item in this chunk
            chunkItems.forEach((item, idx) => {
                const rowH = chunkHeights[idx];
                const isEven = idx % 2 === 0;
                const rowBg = isEven ? '#FFFFFF' : softBg;
                const itemAmt = Math.abs(parseFloat(item.amount !== undefined ? item.amount : (item.net_amount !== undefined ? item.net_amount : 0)));
                const rawNote = item.note || item.category_name || '-';
                const noteText = sanitizePDFText(rawNote);

                // Middle background
                doc.rect(middleX, y, middleW, rowH).fillColor(rowBg).fill();

                // Borders
                doc.strokeColor('#000000').lineWidth(0.5);
                doc.moveTo(middleX, y).lineTo(middleX + middleW, y).stroke();
                doc.moveTo(middleX, y + rowH).lineTo(middleX + middleW, y + rowH).stroke();

                // Divider between Note and Nominal Amount
                doc.moveTo(middleX + colWidths.note, y).lineTo(middleX + colWidths.note, y + rowH).stroke();
                // Divider between Nominal Amount and Item %
                doc.moveTo(middleX + colWidths.note + colWidths.nominalAmount, y).lineTo(middleX + colWidths.note + colWidths.nominalAmount, y + rowH).stroke();

                // Text in Note
                doc.font(fontRegular).fontSize(9).fillColor('#000000');
                const noteTextH = doc.heightOfString(noteText, { width: colWidths.note - 12 });
                const notePaddingY = y + Math.max(4.5, (rowH - noteTextH) / 2);
                doc.text(noteText, middleX + 6, notePaddingY, {
                    width: colWidths.note - 12,
                    align: 'left'
                });

                // Text in Nominal Amount
                const textY = y + (rowH - 9) / 2;
                doc.font(fontRegular).fontSize(8.5).fillColor('#000000');
                doc.text('Rp', middleX + colWidths.note + 4, textY);
                doc.font(fontRegular).fontSize(9).fillColor('#000000');
                doc.text(
                    formatIndoNominal(itemAmt),
                    middleX + colWidths.note + 18,
                    textY,
                    { width: colWidths.nominalAmount - 22, align: 'right' }
                );

                // Text in Item %
                const itemPerc = group.dayTotal > 0 ? (itemAmt / group.dayTotal * 100) : 0;
                const itemPercText = hasSalesChannels ? `${Math.round(itemPerc)}%` : formatIndoPercent(itemPerc);
                doc.font(fontBold).fontSize(9).fillColor('#000000');
                doc.text(
                    itemPercText,
                    middleX + colWidths.note + colWidths.nominalAmount,
                    textY,
                    { width: colWidths.itemPerc - 5, align: 'right' }
                );

                y += rowH;
            });

            // Draw merged TGL column for this chunk
            const tglX = margin;
            const tglW = colWidths.tgl;
            doc.rect(tglX, groupStartY, tglW, chunkHeight).fillColor(softBg).fill();
            doc.strokeColor('#000000').lineWidth(0.5).rect(tglX, groupStartY, tglW, chunkHeight).stroke();

            const dayNumH = 11;
            const dayNameH = 9;
            const lineGap = 1.5;
            const totalTextH = dayNumH + dayNameH + lineGap;
            const tglCenterY = groupStartY + Math.max(3, (chunkHeight - totalTextH) / 2);

            doc.font(fontBold).fontSize(10).fillColor('#000000');
            doc.text(String(group.dayNumber), tglX, tglCenterY, { width: tglW, align: 'center', lineBreak: false });
            doc.font(fontRegular).fontSize(8.5).fillColor('#000000');
            doc.text(group.dayName, tglX, tglCenterY + dayNumH + lineGap, { width: tglW, align: 'center', lineBreak: false });

            // Draw merged Total BB/Oz column for this chunk
            const totX = margin + colWidths.tgl + colWidths.note + colWidths.nominalAmount + colWidths.itemPerc;
            const totW = colWidths.totalDay;
            doc.rect(totX, groupStartY, totW, chunkHeight).fillColor('#FFFFFF').fill();
            doc.strokeColor('#000000').lineWidth(0.5).rect(totX, groupStartY, totW, chunkHeight).stroke();

            const totCenterY = groupStartY + (chunkHeight - 11) / 2;
            doc.font(fontBold).fontSize(9).fillColor('#000000');
            doc.text('Rp', totX + 5, totCenterY);
            doc.font(fontBold).fontSize(9.5).fillColor('#000000');
            doc.text(
                formatIndoNominal(group.dayTotal),
                totX + 22,
                totCenterY,
                { width: totW - 27, align: 'right' }
            );

            // Draw merged % column for this chunk
            const percX = totX + totW;
            const percW = colWidths.dayPerc;
            doc.rect(percX, groupStartY, percW, chunkHeight).fillColor(softBg).fill();
            doc.strokeColor('#000000').lineWidth(0.5).rect(percX, groupStartY, percW, chunkHeight).stroke();

            const dayPerc = grandTotal > 0 ? (group.dayTotal / grandTotal * 100) : 0;
            const dayPercText = hasSalesChannels ? `${Math.round(dayPerc)}%` : formatIndoPercent(dayPerc);
            const percCenterY = groupStartY + (chunkHeight - 11) / 2;
            doc.font(fontBold).fontSize(9.5).fillColor('#000000');
            doc.text(
                dayPercText,
                percX,
                percCenterY,
                { width: percW - 6, align: 'right' }
            );

            // If there are more items in this group, add page for next iteration
            if (itemIndex < totalItemsInGroup) {
                doc.addPage({ margin: margin, size: 'A4' });
                y = margin;
                y = drawTableHeader(y);
            }
        }
    }

    doc.end();

    return new Promise((resolve, reject) => {
        writeStream.on('finish', () => resolve(filepath));
        writeStream.on('error', reject);
        doc.on('error', reject);
    });
}

// Export Detailed Branch Financial Report to PDF
async function exportFinancialReportToPDF(data, filename, branchName, selectedMonth, workingDays, options = {}) {
    const filepath = path.join(EXPORTS_DIR, filename);
    const doc = new PDFDocument({
        margin: 30,
        size: 'A4',
        info: {
            Title: `Laporan Keuangan ${branchName}`,
            Author: 'VERKAS'
        }
    });

    const writeStream = fs.createWriteStream(filepath);
    doc.pipe(writeStream);
    const pageWidth = doc.page.width; // 595.28
    const margin = 30;
    const contentWidth = pageWidth - 2 * margin; // 535.28
    let y = margin;

    let fontBold = 'Helvetica-Bold';
    let fontRegular = 'Helvetica';
    const arialRegPath = path.join(__dirname, 'fonts', 'Arial.ttf');
    const arialBoldPath = path.join(__dirname, 'fonts', 'Arial-Bold.ttf');
    if (fs.existsSync(arialRegPath) && fs.existsSync(arialBoldPath)) {
        doc.registerFont('EmbeddedSans-Regular', arialRegPath);
        doc.registerFont('EmbeddedSans-Bold', arialBoldPath);
        fontRegular = 'EmbeddedSans-Regular';
        fontBold = 'EmbeddedSans-Bold';
    }

    const checkNewPage = (h) => {
        if (y + h > doc.page.height - 35) {
            doc.addPage();
            y = margin;
            return true;
        }
        return false;
    };

    const formatCurrencyForPDF = (amount) => {
        if (amount === null || amount === undefined || isNaN(amount)) return '-';
        return new Intl.NumberFormat('id-ID', { minimumFractionDigits: 0, maximumFractionDigits: 0 }).format(amount);
    };

    const formatPercent = (val, base) => {
        if (!base || base === 0 || !val) return '0,00%';
        const p = (val / base * 100).toFixed(2);
        return p.replace('.', ',') + '%';
    };

    const reconcilePercentages = (amounts, base) => {
        if (!base || base <= 0 || !Array.isArray(amounts) || amounts.length === 0) {
            return (amounts || []).map(() => 0);
        }
        const rawBps = amounts.map(a => ((Math.max(0, Number(a) || 0) / base) * 10000));
        const roundedBps = rawBps.map(bp => Math.round(bp));
        const sumAmounts = amounts.reduce((s, a) => s + Math.max(0, Number(a) || 0), 0);

        if (Math.abs(sumAmounts - base) <= Math.max(2, base * 0.0001)) {
            let diff = 10000 - roundedBps.reduce((s, bp) => s + bp, 0);
            if (diff !== 0) {
                const step = diff > 0 ? 1 : -1;
                const indices = amounts.map((_, idx) => idx).sort((a, b) => {
                    const aSubstantial = roundedBps[a] >= 10 ? 1 : 0;
                    const bSubstantial = roundedBps[b] >= 10 ? 1 : 0;
                    if (aSubstantial !== bSubstantial) return bSubstantial - aSubstantial;
                    const remA = (rawBps[a] - roundedBps[a]) * step;
                    const remB = (rawBps[b] - roundedBps[b]) * step;
                    if (Math.abs(remB - remA) > 1e-9) return remB - remA;
                    return (Number(amounts[b]) || 0) - (Number(amounts[a]) || 0);
                });
                let i = 0;
                while (diff !== 0 && indices.length > 0 && i < indices.length * 4) {
                    const targetIdx = indices[i % indices.length];
                    if (roundedBps[targetIdx] + step >= 0) {
                        roundedBps[targetIdx] += step;
                        diff -= step;
                    }
                    i++;
                }
            }
        }
        return roundedBps.map(bp => bp / 100);
    };

    // Column dimensions for table layout
    const wNo = 30;
    const wName = 307.28;
    const wAmount = 132;
    const wPerc = 66;

    const getFlexibleCellMetrics = (text, width, { font = fontRegular, fontSize = 9.5, paddingLeft = 8, paddingRight = 5, baseHeight = 19.5, minFontSize = 8.2, prefixText = '' } = {}) => {
        const str = String(text || '');
        const pStr = String(prefixText || '');
        const availWidth = Math.max(20, width - paddingLeft - paddingRight);
        doc.font(font).fontSize(fontSize);
        const fullOneLineWidth = doc.widthOfString(pStr + str);
        if (fullOneLineWidth <= availWidth) {
            return { rowHeight: baseHeight, fittedFontSize: fontSize };
        }
        const scaledSize = (availWidth / fullOneLineWidth) * fontSize;
        if (scaledSize >= minFontSize) {
            return { rowHeight: baseHeight, fittedFontSize: Math.floor(scaledSize * 10) / 10 };
        }
        const wrapFontSize = 8.5;
        doc.font(font).fontSize(wrapFontSize);
        const pWidth = pStr ? doc.widthOfString(pStr) : 0;
        const bodyWidth = Math.max(20, availWidth - pWidth);
        const wrappedHeight = doc.heightOfString(str, { width: bodyWidth, lineGap: 1 });
        const dynamicHeight = Math.max(baseHeight, Math.ceil(wrappedHeight) + 8);
        return { rowHeight: dynamicHeight, fittedFontSize: wrapFontSize };
    };

    const drawCell = (x, currentY, width, height, cellOpts = {}) => {
        const {
            bg = null,
            border = '#000000',
            borderWidth = 0.5,
            text = '',
            prefixText = '',
            font = fontRegular,
            fontSize = 9.5,
            textColor = '#000000',
            align = 'left',
            paddingLeft = 5,
            paddingRight = 5,
            rpPrefix = false,
            rpAmount = ''
        } = cellOpts;

        if (bg) {
            doc.rect(x, currentY, width, height).fillColor(bg).fill();
        }
        if (border) {
            doc.rect(x, currentY, width, height).lineWidth(borderWidth).strokeColor(border).stroke();
        }

        const textY = currentY + (height - fontSize) / 2 - 0.5;

        if (rpPrefix) {
            doc.font(font).fontSize(fontSize).fillColor(textColor);
            doc.text('Rp', x + paddingLeft, textY, { width: 22, align: 'left', lineBreak: false });
            doc.text(String(rpAmount), x + 22, textY, { width: width - 22 - paddingRight, align: 'right', lineBreak: false });
        } else if (text !== undefined && text !== null && text !== '') {
            const str = String(text);
            doc.font(font).fontSize(fontSize).fillColor(textColor);
            const textWidth = width - paddingLeft - paddingRight;
            if (prefixText) {
                const pStr = String(prefixText);
                const pWidth = doc.widthOfString(pStr);
                const bodyWidth = Math.max(20, textWidth - pWidth);
                const bodyHeight = doc.heightOfString(str, { width: bodyWidth, lineGap: 1 });
                const bodyY = bodyHeight > fontSize * 1.4
                    ? currentY + Math.max(2, (height - bodyHeight) / 2) - 0.5
                    : textY;
                doc.text(pStr, x + paddingLeft, bodyY, { width: pWidth + 2, align: 'left', lineBreak: false });
                doc.text(str, x + paddingLeft + pWidth, bodyY, { width: bodyWidth, align: align, lineGap: 1 });
            } else {
                const blockHeight = doc.heightOfString(str, { width: textWidth, lineGap: 1 });
                const blockY = blockHeight > fontSize * 1.4
                    ? currentY + Math.max(2, (height - blockHeight) / 2) - 0.5
                    : textY;
                doc.text(str, x + paddingLeft, blockY, { width: textWidth, align: align, lineGap: 1 });
            }
        }
    };

    // 1. TOP HEADER BANNER (Dark Navy Blue with Gold/Yellow Text)
    const headerHeight = 52;
    doc.rect(margin, y, contentWidth, headerHeight).fillColor('#0a1c58').fill();
    doc.rect(margin, y, contentWidth, headerHeight).lineWidth(0.5).strokeColor('#000000').stroke();

    // Center Title: LAP. KEU and BRANCH CODE / NAME
    const branchLabel = (options.branchCode && options.branchCode.trim())
        ? options.branchCode.trim()
        : branchName;
    const branchTitleUpper = branchLabel.toUpperCase();

    doc.font(fontBold).fontSize(15).fillColor('#ffff00');
    doc.text('LAP. KEU', margin, y + 9, { width: contentWidth, align: 'center' });

    let branchTitleSize = 15;
    while (branchTitleSize > 10 && doc.font(fontBold).fontSize(branchTitleSize).widthOfString(branchTitleUpper) > 290) {
        branchTitleSize -= 0.5;
    }
    const branchTitleY = y + 28 + (15 - branchTitleSize) * 0.4;
    doc.font(fontBold).fontSize(branchTitleSize).fillColor('#ffff00');
    doc.text(branchTitleUpper, margin, branchTitleY, { width: contentWidth, align: 'center' });

    // Right Info: Month and Working Days
    const monthShortNames = ['Jan', 'Feb', 'Mar', 'Apr', 'Mei', 'Jun', 'Jul', 'Agu', 'Sep', 'Okt', 'Nov', 'Des'];
    const mShort = monthShortNames[selectedMonth.getMonth()] || 'Bln';
    const yShort = String(selectedMonth.getFullYear()).slice(-2);
    const dateLabel = `${mShort} ${yShort}`;
    const openDaysLabel = `Buka : ${workingDays || 30} Hari`;

    doc.font(fontBold).fontSize(12).fillColor('#ffff00');
    doc.text(dateLabel, margin + contentWidth - 170, y + 11, { width: 155, align: 'right' });
    doc.text(openDaysLabel, margin + contentWidth - 170, y + 29, { width: 155, align: 'right' });

    y += headerHeight;

    // 2. PEMASUKAN SECTION
    const omzetItemsInitial = (data.income_breakdown || []).filter(it => {
        const n = (it.category_name || '').toLowerCase();
        return (n.includes('omzet') || n.includes('omset')) && !n.includes('lain');
    });
    const totalOmzetNetInitial = omzetItemsInitial.reduce((sum, it) => sum + (Number(it.total) || 0), 0);
    const totalOtherIncomeInitial = (data.income_breakdown || []).filter(it => !(it.category_name || '').toLowerCase().includes('omzet') && !(it.category_name || '').toLowerCase().includes('omset')).reduce((sum, it) => sum + (Number(it.total) || 0), 0);
    const totalPemasukanFinal = Number(data.omzet_total) || (totalOmzetNetInitial + totalOtherIncomeInitial + Number(data.pelunasan_piutang_bulan_lalu || 0));

    // Header bar (Forest Green)
    const pemHeaderH = 23.5;
    drawCell(margin, y, wNo + wName, pemHeaderH, {
        bg: '#257942',
        text: 'PEMASUKAN',
        font: fontBold,
        fontSize: 10.5,
        textColor: '#ffffff',
        paddingLeft: 8
    });
    drawCell(margin + wNo + wName, y, wAmount, pemHeaderH, {
        bg: '#257942',
        rpPrefix: true,
        rpAmount: formatCurrencyForPDF(totalPemasukanFinal),
        font: fontBold,
        fontSize: 10.5,
        textColor: '#ffffff'
    });
    drawCell(margin + wNo + wName + wAmount, y, wPerc, pemHeaderH, {
        bg: '#257942',
        text: '100%',
        font: fontBold,
        fontSize: 10.5,
        textColor: '#ffffff',
        align: 'center'
    });
    y += pemHeaderH;

    // Subheader
    const subHeaderH = 19.5;
    drawCell(margin, y, wNo, subHeaderH, { bg: '#ffffff', text: 'No', font: fontBold, fontSize: 9.5, align: 'center' });
    drawCell(margin + wNo, y, wName, subHeaderH, { bg: '#ffffff', text: 'Sales Channel', font: fontBold, fontSize: 9.5, align: 'center' });
    drawCell(margin + wNo + wName, y, wAmount, subHeaderH, { bg: '#ffffff', text: 'Jumlah', font: fontBold, fontSize: 9.5, align: 'center' });
    drawCell(margin + wNo + wName + wAmount, y, wPerc, subHeaderH, { bg: '#ffffff', text: 'Persentase', font: fontBold, fontSize: 9.5, align: 'center' });
    y += subHeaderH;

    // Pemasukan Items
    const rowH = 19.5;
    let pemIdx = 1;

    // Calculate total net omzet from income breakdown
    const omzetItems = (data.income_breakdown || []).filter(it => {
        const n = (it.category_name || '').toLowerCase();
        return (n.includes('omzet') || n.includes('omset')) && !n.includes('lain');
    });
    const totalOmzetNet = omzetItems.reduce((sum, it) => sum + (Number(it.total) || 0), 0);

    const salesChannelsList = [...(data.sales_channels || [])].sort((a, b) => {
        const diff = (Number(b.amount) || 0) - (Number(a.amount) || 0);
        if (diff !== 0) return diff;
        return String(a.name || a.channel_name || '').localeCompare(String(b.name || b.channel_name || ''));
    });
    const totalSalesChannels = salesChannelsList.reduce((sum, sc) => sum + (Number(sc.amount) || 0), 0);

    const pemasukanRows = [];

    // A) Sales channels
    if (salesChannelsList.length === 0) {
        if (totalOmzetNet > 0) {
            pemasukanRows.push({ name: 'Omzet Penjualan', amount: totalOmzetNet });
        }
    } else {
        salesChannelsList.forEach((sc) => {
            let scName = (sc.name || sc.channel_name || '').trim();
            // Remove redundant 'Omzet' / 'Omset' prefix if present so channel names like 'Oz Dine In' remain clean
            scName = scName.replace(/^(omzet|omset)\s+/i, '');
            const amt = Number(sc.amount) || 0;
            pemasukanRows.push({ name: scName, amount: amt });
        });

        // If there is unallocated omzet not covered by the channels
        const unallocatedOmzet = totalOmzetNet - totalSalesChannels;
        if (unallocatedOmzet >= 1) {
            pemasukanRows.push({ name: 'Omzet Belum Teralokasi Channel', amount: unallocatedOmzet });
        }
    }

    // B) Other Income Categories (Lain-lain or other categories that are not the main Omzet)
    const otherIncomes = (data.income_breakdown || []).filter(it => {
        const n = (it.category_name || '').toLowerCase();
        return n.includes('lain') || (!n.includes('omzet') && !n.includes('omset'));
    });
    otherIncomes.forEach(it => {
        const amt = Number(it.total) || 0;
        const displayName = (it.category_name || '').toLowerCase().includes('lain')
            ? 'Pendapatan Lain-lain'
            : it.category_name;
        pemasukanRows.push({ name: displayName, amount: amt });
    });

    // C) Pelunasan Piutang Bulan Lalu (if any)
    if (data.pelunasan_piutang_bulan_lalu && Number(data.pelunasan_piutang_bulan_lalu) > 0) {
        const amt = Number(data.pelunasan_piutang_bulan_lalu);
        const label = `Pelunasan Piutang ${data.prev_month_label || 'Bulan Lalu'}`;
        pemasukanRows.push({ name: label, amount: amt });
    }

    const pemasukanPcts = reconcilePercentages(pemasukanRows.map(r => r.amount), totalPemasukanFinal);
    pemasukanRows.forEach((row, idx) => {
        const { rowHeight: curH, fittedFontSize } = getFlexibleCellMetrics(row.name, wName, { font: fontBold, fontSize: 9.5, paddingLeft: 8, baseHeight: rowH });
        checkNewPage(curH);
        const percStr = pemasukanPcts[idx].toFixed(2).replace('.', ',') + '%';
        const pemRowBg = idx % 2 === 0 ? '#ebf1de' : '#ffffff';
        drawCell(margin, y, wNo, curH, { bg: pemRowBg, text: `${pemIdx++}`, font: fontBold, fontSize: 9.5, align: 'center' });
        drawCell(margin + wNo, y, wName, curH, { bg: pemRowBg, text: row.name, font: fontBold, fontSize: fittedFontSize, paddingLeft: 8 });
        drawCell(margin + wNo + wName, y, wAmount, curH, { bg: pemRowBg, rpPrefix: true, rpAmount: formatCurrencyForPDF(row.amount), font: fontBold, fontSize: 9.5 });
        drawCell(margin + wNo + wName + wAmount, y, wPerc, curH, { bg: pemRowBg, text: percStr, font: fontBold, fontSize: 9.5, align: 'center' });
        y += curH;
    });

    // 3. PENGELUARAN SECTION
    const isSimpananItem = (name) => {
        const ln = (name || '').toLowerCase();
        return ln.startsWith('kas ') || ln.startsWith('k.s.o.') || ln.includes('simpanan');
    };

    const isPiutangItem = (name) => {
        const ln = (name || '').toLowerCase();
        return ln.startsWith('piutang') || ln.includes('mitra piutang');
    };

    const regularExpenses = [];
    const simpananExpenses = [];
    let detectedPiutangFromBreakdown = null;

    (data.expense_breakdown || []).forEach(ex => {
        if (ex.is_sub_item || ex.is_adjustment) {
            regularExpenses.push(ex);
        } else if (isSimpananItem(ex.category_name)) {
            simpananExpenses.push(ex);
        } else if (isPiutangItem(ex.category_name)) {
            detectedPiutangFromBreakdown = ex;
        } else {
            regularExpenses.push(ex);
        }
    });

    const piutangAmount = (data.piutang_mitra !== undefined && data.piutang_mitra !== null && !isNaN(Number(data.piutang_mitra)))
        ? Number(data.piutang_mitra)
        : (data.total_piutang_mitra !== undefined && data.total_piutang_mitra !== null && !isNaN(Number(data.total_piutang_mitra)))
            ? Number(data.total_piutang_mitra)
            : (detectedPiutangFromBreakdown ? Number(detectedPiutangFromBreakdown.total) : 0);

    const piutangLabel = data.piutang_label || (detectedPiutangFromBreakdown ? detectedPiutangFromBreakdown.category_name : 'PIUTANG');

    const totalPengeluaran = (data.pure_pengeluaran !== undefined && data.pure_pengeluaran !== null)
        ? Number(data.pure_pengeluaran)
        : (regularExpenses.filter(x => !x.is_sub_item).reduce((s, x) => s + (Number(x.total) || 0), 0) + simpananExpenses.reduce((s, x) => s + (Number(x.total) || 0), 0));
    const totalExpPerc = formatPercent(totalPengeluaran, totalPemasukanFinal);

    // Header bar (Red)
    const pengHeaderH = 23.5;
    drawCell(margin, y, wNo + wName, pengHeaderH, {
        bg: '#e60000',
        text: 'PENGELUARAN',
        font: fontBold,
        fontSize: 10.5,
        textColor: '#ffffff',
        paddingLeft: 8
    });
    drawCell(margin + wNo + wName, y, wAmount, pengHeaderH, {
        bg: '#e60000',
        rpPrefix: true,
        rpAmount: formatCurrencyForPDF(totalPengeluaran),
        font: fontBold,
        fontSize: 10.5,
        textColor: '#ffffff'
    });
    drawCell(margin + wNo + wName + wAmount, y, wPerc, pengHeaderH, {
        bg: '#e60000',
        text: totalExpPerc,
        font: fontBold,
        fontSize: 10.5,
        textColor: '#ffffff',
        align: 'center'
    });
    y += pengHeaderH;

    // Subheader
    drawCell(margin, y, wNo, subHeaderH, { bg: '#ffffff', text: 'No', font: fontBold, fontSize: 9.5, align: 'center' });
    drawCell(margin + wNo, y, wName, subHeaderH, { bg: '#ffffff', text: 'Uraian', font: fontBold, fontSize: 9.5, align: 'center' });
    drawCell(margin + wNo + wName, y, wAmount, subHeaderH, { bg: '#ffffff', text: 'Jumlah', font: fontBold, fontSize: 9.5, align: 'center' });
    drawCell(margin + wNo + wName + wAmount, y, wPerc, subHeaderH, { bg: '#ffffff', text: 'Persentase', font: fontBold, fontSize: 9.5, align: 'center' });
    y += subHeaderH;

    // Render regular expenses with 1, 2, 3, 4...
    let expNumberIdx = 0;
    let expSubIdx = 0;
    let expVisualRowIdx = 0;

    regularExpenses.forEach(ex => {
        const isChild = Boolean(ex.is_adjustment || ex.is_sub_item);
        if (!isChild) {
            expNumberIdx++;
            expSubIdx = 0;
        } else {
            expSubIdx++;
        }
        const rowNo = isChild ? '' : String(expNumberIdx);
        const subCode = isChild ? `${expNumberIdx}.${expSubIdx}` : '';
        const amt = Number(ex.total) || 0;
        const percStr = formatPercent(amt, totalPemasukanFinal);
        const prefixText = isChild ? `  ${subCode}   ` : '';
        const rowFont = isChild ? fontRegular : fontBold;
        const rowBg = (expVisualRowIdx++ % 2 === 0) ? '#f2dcdb' : '#ffffff';
        const { rowHeight: curH, fittedFontSize } = getFlexibleCellMetrics(ex.category_name, wName, { font: rowFont, fontSize: 9.5, paddingLeft: 8, baseHeight: rowH, prefixText });
        checkNewPage(curH);

        drawCell(margin, y, wNo, curH, { bg: rowBg, text: rowNo, font: fontBold, fontSize: 9.5, align: 'center' });
        drawCell(margin + wNo, y, wName, curH, { bg: rowBg, text: ex.category_name, prefixText, font: rowFont, fontSize: fittedFontSize, paddingLeft: 8 });
        drawCell(margin + wNo + wName, y, wAmount, curH, { bg: rowBg, rpPrefix: amt > 0, rpAmount: amt > 0 ? formatCurrencyForPDF(amt) : '-', font: rowFont, fontSize: 9.5 });
        drawCell(margin + wNo + wName + wAmount, y, wPerc, curH, { bg: rowBg, text: percStr, font: rowFont, fontSize: 9.5, align: 'center' });
        y += curH;
    });

    // Render Simpanan (if any)
    if (simpananExpenses.length > 0) {
        const totalSimpananAmt = simpananExpenses.reduce((sum, s) => sum + (Number(s.total) || 0), 0);
        const totalSimpananPerc = formatPercent(totalSimpananAmt, totalPemasukanFinal);
        const simpananNo = String(++expNumberIdx);
        const simpananParentBg = (expVisualRowIdx++ % 2 === 0) ? '#f2dcdb' : '#ffffff';

        // Parent Row for Simpanan (Bold, alternating background)
        checkNewPage(rowH);
        drawCell(margin, y, wNo, rowH, { bg: simpananParentBg, text: simpananNo, font: fontBold, fontSize: 9.5, align: 'center' });
        drawCell(margin + wNo, y, wName, rowH, { bg: simpananParentBg, text: 'Total Simpanan', font: fontBold, fontSize: 9.5, paddingLeft: 8 });
        drawCell(margin + wNo + wName, y, wAmount, rowH, { bg: simpananParentBg, rpPrefix: true, rpAmount: formatCurrencyForPDF(totalSimpananAmt), font: fontBold, fontSize: 9.5 });
        drawCell(margin + wNo + wName + wAmount, y, wPerc, rowH, { bg: simpananParentBg, text: totalSimpananPerc, font: fontBold, fontSize: 9.5, align: 'center' });
        y += rowH;

        // Sub-items for Simpanan (same style as sub-kategori, with 7.1, 7.2...)
        simpananExpenses.forEach((sx, sIdx) => {
            const subCode = `${simpananNo}.${sIdx + 1}`;
            const sAmt = Number(sx.total) || 0;
            const sPerc = formatPercent(sAmt, totalPemasukanFinal);

            let sTitle = sx.category_name;
            const customNote = typeof sx.savings_note === 'string' ? sx.savings_note.trim() : '';
            const allocAmt = Number(sx.allocation_amount) || 0;
            const allocDays = Number(sx.allocation_days) || 0;
            if (customNote) {
                const cleanNote = customNote.replace(/^\(\s*|\s*\)$/g, '');
                sTitle = `${sx.category_name} ( ${cleanNote} )`;
            } else if (!sTitle.includes('@')) {
                if (allocAmt > 0 && allocDays > 0) {
                    sTitle = `${sx.category_name} ( ${formatCurrencyForPDF(allocAmt)} @ ${allocDays} Hari )`;
                } else if (allocAmt > 0) {
                    sTitle = `${sx.category_name} ( ${formatCurrencyForPDF(allocAmt)} )`;
                } else if (allocDays > 0) {
                    sTitle = `${sx.category_name} ( ${allocDays} Hari )`;
                }
            }

            const prefixText = `  ${subCode}   `;
            const { rowHeight: curH, fittedFontSize } = getFlexibleCellMetrics(sTitle, wName, { font: fontRegular, fontSize: 9.5, paddingLeft: 8, baseHeight: rowH, prefixText });
            checkNewPage(curH);

            const subRowBg = (expVisualRowIdx++ % 2 === 0) ? '#f2dcdb' : '#ffffff';
            drawCell(margin, y, wNo, curH, { bg: subRowBg, text: '', font: fontRegular, fontSize: 9.5, align: 'center' });
            drawCell(margin + wNo, y, wName, curH, { bg: subRowBg, text: sTitle, prefixText, font: fontRegular, fontSize: fittedFontSize, paddingLeft: 8 });
            drawCell(margin + wNo + wName, y, wAmount, curH, { bg: subRowBg, rpPrefix: sAmt > 0, rpAmount: sAmt > 0 ? formatCurrencyForPDF(sAmt) : '-', font: fontRegular, fontSize: 9.5 });
            drawCell(margin + wNo + wName + wAmount, y, wPerc, curH, { bg: subRowBg, text: sPerc, font: fontRegular, fontSize: 9.5, align: 'center' });
            y += curH;
        });
    }

    // 4. RINGKASAN SECTION
    const refundPenjualanAmount = Number(data.refund_penjualan) || 0;
    const refundPenjualanDeduction =
        data.refund_penjualan_deduction !== undefined && data.refund_penjualan_deduction !== null
            ? Number(data.refund_penjualan_deduction)
            : refundPenjualanAmount;
    const ringkasanH = 21.5;
    const ringkasanRowCount = 3 + (piutangAmount > 0 ? 1 : 0) + (refundPenjualanAmount > 0 ? 1 : 0);
    checkNewPage(ringkasanH + rowH * ringkasanRowCount + 10);

    drawCell(margin, y, contentWidth, ringkasanH, {
        bg: '#356296',
        text: 'RINGKASAN',
        font: fontBold,
        fontSize: 10.5,
        textColor: '#ffffff',
        paddingLeft: 8
    });
    y += ringkasanH;

    // Row 1: PEMASUKAN (#c7f7c4)
    drawCell(margin, y, wNo + wName, rowH, { bg: '#c7f7c4', text: 'PEMASUKAN', font: fontBold, fontSize: 9.5, paddingLeft: 8 });
    drawCell(margin + wNo + wName, y, wAmount, rowH, { bg: '#c7f7c4', rpPrefix: true, rpAmount: formatCurrencyForPDF(totalPemasukanFinal), font: fontBold, fontSize: 9.5 });
    drawCell(margin + wNo + wName + wAmount, y, wPerc, rowH, { bg: '#c7f7c4', text: '100%', font: fontBold, fontSize: 9.5, align: 'center' });
    y += rowH;

    // Row 2: PENGELUARAN (#fcdad7)
    drawCell(margin, y, wNo + wName, rowH, { bg: '#fcdad7', text: 'PENGELUARAN', font: fontBold, fontSize: 9.5, paddingLeft: 8 });
    drawCell(margin + wNo + wName, y, wAmount, rowH, { bg: '#fcdad7', rpPrefix: true, rpAmount: formatCurrencyForPDF(totalPengeluaran), font: fontBold, fontSize: 9.5 });
    drawCell(margin + wNo + wName + wAmount, y, wPerc, rowH, { bg: '#fcdad7', text: totalExpPerc, font: fontBold, fontSize: 9.5, align: 'center' });
    y += rowH;

    // Row: PIUTANG (#fff2cc)
    if (piutangAmount > 0) {
        const piutangPerc = formatPercent(piutangAmount, totalPemasukanFinal);
        drawCell(margin, y, wNo + wName, rowH, { bg: '#fff2cc', text: piutangLabel, font: fontBold, fontSize: 9.5, paddingLeft: 8 });
        drawCell(margin + wNo + wName, y, wAmount, rowH, { bg: '#fff2cc', rpPrefix: true, rpAmount: formatCurrencyForPDF(piutangAmount), font: fontBold, fontSize: 9.5 });
        drawCell(margin + wNo + wName + wAmount, y, wPerc, rowH, { bg: '#fff2cc', text: piutangPerc, font: fontBold, fontSize: 9.5, align: 'center' });
        y += rowH;
    }

    // Row: REFUND PENJUALAN (#fce4d6) - ditampilkan jika ada pemutihan piutang
    if (refundPenjualanAmount > 0) {
        const refundPerc = formatPercent(refundPenjualanAmount, totalPemasukanFinal);
        drawCell(margin, y, wNo + wName, rowH, { bg: '#fce4d6', text: 'REFUND PENJUALAN', font: fontBold, fontSize: 9.5, paddingLeft: 8 });
        drawCell(margin + wNo + wName, y, wAmount, rowH, { bg: '#fce4d6', rpPrefix: true, rpAmount: formatCurrencyForPDF(refundPenjualanAmount), font: fontBold, fontSize: 9.5 });
        drawCell(margin + wNo + wName + wAmount, y, wPerc, rowH, { bg: '#fce4d6', text: refundPerc, font: fontBold, fontSize: 9.5, align: 'center' });
        y += rowH;
    }

    // Row 3: PROFIT/SELISIH (#d9e2f3)
    const totalProfitAmount = (data.profit !== undefined && data.profit !== null && !isNaN(Number(data.profit)))
        ? Number(data.profit)
        : (totalPemasukanFinal - totalPengeluaran - piutangAmount - refundPenjualanDeduction);
    const profitPerc = formatPercent(totalProfitAmount, totalPemasukanFinal);

    drawCell(margin, y, wNo + wName, rowH, { bg: '#d9e2f3', text: 'PROFIT/SELISIH', font: fontBold, fontSize: 9.5, paddingLeft: 8 });
    drawCell(margin + wNo + wName, y, wAmount, rowH, { bg: '#d9e2f3', rpPrefix: true, rpAmount: formatCurrencyForPDF(totalProfitAmount), font: fontBold, fontSize: 9.5 });
    drawCell(margin + wNo + wName + wAmount, y, wPerc, rowH, { bg: '#d9e2f3', text: profitPerc, font: fontBold, fontSize: 9.5, align: 'center' });
    y += rowH;

    // 5. BAGI HASIL SECTION (if exists)
    if (data.bagi_hasil && data.bagi_hasil.length > 0) {
        checkNewPage(21.5 + rowH * 2 + 10);

        drawCell(margin, y, contentWidth, 21.5, {
            bg: '#356296',
            text: 'BAGI HASIL',
            font: fontBold,
            fontSize: 10.5,
            textColor: '#ffffff',
            paddingLeft: 8
        });
        y += 21.5;

        data.bagi_hasil.forEach(bh => {
            checkNewPage(rowH);
            const bhTitle = bh.title || bh.name || 'Partner';
            const bhAmt = Number(bh.amount) || 0;
            const bhPerc = bh.percentage !== undefined ? `${bh.percentage}%` : '';

            drawCell(margin, y, wNo + wName, rowH, { bg: '#ffffff', text: bhTitle, font: fontBold, fontSize: 9.5, paddingLeft: 8 });
            drawCell(margin + wNo + wName, y, wAmount, rowH, { bg: '#ffffff', rpPrefix: true, rpAmount: formatCurrencyForPDF(bhAmt), font: fontBold, fontSize: 9.5 });
            drawCell(margin + wNo + wName + wAmount, y, wPerc, rowH, { bg: '#ffffff', text: bhPerc, font: fontBold, fontSize: 9.5, align: 'center' });
            y += rowH;

            if (bh.subItems && bh.subItems.length > 0) {
                const activeSubs = bh.subItems.filter(sh => sh.is_active === undefined || sh.is_active === true || sh.is_active === 'true' || sh.is_active === 1);
                activeSubs.forEach(sh => {
                    checkNewPage(rowH);
                    const sAmt = Number(sh.amount) || (Number(sh.percentage) > 0 ? Math.round((bhAmt * Number(sh.percentage)) / 100) : 0);
                    const sSubsidi = Number(sh.subsidi) || 0;
                    const sPerc = sh.percentage !== undefined && sh.percentage !== '' ? `${sh.percentage}%` : '';

                    drawCell(margin, y, wNo + wName, rowH, { bg: '#faebe5', text: `    — ${sh.title}`, font: fontRegular, fontSize: 9, paddingLeft: 8 });
                    drawCell(margin + wNo + wName, y, wAmount, rowH, { bg: '#faebe5', rpPrefix: true, rpAmount: formatCurrencyForPDF(sAmt), font: fontRegular, fontSize: 9 });
                    drawCell(margin + wNo + wName + wAmount, y, wPerc, rowH, { bg: '#faebe5', text: sPerc, font: fontRegular, fontSize: 9, align: 'center' });
                    y += rowH;

                    if (sSubsidi > 0) {
                        checkNewPage(rowH * 2);
                        drawCell(margin, y, wNo + wName, rowH, { bg: '#faebe5', text: `        SUB.`, font: fontBold, fontSize: 9, paddingLeft: 8 });
                        drawCell(margin + wNo + wName, y, wAmount, rowH, { bg: '#faebe5', rpPrefix: true, rpAmount: formatCurrencyForPDF(sSubsidi), font: fontBold, fontSize: 9 });
                        drawCell(margin + wNo + wName + wAmount, y, wPerc, rowH, { bg: '#faebe5', text: '', font: fontRegular, fontSize: 9, align: 'center' });
                        y += rowH;

                        drawCell(margin, y, wNo + wName, rowH, { bg: '#ffff00', text: `        TOTAL`, font: fontBold, fontSize: 9, paddingLeft: 8 });
                        drawCell(margin + wNo + wName, y, wAmount, rowH, { bg: '#ffff00', rpPrefix: true, rpAmount: formatCurrencyForPDF(sAmt + sSubsidi), font: fontBold, fontSize: 9 });
                        drawCell(margin + wNo + wName + wAmount, y, wPerc, rowH, { bg: '#ffff00', text: '', font: fontBold, fontSize: 9, align: 'center' });
                        y += rowH;
                    }
                });
            }
        });
    }

    // 6. NILAI STOK SECTION
    const stokH = 21.5;
    checkNewPage(stokH + rowH * 3 + 10);

    drawCell(margin, y, contentWidth, stokH, {
        bg: '#5c4777',
        text: 'NILAI STOK',
        font: fontBold,
        fontSize: 10.5,
        textColor: '#ffffff',
        paddingLeft: 8
    });
    y += stokH;

    // Nilai Stok Awal
    drawCell(margin, y, wNo + wName, rowH, { bg: '#ffffff', text: 'Nilai Stok Awal', font: fontRegular, fontSize: 9.5, paddingLeft: 8 });
    drawCell(margin + wNo + wName, y, wAmount + wPerc, rowH, { bg: '#ffffff', rpPrefix: data.stok_awal ? true : false, rpAmount: data.stok_awal ? formatCurrencyForPDF(data.stok_awal) : '-', font: fontRegular, fontSize: 9.5 });
    y += rowH;

    // Nilai Stok Akhir
    drawCell(margin, y, wNo + wName, rowH, { bg: '#ffffff', text: 'Nilai Stok Akhir', font: fontRegular, fontSize: 9.5, paddingLeft: 8 });
    drawCell(margin + wNo + wName, y, wAmount + wPerc, rowH, { bg: '#ffffff', rpPrefix: data.stok_akhir ? true : false, rpAmount: data.stok_akhir ? formatCurrencyForPDF(data.stok_akhir) : '-', font: fontRegular, fontSize: 9.5 });
    y += rowH;

    // Selisih Nilai Stok
    const stokAwalNum = parseFloat(data.stok_awal) || 0;
    const stokAkhirNum = parseFloat(data.stok_akhir) || 0;
    const hasStokData = Boolean(
        (data.stok_awal !== null && data.stok_awal !== undefined && data.stok_awal !== '') ||
        (data.stok_akhir !== null && data.stok_akhir !== undefined && data.stok_akhir !== '')
    );
    const selisihStok = stokAkhirNum - stokAwalNum;

    drawCell(margin, y, wNo + wName, rowH, { bg: '#ffffff', text: 'Selisih Nilai Stok', font: fontRegular, fontSize: 9.5, paddingLeft: 8 });
    drawCell(margin + wNo + wName, y, wAmount + wPerc, rowH, { 
        bg: '#ffffff', 
        rpPrefix: hasStokData, 
        rpAmount: hasStokData ? formatCurrencyForPDF(selisihStok) : '-', 
        font: fontRegular, 
        fontSize: 9.5 
    });
    y += rowH;

    // ==========================================
    // HALAMAN 2: GRAFIK LINGKARAN KEUANGAN (PEMASUKAN & PENGELUARAN DALAM 1 HALAMAN)
    // ==========================================
    doc.addPage();
    const pMargin = 25;
    const pContentWidth = pageWidth - 2 * pMargin; // 545.28 pt
    let yP2 = 25;

    // Header Banner Page 2 (Square / Flat borders, no rounded)
    const headerP2Height = 34;
    doc.rect(pMargin, yP2, pContentWidth, headerP2Height).fillColor('#0a1c58').fill();
    doc.rect(pMargin, yP2, pContentWidth, headerP2Height).lineWidth(0.5).strokeColor('#000000').stroke();

    doc.font(fontBold).fontSize(10).fillColor('#ffff00');
    doc.text('GRAFIK & DIAGRAM KEUANGAN (PEMASUKAN & PENGELUARAN)', pMargin, yP2 + 6, { width: pContentWidth, align: 'center' });
    doc.fontSize(11).text(branchLabel.toUpperCase(), pMargin, yP2 + 19, { width: pContentWidth, align: 'center' });

    doc.font(fontBold).fontSize(9).fillColor('#ffff00');
    doc.text(dateLabel, pMargin + pContentWidth - 150, yP2 + 6, { width: 140, align: 'right' });
    doc.text(openDaysLabel, pMargin + pContentWidth - 150, yP2 + 19, { width: 140, align: 'right' });

    yP2 += headerP2Height + 8;

    // Dimensions for 2 stacked cards on 1 single page
    const cardHeight = 358;
    const headerStripHeight = 22;
    const chartImgHeight = cardHeight - headerStripHeight;

    const SVG_CHART_WIDTH = 2400;
    const SVG_CHART_HEIGHT = Math.round(SVG_CHART_WIDTH * (chartImgHeight / pContentWidth));

    // Helper: Draw Full Circular Pie Chart with integrated in-slice labels and leader lines (Always Centered, Ultra Sharp, 100% Circular)
    const generatePiePNG = async (items, totalVal, width = SVG_CHART_WIDTH, height = SVG_CHART_HEIGHT) => {
        const validItems = items.filter(d => d.amount > 0);
        const sum = validItems.reduce((acc, cur) => acc + cur.amount, 0);

        const escapeXml = (str) => String(str || '')
            .replace(/&/g, '&amp;')
            .replace(/</g, '&lt;')
            .replace(/>/g, '&gt;')
            .replace(/"/g, '&quot;')
            .replace(/'/g, '&apos;');

        const cx = width / 2;
        const cy = height / 2;
        const r = 495;

        if (validItems.length === 0 || sum === 0) {
            const svg = `<svg width="${width}" height="${height}" viewBox="0 0 ${width} ${height}" xmlns="http://www.w3.org/2000/svg">
                <rect width="100%" height="100%" fill="#ffffff" />
                <circle cx="${cx}" cy="${cy}" r="${r}" fill="#f3f4f6" stroke="#e5e7eb" stroke-width="4" />
                <text x="${cx}" y="${cy + 14}" fill="#9ca3af" font-family="Arial, Helvetica, sans-serif" font-size="38" text-anchor="middle">Tidak ada data transaksi</text>
            </svg>`;
            return await sharp(Buffer.from(svg)).png().toBuffer();
        }

        if (validItems.length === 1) {
            const it = validItems[0];
            const amtStr = 'Rp ' + new Intl.NumberFormat('id-ID').format(it.amount);
            const svg = `<svg width="${width}" height="${height}" viewBox="0 0 ${width} ${height}" xmlns="http://www.w3.org/2000/svg">
                <rect width="100%" height="100%" fill="#ffffff" />
                <circle cx="${cx}" cy="${cy}" r="${r}" fill="${it.color}" stroke="#ffffff" stroke-width="4" />
                <text x="${cx}" y="${cy - 48}" fill="#ffffff" font-family="Arial, Helvetica, sans-serif" font-weight="bold" font-size="46" text-anchor="middle" style="paint-order: stroke; stroke: rgba(0,0,0,0.35); stroke-width: 3.5px;">${escapeXml(it.name)}</text>
                <text x="${cx}" y="${cy + 18}" fill="#ffffff" font-family="Arial, Helvetica, sans-serif" font-weight="bold" font-size="60" text-anchor="middle" style="paint-order: stroke; stroke: rgba(0,0,0,0.35); stroke-width: 3.5px;">100%</text>
                <text x="${cx}" y="${cy + 76}" fill="#ffffff" font-family="Arial, Helvetica, sans-serif" font-size="38" text-anchor="middle" style="paint-order: stroke; stroke: rgba(0,0,0,0.35); stroke-width: 3.5px;">${amtStr}</text>
            </svg>`;
            return await sharp(Buffer.from(svg)).png().toBuffer();
        }

        // Minimum visual angle for tiny slices (e.g. 0.05%) so they are never swallowed by borders
        const MIN_SLICE_RADIAN = 0.035; // ~2 degrees visual minimum (~21px arc at r=520)
        let availableAngle = 2 * Math.PI;
        let largeItemsSum = 0;
        const prepped = [];

        // Count how many small slices there are
        const smallCount = validItems.filter(it => (it.amount / sum) * (2 * Math.PI) < MIN_SLICE_RADIAN).length;
        const effectiveMinRadian = (smallCount * MIN_SLICE_RADIAN > 2 * Math.PI * 0.2)
            ? (2 * Math.PI * 0.2) / (smallCount || 1)
            : MIN_SLICE_RADIAN;

        const reconciledPcts = reconcilePercentages(validItems.map(it => it.amount), sum);
        validItems.forEach((item, idx) => {
            const rawAngle = (item.amount / sum) * (2 * Math.PI);
            const pct = reconciledPcts[idx];
            if (rawAngle < effectiveMinRadian) {
                availableAngle -= effectiveMinRadian;
                prepped.push({ item, pct, isMin: true, visualAngle: effectiveMinRadian });
            } else {
                largeItemsSum += item.amount;
                prepped.push({ item, pct, isMin: false });
            }
        });

        // Scale large slices proportionally
        prepped.forEach(p => {
            if (!p.isMin) {
                p.visualAngle = largeItemsSum > 0
                    ? (p.item.amount / largeItemsSum) * availableAngle
                    : (2 * Math.PI) / prepped.length;
            }
        });

        let currentAngle = -Math.PI / 2;
        const tempItems = [];
        prepped.forEach(({ item, pct, visualAngle }) => {
            const midAngle = currentAngle + visualAngle / 2;
            const isCallout = pct < 25;
            const isRight = Math.cos(midAngle) >= 0;
            tempItems.push({ item, sliceAngle: visualAngle, midAngle, pct, isCallout, isRight });
            currentAngle += visualAngle;
        });

        let paths = '';
        const inSliceLabels = [];
        const inSlicePercentagesOnly = [];
        const calloutItems = [];
        currentAngle = -Math.PI / 2;

        tempItems.forEach(({ item, sliceAngle, midAngle, pct, isCallout, isRight }) => {
            const endAngle = currentAngle + sliceAngle;
            const x1 = cx + r * Math.cos(currentAngle);
            const y1 = cy + r * Math.sin(currentAngle);
            const x2 = cx + r * Math.cos(endAngle);
            const y2 = cy + r * Math.sin(endAngle);
            const largeArc = sliceAngle > Math.PI ? 1 : 0;

            paths += `<path d="M ${cx.toFixed(1)} ${cy.toFixed(1)} L ${x1.toFixed(1)} ${y1.toFixed(1)} A ${r} ${r} 0 ${largeArc} 1 ${x2.toFixed(1)} ${y2.toFixed(1)} Z" fill="${item.color}" stroke="#ffffff" stroke-width="2" stroke-linejoin="round" />\n`;

            const pctStr = pct.toFixed(2).replace('.', ',') + '%';
            const amtStr = 'Rp ' + new Intl.NumberFormat('id-ID').format(item.amount);

            if (!isCallout) {
                const inR = pct > 50 ? r * 0.44 : r * 0.55;
                const tx = cx + inR * Math.cos(midAngle);
                const ty = cy + inR * Math.sin(midAngle);
                inSliceLabels.push({
                    name: item.name,
                    amtStr,
                    pctStr,
                    tx,
                    ty,
                    pct
                });
            } else {
                const elbowX = isRight ? cx + r + 32 : cx - r - 32;
                const endX = isRight ? elbowX + 28 : elbowX - 28;
                const textX = isRight ? endX + 12 : endX - 12;
                const maxLabelWidth = isRight ? (width - 28 - textX) : (textX - 28);

                let cleanName = String(item.name || '')
                    .replace(/\(\s*Grab,\s*Go\s*Food,\s*Dll\s*\)/i, '(Grab/GoFood/dll)')
                    .replace(/\s+/g, ' ')
                    .trim();

                let titleLines = [cleanName];
                const estSingleWidth = doc.font(fontBold).fontSize(42).widthOfString(cleanName) * 1.12;
                const parenIdx = cleanName.indexOf('(');
                if (parenIdx > 2 && (estSingleWidth > maxLabelWidth * 0.88 || cleanName.length > 18)) {
                    const beforeParen = cleanName.slice(0, parenIdx).trim();
                    const parenPart = cleanName.slice(parenIdx).trim();
                    if (beforeParen && parenPart) {
                        titleLines = [beforeParen, parenPart];
                    }
                } else if (estSingleWidth > maxLabelWidth || cleanName.length > 21) {
                    const words = cleanName.split(' ');
                    if (words.length >= 2) {
                        let bestSplit = 1;
                        let bestDiff = Infinity;
                        for (let i = 1; i < words.length; i++) {
                            const l1 = words.slice(0, i).join(' ');
                            const l2 = words.slice(i).join(' ');
                            const diff = Math.abs(l1.length - l2.length);
                            if (diff < bestDiff) {
                                bestDiff = diff;
                                bestSplit = i;
                            }
                        }
                        titleLines = [words.slice(0, bestSplit).join(' '), words.slice(bestSplit).join(' ')];
                    }
                }

                const isTwoLineTitle = titleLines.length > 1;
                calloutItems.push({
                    item,
                    pct,
                    pctStr,
                    amtStr,
                    midAngle,
                    x_edge: cx + r * Math.cos(midAngle),
                    y_edge: cy + r * Math.sin(midAngle),
                    isRight,
                    titleLines,
                    topExtent: isTwoLineTitle ? 98 : 56,
                    bottomExtent: isTwoLineTitle ? 56 : 52,
                    initialY: cy + (r + 60) * Math.sin(midAngle)
                });

                if (pct >= 1.5) {
                    const textR = pct > 8 ? r * 0.68 : r * 0.77;
                    const tx = cx + textR * Math.cos(midAngle);
                    const ty = cy + textR * Math.sin(midAngle);
                    const fSize = pct > 10 ? 38 : (pct > 5 ? 34 : (pct >= 3.5 ? 28 : 24));
                    inSlicePercentagesOnly.push({
                        pctStr,
                        tx,
                        ty,
                        fSize
                    });
                }
            }

            currentAngle = endAngle;
        });

        const lefts = calloutItems.filter(d => !d.isRight).sort((a, b) => a.initialY - b.initialY);
        const rights = calloutItems.filter(d => d.isRight).sort((a, b) => a.initialY - b.initialY);

        function relax(list) {
            if (list.length === 0) return;
            const minAllowedTop = 28;
            const maxAllowedBottom = height - 28;
            let totalNeeded = 0;
            for (let i = 0; i < list.length; i++) {
                totalNeeded += list[i].topExtent + list[i].bottomExtent;
            }
            const availSpan = maxAllowedBottom - minAllowedTop;
            const extraPadding = list.length > 1
                ? Math.min(18, Math.max(4, (availSpan - totalNeeded) / (list.length - 1)))
                : 14;
            const scaleFactor = totalNeeded > availSpan ? (availSpan / totalNeeded) : 1;

            const pairGap = (idxA, idxB) => ((list[idxA].bottomExtent + list[idxB].topExtent) * scaleFactor) + extraPadding;

            const firstMinY = minAllowedTop + list[0].topExtent * scaleFactor;
            const lastMaxY = maxAllowedBottom - list[list.length - 1].bottomExtent * scaleFactor;

            if (list[0].initialY < firstMinY) list[0].initialY = firstMinY;
            for (let i = 1; i < list.length; i++) {
                const reqY = list[i - 1].initialY + pairGap(i - 1, i);
                if (list[i].initialY < reqY) {
                    list[i].initialY = reqY;
                }
            }
            if (list[list.length - 1].initialY > lastMaxY) {
                list[list.length - 1].initialY = lastMaxY;
                for (let i = list.length - 2; i >= 0; i--) {
                    const maxY = list[i + 1].initialY - pairGap(i, i + 1);
                    if (list[i].initialY > maxY) {
                        list[i].initialY = maxY;
                    }
                }
            }
            if (list[0].initialY < firstMinY) {
                list[0].initialY = firstMinY;
                for (let i = 1; i < list.length; i++) {
                    const reqY = list[i - 1].initialY + pairGap(i - 1, i);
                    if (list[i].initialY < reqY) {
                        list[i].initialY = reqY;
                    }
                }
            }
        }

        relax(lefts);
        relax(rights);

        let inSliceSvg = '';
        inSliceLabels.forEach(d => {
            const maxInSliceWidth = r * 0.9;
            const estInWidth = doc.font(fontBold).fontSize(48).widthOfString(String(d.name || '')) * 1.06;
            const inNameSize = estInWidth > maxInSliceWidth
                ? Math.max(30, Math.floor((maxInSliceWidth / estInWidth) * 48))
                : 48;
            inSliceSvg += `
                <text x="${d.tx.toFixed(1)}" y="${(d.ty - 50).toFixed(1)}" fill="#ffffff" font-family="Arial, Helvetica, sans-serif" font-weight="bold" font-size="${inNameSize}" text-anchor="middle" style="paint-order: stroke; stroke: rgba(0,0,0,0.35); stroke-width: 3.5px;">${escapeXml(d.name)}</text>
                <text x="${d.tx.toFixed(1)}" y="${(d.ty + 18).toFixed(1)}" fill="#ffffff" font-family="Arial, Helvetica, sans-serif" font-weight="bold" font-size="60" text-anchor="middle" style="paint-order: stroke; stroke: rgba(0,0,0,0.35); stroke-width: 3.5px;">${d.pctStr}</text>
                <text x="${d.tx.toFixed(1)}" y="${(d.ty + 78).toFixed(1)}" fill="#ffffff" font-family="Arial, Helvetica, sans-serif" font-size="42" text-anchor="middle" style="paint-order: stroke; stroke: rgba(0,0,0,0.35); stroke-width: 3.5px;">${d.amtStr}</text>
            `;
        });

        inSlicePercentagesOnly.forEach(d => {
            inSliceSvg += `
                <text x="${d.tx.toFixed(1)}" y="${(d.ty + d.fSize * 0.35).toFixed(1)}" fill="#ffffff" font-family="Arial, Helvetica, sans-serif" font-weight="bold" font-size="${d.fSize}" text-anchor="middle" style="paint-order: stroke; stroke: rgba(0,0,0,0.5); stroke-width: 3px;">${d.pctStr}</text>
            `;
        });

        let calloutsSvg = '';
        [...lefts, ...rights].forEach(d => {
            const yFinal = d.initialY;
            const isR = d.isRight;
            const elbowX = isR ? cx + r + 32 : cx - r - 32;
            const endX = isR ? elbowX + 28 : elbowX - 28;
            const textAnchor = isR ? 'start' : 'end';
            const textX = isR ? endX + 12 : endX - 12;
            const maxLabelWidth = isR ? (width - 28 - textX) : (textX - 28);

            const titleLines = d.titleLines || [d.item.name];
            const baseTitleSize = titleLines.length > 1 ? 40 : 42;
            const longestTitleLine = titleLines.reduce((a, b) => (a.length >= b.length ? a : b), '');
            const estTitleWidth = doc.font(fontBold).fontSize(baseTitleSize).widthOfString(longestTitleLine) * 1.12;
            const titleFontSize = estTitleWidth > maxLabelWidth
                ? Math.max(26, Math.floor((maxLabelWidth / estTitleWidth) * baseTitleSize))
                : baseTitleSize;

            const baseSubSize = 36;
            const rawSubText = `${d.amtStr} (${d.pctStr})`;
            const estSubWidth = doc.font(fontBold).fontSize(baseSubSize).widthOfString(rawSubText) * 1.12;
            const subFontSize = estSubWidth > maxLabelWidth
                ? Math.max(24, Math.floor((maxLabelWidth / estSubWidth) * baseSubSize))
                : baseSubSize;

            let titleSvg = '';
            if (titleLines.length > 1) {
                titleSvg = `
                    <text x="${textX.toFixed(1)}" y="${(yFinal - 54).toFixed(1)}" fill="#111827" font-family="Arial, Helvetica, sans-serif" font-weight="bold" font-size="${titleFontSize}" text-anchor="${textAnchor}">${escapeXml(titleLines[0])}</text>
                    <text x="${textX.toFixed(1)}" y="${(yFinal - 8).toFixed(1)}" fill="#111827" font-family="Arial, Helvetica, sans-serif" font-weight="bold" font-size="${titleFontSize}" text-anchor="${textAnchor}">${escapeXml(titleLines[1])}</text>
                `;
            } else {
                titleSvg = `
                    <text x="${textX.toFixed(1)}" y="${(yFinal - 14).toFixed(1)}" fill="#111827" font-family="Arial, Helvetica, sans-serif" font-weight="bold" font-size="${titleFontSize}" text-anchor="${textAnchor}">${escapeXml(titleLines[0])}</text>
                `;
            }

            const subY = titleLines.length > 1 ? (yFinal + 38) : (yFinal + 36);

            calloutsSvg += `
                <polyline points="${d.x_edge.toFixed(1)},${d.y_edge.toFixed(1)} ${elbowX.toFixed(1)},${yFinal.toFixed(1)} ${endX.toFixed(1)},${yFinal.toFixed(1)}" fill="none" stroke="${d.item.color}" stroke-width="4.5" />
                <circle cx="${d.x_edge.toFixed(1)}" cy="${d.y_edge.toFixed(1)}" r="9" fill="${d.item.color}" stroke="#ffffff" stroke-width="2" />
                ${titleSvg}
                <text x="${textX.toFixed(1)}" y="${subY.toFixed(1)}" fill="#4b5563" font-family="Arial, Helvetica, sans-serif" font-size="${subFontSize}" text-anchor="${textAnchor}">${d.amtStr} <tspan font-weight="bold" fill="${d.item.color}">(${d.pctStr})</tspan></text>
            `;
        });

        const svg = `<svg width="${width}" height="${height}" viewBox="0 0 ${width} ${height}" xmlns="http://www.w3.org/2000/svg">
            <rect width="100%" height="100%" fill="#ffffff" />
            ${paths}
            ${inSliceSvg}
            ${calloutsSvg}
        </svg>`;

        return await sharp(Buffer.from(svg)).png().toBuffer();
    };

    // Color palettes
    const incomeColors = ['#059669', '#2563eb', '#d97706', '#7c3aed', '#0891b2', '#dc2626', '#db2777', '#4b5563', '#65a30d', '#4f46e5'];
    const expenseColors = ['#2563eb', '#059669', '#d97706', '#dc2626', '#7c3aed', '#db2777', '#4b5563', '#0891b2', '#ea580c', '#65a30d'];

    // Prepare Pemasukan Items
    const pemChartItems = [];
    if (salesChannelsList.length === 0) {
        if (totalOmzetNet > 0) {
            pemChartItems.push({ name: 'Omzet Penjualan', amount: totalOmzetNet });
        }
    } else {
        salesChannelsList.forEach(sc => {
            let scName = (sc.name || sc.channel_name || '').trim();
            scName = scName.replace(/^(omzet|omset)\s+/i, '');
            const amt = Number(sc.amount) || 0;
            if (amt > 0) pemChartItems.push({ name: scName, amount: amt });
        });
        const unallocatedOmzet = totalOmzetNet - totalSalesChannels;
        if (unallocatedOmzet >= 1) {
            pemChartItems.push({ name: 'Omzet Belum Teralokasi Channel', amount: unallocatedOmzet });
        }
    }

    otherIncomes.forEach(it => {
        const amt = Number(it.total) || 0;
        if (amt > 0) {
            const displayName = (it.category_name || '').toLowerCase().includes('lain')
                ? 'Pendapatan Lain-lain'
                : it.category_name;
            pemChartItems.push({ name: displayName, amount: amt });
        }
    });

    if (data.pelunasan_piutang_bulan_lalu && Number(data.pelunasan_piutang_bulan_lalu) > 0) {
        pemChartItems.push({
            name: `Pelunasan Piutang ${data.prev_month_label || 'Bulan Lalu'}`,
            amount: Number(data.pelunasan_piutang_bulan_lalu)
        });
    }

    pemChartItems.sort((a, b) => b.amount - a.amount);
    pemChartItems.forEach((it, idx) => {
        it.color = incomeColors[idx % incomeColors.length];
    });

    // Prepare Pengeluaran Items
    const expChartItems = [];
    regularExpenses.forEach(ex => {
        if (ex.is_adjustment || ex.is_sub_item) return;
        const amt = Number(ex.total) || 0;
        if (amt > 0) expChartItems.push({ name: ex.category_name, amount: amt });
    });

    if (simpananExpenses.length > 0) {
        const totalSimpananAmt = simpananExpenses.reduce((sum, s) => sum + (Number(s.total) || 0), 0);
        if (totalSimpananAmt > 0) {
            expChartItems.push({ name: 'Total Simpanan', amount: totalSimpananAmt });
        }
    }

    expChartItems.sort((a, b) => b.amount - a.amount);
    expChartItems.forEach((it, idx) => {
        it.color = expenseColors[idx % expenseColors.length];
    });

    // --- KARTU 1: PEMASUKAN ---
    doc.save();
    doc.rect(pMargin, yP2, pContentWidth, cardHeight).fillColor('#ffffff').fill();
    doc.rect(pMargin, yP2, pContentWidth, cardHeight).lineWidth(0.75).strokeColor('#e5e7eb').stroke();
    doc.rect(pMargin, yP2, pContentWidth, headerStripHeight).fillColor('#257942').fill();
    doc.rect(pMargin, yP2, pContentWidth, headerStripHeight).lineWidth(0.5).strokeColor('#15803d').stroke();
    doc.restore();

    doc.font(fontBold).fontSize(9).fillColor('#ffffff');
    doc.text('GRAFIK LINGKARAN PEMASUKAN', pMargin + 10, yP2 + 6, { lineBreak: false });
    doc.text(`TOTAL: Rp ${formatCurrencyForPDF(totalPemasukanFinal)}  (100%)`, pMargin, yP2 + 6, { width: pContentWidth - 10, align: 'right', lineBreak: false });

    // Pie chart Pemasukan
    const pemChartPng = await generatePiePNG(pemChartItems, totalPemasukanFinal);
    doc.image(pemChartPng, pMargin, yP2 + headerStripHeight, { fit: [pContentWidth, chartImgHeight], align: 'center', valign: 'center' });

    yP2 += cardHeight + 8;

    // --- KARTU 2: PENGELUARAN ---
    doc.save();
    doc.rect(pMargin, yP2, pContentWidth, cardHeight).fillColor('#ffffff').fill();
    doc.rect(pMargin, yP2, pContentWidth, cardHeight).lineWidth(0.75).strokeColor('#e5e7eb').stroke();
    doc.rect(pMargin, yP2, pContentWidth, headerStripHeight).fillColor('#dc2626').fill();
    doc.rect(pMargin, yP2, pContentWidth, headerStripHeight).lineWidth(0.5).strokeColor('#b91c1c').stroke();
    doc.restore();

    doc.font(fontBold).fontSize(9).fillColor('#ffffff');
    doc.text('GRAFIK LINGKARAN PENGELUARAN', pMargin + 10, yP2 + 6, { lineBreak: false });
    doc.text(`TOTAL: Rp ${formatCurrencyForPDF(totalPengeluaran)}  (${totalExpPerc})`, pMargin, yP2 + 6, { width: pContentWidth - 10, align: 'right', lineBreak: false });

    // Pie chart Pengeluaran
    const expChartPng = await generatePiePNG(expChartItems, totalPengeluaran);
    doc.image(expChartPng, pMargin, yP2 + headerStripHeight, { fit: [pContentWidth, chartImgHeight], align: 'center', valign: 'center' });

    yP2 += cardHeight + 6;

    doc.end();

    return new Promise((resolve, reject) => {
        writeStream.on('finish', () => resolve(filepath));
        writeStream.on('error', reject);
        doc.on('error', reject);
    });
}

async function exportBagiHasilToPDF(report, filename, branchName, selectedMonthDate) {
    const filepath = path.join(EXPORTS_DIR, filename);
    const doc = new PDFDocument({ margin: 50, size: 'A4' });
    const writeStream = fs.createWriteStream(filepath);
    doc.pipe(writeStream);

    const pageWidth = doc.page.width;
    const margin = 50;
    const contentWidth = pageWidth - 2 * margin;
    let y = margin;

    let fontBold = 'Helvetica-Bold';
    let fontRegular = 'Helvetica';
    const arialRegPath = path.join(__dirname, 'fonts', 'Arial.ttf');
    const arialBoldPath = path.join(__dirname, 'fonts', 'Arial-Bold.ttf');
    if (fs.existsSync(arialRegPath) && fs.existsSync(arialBoldPath)) {
        doc.registerFont('EmbeddedSans-Regular', arialRegPath);
        doc.registerFont('EmbeddedSans-Bold', arialBoldPath);
        fontRegular = 'EmbeddedSans-Regular';
        fontBold = 'EmbeddedSans-Bold';
    }

    const monthLabel = getMonthName(selectedMonthDate.getMonth());
    const yearLabel = selectedMonthDate.getFullYear();

    // 1. Header
    doc.fillColor('#1e3a8a').fontSize(20).font(fontBold).text(`BAGI HASIL ${branchName.toUpperCase()}`, margin, y, { align: 'center' });
    y += 25;
    doc.fontSize(10).text(`Periode ${monthLabel} ${yearLabel}`, margin, y, { align: 'center' });
    y += 30;

    doc.strokeColor('#e5e7eb').lineWidth(1).moveTo(margin, y).lineTo(pageWidth - margin, y).stroke();
    y += 20;

    // 2. Summary (Simple)
    const bagiHasilData = report.bagi_hasil || [];
    const totalBagiHasil = Math.floor(bagiHasilData.reduce((sum, bh) => sum + (Number(bh.amount) || 0), 0));

    doc.fillColor('#111827').fontSize(10).font(fontBold).text('TOTAL PROFIT', margin, y);
    y += 15;
    doc.fontSize(18).fillColor('#1e3a8a').text(`Rp ${formatCurrency(totalBagiHasil).replace('Rp', '').trim()}`, margin, y);
    y += 40;

    // 3. Detail Table
    doc.fontSize(11).font(fontBold).fillColor('#111827').text('RINCIAN BAGI HASIL', margin, y);
    y += 20;

    // Table Header
    doc.fillColor('#374151').fontSize(9).font(fontBold);
    doc.text('PENERIMA', margin + 10, y);
    doc.text('PORSI', margin + 300, y, { width: 50, align: 'right' });
    doc.text('NOMINAL', margin + 380, y, { width: 100, align: 'right' });
    y += 15;
    doc.strokeColor('#000000').lineWidth(1).moveTo(margin, y).lineTo(pageWidth - margin, y).stroke();
    y += 10;

    bagiHasilData.forEach(bh => {
        // Check if item will fit on page
        if (y > doc.page.height - 120) { doc.addPage(); y = 50; }

        // Parent row
        doc.fillColor('#111827').fontSize(10).font(fontBold).text(bh.title || bh.name || 'Partner', margin + 10, y);
        if (bh.percentage) doc.fillColor('#111827').fontSize(10).font(fontBold).text(`${bh.percentage}%`, margin + 300, y, { width: 50, align: 'right' });
        doc.fillColor('#111827').fontSize(10).font(fontBold).text(`Rp ${formatCurrency(bh.amount).replace('Rp', '').trim()}`, margin + 380, y, { width: 100, align: 'right' });
        y += 18;

        // Sub items
        if (bh.subItems && bh.subItems.length > 0) {
            const activeSubItems = bh.subItems.filter(sh => sh.is_active === undefined || sh.is_active === true || sh.is_active === 'true' || sh.is_active === 1 || sh.is_active === '1');
            if (activeSubItems.length > 0) {
                activeSubItems.forEach(sh => {
                    if (y > doc.page.height - 40) { doc.addPage(); y = 50; }
                    doc.fillColor('#111827').fontSize(10).font(fontRegular).text(`— ${sh.title}`, margin + 25, y);
                    if (sh.percentage) doc.fillColor('#111827').fontSize(10).font(fontRegular).text(`${sh.percentage}%`, margin + 300, y, { width: 50, align: 'right' });
                    doc.fillColor('#111827').fontSize(10).font(fontRegular).text(`Rp ${formatCurrency(sh.amount).replace('Rp', '').trim()}`, margin + 380, y, { width: 100, align: 'right' });
                    y += 15;

                    const subSubsidiVal = Number(sh.subsidi) || 0;
                    if (subSubsidiVal > 0) {
                        if (y > doc.page.height - 40) { doc.addPage(); y = 50; }
                        doc.fillColor('#111827').fontSize(10).font(fontRegular).text(`    — Sub`, margin + 25, y);
                        doc.fillColor('#111827').fontSize(10).font(fontRegular).text(`Rp ${formatCurrency(subSubsidiVal).replace('Rp', '').trim()}`, margin + 380, y, { width: 100, align: 'right' });
                        y += 15;

                        if (y > doc.page.height - 40) { doc.addPage(); y = 50; }
                        doc.fillColor('#111827').fontSize(10).font(fontBold).text(`    — Total`, margin + 25, y);
                        doc.fillColor('#111827').fontSize(10).font(fontBold).text(`Rp ${formatCurrency(Number(sh.amount) + subSubsidiVal).replace('Rp', '').trim()}`, margin + 380, y, { width: 100, align: 'right' });
                        y += 15;
                    }
                });
                y += 5;
            }
        }

        doc.strokeColor('#f3f4f6').lineWidth(0.5).moveTo(margin + 10, y).lineTo(pageWidth - margin, y).stroke();
        y += 10;
    });

    y += 30;

    const now = new Date();
    const formattedDate = now.toLocaleDateString('id-ID', {
        weekday: 'long',
        day: 'numeric',
        month: 'long',
        year: 'numeric'
    });
    const formattedTime = now.toLocaleTimeString('id-ID', {
        hour: '2-digit',
        minute: '2-digit',
        hour12: false
    }).replace('.', ':');

    doc.fontSize(8).font(fontRegular).fillColor('#9ca3af').text(`Dokumen ini dicetak otomatis melalui Aplikasi Keuangan VERKAS pada ${formattedDate} Pukul ${formattedTime}`, margin, y, { align: 'center' });

    doc.end();

    return new Promise((resolve, reject) => {
        writeStream.on('finish', () => resolve(filepath));
        writeStream.on('error', reject);
        doc.on('error', reject);
    });
}

// Export Savings Report (Laporan Simpanan) to PDF
async function exportSavingsReportToPDF(reportData, filename, branchName, selectedMonthDate, workingDays) {
    const filepath = path.join(EXPORTS_DIR, filename);
    const doc = new PDFDocument({
        margin: 40,
        size: 'A4',
        info: {
            Title: `Laporan Simpanan ${branchName}`,
            Author: 'VERKAS'
        }
    });

    const writeStream = fs.createWriteStream(filepath);
    doc.pipe(writeStream);

    const pageWidth = doc.page.width;
    const margin = 40;
    const contentWidth = pageWidth - 2 * margin;
    let y = margin;

    const checkNewPage = (h) => {
        if (y + h > doc.page.height - 40) {
            doc.addPage();
            y = margin;
            return true;
        }
        return false;
    };

    const formatCurrencyForPDF = (amount) => {
        if (amount === undefined || amount === null || isNaN(amount)) return '0';
        return new Intl.NumberFormat('id-ID', { minimumFractionDigits: 0, maximumFractionDigits: 0 }).format(amount);
    };

    let fontBold = 'Helvetica-Bold';
    let fontRegular = 'Helvetica';
    const arialRegPath = path.join(__dirname, 'fonts', 'Arial.ttf');
    const arialBoldPath = path.join(__dirname, 'fonts', 'Arial-Bold.ttf');
    if (fs.existsSync(arialRegPath) && fs.existsSync(arialBoldPath)) {
        doc.registerFont('EmbeddedSans-Regular', arialRegPath);
        doc.registerFont('EmbeddedSans-Bold', arialBoldPath);
        fontRegular = 'EmbeddedSans-Regular';
        fontBold = 'EmbeddedSans-Bold';
    }

    const monthIndex = selectedMonthDate.getMonth();
    const year = selectedMonthDate.getFullYear();
    const lastDay = new Date(year, monthIndex + 1, 0).getDate();
    const monthName = getMonthName(monthIndex).toUpperCase();
    const periodText = `01 - ${String(lastDay).padStart(2, '0')} ${monthName} ${year}`;

    // Header Title
    doc.font(fontBold).fontSize(14).fillColor('#000000').text('LAPORAN SIMPANAN', margin, y, { align: 'center', width: contentWidth });
    y += 18;
    doc.font(fontBold).fontSize(13).text(branchName.toUpperCase(), margin, y, { align: 'center', width: contentWidth });
    y += 24;

    // Period and Working Days
    doc.fontSize(9).font(fontBold).text('PER TANGGAL', margin, y);
    doc.text(':', margin + 180, y);
    doc.font(fontRegular).text(periodText, margin + 200, y);
    y += 14;

    doc.fontSize(9).font(fontBold).text('JUMLAH HARI KERJA', margin, y);
    doc.text(':', margin + 180, y);
    doc.font(fontRegular).text(`${workingDays || 30} HARI`, margin + 200, y);
    y += 18;

    // Double Divider Line at top
    doc.strokeColor('#000000').lineWidth(2).moveTo(margin, y).lineTo(margin + contentWidth, y).stroke();
    y += 3;
    doc.strokeColor('#000000').lineWidth(1).moveTo(margin, y).lineTo(margin + contentWidth, y).stroke();
    y += 14;

    const categories = reportData.categories || [];

    for (let i = 0; i < categories.length; i++) {
        const cat = categories[i];
        
        // Calculate needed minimum height for banner + basic rows
        checkNewPage(110);

        // 1. Green Header Banner
        const bannerHeight = 18;
        doc.rect(margin, y, contentWidth, bannerHeight).fillColor('#cbe8c7').fill();
        doc.fillColor('#000000').font(fontBold).fontSize(9.5).text(cat.name.toUpperCase(), margin + 6, y + 4);
        y += bannerHeight + 8;

        // 2. Saldo Awal
        doc.fillColor('#000000').font(fontBold).fontSize(9).text('Saldo Awal', margin + 6, y);
        doc.text('Rp', margin + contentWidth - 120, y);
        doc.text(formatCurrencyForPDF(cat.saldoAwal), margin + contentWidth - 95, y, { align: 'right', width: 95 });
        y += 16;

        // 3. Penambahan Simpanan
        const penambahan = Number(cat.penambahan) || 0;
        let penambahanLabel = 'Penambahan Simpanan';
        if (workingDays > 0 && penambahan > 0) {
            const daily = Math.round(penambahan / workingDays);
            penambahanLabel = `Penambahan Simpanan ( ${formatCurrencyForPDF(daily)} x ${workingDays} hari )`;
        }
        doc.font(fontBold).fontSize(9).text(penambahanLabel, margin + 6, y);
        doc.text('Rp', margin + contentWidth - 120, y);
        doc.text(penambahan > 0 ? formatCurrencyForPDF(penambahan) : '-', margin + contentWidth - 95, y, { align: 'right', width: 95 });
        y += 16;

        // 4. Bunga Bank (if applicable)
        if (cat.bungaBank !== undefined && cat.bungaBank !== null) {
            doc.font(fontBold).fontSize(9).text('Bunga Bank', margin + 6, y);
            doc.text('Rp', margin + contentWidth - 120, y);
            doc.text(cat.bungaBank > 0 ? formatCurrencyForPDF(cat.bungaBank) : '-', margin + contentWidth - 95, y, { align: 'right', width: 95 });
            y += 16;
        }

        // 5. Rincian Pengeluaran
        doc.font(fontBold).fontSize(9).text('Rincian Pengeluaran', margin + 6, y);
        y += 14;

        const expenses = cat.expenses || [];
        if (expenses.length === 0) {
            doc.font(fontRegular).fontSize(9).text('-', margin + 20, y);
            doc.text('=', margin + contentWidth - 180, y);
            doc.text('Rp', margin + contentWidth - 155, y);
            doc.text('-', margin + contentWidth - 95, y, { align: 'right', width: 95 });
            y += 16;
        } else {
            const noteWidth = contentWidth - 235;

            for (let j = 0; j < expenses.length; j++) {
                const exp = expenses[j];
                const cleanNote = String(exp.note || '-').replace(/[\r\n]+/g, ' ').replace(/\s+/g, ' ').trim();
                
                doc.font(fontRegular).fontSize(8.5);
                const noteHeight = doc.heightOfString(cleanNote, { width: noteWidth });
                const rowHeight = Math.max(15, noteHeight + 3);

                checkNewPage(rowHeight + 2);

                // Small green marker / flag
                doc.save();
                doc.fillColor('#16a34a');
                doc.polygon([margin + 8, y + 2.5], [margin + 14, y + 5.5], [margin + 8, y + 8.5]).fill();
                doc.restore();

                // Day
                doc.font(fontRegular).fontSize(8.5).fillColor('#000000').text(exp.day, margin + 20, y);

                // Note with multiline support
                doc.text(cleanNote, margin + 42, y, { width: noteWidth });

                // = Rp Amount (aligned to top of the row)
                doc.text('=', margin + contentWidth - 180, y);
                doc.text('Rp', margin + contentWidth - 155, y);
                doc.text(formatCurrencyForPDF(exp.amount), margin + contentWidth - 95, y, { align: 'right', width: 95 });

                y += rowHeight;
            }
        }

        // Total Biaya Pengeluaran
        checkNewPage(45);
        const totalPengeluaran = Number(cat.totalPengeluaran) || 0;
        doc.font(fontBold).fontSize(9).text('Total Biaya Pengeluaran', margin + contentWidth - 290, y, { align: 'right', width: 140 });
        doc.text('Rp', margin + contentWidth - 120, y);
        doc.text(totalPengeluaran > 0 ? formatCurrencyForPDF(totalPengeluaran) : '-', margin + contentWidth - 95, y, { align: 'right', width: 95 });
        y += 18;

        // 6. Saldo Akhir with Green Highlight Box
        doc.strokeColor('#000000').lineWidth(0.75).moveTo(margin, y).lineTo(margin + contentWidth, y).stroke();
        y += 2;

        const boxHeight = 18;
        const boxWidth = 120;
        doc.rect(margin + contentWidth - boxWidth, y, boxWidth, boxHeight).fillColor('#cbe8c7').fill();

        doc.fillColor('#000000').font(fontBold).fontSize(9.5).text('Saldo Akhir', margin + 6, y + 4);
        doc.text('Rp', margin + contentWidth - boxWidth + 8, y + 4);
        doc.text(formatCurrencyForPDF(cat.saldoAkhir), margin + contentWidth - 95, y + 4, { align: 'right', width: 90 });
        y += boxHeight + 2;

        // Category Box Border / Solid separator line
        doc.strokeColor('#000000').lineWidth(2).moveTo(margin, y).lineTo(margin + contentWidth, y).stroke();
        y += 14;
    }

    doc.end();

    return new Promise((resolve, reject) => {
        writeStream.on('finish', () => resolve(filepath));
        writeStream.on('error', reject);
        doc.on('error', reject);
    });
}

/**
 * Export Financial Report for Investor to PDF (Times New Roman, Single Bordered Box Layout)
 * Does not modify the standard exportFinancialReportToPDF.
 */
async function exportInvestorReportToPDF(data, filename, branchLabel, dateObj, workingDays, options = {}) {
    const filepath = path.join(EXPORTS_DIR, filename);

    let fontRegular = 'Times-Roman';
    let fontBold = 'Times-Bold';
    const tnrRegPath = path.join(__dirname, 'fonts', 'TimesNewRoman.ttf');
    const tnrBoldPath = path.join(__dirname, 'fonts', 'TimesNewRoman-Bold.ttf');
    const hasEmbeddedTnr = fs.existsSync(tnrRegPath) && fs.existsSync(tnrBoldPath);
    if (hasEmbeddedTnr) {
        fontRegular = 'EmbeddedTimes-Regular';
        fontBold = 'EmbeddedTimes-Bold';
    }

    const formatCurrencyForPDF = (amount) => {
        if (amount === null || amount === undefined || isNaN(amount)) return '-';
        return new Intl.NumberFormat('id-ID', { minimumFractionDigits: 0, maximumFractionDigits: 0 }).format(Math.round(Number(amount)));
    };

    const formatPctNum = (val, base) => {
        if (!base || base === 0 || !val) return '-';
        const p = ((Number(val) / Number(base)) * 100).toFixed(2);
        return p.replace('.', ',');
    };

    const toTitleCase = (str) =>
        String(str || '')
            .toLowerCase()
            .replace(/\b\w/g, (c) => c.toUpperCase());

    const year = dateObj.getFullYear();
    const month = dateObj.getMonth();
    const daysInMonth = new Date(year, month + 1, 0).getDate();
    const monthNameUpper = String(getMonthName(month) || '').toUpperCase();
    const prevMonthDate = new Date(year, month - 1, 1);
    const prevMonthOnlyTitle = toTitleCase(getMonthName(prevMonthDate.getMonth()) || '');

    const headerTitle = (
        options.branchCode && options.branchCode !== 'GABUNGAN'
            ? options.branchCode
            : branchLabel || 'LAPORAN'
    ).toUpperCase();

    // 1. Income Data
    const omzetItem = (data.income_breakdown || []).find((it) => {
        const n = (it.category_name || '').toLowerCase();
        return (n.includes('omzet') || n.includes('omset')) && !n.includes('lain');
    });
    const totalOmzetNet = omzetItem ? Number(omzetItem.total_net ?? omzetItem.total) || 0 : 0;

    const otherIncomes = (data.income_breakdown || []).filter((it) => {
        const n = (it.category_name || '').toLowerCase();
        return n.includes('lain') || (!n.includes('omzet') && !n.includes('omset'));
    });
    const otherIncomeTotal = otherIncomes.reduce((s, it) => s + (Number(it.total_net ?? it.total) || 0), 0);
    const pelunasanPiutang = Number(data.pelunasan_piutang_bulan_lalu) || 0;
    const totalPemasukanFinal = totalOmzetNet + otherIncomeTotal + pelunasanPiutang;

    // 2. Sales Channels
    const rawSalesChannels = Array.isArray(data.sales_channels) ? data.sales_channels : [];
    const salesChannelRows = rawSalesChannels.map((sc) => {
        let scName = String(sc.name || sc.channel_name || '').trim();
        scName = scName.replace(/^(omzet|omset|oz)\s+/i, '').trim();
        const amt = Number(sc.amount) || 0;
        return { name: scName, amount: amt };
    });

    // 3. Expenses (Unified list following expense_order, including Piutang & Simpanan)
    const isSimpananItem = (name) => {
        const ln = String(name || '').toLowerCase();
        return ln.startsWith('kas ') || ln.startsWith('k.s.o') || ln.includes('simpanan');
    };
    const isPiutangItem = (name) => {
        const ln = String(name || '').toLowerCase();
        return ln.startsWith('piutang') || ln.includes('mitra piutang');
    };

    const piutangAmount =
        data.piutang_mitra !== undefined && data.piutang_mitra !== null && !isNaN(Number(data.piutang_mitra))
            ? Number(data.piutang_mitra)
            : data.total_piutang_mitra !== undefined && data.total_piutang_mitra !== null && !isNaN(Number(data.total_piutang_mitra))
            ? Number(data.total_piutang_mitra)
            : 0;

    const rawExpList = (data.expense_breakdown || []).filter((ex) => !isPiutangItem(ex.category_name));

    // Group parent categories with their immediate sub-items / adjustments
    const parentGroups = [];
    rawExpList.forEach((ex) => {
        if (ex.is_sub_item || ex.is_adjustment) {
            if (parentGroups.length > 0) {
                parentGroups[parentGroups.length - 1].children.push(ex);
            } else {
                parentGroups.push({ parent: ex, children: [] });
            }
        } else {
            parentGroups.push({ parent: ex, children: [] });
        }
    });

    const refundPenjualanDeduction =
        data.refund_penjualan_deduction !== undefined && data.refund_penjualan_deduction !== null
            ? Number(data.refund_penjualan_deduction)
            : (Number(data.refund_penjualan) || 0);

    // Determine where to place Piutang & Refund Penjualan rows based on data.expense_order
    const piutangGroup = {
        parent: {
            category_name: 'Piutang',
            total: piutangAmount,
            is_piutang: true,
        },
        children: [],
    };
    const refundGroup = {
        parent: {
            category_name: 'Refund Penjualan',
            total: refundPenjualanDeduction,
            is_refund_penjualan: true,
        },
        children: [],
    };
    const pushPiutangAndRefund = (targetArr) => {
        if (piutangAmount > 0) targetArr.push(piutangGroup);
        if (refundPenjualanDeduction > 0) targetArr.push(refundGroup);
    };

    const savedOrder = Array.isArray(data.expense_order) ? data.expense_order : [];
    const piutangOrderIdx = savedOrder.findIndex((k) => String(k || '').toUpperCase().startsWith('PIUTANG'));

    const orderedGroups = [];
    let piutangInserted = false;

    if (piutangAmount > 0 || refundPenjualanDeduction > 0) {
        if (piutangOrderIdx !== -1) {
            const keysBeforePiutang = new Set(
                savedOrder.slice(0, piutangOrderIdx).map((k) => String(k || '').toLowerCase().trim())
            );
            parentGroups.forEach((g) => {
                const gKey = String(g.parent.category_name || '').toLowerCase().trim();
                if (!piutangInserted && !keysBeforePiutang.has(gKey)) {
                    pushPiutangAndRefund(orderedGroups);
                    piutangInserted = true;
                }
                orderedGroups.push(g);
            });
            if (!piutangInserted) {
                pushPiutangAndRefund(orderedGroups);
                piutangInserted = true;
            }
        } else {
            // Default: place Piutang after regular non-simpanan categories, before Simpanan categories
            parentGroups.forEach((g) => {
                if (!piutangInserted && isSimpananItem(g.parent.category_name)) {
                    pushPiutangAndRefund(orderedGroups);
                    piutangInserted = true;
                }
                orderedGroups.push(g);
            });
            if (!piutangInserted) {
                pushPiutangAndRefund(orderedGroups);
                piutangInserted = true;
            }
        }
    } else {
        orderedGroups.push(...parentGroups);
    }

    const effectiveDays = Number(workingDays) || daysInMonth;
    const flatExpenseRows = [];
    let mainNo = 1;

    orderedGroups.forEach((g) => {
        const p = g.parent;
        let displayName = String(p.category_name || '').trim();
        if (isSimpananItem(displayName)) {
            let sNote = p.savings_note ? String(p.savings_note).trim() : '';
            if (!sNote && Number(p.total) > 0 && effectiveDays > 0) {
                const perDay = Math.round(Number(p.total) / effectiveDays);
                sNote = `${formatCurrencyForPDF(perDay)} @ ${effectiveDays} Hari`;
            }
            if (sNote && !displayName.includes('(')) {
                displayName = `${displayName} ( ${sNote} )`;
            }
        }
        flatExpenseRows.push({
            no: String(mainNo++),
            name: displayName,
            amount: Number(p.total) || 0,
            isSub: false,
        });

        g.children.forEach((ch) => {
            flatExpenseRows.push({
                no: '',
                name: String(ch.category_name || '').trim(),
                amount: Number(ch.total) || 0,
                isSub: true,
            });
        });
    });

    const purePengeluaran =
        data.pure_pengeluaran !== undefined && data.pure_pengeluaran !== null
            ? Number(data.pure_pengeluaran)
            : rawExpList
                  .filter((x) => !x.is_sub_item)
                  .reduce((s, x) => s + (Number(x.total) || 0), 0);
    const totalPengeluaranFinal = purePengeluaran + piutangAmount + refundPenjualanDeduction;
    const profitFinal = totalPemasukanFinal - totalPengeluaranFinal;

    // 4. Bagi Hasil Rows
    const bagiHasilRows = [];
    if (Array.isArray(data.bagi_hasil) && data.bagi_hasil.length > 0) {
        data.bagi_hasil.forEach((bh) => {
            const bhTitle = String(bh.title || '').trim();
            const bhPct = bh.percentage !== undefined && bh.percentage !== null ? bh.percentage : 0;
            const bhAmt = Number(bh.amount) || 0;
            const activeSubs = Array.isArray(bh.subItems)
                ? bh.subItems
                      .filter((s) => s && s.is_active !== false && (String(s.title || '').trim() || Number(s.amount) > 0 || Number(s.percentage) > 0))
                      .map((sub) => {
                          const subPct = sub.percentage !== undefined && sub.percentage !== null ? sub.percentage : 0;
                          const baseAmt = Number(sub.amount) || (Number(subPct) > 0 ? Math.round((bhAmt * Number(subPct)) / 100) : 0);
                          const subSubsidi = Number(sub.subsidi) || 0;
                          return {
                              pct: subPct,
                              baseAmount: baseAmt,
                              subsidi: subSubsidi,
                              totalAmount: baseAmt + subSubsidi,
                          };
                      })
                : [];

            if (bhTitle || bhAmt > 0) {
                bagiHasilRows.push({
                    label: `${bhTitle} ( ${bhPct}% )`,
                    amount: bhAmt,
                    activeSubs,
                });
            }
        });
    }
    if (bagiHasilRows.length === 0) {
        bagiHasilRows.push({
            label: `${toTitleCase(headerTitle)} ( 100% )`,
            amount: profitFinal,
            activeSubs: [],
        });
    }

    // Calculate required page height so everything always fits inside 1 single outer box
    const baseFontSize = 11;
    const titleFontSize = 15.5;
    const rowH = 20;
    let simLeftRows = 0;
    let simRightRows = 0;
    bagiHasilRows.forEach((r) => {
        const hasSubs = Array.isArray(r.activeSubs) && r.activeSubs.length > 0;
        const startRow = hasSubs ? Math.max(simLeftRows, simRightRows) : simLeftRows;
        simLeftRows = startRow + 1;
        if (hasSubs) {
            let subRowsCount = startRow;
            r.activeSubs.forEach((sub) => {
                subRowsCount += sub.subsidi > 0 ? 3.4 : 1;
            });
            simRightRows = Math.max(simRightRows, subRowsCount);
        }
    });
    const bagiHasilTotalVisualRows = Math.ceil(Math.max(simLeftRows, simRightRows, 1));
    const totalEstimatedHeight =
        125 + // Top header + margins
        3 * rowH + // 3 main income rows
        (salesChannelRows.length + 1) * rowH +
        16 +
        (flatExpenseRows.length + 1) * (rowH + 2) +
        16 +
        2 * rowH + // Total Biaya Pengeluaran & Profit
        18 +
        (bagiHasilTotalVisualRows + 1) * rowH +
        20 +
        3 * rowH + // Nilai Stok Persedian
        70;

    const pageWidth = 660;
    const pageHeight = Math.max(841.89, totalEstimatedHeight);
    const margin = 22;

    const doc = new PDFDocument({
        margin,
        size: [pageWidth, pageHeight],
        info: {
            Title: `Laporan Investor - ${branchLabel}`,
            Author: 'VERKAS',
        },
    });

    const writeStream = fs.createWriteStream(filepath);
    doc.pipe(writeStream);

    if (hasEmbeddedTnr) {
        doc.registerFont('EmbeddedTimes-Regular', tnrRegPath);
        doc.registerFont('EmbeddedTimes-Bold', tnrBoldPath);
    }

    const contentWidth = pageWidth - 2 * margin; // 616
    let y = 26;

    // --- HEADER (Outside Box) ---
    doc.fillColor('#000000').font(fontBold).fontSize(titleFontSize);
    doc.text('Lap. Keu', margin, y, { width: contentWidth, align: 'center' });
    y += 20;
    doc.text(headerTitle, margin, y, { width: contentWidth, align: 'center' });
    y += 26;

    doc.font(fontRegular).fontSize(baseFontSize);
    doc.text('PER TANGGAL', margin, y);
    doc.text(`:   01 - ${String(daysInMonth).padStart(2, '0')} ${monthNameUpper} ${year}`, margin + 290, y);
    y += 20;

    doc.text('JUMLAH HARI KERJA', margin, y);
    doc.text(`:   ${effectiveDays} HARI`, margin + 290, y);
    y += 24;

    // --- TOP HORIZONTAL DIVIDER LINE ---
    const boxStartY = y;
    doc.save();
    doc.moveTo(margin, boxStartY).lineTo(margin + contentWidth, boxStartY).lineWidth(0.85).strokeColor('#000000').stroke();
    doc.restore();
    y += 9;

    // Column X coordinates (relative to margin)
    const xPadLeft = margin;
    const xNo = margin + 4;
    const wNo = 26;
    const xItemName = margin + 34;
    const wItemName = 252;

    // Middle Columns (Sales Channel, Pengeluaran items, Bagi Hasil, Stok) — shifted further right
    const xMidEq = margin + 290;
    const xMidRp = margin + 306;
    const xMidAmt = margin + 324;
    const wMidAmt = 76;
    const xMidPct = margin + 404;
    const wMidPct = 40;
    const xMidPctSym = margin + 447;

    // Right Summary Columns (Omzet, Pendapatan Lainnya, Pelunasan Piutang, Total Pengeluaran, Profit)
    const xRightRp = margin + 462;
    const xRightAmt = margin + 480;
    const wRightAmt = 82;
    const xRightPct = margin + 568;
    const wRightPct = 34;
    const xRightPctSym = margin + 604;

    // 1. Top 3 Income Rows
    doc.font(fontBold).fontSize(baseFontSize).fillColor('#000000');
    doc.text('Omzet Penjualan', xPadLeft, y);
    doc.text('Rp', xRightRp, y);
    doc.text(totalOmzetNet > 0 ? formatCurrencyForPDF(totalOmzetNet) : '0', xRightAmt, y, { width: wRightAmt, align: 'right' });
    doc.font(fontRegular).fontSize(baseFontSize);
    doc.text(totalOmzetNet > 0 ? '100' : '0', xRightPct, y, { width: wRightPct, align: 'right' });
    doc.text('%', xRightPctSym, y);
    y += rowH + 2;

    doc.font(fontBold).fontSize(baseFontSize);
    doc.text('Pendapatan Lainnya', xPadLeft, y);
    doc.text('Rp', xRightRp, y);
    doc.text(otherIncomeTotal > 0 ? formatCurrencyForPDF(otherIncomeTotal) : '0', xRightAmt, y, { width: wRightAmt, align: 'right' });
    y += rowH + 2;

    if (pelunasanPiutang > 0) {
        doc.font(fontBold).fontSize(baseFontSize);
        doc.text(`Pelunasan Piutang Bulan ${prevMonthOnlyTitle}`, xPadLeft, y);
        doc.text('Rp', xRightRp, y);
        doc.text(formatCurrencyForPDF(pelunasanPiutang), xRightAmt, y, { width: wRightAmt, align: 'right' });
        y += rowH + 2;
    }
    y += 2;

    // 2. Sales Chanel Section
    doc.font(fontBold).fontSize(baseFontSize).text('Sales Chanel', xPadLeft, y);
    y += rowH + 1;

    doc.font(fontRegular).fontSize(baseFontSize);
    salesChannelRows.forEach((sc) => {
        const hasVal = Math.abs(sc.amount) > 0.01;
        const pctStr = hasVal && totalOmzetNet > 0 ? formatPctNum(sc.amount, totalOmzetNet) : '-';

        doc.text(sc.name, xItemName, y, { width: wItemName, lineBreak: false });
        doc.text('=', xMidEq, y, { width: 12, align: 'center' });
        doc.text('Rp', xMidRp, y);
        doc.text(hasVal ? formatCurrencyForPDF(sc.amount) : '-', xMidAmt, y, { width: wMidAmt, align: 'right' });
        doc.text(pctStr, xMidPct, y, { width: wMidPct, align: 'right' });
        doc.text('%', xMidPctSym, y);
        y += rowH;
    });

    y += 4;

    // 3. Pengeluaran Section
    doc.font(fontBold).fontSize(baseFontSize).text('Pengeluaran', xPadLeft, y);
    y += rowH + 1;

    const expPctBase = totalOmzetNet > 0 ? totalOmzetNet : totalPemasukanFinal;
    doc.font(fontRegular).fontSize(baseFontSize);

    flatExpenseRows.forEach((row) => {
        const hasVal = Math.abs(row.amount) > 0.01;
        const pctStr = hasVal && expPctBase > 0 ? formatPctNum(row.amount, expPctBase) : '-';

        const nameHeight = doc.heightOfString(row.name, { width: wItemName });
        const curRowH = Math.max(rowH, nameHeight + 5);

        if (row.no) {
            doc.text(row.no, xNo, y, { width: wNo, align: 'center' });
        }
        doc.text(row.name, xItemName, y, { width: wItemName });
        doc.text('=', xMidEq, y, { width: 12, align: 'center' });
        doc.text('Rp', xMidRp, y);
        doc.text(hasVal ? formatCurrencyForPDF(row.amount) : '-', xMidAmt, y, { width: wMidAmt, align: 'right' });
        doc.text(pctStr, xMidPct, y, { width: wMidPct, align: 'right' });
        doc.text('%', xMidPctSym, y);

        y += curRowH;
    });

    y += 5;

    // 4. Total Biaya Pengeluaran & Profit
    const totalExpPctStr = totalPemasukanFinal > 0 ? formatPctNum(totalPengeluaranFinal, totalPemasukanFinal) : '0,00';
    const profitPctStr = totalPemasukanFinal > 0 ? formatPctNum(profitFinal, totalPemasukanFinal) : '0,00';

    doc.font(fontRegular).fontSize(baseFontSize);
    doc.text('Total Biaya Pengeluaran', margin + 230, y, { width: 226, align: 'right' });
    doc.text('Rp', xRightRp, y);
    doc.text(formatCurrencyForPDF(totalPengeluaranFinal), xRightAmt, y, { width: wRightAmt, align: 'right' });
    doc.text(totalExpPctStr, xRightPct, y, { width: wRightPct, align: 'right' });
    doc.text('%', xRightPctSym, y);
    y += rowH - 2;

    // Horizontal line under Total Biaya Pengeluaran amount
    doc.save();
    doc.strokeColor('#000000').lineWidth(1).moveTo(xRightRp, y).lineTo(xRightAmt + wRightAmt + 2, y).stroke();
    doc.restore();
    y += 6;

    doc.font(fontBold).fontSize(baseFontSize);
    doc.text('Profit', margin + 230, y, { width: 226, align: 'right' });
    doc.text('Rp', xRightRp, y);
    doc.text(formatCurrencyForPDF(profitFinal), xRightAmt, y, { width: wRightAmt, align: 'right' });
    doc.font(fontRegular).fontSize(baseFontSize);
    doc.text(profitPctStr, xRightPct, y, { width: wRightPct, align: 'right' });
    doc.text('%', xRightPctSym, y);
    y += rowH + 6;

    // 5. Bagi Hasil Section
    doc.font(fontRegular).fontSize(baseFontSize);
    doc.text('Bagi Hasil', xItemName, y);
    doc.text('Profit', xMidAmt, y, { width: wMidAmt, align: 'center' });
    y += rowH + 2;

    // Helper to draw a solid black right arrow (➔)
    const drawRightArrow = (arrowX, arrowCenterY) => {
        const shaftLen = 13;
        const shaftThick = 2.6;
        const headLen = 6.5;
        const headHalfH = 4.2;
        doc.save();
        doc.fillColor('#000000');
        // Shaft
        doc.rect(arrowX, arrowCenterY - shaftThick / 2, shaftLen, shaftThick).fill();
        // Arrowhead triangle
        doc.polygon(
            [arrowX + shaftLen - 0.5, arrowCenterY - headHalfH],
            [arrowX + shaftLen + headLen, arrowCenterY],
            [arrowX + shaftLen - 0.5, arrowCenterY + headHalfH]
        ).fill();
        doc.restore();
    };

    const xSubArrow = margin + 414;
    const xSubPct = margin + 440;
    const wSubPct = 36;
    const xSubRp = margin + 486;
    const xSubAmt = margin + 506;
    const wSubAmt = 78;

    let leftY = y;
    let rightY = y;
    const highlightBoxX = xSubRp - 4;
    const highlightBoxW = (xSubAmt + wSubAmt) - highlightBoxX + 4;

    bagiHasilRows.forEach((bh) => {
        const hasSubs = Array.isArray(bh.activeSubs) && bh.activeSubs.length > 0;
        const rowStartY = hasSubs ? Math.max(leftY, rightY) : leftY;

        doc.font(fontRegular).fontSize(baseFontSize).fillColor('#000000');
        doc.text(bh.label, xItemName, rowStartY, { width: wItemName });
        doc.text('=', xMidEq, rowStartY, { width: 12, align: 'center' });
        doc.text('Rp', xMidRp, rowStartY);
        doc.text(formatCurrencyForPDF(bh.amount), xMidAmt, rowStartY, { width: wMidAmt, align: 'right' });
        leftY = rowStartY + rowH;

        if (hasSubs) {
            let subY = rowStartY;
            bh.activeSubs.forEach((sub) => {
                const pctDisplay = `${String(sub.pct).replace('.', ',')}%`;
                drawRightArrow(xSubArrow, subY + baseFontSize * 0.48);
                doc.font(fontBold).fontSize(baseFontSize).fillColor('#000000');
                doc.text(pctDisplay, xSubPct, subY, { width: wSubPct, align: 'right' });
                doc.text('Rp', xSubRp, subY);
                doc.text(formatCurrencyForPDF(sub.baseAmount), xSubAmt, subY, { width: wSubAmt, align: 'right' });
                subY += rowH;

                if (sub.subsidi > 0) {
                    // SUB. Row
                    doc.font(fontBold).fontSize(baseFontSize).fillColor('#000000');
                    doc.text('SUB.', xSubArrow, subY, { width: (xSubPct + wSubPct) - xSubArrow, align: 'left' });
                    doc.text('Rp', xSubRp, subY);
                    doc.text(formatCurrencyForPDF(sub.subsidi), xSubAmt, subY, { width: wSubAmt, align: 'right' });
                    subY += rowH - 2;

                    // Double Horizontal Line (═══)
                    doc.save();
                    doc.strokeColor('#000000').lineWidth(0.8);
                    doc.moveTo(highlightBoxX, subY).lineTo(highlightBoxX + highlightBoxW, subY).stroke();
                    doc.moveTo(highlightBoxX, subY + 1.8).lineTo(highlightBoxX + highlightBoxW, subY + 1.8).stroke();
                    doc.restore();
                    subY += 3;

                    // Yellow Highlight Box for Total (baseAmount + subsidi)
                    const totalBoxH = rowH + 2;
                    doc.save();
                    doc.rect(highlightBoxX, subY, highlightBoxW, totalBoxH).fillColor('#ffff00').fill();
                    doc.restore();

                    doc.font(fontBold).fontSize(baseFontSize).fillColor('#000000');
                    doc.text('Rp', xSubRp, subY + 4);
                    doc.text(formatCurrencyForPDF(sub.totalAmount), xSubAmt, subY + 4, { width: wSubAmt, align: 'right' });
                    subY += totalBoxH + 4;
                }
            });
            doc.font(fontRegular).fontSize(baseFontSize);
            rightY = Math.max(rightY, subY);
        }
    });

    y = Math.max(leftY, rightY);

    y += 14;

    // 6. Nilai Stok Persedian Section
    const stokAwalNum = parseFloat(data.stok_awal) || 0;
    const stokAkhirNum = parseFloat(data.stok_akhir) || 0;

    doc.font(fontRegular).fontSize(baseFontSize);
    doc.text('Nilai Stok Persedian', xItemName, y);
    y += rowH + 2;

    doc.text('Awal', xItemName, y);
    doc.text('=', xMidEq, y, { width: 12, align: 'center' });
    doc.text('Rp', xMidRp, y);
    doc.text(stokAwalNum > 0 ? formatCurrencyForPDF(stokAwalNum) : '-', xMidAmt, y, { width: wMidAmt, align: 'right' });
    y += rowH;

    doc.text('Akhir', xItemName, y);
    doc.text('=', xMidEq, y, { width: 12, align: 'center' });
    doc.text('Rp', xMidRp, y);
    doc.text(stokAkhirNum > 0 ? formatCurrencyForPDF(stokAkhirNum) : '-', xMidAmt, y, { width: wMidAmt, align: 'right' });
    y += rowH + 8;

    doc.end();

    return new Promise((resolve, reject) => {
        writeStream.on('finish', () => resolve(filepath));
        writeStream.on('error', reject);
        doc.on('error', reject);
    });
}

module.exports = {
    exportToPDF,
    exportBukuKasToPDF,
    exportCategoryToPDF,
    exportFinancialReportToPDF,
    exportInvestorReportToPDF,
    exportBagiHasilToPDF,
    exportSavingsReportToPDF
};
