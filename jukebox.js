// MULTIVERSE JUKEBOX - müzik beyni
// Komutları anlar, şarkıyı bulur, sırayı yönetir. TEBHOS bağlantısı index.js'tedir.

const EN_FAZLA_SIRA = 50;
const ZAMAN_ASIMI = 10000;

const YARDIM = [
  "🎵 **Multiverse Jukebox**",
  "!çal <şarkı adı> → şarkıyı bulup çalar",
  "!çal <YouTube, Spotify veya SoundCloud linki> → o şarkıyı açar",
  "!geç → sıradaki şarkıya geçer",
  "!dur → müziği kapatır, sırayı siler",
  "!sıra → bekleyen şarkılar",
  "!şimdi → şu an çalan şarkı",
].join("\n");

// "!ÇAL", "!Çal" ve "!cal" aynı komut sayılsın
function sadelestir(s) {
  return s.normalize("NFC").toLocaleLowerCase("tr")
    .replace(/ç/g, "c").replace(/ş/g, "s").replace(/ı/g, "i").replace(/ğ/g, "g");
}

function sure(sn) {
  if (!sn) return "?";
  const s = Math.floor(sn / 3600), d = Math.floor((sn % 3600) / 60), k = String(sn % 60).padStart(2, "0");
  return s ? `${s}:${String(d).padStart(2, "0")}:${k}` : `${d}:${k}`;
}

function linkMi(metin) {
  const t = metin.replace(/^<|>$/g, "");
  if (/^https?:\/\//i.test(t)) { try { return new URL(t); } catch { return null; } }
  if (/^((www|m|music)\.)?(youtube\.com|youtu\.be)\/|^open\.spotify\.com\//i.test(t)) return new URL("https://" + t);
  return null;
}

function youtubeId(u) {
  const h = u.hostname.replace(/^(www|m|music)\./, "");
  let id = null;
  if (h === "youtu.be") id = u.pathname.split("/")[1];
  else if (h === "youtube.com") id = u.searchParams.get("v") || (u.pathname.match(/^\/(?:shorts|live|embed)\/([^/]+)/) || [])[1];
  return id && /^[\w-]{11}$/.test(id) ? id : null;
}

class Hata extends Error {} // kullanıcıya aynen gösterilecek hatalar

async function indir(url) {
  const r = await fetch(url, {
    headers: { "user-agent": "Mozilla/5.0", "accept-language": "tr" },
    signal: AbortSignal.timeout(ZAMAN_ASIMI),
  });
  if (!r.ok) throw new Error(`HTTP ${r.status}: ${url}`);
  return r;
}

// Spotify linki -> "Sanatçı Şarkı". Ses Spotify'dan alınmaz, aynı şarkı SoundCloud'da aranır.
async function spotifyAdi(u, al = indir) {
  if (u.hostname === "spotify.link") u = new URL((await al(u.href)).url);
  const m = u.pathname.match(/\/track\/([A-Za-z0-9]{22})/);
  if (u.hostname !== "open.spotify.com" || !m) {
    throw new Hata("❌ Spotify'dan sadece tek şarkı linki açabiliyorum (liste, albüm veya podcast olmaz).");
  }
  try {
    const html = await (await al(`https://open.spotify.com/embed/track/${m[1]}`)).text();
    const json = html.match(/<script id="__NEXT_DATA__"[^>]*>([\s\S]*?)<\/script>/);
    const e = JSON.parse(json[1]).props.pageProps.state.data.entity;
    const ad = e.name || e.title;
    if (ad) return [(e.artists || []).map((a) => a.name).join(" "), ad].filter(Boolean).join(" ");
  } catch { /* aşağıdaki yedek yol denenir */ }
  const o = await (await al(`https://open.spotify.com/oembed?url=https://open.spotify.com/track/${m[1]}`)).json();
  if (!o.title) throw new Error("Spotify şarkı adını vermedi");
  return o.title;
}

// YouTube linki -> şarkının adı. YouTube'dan ses alınmaz, aynı şarkı SoundCloud'da aranır.
async function youtubeAdi(id, al = indir) {
  const o = await (await al(`https://www.youtube.com/oembed?format=json&url=https://www.youtube.com/watch?v=${id}`)).json();
  // "(Official Video)", "[Lyrics]" gibi ekler aramayı bozar
  const ad = o.title.replace(/[([][^)\]]*(official|video|audio|lyric|klip|clip|hd|4k|söz)[^)\]]*[)\]]/gi, " ").replace(/\s+/g, " ").trim() || o.title;
  const kanal = (o.author_name || "").replace(/ - Topic$/i, "");
  return / [-–|] /.test(ad) ? ad : `${kanal} ${ad}`.trim();
}

async function sarkiBul(metin, kaynak = require("./ses"), al = indir) {
  const u = linkMi(metin);
  if (!u) return kaynak.ara(metin);
  if (/(^|\.)soundcloud\.com$/.test(u.hostname)) {
    const sarki = await kaynak.linktenBul(u.href);
    if (!sarki) throw new Hata("❌ Bu SoundCloud linkinde çalınabilir tek bir şarkı bulamadım.");
    return sarki;
  }
  if (/(^|\.)spotify\.(com|link)$/.test(u.hostname)) return kaynak.ara(await spotifyAdi(u, al));
  const id = youtubeId(u);
  if (!id) throw new Hata("❌ Bu linki açamıyorum. YouTube, Spotify veya SoundCloud şarkı linki at ya da şarkının adını yaz.");
  return kaynak.ara(await youtubeAdi(id, al));
}

/*
  platform.yaz(kanalId, metin)            -> ZORUNLU: kanala mesaj yazar
  platform.sesCal(mesaj, sarki, signal)   -> ZORUNLU: ses odasında çalar, şarkı bitince biter, signal iptal olunca susar
  platform.sesteMi(mesaj)                 -> isteyen kişi bir ses odasında mı?
  platform.hazirlan(mesaj)                -> ses odasına önceden girmeye başlar
  platform.ayril(odaId, hemen)            -> ses odasından çıkar (hemen=false ise biraz bekler)
*/
class Jukebox {
  constructor(platform, { bul = sarkiBul } = {}) {
    this.p = platform;
    this.bul = bul;
    this.odalar = new Map(); // her sunucunun sırası ayrı
  }

  oda(id) {
    if (!this.odalar.has(id)) this.odalar.set(id, { sira: [], calan: null, iptal: null, nesil: 0, kuyruk: Promise.resolve() });
    return this.odalar.get(id);
  }

  // mesaj: { metin, kanalId, sunucuId, yazan, botMu }
  async mesajGeldi(mesaj) {
    if (mesaj.botMu || !mesaj.metin) return;
    const m = mesaj.metin.trim().match(/^!(\S+)\s*([\s\S]*)$/);
    if (!m) return;
    const komut = sadelestir(m[1]), arg = m[2].trim();
    const oda = this.oda(mesaj.sunucuId || mesaj.kanalId);
    const yaz = (t) => this.p.yaz(mesaj.kanalId, t);

    if (komut === "cal") {
      if (!arg) return yaz("🎵 Ne çalayım? Örnek: `!çal Tarkan Kuzu Kuzu`");
      if (this.p.sesteMi && !this.p.sesteMi(mesaj)) return yaz("🔊 Önce bir ses odasına gir, sonra tekrar yaz.");
      // Aramalar sırayla yapılır ki şarkılar istenme sırasıyla çalsın
      const nesil = oda.nesil;
      this.p.hazirlan?.(mesaj); // şarkı aranırken bot odaya girmeye başlar
      const is = oda.kuyruk.then(() => this.ekle(oda, mesaj, arg, yaz, nesil));
      oda.kuyruk = is.catch(() => {});
      return is;
    }
    if (komut === "gec") {
      if (!oda.calan) return yaz("Şu an çalan bir şey yok.");
      const ad = oda.calan.ad;
      oda.iptal.abort();
      return yaz(`⏭️ Geçildi: ${ad}`);
    }
    if (komut === "dur") {
      oda.nesil++;
      oda.sira.length = 0;
      if (oda.iptal) oda.iptal.abort();
      this.p.ayril?.(mesaj.sunucuId || mesaj.kanalId, true);
      return yaz("⏹️ Müzik kapandı, sıra temizlendi.");
    }
    if (komut === "sira") {
      if (!oda.calan) return yaz("Sıra boş. `!çal şarkı adı` yazarak başlat.");
      const liste = oda.sira.slice(0, 10).map((x, i) => `${i + 1}. ${x.sarki.ad} (${sure(x.sarki.saniye)})`);
      if (oda.sira.length > 10) liste.push(`...ve ${oda.sira.length - 10} şarkı daha`);
      return yaz([`▶️ Çalan: ${oda.calan.ad}`, ...liste].join("\n"));
    }
    if (komut === "simdi") return yaz(oda.calan ? `▶️ ${oda.calan.ad} (${sure(oda.calan.saniye)})\n${oda.calan.link}` : "Şu an çalan bir şey yok.");
    if (komut === "jukebox") return yaz(YARDIM);
  }

  async ekle(oda, mesaj, arg, yaz, nesil) {
    if (oda.sira.length >= EN_FAZLA_SIRA) return yaz(`Sıra dolu (${EN_FAZLA_SIRA} şarkı).`);
    const vazgec = () => { if (!oda.calan) this.p.ayril?.(mesaj.sunucuId || mesaj.kanalId, false); };
    let sarki;
    try {
      sarki = await this.bul(arg);
    } catch (e) {
      vazgec();
      if (e instanceof Hata) return yaz(e.message);
      console.error("Arama hatası:", e);
      return yaz("⚠️ Şarkıyı ararken sorun çıktı, birazdan tekrar dene.");
    }
    if (nesil !== oda.nesil) return vazgec(); // arama sürerken !dur yazıldı
    if (!sarki) vazgec();
    if (!sarki) return yaz("❌ Bu isimde bir şarkı bulamadım.");
    oda.sira.push({ sarki, mesaj });
    if (oda.calan) return yaz(`➕ Sıraya eklendi (${oda.sira.length}.): ${sarki.ad}`);
    this.dongu(oda, mesaj.sunucuId || mesaj.kanalId).catch((e) => console.error("Çalma hatası:", e));
  }

  async dongu(oda, odaId) {
    while (oda.sira.length) {
      const { sarki, mesaj } = oda.sira.shift();
      const iptal = new AbortController();
      oda.calan = sarki;
      oda.iptal = iptal;
      try {
        await this.p.yaz(mesaj.kanalId, `🎶 Şimdi çalıyor: ${sarki.ad} (${sure(sarki.saniye)}) — isteyen: ${mesaj.yazan}\n${sarki.link}`);
        if (!iptal.signal.aborted) {
          await this.p.sesCal(mesaj, sarki, iptal.signal);
        }
      } catch (e) {
        if (!iptal.signal.aborted) {
          if (e.siraSil) oda.sira.length = 0;
          console.error("Çalma hatası:", e.message);
          await Promise.resolve(this.p.yaz(mesaj.kanalId, e instanceof Hata ? e.message : `⚠️ ${sarki.ad} çalınamadı.`)).catch(() => {});
        }
      }
      oda.calan = null;
      oda.iptal = null;
    }
    this.p.ayril?.(odaId, false);
  }

  // Bot odadan atılınca veya bağlantı ölünce sessizce durur
  durdur(odaId) {
    const oda = this.oda(odaId);
    oda.nesil++;
    oda.sira.length = 0;
    if (oda.iptal) oda.iptal.abort();
  }
}

module.exports = { Jukebox, Hata, sarkiBul, spotifyAdi, youtubeAdi, youtubeId, linkMi };
