# راهنمای استقرار سرور انبار

این راهنما برای اجرای اپ روی یک دستگاه همیشه‌روشن (مینی‌پی‌سی، سرور یا VPS) با آدرس ثابت و HTTPS است. بعد از آن، APK اندروید با همان آدرس کار می‌کند.

## نکات مهم پروژه

- اپ با Bun اجرا می‌شود: `app/server.js` و پورت آن `3000` است.
- داده‌ها در یک فایل SQLite است: `app/warehouse.db` (یا مسیر متغیر `DB_PATH`).
- کاربر مدیر فقط بار اول از `ADMIN_USER` و `ADMIN_PASS` ساخته می‌شود. بعد از آن، رمز را از صفحه «کاربران» عوض کنید. عوض کردن متغیرها بعد از ساخت پایگاه داده اثری ندارد.
- سرور باید روی همه رابط‌ها گوش بدهد تا فقط پشت HTTPS در دسترس باشد؛ پورت 3000 نباید از اینترنت باز باشد.

## قدم ۱: آماده کردن دستگاه

یک دستگاه لینوکسی (مثلاً Ubuntu) با IP ثابت یا دامنه انتخاب کنید. اگر IP خانه ثابت نیست، دو راه دارید:

1. **دامنه با IP ثابت**: یک دامنه بخرید و رکورد A آن را به IP سرور بدهید (یا از Dynamic DNS استفاده کنید).
2. **تونل Cloudflare**: بدون IP ثابت و بدون باز کردن پورت روی مودم، `cloudflared` نصب کنید و دامنه را به `http://127.0.0.1:3000` وصل کنید. در این حالت HTTPS هم خودکار است و لازم نیست Caddy نصب شود.

در ادامه فرض شده دامنه `anbar.example.com` دارید و به IP سرور اشاره می‌کند.

پورت‌های 80 و 443 را روی مودم/فایروال به این دستگاه هدایت کنید. پورت 3000 را باز نکنید.

## قدم ۲: نصب Bun و کد پروژه

```bash
sudo apt update && sudo apt install -y curl git unzip sqlite3
curl -fsSL https://bun.sh/install | bash
source ~/.bashrc
bun --version
```

پروژه را در مسیر `/opt/anbar` قرار دهید (اگر خصوصی است از همان مخزن GitHub با توکن بگیرید):

```bash
sudo mkdir -p /opt/anbar
sudo chown "$USER" /opt/anbar
git clone https://github.com/yassersar/anbar-yakh.git /opt/anbar
cd /opt/anbar/app
bun install
```

## قدم ۳: ساخت کاربر مدیر و اجرای آزمایشی

یک بار به صورت دستی اجرا کنید تا پایگاه داده ساخته شود. رمز قوی بگذارید:

```bash
cd /opt/anbar/app
ADMIN_USER=admin ADMIN_PASS='یک-رمز-قوی' bun run server.js
```

صفحه `http://127.0.0.1:3000` را از خود دستگاه با `curl -I http://127.0.0.1:3000/login` بررسی کنید. بعد با `Ctrl+C` متوقف کنید.

اگر `app/warehouse.db` از قبل وجود دارد، همین فایل را کپی کنید تا داده‌های قبلی منتقل شوند:

```bash
cp /مسیر/warehouse.db /opt/anbar/app/warehouse.db
```

## قدم ۴: اجرای همیشگی با systemd

فایل سرویس را بسازید:

```bash
sudo tee /etc/systemd/system/anbar.service > /dev/null <<'EOF'
[Unit]
Description=Anbar warehouse app
After=network.target

[Service]
Type=simple
User=anbar
WorkingDirectory=/opt/anbar/app
Environment=DB_PATH=/opt/anbar/app/warehouse.db
Environment=ADMIN_USER=admin
Environment=ADMIN_PASS=یک-رمز-قوی
ExecStart=/home/anbar/.bun/bin/bun run server.js
Restart=always
RestartSec=3

[Install]
WantedBy=multi-user.target
EOF
```

یک کاربر مخصوص بدون دسترسی مدیر بسازید و مالکیت فایل‌ها را به آن بدهید:

```bash
sudo useradd -r -m -d /home/anbar -s /usr/sbin/nologin anbar
sudo chown -R anbar:anbar /opt/anbar
```

اگر Bun در مسیر دیگری نصب است، مسیر `ExecStart` را اصلاح کنید (`which bun`). سپس:

```bash
sudo systemctl daemon-reload
sudo systemctl enable --now anbar
sudo systemctl status anbar
```

برای دیدن خطاها: `journalctl -u anbar -f`

## قدم ۵: HTTPS با Caddy

Caddy گواهی HTTPS را خودکار می‌گیرد و تمدید می‌کند. نصب:

```bash
sudo apt install -y debian-keyring debian-archive-keyring apt-transport-https
curl -1sLf 'https://dl.cloudsmith.io/public/caddy/stable/gpg.key' | sudo gpg --dearmor -o /usr/share/keyrings/caddy-stable-archive-keyring.gpg
curl -1sLf 'https://dl.cloudsmith.io/public/caddy/stable/debian.deb.txt' | sudo tee /etc/apt/sources.list.d/caddy-stable.list
sudo apt update && sudo apt install -y caddy
```

فایل `/etc/caddy/Caddyfile` را با این محتوا جایگزین کنید (دامنه خودتان را بگذارید):

```
anbar.example.com {
    reverse_proxy 127.0.0.1:3000
}
```

سپس:

```bash
sudo systemctl reload caddy
```

حالا `https://anbar.example.com/login` باید باز شود. اگر باز نشد، این‌ها را بررسی کنید: رکورد دامنه (A) به IP درست اشاره کند، پورت‌های 80 و 443 باز باشند، و `systemctl status caddy` خطا نداشته باشد.

## قدم ۶: مسدود کردن پورت 3000 از بیرون

سرور Bun روی همه رابط‌ها گوش می‌دهد، پس با فایروال فقط HTTP/HTTPS را باز بگذارید:

```bash
sudo ufw allow OpenSSH
sudo ufw allow 80/tcp
sudo ufw allow 443/tcp
sudo ufw enable
```

## قدم ۷: پشتیبان‌گیری روزانه

فایل پایگاه داده را روزانه کپی کنید. با cron:

```bash
sudo mkdir -p /var/backups/anbar
sudo crontab -e
```

این خط را اضافه کنید (هر شب ساعت ۲):

```
0 2 * * * sqlite3 /opt/anbar/app/warehouse.db ".backup '/var/backups/anbar/warehouse-$(date +\%F).db'" && find /var/backups/anbar -name '*.db' -mtime +30 -delete
```

نسخه‌های قدیمی‌تر از ۳۰ روز پاک می‌شوند. بهتر است پوشه پشتیبان را به جای دیگری هم کپی کنید.

## قدم ۸: اتصال APK

APK را از بخش Artifacts مخزن GitHub دانلود و روی گوشی نصب کنید. بار اول آدرس زیر را وارد کنید:

```
https://anbar.example.com
```

- با کاربر مدیر وارد شوید.
- در صفحه «کاربران» برای هر پرسنل کاربر بسازید، نوع دسترسی (مدیر، اپراتور، مشاهده‌گر) و انبارهای مجاز را انتخاب کنید.
- رمز `admin` را عوض کنید.

## به‌روزرسانی اپ

```bash
cd /opt/anbar
git pull
cd app && bun install
sudo systemctl restart anbar
```

تغییرات پایگاه داده (جدول‌های جدید) خودکار و بدون پاک شدن داده‌ها اعمال می‌شوند.

## عیب‌یابی سریع

- **صفحه باز نمی‌شود**: `systemctl status anbar` و `systemctl status caddy` را ببینید.
- **HTTPS خطا می‌دهد**: دامنه باید به IP سرور اشاره کند و پورت 80 باز باشد.
- **از گوشی باز نمی‌شود ولی از سرور باز می‌شود**: فایروال/مودم پورت 443 را باز نکرده.
- **بعد از ری‌استارت همه از اپ خارج می‌شوند**: طبیعی است؛ نشست‌ها در حافظه سرور نگه داشته می‌شوند.
- **رمز مدیر را فراموش کردید**: رمز فقط به صورت هش ذخیره شده و قابل بازیابی نیست؛ کاربر مدیر دیگری بسازید و رمز را از صفحه کاربران عوض کنید.
