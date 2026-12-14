// Shared auth helper untuk komunikasi VerKas -> Bosgil (internal integration).
// Nilai secret harus SAMA dengan BOSGIL_GOODS_RECEIPTS_SECRET di .env Bosgil.
const HEADER_NAME = 'x-goods-receipts-key';

const getIntegrationKey = () => process.env.BOSGIL_GOODS_RECEIPTS_SECRET || '';

const bosgilIntegrationHeaders = (extraHeaders = {}) => {
  const key = getIntegrationKey();
  return key ? { [HEADER_NAME]: key, ...extraHeaders } : { ...extraHeaders };
};

module.exports = { HEADER_NAME, getIntegrationKey, bosgilIntegrationHeaders };
