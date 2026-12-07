# Página da Edna

Biblioteca pessoal em português com leitor de PDF, retomada automática de página e uma nota editável por livro. O PDF e os dados ficam no IndexedDB do navegador, dentro do próprio aparelho.

## Usar

1. Abra o site no celular. No iPhone, use Safari → Compartilhar → Adicionar à Tela de Início.
2. Abra pelo ícone recém-criado e toque em **Adicionar PDF**. Escolha o livro no app Arquivos.
3. Para acrescentar livros, repita o passo 2. Cada arquivo tem seu próprio progresso e sua própria nota. Reimportar o mesmo arquivo preserva os dados.

Para ler offline, abra o site conectado pelo menos uma vez para baixar os recursos do leitor. Usar outro aparelho ou limpar os dados do site exige importar os PDFs novamente. As anotações e os marcadores são locais.

## Desenvolvimento

`npm ci`, `npm run dev` e `npm run build`. Na Vercel, importe este repositório como Vite. A pasta de saída é `dist`.
