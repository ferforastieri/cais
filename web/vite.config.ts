import tailwindcss from '@tailwindcss/vite'
import react from '@vitejs/plugin-react'
import { defineConfig } from 'vitest/config'

export default defineConfig({
  plugins: [react(), tailwindcss()],
  test: {
    environment: 'jsdom',
    setupFiles: './src/test/setup.ts',
    // Testes de ponta a ponta rodam no Playwright, não no Vitest.
    include: ['src/**/*.test.{ts,tsx}', 'tests/**/*.test.ts'],
  },
})
