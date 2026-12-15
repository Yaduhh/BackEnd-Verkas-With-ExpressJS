/**
 * Pisahkan Nominal Ongkir order admin_pesanan cabang toko_online menjadi 3 channel:
 * - ongkir_bca_amount  : Nominal Ongkir TF BCA CV (nilai yang sebelumnya tampil di "Nominal Ongkir")
 * - extra_data.ongkir_bca_c1_amount : Nominal Ongkir TF BCA C1 (mulai 0, diisi lewat edit form)
 * - ongkir_mandiri_amount : Nominal Ongkir TF Mandiri
 *
 * Data lama hanya punya satu ongkir_amount (yang tampil sebagai "Nominal Ongkir").
 * Nilai tersebut dipindahkan ke ongkir_bca_amount agar tidak hilang dari tampilan baru.
 */
module.exports = {
  up: async ({ query }) => {
    const result = await query(
      `UPDATE cashier_report_orders cro
       JOIN cashier_daily_reports cdr ON cro.report_id = cdr.id
       JOIN branches b ON b.id = cdr.branch_id
       SET
         cro.ongkir_bca_amount = GREATEST(
           0,
           COALESCE(cro.ongkir_amount, 0) - COALESCE(cro.ongkir_mandiri_amount, 0)
         ),
         cro.ongkir_amount = GREATEST(
           COALESCE(cro.ongkir_amount, 0),
           COALESCE(cro.ongkir_mandiri_amount, 0)
         )
       WHERE cro.order_section = 'admin_pesanan'
         AND b.cashier_order_template = 'toko_online'
         AND COALESCE(cro.ongkir_bca_amount, 0) = 0
         AND (
           COALESCE(cro.ongkir_amount, 0) > 0
           OR COALESCE(cro.ongkir_mandiri_amount, 0) > 0
         )`
    );

    const affected = Number(result?.affectedRows || 0);
    console.log(
      `  Backfilled ongkir_bca_amount for ${affected} toko_online admin_pesanan order(s)`
    );
  },

  down: async () => {
    // Data backfill only. Nilai asli sebelum pemisahan tidak dapat direkonstruksi
    // dengan aman, jadi rollback tidak mengubah data.
  }
};
