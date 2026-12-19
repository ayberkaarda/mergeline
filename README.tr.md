<div align="center">

# Mergeline

**Local-first, ortak çalışmaya açık bir editör: her tarayıcı belgenin tamamını tutar ve IndexedDB'ye kaydeder, düzenlemeler hiçbir zaman ağı beklemez; küçük bir relay ikili (binary) CRDT delta'larını iletir, böylece çevrimdışı düzenlenen kopyalar yeniden bağlandığında aynı metinde buluşur.**

[English](README.md) | Türkçe

[![CI](https://github.com/ayberkaarda/mergeline/actions/workflows/ci.yml/badge.svg)](https://github.com/ayberkaarda/mergeline/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

<img src="docs/images/app/editor-dark.png" alt="Koyu temada Mergeline editörü: solda bu tarayıcıda saklanan beş belgeyi gösteren belge listesi, başlıklar, paragraflar ve madde işaretli listeler içeren açık 'Kitchen renovation plan' belgesi, paragraf, H1-H3 ve listeler için bir blok araç çubuğu, başlık çubuğunda 'Synced' durumu, 'End-to-end encrypted' rozeti, iki ortak çalışanın yüzü ve Share düğmesi, metinde onların imleçleri ve bir seçim, altta da belgenin bu tarayıcıya kaydedildiğini söyleyen bir durum satırı" width="900">

</div>

> **Yayın öncesi.** `main` dalında olanlar: çalışma alanı, relay, Docker Compose yığını ve CI (P0); TipTap, IndexedDB kalıcılığı ve kurulabilir çevrimdışı PWA ile yalnızca yerel çalışan editör (P1); WebSocket üzerinden relay odalarıyla özel bir ikili senkronizasyon protokolü, SQLite veya Postgres'te salt eklemeli (append-only) bir güncelleme günlüğü ve snapshot'lara sıkıştırma (P2); iki ila dört simüle istemcinin kendi ağ kabloları arkasında düzenleme yaptığı ve bir rozetin yakınsamayı bildirdiği Lab sayfası (P3); CI'da ve her gece çalışan bir yakınsama fuzz testi, OpenTelemetry ile relay telemetrisi ve bir Grafana panosu (P5); koyu ve açık temalı tasarım sistemi; Rust ile yazılmış, WebAssembly'ye derlenen ve Yjs'e karşı benchmark'lanan kendi FugueMax metin CRDT'si (M1 modülü); ve OT'yi aynı simüle ağ üzerinde CRDT'ye karşı ölçen bir senaryo çalıştırıcısıyla bir operational transformation motoru (M6 modülü). Editör Yjs ile çalışıyor; kendi CRDT'miz Lab'in ikinci, düz metin motoru olarak çalışıyor. `main` dalında ayrıca kaydedilmiş bir Lab çalıştırmasını düzenleme düzenleme yeniden oynatan bir zaman çizelgesi kaydırıcısı (M2 modülü) ve adlar, renkler, canlı imleçler ve seçimlerle varlık bilgisi (presence, M3 modülü) var. OT vs CRDT sayfası bu karşılaştırmayı tarayıcıda çalıştırır (M6b modülü). Lab istemcilerini kendi CRDT'mize geçirebilir; Benchmark sayfası yayımlanan sayıları Yjs'e karşı gösterir ve tarayıcıda daha küçük bir iz çalıştırır (M1b modülü). Belgeler varsayılan olarak uçtan uca şifrelenir; anahtar paylaşım bağlantısındadır (M4 modülü, incelemede). Bkz. [Proje durumu](#proje-durumu).

**Göz atmaya değer:**

- **"Saved" commit edilmiş demektir.** `y-indexeddb` yazmalarının commit edilip edilmediğini bildirmez; bu yüzden `YjsDocument` onun yazıcısını değiştirir ve her transaction'ı takip eder. Editör "Saved" yazısını ancak bütün yazmalar commit edildikten sonra gösterir; başarısız bir yazma (örneğin dolan bir kota) "Not saved" ve yeniden deneme seçeneği gösterir. Bir sonraki yazma belgenin tam durumunu sakladığı için başarısı önceki her değişikliği kapsar ([Client documents and persistence](docs/ARCHITECTURE.md#client-documents-and-persistence)).
- **Tek sayfaya sığan bir senkronizasyon protokolü.** Belge başına bir WebSocket üzerinde yedi ikili mesaj türü. El sıkışma bir state vector alışverişidir: `Hello` istemcinin state vector'ünü taşır, `Diff` tam olarak istemcide eksik olanı ve relay'in state vector'ünü döndürür, istemci de ne kadar uzun süre uzak kalmış olursa olsun çevrimdışı yaptığı her şeyi kapsayan tek bir `Update` ile yanıt verir ([Sync protocol](docs/protocol.md), [ADR 0002](docs/adr/0002-custom-sync-provider.md)).
- **Önce kalıcı kıl, sonra uygula.** Relay her odada aynı anda tek bir güncelleme işler: güncellemeyi önce bir hazırlık (staging) kopyasına entegre eder, başarısız olursa reddeder, bir tekrarı günlüğü büyütmeden onaylar; aksi halde önce günlüğe ekler, ancak ondan sonra uygular, yayınlar ve onaylar. Ack'ler kümülatif değil, güncelleme başınadır; böylece kayıplı bir bağlantı hiç saklanmamış bir güncellemeyi onaylayamaz ([Session](docs/protocol.md#session)).
- **Bütün sekmelerin paylaştığı bir giden kuyruk.** Onaylanmamış güncellemeler IndexedDB'de yazıcıya göre anahtarlanarak tutulur; böylece bir yeniden yükleme ya da ikinci bir sekme hiçbir düzenlemeyi kaybetmez veya iki kez göndermez. 100 kaydı aşınca kuyruk, hangi güncellemeleri kapsadığını hatırlayan tek bir satırda birleştirilir. Yeniden bağlanma full jitter'lı üstel backoff kullanır (250 ms ile 30 sn arası); gelmeyen bir Diff ya da Ack 15 sn sonra yeniden bağlanmayı tetikler ([Session](docs/protocol.md#session), [Recovery](docs/protocol.md#recovery)).
- **Kendi CRDT'miz, Yjs'in 7-8 katı throughput.** `crates/mergeline-crdt`, aynı yere eşzamanlı yazılan metinleri asla iç içe geçirmeyen FugueMax'i `unsafe_code = "forbid"` ile Rust'ta uygular ve `wasm-bindgen` üzerinden tarayıcıya taşır. 259.778 işlemlik automerge-paper izinde saniyede 1.468.137 yerel ve 2.005.543 uzak işlem uygular; Yjs'te bu sayılar 179.014 ve 277.919. Öğeler UTF-16 kod birimi başına tutulduğu için tüm belgeyi yükleme daha yavaş, bellek kullanımı daha yüksek ([Benchmarks](docs/benchmarks.md), [ADR 0004](docs/adr/0004-own-crdt-fugue.md)).
- **Saf bir referansa karşı denetlenir.** Property testleri beşe kadar replikayla rastgele ekleme ve silmeler yapar; güncellemeler rastgele sırayla ve tekrarlarla teslim edilir ya da yalnızca state vector'ler üzerinden senkronize edilir. Her replika, bilerek saf yazılmış bir FugueMax gerçekleştirmesiyle öğe öğe aynı olmak zorundadır. Kendine referans veren ya da bilinen id'leri farklı içerikle yeniden kullanan güncellemeler, hiçbir şey değişmeden önce reddedilir ([ADR 0004](docs/adr/0004-own-crdt-fugue.md#consequences)).
- **OT tartışılmadı, ölçüldü.** `packages/ot`, düz metin için eksiksiz bir OT sistemidir (`transform`, `compose` ve `invert` içeren işlemler, merkezi bir sunucu, üç durumlu Jupiter istemcisi) ve CRDT ile aynı senaryolu düzenlemeleri, ağ kesintilerini ve çökmeleri deterministik, sanal zamanlı bir ağ üzerinde oynatır. Sunucu kesintisi senaryosunda OT kesinti sırasında üç farklı belge gösterirken, doğrudan bağlantısı olan iki CRDT istemcisi zaten aynı metinde buluşmuş durumdadır ([OT vs CRDT](docs/ot-vs-crdt.md), [ADR 0001](docs/adr/0001-crdt-over-ot.md)).
- **Her katmanda sınırlar.** 1 MiB WebSocket frame'leri ve daha büyük mesajlar için parçalama (chunking), relay'de 32 MiB birleştirilmiş mesaj, yavaş bir okuyucu düşürülmeden önce eş başına 8 MiB giden tampon, oda başına eksik bağımlılık bekleyen en fazla 4 MiB güncelleme, 1000 bellekte tutulan oda ve 10 sn'lik el sıkışma süresi ([Chunking](docs/protocol.md#chunking), [Relay configuration](docs/protocol.md#relay-configuration)).

## Demo

<img src="docs/images/app/demo.webp" alt="Mergeline lab kaydı: A istemcisi çevrimdışıyken A ve B aynı cümleyi düzenler ve rozet iki durum hash'iyle Diverged gösterir; A yeniden bağlanır, güncellemeler relay'den geçer ve iki kopya 'Ship the signed tested release by Friday.' metninde birleşir. Inspector 'signed' kelimesinin neden 'tested' kelimesinden önce geldiğini açıklar (1873 < 4120, A solda), ardından kayıt timeline'da taranır" width="900">

Kayıt gerçek uygulamayı gösterir: lab'ın bir istemcisi çevrimdışı aynı cümle senaryosu, yeniden bağlanma ve birleşme, inspector'ın belirleyici kuralı açıklaması ve çalışmanın timeline'da yeniden oynatılması. `node scripts/demo.mjs` kaydı yeniden üretir.

## Özellikler

- **Zengin metin editörü.** Paragraflar, başlıklar (1-3. düzey), madde işaretli ve numaralı listeler, kalın ve italik destekleyen TipTap; başka bir motor Yjs'in yerini alabilsin diye bir `CollaborativeDocument` arayüzünün arkasındaki bir Yjs belgesine bağlı (`packages/editor`).
- **Local-first depolama.** Belge içeriği `y-indexeddb` ile IndexedDB'de, belge listesi kendi IndexedDB deposunda; oluşturma, yeniden adlandırma ve silme. Değişiklikler ve silmeler diğer sekmelere bir `BroadcastChannel` üzerinden duyurulur.
- **Çevrimdışı PWA.** Bir Workbox service worker uygulama kabuğunu önceden önbelleğe alır; ilk ziyaretten sonra uygulama çevrimdışı açılır ve düzenleme yapılabilir. Yeni sürümler bir güncelleme istemi bekler ve ancak açık belgeler ve başlık taslakları kaydedildikten sonra yeniden yükler.
- **Otomatik senkronizasyon.** Tarayıcı çevrimiçiyken açık her belge relay'e bağlanır; başlık çubuğu senkronizasyon durumunu (bağlanıyor, senkronize ediliyor, senkronize, çevrimdışı), kuyruktaki güncellemeleri ve kaç ortak çalışanın çevrimiçi olduğunu gösterir.
- **Paylaşılan başlıklar.** Başlık yerel listenin yanında belgenin paylaşılan `meta` map'inde de tutulur, böylece yeniden adlandırma diğer düzenlemeler gibi senkronize olur.
- **Bağlantıyla katılma.** Bu cihazın tanımadığı bir belge için `/d/<id>` açıldığında o id ile yerel bir kopya başlatmayı önerir; böylece paylaşılan bir bağlantı, senkronizasyon daha hiçbir şey getirmeden çalışır.
- **Relay.** Node 22 ve `ws`: snapshot ve güncelleme günlüğünden yeniden kurulan odalar, sayfalı yetişme (catch-up), odadan çıkarılırken sıkıştırma, HMAC oda token'ları, bir origin izin listesi, y-protocols awareness ile varlık (presence) bilgisi; yerelde SQLite (`node:sqlite`), `DATABASE_URL` ayarlıysa Postgres.
- **Kendi CRDT'miz (M1).** Rust'ta FugueMax, WebAssembly'ye derlenmiş; state vector ile senkronizasyon, nedensel tamponlama ve kompakt bir ikili güncelleme biçimi.
- **OT motoru ve karşılaştırma (M6).** Merkezi sunuculu bir OT gerçekleştirmesi, bir senaryo çalıştırıcısı ve bir senaryoyu OT'ye ve CRDT'ye karşı çalıştırıp yakınsama süresini, mesaj ve bayt sayılarını ve transform'ları raporlayan `compareScenario`.
- **Koyu ve açık tema.** Kalıcı tema seçimiyle tasarım token'ları; masaüstü ve telefon yerleşimlerinde.

## Mimari

```mermaid
flowchart LR
  subgraph Browser["Tarayıcı istemcisi (sekme başına)"]
    ED["Editör<br/>TipTap / ProseMirror"]
    DOC["CRDT belgesi<br/>Yjs"]
    IDB[("IndexedDB<br/>güncellemeler, belge listesi,<br/>giden kuyruk")]
    NET["SyncProvider<br/>state vector'ler, ack kuyruğu,<br/>backoff, awareness"]
    SW["Service worker<br/>çevrimdışı uygulama kabuğu"]
  end
  subgraph Relay["Relay (Node 22 + ws)"]
    WS["WebSocket odaları<br/>RoomHost"]
    TOK["Oda token'ları<br/>HMAC, origin kontrolü"]
    STORE[("Güncelleme günlüğü + snapshot'lar<br/>SQLite / Postgres")]
    COMPACT["Sıkıştırma<br/>oda çıkarılırken"]
  end

  ED <--> DOC
  DOC <--> IDB
  DOC <--> NET
  NET <-- "ikili delta'lar" --> WS
  WS --> TOK
  WS <--> STORE
  COMPACT --> STORE
```

Kendi CRDT'miz (`crates/mergeline-crdt`, `packages/crdt-wasm`) ve OT motoru (`packages/ot`) bu yolun yanında ayrı paketlerdir: uygulama CRDT'yi Lab'in ikinci motoru olarak ve Benchmark sayfasında, OT motorunu da OT vs CRDT sayfasında kullanır.

**Kritik yol: iki istemcide çevrimdışı düzenleme, ardından yeniden bağlanma**

```mermaid
sequenceDiagram
  participant A as İstemci A
  participant R as Relay
  participant B as İstemci B
  Note over A: ağ kesildi
  A->>A: 4. konuma "fast " ekle, IndexedDB'ye kaydet, kuyruğa al
  B->>R: Update u_b (4. konuma "very " ekle)
  R-->>B: Ack
  Note over A: ağ geri geldi
  A->>R: Hello + state vector SV_A
  R-->>A: Diff(SV_A) = [u_b] + SV_R
  A->>R: Update u_a (relay'de eksik olan her şey)
  Note over R: önce kalıcı kıl, sonra uygula
  R-->>A: Ack
  R-->>B: Update u_a
  Note over A,B: ikisi de aynı metinde buluşur
```

`packages/sync` protokolün iki ucunu da barındırır: istemcide `SyncProvider`, relay tarafında ağdan ve veritabanından bağımsız `RoomHost`. Relay, `RoomHost`'u `ws`'ye, SQL depolamaya ve oda token kontrolüne bağlar ve veritabanı başına tek bir örnek olarak çalışmak zorundadır: Postgres'te başlangıçta oturum düzeyinde bir advisory lock alır, ikinci bir örnek başlamayı reddeder ([ADR 0003](docs/adr/0003-single-relay-instance.md)). Tasarımın tamamı [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) içinde.

## Ekran görüntüleri

`scripts/screenshots.mjs` ile bir production build üzerinden headless Chromium'da alındı.

### Editör

Editörde açık bir belge; blok araç çubuğu, belge listesi ve kayıt durumuyla.

![Açık temada editör](docs/images/app/editor-light.png)

### Belgeler

Açık belge olmadan belge listesi; belgeler bu tarayıcıda yaşar ve çevrimdışı çalışmaya devam eder.

![Koyu temada belge listesi](docs/images/app/documents-dark.png)

![Açık temada belge listesi](docs/images/app/documents-light.png)

### Telefon

Telefon boyutunda bir ekranda editör ve belge listesi, iki temada.

<p>
<img src="docs/images/app/editor-mobile-dark.png" alt="Telefon boyutunda ekranda, koyu temada editör" width="200">
<img src="docs/images/app/editor-mobile-light.png" alt="Telefon boyutunda ekranda, açık temada editör" width="200">
<img src="docs/images/app/documents-mobile-dark.png" alt="Telefon boyutunda ekranda, koyu temada belge listesi" width="200">
<img src="docs/images/app/documents-mobile-light.png" alt="Telefon boyutunda ekranda, açık temada belge listesi" width="200">
</p>

## Modüller

Çekirdek editör ve senkronizasyon yolunun yanında geliştirilen isteğe bağlı modüller. Her birinin kendi karar kaydı ya da dokümanı var.

### Rust ve WebAssembly ile kendi CRDT'miz (M1)

`crates/mergeline-crdt`, hiçbir bağımlılığı olmayan bir FugueMax dizi (sequence) CRDT'sidir (Weidner ve Kleppmann, "The Art of the Fugue", 2023). Her ekleme hem sol hem sağ komşusuna referans verir; böylece aynı yere eşzamanlı yazılan diziler, ister ileri ister geri yazılsın, asla iç içe geçmez. Öğeler UTF-16 kod birimi başına birer tanedir, böylece konumlar JavaScript string indeksleriyle aynıdır; id'ler yoğun (dense) sayaçlarla `(replica, counter)` biçimindedir, bu da bir state vector'ü bir replikanın bildiklerinin eksiksiz tarifi yapar. Bir ekleme ancak öncülü ve iki origin'i de mevcutsa uygulanır; bekleyen bir dizi, hâlâ ihtiyaç duyduğu tek öğenin altına kaydedilir, böylece sıra dışı teslimat `O(n log n)` maliyetindedir ve bir güncellemeyi iki kez uygulamak hiçbir şeyi değiştirmez. Kodlama LEB128 varint'leri, bir replika tablosu, ardışık eklemeleri tek kayıt olarak ve silme kümelerini aralıklar olarak kullanır; çözücü her sayıyı kalan girdiyle sınırlar ve bozuk veriyi panic olmadan reddeder. Belge sırası en fazla 512 öğelik parçalardan ve bir imleçten oluşan bir listedir; böylece son düzenlemenin yakınına yazmak sabit zamanlıdır.

`crates/mergeline-crdt-wasm` bunu `wasm-bindgen` üzerinden dışa açar, `packages/crdt-wasm` de rastgele 32 bit replika id'leriyle (Yjs'in kullandığı yaklaşım) `WasmTextDoc` olarak sarar. WebAssembly modülü CI'da ve araç zinciri mevcutsa `pnpm test` ile derlenir; repoya commit edilmez.

Tasarım, kodlama ve testler: [ADR 0004](docs/adr/0004-own-crdt-fugue.md). Sayılar: [docs/benchmarks.md](docs/benchmarks.md).

Uygulamada (M1b modülü) Lab'deki **Yjs | Mergeline CRDT** anahtarı aynı senaryoları, simüle bağlantıları, fuzzer'ı ve yakınsama rozetini kendi CRDT'miz üzerinde çalıştırır: her istemci düz bir metin alanında kendi WebAssembly kopyasıdır ve CRDT'nin güncelleme ve durum vektörü baytlarını Yjs relay'iyle aynı çerçevelerde taşıyan sayfa içi bir relay üzerinden senkronize olur. Motor yalnızca düz metindir (biçimlendirme, geri alma ve presence yok); inceleyicisi öğeleri kökenleri ve tombstone'larıyla, ayrıca her durum vektörünü listeler. **Benchmark** sayfası (`/benchmark`) `packages/crdt-wasm/bench/results.json` dosyasındaki yayımlanmış çalıştırmayı kartlar, birikimli yeniden oynatma süresi grafiği ve tüm çalıştırmalarla gösterir; **Run in this browser** 20.000 düzenlemelik bir izi bir Web Worker içinde iki motora karşı oynatır ve sonuçları ayrı olarak, o tarayıcının sayıları diye gösterir.

<p>
<img src="docs/images/app/lab-mergeline-dark.png" alt="Koyu temada, aynı cümle senaryosundan sonra Mergeline CRDT motorundaki Lab: iki düz metin istemcisi de 'Ship the signed tested release by Friday.' gösteriyor, her istemcinin kelimeleri kendi rengine boyanmış, aralarında relay şeridi, Converged rozeti ve A istemcisinin öğelerini kimlikleri, kökenleri ve bir tombstone ile listeleyen inceleyici" width="900">
<img src="docs/images/app/benchmark-dark.png" alt="Koyu temada automerge-paper izi için Benchmark sayfası: yeniden oynatma throughput'u (saniyede 1,47 M'ye karşı 179 k işlem, 8,2 kat hızlı), yeniden oynatma sonrası bellek ve kodlanmış boyut kartları, Yjs'in 1.451 ms'ye, Mergeline'ın 177 ms'ye ulaştığı birikimli süre grafiği ve üç çalıştırmanın tablosu" width="900">
</p>

### OT motoru ve karşılaştırma (M6)

`packages/ot` düz metin için küçük ama eksiksiz bir OT sistemi içerir: `apply`, `compose`, `invert` ve `transform` destekleyen, `retain`, `insert` ve `delete` bileşenlerinden oluşan işlemler; her gönderimi kaçırdıklarına karşı transform eden, yeniden gönderimleri oturum başına ayıklayan ve kabul edilen işlemlerin dondurulmuş kopyalarını tutan tek doğrusal geçmişli bir sunucu; ve Jupiter / ot.js tasarımının üç durumlu istemcisi. Kablo formatı senkronizasyon protokolüyle aynı varint'leri kullanır, böylece bayt sayıları karşılaştırılabilir.

Bir senaryo çalıştırıcısı aynı istemcileri, bağlantı koşullarını, düzenleme betiğini ve kesintileri OT'ye ve Mergeline'ın el sıkışmasını kullanan Yjs'e karşı sanal bir saat üzerinde oynatır; böylece bir senaryo aynı seed için aynı zaman çizelgesini verir. TP1, compose ve invert fast-check ile property testinden geçer (her biri 2.000 rastgele durum); çevrimdışı dönemler, bir sunucu kesintisi ve kayıplı bağlantılar içeren 600 rastgele çok istemcili çalıştırmanın her biri yakınsamak zorundadır ve bağımsız bir kâhin (oracle) eklenen her karakterin tam olarak bir kez kaldığını denetler.

```ts
import { compareScenario, scenarios } from '@mergeline/ot';

const { ot, crdt } = compareScenario(scenarios[0]!);
ot.converged; // all clients and the server ended with the same text
```

Gerçekleştirme, ağ modeli ve ölçülen sonuçlar: [docs/ot-vs-crdt.md](docs/ot-vs-crdt.md).

**OT vs CRDT** sayfası (`/compare`, M6b modülü), beş hazır senaryodan biri ya da rastgele bir tohum (seed) için `compareScenario`'yu tarayıcıda çalıştırır. İki çalıştırma, işlem gösterimiyle numaralanmış adımlar halinde yan yana durur; örneğin sunucu geç gelen bir eklemeyi dönüştürdüğünde `T(ins(10,"very "), r1) = ins(4,"very ") → r2`. Her sütunun altında her kopyanın metnini ve ne zaman yakınsadığını gösteren bir sonuç kutusu vardır. Bir adım denetimi iki sütunu aynı sanal zamana kadar açar; bir tablo mesajları, hattaki baytları, sunucu ve istemci transform'larını, bağlantıları, düşen çerçeveleri ve yakınsama süresini karşılaştırır. Her değer çalıştırmadan gelir; tohumlu bir bağlantı aynı çalıştırmayı yeniden üretir.

<p>
<img src="docs/images/app/compare-dark.png" alt="Koyu temada OT vs CRDT sayfası, sunucu kesintisi senaryosu 2.500 ms'ye kadar adımlanmış: OT ve CRDT için işlem gösterimli, numaralı adımlardan oluşan iki sütun, ikisi de sunucu kapalıyken alınan kontrol noktasında bitiyor; OT sonuç kutusunda üç farklı istemci metni, CRDT'dekinde ise doğrudan bağlantıları üzerinden aynı metinde buluşmuş A ve B istemcileri" width="900">
</p>

### Zaman çizelgesi kaydırıcısı (M2)

Lab, her istemcinin yaptığı her güncellemeyi Yjs'in ürettiği hâliyle ve yapıldığı sırayla; zamanı, yazarı, kablo kesintileri ve o istemciden relay'e ulaştığı anla birlikte kaydeder. **Open in timeline** kaydı `/timeline` sayfasına verir ve sayfa onu güncelleme güncelleme, her birini kendi zamanında yeniden oynatır: bir kelime tuş tuş belirir ve her an Yjs'in gösterebileceği bir durumdur; tuş vuruşu dizileri yalnızca adım adım ilerlemek ve yan kartta adlandırmak için işlemlere gruplanır. Her karakter onu yazan istemcinin rengiyle altı çizili gösterilir, kalın ve italik korunur, silinen metin silenin adıyla üstü çizili gösterilir (silinen bir blokla birlikte giden metin bloğu silene yazılır) ve imleçteki işlem bayrakla işaretlenir. Kaydırıcıda istemci başına bir şerit ve işlem başına bir çentik vardır; kablonun kesik olduğu aralıklar taranmıştır (çevrimdışı yapılan düzenlemeler de içinde çentik bırakır) ve bu düzenlemelerin relay'e ulaştığı an kesikli bir çizgiyle gösterilir. İşlem işlem ya da senkronizasyon senkronizasyon ilerler, 1×, 4× veya 16× hızla oynar ve klavyeyle kullanılabilir. Bayt bütçesiyle sınırlı, her 64 güncellemede bir alınan ara durumlar sayesinde 5.000 güncellemelik bir geçmişte her adım yaklaşık bir milisaniye sürer. Herhangi bir an yeni bir belge olarak kaydedilebilir.

<p>
<img src="docs/images/app/timeline-dark.png" alt="Koyu temada zaman çizelgesi: her istemcinin rengiyle altı çizili yeniden oynatılan sürüm kontrol listesi, üstü çizili bir silme ve B istemcisinin çevrimdışı yazdığı, op 6 olarak bayraklanan cümle; o işlemi ve relay'e ulaştığı anı gösteren yan kart; A ve B istemcileri için şeritleri, her birinde bir taralı çevrimdışı aralık ve iki kesikli senkronizasyon çizgisi olan kaydırıcı" width="900">
</p>

### Varlık bilgisi (M3)

Her tarayıcı bir ad ve dört replika renginden birini seçer (yerelde saklanır, belge araç çubuğundaki kendi yüzünden değiştirilir); ortak çalışanlar kilit rozetinin yanında yüzler, metinde ise ad etiketli imleçler ve kendi renklerinde seçimler olarak görünür. Awareness üzerinden gelen her şey önce doğrulanır: adlar temizlenir ve 32 karaktere kısaltılır, renkler yalnızca bir palet yuvası seçer, yenilenmeyen durumlar 30 sn sonra kaybolur. Ayrıntılar: [docs/protocol.md](docs/protocol.md#presence-state).

### Uçtan uca şifreleme (M4)

Yeni belgeler uçtan uca şifrelenir. Her belgenin bu tarayıcının IndexedDB'sinde duran ve yalnızca paylaşım bağlantısının içinde, `#k=` sonrasında taşınan 256 bitlik bir sırrı vardır: tarayıcılar fragment'i hiçbir sunucuya göndermez, uygulama da anahtarı kaydeder kaydetmez onu adres çubuğundan siler. HKDF bu sırdan bir AES-GCM-256 anahtarı (WebCrypto'da dışa aktarılamaz), bir erişim kanıtı ve bir parmak izi türetir. Her güncelleme, snapshot ve varlık durumu (adlar dahil) tarayıcıdan rastgele 96 bitlik bir nonce ile bir zarf olarak çıkar; zarf belge id'si, protokol sürümü, anahtar dönemi (epoch) ve varlık bilgisi için istemci id'si ve saatiyle birlikte doğrulanır, yani hiçbir şey çözülemez hale gelmeden başka bir belgeye, döneme ya da istemciye taşınamaz.

Relay yalnızca eklemeli bir şifreli metin günlüğü ve erişim kanıtının SHA-256 özetini tutar: güncellemeleri sıralar, saklar, iletir ve tüm sınırları uygular ama okuyamaz; anahtarı olmayan bir istemci tek bir bayt almadan reddedilir. Relay okuyamadığını birleştiremeyeceği için el sıkışma durum vektörleri yerine sıra numaralarıyla yürür ve günlüğü sıkıştırmak için şifreli snapshot'ları istemciler yükler. Relay bir snapshot'ı denetleyemediği için bir önceki kontrol noktasını ve ondan sonraki tüm güncellemeleri saklar: katılan istemciler belgeyi bunlardan kurar, en yeni snapshot'ı bunlarla karşılaştırır ve eksik olanı değiştirir; anahtar sahiplerinin geçmişi bilerek yok etmeyeceğine güvenilir. **Rotate key** belgeyi yeni bir anahtarla yeniden şifreler; eski bağlantılar çalışmaz olur, bağlı ortak çalışanlar yeni bağlantıyı alana kadar kilitli kalır. Bağlantı, relay döndürmeyi onaylamadan koparsa tarayıcı iki anahtarı da saklar ve relay'in kabul ettiğini kullanır. Bir bağlantıdan gelen anahtar, kayıtlı olanın yerine ancak relay onu kabul ettikten sonra geçer; editör de yalnızca relay'in kabul ettiği (çevrimdışıyken daha önce kabul ettiği) bir anahtarla açılır. Anahtarı olmayan ya da eski anahtarlı bir bağlantı belgeyi değil kilitli bir sayfayı açar. Şifrelemeden önce oluşturulan belgeler relay tarafından okunabilir kalır. Tasarım ve ödünleşimler: [ADR 0005](docs/adr/0005-end-to-end-encryption.md); hat biçimi: [docs/protocol.md](docs/protocol.md#end-to-end-encrypted-rooms).

<p>
<img src="docs/images/app/share-dark.png" alt="Koyu temada mutfak tadilatı planının üstünde Share penceresi: 'End-to-end encrypted' açıklaması, temel adresi soluk ve '#k=' anahtarı tam kontrastla gösteren bağlantı ve yanında açık yeşil 'Copy link' düğmesi, AES-GCM 256 anahtar parmak izi ile kırmızı 'Rotate key' düğmesi ve döndürmenin sonuçları, altta 'Lost the key? Nobody, including the relay, can recover it.'" width="900">
</p>

<p>
<img src="docs/images/app/locked-dark.png" alt="Koyu temada kilitli sayfa: 'Key missing' rozeti, 'This document is end-to-end encrypted' başlığı, bağlantıda anahtar olmadığını anlatan metin ve tam bağlantıyı ya da anahtarı yapıştırmak için bir alan" width="440">
<img src="docs/images/app/share-mobile-light.png" alt="Telefon boyutlu ekranda açık temada Share penceresi" width="200">
</p>

## Teknoloji yığını

| Bileşen     | Yol                                                            | Yığın                                                                                                   |
| ----------- | -------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------- |
| web         | [`apps/web`](apps/web)                                         | React 19, TypeScript 6, Vite 8, `vite-plugin-pwa` (Workbox); Compose'da nginx ile sunulur               |
| relay       | [`apps/relay`](apps/relay)                                     | Node 22, `ws`, `node:sqlite` veya Postgres (`pg`); sürümlü migration'lar                                |
| editor      | [`packages/editor`](packages/editor)                           | TipTap 3, Yjs, `y-indexeddb`                                                                            |
| sync        | [`packages/sync`](packages/sync)                               | İkili protokol (lib0 kodlamaları), `SyncProvider`, `RoomHost`, IndexedDB kuyruğu, y-protocols awareness |
| kendi CRDT  | [`crates`](crates), [`packages/crdt-wasm`](packages/crdt-wasm) | Rust 2024 edition (araç zinciri 1.99.1), `wasm-bindgen`, proptest                                       |
| OT          | [`packages/ot`](packages/ot)                                   | TypeScript, fast-check                                                                                  |
| testler     |                                                                | Vitest, Playwright (headless Chromium), `fake-indexeddb`, `cargo test`                                  |
| build ve CI | [`deploy`](deploy), [`.github/workflows`](.github/workflows)   | pnpm workspaces, Postgres 17 ile Docker Compose, GitHub Actions                                         |

## Hızlı başlangıç

**Gereksinimler:** Yığının tamamı için Docker ve Docker Compose. Yerel geliştirme için Node.js 22.13 veya üstü ve pnpm. Kendi CRDT'miz için `rust-toolchain.toml` içindeki Rust araç zinciri ve `wasm-bindgen-cli` 0.2.130.

```sh
git clone https://github.com/ayberkaarda/mergeline.git
cd mergeline

# Yığının tamamı: Postgres, relay ve web
docker compose -f deploy/docker-compose.yml up --build
```

Bu komut web uygulamasını http://localhost:8080 adresinde, relay'i http://localhost:8787 adresinde başlatır (`/healthz` depolama altyapısını, oda ve istemci sayısını bildirir). İki port da 127.0.0.1'e bağlanır; ağda yayınlamak için `WEB_BIND=0.0.0.0` ve `RELAY_BIND=0.0.0.0` ayarlayın. `scripts/smoke.sh` çalışan bir yığını kontrol eder. Kalıcı bir token sırrı için `RELAY_TOKEN_SECRET` (32 veya daha fazla karakter) ayarlayın; ayarlanmazsa relay her başlangıçta rastgele bir sır seçer.

Relay'in SQLite ile çalıştığı yerel geliştirme:

```sh
pnpm install
pnpm dev:relay   # http://localhost:8787/healthz
pnpm dev:web     # http://localhost:5173, /rooms/ ve /healthz isteklerini relay'e yönlendirir
```

Senkronizasyonu görmek için aynı belgeyi iki tarayıcı profilinde (ya da bir normal, bir gizli pencerede) açın, birini çevrimdışı yapın, ikisine de yazın ve tekrar çevrimiçi yapın.

| Servis | Port                       |
| ------ | -------------------------- |
| Web    | 8080 (Compose), 5173 (dev) |
| Relay  | 8787                       |

## Gözlemlenebilirlik

Relay metrikleri ve trace'leri OpenTelemetry ile kaydeder ve yalnızca bir uç nokta yapılandırıldığında OTLP üzerinden gönderir; temel yığın hiçbir şey dışa aktarmaz. Bir override dosyası OpenTelemetry Collector, Prometheus, Tempo ve hazır bir relay panosuyla Grafana ekler:

```sh
GRAFANA_ADMIN_PASSWORD=<bir şifre seçin> docker compose \
  -f deploy/docker-compose.yml -f deploy/docker-compose.observability.yml \
  --profile demo up --build
```

Grafana http://127.0.0.1:3000, Prometheus http://127.0.0.1:9090 adresindedir. `demo` profili yazı yazan bot istemciler ekler; `LOADGEN_INTRUDER=true` ile (bunu yalnızca demo servisi ayarlar) reddedilmeler görünsün diye sahte token'lı bir istemci de çalışır. Metrikler `mergeline_relay_*` adını taşır (aktif odalar, bağlı istemciler, kaydedilen güncellemeler ve baytları, reddedilmeler, sıkıştırma kazancı ve el sıkışma, depolama, oda yükleme ve sıkıştırma süreleri); belge kimlikleri ve token'lar etiket olarak kullanılmaz. Loglar trace kimliğiyle JSON'dur. Trace örnekleme varsayılan olarak %10'dur. Ayrıntılar: [docs/observability.md](docs/observability.md).

<img src="docs/images/grafana-relay.png" alt="Demo yükü sırasında Mergeline relay'inin Grafana panosu: aktif odalar, bağlı istemciler, saniyedeki güncellemeler, güncelleme baytları, reddedilmeler ve el sıkışma ile depolama gecikmesi" width="900">

## Benchmark'lar

WebAssembly'ye derlenmiş kendi CRDT'miz, iki düzenleme izinde Yjs 13.6.33'e karşı. Çalıştırma tarihi 2026-12-19. Ölçüm makinesi: AMD Ryzen 5 7600 (6 çekirdek), 31 GiB RAM, Windows 11, Node 22. Süreler 5 çalıştırmanın (synthetic) ya da 3 çalıştırmanın (automerge-paper) medyanıdır; her gerçekleştirme ve iz kendi Node sürecinde çalışır.

| İz              | Gerçekleştirme        |   İşlem | Yerel işlem/sn | Uzak işlem/sn | Durum yükleme | Kodlanmış durum |                       Bellek |
| --------------- | --------------------- | ------: | -------------: | ------------: | ------------: | --------------: | ---------------------------: |
| synthetic       | mergeline-crdt (Wasm) | 100.000 |      1.378.379 |     1.948.786 |       12,1 ms |       371,5 KiB |  6,4 MiB linear + 0,1 MiB JS |
| synthetic       | Yjs                   | 100.000 |        175.785 |       266.420 |       11,1 ms |       242,7 KiB |                   5,1 MiB JS |
| automerge-paper | mergeline-crdt (Wasm) | 259.778 |      1.468.137 |     2.005.543 |        9,3 ms |       266,6 KiB | 12,4 MiB linear + 0,1 MiB JS |
| automerge-paper | Yjs                   | 259.778 |        179.014 |       277.919 |        4,8 ms |       218,2 KiB |                   3,4 MiB JS |

WebAssembly CRDT'nin öne çıktığı yer throughput: yerel düzenlemelerde yaklaşık 8 kat, uzak güncellemelerde 7 kat. Tüm belgeyi yükleme daha yavaş ve uzun izde bellek daha yüksek, çünkü Yjs ardışık karakterleri tek öğe olarak saklarken bu CRDT her kod birimi için bir öğe saklar; sıradaki adım run-length öğeler.

```sh
pnpm --filter @mergeline/crdt-wasm bench           # tabloyu yazdırır
pnpm --filter @mergeline/crdt-wasm bench:publish   # Benchmark sayfasının okuduğu JSON'u da yazar
```

**OT ve CRDT.** Yerleşik senaryolarda `compareScenario`, sanal milisaniye cinsinden:

| Senaryo          | Motor | Yakınsama anı | Mesaj |  Bayt | Sunucu transform'ları | İstemci transform'ları |
| ---------------- | ----- | ------------: | ----: | ----: | --------------------: | ---------------------: |
| Eşzamanlı ekleme | OT    |           840 |    16 |   174 |                     3 |                      4 |
|                  | CRDT  |           600 |    10 |   188 |                     0 |                      0 |
| Çevrimdışı yığın | OT    |         3.040 |    63 |   850 |                     0 |                     24 |
|                  | CRDT  |         2.880 |    68 | 1.345 |                     0 |                      0 |
| Sunucu kesintisi | OT    |         3.550 |    36 |   431 |                     9 |                     12 |
|                  | CRDT  |         3.450 |    42 |   910 |                     0 |                      0 |

OT bedelini eşzamanlılıkla büyüyen transform'larla öder; CRDT ise daha büyük mesajlarla ve belgede kalan meta veriyle. Bütün senaryolar, iz kaynakları, yöntem ve çekinceler [docs/benchmarks.md](docs/benchmarks.md) ve [docs/ot-vs-crdt.md](docs/ot-vs-crdt.md) içinde.

## Testleri çalıştırma

```sh
pnpm install
pnpm lint && pnpm typecheck && pnpm test   # bütün workspace paketleri
pnpm exec playwright install chromium      # bir kez
pnpm e2e                                   # tarayıcı üzerinden uçtan uca testler, headless

cargo test --workspace --locked            # Rust CRDT
pnpm --filter @mergeline/crdt-wasm test    # WebAssembly modülünü derler ve sarmalayıcıyı test eder
```

Relay'in depolama ve senkronizasyon testleri SQLite'a karşı, `TEST_DATABASE_URL` ayarlıysa Postgres'e karşı da çalışır. Uçtan uca testler belge oluşturma, yeniden adlandırma ve silmeyi, yeniden yüklemeler boyunca biçimlendirmeyi, bilinmeyen bir belge id'sini açmayı, başka bir sekmede silmeyi, service worker'ın sunduğu çevrimdışı bir yeniden yüklemeyi ve eşzamanlı düzenlemeler, çevrimdışı düzenlemeler ve geç katılım sonrasında yakınsayan iki tarayıcı bağlamını kapsar.

## CI

Tek bir iş akışı, `CI`, pull request'lerde ve `main` dalına yapılan push'larda salt okunur bir token ile çalışır:

- **check:** `pnpm install --frozen-lockfile`, biçim kontrolü, lint, tip kontrolü ve birim testleri; relay testleri için bir Postgres 17 servisiyle.
- **rust:** `cargo fmt`, uyarıları hata sayan `clippy` (`wasm32-unknown-unknown` hedefi için de), `cargo test`, ardından derlemenin zorunlu tutulduğu WebAssembly build'i ve testleri.
- **e2e:** headless Chromium'da Playwright.
- **compose:** Docker imajlarını derler, yığını `docker compose up --wait` ile başlatır ve `scripts/smoke.sh` çalıştırır.

Bir pull request yalnızca CI yeşilken birleştirilir.

## Güvenlik notları

Mergeline yayın öncesi aşamada ve demolar için tasarlandı:

- **Demo oda token'ları.** Relay, oda token'larını **yalnızca demo amaçlı** bir uç nokta üzerinden dağıtır (`POST /token`, `DEMO_TOKENS` ile açılır; Compose yığını bunu açar): izin verilen bir origin'deki her tarayıcı her belge için token alabilir, yani relay'e erişebilen ve bir belge id'sini bilen herkes o belgeyi açabilir. Demo yığınını özel notlar için değil, demolar için kullanın. Gerçek bir kurulum bu uç noktayı kapatır ve token'ları kullanıcıyı doğruladıktan sonra verir ([Room tokens and origins](docs/protocol.md#room-tokens-and-origins)).
- **Silme yereldir.** Bir belgeyi silmek içeriğini, liste kaydını ve gönderilmemiş senkronizasyon kuyruğunu yalnızca bu cihazdan kaldırır; relay kendi kopyasını tutar ve aynı bağlantıyı yeniden açmak belgeyi tekrar indirir ([Documents in the web app](docs/protocol.md#documents-in-the-web-app)).
- **Token'lar.** Oda token'ları HMAC-SHA256 ile imzalanır, tek bir belgeye bağlıdır ve varsayılan olarak bir saat sonra geçerliliğini yitirir. URL'de değil `Hello` içinde taşınır, böylece proxy erişim loglarına düşmez; oturum boyunca her `Hello`'da kontrol edilir.
- **Origin'ler.** WebSocket yükseltmeleri `ALLOWED_ORIGINS` içindeki bir origin'den gelmek zorundadır; `POST /token`, `Origin` başlığı olmayan istekleri reddeder.
- **Sınırlar.** Frame'ler, birleştirilmiş mesajlar, parça aktarımları, giden tamponlar, kuyruktaki gelen mesajlar, tamponlanan güncellemeler ve bellekteki odalar sınırlıdır; bozuk bir frame bağlantıyı kapatır ([Relay configuration](docs/protocol.md#relay-configuration)).
- **Başlıklar.** nginx her yanıtta `Content-Security-Policy: frame-ancestors 'none'` ve `X-Content-Type-Options: nosniff` gönderir.

Uygulamada oluşturulan belgeler uçtan uca şifrelenir ([Uçtan uca şifreleme](#uçtan-uca-şifreleme-m4)): relay yalnızca şifreli metin saklar, anahtarı hiç almaz ve anahtara sahip olduğunu kanıtlayamayan istemcileri reddeder. Yine de üst verileri görür: belge id'leri, güncellemelerin sayısı, boyutu ve zamanlaması, kaç kişinin ne zaman bağlı olduğu, IP adresleri ve bir anahtarın ne zaman döndürüldüğü. Güncellemeleri geri tutabilir ya da daha eski bir durum sunabilir; istemciler bunu fark edemez. Bir anahtar sahibi de geçmişi bilerek silebilir ([ADR 0005](docs/adr/0005-end-to-end-encryption.md#relay-an-append-only-ciphertext-log)). Bu özellikler testlerle gösterilmiştir, bir denetimle değil. Anahtarlar yalnızca onları oluşturan ya da açan tarayıcıda tutulur; site verilerini temizlemek onları siler ve kaybolan bir anahtarı kimse geri getiremez. Şifrelemeden önce oluşturulan belgeler ve relay'in şifreli olarak tanımadığı, anahtarsız id ile açılan belgeler şifrelenmez; relay bunları okuyabilir. Cihaza güvenilir: içerik, giden kuyruk ve anahtarlar tarayıcı profilinde şifresiz saklanır.

## Proje durumu

| Faz | Kapsam                                                                                                                                           | Durum      |
| --- | ------------------------------------------------------------------------------------------------------------------------------------------------ | ---------- |
| P0  | Çalışma alanı, web uygulaması ve relay iskeletleri, Docker Compose, CI                                                                           | Tamamlandı |
| P1  | Yalnızca yerel editör: TipTap, IndexedDB kalıcılığı, belge listesi, çevrimdışı PWA                                                               | Tamamlandı |
| P2  | Senkronizasyon protokolü ve relay: ikili protokol, `SyncProvider`, odalar, SQLite veya Postgres'te güncelleme günlüğü ve snapshot'lar, token'lar | Tamamlandı |
| P3  | Lab sayfası: simüle bir ağ üzerinde yan yana birkaç istemci                                                                                      | Tamamlandı |
| P4  | Inspector: op log ve CRDT iç yapısı                                                                                                              | İncelemede |
| P5  | Sağlamlaştırma ve gözlemlenebilirlik                                                                                                             | Tamamlandı |

İsteğe bağlı modüller ([Modüller](#modüller)):

| Modül | Kapsam                                                                                                        | Durum      |
| ----- | ------------------------------------------------------------------------------------------------------------- | ---------- |
| M1    | Rust'ta kendi FugueMax CRDT'miz, WebAssembly'ye derlenmiş, Yjs'e karşı benchmark'lanmış (ADR 0004)            | Tamamlandı |
| M6    | OT motoru, senaryo çalıştırıcısı ve OT ile CRDT karşılaştırması ([docs/ot-vs-crdt.md](docs/ot-vs-crdt.md))    | Tamamlandı |
| M2    | Zaman çizelgesi kaydırıcısı: kaydedilmiş bir Lab çalıştırmasının istemci renkleriyle yeniden oynatılması      | Tamamlandı |
| M3    | Varlık bilgisi (presence): adlar, renkler, canlı imleçler ve seçimler, belge araç çubuğunda yüzler            | Tamamlandı |
| M6b   | OT vs CRDT sayfası: iki çalıştırma adım adım, sanal zamanda eşzamanlı, bir ölçüm tablosuyla                   | Tamamlandı |
| M1b   | Kendi CRDT'miz Lab'in ikinci motoru olarak; yayımlanmış ve tarayıcı içi çalıştırmalarla Benchmark sayfası     | Tamamlandı |
| M4    | Uçtan uca şifreleme: bağlantı fragment'ında belge başına AES-GCM anahtarı, yalnızca şifreli metin gören relay | İncelemede |

### Bilinen sınırlamalar

- **Demo düzeyinde erişim denetimi.** Kullanıcı hesabı yok; demo token uç noktası açıkken bir belgenin id'sini bilmek onu açmaya yeter (bkz. [Güvenlik notları](#güvenlik-notları)).
- **Veritabanı başına tek relay.** Aynı Postgres veritabanındaki ikinci bir relay başlamayı reddeder ([ADR 0003](docs/adr/0003-single-relay-instance.md)).
- **Silme relay'e ulaşmaz.** Relay'de silme henüz protokolün parçası değil.
- **Editör hâlâ Yjs ile çalışıyor.** Kendi CRDT'miz yalnızca düz metni kapsar; zengin metin işaretleri, geri alma ve tombstone'ların çöp toplaması kapsam dışıdır; bu yüzden yalnızca Lab'de ve Benchmark sayfasında çalışır.
- **Karakter başına öğeler.** Kendi CRDT'miz UTF-16 kod birimi başına bir öğe saklar ve silinen karakterlerin içeriğini kodlanmış durumda tutar; bu yüzden uzun belgeler Yjs'e göre daha yavaş yüklenir ve daha fazla bellek kullanır ([Benchmarks](docs/benchmarks.md#reading-the-numbers)).
- **Çok büyük çevrimdışı delta'lar.** Relay'in 32 MiB mesaj sınırından büyük bir çevrimdışı delta tek bir el sıkışmada teslim edilemez.

## Proje yapısı

```text
mergeline/
├── apps/
│   ├── web/                 React uygulaması: belge listesi, editör, senkronizasyon durumu, PWA, tasarım sistemi bileşenleri
│   └── relay/               WebSocket relay: odalar, oda token'ları, SQLite ve Postgres depolama, migration'lar
├── packages/
│   ├── editor/              TipTap bağlaması, CollaborativeDocument arayüzü, Yjs motoru, IndexedDB belge deposu
│   ├── sync/                Kablo protokolü, SyncProvider, RoomHost, parçalama, giden kuyruklar, backoff
│   ├── crdt-wasm/           WebAssembly CRDT'nin TypeScript sarmalayıcısı ve benchmark düzeneği
│   ├── ot/                  OT işlemleri, sunucu, istemci, simüle ağ, senaryolar, compareScenario
│   └── inspector/           Yjs iç yapısını okur: çözümlenmiş op log, origin'li öğe listesi, eşzamanlı ekleme çiftleri, saatler
├── crates/
│   ├── mergeline-crdt/      Rust'ta FugueMax metin CRDT'si, property ve sağlamlık testleriyle
│   └── mergeline-crdt-wasm/ wasm-bindgen bağlamaları
├── e2e/                     Playwright uçtan uca testleri
├── deploy/                  Docker Compose yığını (Postgres, relay, web) ve nginx yapılandırması
├── scripts/                 smoke.sh, ekran görüntüsü alma, ikon üretimi
├── docs/                    Mimari, protokol, benchmark'lar, OT ve CRDT, durum, ADR'ler, ekran görüntüleri
└── .github/workflows/       CI: kontroller, Rust ve WebAssembly, uçtan uca testler, Compose smoke testi
```

## Dokümantasyon

| Doküman                                        | İçerik                                                                                                                                                                                                                                                                                                                                                                                       |
| ---------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md)   | Bileşenler, çevrimdışı düzenleme ve yeniden bağlanma kritik yolu, relay depolaması ve uç noktaları, istemci belgeleri ve kalıcılık, çevrimdışı kabuk                                                                                                                                                                                                                                         |
| [docs/protocol.md](docs/protocol.md)           | Kablo formatı, mesajlar ve hata kodları, oturum kuralları, kurtarma, parçalama, awareness, oda token'ları ve origin'ler, relay yapılandırması ve sınırlar, sıkıştırma                                                                                                                                                                                                                        |
| [docs/benchmarks.md](docs/benchmarks.md)       | Yjs'e karşı kendi CRDT'miz: sonuçlar, neyin ölçüldüğü, izler, sayıların yorumu, yeniden üretme                                                                                                                                                                                                                                                                                               |
| [docs/ot-vs-crdt.md](docs/ot-vs-crdt.md)       | OT gerçekleştirmesi, simüle ağ, ölçülen senaryo sonuçları, çalıştırıcının kullanımı                                                                                                                                                                                                                                                                                                          |
| [docs/observability.md](docs/observability.md) | Relay metrikleri ve trace'leri, gözlemlenebilirlik yığını, demo yük profili, yakınsama fuzz testi                                                                                                                                                                                                                                                                                            |
| [docs/STATUS.md](docs/STATUS.md)               | Fazlara genel bakış ve biten her fazın içeriği                                                                                                                                                                                                                                                                                                                                               |
| [docs/adr/](docs/adr/)                         | Mimari karar kayıtları: [0001](docs/adr/0001-crdt-over-ot.md) operational transformation değil CRDT, [0002](docs/adr/0002-custom-sync-provider.md) özel bir senkronizasyon sağlayıcısı ve protokolü, [0003](docs/adr/0003-single-relay-instance.md) veritabanı başına tek relay örneği, [0004](docs/adr/0004-own-crdt-fugue.md) kendi dizi CRDT'miz: Rust'ta Fugue, WebAssembly'ye derlenmiş |

## Katkı

Bu kişisel bir portfolyo projesidir ve şu an dışarıdan katkıya açık değildir; issue'lar ve öneriler memnuniyetle karşılanır. Çalışma düzeni: her değişiklik için bir dal, küçük ve odaklı commit'ler, birleştirmeden önce yeşil CI.

## Lisans

[MIT Lisansı](LICENSE) ile yayımlanmıştır.
