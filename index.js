// MULTIVERSE JUKEBOX - botu başlatır
const http = require("http");
const { Jukebox } = require("./jukebox");
const { Tebhos } = require("./tebhos");
const { hazirla } = require("./ses");

const token = (process.env.TEBHOS_BOT_TOKEN || "").trim();
if (!token) {
  console.error("TEBHOS_BOT_TOKEN boş. Bot tokenini bu isimle gir.");
  process.exit(1);
}

// Tek bir hata botu kapatmasın
process.on("unhandledRejection", (e) => console.error("Beklenmeyen hata:", e));
process.on("uncaughtException", (e) => console.error("Beklenmeyen hata:", e));
console.log("Bot başlıyor...");
setInterval(() => console.log(`Bellek: ${Math.round(process.memoryUsage().rss / 1048576)} MB`), 10 * 60000).unref();

// Render gibi yerlerde botu açık saymaları için küçük sayfa
if (process.env.PORT) http.createServer((_, res) => res.end("Multiverse Jukebox calisiyor")).listen(process.env.PORT, "0.0.0.0");

// Ücretsiz Render 15 dakika istek almayınca botu uyutur.
// Bot 5 dakikada bir kendi adresine istek atıp hep açık kalır. Adresi Render kendisi verir.
const ADRESIM = process.env.RENDER_EXTERNAL_URL;
if (ADRESIM) {
  let sorunlu = false;
  setInterval(async () => {
    try {
      const r = await fetch(ADRESIM, { signal: AbortSignal.timeout(20000) });
      await r.text();
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      sorunlu = false;
    } catch (e) {
      if (!sorunlu) console.error("Uyanık tutma isteği olmadı:", e.message);
      sorunlu = true;
    }
  }, Number(process.env.UYANIK_ARALIK) || 5 * 60000);
  console.log("Uyanık tutma açık.");
}

(async () => {
  hazirla().catch((e) => console.error("Yedek indirici kurulamadı:", e.message)); // botu bekletmez
  const tebhos = new Tebhos(token);
  tebhos.jukebox = new Jukebox(tebhos);
  process.on("SIGTERM", async () => {
    console.log("KAPATILDI: Render botu durdurdu (uyku veya yeni kurulum).");
    await tebhos.kapan().catch(() => {});
    process.exit(0);
  });
  await tebhos.baglan();
})().catch((e) => { console.error(e.message); process.exit(1); });
