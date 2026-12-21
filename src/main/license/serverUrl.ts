/**
 * Where the license server (server/license) runs. Empty = no server: the app falls back to
 * offline keys only (paste a key made with keygen.mjs), with no request button and no online checks.
 *
 * Set after deploying the Worker, e.g. 'https://dev-copilot-license.<your-subdomain>.workers.dev'.
 * When running from source, DEV_COPILOT_LICENSE_SERVER overrides it (installed builds ignore that).
 */
export const LICENSE_SERVER_URL = ''
