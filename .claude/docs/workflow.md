# Fluxo de trabalho

Este documento é normativo. Ele define como uma mudança sai de uma issue e chega à `develop`, e como a `develop` vira release na `main`, no repositório `cais`. Em caso de dúvida, vale o fluxo mais conservador: menos escopo, mais verificação e nenhuma alteração direta na `develop` ou na `main`.

## Princípios

- **Issue primeiro.** Nenhuma mudança de código começa sem issue que descreva problema, resultado esperado e critérios de aceite.
- **Uma branch por tarefa.** A branch nasce da `develop` atualizada e contém apenas o que a issue pede.
- **Mudança pequena.** Se a issue crescer, divida em outra issue em vez de misturar assuntos.
- **Verificação antes do commit.** `npm run verify` precisa passar no head que será publicado.
- **PR é a unidade de revisão.** A implementação publica a branch; o PR é aberto pelo responsável por acompanhá-lo.
- **A `develop` é a linha de integração e a `main` é a linha de release.** Ninguém faz commit ou push direto em nenhuma das duas.

## Papéis

| Papel | Responsabilidade |
| --- | --- |
| Pedido | Transforma a necessidade em issue com critérios de aceite e escopo. |
| Implementação | Cria branch, implementa a menor mudança, roda o portão e publica a branch. |
| Revisão | Confere comportamento, regressões, segurança e aderência à issue. |
| PR shepherd | Abre o PR, acompanha checks e revisões até o merge. |
| Dono do merge | Decide o merge. A implementação não faz merge. |

Os nomes de pessoas e agentes podem mudar. O que não muda é a separação entre implementar, revisar e mergear.

## Fluxo padrão

1. **Ler a issue inteira.** Confira objetivo, critérios de aceite, fora de escopo e decisões já fechadas.
2. **Atualizar a `develop` local.** `git switch develop && git pull --ff-only`.
3. **Criar a branch.** Use o formato de [`git-conventions.md`](git-conventions.md).
4. **Implementar o menor corte vertical.** Inclua documentação e testes no mesmo trabalho.
5. **Rodar `npm run verify`.** Corrija o que falhar antes de commitar.
6. **Commits pequenos e coesos.** Um commit deve explicar uma mudança; não misture formatação geral com comportamento.
7. **Publicar a branch.** `git push -u origin <branch>`. Nunca faça push na `develop` nem na `main`.
8. **Abrir o PR.** Issue vinculada, o que mudou, como validar, riscos e o que não foi verificado. O PR de tarefa aponta para a `develop`.
9. **Revisar.** A revisão olha o comportamento e o diff. Achados viram commits novos na mesma branch, não amend de commit já revisado.
10. **Merge na `develop`.** Só depois de checks verdes, revisão aprovada e decisão explícita de quem mergeia.
11. **Release.** Quando a `develop` estiver pronta, o PR `develop` → `main` é a única via para a `main` e é mergeado por quem decide.

## Definition of ready

Uma issue está pronta para implementação quando tem:

- problema ou oportunidade descritos sem solução imposta;
- resultado esperado observável;
- critérios de aceite verificáveis;
- fora de escopo explícito quando houver risco de expansão;
- decisões de arquitetura que não podem ser reabertas;
- área e tipo classificados com os labels `área:*` e `tipo:*`.

## Definition of done

Uma mudança está concluída quando:

- todos os critérios de aceite da issue foram atendidos;
- `npm run verify` passou no head final;
- houve teste novo ou justificativa objetiva para não haver;
- a documentação afetada foi atualizada;
- não há segredo, artefato gerado ou arquivo local no diff;
- a branch foi publicada e o handoff foi entregue com o que não foi verificado.

## Handoff da implementação

A entrega para o PR shepherd deve ser curta e completa:

```text
Status: done | partial | blocked
Branch: <nome>
Head: <sha>
Mudou: <em uma frase>
Verificação: <comando e resultado>
Não verificado: <itens>
Risco: <baixo | médio | alto + motivo>
Bloqueio: <somente se houver>
```

Se algo falhar, diga o erro exato e o que já tentou. Não abra o PR em nome de outra pessoa nem faça merge.

## Revisão

Quem revisa deve:

- reproduzir o caminho principal e o caminho de erro;
- procurar regressão nas telas e fluxos vizinhos;
- checar acessibilidade, segurança e dados sensíveis quando a mudança tocar nesses pontos;
- apontar bloqueio, risco e sugestão em itens separados.

Achado bloqueante impede o merge. Achado baixo pode virar issue própria se não pertencer ao escopo.

## Mudanças de emergência

Não existe atalho permanente para a `develop` nem para a `main`. Uma correção urgente ainda passa por branch, `verify` e PR para a `develop`. A `main` só recebe o PR de release `develop` → `main`.

## Referências

- [`git-conventions.md`](git-conventions.md)
- [`quality-pipeline.md`](quality-pipeline.md)
- [`security.md`](security.md)
