import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { BlobNotFoundError, BlobPreconditionFailedError, get, head, list, put } from '@vercel/blob';
import { handleUpload } from '@vercel/blob/client';
import { bookFields, mergeBook } from '../cloud-fields.js';

const maxPdf = 150 * 1024 * 1024;
const maxAge = 180 * 24 * 3600;
const renewWithin = 90 * 24 * 3600;
const cookieName = '__Host-edna';
const idPattern = /^[a-f0-9]{64}$/;
const settings = { access: 'private', addRandomSuffix: false };
const pdfPath = (profile, id) => profile + '/pdf/' + id + '.pdf';
const bookPath = (profile, id) => profile + '/books/' + id + '.json';
const digest = value => createHash('sha256').update(value).digest();
const legacySignature = (password, expiry) =>
  createHmac('sha256', password).update('edna-library:' + expiry).digest('hex');
const signature = (profile, password, expiry) =>
  createHmac('sha256', process.env.BLOB_READ_WRITE_TOKEN)
    .update(JSON.stringify(['sereno-session', profile, password, String(expiry)])).digest('hex');
const matches = (actual, expected) =>
  timingSafeEqual(Buffer.from(actual, 'hex'), Buffer.from(expected, 'hex'));

function session(cookie, passwords, now) {
  const value = cookie?.split(/;\s*/).find(part => part.startsWith(cookieName + '='))?.slice(cookieName.length + 1);
  const current = value?.match(/^(edna|laryssa)\.(\d{10})\.([a-f0-9]{64})$/);
  if (current) {
    const [, profile, expiry, mac] = current;
    if (passwords[profile] && Number(expiry) > now && matches(mac, signature(profile, passwords[profile], expiry))) {
      return { profile, expiry: Number(expiry) };
    }
    return null;
  }
  const legacy = value?.match(/^(\d{10})\.([a-f0-9]{64})$/);
  if (legacy && Number(legacy[1]) > now && matches(legacy[2], legacySignature(passwords.edna, legacy[1]))) {
    return { profile: 'edna', expiry: Number(legacy[1]), legacy: true };
  }
  return null;
}

function setSessionCookie(res, value, age) {
  res.setHeader('Set-Cookie', cookieName + '=' + value +
    '; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=' + age);
}

function rememberDevice(res, profile, password, now) {
  const expiry = now + maxAge;
  setSessionCookie(res, profile + '.' + expiry + '.' + signature(profile, password, expiry), maxAge);
}

async function readBook(path) {
  const item = await get(path, { access: 'private', useCache: false });
  return item?.statusCode === 200
    ? { book: await new Response(item.stream).json(), etag: item.blob.etag }
    : null;
}

async function listBooks(profile) {
  const books = [];
  let cursor;
  do {
    const page = await list({ prefix: profile + '/books/', cursor, limit: 30 });
    const entries = await Promise.all(page.blobs.map(blob => readBook(blob.pathname)));
    books.push(...entries.filter(Boolean).map(entry => entry.book));
    cursor = page.hasMore ? page.cursor : undefined;
  } while (cursor);
  return books;
}

function validFields(fields, now) {
  return fields && Number.isSafeInteger(fields.page) && fields.page >= 1 &&
    typeof fields.started === 'boolean' && typeof fields.note === 'string' && fields.note.length <= 100000 &&
    (fields.notePage === null || (Number.isSafeInteger(fields.notePage) && fields.notePage >= 1)) &&
    [fields.progressAt, fields.noteAt].every(stamp => Number.isSafeInteger(stamp) && stamp >= 0 && stamp <= now + 300000);
}

async function writeBook(profile, id, input, create) {
  const path = bookPath(profile, id);
  const now = Date.now();
  const original = create ? {
    id, title: input.title, author: input.author, pages: input.pages,
    page: 1, started: false, note: '', notePage: null, updated: now, progressAt: 0, noteAt: 0,
  } : null;
  for (let attempt = 0; attempt < 5; attempt++) {
    const current = await readBook(path);
    if (!current && !original) return null;
    const book = mergeBook(current?.book ?? original, input);
    if (book.page > book.pages || book.notePage > book.pages) return false;
    if (current && JSON.stringify(bookFields(current.book)) === JSON.stringify(bookFields(book))) return current.book;
    try {
      await put(path, JSON.stringify(book), {
        ...settings,
        contentType: 'application/json',
        ...(current ? { ifMatch: current.etag, allowOverwrite: true } : { allowOverwrite: false }),
      });
      return book;
    } catch (error) {
      if (!(error instanceof BlobPreconditionFailedError) && (current || !(await readBook(path)))) throw error;
    }
  }
  throw new Error('Concurrent updates to the same book');
}

export default async function handler(req, res) {
  res.setHeader('Cache-Control', 'private, no-store');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  const passwords = { edna: process.env.EDNA_LIBRARY_PASSWORD, laryssa: process.env.LARYSSA_LIBRARY_PASSWORD };
  if (!passwords.edna || !process.env.BLOB_READ_WRITE_TOKEN) {
    return res.status(503).json({ error: 'Sincronização indisponível.' });
  }
  const { action, id } = req.query;
  const post = req.method === 'POST';
  const body = req.body;
  const sameOrigin = !req.headers.origin || req.headers.origin === 'https://' + req.headers.host ||
    (process.env.VERCEL !== '1' && req.headers.origin === 'http://' + req.headers.host);
  if (post && (!sameOrigin || !req.headers['content-type']?.startsWith('application/json'))) {
    return res.status(403).end();
  }

  const now = Math.floor(Date.now() / 1000);
  if (post && action === 'login') {
    const supplied = body?.password;
    const profile = typeof supplied === 'string' && supplied.length <= 128 &&
      Object.keys(passwords).find(name => passwords[name] &&
        timingSafeEqual(digest(supplied), digest(passwords[name])));
    if (!profile) return res.status(401).json({ error: 'Senha incorreta.' });
    rememberDevice(res, profile, passwords[profile], now);
    return res.json({ profile });
  }
  if (post && action === 'logout') {
    setSessionCookie(res, '', 0);
    return res.json({ ok: true });
  }

  const access = session(req.headers.cookie, passwords, now);
  if (!access) return res.status(401).json({ error: 'Entre para sincronizar.' });
  const { profile, expiry, legacy } = access;
  try {
    if (req.method === 'GET' && action === 'list') {
      res.setHeader('X-Sereno-Library', profile);
      if (legacy || expiry - now <= renewWithin) rememberDevice(res, profile, passwords[profile], now);
      if (profile !== 'edna' && req.query.client !== 'profiles') {
        return res.status(401).json({ error: 'Atualize o Sereno para abrir esta biblioteca.' });
      }
      return res.json(await listBooks(profile));
    }
    if ((req.query.profile ?? 'edna') !== profile) {
      return res.status(401).json({ error: 'A biblioteca deste aparelho mudou. Entre novamente.' });
    }
    if (typeof id !== 'string' || !idPattern.test(id)) return res.status(400).end();

    if (post && action === 'upload') {
      if (body?.type !== 'blob.generate-client-token' || body.payload?.pathname !== pdfPath(profile, id)) {
        return res.status(400).end();
      }
      return res.json(await handleUpload({
        body, request: req,
        onBeforeGenerateToken: async () => ({
          ...settings, allowedContentTypes: ['application/pdf'], maximumSizeInBytes: maxPdf,
          allowOverwrite: false, validUntil: Date.now() + 15 * 60000,
        }),
      }));
    }

    if (post && (action === 'register' || action === 'update')) {
      if (!validFields(body, Date.now())) return res.status(400).json({ error: 'Dados do livro inválidos.' });
      const create = action === 'register';
      if (create) {
        if (typeof body.title !== 'string' || !body.title.length || body.title.length > 255 ||
            typeof body.author !== 'string' || body.author.length > 255 ||
            !Number.isSafeInteger(body.pages) || body.pages < 1) return res.status(400).end();
        if (!await readBook(bookPath(profile, id))) await head(pdfPath(profile, id));
      }
      const book = await writeBook(profile, id, body, create);
      if (book === false) return res.status(400).end();
      if (!book) return res.status(404).end();
      return res.json(book);
    }

    if (req.method === 'GET' && action === 'pdf') {
      if (!await readBook(bookPath(profile, id))) return res.status(404).end();
      const pdf = await get(pdfPath(profile, id), { access: 'private' });
      if (pdf?.statusCode !== 200) return res.status(404).end();
      res.setHeader('Content-Type', 'application/pdf');
      res.setHeader('Content-Length', String(pdf.blob.size));
      res.setHeader('Content-Disposition', 'attachment; filename="livro.pdf"');
      await pipeline(Readable.fromWeb(pdf.stream), res);
      return;
    }

    return res.status(405).end();
  } catch (error) {
    if (res.headersSent) return;
    if (error instanceof BlobNotFoundError) return res.status(404).end();
    console.error('Falha na biblioteca:', error.name);
    return res.status(503).json({ error: 'O armazenamento está temporariamente indisponível.' });
  }
}
