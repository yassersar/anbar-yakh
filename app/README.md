# انبار - اپ جدید (پایگاه داده مستقل)

اپ وب مستقل مبتنی بر workflow قبلی، با پایگاه داده SQLite (مستقل، بدون Google Sheets).

## اجرا

```bash
cd app
bun run server.js
```

سپس مرورگر را به http://localhost:3000 ببرید.

## فایل‌های مهم
- server.js: سرور و منطق ثبت درخواست
- warehouse.db: پایگاه داده (خودکار ساخته می‌شود)
