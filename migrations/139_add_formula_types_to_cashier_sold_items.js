module.exports = {
  up: async ({ query }) => {
    await query(
      `ALTER TABLE cashier_sold_items
       MODIFY COLUMN input_type ENUM('number', 'text', 'formula_penjualan_fisik', 'formula_selisih') NOT NULL DEFAULT 'number'`
    );
    console.log('  Extended input_type ENUM on cashier_sold_items');

    const updFisik = await query(
      `UPDATE cashier_sold_items
       SET input_type = 'formula_penjualan_fisik'
       WHERE LOWER(TRIM(name)) = 'penjualan fisik'`
    );
    if (updFisik.affectedRows > 0) {
      console.log(`  Set input_type = 'formula_penjualan_fisik' for ${updFisik.affectedRows} item(s)`);
    }

    const updSelisih = await query(
      `UPDATE cashier_sold_items
       SET input_type = 'formula_selisih'
       WHERE LOWER(TRIM(name)) = 'selisih'`
    );
    if (updSelisih.affectedRows > 0) {
      console.log(`  Set input_type = 'formula_selisih' for ${updSelisih.affectedRows} item(s)`);
    }
  },

  down: async ({ query }) => {
    await query(
      `UPDATE cashier_sold_items
       SET input_type = 'number'
       WHERE input_type IN ('formula_penjualan_fisik', 'formula_selisih')`
    );
    await query(
      `ALTER TABLE cashier_sold_items
       MODIFY COLUMN input_type ENUM('number', 'text') NOT NULL DEFAULT 'number'`
    );
  }
};
