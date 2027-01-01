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
[photo_sources.immich]
origin = "http://127.0.0.1:2283"
prefix = "/data/library/rotulo"
user = "uuid-do-titular-no-immich"
```

Use caminhos físicos exclusivos sem interseção com dados, outras fontes
ou raízes comuns de Arquivos. Não use aliases por bind mount. Uma nova fonte
privada comum sem Immich publica para o titular todas as mídias elegíveis. Reserve-a
para pastas já triadas. Para acervos Immich, configure sempre o bloco
immich, inclusive para upload/UUID ou biblioteca externa. Repita a fonte
por montagem e por conta. O prefixo é o caminho dentro do Immich até a
mesma pasta. A associação usa conta, prefixo e caminho relativo completo.
A indexação não copia, altera ou deduplica originais. O backup verifica conteúdo.

Em Perfil, escolha a origem em Migrar fotos e vídeos e inicie a indexação.
Para importar, use uma chave temporária de leitura do próprio titular
(usuário atual, busca de mídias com EXIF e álbuns). Contrato de referência
Immich 2.5.6, validado com mock. Use HTTPS com certificado confiável ou
loopback em ambiente isolado. HTTP transmite a chave em claro. Só IP
privado ou loopback explícito, sem proxy ou redirecionamento. A chave
não é salva. Limites de 20 s e 4 MiB por resposta. A busca usa lotes de
64. Confira erros, ignorados e sem correspondência antes de desligar a
origem. Álbuns alheios e itens fora da timeline não são importados.

Retomar percorre a árvore e reaproveita arquivos inalterados. O progresso
é volátil. O Cais prepara os resultados da API em tabelas temporárias do
SQLite, sem manter transações durante o HTTP. Somente após receber todas as
páginas publica os metadados, capas e vínculos em uma transação. Em caso
de falha ou interrupção, os arquivos inalterados mantêm a última confirmação.
Uma negativa explícita de visibilidade ou titularidade bloqueia o item
imediatamente, inclusive se a sincronização falhar depois. Ignorados incluem
entradas locais descartadas, itens rejeitados na busca geral e álbuns
recusados. Os mesmos itens não são recontados em cada álbum.

Sem chave, a consulta funciona offline com o HD montado. Uma varredura
local vazia oculta os arquivos ausentes. Refaça a leitura após remontar
para recuperar os mesmos arquivos já confirmados. Arquivos novos ou
substituídos exigem confirmação. Se uma consulta remota completa não
confirmar um item, será necessária nova consulta com chave. O nome de
exibição da fonte pode mudar. Preserve caminho, titular e parâmetros do
Immich até finalizar. A importação soma vínculos e não espelha exclusões
de álbuns.

## Passar a usar somente o Cais

1. Guarde uma cópia consistente do banco (backup SQLite ou serviço parado,
   incluindo WAL) e uma cópia independente dos originais. Indexar no lugar
   não cria outra cópia. Mantenha a montagem original somente para leitura.
2. Na primeira abertura do schema 19, mantenha as fontes do schema 18
   com suas configurações originais. O Cais vincula os registros existentes
   à conta e ao caminho físico sem recriar álbuns. Uma origem privada
   comum, sem histórico de Immich, deve conter apenas material já triado
   pelo administrador. Nunca aponte esse modo para uma árvore do Immich.
3. Na origem com Immich, complete uma leitura com chave, pelo menos uma
   associação e sem erro. Em Configurações, confira a quantidade de
   indisponíveis, os álbuns, as datas e os acessos. Corrija as pendências
   na montagem antes de prosseguir. Selecione Finalizar migração e confirme.
   A decisão é persistente por origem e encerra a importação remota.
4. Retire apenas o bloco [photo_sources.immich] dessa origem. Preserve
   owner, path e o SQLite. Reinicie e confira sem rede. Se retirar antes da
   confirmação, restaure a configuração anterior para conseguir iniciar.
   Para desfazer a transição, restaure o snapshot e a configuração juntos,
   preservando os arquivos gravados posteriormente em outra cópia.
5. Indexar biblioteca continua disponível. Itens não associados na transição
   permanecem bloqueados. Arquivos novos e substituições detectados depois
   exigem confirmação individual pelo dono. Confira o caminho no HD antes
   de aceitar. Rejeitar mantém o item privado e indisponível. Substituições
   recebem novo ID e não herdam vínculos ou metadados da mídia anterior.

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

A data usa hora local do Immich, XMP lateral (.ext.xmp ou .xmp, até
256 KiB), EXIF (primeiros 512 KiB) ou modificação em UTC, nessa ordem.
Vídeos usam os mesmos caminhos exceto EXIF embutido. A reprodução depende
do codec do aparelho. Não há transcodificação. Apenas uma varredura por
vez. Para medir no Linux, compile com cargo build -p cais-api e rode
`node scripts/load-photos.mjs pequena.jpg grande.jpg` com imagens sintéticas.
Repita com LOAD_IMMICH=1 para incluir o mock HTTP local com duas buscas
paginadas (linha do tempo e álbum). Cada volume mede 60 páginas e 24
miniaturas. O RSS amostrado a cada 10 ms pode omitir picos mais breves.

Em Álbuns, o dono concede ou revoga leitura pelo ID local. Revogações
no Immich não se propagam. A revogação local bloqueia novos acessos
pelo álbum e preserva concessões independentes. Não recupera bytes já
entregues. As respostas privadas usam no-store.

GET /api/photos pagina por taken e after (100). GET /api/albums pagina
por title e after (50), com q, desc e scope all, mine ou shared. Envie os
dois componentes do cursor juntos. A busca usa minúsculas Unicode,
preservando acentos. A seleção por data inclui o dia inteiro no servidor,
até 366 datas e 500 IDs individuais ou exceções por operação.
