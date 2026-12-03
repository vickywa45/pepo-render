// Build & uji Flutter untuk proyek user Pepo (pepo370) — dijalankan GitHub Actions (workflow flutter.yml), dipicu Pepo
// lewat alat build_flutter. Alur: ambil tugas (/api/flutter/worker) → unduh zip proyek → lengkapi folder android/ bila
// belum ada → flutter pub get → flutter analyze → flutter test (bila ada test/) → flutter build apk (release, arm64)
// → unggah APK ke alamat sekali pakai → laporkan log tiap langkah langsung ke Pepo.
// LOG ACTIONS SENGAJA BERSIH (repo publik): tidak mencetak kode, isi log build, URL, atau token — hanya tahap & angka.
// Perintah Flutter dijalankan TANPA token di environment (skrip Gradle proyek user tidak bisa membacanya).
const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');

const API = (process.env.PEPO_API || 'https://pepoai.id').replace(/\/+$/, '');
const TOKEN = process.env.PEPO_RENDER_TOKEN || '';
const JOB = process.env.JOB_ID || '';
const SAMPLE = process.env.SAMPLE === '1';
const WORK = path.join(process.env.RUNNER_TEMP || '/tmp', 'pepo-flutter');
const log = (...a) => console.log('[flutter]', ...a);
const clean = (s) => String(s || '').replace(/https?:\/\/\S+/g, '[url]').replace(/[A-Za-z0-9_-]{32,}/g, '[…]').slice(0, 240);

// env untuk perintah Flutter: tanpa rahasia
const SAFE_ENV = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/TOKEN|SECRET|PEPO_|GITHUB_TOKEN|ACTIONS_RUNTIME|ACTIONS_ID_TOKEN/i.test(k)));

function run(cmd, args, cwd, timeoutMs) {
  return new Promise((resolve) => {
    let out = '';
    const p = spawn(cmd, args, { cwd, env: SAFE_ENV, shell: false });
    const add = (d) => { out += d.toString(); if (out.length > 400_000) out = out.slice(-300_000); };
    p.stdout.on('data', add);
    p.stderr.on('data', add);
    const t = setTimeout(() => { out += `\n[dihentikan: melewati ${Math.round(timeoutMs / 60000)} menit]`; p.kill('SIGKILL'); }, timeoutMs);
    p.on('close', (code) => { clearTimeout(t); resolve({ code: code ?? 1, out: tidy(out, cwd) }); });
    p.on('error', (e) => { clearTimeout(t); resolve({ code: 1, out: String(e && e.message) }); });
  });
}
// buang path mesin & kode warna; sisakan path relatif proyek
function tidy(s, cwd) {
  let t = String(s || '').replace(/\x1b\[[0-9;]*[A-Za-z]/g, '');
  if (cwd) t = t.split(cwd + '/').join('').split(cwd).join('.');
  return t.replace(/\/home\/runner\/[^\s:'"]*/g, (m) => '…/' + m.split('/').slice(-2).join('/'));
}

async function api(method, body) {
  if (SAMPLE) return {};
  const url = `${API}/api/flutter/worker` + (method === 'GET' ? `?id=${encodeURIComponent(JOB)}` : '');
  const r = await fetch(url, { method, headers: { 'x-pepo-render-token': TOKEN, ...(body ? { 'Content-Type': 'application/json' } : {}) }, body: body ? JSON.stringify({ id: JOB, ...body }) : undefined });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(`Pepo menjawab ${r.status}${j && j.error ? ' (' + j.error + ')' : ''}`);
  return j;
}
const report = (b) => api('POST', b).catch((e) => log('lapor gagal:', clean(e.message)));

function findRoot(dir) {
  if (fs.existsSync(path.join(dir, 'pubspec.yaml'))) return dir;
  for (const d of fs.readdirSync(dir)) {
    const p = path.join(dir, d);
    if (fs.statSync(p).isDirectory() && fs.existsSync(path.join(p, 'pubspec.yaml'))) return p;
  }
  return null;
}
const countRe = (s, re) => (String(s).match(re) || []).length;
const listTests = (root) => {
  const out = [];
  const walk = (d) => { if (!fs.existsSync(d)) return; for (const f of fs.readdirSync(d)) { const p = path.join(d, f); if (fs.statSync(p).isDirectory()) walk(p); else if (/_test\.dart$/.test(f)) out.push(p); } };
  walk(path.join(root, 'test'));
  return out;
};

async function main() {
  if (!SAMPLE) {
    if (!/^[0-9a-f-]{36}$/i.test(JOB)) throw new Error('JOB_ID tidak valid');
    if (TOKEN.length < 16) throw new Error('Secret PEPO_RENDER_TOKEN belum diisi');
  }
  fs.rmSync(WORK, { recursive: true, force: true });
  fs.mkdirSync(WORK, { recursive: true });
  const ver = await run('flutter', ['--version'], WORK, 120_000);
  const flutterVer = (ver.out.match(/Flutter\s+([\d.]+)/) || [])[1] || '?';
  log('Flutter', flutterVer);

  let root;
  let apkSlot = null;
  if (SAMPLE) {
    // Uji mesin tanpa Pepo: proyek contoh bawaan Flutter + satu tes
    const c = await run('flutter', ['create', '--platforms=android', '--project-name', 'pepo_sample', 'sample'], WORK, 300_000);
    if (c.code) throw new Error('flutter create gagal');
    root = path.join(WORK, 'sample');
  } else {
    const job = await api('GET');
    apkSlot = job.apk || null;
    await report({ status: 'running', stage: 'mengunduh proyek', flutter: flutterVer });
    const r = await fetch(job.srcUrl);
    if (!r.ok) throw new Error('Zip proyek tidak bisa diunduh');
    const zipFile = path.join(WORK, 'src.zip');
    fs.writeFileSync(zipFile, Buffer.from(await r.arrayBuffer()));
    const srcDir = path.join(WORK, 'src');
    fs.mkdirSync(srcDir);
    const uz = await run('unzip', ['-q', '-o', zipFile, '-d', srcDir], WORK, 120_000);
    if (uz.code) throw new Error('Zip proyek rusak');
    root = findRoot(srcDir);
    if (!root) throw new Error('pubspec.yaml tidak ditemukan di proyek');
  }

  // Lengkapi kerangka Android bila proyek hanya berisi pubspec.yaml + lib/ (tanpa menimpa file yang ada)
  if (!fs.existsSync(path.join(root, 'android'))) {
    await report({ status: 'running', stage: 'menyiapkan folder android' });
    const hadTest = fs.existsSync(path.join(root, 'test', 'widget_test.dart'));
    const spec = fs.readFileSync(path.join(root, 'pubspec.yaml'), 'utf8');
    let name = ((spec.match(/^name:\s*([A-Za-z0-9_]+)/m) || [])[1] || 'pepo_app').toLowerCase();
    if (!/^[a-z][a-z0-9_]*$/.test(name)) name = 'pepo_app';
    const c = await run('flutter', ['create', '--platforms=android', '--org', 'id.pepoai.app', '--project-name', name, '.'], root, 300_000);
    if (c.code) { await report({ status: 'failed', stage: 'menyiapkan folder android', error: 'flutter create gagal: ' + c.out.slice(-1500) }); return; }
    // tes contoh bawaan "flutter create" merujuk MyApp & counter; buang bila bukan milik user supaya tidak gagal palsu
    if (!hadTest) fs.rmSync(path.join(root, 'test', 'widget_test.dart'), { force: true });
  }

  const res = { status: 'running' };
  await report({ status: 'running', stage: 'flutter pub get' });
  const pub = await run('flutter', ['pub', 'get'], root, 6 * 60_000);
  res.pub = { ran: true, ok: pub.code === 0, log: pub.out.slice(-8000) };
  log('pub get', pub.code === 0 ? 'ok' : 'gagal');
  if (pub.code) { await report({ ...res, status: 'done', stage: 'selesai (pub get gagal)' }); return; }

  await report({ status: 'running', stage: 'flutter analyze', pub: res.pub });
  const an = await run('flutter', ['analyze', '--no-fatal-infos', '--no-fatal-warnings', '--no-pub'], root, 6 * 60_000);
  const errs = countRe(an.out, /^\s*error\s+•/gm), warns = countRe(an.out, /^\s*warning\s+•/gm);
  res.analyze = { ran: true, ok: errs === 0 && an.code === 0, errors: errs, warnings: warns, log: an.out.slice(-10_000) };
  log('analyze: error', errs, 'warning', warns);

  const tests = listTests(root);
  if (tests.length) {
    await report({ status: 'running', stage: `flutter test (${tests.length} file)`, analyze: res.analyze });
    const t = await run('flutter', ['test', '--no-pub', '--reporter', 'expanded'], root, 10 * 60_000);
    const last = [...t.out.matchAll(/\+(\d+)(?: ~\d+)?(?: -(\d+))?:/g)].pop();
    res.test = { ran: true, ok: t.code === 0, passed: last ? +last[1] : 0, failed: last && last[2] ? +last[2] : (t.code ? 1 : 0), log: t.out.slice(-10_000) };
    log('test: lulus', res.test.passed, 'gagal', res.test.failed);
  } else res.test = { ran: false, ok: true, log: '' };

  await report({ status: 'running', stage: 'flutter build apk', analyze: res.analyze, test: res.test });
  const b = await run('flutter', ['build', 'apk', '--release', '--target-platform', 'android-arm64', '--no-pub'], root, 20 * 60_000);
  const apk = path.join(root, 'build', 'app', 'outputs', 'flutter-apk', 'app-release.apk');
  const built = b.code === 0 && fs.existsSync(apk);
  res.build = { ran: true, ok: built, log: b.out.slice(-10_000) };
  log('build apk', built ? 'ok' : 'gagal');
  if (built) {
    const size = fs.statSync(apk).size;
    log('ukuran APK', (size / 1048576).toFixed(1), 'MB');
    if (apkSlot) {
      const up = await fetch(apkSlot.signedUrl, { method: 'PUT', headers: { 'Content-Type': 'application/vnd.android.package-archive', 'x-upsert': 'true' }, body: fs.readFileSync(apk) });
      if (up.ok) { res.apkUrl = apkSlot.publicUrl; res.apkSize = size; } else { res.build.log += `\n[APK jadi, tapi gagal diunggah: HTTP ${up.status}]`; log('unggah APK gagal', up.status); }
    }
  }
  await report({ ...res, status: 'done', stage: 'selesai' });
  log('selesai');
  if (SAMPLE && !(res.pub.ok && res.analyze.ok && built)) process.exit(1);
}

main().catch(async (e) => {
  log('gagal:', clean(e && e.message));
  await report({ status: 'failed', error: clean(e && e.message) });
  process.exit(1);
});
