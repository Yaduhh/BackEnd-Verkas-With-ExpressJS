const { query } = require('../config/database');

let lockColReadyPromise = null;
let affectSourceColReadyPromise = null;

/**
 * Ensures `petty_cashes.lock_bank_account` exists even if migrations have not been run yet.
 */
async function ensurePettyCashLockColumn() {
  if (!lockColReadyPromise) {
    lockColReadyPromise = (async () => {
      try {
        const cols = await query(
          `SELECT COLUMN_NAME
           FROM INFORMATION_SCHEMA.COLUMNS
           WHERE TABLE_SCHEMA = DATABASE()
             AND TABLE_NAME = 'petty_cashes'
             AND COLUMN_NAME = 'lock_bank_account'`
        );
        if (!cols || cols.length === 0) {
          await query(
            `ALTER TABLE petty_cashes
             ADD COLUMN lock_bank_account TINYINT(1) NOT NULL DEFAULT 0 AFTER bank_account_id`
          );
        }
      } catch (err) {
        lockColReadyPromise = null;
        throw err;
      }
    })();
  }
  return lockColReadyPromise;
}

/**
 * Ensures `petty_cash_transactions.affect_source_balance` exists even if migrations have not been run yet.
 */
async function ensurePettyCashAffectSourceColumn() {
  if (!affectSourceColReadyPromise) {
    affectSourceColReadyPromise = (async () => {
      try {
        const cols = await query(
          `SELECT COLUMN_NAME
           FROM INFORMATION_SCHEMA.COLUMNS
           WHERE TABLE_SCHEMA = DATABASE()
             AND TABLE_NAME = 'petty_cash_transactions'
             AND COLUMN_NAME = 'affect_source_balance'`
        );
        if (!cols || cols.length === 0) {
          await query(
            `ALTER TABLE petty_cash_transactions
             ADD COLUMN affect_source_balance TINYINT(1) NOT NULL DEFAULT 1 AFTER bank_account_id`
          );
        }
      } catch (err) {
        affectSourceColReadyPromise = null;
        throw err;
      }
    })();
  }
  return affectSourceColReadyPromise;
}

/**
 * Normalizes the lock_bank_account flag; unlinked pockets can never be locked.
 */
function normalizeLockBankFlag(rawValue, bankAccountId) {
  if (!bankAccountId) return 0;
  return rawValue === true || rawValue === 1 || rawValue === '1' || rawValue === 'true' ? 1 : 0;
}

/**
 * Normalizes the affect_source_balance flag; defaults to 1 (true) when omitted.
 */
function normalizeAffectSourceFlag(rawValue, defaultValue = 1) {
  if (rawValue === undefined || rawValue === null) {
    return defaultValue ? 1 : 0;
  }
  if (rawValue === false || rawValue === 0 || rawValue === '0' || rawValue === 'false') {
    return 0;
  }
  return 1;
}

module.exports = {
  ensurePettyCashLockColumn,
  ensurePettyCashAffectSourceColumn,
  normalizeLockBankFlag,
  normalizeAffectSourceFlag
};
