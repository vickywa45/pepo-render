// Uji tampilan preview Sistem Pepo (pepo362) — dijalankan GitHub Actions (workflow shot.yml), dipicu Pepo sebelum rilis
// Sistem (Pepo / PepsSpace / PepsOS). Alur: ambil tugas dari Pepo (/api/system/shot/worker) → buka tiap halaman preview di
// Chromium ukuran HP & desktop → kumpulkan error JavaScript, error konsol, dan permintaan gagal → unggah screenshot ke
// alamat sekali pakai → lapor hasil.
// LOG SENGAJA BERSIH (repo publik): tidak mencetak URL, isi halaman, atau token. Hanya progres & jumlah temuan.
const { chromium } = require('playwright');

const API = (process.env.PEPO_API || 'https://pepoai.id').replace(/\/+$/, '');
const TOKEN = process.env.PEPO_RENDER_TOKEN || '';
const JOB = process.env.JOB_ID || '';
const clean = (s) => String(s || '').replace(/https?:\/\/\S+/g, '[url]').replace(/[A-Za-z0-9_-]{32,}/g, '[…]').slice(0, 240);
const log = (...a) => console.log('[shot]', ...a);
const VIEWS = { hp: { width: 390, height: 844, deviceScaleFactor: 2, isMobile: true, hasTouch: true }, desktop: { width: 1366, height: 860, deviceScaleFactor: 1 } };

async function api(method, body) {
  const url = `${API}/api/system/shot/worker` + (method === 'GET' ? `?id=${encodeURIComponent(JOB)}` : '');
  const r = await fetch(url, { method, headers: { 'x-pepo-render-token': TOKEN, ...(body ? { 'Content-Type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(`Pepo menjawab ${r.status}${j && j.error ? ' (' + j.error + ')' : ''}`);
  return j;
}

async function main() {
  if (!/^[0-9a-f-]{36}$/i.test(JOB)) throw new Error('JOB_ID tidak valid');
  if (TOKEN.length < 16) throw new Error('Secret PEPO_RENDER_TOKEN belum diisi');
  const job = await api('GET');
  const origin = new URL(job.url).origin;
  if (!/^https:\/\/[A-Za-z0-9-]+\.vercel\.app$/.test(origin)) throw new Error('Alamat preview bukan deployment Vercel');
  await api('POST', { id: JOB, status: 'running' }).catch(() => null);
  const browser = await chromium.launch();
  const pages = [];
  for (const path of job.paths) {
    const res = { path, status: 0, shots: {}, pageErrors: [], consoleErrors: [], failed: [] };
    for (const [view, opt] of Object.entries(VIEWS)) {
      const ctx = await browser.newContext({ viewport: { width: opt.width, height: opt.height }, deviceScaleFactor: opt.deviceScaleFactor, isMobile: !!opt.isMobile, hasTouch: !!opt.hasTouch, locale: 'id-ID' });
      // Header lewat-proteksi Vercel HANYA untuk alamat preview itu sendiri (tidak ke situs pihak ketiga)
      if (job.bypass) await ctx.route('**/*', (route) => {
        const u = route.request().url();
        if (u.startsWith(origin + '/') || u === origin) return route.continue({ headers: { ...route.request().headers(), 'x-vercel-protection-bypass': job.bypass } });
        return route.continue();
      });
      const page = await ctx.newPage();
      const add = (arr, s) => { const t = String(s || '').replace(origin, '').slice(0, 240); if (t && !arr.includes(t) && arr.length < 8) arr.push(t); };
      page.on('pageerror', (e) => add(res.pageErrors, e && e.message));
      page.on('console', (m) => { if (m.type() === 'error') add(res.consoleErrors, m.text()); });
      page.on('requestfailed', (r) => { if (r.url().startsWith(origin)) add(res.failed, `${r.method()} ${r.url()} (${(r.failure() && r.failure().errorText) || 'gagal'})`); });
      page.on('response', (r) => { if (r.url().startsWith(origin) && r.status() >= 400 && r.request().resourceType() !== 'document') add(res.failed, `${r.status()} ${r.url()}`); });
      try {
        const resp = await page.goto(origin + path, { waitUntil: 'domcontentloaded', timeout: 45_000 });
        if (view === 'hp' || !res.status) res.status = resp ? resp.status() : 0;
        await page.waitForLoadState('networkidle', { timeout: 12_000 }).catch(() => null);
        await page.waitForTimeout(1500);
        const slot = job.slots.find((s) => s.path === path && s.view === view);
        if (slot) {
          const buf = await page.screenshot({ type: 'jpeg', quality: 72, fullPage: false });
          const up = await fetch(slot.signedUrl, { method: 'PUT', headers: { 'Content-Type': 'image/jpeg', 'x-upsert': 'true' }, body: buf });
          if (up.ok) res.shots[view] = slot.publicUrl;
        }
      } catch (e) {
        add(res.pageErrors, 'Halaman tidak selesai dibuka: ' + clean(e && e.message));
      }
      await ctx.close();
    }
    pages.push(res);
    log(`halaman ${pages.length}/${job.paths.length}: HTTP ${res.status}, error JS ${res.pageErrors.length}, konsol ${res.consoleErrors.length}, gagal ${res.failed.length}`);
  }
  await browser.close();
  await api('POST', { id: JOB, status: 'done', pages });
  log('selesai');
}

main().catch(async (e) => {
  log('gagal:', clean(e && e.message));
  await api('POST', { id: JOB, status: 'failed', error: clean(e && e.message) }).catch(() => null);
  process.exit(1);
});
