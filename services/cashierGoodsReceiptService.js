const axios = require('axios');

function attachmentUrl(value, baseUrl) {
  const url = typeof value === 'string' ? value.trim() : '';
  if (/^https?:\/\//i.test(url)) return url;
  if (/^\/uploads\//.test(url)) return baseUrl ? new URL(url, baseUrl).href : url;
  return '';
}

function normalizeManualReceipts(receipts, reportDate) {
  function invalid(message) {
    const error = new Error(message);
    error.statusCode = 400;
    throw error;
  }

  if (!Array.isArray(receipts) || receipts.length > 100) {
    invalid('Data penerimaan manual harus berupa daftar maksimal 100 kedatangan.');
  }

  const cleanText = (value, max) => String(value ?? '').trim().slice(0, max);

  return receipts.map((receipt, index) => {
    const label = `Penerimaan manual #${index + 1}`;
    const jamTerima = cleanText(receipt?.jam_terima, 8);
    const supplier = cleanText(receipt?.nama_supplier, 200);
    const penerima = cleanText(receipt?.nama_penerima, 200);
    const paraf = attachmentUrl(receipt?.paraf_penerima);
    if (!/^([01]\d|2[0-3]):[0-5]\d(:[0-5]\d)?$/.test(jamTerima) || !supplier || !penerima || !paraf) {
      invalid(`${label}: isi jam terima, nama supplier, nama penerima, dan paraf.`);
    }

    if (!Array.isArray(receipt.items) || !receipt.items.length || receipt.items.length > 100) {
      invalid(`${label}: isi 1 sampai 100 barang.`);
    }

    const items = receipt.items.map((item, itemIndex) => {
      const name = cleanText(item?.nama_barang, 200);
      const qty = Math.round(Number(String(item?.qty ?? '').trim().replace(',', '.')) * 100) / 100;
      if (!name || !Number.isFinite(qty) || qty <= 0 || qty >= 1e10) {
        invalid(`${label}, barang #${itemIndex + 1}: isi nama dan qty lebih dari 0.`);
      }
      return {
        nama_barang: name,
        satuan: cleanText(item.satuan, 50) || 'pcs',
        qty,
        catatan: cleanText(item.catatan, 255) || null
      };
    });

    const lampiran = (Array.isArray(receipt.lampiran) ? receipt.lampiran : [])
      .slice(0, 10)
      .map((file) => ({
        url: attachmentUrl(file?.url),
        name: cleanText(file?.name, 200),
        mime: cleanText(file?.mime, 100),
        size: Number(file?.size) || 0,
        type: file?.type === 'image' ? 'image' : 'document'
      }))
      .filter((file) => file.url);

    return {
      tanggal: reportDate,
      jam_terima: jamTerima,
      nama_supplier: supplier,
      nama_penerima: penerima,
      paraf_penerima: paraf,
      catatan: cleanText(receipt.catatan, 4000) || null,
      lampiran,
      items
    };
  });
}

async function getBosgilReceipts(branchId, date) {
  const key = process.env.BOSGIL_GOODS_RECEIPTS_SECRET;
  const baseUrl = (process.env.BOSGIL_API_BASE_URL || 'http://localhost:3001').replace(/\/+$/, '');
  if (!key) return { status: 'not_configured', receipts: [] };

  try {
    const { data } = await axios.get(`${baseUrl}/api/verkas-integration/goods-receipts`, {
      params: { branch_id: branchId, date },
      headers: { 'x-goods-receipts-key': key },
      timeout: 3500,
      maxRedirects: 0
    });
    if (!data?.success || !Array.isArray(data.data)) throw new Error('Respons Bosgil tidak valid');
    const publicUrl = process.env.BOSGIL_PUBLIC_URL || baseUrl;
    return {
      status: data.mapped ? 'connected' : 'not_mapped',
      receipts: data.data.map((receipt) => ({
        ...receipt,
        paraf_penerima: attachmentUrl(receipt.paraf_penerima, publicUrl),
        paraf_pengirim: attachmentUrl(receipt.paraf_pengirim, publicUrl),
        lampiran: (Array.isArray(receipt.lampiran) ? receipt.lampiran : [])
          .map((file) => ({ ...file, url: attachmentUrl(file?.url, publicUrl) }))
          .filter((file) => file.url),
        items: receipt.items.map((item) => ({ ...item, qty: Number(item.qty) }))
      }))
    };
  } catch (error) {
    console.warn('Gagal mengambil penerimaan barang Bosgil', error.code || error.response?.status || error.message);
    return { status: 'unavailable', receipts: [] };
  }
}

function goodsReceiptRows(report) {
  const receipts = [...(report.manual_goods_receipts || []), ...(report.bosgil_goods_receipts || [])];
  return [
    ...(report.goods_receipts || []),
    ...receipts.flatMap((receipt) => receipt.items.map((item) => ({
      item_name: item.nama_barang,
      unit: item.satuan,
      qty: item.qty,
      notes: [receipt.nama_supplier, receipt.jam_terima?.slice(0, 5), item.catatan]
        .filter(Boolean).join(' · ')
    })))
  ];
}

module.exports = { normalizeManualReceipts, getBosgilReceipts, goodsReceiptRows };
