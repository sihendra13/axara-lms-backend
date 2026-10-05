// Laporan aktivitas tenant trial — untuk memantau apakah calon klien benar-benar mencoba.
//
// Pemakaian:
//   node scripts/trial-report.js                 → semua tenant trial (bukan demo, belum berbayar)
//   node scripts/trial-report.js <tenant_id>     → satu tenant (boleh tenant apa pun)
//   node scripts/trial-report.js --detail        → tambah daftar karyawan per tenant
//
// Hanya membaca data, tidak mengubah apa pun.
require('dotenv').config();
const { createClient } = require('@supabase/supabase-js');

const TRIAL_SOP_LIMIT = 5;
const TRIAL_EMPLOYEE_LIMIT = 20;
const MAX_RETAKE = 3;

const supabase = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_SERVICE_KEY);
const args = process.argv.slice(2);
const detail = args.includes('--detail');
const tenantArg = args.find(a => !a.startsWith('--'));

const fmt = (d) => d ? new Date(d).toLocaleString('id-ID', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' }) : '-';
const latest = (...dates) => dates.filter(Boolean).map(d => new Date(d)).sort((a, b) => b - a)[0] || null;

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

async function report(tenant, authUsers) {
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

  // Status karyawan
  const empRows = (emps || []).map(e => {
    const u = authUsers.get(String(e.email).toLowerCase());
    const status = !u ? 'belum diundang'
      : u.user_metadata?.password_set ? 'aktif'
      : u.invited_at ? 'diundang, belum buat password' : 'aktif';
    return { ...e, status, lastLogin: u?.last_sign_in_at || null };
  });
  const invited = empRows.filter(e => e.status !== 'belum diundang').length;
  const active = empRows.filter(e => e.status === 'aktif').length;

  // Hasil kuis — dinormalkan sama seperti UI (skor < passing = remedial, retake ≥ 3 = tidak lulus)
  let lulus = 0, remedial = 0, tidakLulus = 0, sertifikat = 0;
  (subs || []).forEach(s => {
    const failed = Number(s.post_score) < passing;
    if (failed && Number(s.retake_count || 0) >= MAX_RETAKE) tidakLulus++;
    else if (failed) remedial++;
    else lulus++;
    if (s.cert_status === 'approved') sertifikat++;
  });
  const watched = new Set((progress || []).filter(p => Number(p.progress) > 0).map(p => p.employee_name)).size;

  const adminLogin = latest(...(admins || []).map(a => authUsers.get(String(a.email).toLowerCase())?.last_sign_in_at));
  const lastActivity = latest(
    adminLogin,
    ...(sops || []).map(s => s.created_at),
    ...(emps || []).map(e => e.created_at),
    ...(subs || []).map(s => s.updated_at || s.created_at),
    ...(progress || []).map(p => p.updated_at),
    ...empRows.map(e => e.lastLogin),
  );

  const daysLeft = tenant.trial_ends_at
    ? Math.ceil((new Date(tenant.trial_ends_at) - Date.now()) / 86400000) : null;
  const trialText = tenant.is_demo ? 'demo'
    : daysLeft === null ? 'berbayar'
    : daysLeft > 0 ? `sisa ${daysLeft} hari (s/d ${fmt(tenant.trial_ends_at)})` : `BERAKHIR ${fmt(tenant.trial_ends_at)}`;

  console.log(`\n■ ${tenant.name}  [${tenant.plan}]`);
  console.log(`  Tenant ID        : ${tid}`);
  console.log(`  Status trial     : ${trialText}`);
  console.log(`  Admin HRD        : ${(admins || []).map(a => a.name).join(', ') || '-'} — login terakhir ${fmt(adminLogin)}`);
  console.log(`  SOP diunggah     : ${(sops || []).length} / ${TRIAL_SOP_LIMIT}`);
  console.log(`  Karyawan         : ${empRows.length} / ${TRIAL_EMPLOYEE_LIMIT} ditambahkan · ${invited} diundang · ${active} sudah buat password`);
  console.log(`  Menonton video   : ${watched} karyawan`);
  console.log(`  Kuis dikerjakan  : ${(subs || []).length} · lulus ${lulus} · remedial ${remedial} · tidak lulus ${tidakLulus}`);
  console.log(`  Sertifikat terbit: ${sertifikat}`);
  console.log(`  Aktivitas terakhir: ${fmt(lastActivity)}`);

  if (detail) {
    if (sops?.length) {
      console.log('  SOP:');
      sops.forEach(s => console.log(`    - ${s.title} (${fmt(s.created_at)})`));
    }
    if (empRows.length) {
      console.log('  Karyawan:');
      empRows.forEach(e => console.log(`    - ${e.name} (${e.dept || '-'}) — ${e.status}, login terakhir ${fmt(e.lastLogin)}`));
    }
  }
}

async function main() {
  let query = supabase.from('tenants').select('id, name, plan, is_demo, trial_ends_at, created_at').order('created_at');
  query = tenantArg ? query.eq('id', tenantArg) : query.eq('is_demo', false).not('trial_ends_at', 'is', null);
  const { data: tenants, error } = await query;
  if (error) throw error;
  if (!tenants.length) {
    console.log(tenantArg ? 'Tenant tidak ditemukan.' : 'Tidak ada tenant trial.');
    return;
  }
  const authUsers = await loadAuthUsers();
  console.log(`Laporan trial — ${new Date().toLocaleString('id-ID')}`);
  for (const t of tenants) await report(t, authUsers);
  console.log('');
}

main().catch(err => {
  console.error('Gagal membuat laporan:', err.message || err);
  process.exit(1);
});
