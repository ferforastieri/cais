# Fotos e álbuns

## Raiz privada única

No início de cais.toml, antes de qualquer tabela, configure uma vez e reinicie o serviço.

```toml
photo_root = "/mnt/fotos/cais"
```

Monte o volume antes de iniciar o Cais. Crie o diretório físico exclusivo
no volume, pertencente ao usuário do serviço, modo 0700. Garanta escrita
no LXC e na unidade systemd. Não use a própria pasta de montagem vazia,
links, bind mounts, submontagens, data_dir ou qualquer raiz de Arquivos.
O Cais não cria a raiz. Na primeira abertura registra dispositivo e inode
no SQLite. Se mudarem, interrompe o acesso. Restaure o volume original
antes de retomar. Não reaproveite uma raiz com outro banco.

O servidor cria uma pasta 0700 por ID numérico de users.id, inclusive
para contas novas. Confirme o ID no cadastro, sem inferi-lo pelo nome ou
ordem. Para a conta 7 o contrato é o seguinte.

- /mnt/fotos/cais/7/originais/2024/foto.jpg recebe material externo.
  Aguarde a criação de 7 pelo serviço. Crie originais e subpastas como
  o usuário do serviço, 0700, arquivos 0600. Separe os titulares antes
  da cópia. Não replique caches, lixeiras ou arquivos em revisão.
- Copie para nome oculto ou extensão .part no mesmo volume. Valide
  tamanho e integridade, feche e faça rename atômico sem sobrescrever.
  Nunca grave diretamente no nome final. O indexador não consegue
  distinguir uma cópia pausada de um arquivo completo. Publique também
  o XMP lateral quando existir. Não use nomes de diretório reservados
  como backup, backups, thumbs, thumbnails, trash ou derivatives.
- /mnt/fotos/cais/7/<sha256>.<ext> e os temporários ocultos no mesmo
  nível são exclusivos do backup automático. Não copie para esse nível.

Uma tarefa interna processa o inventário inicial, agrupa eventos por
1,2 s e reconcilia a cada 15 minutos. Processa lotes de 64, compara
metadados antes de ler conteúdo e preserva o catálogo em caso de leitura
parcial. Remoções ocultam entradas, sem apagar originais. Renomear no
mesmo volume preserva o vínculo quando identidade e hash conferem.
Substituir conteúdo exige conferir os compartilhamentos novamente.

## Atualização

Faça backup do banco, arquivos e configuração juntos. Mantenha as
entradas locais válidas de photo_sources, inclusive caminhos e titulares,
fora da nova raiz. A raiz única tem prioridade para novos envios.
Retire blocos de configuração desconhecidos antes de iniciar. Não converta
fontes restritas em pastas locais nem copie material não revisado para
pastas monitoradas. Se o banco ainda tiver origens sem controle de
visibilidade, atualize primeiro pela versão anterior com a configuração
original. Fontes restritas registradas não são reindexadas.

## Backup automático

Na nuvem à direita da busca, selecione pastas ou álbuns e ative o backup em cada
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

Backup abre no corpo do app pela nuvem ao lado da busca. Arquivos usa a barra de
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

## Arquivar fotos e vídeos

Abra a mídia em Fotos ou em um álbum próprio e use Arquivar nos detalhes.
Mostrar arquivados reúne os itens disponíveis em ordem cronológica e permite
desarquivar. Alternar reinicia a seleção e a paginação, sem alterar o acervo.
A mesma opção existe ao adicionar itens a um álbum. Arquivar não move o
arquivo, não desfaz o backup e não restringe o acesso concedido por álbum.
Uma substituição que ganha outro ID não herda a marca.

### Operação externa por titular

1. Use uma sessão autenticada do próprio titular. Confira o ID numérico
   em `GET /api/photos/backup` (campo `owner`) antes de tratar cada conta.
   Para cookies, envie também o token da sessão em `X-CSRF-Token` nas mutações.
2. Liste `GET /api/photos?include_archived=true`. Cada mídia tem `id`,
   `archived`, `taken` e `video`. Continue com `include_archived=true`,
   `taken` codificado e `after` igual ao ID do último item enquanto a página
   tiver 100 resultados. O padrão sem a opção exclui arquivados.
3. Identifique cada registro pelo par (owner, id). Para conciliar originais
   externos, compare dentro da conta o SHA-256 local com `digest` quando
   disponível. Em caso de ausência ou duplicidade, interrompa a associação
   automática. Nome e data não são identificadores. Não compartilhe hashes,
   caminhos, cookies ou tokens entre contas ou em logs.
4. Envie `PUT /api/photos/{id}/archive` com Content-Type application/json e
   corpo `{"archived":true}` para arquivar ou `{"archived":false}` para
   desarquivar. Uma operação por item. Repetir o estado retorna 204.
   Item indisponível no catálogo, inexistente ou de outro titular retorna
   404. Confira pela listagem completa. Leitores de álbuns não recebem o
   estado de arquivamento nem o digest pela listagem do álbum.

A seleção de dias em `PUT /api/albums/{id}/days` aceita o booleano
`include_archived`, falso por padrão. Arquivamento exige conexão. Offline,
o aplicativo usa a última informação conhecida no dispositivo para omitir
cópias locais reconhecidas. Alterações externas ainda não observadas e
mídias sem vínculo confiável não podem ser inferidas sem conexão.
