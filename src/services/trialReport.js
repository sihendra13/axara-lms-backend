// Laporan aktivitas tenant trial — dipakai skrip terminal (scripts/trial-report.js)
// dan email pagi otomatis (POST /api/v1/internal/trial-report).
// Hanya membaca data.
const { supabaseAdmin: supabase } = require('../config/database');

const TRIAL_SOP_LIMIT = 5;
const TRIAL_EMPLOYEE_LIMIT = 20;
const MAX_RETAKE = 3;
const DAY = 86400000;

const fmt = (d) => d
  ? new Date(d).toLocaleString('id-ID', { timeZone: 'Asia/Jakarta', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' })
  : '-';
const latest = (...dates) => dates.filter(Boolean).map(d => new Date(d)).sort((a, b) => b - a)[0] || null;
const escapeHtml = (s) => String(s ?? '').replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

// Semua user auth (paginasi) — untuk status undangan & login
async function loadAuthUsers() {
  const map = new Map();
  for (let page = 1; ; page++) {
    const { data, error } = await supabase.auth.admin.listUsers({ page, perPage: 1000 });
    if (error) throw error;
    data.users.forEach(u => u.email && map.set(u.email.toLowerCase(), u));
    if (data.users.length < 1000) break;
  }
  return map;
}

async function buildTenantReport(tenant, authUsers) {
  const tid = tenant.id;
  const [{ data: settings }, { data: sops }, { data: emps }, { data: subs }, { data: admins }] = await Promise.all([
    supabase.from('tenant_settings').select('passing_score').eq('tenant_id', tid).maybeSingle(),
    supabase.from('sop_videos').select('id, title, created_at').eq('tenant_id', tid),
    supabase.from('employees').select('name, email, dept, created_at').eq('tenant_id', tid).is('deleted_at', null),
    supabase.from('quiz_submissions').select('id, employee_name, post_score, retake_count, cert_status, created_at, updated_at').eq('tenant_id', String(tid)),
    supabase.from('users').select('email, name, role').eq('tenant_id', tid).eq('role', 'admin'),
  ]);
  const passing = settings?.passing_score ?? 80;
  const sopIds = (sops || []).map(s => s.id);
  const { data: progress } = sopIds.length
    ? await supabase.from('user_video_progress').select('employee_name, progress, updated_at').in('video_id', sopIds)
    : { data: [] };

  const employees = (emps || []).map(e => {
    const u = authUsers.get(String(e.email).toLowerCase());
    const status = !u ? 'belum diundang'
      : u.user_metadata?.password_set ? 'aktif'
      : u.invited_at ? 'diundang, belum buat password' : 'aktif';
    return { name: e.name, dept: e.dept, status, invitedAt: u?.invited_at || null, lastLogin: u?.last_sign_in_at || null };
  });

  // Hasil kuis — dinormalkan sama seperti UI (skor < passing = remedial, retake ≥ 3 = tidak lulus)
  const quiz = { total: (subs || []).length, lulus: 0, remedial: 0, tidakLulus: 0, sertifikat: 0 };
  (subs || []).forEach(s => {
    const failed = Number(s.post_score) < passing;
    if (failed && Number(s.retake_count || 0) >= MAX_RETAKE) quiz.tidakLulus++;
    else if (failed) quiz.remedial++;
    else quiz.lulus++;
    if (s.cert_status === 'approved') quiz.sertifikat++;
  });

  const adminLogin = latest(...(admins || []).map(a => authUsers.get(String(a.email).toLowerCase())?.last_sign_in_at));
  const lastActivity = latest(
    adminLogin,
    ...(sops || []).map(s => s.created_at),
    ...(emps || []).map(e => e.created_at),
    ...(subs || []).map(s => s.updated_at || s.created_at),
    ...(progress || []).map(p => p.updated_at),
    ...employees.map(e => e.lastLogin),
  );
  const daysLeft = tenant.trial_ends_at ? Math.ceil((new Date(tenant.trial_ends_at) - Date.now()) / DAY) : null;

  // Hal yang perlu ditindaklanjuti
  const alerts = [];
  if (daysLeft !== null && daysLeft <= 0) alerts.push('Masa trial sudah berakhir — perpanjang atau aktifkan langganan.');
  else if (daysLeft !== null && daysLeft <= 2) alerts.push(`Trial tinggal ${daysLeft} hari — saat yang tepat menanyakan kelanjutan.`);
  if (!adminLogin || new Date(adminLogin) < new Date(tenant.created_at)) alerts.push('Admin HRD belum pernah login.');
  else if (Date.now() - new Date(adminLogin) > 2 * DAY) alerts.push('Admin HRD tidak login lebih dari 2 hari.');
  const staleInvites = employees.filter(e => e.status === 'diundang, belum buat password' && e.invitedAt && Date.now() - new Date(e.invitedAt) > DAY);
  if (staleInvites.length) alerts.push(`${staleInvites.length} karyawan belum membuat password lebih dari 24 jam setelah diundang — undangan perlu dikirim ulang.`);

  return {
    id: tid,
    name: tenant.name,
    plan: tenant.plan,
    trialText: tenant.is_demo ? 'demo'
      : daysLeft === null ? 'berbayar'
      : daysLeft > 0 ? `sisa ${daysLeft} hari (s/d ${fmt(tenant.trial_ends_at)})` : `BERAKHIR ${fmt(tenant.trial_ends_at)}`,
    adminNames: (admins || []).map(a => a.name).join(', ') || '-',
    adminLogin,
    sops: (sops || []).map(s => ({ title: s.title, createdAt: s.created_at })),
    employees,
    invited: employees.filter(e => e.status !== 'belum diundang').length,
    active: employees.filter(e => e.status === 'aktif').length,
    watched: new Set((progress || []).filter(p => Number(p.progress) > 0).map(p => p.employee_name)).size,
    quiz,
    lastActivity,
    alerts,
  };
}

// tenantIds: satu id / daftar id; kosong = semua tenant trial (bukan demo, belum berbayar)
async function collectTrialReports(tenantIds) {
  const ids = [].concat(tenantIds || []).filter(Boolean);
  let query = supabase.from('tenants').select('id, name, plan, is_demo, trial_ends_at, created_at').order('created_at');
  query = ids.length ? query.in('id', ids) : query.eq('is_demo', false).not('trial_ends_at', 'is', null);
  const { data: tenants, error } = await query;
  if (error) throw error;
  if (!tenants.length) return [];
  const authUsers = await loadAuthUsers();
  const reports = [];
  for (const t of tenants) reports.push(await buildTenantReport(t, authUsers));
  return reports;
}

function formatText(reports, { detail = false } = {}) {
  const lines = [`Laporan trial — ${new Date().toLocaleString('id-ID', { timeZone: 'Asia/Jakarta' })}`];
  if (!reports.length) lines.push('', 'Tidak ada tenant trial.');
  reports.forEach(r => {
    lines.push(
      '',
      `■ ${r.name}  [${r.plan}]`,
      `  Tenant ID        : ${r.id}`,
      `  Status trial     : ${r.trialText}`,
      `  Admin HRD        : ${r.adminNames} — login terakhir ${fmt(r.adminLogin)}`,
      `  SOP diunggah     : ${r.sops.length} / ${TRIAL_SOP_LIMIT}`,
      `  Karyawan         : ${r.employees.length} / ${TRIAL_EMPLOYEE_LIMIT} ditambahkan · ${r.invited} diundang · ${r.active} sudah buat password`,
      `  Menonton video   : ${r.watched} karyawan`,
      `  Kuis dikerjakan  : ${r.quiz.total} · lulus ${r.quiz.lulus} · remedial ${r.quiz.remedial} · tidak lulus ${r.quiz.tidakLulus}`,
      `  Sertifikat terbit: ${r.quiz.sertifikat}`,
      `  Aktivitas terakhir: ${fmt(r.lastActivity)}`,
    );
    r.alerts.forEach(a => lines.push(`  ⚠️  ${a}`));
    if (detail) {
      if (r.sops.length) {
        lines.push('  SOP:');
        r.sops.forEach(s => lines.push(`    - ${s.title} (${fmt(s.createdAt)})`));
      }
      if (r.employees.length) {
        lines.push('  Karyawan:');
        r.employees.forEach(e => lines.push(`    - ${e.name} (${e.dept || '-'}) — ${e.status}, login terakhir ${fmt(e.lastLogin)}`));
      }
    }
  });
  return lines.join('\n');
}

function formatHtml(reports) {
  const row = (label, value) => `<tr><td style="padding:4px 12px 4px 0;color:#64748b;white-space:nowrap;vertical-align:top">${label}</td><td style="padding:4px 0;color:#0f172a">${value}</td></tr>`;
  const sections = reports.map(r => `
    <div style="border:1px solid #e2e8f0;border-radius:10px;padding:18px 20px;margin-bottom:16px">
      <div style="font-size:16px;font-weight:700;color:#0f172a">${escapeHtml(r.name)} <span style="font-size:12px;color:#2563eb;font-weight:600">· ${escapeHtml(r.plan)}</span></div>
      <div style="font-size:13px;color:#b45309;margin:4px 0 12px">Trial ${escapeHtml(r.trialText)}</div>
      ${r.alerts.map(a => `<div style="background:#fef3c7;color:#92400e;font-size:13px;padding:8px 10px;border-radius:6px;margin-bottom:6px">⚠️ ${escapeHtml(a)}</div>`).join('')}
      <table style="font-size:13px;border-collapse:collapse;margin-top:8px">
        ${row('Admin HRD', `${escapeHtml(r.adminNames)} — login terakhir ${fmt(r.adminLogin)}`)}
        ${row('SOP diunggah', `${r.sops.length} / ${TRIAL_SOP_LIMIT}`)}
        ${row('Karyawan', `${r.employees.length} / ${TRIAL_EMPLOYEE_LIMIT} ditambahkan · ${r.invited} diundang · ${r.active} sudah buat password`)}
        ${row('Menonton video', `${r.watched} karyawan`)}
        ${row('Kuis', `${r.quiz.total} dikerjakan · ${r.quiz.lulus} lulus · ${r.quiz.remedial} remedial · ${r.quiz.tidakLulus} tidak lulus`)}
        ${row('Sertifikat terbit', r.quiz.sertifikat)}
        ${row('Aktivitas terakhir', fmt(r.lastActivity))}
      </table>
      ${r.sops.length ? `<div style="font-size:12px;color:#64748b;margin-top:12px;font-weight:700">SOP</div><ul style="font-size:13px;margin:4px 0 0;padding-left:18px">${r.sops.map(s => `<li>${escapeHtml(s.title)} <span style="color:#94a3b8">(${fmt(s.createdAt)})</span></li>`).join('')}</ul>` : ''}
      ${r.employees.length ? `<div style="font-size:12px;color:#64748b;margin-top:12px;font-weight:700">Karyawan</div><ul style="font-size:13px;margin:4px 0 0;padding-left:18px">${r.employees.map(e => `<li>${escapeHtml(e.name)} (${escapeHtml(e.dept || '-')}) — ${escapeHtml(e.status)}, login terakhir ${fmt(e.lastLogin)}</li>`).join('')}</ul>` : ''}
    </div>`).join('');
  return `
    <div style="font-family:Arial,sans-serif;max-width:640px;margin:0 auto;color:#0f172a">
      <h2 style="font-size:18px;margin:0 0 4px">Laporan Trial myAxara</h2>
      <div style="font-size:13px;color:#64748b;margin-bottom:18px">${new Date().toLocaleString('id-ID', { timeZone: 'Asia/Jakarta', weekday: 'long', day: 'numeric', month: 'long', year: 'numeric', hour: '2-digit', minute: '2-digit' })} WIB</div>
      ${sections || '<p style="font-size:13px">Tidak ada tenant trial.</p>'}
      <div style="font-size:11px;color:#94a3b8;margin-top:12px">Dikirim otomatis setiap pagi oleh backend myAxara.</div>
    </div>`;
}

module.exports = { collectTrialReports, formatText, formatHtml };
