export function bookFields(book) {
  return {
    page: book.page,
    started: book.started,
    progressAt: book.progressAt ?? (book.started ? book.updated : 0),
    note: book.note,
    notePage: book.notePage,
    noteAt: book.noteAt ?? (book.notePage ? book.updated : 0),
  };
}

export function mergeBook(book, incoming) {
  const original = bookFields(book);
  const fields = bookFields(incoming);
  const progress = fields.progressAt > original.progressAt ? fields : original;
  const notes = fields.noteAt > original.noteAt ? fields : original;
  return {
    ...book,
    page: progress.page,
    started: progress.started,
    progressAt: progress.progressAt,
    note: notes.note,
    notePage: notes.notePage,
    noteAt: notes.noteAt,
    updated: Math.max(book.updated, progress.progressAt, notes.noteAt),
  };
}
