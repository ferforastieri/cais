# Implantação

Este documento é normativo para instalação, operação e atualização do `cais`. A fundação ainda não publica release; o fluxo abaixo é o alvo a partir da primeira versão instalável.

## Modelo

- Binário único `cais`, com assets da web embutidos.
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

Prioridade: variável de ambiente, depois arquivo, depois padrão seguro.

```toml
bind = "127.0.0.1:8787"
data_dir = "/var/lib/cais"

[[roots]]
name = "dados"
path = "/srv/dados"
read_only = false
```

- `bind` padrão é `127.0.0.1:8787`.
- Expor em `0.0.0.0` exige proxy e TLS.
- Raiz é canonicalizada na inicialização; raiz inválida impede o start.
- Segredo nunca fica no arquivo versionado nem na linha de comando.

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

O proxy define o IP real e o protocolo. A aplicação não confia em cabeçalho de proxy vindo de qualquer origem.

## Atualização

1. Baixe o artefato da release.
2. Verifique a assinatura com a chave pública do projeto.
3. Pare o serviço.
4. Substitua o binário de forma atômica.
5. Suba o serviço e consulte `/api/health`.
6. Se falhar, restaure o binário anterior e suba de novo.

Atualização automática só existe quando assinatura, rollback e health check estiverem implementados. Até lá, atualização é manual e consciente.

## Backup

- Use backup consistente do SQLite (API de backup ou `VACUUM INTO`), nunca cópia crua com WAL ativo.
- Configure backup separado das raízes de arquivos; o banco não substitui backup de arquivo.
- A lixeira não é backup. Expurgo reduz espaço e é irreversível.
- Teste restauração periodicamente.

## Observabilidade

- `/api/health` responde `200` com status e versão.
- Logs em `journalctl`, com nível por `RUST_LOG`.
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
