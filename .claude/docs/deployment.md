# Implantação

Este documento é normativo para instalação, operação e atualização do `cais`. A fundação ainda não publica release; o fluxo abaixo é o alvo a partir da primeira versão instalável.

## Modelo

- Binário único `cais`, com assets da web embutidos.
- Linux com `/proc` montado. A checagem pós-abertura de diretório depende de `/proc/self/fd`; sem ele o binário se recusa a subir com mensagem clara, em vez de responder 404 silencioso.
- systemd em LXC ou servidor Linux, sem Docker obrigatório.
- SQLite local para sessão, auditoria, lixeira e configuração.
- Filesystem do host exposto apenas pelas raízes configuradas.
- TLS terminado em proxy reverso confiável.

Docker pode existir como opção da comunidade, mas não é requisito de instalação nem caminho oficial de suporte.

## Layout no servidor

```text
/usr/local/bin/cais                  binário
/etc/cais/config.toml                configuração
/var/lib/cais/cais.sqlite3           banco
/var/lib/cais/storage/               dados locais e lixeira
/var/lib/cais/roots/                 exemplo de raiz, se o operador quiser
```

- Usuário e grupo dedicados: `cais:cais`.
- Dono de `/var/lib/cais`: `cais:cais`, permissão `0750`.
- Configuração com segredo: `0600`.
- O binário não roda como root.
- As raízes reais podem ficar fora de `/var/lib`, desde que o usuário `cais` tenha acesso somente a elas.

## Configuração

Prioridade: variável de ambiente, depois arquivo, depois padrão seguro. O arquivo é lido de `CAIS_CONFIG`, senão `/etc/cais/config.toml`, senão `./cais.toml`.

```toml
bind = "127.0.0.1:8787"
data_dir = "/var/lib/cais"
service_user = "cais"
cookie_secure = "always"
allow_insecure_cookies = false
allow_root = false
allow_dangerous_roots = false
sse_max_connections = 64
max_text_file_bytes = 5242880
max_upload_bytes = 10737418240
trash_retention_days = 30
upload_temp_ttl_hours = 24
session_ttl_hours = 24
trust_proxy = true
trusted_proxies = ["127.0.0.1/32"]
log_level = "info"
log_format = "json"

[[roots]]
name = "dados"
path = "/srv/dados"
read_only = false
```

- `bind` padrão é `127.0.0.1:8787` e inclui host e porta.
- `cookie_secure = "always"` atrás de TLS no proxy; `auto` só marca `Secure` quando `trust_proxy = true` e o peer está em `trusted_proxies`, com o último valor não vazio de `X-Forwarded-Proto` igual a `https`. `never` ou `auto` sem proxy exigem `allow_insecure_cookies = true`, só para desenvolvimento.
- `trust_proxy = true` exige `trusted_proxies` com pelo menos um CIDR e só é seguro quando a API escuta em `127.0.0.1` e o proxy local é o único caminho até ela. Os cabeçalhos `X-Forwarded-For`/`X-Forwarded-Proto` são aceitos apenas quando a conexão vem de um peer na lista; fora dela, o IP do socket prevalece e o cabeçalho é ignorado com aviso no log. Com `trust_proxy = false` ou lista vazia, o comportamento é fail closed: o cabeçalho nunca é aceito; `trust_proxy = true` sem lista é recusado no start. Quando o peer é confiável, o `X-Forwarded-For` é lido da direita para a esquerda, descartando hops em `trusted_proxies`; o primeiro hop não confiável vira o IP do cliente e a chave do rate limit, então um valor injetado à esquerda pelo cliente não zera o limite.
- `session_ttl_hours` define o tempo máximo sem renovação. A interface e o app
  chamam `POST /api/auth/renew` enquanto estão em uso, então a sessão desliza;
  parada, ela vence no TTL.
- `service_user = "root"` e execução como root são recusados; `allow_root = true` é exceção explícita de desenvolvimento.
- Raiz é canonicalizada na inicialização; raiz inexistente, que não seja diretório, duplicada, aninhada dentro de outra, igual a `/` ou sobreposta ao `data_dir` impede o start. `allow_dangerous_roots = true` só existe para desenvolvimento e gera aviso no log.
- `sse_max_connections` limita as conexões SSE do processo somando todas as sessões (padrão 64); acima disso a resposta é 429.
- `max_text_file_bytes` limita leitura e gravação de texto (padrão 5 MiB, máximo 64 MiB). Acima disso a API devolve 413 com o limite; mídia continua servida por Range sem esse teto.
- `max_upload_bytes` limita um upload antes de qualquer escrita (padrão 10 GiB, máximo 1 TiB). O limite de corpo por requisição é apenas o teto do chunk; o tamanho total e o espaço livre são conferidos separadamente.
- `trash_retention_days` define por quanto tempo um item apagado fica recuperável (padrão 30 dias, máximo 10 anos). A limpeza roda a cada hora e registra cada item removido ou falho.
- `upload_temp_ttl_hours` define quando um upload abandonado e seu temporário são removidos (padrão 24 horas, máximo 720). O diretório `data_dir/trash` é criado em `0700`.
- `log_format = "json"` facilita coleta estruturada; `text` é o padrão legível no terminal.
- Segredo nunca fica no arquivo versionado nem na linha de comando.

### Primeiro acesso

O primeiro acesso é explícito: `GET /api/setup/status` informa se falta administrador e `POST /api/setup` cria a conta uma única vez, com Argon2id e sem usuário ou senha padrão. A tela de acesso entra com o shell do produto; até lá, o fluxo é feito pela API. Crie o administrador antes de expor a porta ao proxy ou à rede: o endpoint fica aberto apenas enquanto `users` está vazia.

## systemd

```ini
[Unit]
Description=Cais - navegador de arquivos self-hosted
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
User=cais
Group=cais
ExecStart=/usr/local/bin/cais
EnvironmentFile=-/etc/cais/cais.env
Restart=on-failure
RestartSec=3
NoNewPrivileges=true
PrivateTmp=true
ProtectSystem=strict
ProtectHome=true
ReadWritePaths=/var/lib/cais
# Libere somente as raízes reais:
# ReadWritePaths=/srv/dados
LimitNOFILE=65536

[Install]
WantedBy=multi-user.target
```

Comandos:

```bash
sudo systemctl daemon-reload
sudo systemctl enable --now cais
sudo systemctl status cais
journalctl -u cais -f
```

## Proxy reverso

Exemplo com Caddy:

```caddyfile
files.exemplo.com {
    encode zstd gzip
    reverse_proxy 127.0.0.1:8787
    header {
        Strict-Transport-Security "max-age=31536000; includeSubDomains"
        X-Content-Type-Options "nosniff"
        Referrer-Policy "strict-origin-when-cross-origin"
    }
}
```

O proxy define o IP real e o protocolo. Com `trust_proxy = true` e `trusted_proxies = ["127.0.0.1/32"]`, a aplicação aceita `X-Forwarded-Proto` para decidir o atributo `Secure` dos cookies e `X-Forwarded-For` para separar o rate limit por IP apenas quando a conexão vem do peer listado. Na cadeia de `X-Forwarded-For`, os hops confiáveis são descartados da direita para a esquerda e o primeiro não confiável é o cliente. Sem proxy confiável, mantenha `trust_proxy = false` e a lista vazia.

## Atualização

1. Baixe o artefato da release.
2. Verifique a assinatura com a chave pública do projeto.
3. Pare o serviço.
4. Substitua o binário de forma atômica.
5. Suba o serviço e consulte `/health`.
6. Se falhar, restaure o binário anterior e suba de novo.

Atualização automática só existe quando assinatura, rollback e health check estiverem implementados. Até lá, atualização é manual e consciente.

## Backup

- Use backup consistente do SQLite (API de backup ou `VACUUM INTO`), nunca cópia crua com WAL ativo.
- Configure backup separado das raízes de arquivos; o banco não substitui backup de arquivo.
- A lixeira não é backup. Expurgo reduz espaço e é irreversível.
- Teste restauração periodicamente.

## Observabilidade

- `/health` responde `200` com status, versão, commit e uptime.
- Logs em `journalctl`, com nível por `RUST_LOG` ou `log_level`; `log_format = "json"` para coleta.
- Não logue token, senha, conteúdo de arquivo ou caminho absoluto desnecessário.
- Métricas e tracing distribuído entram em issue própria.

## Hardening do host

- Firewall fecha a porta da aplicação para fora; só o proxy acessa `127.0.0.1`.
- Atualizações de sistema e do Rust runtime não são necessárias no host; o binário é estático o suficiente.
- AppArmor ou SELinux restringe as raízes quando disponível.
- `ProtectHome=true` não pode bloquear uma raiz configurada em `/home`; nesse caso, ajuste a unit conscientemente.
- Limite de conexões e tamanho de upload no proxy e na aplicação.

## Fora de escopo agora

- Release assinada.
- Auto-update.
- Empacotamento `.deb` ou imagem de container.
- Métricas e painel de operação.

Esses itens entram depois que a API de arquivos estiver funcional.
