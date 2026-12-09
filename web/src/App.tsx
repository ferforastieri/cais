const panels = [
  { title: 'Servidor', detail: 'Raízes configuradas, leitura direta do filesystem.' },
  { title: 'Sua máquina', detail: 'Dois painéis, atalhos de teclado e transferências.' },
]

function App() {
  return (
    <main className="grid min-h-svh place-items-center px-6 py-12">
      <section className="w-full max-w-3xl">
        <p className="font-mono text-xs tracking-[0.28em] text-cais-accent uppercase">
          Fundação do projeto
        </p>
        <h1 className="mt-3 text-4xl font-semibold tracking-tight text-balance sm:text-5xl">
          Cais
        </h1>
        <p className="mt-4 max-w-xl text-lg leading-relaxed text-cais-ink/75">
          Navegador de arquivos self-hosted para servidores. Esta é a base técnica:
          sem telas de produto, sem API de arquivos e sem camada de IA.
        </p>

        <div className="mt-10 grid gap-4 sm:grid-cols-2" aria-label="Próximos painéis">
          {panels.map((panel) => (
            <article
              key={panel.title}
              className="rounded-lg border border-cais-line bg-cais-panel p-5 shadow-[0_1px_0_rgba(18,33,43,0.06)]"
            >
              <h2 className="text-sm font-semibold tracking-wide text-cais-accent uppercase">
                {panel.title}
              </h2>
              <p className="mt-2 text-sm leading-relaxed text-cais-ink/70">{panel.detail}</p>
            </article>
          ))}
        </div>

        <p className="mt-10 font-mono text-xs text-cais-ink/55">
          API em <span className="text-cais-accent">axum</span> · interface em{' '}
          <span className="text-cais-accent">React + Tailwind</span> · verificação com{' '}
          <code className="rounded bg-cais-accent-soft px-1.5 py-0.5">npm run verify</code>
        </p>
      </section>
    </main>
  )
}

export default App
