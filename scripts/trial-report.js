// Laporan aktivitas tenant trial — untuk memantau apakah calon klien benar-benar mencoba.
//
// Pemakaian:
//   node scripts/trial-report.js                 → semua tenant trial (bukan demo, belum berbayar)
//   node scripts/trial-report.js <tenant_id>     → satu tenant (boleh tenant apa pun)
//   node scripts/trial-report.js --detail        → tambah daftar SOP & karyawan per tenant
//   node scripts/trial-report.js --email         → kirim laporan ke email (TRIAL_REPORT_TO, default hendra@myaxara.com;
//                                                  hanya tenant di TRIAL_REPORT_TENANTS bila diisi)
//
// Email otomatis tiap pagi: cron-job.org memanggil POST /api/v1/internal/trial-report.
// Hanya membaca data, tidak mengubah apa pun.
require('dotenv').config({ quiet: true });
const { collectTrialReports, formatText } = require('../src/services/trialReport');
const { sendTrialReportEmail } = require('../src/controllers/trialReportController');

const args = process.argv.slice(2);
const tenantArg = args.find(a => !a.startsWith('--'));

async function main() {
  if (args.includes('--email')) {
    const result = await sendTrialReportEmail();
    console.log(`Laporan terkirim ke ${result.to.join(', ')} — ${result.tenants} tenant, ${result.alerts} perlu ditindaklanjuti.`);
    return;
  }
  const reports = await collectTrialReports(tenantArg);
  if (!reports.length && tenantArg) return console.log('Tenant tidak ditemukan.');
  console.log(formatText(reports, { detail: args.includes('--detail') }) + '\n');
}

main().catch(err => {
  console.error('Gagal membuat laporan:', err.message || err);
  process.exit(1);
});
