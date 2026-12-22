// TEBHOS bağlantısı (docs.tebhos.com): mesaj alma, mesaj yazma, ses odasında çalma
const { Room, RoomEvent, AudioSource, AudioFrame, LocalAudioTrack, TrackPublishOptions, TrackSource, EncryptionType, defaultE2EEOptions } = require("@livekit/rtc-node");
const { Hata } = require("./jukebox");
const { sesParcalari } = require("./ses");

const ADRES = process.env.TEBHOS_API || "https://api.tebhos.com";
const BOS_BEKLEME = 120000; // sıra bitince odada kalma süresi
const YALNIZ_BEKLEME = 60000; // odada kimse kalmayınca kalma süresi
const HAZIR_BEKLEME = Number(process.env.HAZIR_BEKLEME) || 30000; // TEBHOS cevap vermezse yeniden denenir
const ADRESIM = process.env.RENDER_EXTERNAL_URL; // Render bunu kendisi verir
const uyu = (ms) => new Promise((r) => setTimeout(r, ms));
const siraSilHatasi = (metin) => Object.assign(new Hata(metin), { siraSil: true });

class Tebhos {
  constructor(token) {
    this.token = token;
    this.jukebox = null;
    this.oturum = null;
    this.no = null;
    this.ben = null;
    this.kisiler = new Map(); // connection_id -> { sunucuId, kanalId, kisi }
    this.kanallar = new Map(); // ses kanalı id -> bitrate
    this.sesler = new Map(); // sunucuId -> bağlı ses odası
    this.acilan = new Map(); // sunucuId -> odaya giriş işlemi (Promise)
    this.bekleyen = new Map(); // sunucuId -> ses izni bekleyen istek
  }

  // ---------- Mesaj yazma ----------
  async yaz(kanalId, metin) {
    for (let deneme = 0; deneme < 3; deneme++) {
      const r = await fetch(`${ADRES}/v1/channels/${kanalId}/messages`, {
        method: "POST",
        headers: { Authorization: `Bot ${this.token}`, "Content-Type": "application/json" },
        body: JSON.stringify({ content: metin.slice(0, 3900), allowed_mentions: {} }),
        signal: AbortSignal.timeout(15000),
      });
      if (r.status === 429) {
        const b = await r.json().catch(() => ({}));
        await uyu((b.retry_after || 2) * 1000);
        continue;
      }
      if (!r.ok) throw new Error(`Mesaj yazılamadı: ${r.status} ${await r.text()}`);
      return;
    }
    throw new Error("Mesaj yazılamadı: hız sınırı");
  }

  // ---------- Bağlantı ----------
  async baglan() {
    for (let bekle = 2000; ; bekle = Math.min(bekle * 2, 60000)) {
      try {
        const bilgi = await (await fetch(`${ADRES}/.well-known/tebhos`, { signal: AbortSignal.timeout(15000) })).json();
        const u = new URL(bilgi.endpoints.gateway);
        u.searchParams.set("v", "1");
        u.searchParams.set("encoding", "json");
        const { kod, neden, acildi } = await this.soket(u);
        console.log(`TEBHOS bağlantısı kapandı (${kod} ${neden}), yeniden bağlanılıyor...`);
        if (kod === 4004) {
          console.error("TOKEN YANLIŞ. TEBHOS'ta yeni token alıp tekrar gir.");
          process.exit(1);
        }
        if (kod === 4007) this.oturum = null;
        if (acildi) bekle = 1000;
      } catch (e) {
        console.error("TEBHOS'a bağlanılamadı:", e.message);
      }
      await uyu(bekle);
    }
  }

  soket(url) {
    return new Promise((bitti) => {
      const ws = (this.ws = new WebSocket(url));
      let kalp, cevap = true, acildi = false, kapandi = false;
      const son = (kod, neden) => {
        if (kapandi) return;
        kapandi = true;
        clearInterval(kalp);
        clearTimeout(hazir);
        bitti({ kod, neden, acildi });
      };
      // TEBHOS giriş isteğini cevapsız bırakabiliyor; sonsuza dek beklemek yerine yeniden bağlan
      const hazir = setTimeout(() => {
        if (acildi) return;
        this.oturum = null;
        try { ws.close(); } catch { /* zaten kapalı */ }
        son(0, "giriş cevabı gelmedi");
      }, HAZIR_BEKLEME);
      const kimlik = () => this.gonder(2, { token: this.token, properties: { os: process.platform, browser: "multiverse-jukebox", device: "multiverse-jukebox" } });
      const at = () => this.gonder(1, this.no);
      ws.onmessage = (ev) => {
        if (kapandi) return;
        const p = JSON.parse(ev.data);
        if (p.op === 10) {
          kalp = setInterval(() => {
            if (!cevap) { ws.close(); return son(0, "cevap gelmedi"); }
            cevap = false;
            at();
          }, p.d.heartbeat_interval);
          if (this.oturum) this.gonder(6, { token: this.token, session_id: this.oturum, seq: this.no });
          else { this.no = null; kimlik(); }
        } else if (p.op === 11) cevap = true;
        else if (p.op === 1) at();
        else if (p.op === 7) { ws.close(); son(0, "sunucu istedi"); }
        else if (p.op === 9) { this.oturum = null; this.no = null; kimlik(); }
        else if (p.op === 12) this.sesReddi(p.d);
        else if (p.op === 0) {
          if (p.t === "READY" || p.t === "RESUMED") acildi = true;
          try { this.olay(p.t, p.d); } catch (e) { console.error("Olay hatası:", p.t, e); }
          if (Number.isInteger(p.s)) this.no = p.s;
        }
      };
      ws.onclose = (ev) => son(ev.code, ev.reason);
      ws.onerror = () => {};
    });
  }

  gonder(op, d) {
    if (this.ws?.readyState !== WebSocket.OPEN) return;
    this.ws.send(JSON.stringify({ op, d }));
  }

  olay(ad, d) {
    if (ad === "READY") {
      this.oturum = d.session_id;
      this.ben = d.user.id;
      this.kisiler.clear();
      for (const id of [...this.sesler.keys()]) this.sesKoptu(id); // eski oturumun ses bağlantıları geçersiz
      console.log(`✅ ${d.user.username} TEBHOS'a bağlandı!`);
      for (const g of d.guilds || []) this.sunucu(g);
    } else if (ad === "GUILD_CREATE" || ad === "GUILD_SYNC") this.sunucu(d);
    else if (ad === "CHANNEL_CREATE" || ad === "CHANNEL_UPDATE") this.kanal(d);
    else if (ad === "VOICE_STATE_UPDATE") this.sesDurumu(d);
    else if (ad === "VOICE_SERVER_UPDATE") this.sesIzni(d);
    else if (ad === "MESSAGE_CREATE" && d.guild_id) {
      this.jukebox.mesajGeldi({
        metin: d.content,
        kanalId: d.channel_id,
        sunucuId: d.guild_id,
        yazanId: d.author.id,
        yazan: d.member?.nick || d.author.global_name || d.author.username,
        botMu: !!d.author.bot || !!d.webhook_id,
      }).catch((e) => console.error("Komut hatası:", e.message));
    }
  }

  kanal(k) { if (k.type === 2) this.kanallar.set(k.id, k.bitrate || 64000); }

  sunucu(g) {
    const id = g.id || g.guild_id;
    for (const k of g.channels || []) this.kanal(k);
    if (!g.voice_states) return;
    for (const [c, v] of this.kisiler) if (v.sunucuId === id) this.kisiler.delete(c);
    for (const v of g.voice_states) if (v.channel_id) this.kisiler.set(v.connection_id, { sunucuId: id, kanalId: v.channel_id, kisi: v.user_id });
  }

  // ---------- Ses odası ----------
  sesKanali(mesaj) {
    for (const v of this.kisiler.values()) if (v.sunucuId === mesaj.sunucuId && v.kisi === mesaj.yazanId) return v.kanalId;
    return null;
  }

  sesteMi(mesaj) { return !!this.sesKanali(mesaj); }

  sesDurumu(v) {
    if (v.channel_id) this.kisiler.set(v.connection_id, { sunucuId: v.guild_id, kanalId: v.channel_id, kisi: v.user_id });
    else this.kisiler.delete(v.connection_id);
    const ses = this.sesler.get(v.guild_id);
    if (!ses) return;
    if (v.connection_id === ses.baglantiId) {
      if (!v.channel_id) return this.sesKoptu(v.guild_id); // biri botu odadan attı
      ses.kanalId = v.channel_id;
    }
    // Odada kimse kalmadıysa bir süre sonra çık
    const biri = [...this.kisiler.values()].some((k) => k.kanalId === ses.kanalId && k.kisi !== this.ben);
    clearTimeout(ses.yalniz);
    if (!biri) ses.yalniz = setTimeout(() => { this.jukebox.durdur(v.guild_id); this.ayril(v.guild_id, true); }, YALNIZ_BEKLEME);
  }

  sesIzni(d) {
    const istek = this.bekleyen.get(d.guild_id);
    if (istek && istek.kanalId === d.channel_id) {
      this.bekleyen.delete(d.guild_id);
      return istek.tamam(d);
    }
    const ses = this.sesler.get(d.guild_id);
    if (ses && ses.baglantiId === d.connection_id && d.token) {
      // Bot başka odaya taşındı veya ses bölgesi değişti
      ses.kanalId = d.channel_id;
      this.odayaBaglan(ses, d).catch((e) => { console.error("Ses taşıma hatası:", e.message); this.sesKoptu(d.guild_id); });
    } else if (!ses) {
      this.gonder(4, { guild_id: d.guild_id, channel_id: null, connection_id: d.connection_id }); // geç kalan izin
    }
  }

  sesReddi(d) {
    console.error("Ses reddi:", d.code, d.message);
    const metin = d.code === "VOICE_CHANNEL_FULL" ? "🚫 Ses odası dolu." : "🚫 Bu ses odası botları kabul etmiyor (P2P açık). Başka bir ses odası dene.";
    const ilk = this.bekleyen.keys().next(); // ret mesajında oda yazmaz, ilk bekleyene aittir
    if (ilk.done) return;
    const istek = this.bekleyen.get(ilk.value);
    this.bekleyen.delete(ilk.value);
    istek.hata(siraSilHatasi(metin));
  }

  async odayaBaglan(ses, izin) {
    const eski = ses.oda;
    const oda = new Room();
    ses.oda = oda;
    eski?.disconnect().catch(() => {});
    const secenek = { autoSubscribe: false, dynacast: false };
    if (izin.e2ee_key) {
      secenek.encryption = {
        encryptionType: EncryptionType.GCM,
        keyProviderOptions: { ...defaultE2EEOptions.keyProviderOptions, sharedKey: new TextEncoder().encode(izin.e2ee_key) },
      };
    }
    await oda.connect(izin.endpoint, izin.token, secenek);
    const kaynak = new AudioSource(48000, 2, 400);
    const yayin = new TrackPublishOptions({
      source: TrackSource.SOURCE_MICROPHONE,
      dtx: false,
      red: false,
      audioEncoding: { maxBitrate: BigInt(this.kanallar.get(ses.kanalId) || 64000) },
    });
    await oda.localParticipant.publishTrack(LocalAudioTrack.createAudioTrack("muzik", kaynak), yayin);
    if (ses.kapali || ses.oda !== oda) { oda.disconnect().catch(() => {}); return; }
    ses.kaynak = kaynak;
    oda.on(RoomEvent.Disconnected, () => {
      if (ses.oda === oda && !ses.kapali) { console.error("Ses sunucusu bağlantısı koptu"); this.sesKoptu(ses.sunucuId); }
    });
  }

  hazirlan(mesaj) { this.sesAc(mesaj).catch(() => {}); } // hata olursa çalma sırasında kullanıcıya söylenir

  sesAc(mesaj) {
    const id = mesaj.sunucuId;
    if (this.acilan.has(id)) return this.acilan.get(id);
    const is = this.odayaGir(mesaj).finally(() => this.acilan.delete(id));
    this.acilan.set(id, is);
    return is;
  }

  async odayaGir(mesaj) {
    const id = mesaj.sunucuId;
    const acik = this.sesler.get(id);
    if (acik) { clearTimeout(acik.bos); return acik; }
    const kanalId = this.sesKanali(mesaj);
    if (!kanalId) throw siraSilHatasi("🔊 Seni ses odasında bulamadım. Odaya girip tekrar dene.");
    const izin = await new Promise((tamam, hata) => {
      const saat = setTimeout(() => {
        this.bekleyen.delete(id);
        hata(siraSilHatasi("🚫 Ses odasına giremedim. Botun rolünde **Bağlan** ve **Konuş** izinleri açık mı?"));
      }, 12000);
      const bitir = (f) => (x) => { clearTimeout(saat); f(x); };
      this.bekleyen.set(id, { kanalId, tamam: bitir(tamam), hata: bitir(hata) });
      this.gonder(4, { guild_id: id, channel_id: kanalId, self_mute: false, self_deaf: true, self_video: false, self_stream: false });
    });
    const ses = { sunucuId: id, yaziKanali: mesaj.kanalId, kanalId, baglantiId: izin.connection_id, oda: null, kaynak: null, kapali: false };
    this.sesler.set(id, ses);
    try {
      await this.odayaBaglan(ses, izin);
    } catch (e) {
      console.error("Ses sunucusu hatası:", e.message);
      this.gonder(4, { guild_id: id, channel_id: null, connection_id: ses.baglantiId });
      this.sesKapat(id, ses);
      throw siraSilHatasi("⚠️ Ses odasına bağlanırken sorun çıktı, tekrar dene.");
    }
    return ses;
  }

  async sesCal(mesaj, sarki, signal) {
    const ses = await this.sesAc(mesaj);
    if (signal.aborted) return;
    let kaynak;
    // Ses bağlantısı koparsa gönderme işlemi hiç bitmeyebilir, durdurulunca beklemeyi bırak
    const yaDaDur = (is) => new Promise((tamam, hata) => {
      const kes = () => tamam();
      signal.addEventListener("abort", kes, { once: true });
      is.then(tamam, hata).finally(() => signal.removeEventListener("abort", kes));
    });
    for await (const parca of sesParcalari(sarki, signal)) {
      if (ses.kapali) return;
      kaynak = ses.kaynak;
      await yaDaDur(kaynak.captureFrame(new AudioFrame(parca, 48000, 2, parca.length / 2)));
    }
    if (!kaynak || ses.kapali) return;
    if (signal.aborted) kaynak.clearQueue();
    else await yaDaDur(Promise.race([uyu(5000), kaynak.waitForPlayout()]));
  }

  ayril(id, hemen) {
    if (this.acilan.has(id)) {
      // Odaya giriş sürüyor: bitince, bu arada yeni şarkı açılmadıysa çık
      this.acilan.get(id).then(() => { if (!this.jukebox.oda(id).calan) this.ayril(id, hemen); }, () => {});
      return;
    }
    const ses = this.sesler.get(id);
    if (!ses) return;
    clearTimeout(ses.bos);
    if (!hemen) { ses.bos = setTimeout(() => this.ayril(id, true), BOS_BEKLEME); return; }
    this.gonder(4, { guild_id: id, channel_id: null, connection_id: ses.baglantiId });
    this.sesKapat(id, ses);
  }

  // Bulunduğu sunucu botu kapatırken odadakilere haber verir
  async kapan() {
    const sesler = [...this.sesler.values()];
    const uyandir = ADRESIM ? ` Uyandırmak için şu linki aç, 1 dakika bekle: ${ADRESIM}` : "";
    await Promise.race([uyu(5000), Promise.allSettled(sesler.map((s) => {
      this.ayril(s.sunucuId, true);
      return this.yaz(s.yaziKanali, `😴 Bot kapatıldı veya yeniden başlatılıyor.${uyandir}`);
    }))]);
  }

  sesKoptu(id) {
    const ses = this.sesler.get(id);
    if (!ses) return;
    this.sesKapat(id, ses);
    this.jukebox.durdur(id);
  }

  sesKapat(id, ses) {
    ses.kapali = true;
    clearTimeout(ses.bos);
    clearTimeout(ses.yalniz);
    this.sesler.delete(id);
    ses.oda?.disconnect().catch(() => {});
  }
}

module.exports = { Tebhos };
