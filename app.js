import './style.css';
import { getDocument, GlobalWorkerOptions } from 'pdfjs-dist';
import worker from 'pdfjs-dist/build/pdf.worker.min.mjs?url';

GlobalWorkerOptions.workerSrc = worker;
const el = id => document.getElementById(id);
const home = el('home');
const reader = el('reader');
const canvas = el('page');
const picker = el('file');
const status = el('status');
const notes = el('notes');
let active;
let renderTask;
let renderId = 0;
let opening = 0;
let installPrompt;

const db = new Promise((resolve, reject) => {
  const request = indexedDB.open('pagina-da-edna', 1);
  request.onupgradeneeded = () => {
    request.result.createObjectStore('books', { keyPath: 'id' });
    request.result.createObjectStore('files');
  };
  request.onsuccess = () => resolve(request.result);
  request.onerror = () => reject(request.error);
});

async function storage(mode, operation) {
  const database = await db;
  return new Promise((resolve, reject) => {
    const transaction = database.transaction(['books', 'files'], mode);
    const request = operation(transaction.objectStore('books'), transaction.objectStore('files'));
    transaction.oncomplete = () => resolve(request?.result);
    transaction.onabort = () => reject(transaction.error);
    transaction.onerror = () => reject(transaction.error);
  });
}
const save = book => storage('readwrite', books => books.put(book));
function report(message) { status.textContent = message; }

async function listBooks() {
  const books = await storage('readonly', store => store.getAll());
  const shelf = el('books');
  shelf.replaceChildren();
  if (!books.length) {
    const empty = document.createElement('div');
    empty.className = 'empty';
    empty.innerHTML = '<h3>Seu primeiro livro</h3><p>Toque em Adicionar PDF e escolha o livro que você quer ler.</p>';
    shelf.append(empty);
  }
  books.sort((a, b) => b.updated - a.updated).forEach(book => {
    const card = document.createElement('article');
    card.className = 'card';
    const details = document.createElement('div');
    const heading = document.createElement('h3');
    heading.textContent = book.title;
    const info = document.createElement('p');
    info.textContent = (book.author ? book.author + ' · ' : '') +
      (book.started ? 'Página ' + book.page + ' de ' + book.pages : book.pages + ' páginas');
    details.append(heading, info);
    const button = document.createElement('button');
    button.className = 'primary';
    button.textContent = book.started ? 'Continuar leitura' : 'Começar a ler';
    button.onclick = () => openBook(book).catch(error => report(error.message));
    card.append(details, button);
    shelf.append(card);
  });
}

async function importBook(file) {
  report('Importando seu livro…');
  el('add').disabled = true;
  let document;
  try {
    const buffer = await file.arrayBuffer();
    const digest = await crypto.subtle.digest('SHA-256', buffer);
    const id = Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('');
    const existing = await storage('readonly', books => books.get(id));
    if (existing) {
      await openBook(existing);
      return;
    }
    document = await getDocument({ data: buffer, isEvalSupported: false }).promise;
    const hawkins = /Hawkins/i.test(file.name) && /deixar ir/i.test(file.name);
    const title = hawkins ? 'Deixar Ir — O Caminho do Desapego' : file.name.replace(/\.pdf$/i, '');
    const book = { id, title, author: hawkins ? 'David R. Hawkins' : '', page: 1,
      pages: document.numPages, note: '', notePage: null, updated: Date.now(), started: false };
    await storage('readwrite', (books, files) => {
      files.put(file, id);
      books.add(book);
    });
    navigator.storage?.persist?.().catch(() => {});
    await listBooks();
    report('Livro adicionado.');
  } catch (error) {
    report(error.name === 'QuotaExceededError'
      ? 'Não há espaço suficiente neste aparelho.'
      : 'Não foi possível importar este PDF. Confira se o arquivo abre normalmente.');
  } finally {
    await document?.destroy();
    el('add').disabled = false;
  }
}

async function openBook(book) {
  const request = ++opening;
  report('Abrindo o livro…');
  const file = await storage('readonly', (_, files) => files.get(book.id));
  if (!file) throw new Error('O arquivo precisa ser importado novamente.');
  const pdf = await getDocument({ data: await file.arrayBuffer(), isEvalSupported: false }).promise;
  if (request !== opening) {
    await pdf.destroy();
    return;
  }
  active = { book, pdf };
  home.hidden = true;
  reader.hidden = false;
  el('book-title').textContent = book.title;
  el('number').max = pdf.numPages;
  el('total').textContent = '/ ' + pdf.numPages;
  report('');
  window.scrollTo(0, 0);
  await showPage(book.page);
}

async function showPage(number) {
  if (!active || !Number.isInteger(number)) return;
  const current = active;
  const id = ++renderId;
  const pageNumber = Math.max(1, Math.min(number, current.pdf.numPages));
  const previousRender = renderTask;
  previousRender?.cancel();
  await previousRender?.promise.catch(() => {});
  const page = await current.pdf.getPage(pageNumber);
  if (id !== renderId) return;
  const unit = page.getViewport({ scale: 1 });
  const width = el('sheet').clientWidth;
  const scale = width / unit.width;
  const ratio = Math.min(devicePixelRatio || 1, 2);
  const view = page.getViewport({ scale: scale * ratio });
  canvas.width = Math.ceil(view.width);
  canvas.height = Math.ceil(view.height);
  canvas.style.width = width + 'px';
  renderTask = page.render({ canvas, viewport: view });
  try {
    await renderTask.promise;
  } catch (error) {
    if (error.name === 'RenderingCancelledException') return;
    throw error;
  }
  if (id !== renderId) return;
  const book = current.book;
  book.page = pageNumber;
  book.started = true;
  book.updated = Date.now();
  el('number').value = pageNumber;
  el('prev').disabled = pageNumber === 1;
  el('next').disabled = pageNumber === current.pdf.numPages;
  await save(book);
  const content = await page.getTextContent();
  if (id === renderId) el('page-text').textContent = content.items.map(item => item.str).join(' ');
}

async function back() {
  opening++;
  renderId++;
  const current = active;
  active = undefined;
  renderTask?.cancel();
  renderTask = undefined;
  reader.hidden = true;
  home.hidden = false;
  await current?.pdf.destroy();
  await listBooks();
  report('');
}
function navigate(number) {
  showPage(number).catch(() => report('Não foi possível abrir esta página.'));
}
el('add').onclick = () => picker.click();
picker.onchange = () => {
  const [file] = picker.files;
  picker.value = '';
  if (file) void importBook(file);
};
el('back').onclick = () => back().catch(() => report('Não foi possível atualizar a biblioteca.'));
document.querySelector('.brand').onclick = event => {
  event.preventDefault();
  el('back').click();
};
el('prev').onclick = () => navigate(active.book.page - 1);
el('next').onclick = () => navigate(active.book.page + 1);
el('jump').onsubmit = event => {
  event.preventDefault();
  navigate(el('number').valueAsNumber);
};
el('notes-open').onclick = () => {
  const { book } = active;
  el('note-text').value = book.note;
  el('notes-page').textContent = book.notePage ? 'Última anotação na página ' + book.notePage : 'Página atual: ' + book.page;
  notes.showModal();
};
el('notes-save').onclick = async event => {
  event.preventDefault();
  const book = active.book;
  const note = el('note-text').value;
  event.target.disabled = true;
  try {
    await save({ ...book, note, notePage: book.page });
    Object.assign(book, { note, notePage: book.page });
    notes.close();
    report('Nota salva.');
  } catch {
    report('Não foi possível salvar a nota.');
  } finally {
    event.target.disabled = false;
  }
};
window.addEventListener('beforeinstallprompt', event => {
  event.preventDefault();
  installPrompt = event;
});
el('install').onclick = async () => {
  if (!installPrompt) {
    el('install-help').showModal();
    return;
  }
  await installPrompt.prompt();
  installPrompt = undefined;
};
if (matchMedia('(display-mode: standalone)').matches || navigator.standalone) el('install').hidden = true;
if ('serviceWorker' in navigator && import.meta.env.PROD) navigator.serviceWorker.register('/sw.js').catch(() => {});
listBooks().catch(() => report('Não foi possível abrir o armazenamento deste navegador.'));
