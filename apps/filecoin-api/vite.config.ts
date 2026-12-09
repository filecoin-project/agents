import { cloudflare } from '@cloudflare/vite-plugin'
import { defineConfig } from 'vite'

/**
 * Build and develop filecoin-api in workerd through the Cloudflare Vite plugin.
 *
 * @see https://developers.cloudflare.com/workers/vite-plugin/
 */
export default defineConfig({
  plugins: [cloudflare()],
  server: {
    // Keep the historical port so local filecoin-app (.env.example) does not
    // collide with Vite's default 5173.
    port: 8787,
  },
})
