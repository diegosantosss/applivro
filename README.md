# Página da Edna

Biblioteca pessoal em português com leitor de PDF, retomada automática de página e uma nota editável por livro. A biblioteca, a última página e as notas são sincronizadas após entrar com a mesma senha no computador e no celular.

## Usar

1. Abra o site. No iPhone, use Safari → Compartilhar → Adicionar à Tela de Início e abra pelo novo ícone.
2. Entre com a senha. Para enviar os PDFs e as anotações já salvos, entre primeiro pelo mesmo navegador em que foram adicionados.
3. Toque em **Adicionar PDF** para acrescentar um livro. Aguarde **Biblioteca sincronizada** antes de fechar a página.

Os PDFs já abertos neste aparelho ficam disponíveis offline. Ao retomar a conexão, o aplicativo envia as alterações locais. O limite de envio é de 150 MB por PDF.

## Desenvolvimento

Use `npm ci` e `npm run build`. Na Vercel, o projeto usa o preset Vite e a pasta de saída `dist`. Vincule um armazenamento Vercel Blob privado com a variável `BLOB_READ_WRITE_TOKEN` e configure uma senha forte na variável de servidor `EDNA_LIBRARY_PASSWORD`. Para testar a API em desenvolvimento, use `vercel dev` com as duas variáveis configuradas nesse ambiente.
