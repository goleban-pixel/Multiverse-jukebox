// Müziğin kaynağı: SoundCloud. Şarkıyı bulur, sesini alır, ffmpeg ile çözer.
// Doğrudan yol olmazsa yedek olarak yt-dlp kullanılır.
const { spawn } = require("child_process");
const fs = require("fs");
const path = require("path");
const { Readable } = require("stream");
const { pipeline } = require("stream/promises");

const API = process.env.SOUNDCLOUD_API || "https://api-v2.soundcloud.com";
const SITE = process.env.SOUNDCLOUD_SITE || "https://soundcloud.com/";
const TARAYICI = { "user-agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36" };
const FFMPEG = require("ffmpeg-static") || "ffmpeg";

async function al(url, signal) {
  const saat = AbortSignal.timeout(15000);
  const r = await fetch(url, { headers: TARAYICI, signal: signal ? AbortSignal.any([signal, saat]) : saat });
  if (!r.ok) throw Object.assign(new Error(`HTTP ${r.status}: ${new URL(url).host}`), { durum: r.status });
  return r;
}

// ---------- SoundCloud ----------
let anahtar = null; // sitenin herkese verdiği client_id
async function anahtarAl() {
  const html = await (await al(SITE)).text();
  const dosyalar = [...html.matchAll(/<script[^>]+src="([^"]+)"/g)].map((m) => m[1]).reverse();
  for (const d of dosyalar) {
    const js = await al(new URL(d, SITE).href).then((r) => r.text()).catch(() => "");
    const m = js.match(/client_id\s*:\s*"([0-9a-zA-Z]{32})"/);
    if (m) return m[1];
  }
  throw new Error("SoundCloud anahtarı bulunamadı");
}

async function api(adres, sorgu = {}) {
  for (let deneme = 0; ; deneme++) {
    anahtar ??= anahtarAl().catch((e) => { anahtar = null; throw e; });
    const u = new URL(adres, API);
    for (const [k, v] of Object.entries({ ...sorgu, client_id: await anahtar })) if (v) u.searchParams.set(k, v);
    try {
      return await (await al(u.href)).json();
    } catch (e) {
      if (deneme || (e.durum !== 401 && e.durum !== 403)) throw e;
      anahtar = null; // anahtar eskimiş, yenisini al
    }
  }
}

// Çalınabilir ses adresleri. 30 saniyelik tanıtımlar ve şifreli olanlar alınmaz.
function kanallar(t) {
  const sira = { progressive: 0, hls: 1 };
  return (t.media?.transcodings || [])
    .filter((x) => x.format?.protocol in sira && !x.snipped && !/\/preview\/|encrypted/.test(x.url) && !/^abr/.test(x.preset || ""))
    .sort((a, b) => sira[a.format.protocol] - sira[b.format.protocol]);
}

const calinir = (t) => t?.kind === "track" && t.policy !== "SNIP" && t.policy !== "BLOCK" && kanallar(t).length > 0;
const cevir = (t) => ({
  ad: t.user?.username && !t.title.includes(" - ") ? `${t.user.username} - ${t.title}` : t.title,
  saniye: Math.round((t.duration || 0) / 1000),
  link: t.permalink_url,
  parca: t,
});

const sade = (s) => s.toLocaleLowerCase("tr").normalize("NFD").replace(/[\u0300-\u036f]/g, "").replace(/ı/g, "i");
const BASKA = /remix|cover|karaoke|nightcore|slowed|sped ?up|speed ?up|8d|instrumental|mashup|bass ?boost|reverb|enstrumantal/;

// İstenen şarkıya en çok benzeyeni seçer; istenmedikçe remix ve cover'ları sona atar
function enIyisi(liste, metin) {
  const q = sade(metin);
  const kelimeler = q.split(/[^\p{L}\p{N}]+/u).filter((k) => k.length > 1);
  const puan = (t) => {
    const ad = sade(`${t.title} ${t.user?.username || ""} ${t.publisher_metadata?.artist || ""}`);
    let p = kelimeler.filter((k) => ad.includes(k)).length * 2;
    if (BASKA.test(ad) && !BASKA.test(q)) p -= 5;
    if (t.duration < 60000 || t.duration > 900000) p -= 3;
    return p;
  };
  return liste.filter(calinir).map((t, i) => ({ t, p: puan(t) - i * 0.1 })).sort((a, b) => b.p - a.p)[0]?.t;
}

async function ara(metin) {
  try {
    const r = await api("/search/tracks", { q: metin, limit: 20 });
    const t = enIyisi(r.collection || [], metin);
    return t && cevir(t);
  } catch (e) {
    console.error("Doğrudan arama olmadı, yedek deneniyor:", e.message);
    return yedekAra(metin);
  }
}

async function linktenBul(link) {
  if (new URL(link).hostname === "on.soundcloud.com") link = (await al(link)).url;
  const t = await api("/resolve", { url: link });
  return calinir(t) ? cevir(t) : null;
}

// Şarkının sesini parça parça verir
async function* indir(t, signal) {
  let sonHata = new Error("çalınabilir adres yok");
  for (const k of kanallar(t)) {
    let basladi = false;
    try {
      const { url } = await api(k.url, { track_authorization: t.track_authorization });
      if (k.format.protocol === "progressive") {
        const r = await fetch(url, { headers: TARAYICI, signal });
        if (!r.ok) throw new Error(`HTTP ${r.status}`);
        for await (const b of r.body) { basladi = true; yield b; }
        return;
      }
      const liste = (await (await al(url, signal)).text()).split(/\r?\n/);
      if (liste.some((s) => s.startsWith("#EXT-X-KEY") && !s.includes("METHOD=NONE"))) throw new Error("şifreli yayın");
      const bas = liste.map((s) => s.match(/^#EXT-X-MAP:.*URI="([^"]+)"/)?.[1]).find(Boolean);
      const parcalar = [bas, ...liste.filter((s) => s && !s.startsWith("#"))].filter(Boolean);
      for (const p of parcalar) {
        const adres = new URL(p, url).href;
        const r = await al(adres, signal).catch((e) => { if (signal.aborted) throw e; return al(adres, signal); });
        yield Buffer.from(await r.arrayBuffer());
        basladi = true;
      }
      return;
    } catch (e) {
      if (signal.aborted || basladi) throw e;
      sonHata = e;
    }
  }
  throw sonHata;
}

// ---------- Yedek: yt-dlp ----------
const DOSYA = {
  "win32-x64": "yt-dlp.exe",
  "linux-x64": "yt-dlp_linux",
  "linux-arm64": "yt-dlp_linux_aarch64",
  "darwin-x64": "yt-dlp_macos",
  "darwin-arm64": "yt-dlp_macos",
}[`${process.platform}-${process.arch}`];
const YTDLP = process.env.YTDLP_YOLU || path.join(__dirname, DOSYA || "yt-dlp");
const ORTAK = ["--no-playlist", "--no-warnings", "--quiet"];

let kurulum = null; // resmî GitHub sayfasından bir kez indirilir
function hazirla() {
  return (kurulum ??= kur().catch((e) => { kurulum = null; throw e; }));
}
async function kur() {
  if (fs.existsSync(YTDLP)) return;
  if (!DOSYA) throw new Error("bu cihaz desteklenmiyor");
  const r = await fetch(`https://github.com/yt-dlp/yt-dlp/releases/latest/download/${DOSYA}`);
  if (!r.ok) throw new Error(`HTTP ${r.status}`);
  const gecici = YTDLP + ".indiriliyor";
  await pipeline(Readable.fromWeb(r.body), fs.createWriteStream(gecici));
  fs.chmodSync(gecici, 0o755);
  fs.renameSync(gecici, YTDLP);
}

async function yedekAra(metin) {
  await hazirla();
  return new Promise((tamam, hata) => {
    // 45 saniyeden kısa olanlar tanıtımdır, atlanır
    const p = spawn(YTDLP, [...ORTAK, "--match-filters", "duration>45", "--dump-json", "--", `scsearch5:${metin}`]);
    let cikti = "", sorun = "";
    const saat = setTimeout(() => p.kill(), 60000);
    p.stdout.on("data", (d) => { cikti += d; if (cikti.includes("\n")) p.kill(); }); // ilk uygun sonuç yeter
    p.stderr.on("data", (d) => (sorun += d));
    p.on("error", (e) => { clearTimeout(saat); hata(e); });
    p.on("close", () => {
      clearTimeout(saat);
      if (!cikti.includes("\n")) return sorun ? hata(new Error(sorun.trim())) : tamam(undefined);
      try {
        const v = JSON.parse(cikti.split("\n")[0]);
        tamam({ ad: v.title, saniye: Math.round(v.duration || 0), link: v.webpage_url });
      } catch (e) { hata(e); }
    });
  });
}

async function* yedekIndir(link, signal) {
  await hazirla();
  const p = spawn(YTDLP, [...ORTAK, "-f", "bestaudio/best", "-o", "-", "--", link], { stdio: ["ignore", "pipe", "pipe"] });
  let sorun = "", geldi = false;
  p.stderr.on("data", (d) => { sorun = (sorun + d).slice(-500); });
  p.on("error", (e) => { sorun = e.message; p.stdout.destroy(); });
  const kes = () => p.kill("SIGKILL");
  signal.addEventListener("abort", kes, { once: true });
  try {
    for await (const b of p.stdout) { geldi = true; yield b; }
  } finally {
    signal.removeEventListener("abort", kes);
    kes();
  }
  if (!geldi && !signal.aborted) throw new Error("yedek de olmadı: " + sorun.trim());
}

// ---------- Çözme ----------
const PARCA = 3840; // 20 ms: 48000 Hz, stereo, 16 bit

async function* coz(girdi, signal) {
  const p = spawn(FFMPEG, ["-loglevel", "error", "-i", "pipe:0", "-vn", "-f", "s16le", "-ar", "48000", "-ac", "2", "pipe:1"], { stdio: ["pipe", "pipe", "pipe"] });
  const dur = new AbortController();
  let sorun = "", girdiHatasi = null, geldi = false, kalan = Buffer.alloc(0);
  p.stderr.on("data", (d) => { sorun = (sorun + d).slice(-500); });
  p.on("error", (e) => { sorun = e.message; p.stdout.destroy(); });
  const besle = pipeline(Readable.from(girdi(dur.signal)), p.stdin).catch((e) => { girdiHatasi = e; p.stdin.destroy(); });
  const kapat = () => { dur.abort(); p.kill("SIGKILL"); };
  signal.addEventListener("abort", kapat, { once: true });
  const saat = setTimeout(kapat, 45000); // 45 saniye hiç ses gelmezse vazgeç
  try {
    for await (const veri of p.stdout) {
      if (!geldi) { geldi = true; clearTimeout(saat); }
      kalan = kalan.length ? Buffer.concat([kalan, veri]) : veri;
      let i = 0;
      for (; i + PARCA <= kalan.length; i += PARCA) {
        if (signal.aborted) return;
        // Int16Array hizalı bellek istediği için kopyalanır
        yield new Int16Array(new Uint8Array(kalan.subarray(i, i + PARCA)).buffer);
      }
      kalan = kalan.subarray(i);
    }
  } catch (e) {
    if (!signal.aborted) throw e;
  } finally {
    clearTimeout(saat);
    signal.removeEventListener("abort", kapat);
    kapat();
  }
  await besle;
  if (signal.aborted) return;
  if (!geldi) throw Object.assign(new Error(`Ses alınamadı: ${girdiHatasi?.message || sorun.trim()}`), { sessiz: true });
  if (girdiHatasi && girdiHatasi.code !== "EPIPE" && girdiHatasi.code !== "ERR_STREAM_PREMATURE_CLOSE") console.error("Şarkı yarıda kesildi:", girdiHatasi.message);
}

// Şarkının sesini 20 ms'lik parçalar halinde verir
async function* sesParcalari(sarki, signal) {
  if (sarki.parca) {
    try {
      yield* coz((s) => indir(sarki.parca, s), signal);
      return;
    } catch (e) {
      if (!e.sessiz || signal.aborted) throw e;
      console.error(e.message, "- yedek deneniyor");
    }
  }
  yield* coz((s) => yedekIndir(sarki.link, s), signal);
}

module.exports = { hazirla, ara, linktenBul, sesParcalari, enIyisi };
