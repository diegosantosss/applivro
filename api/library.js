import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { BlobNotFoundError, BlobPreconditionFailedError, get, head, list, put } from '@vercel/blob';
import { handleUpload } from '@vercel/blob/client';
import { bookFields, mergeBook } from '../cloud-fields.js';

const prefix = 'edna/';
const maxPdf = 150 * 1024 * 1024;
const maxAge = 180 * 24 * 3600;
const renewWithin = 90 * 24 * 3600;
const cookieName = '__Host-edna';
const idPattern = /^[a-f0-9]{64}$/;
const settings = { access: 'private', addRandomSuffix: false };
const pdfPath = id => prefix + 'pdf/' + id + '.pdf';
const bookPath = id => prefix + 'books/' + id + '.json';
const digest = value => createHash('sha256').update(value).digest();
const signature = (password, expiry) => createHmac('sha256', password).update('edna-library:' + expiry).digest('hex');

function sessionExpiry(cookie, password, now) {
  const session = cookie?.split('; ').find(part => part.startsWith(cookieName + '='));
  const match = session?.slice(cookieName.length + 1).match(/^(\d{10})\.([a-f0-9]{64})$/);
  if (!match || Number(match[1]) <= now ||
      !timingSafeEqual(Buffer.from(match[2], 'hex'), Buffer.from(signature(password, match[1]), 'hex'))) {
    return null;
  }
  return Number(match[1]);
}

function rememberDevice(res, password, now) {
  const expiry = now + maxAge;
  res.setHeader('Set-Cookie', cookieName + '=' + expiry + '.' + signature(password, expiry) +
    '; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=' + maxAge);
}

async function readBook(path) {
  const item = await get(path, { access: 'private', useCache: false });
  return item?.statusCode === 200
    ? { book: await new Response(item.stream).json(), etag: item.blob.etag }
    : null;
}

async function listBooks() {
  const books = [];
  let cursor;
  do {
    const page = await list({ prefix: prefix + 'books/', cursor, limit: 30 });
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

async function writeBook(id, input, create) {
  const path = bookPath(id);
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
  const password = process.env.EDNA_LIBRARY_PASSWORD;
  if (!password || !process.env.BLOB_READ_WRITE_TOKEN) {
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
    if (typeof body?.password !== 'string' || body.password.length > 128 ||
        !timingSafeEqual(digest(body.password), digest(password))) {
      return res.status(401).json({ error: 'Senha incorreta.' });
    }
    rememberDevice(res, password, now);
    return res.json({ ok: true });
  }

  const expiry = sessionExpiry(req.headers.cookie, password, now);
  if (expiry === null) return res.status(401).json({ error: 'Entre para sincronizar.' });
  try {
    if (req.method === 'GET' && action === 'list') {
      if (expiry - now <= renewWithin) rememberDevice(res, password, now);
      return res.json(await listBooks());
    }
    if (typeof id !== 'string' || !idPattern.test(id)) return res.status(400).end();

    if (post && action === 'upload') {
      if (body?.type !== 'blob.generate-client-token' || body.payload?.pathname !== pdfPath(id)) {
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
        if (!await readBook(bookPath(id))) await head(pdfPath(id));
      }
      const book = await writeBook(id, body, create);
      if (book === false) return res.status(400).end();
      if (!book) return res.status(404).end();
      return res.json(book);
    }

    if (req.method === 'GET' && action === 'pdf') {
      if (!await readBook(bookPath(id))) return res.status(404).end();
      const pdf = await get(pdfPath(id), { access: 'private' });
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
