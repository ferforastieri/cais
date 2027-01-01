# Fotos e álbuns

Faça backup do SQLite antes de atualizar. A migração 18 adiciona o catálogo
e mantém os dados de favoritos. Confira a conta local pelo ID numérico em
users. Monte os originais em leitura no LXC. Acrescente ao cais.toml e
reinicie o serviço. Exemplo com duas fontes independentes de um único titular.

```toml
[[photo_sources]]
name = "Câmera"
owner = 7
path = "/mnt/camera"

[[photo_sources]]
name = "Biblioteca"
owner = 7
path = "/mnt/hd/library/rotulo"
```

Use caminhos físicos exclusivos sem interseção com dados, outras fontes
ou raízes de Arquivos. Não use aliases por bind mount. Prepare a pasta
manualmente e inclua apenas material do titular. Em Perfil, Pastas privadas
do servidor aparece somente para contas com fontes locais elegíveis.
Selecione a pasta e use Indexar biblioteca. A varredura reaproveita itens
inalterados, oculta arquivos ausentes e não move nem modifica originais.

Preserve a conta, o caminho e a configuração das origens legadas. O bloco
[photo_sources.immich] antigo serve apenas para identificar a origem.
O Cais não consulta serviços externos para indexar. Catálogos legados
mantêm as permissões e os itens já visíveis. Não aceitam reindexação,
mesmo após retirar o bloco do TOML. Itens ocultos ou pendentes continuam
indisponíveis. Para organizar novos arquivos use outra pasta já triada.

## Backup automático

Crie um diretório vazio exclusivo, com escrita restrita ao serviço, no
volume de destino. Use uma montagem persistente e confira a presença do
volume antes de iniciar. Não reutilize o diretório em outra conta. Exemplo
de entrada adicional no TOML, fora das raízes comuns e das fontes legadas.

```toml
[[photo_sources]]
name = "Backup dos dispositivos"
owner = 7
path = "/mnt/privado/7/backup"
backup = true
```

Em Configurações → Backup automático, selecione pastas ou álbuns e ative o backup em cada
dispositivo. Desativar ou retirar uma pasta preserva os arquivos no HD.
O agendamento é de 15 minutos, sujeito ao sistema. O app também verifica
ao abrir e voltar ao primeiro plano. No Windows mantenha o aplicativo
aberto, inclusive minimizado. No navegador use contexto seguro com seletor
de diretórios e IndexedDB, mantenha a aba aberta e selecione novamente
se perder acesso. A reconexão web dispara uma leitura. Android e iOS
dependem da permissão de mídia, de originais locais e da janela de execução
em segundo plano. Wi-Fi é obrigatório por padrão no app nativo. A PWA
não controla a rede do navegador.

O cliente persiste a seleção por servidor, usuário e dispositivo e registra
a versão e o SHA-256 de cada item em páginas de 128 registros. Retoma
a partir da posição persistida e revisita o início, inclusive as falhas.
A enumeração de metadados ainda percorre as pastas. O navegador consulta
getFile para obter tamanho e data. Não há leitura do conteúdo local dos
confirmados com versão estável. Uma troca que preserve data e tamanho
(no celular, só data) pode passar despercebida. O índice e o conjunto
de IDs em memória crescem com o número de itens. A fila em processamento
mantém no máximo 128 candidatos. A falta de cota local interrompe a fila.
Libere espaço e tente novamente. Retirar pastas libera os registros
obsoletos depois de um inventário completo. Remover os dados locais do
aplicativo exige selecionar as pastas novamente e recalcular os hashes.

POST /api/photos/backup/check recebe owner e até 128 digests SHA-256.
A cada ciclo ativo, revalida a visibilidade e a identidade dos arquivos
no HD. Sem conexão, consulte a data da última verificação. O inventário
parcial conserva o total conhecido. Ver detalhes mostra até oito falhas
ou nomes pendentes. A falta de agendamento nativo é indicada na tela.
Gere novamente o projeto nativo após mudar plugins Expo. Confira no iOS
BGTaskSchedulerPermittedIdentifiers e no Android READ_MEDIA_IMAGES e
READ_MEDIA_VIDEO antes de distribuir.

O envio aceita modified em milissegundos Unix. Na criação do arquivo,
a data original positiva até o instante atual é aplicada ao temporário
antes de publicar. EXIF prevalece e duplicatas não alteram o legado.
O servidor
confere a sessão, o titular e a origem, procura candidatos pelo tamanho e
confere o conteúdo, reutilizando hashes se a identidade do arquivo permanece
intacta. A confirmação pode corresponder ao próprio original legado.
Não conte essa deduplicação como uma segunda cópia. O arquivo parcial
privado .<sha256>.part registra o offset em disco. O envio usa blocos de
até 1 MiB. Uma gravação por vez, verificação do SHA-256 e assinatura de
formato, fsync e rename sem sobrescrita antes de publicar em Fotos.
O destino não participa de Transferências. Se faltar espaço, libere
capacidade no volume e use Tentar de novo. Partes abandonadas permanecem
privadas até retomada ou manutenção pelo administrador. Preserve o
destino e o SQLite em conjunto para recuperação.

A data usa XMP lateral (.ext.xmp ou .xmp, até
256 KiB), EXIF (primeiros 512 KiB) ou modificação em UTC, nessa ordem.
Vídeos usam os mesmos caminhos exceto EXIF embutido. A reprodução depende
do codec do aparelho. Não há transcodificação. Apenas uma varredura por
vez. Para medir no Linux, compile com cargo build -p cais-api e rode
`node scripts/load-photos.mjs pequena.jpg grande.jpg` com imagens sintéticas.
Cada volume mede 60 páginas e 24
miniaturas. O RSS amostrado a cada 10 ms pode omitir picos mais breves.

Em Álbuns, o dono concede ou revoga leitura pelo ID local. A revogação local bloqueia novos acessos
pelo álbum e preserva concessões independentes. Não recupera bytes já
entregues. As respostas privadas usam no-store.

GET /api/photos pagina por taken e after (100). GET /api/albums pagina
por title e after (50), com q, desc e scope all, mine ou shared. Envie os
dois componentes do cursor juntos. A busca usa minúsculas Unicode,
preservando acentos. A seleção por data inclui o dia inteiro no servidor,
até 366 datas e 500 IDs individuais ou exceções por operação.

## Fotos do dispositivo

A linha do tempo combina a página do servidor com até 100 mídias locais
das fontes selecionadas no Backup automático. A seleção controla a prévia
mesmo com envio desativado. O ID local é negativo e não autoriza operações de
álbum. O recibo de conteúdo e a versão do arquivo separam os itens pendentes
dos já conferidos. Sem conexão, a cópia local permanece disponível enquanto
a permissão e o arquivo existirem. Remover uma fonte não apaga o servidor.
Durante o envio, a página pessoal de `GET /api/photos` inclui `digest` quando
o hash já existe no catálogo. A consulta usa os 100 itens paginados do titular
e não calcula hashes. A lista de álbuns compartilhados não expõe esse campo.
O cliente usa o hash da versão em trânsito para retirar a cópia local apenas
quando encontra o conteúdo remoto na página. Um hash pendente sozinho não
confirma o backup. A atualização por progresso não reinicia a consulta.

A data local usa a captura ou a modificação. O servidor pode corrigir a ordem
ao extrair EXIF. A reconciliação verifica novamente os recibos em lotes.

No Android, o WorkManager observa coleções de imagens e vídeos, rearma o
observador e agenda a tarefa Expo. Ao atualizar o SDK confira o nome de
BackgroundTaskWork e appScopeKey. Em primeiro plano os eventos da galeria
são agrupados. No iOS o sistema decide quando executar em segundo plano.
Fechamento forçado, bateria e permissões podem adiar a sincronização.
O navegador usa FileSystemObserver quando disponível, com a página aberta.
Nos demais casos permanecem reconexão, retorno ao app e ciclo periódico.
A primeira leitura, a troca de página e a reconciliação podem enumerar todos
os metadados. O filtro por modificação recente é específico da galeria nativa.

Backup abre no corpo do app pela nuvem ao lado da busca ou por Perfil. Arquivos usa a barra de
origem e navegação, com escolha de raiz pelo seletor de pastas. As ações
locais dependem das permissões do módulo. No Windows a origem local não
oferece mutações de arquivos pela barra.

No iOS, o adaptador legado de mídia pode consultar a galeria inteira quando
a coleção some. Por isso o app confere o identificador antes e depois de cada
página, descarta resultados sem autorização e verifica de novo ao abrir e
enviar. A troca de seleção interrompe o envio anterior.

O observador Android só fica armado para uma seleção ativa e permitida.
Desativar ou sair cancela o observador e a sincronização de galeria. A tarefa
periódica continua independente. Eventos agrupados usam a janela recente.
Queda na contagem de um álbum ou inventário interrompido exige reconciliação.
A remoção no dispositivo não solicita exclusão no servidor.
