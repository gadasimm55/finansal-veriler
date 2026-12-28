# Para — Banka Kıymetli Maden Fiyatları

Ziraat Bankası ve VakıfBank’ın yayımladığı kıymetli maden alış/satış fiyatlarını gösterir. Sunucu kaynakları dakikada bir yeniler ve yalnızca bu iki bankadan alınan günlük fiyat istatistiklerini yerel olarak saklar.

## Yerelde çalıştırma

Node.js 18.18 veya üstü gerekir. Harici paket kurulumu gerekmez.

```sh
npm start
```

Ardından `http://localhost:3000` adresini açın. Barındırma sağlayıcısı `PORT` değişkeni verirse sunucu o portu kullanır.

## Günlük istatistikler

Sunucu başarılı fiyat yanıtlarını `data/daily-stats.json` dosyasına yazar. Her ürün için seçilen günün ilk kaydı açılış, son başarılı kaydı gün içindeki son fiyat olarak gösterilir. Alış/satış farkı, yüzde değişim, gözlenen en düşük/en yüksek değer ve kayıt sayısı da hesaplanır.

İstatistikler uygulama çalışmaya başladıktan sonra birikir; önceden alınmamış günler için geçmiş fiyat oluşturulmaz. Gün içindeki son kayıt, bankanın resmî kapanış fiyatını garanti etmez. Sunucu kapalıyken aradaki fiyatlar kaydedilemez.

## Kaynaklar

- Ziraat Bankası: https://www.ziraatbank.com.tr/tr/fiyatlar-ve-oranlar
- VakıfBank: https://www.vakifbank.com.tr/tr/gunluk-finans

Canlı fiyatlar için Node.js web servisini çalıştırın; yalnızca statik dosya sunan barındırma yeterli değildir.
