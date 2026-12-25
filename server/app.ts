import express from 'express';
import cors from 'cors';
import axios from 'axios';
import routes from './routes/routes.js';
import { BASEURL, FALLBACK_BASEURLS } from './src/config.js';

/**
 * Aplikasi scraper Otakudesu yang berjalan sebagai serverless function
 * di deployment yang sama dengan website, jadi clone memanggil API
 * lewat domain sendiri (path /v1/...) tanpa host terpisah.
 */
const app = express();

app.use(cors());
// Vercel meneruskan /v1/* ke function ini lewat query __path;
// kembalikan path aslinya supaya router scraper cocok.
app.use((req, _res, next) => {
  const parsed = new URL(req.url, 'http://localhost');
  const forwarded = parsed.searchParams.get('__path');
  if (forwarded) {
    parsed.searchParams.delete('__path');
    const query = parsed.searchParams.toString();
    req.url = forwarded + (query ? `?${query}` : '');
  } else if (req.url === '/api') {
    req.url = '/';
  } else if (req.url.startsWith('/api/')) {
    req.url = req.url.slice(4);
  }
  next();
});

const SOURCE_BASES = [...FALLBACK_BASEURLS, BASEURL];
const ALLOWED_HOSTS = new Set([
  ...SOURCE_BASES.map((base) => new URL(base).hostname),
  'otakudesu.show',
  'otakudesu.site'
]);

const browserHeaders = (referer: string) => ({
  'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
  Accept: 'text/html,application/xhtml+xml,image/avif,image/webp,image/apng,*/*;q=0.8',
  'Accept-Language': 'id-ID,id;q=0.9,en-US;q=0.8,en;q=0.7',
  Referer: referer
});

/**
 * URL sumber yang aman diproxy: hanya path di host Otakudesu yang
 * dikenal (domain utama/mirror), bukan URL bebas dari pengunjung.
 */
const parseSourceUrl = (raw: unknown): URL | undefined => {
  if (typeof raw !== 'string' || !raw) return undefined;
  try {
    const parsed = new URL(raw, `${BASEURL}/`);
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return undefined;
    if (!ALLOWED_HOSTS.has(parsed.hostname)) return undefined;
    return parsed;
  } catch {
    return undefined;
  }
};

/** Kandidat URL di mirror dulu, baru domain utama, untuk path yang sama. */
const sourceCandidates = (parsed: URL): string[] => {
  const path = `${parsed.pathname}${parsed.search}`;
  return [...new Set([...SOURCE_BASES.map((base) => `${base}${path}`), parsed.toString()])];
};

/**
 * Proxy poster lewat domain sendiri. Poster di domain utama kena
 * 403 Cloudflare dari browser pengunjung maupun image proxy pihak
 * ketiga, sedangkan mirror melayani file yang sama; server yang
 * mengambilkannya dari mirror lalu meneruskan sebagai gambar.
 */
app.get('/v1/poster', async (req, res) => {
  const parsed = parseSourceUrl(req.query.url);
  if (!parsed || !parsed.pathname.startsWith('/wp-content/uploads/')) {
    return res.status(400).json({ status: 'Error', message: 'Invalid poster url' });
  }
  for (const candidate of sourceCandidates(parsed)) {
    try {
      const response = await axios.get<ArrayBuffer>(candidate, {
        headers: browserHeaders(`${new URL(candidate).origin}/`),
        timeout: 15000,
        responseType: 'arraybuffer',
        validateStatus: (status) => status === 200
      });
      const contentType = String(response.headers['content-type'] ?? '');
      if (!contentType.startsWith('image/')) continue;
      res.setHeader('Content-Type', contentType);
      res.setHeader('Cache-Control', 'public, max-age=86400, s-maxage=86400');
      res.setHeader('X-Content-Type-Options', 'nosniff');
      return res.status(200).send(Buffer.from(response.data));
    } catch {
      // coba kandidat berikutnya
    }
  }
  return res.status(502).json({ status: 'Error', message: 'Poster unavailable' });
});

/**
 * Proxy halaman embed player lewat domain sendiri. stream_url dari
 * sumber berbentuk path relatif /embed/...; kalau langsung dipasang
 * ke iframe, browser memuatnya dari domain clone (beranda sendiri),
 * dan kalau diarahkan ke mirror, X-Frame-Options SAMEORIGIN di sana
 * memblokir iframe lintas domain. Server mengambil HTML player dari
 * mirror dan meneruskannya dari domain sendiri supaya bisa diputar.
 */
app.get('/v1/embed', async (req, res) => {
  const parsed = parseSourceUrl(req.query.url);
  if (!parsed || !parsed.pathname.startsWith('/embed/')) {
    return res.status(400).json({ status: 'Error', message: 'Invalid embed url' });
  }
  for (const candidate of sourceCandidates(parsed)) {
    try {
      const response = await axios.get<string>(candidate, {
        headers: browserHeaders(`${new URL(candidate).origin}/`),
        timeout: 15000,
        responseType: 'text',
        validateStatus: (status) => status === 200
      });
      const origin = new URL(candidate).origin;
      let html = String(response.data).replace(
        /<base\s+href="\/([^"]*)">/i,
        `<base href="${origin}/$1">`
      );
      // Sumber video di halaman embed terikat IP server embed, jadi
      // browser/WebView pengunjung ditolak (player abu-abu, 0:00).
      // Arahkan ke relay domain sendiri yang meneruskan Range request.
      html = html.replace(
        /(src=")(https:\/\/[^"]*\.googlevideo\.com\/[^"]*)(")/gi,
        (_m, pre, src, post) =>
          `${pre}/v1/video?src=${encodeURIComponent(src.replace(/&amp;/g, '&'))}${post}`
      );
      // Player bawaan embed hanya setinggi 90vh tanpa lebar, sehingga
      // tampil sebagai kotak abu-abu sempit di HP. Penuhi iframe.
      html = html
        .replace(/<video\b/i, '<video playsinline preload="metadata" style="width:100%;height:100%;background:#000"')
        .replace(/video\s*\{[^}]*\}/i, 'video { width: 100%; height: 100%; background: #000; }');
      res.setHeader('Content-Type', 'text/html; charset=utf-8');
      res.setHeader('Cache-Control', 'private, max-age=300');
      res.setHeader('X-Content-Type-Options', 'nosniff');
      res.setHeader(
        'Content-Security-Policy',
        "default-src 'none'; script-src 'unsafe-inline' https: blob:; style-src 'unsafe-inline' https:; img-src https: data: blob:; media-src 'self' https: blob: data:; connect-src 'self' https: blob: data:; frame-src https:; font-src https: data:"
      );
      return res.status(200).send(html);
    } catch {
      // coba kandidat berikutnya
    }
  }
  return res.status(502).json({ status: 'Error', message: 'Stream unavailable' });
});

/**
 * Relay file video lewat domain sendiri dengan dukungan Range,
 * supaya seeking dan buffering di HP/WebView tetap jalan.
 * Hanya host googlevideo yang boleh direlay.
 */
app.get('/v1/video', async (req, res) => {
  const raw = typeof req.query.src === 'string' ? req.query.src : '';
  let target: URL;
  try {
    target = new URL(raw);
  } catch {
    return res.status(400).json({ status: 'Error', message: 'Invalid video url' });
  }
  if (target.protocol !== 'https:' || !target.hostname.endsWith('.googlevideo.com')) {
    return res.status(400).json({ status: 'Error', message: 'Invalid video url' });
  }
  try {
    const response = await axios.get(target.toString(), {
      headers: {
        ...browserHeaders('https://otakudesu.site/'),
        ...(req.headers.range ? { Range: req.headers.range } : {})
      },
      timeout: 30000,
      responseType: 'stream',
      validateStatus: (status) => status === 200 || status === 206
    });
    res.status(response.status);
    for (const header of ['content-type', 'content-length', 'content-range', 'accept-ranges']) {
      const value = response.headers[header];
      if (value) res.setHeader(header, String(value));
    }
    if (!response.headers['accept-ranges']) res.setHeader('Accept-Ranges', 'bytes');
    res.setHeader('Cache-Control', 'private, max-age=300');
    response.data.pipe(res);
    req.on('close', () => response.data.destroy());
  } catch {
    if (!res.headersSent) {
      return res.status(502).json({ status: 'Error', message: 'Video unavailable' });
    }
    res.end();
  }
});

/**
 * Daftar server mirror episode (480p/720p) yang sudah di-resolve
 * jadi URL player siap pasang di iframe. Mirror desustream diarahkan
 * ke proxy embed domain sendiri; mirror lain (mis. Mega) langsung.
 */
app.get('/v1/mirrors/:slug', async (req, res) => {
  const slug = req.params.slug;
  if (!/^[a-z0-9-]+$/i.test(slug)) {
    return res.status(400).json({ status: 'Error', message: 'Invalid slug' });
  }
  for (const base of SOURCE_BASES) {
    try {
      const pageUrl = `${base}/episode/${slug}/`;
      const page = await axios.get<string>(pageUrl, {
        headers: browserHeaders(`${base}/`),
        timeout: 15000,
        responseType: 'text',
        validateStatus: (status) => status === 200
      });
      const html = String(page.data);
      const cfg = html.match(/id="axcfg"[^>]*data-n="([^"]+)"[^>]*data-e="([^"]+)"/);
      const anchors = [...html.matchAll(/data-content="([^"]+)"[^>]*>([^<]+)<\/a>/g)];
      if (!cfg || anchors.length === 0) continue;
      const post = (data: Record<string, string>) =>
        axios.post(`${base}/wp-admin/admin-ajax.php`, new URLSearchParams(data).toString(), {
          headers: {
            ...browserHeaders(pageUrl),
            'Content-Type': 'application/x-www-form-urlencoded',
            Origin: base,
            'X-Requested-With': 'XMLHttpRequest'
          },
          timeout: 15000,
          validateStatus: (status) => status === 200
        });
      const nonceResponse = await post({ action: cfg[1] });
      const nonce = nonceResponse.data?.data;
      if (!nonce) continue;
      const mirrors = await Promise.all(
        anchors.map(async ([, content, label]) => {
          try {
            const item = JSON.parse(Buffer.from(content, 'base64').toString());
            const resolved = await post({
              id: String(item.id),
              i: String(item.i),
              q: String(item.q),
              nonce: String(nonce),
              action: cfg[2]
            });
            const embedHtml = Buffer.from(String(resolved.data?.data ?? ''), 'base64').toString();
            const src = embedHtml.match(/<iframe[^>]*\ssrc=["']([^"']+)["']/i)?.[1];
            if (!src) return undefined;
            const parsed = new URL(src.replace(/&amp;/g, '&'), `${base}/`);
            const url = /(^|\.)desustream\.(com|net)$/.test(parsed.hostname)
              ? `/v1/embed?url=${encodeURIComponent(`/embed/${parsed.hostname}${parsed.pathname}${parsed.search}`)}`
              : parsed.toString();
            return { server: label.trim(), quality: String(item.q), url };
          } catch {
            return undefined;
          }
        })
      );
      const data = mirrors.filter(Boolean);
      if (data.length === 0) continue;
      res.setHeader('Cache-Control', 'private, max-age=300');
      return res.status(200).json({ status: 'Ok', data });
    } catch {
      // coba mirror berikutnya
    }
  }
  return res.status(502).json({ status: 'Error', message: 'Mirrors unavailable' });
});

/**
 * Poster dan stream_url di respons API diarahkan ke proxy domain
 * sendiri di atas, supaya website tinggal memakainya apa adanya.
 */
const rewriteMediaUrls = (value: unknown): void => {
  if (Array.isArray(value)) {
    value.forEach(rewriteMediaUrls);
  } else if (value && typeof value === 'object') {
    for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
      if (key === 'poster' && typeof entry === 'string' && entry) {
        const absolute = entry.startsWith('/') ? `${BASEURL}${entry}` : entry;
        (value as Record<string, unknown>)[key] = `/v1/poster?url=${encodeURIComponent(absolute)}`;
      } else if (key === 'stream_url' && typeof entry === 'string' && entry) {
        const parsed = parseSourceUrl(entry);
        if (parsed && parsed.pathname.startsWith('/embed/')) {
          (value as Record<string, unknown>)[key] =
            `/v1/embed?url=${encodeURIComponent(`${parsed.pathname}${parsed.search}`)}`;
        }
      } else {
        rewriteMediaUrls(entry);
      }
    }
  }
};
app.use((_req, res, next) => {
  const json = res.json.bind(res);
  res.json = (body?: unknown) => {
    rewriteMediaUrls(body);
    return json(body);
  };
  next();
});

app.use(routes);

export default app;
