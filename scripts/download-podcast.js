const fs = require('node:fs');
const path = require('node:path');
const { pipeline } = require('node:stream/promises');
const { Readable } = require('node:stream');

const DEFAULT_HOME_URL = 'https://bknd.pro/podcast/';
const DEFAULT_OUTPUT_DIR = 'downloads';
const USER_AGENT = 'backend-podcast-downloader/1.0';

let activeTempPath = null;
let activeAbortController = null;

main().catch((error) => {
  cleanupActiveTemp();
  console.error(`Ошибка: ${error.message}`);
  process.exitCode = 1;
});

function parseArgs(argv) {
  const args = {
    homeUrl: DEFAULT_HOME_URL,
    feedUrl: null,
    outputDir: DEFAULT_OUTPUT_DIR,
    dryRun: false,
    limit: null,
  };

  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    const next = () => {
      index += 1;
      if (index >= argv.length) {
        throw new Error(`Для ${arg} нужно значение`);
      }
      return argv[index];
    };

    if (arg === '--url') {
      args.homeUrl = next();
    } else if (arg === '--feed') {
      args.feedUrl = next();
    } else if (arg === '--out' || arg === '-o') {
      args.outputDir = next();
    } else if (arg === '--dry-run') {
      args.dryRun = true;
    } else if (arg === '--limit') {
      const limit = Number.parseInt(next(), 10);
      if (!Number.isInteger(limit) || limit < 1) {
        throw new Error('--limit должен быть положительным числом');
      }
      args.limit = limit;
    } else if (arg === '--help' || arg === '-h') {
      printHelp();
      process.exit(0);
    } else {
      throw new Error(`Неизвестный аргумент: ${arg}`);
    }
  }

  return args;
}

async function main() {
  registerShutdownHandlers();

  const args = parseArgs(process.argv.slice(2));
  const outputDir = path.resolve(process.cwd(), args.outputDir);

  await fs.promises.mkdir(outputDir, { recursive: true });
  await removeStalePartFiles(outputDir);

  const episodes = await loadEpisodes(args.homeUrl, args.feedUrl);
  const selectedEpisodes = args.limit ? episodes.slice(0, args.limit) : episodes;

  if (selectedEpisodes.length === 0) {
    console.log('MP3-файлы не найдены.');
    return;
  }

  console.log(`Найдено выпусков: ${episodes.length}`);
  console.log(`Папка загрузки: ${outputDir}`);

  let downloaded = 0;
  let skipped = 0;

  for (const episode of selectedEpisodes) {
    const result = await downloadEpisode(episode, outputDir, args.dryRun);

    if (result === 'downloaded') {
      downloaded += 1;
    } else if (result === 'skipped') {
      skipped += 1;
    }
  }

  console.log(`Готово. Скачано: ${downloaded}. Пропущено: ${skipped}.`);
}

function printHelp() {
  console.log(`
Использование:
  npm run download -- [опции]

Опции:
  --url <url>     Страница подкаста. По умолчанию: ${DEFAULT_HOME_URL}
  --feed <url>    RSS-лента. Если не указана, скрипт найдёт её на странице.
  --out, -o <dir> Папка для MP3. По умолчанию: ${DEFAULT_OUTPUT_DIR}
  --dry-run       Показать, что будет скачано, без загрузки файлов.
  --limit <n>     Скачать только первые n выпусков. Удобно для проверки.
  --help, -h      Показать справку.
`.trim());
}

async function loadEpisodes(homeUrl, explicitFeedUrl) {
  const home = normalizeUrl(homeUrl);
  let feedUrl = explicitFeedUrl ? normalizeUrl(explicitFeedUrl, home) : null;

  if (!feedUrl) {
    const homepageHtml = await fetchText(home);
    feedUrl = findFeedUrl(homepageHtml, home);
  }

  if (feedUrl) {
    try {
      const feedXml = await fetchText(feedUrl);
      const rssEpisodes = parseRssEpisodes(feedXml);

      if (rssEpisodes.length > 0) {
        return rssEpisodes;
      }

      console.warn('RSS найден, но MP3 enclosure в нём нет. Пробую HTML-страницы.');
    } catch (error) {
      console.warn(`Не удалось прочитать RSS (${error.message}). Пробую HTML-страницы.`);
    }
  }

  return crawlHtmlEpisodes(home);
}

async function crawlHtmlEpisodes(homeUrl) {
  const homepageHtml = await fetchText(homeUrl);
  const episodeLinks = findEpisodePageUrls(homepageHtml, homeUrl);
  const episodes = parseHtmlMp3Links(homepageHtml, homeUrl, 'podcast');

  for (const episodeUrl of episodeLinks) {
    try {
      const episodeHtml = await fetchText(episodeUrl);
      episodes.push(...parseHtmlMp3Links(episodeHtml, episodeUrl, extractHtmlTitle(episodeHtml)));
    } catch (error) {
      console.warn(`Пропускаю ${episodeUrl}: ${error.message}`);
    }
  }

  return uniqueEpisodes(episodes);
}

async function fetchText(url) {
  const response = await fetch(url, {
    headers: { 'user-agent': USER_AGENT },
  });

  if (!response.ok) {
    throw new Error(`GET ${url} вернул ${response.status}`);
  }

  return response.text();
}

function findFeedUrl(html, baseUrl) {
  const linkTagMatch = html.match(/<link\b[^>]*type=["']application\/rss\+xml["'][^>]*href=["']([^"']+)["'][^>]*>/i);
  if (linkTagMatch) {
    return normalizeUrl(decodeXmlEntities(linkTagMatch[1]), baseUrl);
  }

  const anchorMatches = [...html.matchAll(/<a\b[^>]*href=["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi)];
  const rssAnchor = anchorMatches.find((match) => {
    const href = decodeXmlEntities(match[1]);
    const text = stripTags(match[2]).trim().toLowerCase();
    return text === 'rss' || /rss|feed|acast/i.test(href);
  });

  return rssAnchor ? normalizeUrl(decodeXmlEntities(rssAnchor[1]), baseUrl) : null;
}

function parseRssEpisodes(xml) {
  const itemMatches = [...xml.matchAll(/<item\b[^>]*>[\s\S]*?<\/item>/gi)];
  const episodes = [];

  for (const itemMatch of itemMatches) {
    const itemXml = itemMatch[0];
    const enclosureMatch = itemXml.match(/<enclosure\b([^>]*)\/?>/i);

    if (!enclosureMatch) {
      continue;
    }

    const attrs = parseAttributes(enclosureMatch[1]);
    if (!attrs.url || !/\.mp3(?:[?#]|$)|audio\/mpeg/i.test(`${attrs.url} ${attrs.type || ''}`)) {
      continue;
    }

    const title = extractXmlTag(itemXml, 'title') || attrs.url.split('/').filter(Boolean).at(-1) || 'episode';
    const guid = extractXmlTag(itemXml, 'guid');
    const length = Number.parseInt(attrs.length || '', 10);

    episodes.push({
      title: decodeXmlEntities(stripCdata(title)).trim(),
      guid: guid ? decodeXmlEntities(stripCdata(guid)).trim() : null,
      url: decodeXmlEntities(attrs.url),
      expectedSize: Number.isFinite(length) ? length : null,
    });
  }

  return uniqueEpisodes(episodes);
}

function parseHtmlMp3Links(html, baseUrl, fallbackTitle) {
  const links = [...html.matchAll(/<a\b[^>]*href=["']([^"']+\.mp3(?:\?[^"']*)?)["'][^>]*>([\s\S]*?)<\/a>/gi)];
  const title = extractHtmlTitle(html) || fallbackTitle || 'episode';

  return links.map((match, index) => ({
    title: links.length === 1 ? title : `${title} ${index + 1}`,
    guid: null,
    url: normalizeUrl(decodeXmlEntities(match[1]), baseUrl),
    expectedSize: null,
  }));
}

function findEpisodePageUrls(html, baseUrl) {
  const links = [...html.matchAll(/<a\b[^>]*href=["']([^"']+\.html(?:\?[^"']*)?)["'][^>]*>/gi)]
    .map((match) => normalizeUrl(decodeXmlEntities(match[1]), baseUrl))
    .filter((url) => /\/episodes\//i.test(url));

  return [...new Set(links)];
}

function extractHtmlTitle(html) {
  const h1 = html.match(/<h1\b[^>]*>([\s\S]*?)<\/h1>/i);
  if (h1) {
    return decodeXmlEntities(stripTags(h1[1])).trim();
  }

  const title = html.match(/<title\b[^>]*>([\s\S]*?)<\/title>/i);
  return title ? decodeXmlEntities(stripTags(title[1])).trim() : null;
}

async function downloadEpisode(episode, outputDir, dryRun) {
  const filename = buildFilename(episode);
  const targetPath = path.join(outputDir, filename);
  const tempPath = `${targetPath}.part`;

  if (await isCompleteFile(targetPath, episode)) {
    console.log(`Пропуск: ${filename}`);
    return 'skipped';
  }

  await removeIfExists(targetPath);
  await removeIfExists(tempPath);

  if (dryRun) {
    console.log(`Скачать: ${filename} <- ${episode.url}`);
    return 'skipped';
  }

  console.log(`Скачиваю: ${filename}`);

  activeTempPath = tempPath;
  activeAbortController = new AbortController();

  try {
    const response = await fetch(episode.url, {
      headers: { 'user-agent': USER_AGENT },
      signal: activeAbortController.signal,
    });

    if (!response.ok || !response.body) {
      throw new Error(`GET ${episode.url} вернул ${response.status}`);
    }

    await pipeline(Readable.fromWeb(response.body), fs.createWriteStream(tempPath, { flags: 'wx' }));

    const downloadedSize = (await fs.promises.stat(tempPath)).size;
    const expectedSize = getContentLength(response) || episode.expectedSize;

    if (expectedSize && downloadedSize !== expectedSize) {
      throw new Error(`размер ${downloadedSize} байт не совпадает с ожидаемым ${expectedSize}`);
    }

    await fs.promises.rename(tempPath, targetPath);
    console.log(`Сохранено: ${filename}`);
    return 'downloaded';
  } catch (error) {
    await removeIfExists(tempPath);
    throw error;
  } finally {
    activeTempPath = null;
    activeAbortController = null;
  }
}

async function isCompleteFile(filePath, episode) {
  try {
    const stat = await fs.promises.stat(filePath);

    if (stat.size === 0) {
      return false;
    }

    if (!episode.expectedSize || stat.size === episode.expectedSize) {
      return true;
    }

    const remoteSize = await fetchContentLength(episode.url);
    return !remoteSize || stat.size === remoteSize;
  } catch (error) {
    if (error.code === 'ENOENT') {
      return false;
    }

    throw error;
  }
}

async function fetchContentLength(url) {
  let response;

  try {
    response = await fetch(url, {
      method: 'HEAD',
      headers: { 'user-agent': USER_AGENT },
    });
  } catch {
    return null;
  }

  if (!response.ok) {
    return null;
  }

  return getContentLength(response);
}

async function removeStalePartFiles(outputDir) {
  const entries = await fs.promises.readdir(outputDir, { withFileTypes: true });

  for (const entry of entries) {
    if (entry.isFile() && entry.name.endsWith('.part')) {
      const filePath = path.join(outputDir, entry.name);
      await fs.promises.unlink(filePath);
      console.log(`Удалён недокачанный файл: ${entry.name}`);
    }
  }
}

async function removeIfExists(filePath) {
  try {
    await fs.promises.unlink(filePath);
  } catch (error) {
    if (error.code !== 'ENOENT') {
      throw error;
    }
  }
}

function cleanupActiveTemp() {
  if (activeAbortController) {
    activeAbortController.abort();
  }

  if (!activeTempPath) {
    return;
  }

  try {
    fs.unlinkSync(activeTempPath);
  } catch (error) {
    if (error.code !== 'ENOENT') {
      console.error(`Не удалось удалить ${activeTempPath}: ${error.message}`);
    }
  }
}

function registerShutdownHandlers() {
  for (const signal of ['SIGINT', 'SIGTERM']) {
    process.once(signal, () => {
      console.log(`\nПолучен ${signal}. Удаляю недокачанный файл и завершаю работу.`);
      cleanupActiveTemp();
      process.exit(130);
    });
  }
}

function getContentLength(response) {
  const value = Number.parseInt(response.headers.get('content-length') || '', 10);
  return Number.isFinite(value) ? value : null;
}

function uniqueEpisodes(episodes) {
  const seen = new Set();
  const result = [];

  for (const episode of episodes) {
    if (!episode.url || seen.has(episode.url)) {
      continue;
    }

    seen.add(episode.url);
    result.push(episode);
  }

  return result;
}

function buildFilename(episode) {
  const baseName = sanitizeFilename(episode.title || episode.guid || 'episode');
  return ensureMp3Extension(baseName || sanitizeFilename(episode.guid || 'episode'));
}

function ensureMp3Extension(filename) {
  return filename.toLowerCase().endsWith('.mp3') ? filename : `${filename}.mp3`;
}

function sanitizeFilename(value) {
  return value
    .replace(/[<>:"/\\|?*\x00-\x1F]/g, ' ')
    .replace(/\s+/g, ' ')
    .replace(/[. ]+$/g, '')
    .trim()
    .slice(0, 180);
}

function parseAttributes(value) {
  const attrs = {};
  const matches = value.matchAll(/([:\w-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g);

  for (const match of matches) {
    attrs[match[1]] = match[2] ?? match[3] ?? '';
  }

  return attrs;
}

function extractXmlTag(xml, tagName) {
  const match = xml.match(new RegExp(`<${escapeRegExp(tagName)}\\b[^>]*>([\\s\\S]*?)<\\/${escapeRegExp(tagName)}>`, 'i'));
  return match ? match[1] : null;
}

function stripCdata(value) {
  return value.replace(/^<!\[CDATA\[/, '').replace(/\]\]>$/, '');
}

function stripTags(value) {
  return value.replace(/<[^>]*>/g, '');
}

function decodeXmlEntities(value) {
  return value
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#(\d+);/g, (_, code) => String.fromCodePoint(Number.parseInt(code, 10)))
    .replace(/&#x([\da-f]+);/gi, (_, code) => String.fromCodePoint(Number.parseInt(code, 16)));
}

function normalizeUrl(value, baseUrl) {
  return new URL(value, baseUrl).toString();
}

function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}
