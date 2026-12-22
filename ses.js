// Şarkının sesini indirip çözer: yt-dlp (indirici) + ffmpeg (çözücü)
const { spawn } = require("child_process");
const fs = require("fs");
const path = require("path");
const { Readable } = require("stream");
const { pipeline } = require("stream/promises");

const FFMPEG = require("ffmpeg-static") || "ffmpeg";
const DOSYA = {
  "win32-x64": "yt-dlp.exe",
  "linux-x64": "yt-dlp_linux",
  "linux-arm64": "yt-dlp_linux_aarch64",
  "darwin-x64": "yt-dlp_macos",
  "darwin-arm64": "yt-dlp_macos",
}[`${process.platform}-${process.arch}`];
const YTDLP = process.env.YTDLP_YOLU || path.join(__dirname, DOSYA || "yt-dlp");

// yt-dlp ilk açılışta resmî GitHub sayfasından bir kez indirilir
async function hazirla() {
  if (fs.existsSync(YTDLP)) return;
  if (!DOSYA) throw new Error("Bu cihazda ses çalma desteklenmiyor. Windows, Mac veya Linux bilgisayar gerekli.");
  console.log("Ses indirici ilk kez kuruluyor, biraz bekle...");
  const r = await fetch(`https://github.com/yt-dlp/yt-dlp/releases/latest/download/${DOSYA}`);
  if (!r.ok) throw new Error(`yt-dlp indirilemedi: HTTP ${r.status}`);
  const gecici = YTDLP + ".indiriliyor";
  await pipeline(Readable.fromWeb(r.body), fs.createWriteStream(gecici));
  fs.chmodSync(gecici, 0o755);
  fs.renameSync(gecici, YTDLP);
}

const ORTAK = ["--no-playlist", "--no-warnings", "--quiet", "--js-runtimes", `node:${process.execPath}`];

function soundcloudAra(metin) {
  return new Promise((tamam, hata) => {
    const p = spawn(YTDLP, [...ORTAK, "--flat-playlist", "--dump-json", "--", `scsearch1:${metin}`]);
    let cikti = "", sorun = "";
    const saat = setTimeout(() => p.kill(), 30000);
    p.stdout.on("data", (d) => (cikti += d));
    p.stderr.on("data", (d) => (sorun += d));
    p.on("error", (e) => { clearTimeout(saat); hata(e); });
    p.on("close", () => {
      clearTimeout(saat);
      if (!cikti.trim()) return sorun ? hata(new Error(sorun.trim())) : tamam(undefined);
      try {
        const v = JSON.parse(cikti.trim().split("\n")[0]);
        tamam({ ad: v.title, saniye: Math.round(v.duration || 0), link: v.webpage_url || v.url });
      } catch (e) { hata(e); }
    });
  });
}

const PARCA = 3840; // 20 ms: 48000 Hz, stereo, 16 bit

// Linkin sesini 20 ms'lik parçalar halinde verir. Hiç ses gelmezse hata fırlatır.
async function* sesParcalari(link, signal) {
  const indir = spawn(YTDLP, [...ORTAK, "-f", "bestaudio[ext=webm]/bestaudio/best", "-o", "-", "--", link], { stdio: ["ignore", "pipe", "pipe"] });
  const coz = spawn(FFMPEG, ["-loglevel", "error", "-i", "pipe:0", "-vn", "-f", "s16le", "-ar", "48000", "-ac", "2", "pipe:1"], { stdio: ["pipe", "pipe", "pipe"] });
  let sorun = "";
  const not = (d) => { sorun = (sorun + d).slice(-1000); };
  indir.stderr.on("data", not);
  coz.stderr.on("data", not);
  indir.on("error", (e) => { not(e.message); coz.stdin.end(); });
  coz.on("error", (e) => { not(e.message); coz.stdout.destroy(); });
  coz.stdin.on("error", () => {}); // şarkı yarıda kesilince normal
  indir.stdout.on("error", () => {});
  indir.stdout.pipe(coz.stdin);
  const kapat = () => { indir.kill("SIGKILL"); coz.kill("SIGKILL"); };
  signal.addEventListener("abort", kapat, { once: true });
  const saat = setTimeout(kapat, 45000); // 45 saniye hiç ses gelmezse vazgeç
  let geldi = false, kalan = Buffer.alloc(0);
  try {
    for await (const veri of coz.stdout) {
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
  if (!geldi && !signal.aborted) throw new Error("Ses alınamadı: " + sorun.trim());
}

module.exports = { hazirla, soundcloudAra, sesParcalari };
