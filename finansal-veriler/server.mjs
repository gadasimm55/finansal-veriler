import { createServer } from 'node:http';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('.', import.meta.url));
const port = Number(process.env.PORT) || 3000;
const ZIRAAT_URL = 'https://www.ziraatbank.com.tr/tr/fiyatlar-ve-oranlar';
const VAKIF_PAGE_URL = 'https://www.vakifbank.com.tr/tr/gunluk-finans';
const VAKIF_TOKEN_URL = 'https://www.vakifbank.com.tr/plugins/getToken';
const VAKIF_API_URL = 'https://inbound.apigateway.vakifbank.com.tr:8443/preciousMetalPrices';
const USER_AGENT = 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const SOURCE_INTERVAL_MS = 60_000;
const historyPath = resolve(root, 'data', 'daily-stats.json');
const history = { version: 1, days: {} };

const state = {
  asOfDate: istanbulDate(),
  checkedAt: null,
  sources: {
    ziraat: { ok: false, stale: true, lastUpdated: null, rows: [] },
    vakifbank: { ok: false, stale: true, lastUpdated: null, rows: [] },
  },
};

let refreshPromise = null;
let lastManualRefreshAt = 0;

function istanbulDate(value = new Date()) {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Europe/Istanbul', year: 'numeric', month: '2-digit', day: '2-digit',
  }).formatToParts(value);
  const fields = Object.fromEntries(parts.map((part) => [part.type, part.value]));
  return `${fields.year}-${fields.month}-${fields.day}`;
}

async function loadHistory() {
  try {
    const saved = JSON.parse(await readFile(historyPath, 'utf8'));
    if (saved?.version === 1 && saved.days && typeof saved.days === 'object') history.days = saved.days;
  } catch (error) {
    if (error?.code !== 'ENOENT') console.error('Günlük fiyat geçmişi okunamadı:', error.message);
  }
}

function decodeHtml(value) {
  return value
    .replace(/&nbsp;|&#160;|&#xA0;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&#(\d+);/g, (_, code) => String.fromCodePoint(Number(code)))
    .replace(/&#x([0-9a-f]+);/gi, (_, code) => String.fromCodePoint(parseInt(code, 16)));
}

function cellText(html) {
  return decodeHtml(html.replace(/<br\s*\/?\s*>/gi, ' ').replace(/<[^>]*>/g, ' '))
    .replace(/\s+/g, ' ').trim();
}

function parseTable(tableHtml) {
  return [...tableHtml.matchAll(/<tr\b[^>]*>([\s\S]*?)<\/tr>/gi)]
    .map((row) => [...row[1].matchAll(/<t[dh]\b[^>]*>([\s\S]*?)<\/t[dh]>/gi)].map((cell) => cellText(cell[1])))
    .filter((row) => row.length >= 4);
}

async function fetchZiraat() {
  const response = await fetch(ZIRAAT_URL, {
    headers: { 'User-Agent': USER_AGENT, Accept: 'text/html,application/xhtml+xml' },
    signal: AbortSignal.timeout(18_000),
  });
  if (!response.ok) throw new Error(`Ziraat sayfası HTTP ${response.status}`);
  const html = await response.text();
  const tables = [...html.matchAll(/<table\b[^>]*>[\s\S]*?<\/table>/gi)].map((match) => parseTable(match[0]));
  const required = ['A01', 'A02', 'G02'];
  const matching = tables.filter((rows) => {
    const codes = rows.map((row) => row[0].toUpperCase().replace(/\*/g, '').trim());
    return required.every((code) => codes.includes(code));
  });
  // Ziraat publishes gişe and internet kuru in separate tables; the latter is last.
  const rows = matching.at(-1);
  if (!rows) throw new Error('Ziraat kıymetli maden tablosu bulunamadı');
  return required.map((code) => {
    const row = rows.find((cells) => cells[0].toUpperCase().replace(/\*/g, '').trim() === code);
    return { code: row[0], purity: row[1], buy: row[2], sell: row[3] };
  });
}

function cookiesFrom(headers) {
  const setCookies = typeof headers.getSetCookie === 'function' ? headers.getSetCookie() : [headers.get('set-cookie')].filter(Boolean);
  return setCookies.flatMap((line) => line.split(/,(?=\s*[^;,=\s]+=[^;,]+)/))
    .map((line) => line.split(';', 1)[0].trim()).filter(Boolean).join('; ');
}

async function fetchVakifbank() {
  const page = await fetch(VAKIF_PAGE_URL, {
    headers: { 'User-Agent': USER_AGENT, Accept: 'text/html,application/xhtml+xml' },
    signal: AbortSignal.timeout(18_000),
  });
  if (!page.ok) throw new Error(`VakıfBank sayfası HTTP ${page.status}`);
  const cookie = cookiesFrom(page.headers);

  const tokenResponse = await fetch(VAKIF_TOKEN_URL, {
    method: 'POST',
    headers: {
      'User-Agent': USER_AGENT, Accept: 'application/json', 'Content-Type': 'application/json',
      'X-INTERNAL-REQ': '1', scope: 'public', Origin: 'https://www.vakifbank.com.tr',
      Referer: VAKIF_PAGE_URL, ...(cookie ? { Cookie: cookie } : {}),
    },
    body: '{}', signal: AbortSignal.timeout(18_000),
  });
  if (!tokenResponse.ok) throw new Error(`VakıfBank token isteği HTTP ${tokenResponse.status}`);
  const tokenBody = await tokenResponse.json();
  if (!tokenBody?.success || !tokenBody?.token) throw new Error('VakıfBank public token alınamadı');

  const apiResponse = await fetch(VAKIF_API_URL, {
    method: 'POST',
    headers: {
      'User-Agent': USER_AGENT, Accept: 'application/json', 'Content-Type': 'application/json',
      Authorization: `Bearer ${tokenBody.token}`, scope: 'public', Origin: 'https://www.vakifbank.com.tr',
      Referer: VAKIF_PAGE_URL,
    },
    body: JSON.stringify({ PriceDate: `${istanbulDate()}T00:00:00+03:00` }),
    signal: AbortSignal.timeout(18_000),
  });
  if (!apiResponse.ok) throw new Error(`VakıfBank fiyat API’si HTTP ${apiResponse.status}`);
  const result = await apiResponse.json();
  const prices = result?.Data?.Prices;
  if (!Array.isArray(prices) || prices.length === 0) throw new Error('VakıfBank fiyat listesi boş');
  return prices.map((item) => ({
    name: item.Name,
    // VakıfBank's public template labels SaleRate as alış and PurchaseRate as satış.
    buy: item.SaleRate,
    sell: item.PurchaseRate,
    purity: item.PurityDegree,
  }));
}

async function refreshSource(key, loader) {
  try {
    const rows = await loader();
    if (!rows.length) throw new Error('Fiyat listesi boş');
    state.sources[key] = { ok: true, stale: false, lastUpdated: new Date().toISOString(), rows };
  } catch (error) {
    const previous = state.sources[key];
    state.sources[key] = {
      ...previous, ok: Boolean(previous.lastUpdated), stale: true,
      error: error instanceof Error ? error.message : 'Kaynak verisi alınamadı',
    };
  }
}

function numericPrice(value) {
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  let text = String(value ?? '').trim().replace(/\s/g, '');
  if (text.includes(',')) text = text.replace(/\./g, '').replace(',', '.');
  const number = Number(text);
  return Number.isFinite(number) ? number : null;
}

function updateDailyHistory() {
  for (const [source, record] of Object.entries(state.sources)) {
    if (!record.ok || record.stale || !record.lastUpdated) continue;
    const date = istanbulDate(new Date(record.lastUpdated));
    history.days[date] ||= {};
    const at = record.lastUpdated;
    for (const row of record.rows) {
      const id = String(row.code || row.name || '').trim();
      const buy = numericPrice(row.buy);
      const sell = numericPrice(row.sell);
      if (!id || buy === null || sell === null) continue;
      const key = `${source}:${id}`;
      const previous = history.days[date][key];
      const quote = { buy, sell, at };
      history.days[date][key] = {
        source, id, code: row.code || '', name: row.name || row.purity || row.code || id,
        purity: row.purity || '', samples: (previous?.samples || 0) + 1,
        opening: previous?.opening || quote, closing: quote,
        buyHigh: Math.max(previous?.buyHigh ?? buy, buy), buyLow: Math.min(previous?.buyLow ?? buy, buy),
        sellHigh: Math.max(previous?.sellHigh ?? sell, sell), sellLow: Math.min(previous?.sellLow ?? sell, sell),
      };
    }
  }
}

async function saveHistory() {
  const directory = resolve(root, 'data');
  await mkdir(directory, { recursive: true });
  const temporaryPath = `${historyPath}.tmp`;
  await writeFile(temporaryPath, JSON.stringify({ version: 1, days: history.days }), 'utf8');
  await rename(temporaryPath, historyPath);
}

function dailyRows(date) {
  const order = { ziraat: 0, vakifbank: 1 };
  return Object.values(history.days[date] || {}).sort((a, b) => order[a.source] - order[b.source] || a.name.localeCompare(b.name, 'tr'));
}

async function refreshAll() {
  if (refreshPromise) return refreshPromise;
  refreshPromise = (async () => {
    await loadHistory();
    state.checkedAt = new Date().toISOString();
    state.asOfDate = istanbulDate();
    await Promise.all([refreshSource('ziraat', fetchZiraat), refreshSource('vakifbank', fetchVakifbank)]);
    state.checkedAt = new Date().toISOString();
    state.asOfDate = istanbulDate();
    updateDailyHistory();
    try { await saveHistory(); } catch (error) { console.error('Günlük fiyat geçmişi kaydedilemedi:', error.message); }
    return state;
  })();
  try { return await refreshPromise; } finally { refreshPromise = null; }
}

function sendJson(response, status, body) {
  response.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store, max-age=0' });
  response.end(JSON.stringify(body));
}

await loadHistory();

const server = createServer(async (request, response) => {
  const url = new URL(request.url, `http://${request.headers.host || 'localhost'}`);
  const pathname = url.pathname;
  if (pathname === '/api/prices' && request.method === 'GET') {
    if (refreshPromise) await refreshPromise;
    sendJson(response, 200, {
      ...state,
      daily: dailyRows(istanbulDate()),
      availableDates: Object.keys(history.days).sort().reverse(),
    });
    return;
  }
  if (pathname === '/api/history' && request.method === 'GET') {
    const date = url.searchParams.get('date') || istanbulDate();
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) {
      sendJson(response, 400, { error: 'Geçersiz tarih.' });
      return;
    }
    sendJson(response, 200, { date, rows: dailyRows(date) });
    return;
  }
  if (pathname === '/api/refresh' && request.method === 'POST') {
    if (Date.now() - lastManualRefreshAt > 30_000) {
      lastManualRefreshAt = Date.now();
      await refreshAll();
    }
    sendJson(response, 200, {
      ...state,
      daily: dailyRows(istanbulDate()),
      availableDates: Object.keys(history.days).sort().reverse(),
    });
    return;
  }
  if (pathname === '/health') {
    sendJson(response, 200, { ok: true });
    return;
  }
  if (request.method !== 'GET' || (pathname !== '/' && pathname !== '/index.html')) {
    response.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    response.end('Not found');
    return;
  }
  try {
    const html = await readFile(resolve(root, 'index.html'));
    response.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-cache' });
    response.end(html);
  } catch {
    response.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' });
    response.end('Site files could not be read.');
  }
});

server.listen(port, '0.0.0.0', () => {
  console.log(`Para değerli maden fiyatları: http://localhost:${port}`);
  void refreshAll();
});

const refreshTimer = setInterval(() => void refreshAll(), SOURCE_INTERVAL_MS);
refreshTimer.unref();
