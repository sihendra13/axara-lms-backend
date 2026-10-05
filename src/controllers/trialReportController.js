const { Resend } = require('resend');
const { collectTrialReports, formatText, formatHtml } = require('../services/trialReport');

const DEFAULT_TO = 'hendra@myaxara.com';

// Tenant yang dilaporkan via email — TRIAL_REPORT_TENANTS (id dipisah koma); kosong = semua tenant trial
const reportTenantIds = () => (process.env.TRIAL_REPORT_TENANTS || '').split(',').map(s => s.trim()).filter(Boolean);

// Kirim laporan trial lewat Resend. Dipakai endpoint cron & `node scripts/trial-report.js --email`.
async function sendTrialReportEmail() {
  if (!process.env.RESEND_API_KEY) throw new Error('RESEND_API_KEY belum diatur');
  const resend = new Resend(process.env.RESEND_API_KEY);
  const reports = await collectTrialReports(reportTenantIds());
  const to = (process.env.TRIAL_REPORT_TO || DEFAULT_TO).split(',').map(s => s.trim()).filter(Boolean);
  const alertCount = reports.reduce((n, r) => n + r.alerts.length, 0);
  const date = new Date().toLocaleDateString('id-ID', { timeZone: 'Asia/Jakarta', day: 'numeric', month: 'short' });
  const { error } = await resend.emails.send({
    from: `myAxara LMS <${process.env.RESEND_FROM_EMAIL || 'noreply@myaxara.com'}>`,
    to,
    subject: `Laporan Trial ${date} — ${reports.length === 1 ? reports[0].name : `${reports.length} tenant`}${alertCount ? ` · ${alertCount} perlu ditindaklanjuti` : ''}`,
    html: formatHtml(reports),
    text: formatText(reports, { detail: true }),
  });
  if (error) throw new Error(error.message || 'Resend gagal mengirim');
  return { to, tenants: reports.length, alerts: alertCount };
}

// POST /api/v1/internal/trial-report — dipanggil cron-job.org tiap pagi.
// Wajib header `x-cron-secret` = TRIAL_REPORT_SECRET. Langsung dijawab 202 agar cron
// tidak timeout saat server baru bangun; laporan disusun & dikirim di belakang.
async function trialReportCron(req, res) {
  const secret = process.env.TRIAL_REPORT_SECRET;
  if (!secret || req.get('x-cron-secret') !== secret) return res.status(401).json({ error: 'Unauthorized' });
  res.status(202).json({ message: 'Laporan trial sedang dikirim' });
  try {
    const result = await sendTrialReportEmail();
    console.log('Laporan trial terkirim:', JSON.stringify(result));
  } catch (err) {
    console.error('Gagal mengirim laporan trial:', err.message || err);
  }
}

module.exports = { sendTrialReportEmail, trialReportCron };
