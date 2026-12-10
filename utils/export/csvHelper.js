const createCsvWriter = require('csv-writer').createObjectCsvWriter;
const path = require('path');
const { EXPORTS_DIR } = require('./commonHelper');

// Export to CSV
async function exportToCSV(data, filename, options = {}) {
    const filepath = path.join(EXPORTS_DIR, filename);
    const showBranchCol = Boolean(options.showBranchColumn);

    const header = [
        { id: 'transaction_date', title: 'Tanggal' },
        ...(showBranchCol ? [{ id: 'branch_name', title: 'Buku Kas' }] : []),
        { id: 'category_name', title: 'Kategori' },
        { id: 'type', title: 'Tipe' },
        { id: 'amount', title: 'Jumlah' },
        { id: 'note', title: 'Keterangan' }
    ];

    const csvWriter = createCsvWriter({
        path: filepath,
        header
    });

    const records = data.map(item => {
        const futureRef = Math.abs(parseFloat(item.future_refund || 0));
        const pb1Val = parseFloat(item.pb1 || 0);
        let typeLabel = item.type === 'income' ? 'Pemasukan' : 'Pengeluaran';
        let resolvedAmount = Math.abs(parseFloat(item.amount || 0));

        if (item.is_expense_retur) {
            typeLabel = 'Refund / Retur';
            resolvedAmount = resolvedAmount + futureRef + pb1Val;
        } else if (item.is_past_expense_refund) {
            typeLabel = 'Refund';
        } else if (item.is_past_income_refund) {
            typeLabel = 'Refund Pemasukan';
        } else if (item.type === 'income') {
            const effRemDebt = Math.max(0, parseFloat(item.effective_remaining_debt || 0));
            resolvedAmount = Math.max(0, (resolvedAmount + futureRef) - pb1Val - effRemDebt);
        } else {
            const isExpDebt = item.is_debt_payment === true || item.is_debt_payment === 1 || item.is_debt_payment === '1';
            resolvedAmount = (isExpDebt ? Math.abs(parseFloat(item.paid_amount || 0)) : (resolvedAmount + futureRef)) + pb1Val;
        }

        const record = {
            transaction_date: item.transaction_date,
            category_name: item.category_name,
            type: typeLabel,
            amount: resolvedAmount,
            note: item.note || ''
        };
        if (showBranchCol) {
            record.branch_name = item.branch_name || '-';
        }
        return record;
    });

    await csvWriter.writeRecords(records);
    return filepath;
}

module.exports = {
    exportToCSV
};
