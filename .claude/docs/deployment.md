# Implantação

Este documento é normativo para instalação, operação, atualização e remoção do
`cais` em Debian/Ubuntu, VM ou CT LXC. O alvo é um binário único com assets da
web embutidos, rodando sem root e atrás de um proxy com TLS.

## Modelo

- Binário único `cais`, com assets da web embutidos.
- Linux com `/proc` montado. A checagem pós-abertura de diretório depende de
  `/proc/self/fd`; sem ele o binário se recusa a subir com mensagem clara.
- systemd em LXC ou servidor Linux, sem Docker obrigatório.
- SQLite local para sessão, auditoria, lixeira e configuração.
- Filesystem do host exposto apenas pelas raízes configuradas.
- TLS terminado em proxy reverso confiável.

Docker pode existir como opção da comunidade, mas não é requisito de instalação
nem caminho oficial de suporte.

## Layout e decisões de caminho

```text
/usr/local/bin/cais                  binário
/usr/local/bin/cais.previous         binário anterior, para rollback manual
/etc/cais/config.toml                configuração
/var/lib/cais/cais.sqlite3           banco
/var/lib/cais/trash/                 lixeira central (itens no mesmo filesystem do data_dir)
/var/lib/cais/                       temporários e estado local
/var/lib/cais-update/state.json      estado da atualização assinada
/etc/systemd/system/cais.service     unit principal
/etc/systemd/system/cais-update.service
                                     aplica atualização assinada como root
/etc/systemd/system/cais-update.timer
                                     checagem periódica de atualização
/etc/systemd/system/cais.service.d/roots.conf
                                     raízes com escrita liberada
```

- **Binário em `/usr/local/bin`** porque é um único arquivo, não um pacote
  `.deb`, e fica no `PATH` sem competir com o gerenciador de pacotes.
- **Config em `/etc/cais`** porque é estado de máquina, editado pelo root e
  lido pelo serviço.
- **Dados em `/var/lib/cais`** porque é estado variável, com backup próprio e
  sem misturar com configuração.
- **Raízes de arquivos ficam fora de `/var/lib/cais`**, em caminhos montados
  pelo operador, para que um purge do estado do app não apague conteúdo.
- Itens apagados em outra raiz ou mount ficam numa lixeira escondida
  `.cais-trash` no topo dessa raiz/mount, na mesma montagem, para o delete ser
  um `rename` sem cópia. Ela é criada em `0700` com marcador e não aparece no
  app; se o serviço não puder criar ou validar `.cais-trash` no topo do mount,
  o Cais usa a lixeira central com cópia conferida.
- Usuário e grupo dedicados: `cais:cais`.
- Dono de `/var/lib/cais`: `cais:cais`, permissão `0750`.
- O instalador grava `/var/lib/cais/.cais-data` para provar que o diretório é
  do app antes de um purge.
- Configuração: `root:cais`, permissão `0640` (o serviço lê pelo grupo).
- O binário não roda como root.

## Instalação

Pré-requisitos em Debian/Ubuntu: `systemd`, `useradd`/`groupadd` (pacote
`passwd`), `runuser` (pacote `util-linux`), `curl` ou proxy TLS na frente. O
binário precisa ser compilado ou baixado de uma release:

```bash
cargo build --release
sudo ./install.sh --binary ./target/release/cais
```

Sem `--root`, o instalador cria uma raiz local de exemplo em `/srv/cais`. Para
usar um bind mount já montado:

```bash
sudo ./install.sh --binary ./target/release/cais \
  --root dados:/srv/dados \
  --root documentos:/srv/documentos:ro
```

Opções:

- `--binary CAMINHO`: binário já compilado.
- `--bind ENDEREÇO:PORTA`: padrão `127.0.0.1:8787`; a porta precisa ficar
  entre 1024 e 65535. Para 80/443, use o proxy TLS na frente.
- `--root NOME:CAMINHO[:ro]`: pode repetir. Toda raiz tem permissão máxima; o
  sufixo `ro` é legado e ignorado. Para proteção somente leitura, use um bind
  mount `ro=1` no host, que o kernel continua recusando.
- `--no-start`: instala e habilita, mas não inicia/reinicia o serviço.

O instalador é idempotente:

- não sobrescreve `config.toml` existente;
- preserva `/var/lib/cais` e as raízes;
- guarda o binário anterior em `/usr/local/bin/cais.previous`;
- recria a unit principal, mas preserva `roots.conf` se ele já existir;
- cria `/var/lib/cais-update` como `root:root 0755`, instala
  `cais-update.service` e `cais-update.timer` e habilita o timer;
- para o timer e o serviço de update durante o upgrade, reinicia o serviço
  principal, espera o health e só então inicia o timer.

O drop-in `roots.conf` é onde entram as raízes com escrita. A unit principal usa
`ProtectSystem=strict` e só libera `/var/lib/cais`; o drop-in libera as raízes
permitidas. Toda raiz do Cais tem permissão máxima; mounts `ro=1` continuam
protegidos pelo kernel.

## Configuração

Prioridade: variável de ambiente, depois arquivo, depois padrão seguro. O
arquivo é lido de `CAIS_CONFIG`, senão `/etc/cais/config.toml`, senão
`./cais.toml`.

```toml
bind = "127.0.0.1:8787"
data_dir = "/var/lib/cais"
service_user = "cais"
cookie_secure = "always"
allow_insecure_cookies = false
allow_root = false
allow_dangerous_roots = false
trust_proxy = false
log_level = "info"
log_format = "text"

[[roots]]
name = "dados"
path = "/srv/dados"
# cross_mounts = true  # só se esta raiz precisar atravessar mounts aninhados
```

O campo legado `read_only` ainda é aceito no TOML por compatibilidade, mas é
ignorado: toda pasta permitida tem permissão máxima. `cross_mounts` é opcional
por raiz, nasce `false` e só deve ser ligado quando a raiz contém mounts
aninhados que o administrador quer operar (por exemplo, binds do host dentro de
uma raiz única). Ele pode ser definido no TOML, ajustado no SQLite ou alterado
por `PUT /api/settings/roots/{name}` com sessão admin e CSRF; a opção permite
listar, buscar, copiar, mover, apagar para a lixeira, restaurar e esvaziar a
lixeira dentro dos mounts, mas continuar tentando remover ou copiar o próprio
ponto de montagem devolve 409 `ponto_de_montagem`, assim como qualquer árvore
que tenha outro mount abaixo do alvo. Symlinks para fora da raiz continuam
recusados com 404.

- `bind` padrão é `127.0.0.1:8787` e inclui host e porta.
- `cookie_secure = "always"` atrás de TLS no proxy. `auto` só marca `Secure`
  quando `trust_proxy = true` e o peer está em `trusted_proxies`. `never` ou
  `auto` sem proxy exigem `allow_insecure_cookies = true`, só para
  desenvolvimento.
- `trust_proxy = true` exige `trusted_proxies` com pelo menos um CIDR e só é
  seguro quando a API escuta em `127.0.0.1` e o proxy local é o único caminho
  até ela.
- `session_ttl_hours` define o tempo máximo sem renovação. A interface e o app
  chamam `POST /api/auth/renew` enquanto estão em uso, então a sessão desliza;
  parada, ela vence no TTL.
- `service_user = "root"` e execução como root são recusados;
  `allow_root = true` é exceção explícita de desenvolvimento.
- Raiz é canonicalizada na inicialização; raiz inexistente, que não seja
  diretório, duplicada, aninhada, igual a `/` ou sobreposta ao `data_dir`
  impede o start.
- `max_text_file_bytes`, `max_upload_bytes`, `trash_retention_days`,
  `search_timeout_ms`, `sse_max_connections` e os limites de busca/listagem
  estão documentados em `cais.toml.example`.
- A atualização automática usa `update_enabled` e `update_manifest_url`; o
  formato do manifesto e a assinatura estão em [`update.md`](update.md).
- `/etc/cais/cais.env` (root:cais 0640) é lido pelas duas units. Use esse
  arquivo para `CAIS_*` comuns, como `CAIS_BIND`; sem segredos.
- Nenhum segredo fica no arquivo versionado nem na linha de comando.

### Primeiro acesso

O primeiro acesso é explícito: `GET /api/setup/status` informa se falta
administrador e `POST /api/setup` cria a conta uma única vez, com Argon2id e sem
usuário ou senha padrão. Crie o administrador antes de expor a porta ao proxy ou
à rede: o endpoint fica aberto apenas enquanto `users` está vazia.

## systemd

A unit gerada pelo instalador tem, entre outros:

```ini
[Service]
User=cais
Group=cais
ExecStart=/usr/local/bin/cais serve
Environment=CAIS_CONFIG=/etc/cais/config.toml
NoNewPrivileges=true
PrivateTmp=true
PrivateDevices=true
ProtectSystem=strict
ProtectHome=true
ProtectKernelTunables=true
ProtectKernelModules=true
ProtectControlGroups=true
CapabilityBoundingSet=
UMask=0077
ReadWritePaths=/var/lib/cais
LimitNOFILE=65536
LimitNPROC=4096
LimitCORE=0
TasksMax=512
MemoryMax=1G
```

- `ProtectSystem=strict` deixa o resto do filesystem somente leitura. Para cada
  raiz de escrita, acrescente uma linha em
  `/etc/systemd/system/cais.service.d/roots.conf`:

```ini
[Service]
ReadWritePaths="/srv/dados"
```

- `ProtectHome=true` esconde `/home`. Se uma raiz precisar ficar em `/home`,
  ajuste a unit conscientemente com um drop-in.
- A unit `cais-update.service` roda como root com `ProtectSystem=strict`,
  `ReadWritePaths=/usr/local/bin /var/lib/cais-update /var/lib/cais /run` e
  `CapabilityBoundingSet=CAP_CHOWN CAP_DAC_OVERRIDE CAP_DAC_READ_SEARCH
  CAP_FOWNER`. Sem essas caps ela não lê o SQLite `0600` nem devolve o dono no
  restore.
- `MemoryMax=1G` é o teto inicial para um CT pequeno. Ajuste ao tamanho da
  máquina; em LXC antigo, o controlador de memória pode exigir cgroup
  delegado. Para remover o teto, use um drop-in com `MemoryMax=infinity`.
- `PrivateDevices=true` não afeta câmera e upload: a câmera é do navegador, não
  do servidor.

Comandos:

```bash
sudo systemctl daemon-reload
sudo systemctl enable --now cais
sudo systemctl status cais
journalctl -u cais -f
```

## LXC no Proxmox

O Cais é um CT comum. O ponto delicado é o bind mount: o host monta a pasta e o
usuário `cais` dentro do CT precisa de leitura e, quando for raiz de escrita, de
escrita.

### Bind mount

No host Proxmox, com o CT parado ou reiniciável:

```bash
pct set 101 -mp0 /srv/dados,mp=/srv/dados
pct set 101 -mp1 /srv/documentos,mp=/srv/documentos,ro=1
```

- `mp0` é leitura e escrita.
- `mp1` é somente leitura no kernel; o Cais não tem opção de somente leitura e
  o kernel continua recusando escritas nesse mount.
- O caminho dentro do CT é o que entra em `[[roots]] path`.
- Se uma única raiz contém outros mounts aninhados (por exemplo, uma raiz
  `proxmox` em `/host/proxmox` com binds em `/mnt/storage`,
  `/mnt/storage/HD-500GB`, `/etc/pve` e `/boot/efi`), ligue
  `cross_mounts = true` somente nessa raiz. A navegação, a busca e as
  operações passam a atravessar os mounts internos; apagar, mover ou copiar o
  próprio ponto de montagem ou uma pasta que contém outro mount continua
  recusado, e symlinks para fora da raiz continuam fora de alcance. As
  permissões de cada mount continuam valendo pelo kernel (um `ro=1` continua
  somente leitura). Em mounts diferentes do `data_dir`, o usuário `cais`
  precisa poder criar `.cais-trash` no topo do mount para a exclusão ser
  instantânea; se não puder, o delete ainda funciona pelo fallback de cópia
  para `/var/lib/cais/trash`. Lixeiras escondidas não são removidas pelo purge
  de `data_dir`; esvazie a lixeira pelo app antes de desmontar um disco.

### Permissão de grupo

O serviço roda como `cais`. Em CT privilegiado, o UID/GID é o mesmo do host. Em
CT não privilegiado, o Proxmox desloca os IDs (por exemplo, UID 100000 + UID
interno).

Opção simples, feita dentro do CT depois do mount:

```bash
sudo chown -R cais:cais /srv/dados
sudo chmod -R u+rwX,g+rwX,o-rwx /srv/dados
```

Para compartilhar com um grupo do host, use o mesmo GID dos dois lados. Exemplo
com GID 995:

```bash
# no host
sudo groupadd --system --gid 995 cais
sudo chgrp -R cais /srv/dados
sudo chmod -R g+rwX /srv/dados

# no CT
getent group cais    # confirme que o GID é 995
sudo systemctl restart cais
```

Em CT não privilegiado, ajuste o `idmap` ou faça o `chown` pelo próprio CT, onde
`cais` já tem o ID mapeado. Não dê root ao serviço para contornar permissão.

O instalador confere, com `runuser`, se `cais` consegue escrever em cada raiz
`rw` antes de iniciar, em toda instalação, inclusive upgrade. A checagem cobre
as raízes do config existente no upgrade. Se não conseguir, ele avisa e segue;
ajuste o dono/grupo e rode `systemctl restart cais`, ou use `--no-start`, ajuste
e inicie depois.

### Montagem somente leitura no sistema

O Cais não tem mais opção de somente leitura: toda pasta permitida é cadastrada
com permissão máxima e o campo legado `read_only` do TOML é ignorado. Se a
pasta estiver em um mount `ro=1` no host, o kernel continua recusando escritas;
não acrescente `/srv/documentos` em `ReadWritePaths`.

### Exemplo completo

```bash
# host
pct set 101 -mp0 /srv/dados,mp=/srv/dados
pct set 101 -mp1 /srv/documentos,mp=/srv/documentos,ro=1

# CT
sudo ./install.sh --binary ./cais \
  --root dados:/srv/dados \
  --root documentos:/srv/documentos
sudo -u cais test -r /srv/dados && echo "leitura ok"
sudo -u cais test -w /srv/dados && echo "escrita ok"
sudo -u cais test -w /srv/documentos && echo "ERRO: deveria ser somente leitura"
sudo cais doctor
```

## Operação

### `cais status`

Mostra versão, commit, arquivo de config, estado do systemd, binário, bind,
`data_dir`, banco (schema e tamanho), raízes e se a porta está aceitando
conexão. É leitura: não migra nem escreve no banco.

```bash
cais status
```

### `cais doctor`

Checa configuração, permissão do arquivo, usuário de serviço, unit e hardening,
`data_dir`, leitura/escrita das raízes, espaço em disco, schema do banco e porta.
Falhas retornam código 1; avisos não.

```bash
cais doctor
```

Ele também avisa quando uma raiz de escrita não está em `ReadWritePaths`, o que
com `ProtectSystem=strict` faria a escrita falhar mesmo com permissão no
filesystem.

### Atualização

O `cais-update.timer` roda a cada 15 minutos e chama `cais update` como root. O
comando confere o manifesto em todo tick e instala assim que encontra uma versão
nova. Ele consulta o manifesto, confere a assinatura Ed25519 e o SHA-256, preserva
`/usr/local/bin/cais.previous`, troca o binário por `rename` atômico e reinicia
o serviço. `--check` não reinicia nem instala; a reconciliação de um apply
interrompido só roda na execução normal. Se o `/health` não confirmar a versão nova, ele restaura o anterior
e registra o resultado em `/var/lib/cais-update/state.json`. A interface mostra
o estado em “Perfil → Atualizações”; uma falha vira faixa de aviso.

```bash
sudo cais update             # testa a checagem agora e instala se houver versão nova
sudo cais update --check     # só valida o manifesto, sem instalar nem reiniciar
cais update status           # último estado e versões
journalctl -u cais-update -n 50 --no-pager
```

O formato do manifesto, a chave e o comando de assinatura estão em
[`update.md`](update.md). Uma instalação feita por um `install.sh` antigo não
tem o timer; rode o instalador novo uma vez para criá-lo.

Atualização manual continua existindo como plano B:

```bash
cargo build --release
sudo ./install.sh --binary ./target/release/cais
```

O instalador preserva config, banco, lixeira e raízes, guarda o binário anterior
e reinicia o serviço. Se o serviço não ficar ativo, veja
`journalctl -u cais -n 50 --no-pager` e faça o rollback.

### Rollback manual

```bash
sudo systemctl stop cais
sudo install -m 0755 /usr/local/bin/cais.previous /usr/local/bin/cais
sudo systemctl start cais
```

O auto-update tira um snapshot do SQLite em
`/var/lib/cais-update/cais.sqlite3.pre-update` antes da troca e o restaura no
rollback automático. No rollback manual com `install.sh`, o banco não volta
sozinho: se a versão nova migrou o SQLite, restaure um backup consistente junto
com o binário anterior.

### Remoção

```bash
cais uninstall                 # mostra o plano, não remove nada
sudo cais uninstall --yes      # remove serviço e binário
sudo cais uninstall --yes --purge
```

- Sem `--purge`, config em `/etc/cais` e dados em `/var/lib/cais` ficam.
- O timer, a unit de atualização e `/var/lib/cais-update` são removidos sempre;
  eles não guardam conteúdo do usuário.
- `--purge` remove config, dados e o usuário `cais`; nunca remove as raízes
  nem eventuais `.cais-trash` escondidos no topo delas.
- O purge só apaga `data_dir` absoluto, sem `.` ou `..`, e com um destino
  comprovadamente do app: exatamente `/var/lib/cais`, ou um caminho fora de
  `/etc`, `/usr`, `/boot`, `/proc`, `/sys`, `/dev`, `/root` e `/var` com o
  marcador `.cais-data` (criado pelo instalador). O caminho e todos os
  ancestrais **acima** do `data_dir` precisam ser do root e não graváveis por
  não-root; o `data_dir` em si é `cais:cais` `0750` e guarda o marcador. Um
  diretório sticky como `/tmp` só é aceito quando a entrada logo abaixo é do
  root, então `/tmp/cais-*` criado pelo root funciona. O `data_dir` também não
  pode ser mountpoint, e mounts aninhados dentro dele (por exemplo
  `/srv/cais/vol`) também recusam o purge; desmonte e remova o volume
  manualmente. Qualquer outro caminho é recusado e deve ser removido depois de
  conferir.
- Se uma raiz estiver dentro de `data_dir`, o purge é recusado para não apagar
  conteúdo por engano.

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

Com `trust_proxy = true` e `trusted_proxies = ["127.0.0.1/32"]`, a aplicação
aceita `X-Forwarded-Proto` para decidir o atributo `Secure` dos cookies e
`X-Forwarded-For` para separar o rate limit por IP apenas quando a conexão vem
do peer listado. Sem proxy confiável, mantenha `trust_proxy = false`.

## Backup

- Use backup consistente do SQLite (API de backup ou `VACUUM INTO`), nunca cópia
  crua com WAL ativo.
- Configure backup separado das raízes de arquivos; o banco não substitui
  backup de arquivo.
- A lixeira central (`data_dir/trash`) e as lixeiras escondidas `.cais-trash`
  nas raízes/mounts não são backup. Expurgo reduz espaço e é irreversível.
- Teste restauração periodicamente.

## Observabilidade

- `/health` responde `200` com status, versão, commit, uptime e alertas
  (`disco_baixo` no limite de 1 GiB, `disco_critico` no limite de 256 MiB),
  sem o espaço livre atual nem caminhos. Valores atuais ficam em `/api/metrics`.
- Logs em `journalctl`, com nível por `RUST_LOG` ou `log_level`;
  `log_format = "json"` para coleta. Cada linha de requisição tem
  `request_id`, rota casada, status e duração.
- `GET /api/metrics` exige sessão de administrador e devolve contadores,
  latência, disco e estado da atualização. Não há Prometheus nem Grafana nesta
  versão.
- Não logue token, senha, conteúdo de arquivo ou caminho absoluto desnecessário.
- O systemd limita o processo a `MemoryMax=1G`; o teste de carga medido no
  README ficou bem abaixo disso.

## Hardening do host

- Firewall fecha a porta da aplicação para fora; só o proxy acessa
  `127.0.0.1`.
- Atualizações de sistema e do runtime não são necessárias no host; o binário é
  estático o suficiente.
- AppArmor ou SELinux restringe as raízes quando disponível.
- Limite de conexões e tamanho de upload no proxy e na aplicação.
- Não use `chrome://flags` nem contexto inseguro para instalar PWA ou usar a
  câmera; HTTPS é requisito.

## Release

O binário de release é construído pelo workflow [`release`](release.md) em musl
x86_64 e aarch64 a cada push em `main`, com bump automático de versão patch e
publicação da release logo após a assinatura. O job de assinatura roda no
environment `release`, que guarda a chave como secret do environment. O
assinador é um script Node mínimo; o binário do artefato não recebe a chave. Os
scripts `release-sign.sh`/`release-publish.sh` ficam como fallback local. O
updater consome o manifesto assinado e o SHA-256, não o `.sig` destacado.

## Fora de escopo agora

- Empacotamento `.deb` ou imagem de container.
- Prometheus/Grafana e painel externo de operação.
- Suporte oficial a Docker.

Esses itens entram em issue própria.
