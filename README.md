# Backend Podcast Downloader

Маленький Node.js-скрипт для скачивания MP3-выпусков подкаста https://bknd.pro/podcast/.

## Требования

- Node.js 18+

## Запуск

```bash
npm run download
```

По умолчанию выпуски сохраняются в `downloads/`.

Полезные опции:

```bash
npm run download -- --limit 1
npm run download -- --dry-run
npm run download -- --out my-downloads
```
