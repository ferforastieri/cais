# Cais

**Seu servidor, seus arquivos, em qualquer tela.**

O Cais é um navegador de arquivos self-hosted leve para home lab, servidor ou LXC. Você instala um único binário, aponta as pastas que quer compartilhar e usa a mesma interface bonita e simples no navegador (PWA), no Android e no iOS.

- Site oficial: <https://ferforastieri.github.io/cais/>
- Documentação e instalação: <https://ferforastieri.github.io/cais/docs/>
- Instalação assistida por IA (`llms.txt`): <https://ferforastieri.github.io/cais/docs/llms.txt>

## Por que usar

- **Seus dados ficam em casa.** Sem nuvem de terceiros e sem banco externo: tudo roda no seu servidor com SQLite local.
- **Leve de verdade.** Um binário Rust com o app web embutido, instalado como serviço `systemd`. Docker não é obrigatório.
- **Mesma experiência em todo lugar.** App universal feito em Expo: navegador/PWA, Android e iOS com o mesmo visual e as mesmas funções.
- **Arquivos sem complicação.** Navegação por pastas, upload retomável em blocos, busca global, lixeira com restauração, renomear, copiar e colar, mover com navegador de pastas e extração de ZIP.
- **Mídia e documentos no app.** Fotos, vídeos, áudio, PDF, textos e documentos do Word (.docx) abrem dentro do próprio Cais.
- **Entre contas e aparelhos.** Envie arquivos para uma conta do Cais (inclusive a sua): todos os aparelhos ativos dela recebem, inclusive os que entrarem depois, com retomada e acompanhamento em segundo plano no Android.
- **Acesso seguro.** Login com Argon2id, sessões web protegidas por cookie/CSRF, tokens para aparelhos nativos e suporte opcional a Cloudflare Access.
- **Fácil de manter.** Atualização automática assinada com Ed25519, verificações de saúde e rollback simples.

## Capturas

As telas reais do app estão no site oficial. O visual usa sempre o tema claro, com a identidade Nuvem do Cais.

## Requisitos

Para instalar pela release ou compilar:

- Debian 12+ ou Ubuntu 22.04+ com `systemd` (servidor, mini PC ou LXC).
- Uma porta livre (padrão `8787`) ou um proxy reverso com HTTPS.
- Uma ou mais pastas locais para expor, por exemplo `/srv/dados`.

Para compilar do código-fonte, além disso:

- Rust stable com `rustfmt` e `clippy` (o `rust-toolchain.toml` cuida do canal).
- Node.js 24 ou superior e npm 11 ou superior.

## Instalação

### 1. Pela release pronta (recomendado)

Baixe os arquivos da última release e instale como serviço `systemd`:

```bash
gh release download --repo ferforastieri/cais --pattern "*"
ARCH="$(uname -m)"
chmod +x install.sh "cais-${ARCH}-unknown-linux-musl"

sudo ./install.sh \
  --binary "./cais-${ARCH}-unknown-linux-musl" \
  --root dados:/srv/dados
```

Você pode repetir `--root NOME:CAMINHO` para adicionar várias pastas. Confira `SHA256SUMS` e o manifesto assinado antes de instalar uma release publicada.

### 2. Compilando do código-fonte

```bash
git clone https://github.com/ferforastieri/cais.git
cd cais
cargo build --release

sudo ./install.sh \
  --binary ./target/release/cais \
  --root dados:/srv/dados
```

### 3. Com uma IA

Abra o arquivo [`docs/llms.txt`](https://ferforastieri.github.io/cais/docs/llms.txt) e entregue ao seu assistente de IA junto com o pedido para instalar o Cais neste servidor. O arquivo tem os mesmos passos manuais, pré-requisitos e verificações de saúde.

## O que o instalador faz

- Cria o usuário de serviço `cais` e os diretórios de dados.
- Gera a configuração inicial em `/etc/cais/cais.toml` e a unit `systemd` com hardening.
- Habilita o serviço e o timer de atualização automática.
- Preserva configuração e dados em upgrades e no `cais uninstall` padrão.
- Mantém o binário anterior em `/usr/local/bin/cais.previous` para rollback.

## Configuração

O arquivo principal é `/etc/cais/cais.toml`. O exemplo completo está em [`cais.toml.example`](cais.toml.example). O mínimo é:

```toml
bind = "127.0.0.1:8787"
data_dir = "/var/lib/cais"

cookie_secure = "auto"
allow_insecure_cookies = false
trust_proxy = true
# trusted_proxies = ["127.0.0.1/32"]

[[roots]]
name = "dados"
path = "/srv/dados"
```

Em produção, use HTTPS atrás de um proxy reverso (Caddy, Nginx ou Traefik) e mantenha cookies seguros. As pastas permitidas podem ser adicionadas depois pelo app em **Perfil → Pastas permitidas**. Toda pasta permitida tem permissão total de leitura, escrita e organização. Se uma raiz contém mounts aninhados (por exemplo, binds de discos e pastas do host dentro de `/host/proxmox`), acrescente `cross_mounts = true` nessa raiz para navegar, buscar, copiar, mover, apagar para a lixeira, restaurar e esvaziar a lixeira dentro dos mounts; o próprio ponto de montagem e symlinks para fora da raiz continuam recusados.

Depois de alterar a configuração:

```bash
sudo systemctl restart cais
sudo cais status
sudo cais doctor
```

## Primeiro acesso

1. Abra o endereço do servidor no navegador.
2. Crie a conta de administrador na primeira visita.
3. Adicione suas pastas permitidas em **Perfil → Pastas permitidas**.
4. Use a lupa no topo para buscar, a aba **Arquivos** para navegar e a aba **Transferir** para enviar arquivos entre contas (todos os aparelhos da conta destinatária).
5. No navegador, instale o Cais como PWA pelo menu do próprio navegador. No Android, use o APK publicado na release.

## Uso diário

- **Início:** dois cards, **Favoritos** e **Armazenamento** (lado a lado no desktop e empilhados no celular). Favoritos guarda arquivos e pastas marcados pelo menu de contexto de Arquivos, abertos na prévia ou em Arquivos; Armazenamento mostra o espaço livre, total e percentual usado de cada pasta permitida e abre a raiz em Arquivos com um clique.
- **Arquivos:** navegação por raiz e por pastas, com árvore lateral no desktop e seletor de pasta no celular. Um clique no desktop (ou um toque no celular) abre pastas e arquivos. O menu de contexto (botão direito ou toque longo) abre no ponto do clique/toque e reúne visualizar, baixar, favoritar, selecionar, renomear, mover, copiar, colar, extrair ZIP e apagar. O botão **Selecionar** ativa a seleção múltipla com caixas na lista/grade, **Selecionar todos** na barra de seleção ao lado do contador (no desktop com o rótulo visível; no celular só com o checkbox) e ações em lote de favoritar, mover, copiar e apagar.
- **Mover para…:** abre um navegador de pastas estilo Windows, sem digitar caminho. Escolha a raiz, entre e suba nas pastas e confirme o destino.
- **Copiar e colar:** copie um item pelo menu ou `Ctrl/Cmd+C`, entre na pasta de destino e use **Colar** (menu, botão da barra ou `Ctrl/Cmd+V`).
- **PDF e Word:** PDFs são exibidos dentro do Cais (no Android, renderizados localmente pelo próprio app); documentos `.docx` abrem no visualizador/editor do Cais.
- **Busca:** a lupa no topo abre um campo animado para a esquerda sem esconder a logo no celular nem o bloco do usuário no desktop. A busca encontra arquivos por nome ou conteúdo de texto.
- **Lixeira:** itens apagados vão para a lixeira e podem ser restaurados antes do prazo de expiração. A tela da Lixeira em Arquivos tem linhas simples com um botão **Restaurar** em cada linha e **Esvaziar tudo** com confirmação. Em outra raiz ou mount, a lixeira fica na mesma montagem (`.cais-trash`, escondida da API e da busca), então apagar arquivos grandes é instantâneo e não ocupa espaço em dobro; se ela não puder ser criada/validada, o Cais usa a cópia conferida em `data_dir/trash`.
- **Voltar no Android:** o botão físico de voltar fecha a busca, sai da Lixeira, sobe um nível nas pastas e volta para Início nas demais abas.
- **Aparência:** o tema é sempre claro. Em **Perfil → Aparência** você pode escolher uma imagem de fundo personalizada ou usar o padrão Nuvem.

## Operação e atualização

```bash
sudo cais update --check   # valida o manifesto assinado sem reiniciar
sudo cais status           # mostra config, serviço, banco, raízes e porta
sudo cais doctor           # verifica permissões, disco, schema, unit e hardening
sudo cais uninstall        # mostra o plano, sem remover nada
sudo cais uninstall --yes  # remove serviço e binário; preserva config/dados
```

O instalador cria `cais-update.timer`, que confere releases assinadas a cada 15 minutos e aplica automaticamente quando encontra uma versão nova.

## Desenvolvimento

```bash
npm install                 # dependências do e2e
npm --prefix app ci         # dependências do app Expo
npm run dev:api             # API em http://127.0.0.1:8787
npm run dev                 # app web (Expo/Metro)
```

Verificação:

```bash
npm --prefix app run typecheck
npm run verify              # build web/PWA, fmt, clippy e testes Rust
npm run test:e2e            # smoke Playwright do app web
```

O site institucional e a documentação ficam em [`site/`](site/) e são publicados no GitHub Pages pelo workflow [`pages.yml`](.github/workflows/pages.yml).

## Estrutura

```text
cais/
├── api/                  # servidor Rust (axum, tokio, SQLite, rust-embed)
├── app/                  # app universal Expo (web, Android e iOS)
├── scripts/              # build web/PWA, versão, e2e e testes
├── site/                 # landing page e documentação (GitHub Pages)
├── install.sh            # instalador Debian/Ubuntu com systemd
├── cais.toml.example     # configuração de exemplo
└── Cargo.toml            # workspace Rust
```

## Segurança

- Nunca versione segredos, senhas, tokens do Cloudflare Access ou chaves privadas.
- Não exponha a porta do Cais diretamente sem TLS; use proxy reverso e, se quiser, Cloudflare Access.
- Por padrão o Cais recusa operações que atravessariam pontos de montagem; uma raiz pode optar por `cross_mounts = true` para operar mounts aninhados com contenção. Arquivos apagados vão para a lixeira antes de serem removidos de verdade; em outra montagem, a lixeira fica em `.cais-trash` na mesma montagem (reservada, `0700` e invisível na API) e usa `rename` sem cópia, com fallback de cópia conferida para `data_dir/trash`.

Para reportar uma vulnerabilidade, abra uma issue privada ou entre em contato pelo repositório no GitHub.

## Licença

A licença será definida antes da primeira release pública.
