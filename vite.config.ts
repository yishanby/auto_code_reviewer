import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'

export default defineConfig({
  plugins: [react()],
  server: {
    watch: { ignored: ['**/.preview/**', '**/.reviewflow/**', '**/*.sqlite*', '**/dist/**'] },
    fs: { deny: ['.env', '.env.*', '*.{crt,pem,key}', '**/.git/**', '**/.preview/**', '**/.reviewflow/**', '**/*.sqlite*'] },
  },
})
