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

// Render gibi yerlerde botu açık saymaları için küçük sayfa
if (process.env.PORT) http.createServer((_, res) => res.end("Multiverse Jukebox calisiyor")).listen(process.env.PORT);

(async () => {
  hazirla().catch((e) => console.error("Yedek indirici kurulamadı:", e.message)); // botu bekletmez
  const tebhos = new Tebhos(token);
  tebhos.jukebox = new Jukebox(tebhos);
  await tebhos.baglan();
})().catch((e) => { console.error(e.message); process.exit(1); });
