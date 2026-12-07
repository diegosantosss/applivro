import './style.css';
import { getDocument, GlobalWorkerOptions } from 'pdfjs-dist';
import worker from 'pdfjs-dist/build/pdf.worker.min.mjs?url';
import { upload } from '@vercel/blob/client';
import { bookFields, mergeBook } from './cloud-fields.js';

GlobalWorkerOptions.workerSrc = worker;
const el = id => document.getElementById(id);
const home = el('home');
const reader = el('reader');
const canvas = el('page');
const picker = el('file');
const status = el('status');
const notes = el('notes');
const syncStatus = el('sync-status');
const welcome = el('welcome');
const unlockForm = el('unlock');
const library = el('library');
const signOut = el('sign-out');
const unlockStatus = el('unlock-status');
const offlineProfile = 'sereno-offline-profile';
const covers = {
  edna: { src: new URL('./sereno-banner.webp', import.meta.url).href, name: 'Edna', width: 1774, height: 887 },
  laryssa: { src: new URL('./laryssa-banner.webp', import.meta.url).href, name: 'Laryssa', width: 1280, height: 640 },
};
let profile;
let database;
let leaving = false;
let active;
let renderTask;
let renderId = 0;
let opening = 0;
let installPrompt;

function openDatabase(profile) {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(profile === 'edna' ? 'pagina-da-edna' : 'sereno-laryssa', 1);
    request.onupgradeneeded = () => {
      request.result.createObjectStore('books', { keyPath: 'id' });
      request.result.createObjectStore('files');
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

async function storage(mode, operation) {
  if (!profile) throw new Error('Entre na biblioteca.');
  const db = await (database ??= openDatabase(profile));
  return new Promise((resolve, reject) => {
    const transaction = db.transaction(['books', 'files'], mode);
    const request = operation(transaction.objectStore('books'), transaction.objectStore('files'));
    transaction.oncomplete = () => resolve(request?.result);
    transaction.onabort = () => reject(transaction.error);
    transaction.onerror = () => reject(transaction.error);
  });
}
async function save(book) {
  let saved;
  await storage('readwrite', books => {
    const request = books.get(book.id);
    request.onsuccess = () => {
      saved = request.result ? mergeBook(request.result, book) : book;
      if (book.cloud) saved.cloud = true;
      books.put(saved);
    };
  });
  return saved;
}
function report(message) { status.textContent = message; }

const libraryUrl = (action, id) => '/api/library?action=' + action + '&client=profiles' +
  (profile ? '&profile=' + profile : '') + (id ? '&id=' + id : '');

async function libraryRequest(action, id, data) {
  const response = await fetch(libraryUrl(action, id), {
    cache: 'no-store',
    ...(data ? {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(data),
      keepalive: action === 'update' && data.note.length < 10000,
    } : {}),
  });
  if (!response.ok) {
    if (response.status === 401 && action === 'pdf') queueSync();
    const detail = await response.json().catch(() => ({}));
    throw Object.assign(new Error(detail.error || 'Não foi possível sincronizar.'), { status: response.status });
  }
  if (action === 'list') {
    return { profile: response.headers.get('X-Sereno-Library'), books: await response.json() };
  }
  return action === 'pdf' ? response.blob() : response.json();
}

async function publishBook(book, remote) {
  const fields = bookFields(book);
  if (remote) {
    if (fields.progressAt <= remote.progressAt && fields.noteAt <= remote.noteAt) return remote;
    return libraryRequest('update', book.id, fields);
  }
  const metadata = { ...fields, title: book.title, author: book.author, pages: book.pages };
  try {
    return await libraryRequest('register', book.id, metadata);
  } catch (error) {
    if (error.status !== 404) throw error;
  }
  const file = await storage('readonly', (_, files) => files.get(book.id));
  if (!file) return null;
  if (file.size > 150 * 1024 * 1024) {
    throw new Error('O PDF ficou neste aparelho. O limite por arquivo na nuvem é de 150 MB.');
  }
  try {
    await upload(profile + '/pdf/' + book.id + '.pdf', file.slice(0, file.size, 'application/pdf'), {
      access: 'private',
      handleUploadUrl: libraryUrl('upload', book.id),
      multipart: file.size > 10 * 1024 * 1024,
    });
  } catch (uploadError) {
    // Another device can finish uploading the same file first.
    try {
      return await libraryRequest('register', book.id, metadata);
    } catch {
      throw uploadError;
    }
  }
  return libraryRequest('register', book.id, metadata);
}

function showLibrary() {
  const cover = el('library-cover');
  const { src, name, width, height } = covers[profile];
  cover.width = width;
  cover.height = height;
  cover.alt = name + ' atrás de um livro aberto. O olhar sereno de quem lê.';
  cover.src = src;
  el('library-heading').textContent = 'Biblioteca de ' + name;
  welcome.hidden = true;
  unlockStatus.textContent = '';
  library.hidden = false;
  signOut.hidden = false;
}

function lockLibrary(message) {
  signOut.hidden = true;
  library.hidden = true;
  el('books').replaceChildren();
  welcome.hidden = false;
  unlockStatus.textContent = message;
  ++opening;
  if (notes.open) notes.close();
  if (active) {
    const { pdf } = active;
    active = undefined;
    renderTask?.cancel();
    renderTask = undefined;
    void pdf.destroy().catch(() => {});
    el('note-text').value = '';
    reader.hidden = true;
    home.hidden = false;
    report('');
  }
}

let syncTimer;
let syncing;
let refreshPending = false;
const pendingBooks = new Set();

function queueSync(id) {
  if (id) pendingBooks.add(id);
  else refreshPending = true;
  if (!library.hidden && navigator.onLine) syncStatus.textContent = 'Sincronizando…';
  clearTimeout(syncTimer);
  syncTimer = setTimeout(runSync, id ? 650 : 0);
}

function runSync() {
  if (syncing || leaving) return syncing;
  if (!refreshPending && !pendingBooks.size) return;
  const refresh = refreshPending;
  const ids = [...pendingBooks];
  refreshPending = false;
  pendingBooks.clear();
  syncing = syncBooks(refresh, ids).catch(error => {
    if (error.status === 401) {
      if (!profile || localStorage.getItem(offlineProfile) === profile) localStorage.removeItem(offlineProfile);
      lockLibrary('Use a mesma senha nos dois aparelhos.');
    } else if (library.hidden) {
      lockLibrary(navigator.onLine
        ? 'Não foi possível verificar o acesso. Tente entrar novamente.'
        : 'Conecte-se à internet para entrar neste aparelho.');
    } else {
      syncStatus.textContent = navigator.onLine
        ? (error instanceof TypeError ? 'Falha na conexão. As alterações ficaram salvas neste aparelho.' : error.message)
        : 'Sem internet. As alterações deste aparelho serão enviadas quando a conexão voltar.';
    }
  }).finally(() => {
    syncing = undefined;
    if (refreshPending || pendingBooks.size) runSync();
  });
  return syncing;
}

async function syncBooks(refresh, ids) {
  let registered = null;
  if (refresh || !profile) {
    const remote = await libraryRequest('list');
    if (!Object.hasOwn(covers, remote.profile)) throw new Error('Atualize o Sereno para abrir sua biblioteca.');
    localStorage.setItem(offlineProfile, remote.profile);
    if (profile && profile !== remote.profile) {
      leaving = true;
      lockLibrary('Abrindo a biblioteca…');
      location.reload();
      return;
    }
    profile = remote.profile;
    registered = remote.books;
  }
  const local = await storage('readonly', books => books.getAll());
  if (!registered && local.some(book => ids.includes(book.id) && !book.cloud)) {
    const remote = await libraryRequest('list');
    if (remote.profile !== profile) {
      queueSync();
      return;
    }
    registered = remote.books;
  }
  if (leaving) return;
  const remote = new Map((registered ?? []).map(book => [book.id, book]));
  showLibrary();
  syncStatus.textContent = 'Sincronizando…';
  let problem;
  if (registered) {
    for (const book of registered) await save({ ...book, cloud: true });
  }
  for (const book of local) {
    if (!refresh && !ids.includes(book.id)) continue;
    try {
      const synced = registered
        ? await publishBook(book, remote.get(book.id))
        : await libraryRequest('update', book.id, bookFields(book));
      if (synced) await save({ ...synced, cloud: true });
    } catch (error) {
      if (error.status === 401) throw error;
      problem ??= error;
    }
  }
  await listBooks();
  if (problem) throw problem;
  syncStatus.textContent = 'Biblioteca sincronizada';
}

const welcomeBooks = el('welcome-books');
const shelfMotion = el('shelf-motion');
const reducedMotion = matchMedia('(prefers-reduced-motion: reduce)');
let shelfPaused = false;

function moveShelf(direction) {
  const end = welcomeBooks.scrollWidth - welcomeBooks.clientWidth;
  const position = welcomeBooks.scrollLeft;
  const step = welcomeBooks.children[1].offsetLeft - welcomeBooks.children[0].offsetLeft;
  let left = position + direction * step;
  if (direction > 0 && position >= end - 1) left = 0;
  if (direction < 0 && position <= 1) left = end;
  welcomeBooks.scrollTo({ left, behavior: reducedMotion.matches ? 'instant' : 'smooth' });
}

el('shelf-prev').onclick = () => moveShelf(-1);
el('shelf-next').onclick = () => moveShelf(1);
shelfMotion.hidden = reducedMotion.matches;
reducedMotion.addEventListener('change', () => {
  shelfMotion.hidden = reducedMotion.matches;
});
shelfMotion.onclick = () => {
  shelfPaused = !shelfPaused;
  shelfMotion.textContent = shelfPaused ? 'Continuar' : 'Pausar';
};
window.setInterval(() => {
  if (welcome.hidden || document.hidden || shelfPaused || reducedMotion.matches) return;
  if (welcome.matches(':focus-within') || welcomeBooks.closest('.welcome-shelf').matches(':hover')) return;
  moveShelf(1);
}, 6200);

unlockForm.onsubmit = async event => {
  event.preventDefault();
  const button = el('unlock-button');
  button.disabled = true;
  try {
    const result = await libraryRequest('login', null, { password: el('library-password').value.trim() });
    unlockForm.reset();
    if (Object.hasOwn(covers, result.profile) && profile !== result.profile) {
      localStorage.setItem(offlineProfile, result.profile);
      location.reload();
      return;
    }
    unlockStatus.textContent = 'Abrindo a biblioteca…';
    queueSync();
  } catch (error) {
    unlockStatus.textContent = error.message;
  } finally {
    button.disabled = false;
  }
};

signOut.onclick = async () => {
  signOut.disabled = true;
  leaving = true;
  try {
    await syncing;
    await libraryRequest('logout', null, {});
    localStorage.removeItem(offlineProfile);
    localStorage.removeItem('edna-offline-access');
    lockLibrary('');
    window.scrollTo(0, 0);
    location.reload();
  } catch {
    leaving = false;
    signOut.disabled = false;
    report('Conecte-se à internet para sair da biblioteca.');
  }
};

async function listBooks() {
  const books = await storage('readonly', store => store.getAll());
  if (library.hidden) return;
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
      await storage('readwrite', (_, files) => files.put(file, id));
      queueSync(id);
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
    queueSync(id);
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
  if (book.cloud && syncing) await Promise.race([syncing, new Promise(resolve => setTimeout(resolve, 800))]);
  book = await storage('readonly', books => books.get(book.id)) ?? book;
  Object.assign(book, bookFields(book));
  let file = await storage('readonly', (_, files) => files.get(book.id));
  if (!file && book.cloud) {
    file = await libraryRequest('pdf', book.id);
    await storage('readwrite', (_, files) => files.put(file, book.id)).catch(() => {});
  }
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
  const changed = book.page !== pageNumber || !book.started;
  book.page = pageNumber;
  book.started = true;
  el('number').value = pageNumber;
  el('prev').disabled = pageNumber === 1;
  el('next').disabled = pageNumber === current.pdf.numPages;
  if (changed) {
    book.progressAt = book.updated = Math.max(Date.now(), (book.progressAt ?? 0) + 1);
    await save(book);
    queueSync(book.id);
  }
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
  queueSync();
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
el('notes-open').onclick = async () => {
  const current = active;
  const { book } = current;
  const latest = await storage('readonly', books => books.get(book.id)).catch(() => book);
  if (active !== current) return;
  Object.assign(book, { note: latest.note, notePage: latest.notePage, noteAt: bookFields(latest).noteAt });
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
    const noteAt = Math.max(Date.now(), (book.noteAt ?? 0) + 1);
    const change = { note, notePage: book.page, noteAt };
    await save({ ...book, ...change, updated: noteAt });
    Object.assign(book, change);
    queueSync(book.id);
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
const remembered = localStorage.getItem(offlineProfile);
if (!navigator.onLine && Object.hasOwn(covers, remembered)) {
  profile = remembered;
  showLibrary();
  listBooks().catch(() => report('Não foi possível abrir o armazenamento deste navegador.'));
}
queueSync();
window.addEventListener('storage', event => {
  if (event.key === offlineProfile && profile && event.newValue !== profile) {
    leaving = true;
    lockLibrary('Abrindo a biblioteca…');
    location.reload();
  }
});
window.addEventListener('online', () => queueSync());
window.addEventListener('focus', () => queueSync());
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible') queueSync();
  else runSync();
});
