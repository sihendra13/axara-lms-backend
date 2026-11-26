const { exec } = require('child_process');
const fs = require('fs');
const path = require('path');
const os = require('os');
const { promisify } = require('util');
const { v4: uuidv4 } = require('uuid');
const { supabaseAdmin } = require('../config/database');

const execAsync = promisify(exec);
const SLIDES_BUCKET = 'slides';

async function ensureSlidesBucket() {
  const { data: buckets } = await supabaseAdmin.storage.listBuckets();
  const exists = buckets?.some(b => b.name === SLIDES_BUCKET);
  if (!exists) {
    await supabaseAdmin.storage.createBucket(SLIDES_BUCKET, { public: true });
  }
}

async function convertPptxToSlides(fileBuffer) {
  const id = uuidv4();
  await ensureSlidesBucket();

  // Buat direktori sementara untuk proses konversi
  const tempDir = path.join(os.tmpdir(), `ppt-${id}`);
  await fs.promises.mkdir(tempDir, { recursive: true });

  const inputPptxPath = path.join(tempDir, 'presentation.pptx');
  await fs.promises.writeFile(inputPptxPath, fileBuffer);

  try {
    // 1. Konversi PPTX ke PDF menggunakan LibreOffice headless
    // Gunakan user installation terpisah di /tmp agar LibreOffice aman berjalan di container
    const libreOfficeHome = '/tmp/libreoffice-home';
    const libreOfficeCmd = `libreoffice --headless -env:UserInstallation=file://${libreOfficeHome} --convert-to pdf "${inputPptxPath}" --outdir "${tempDir}"`;
    
    await execAsync(libreOfficeCmd, { timeout: 120000 });

    const pdfPath = path.join(tempDir, 'presentation.pdf');
    if (!fs.existsSync(pdfPath)) {
      throw new Error('LibreOffice gagal menghasilkan file PDF dari presentasi.');
    }

    // 2. Ekstrak setiap halaman PDF menjadi PNG menggunakan pdftoppm (resolusi 150 DPI)
    const slidePrefix = path.join(tempDir, 'slide');
    const pdftoppmCmd = `pdftoppm -png -r 150 "${pdfPath}" "${slidePrefix}"`;
    await execAsync(pdftoppmCmd, { timeout: 120000 });

    // 3. Baca semua file slide yang dihasilkan
    const dirFiles = await fs.promises.readdir(tempDir);
    const pngFiles = dirFiles
      .filter(f => f.startsWith('slide-') && f.endsWith('.png'))
      .sort((a, b) => a.localeCompare(b, undefined, { numeric: true, sensitivity: 'base' }));

    if (pngFiles.length === 0) {
      throw new Error('Tidak ada slide PNG yang dihasilkan dari konversi.');
    }

    // 4. Upload setiap PNG ke Supabase storage bucket 'slides'
    const slideUrls = [];
    for (let i = 0; i < pngFiles.length; i++) {
      const filePath = path.join(tempDir, pngFiles[i]);
      const fileContent = await fs.promises.readFile(filePath);
      const supabasePath = `${id}/slide-${i + 1}.png`;

      const { error } = await supabaseAdmin.storage
        .from(SLIDES_BUCKET)
        .upload(supabasePath, fileContent, {
          contentType: 'image/png',
          cacheControl: '3600',
          upsert: false
        });

      if (error) {
        throw new Error(`Upload slide ${i + 1} ke Supabase gagal: ${error.message}`);
      }

      const { data: urlData } = supabaseAdmin.storage
        .from(SLIDES_BUCKET)
        .getPublicUrl(supabasePath);

      slideUrls.push(urlData.publicUrl);
    }

    return {
      id,
      slideCount: slideUrls.length,
      slideUrls
    };
  } finally {
    // Bersihkan file sementara
    try {
      await fs.promises.rm(tempDir, { recursive: true, force: true });
    } catch (cleanupErr) {
      console.warn('Gagal membersihkan tempDir:', cleanupErr.message);
    }
  }
}

module.exports = {
  convertPptxToSlides
};
