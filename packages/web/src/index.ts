/**
 * CrowClaw web dashboard.
 *
 * The UI source lives in packages/web/ui (Lit + Vite). It is bundled into a
 * single HTML string by scripts/build-dashboard.mjs and served by the
 * runtime (route-handlers.ts), which injects the CSP script nonce.
 */
export { DASHBOARD_HTML } from './generated.js';
