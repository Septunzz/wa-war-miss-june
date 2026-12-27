import makeWASocket, {
  Browsers,
  fetchLatestBaileysVersion,
  makeCacheableSignalKeyStore,
  useMultiFileAuthState,
} from '@whiskeysockets/baileys';
import pino from 'pino';
import type { SocketFactory, WaSocketLike } from './client.js';

/** Logger writes to stderr only: stdout is reserved for the MCP protocol. */
export function makeLogger(level = process.env['WA_MCP_LOG_LEVEL'] ?? 'silent') {
  return pino({ level }, pino.destination(2));
}

/** Real Baileys (multi-device) socket factory. */
export const baileysFactory: SocketFactory = async ({ authDir }) => {
  const logger = makeLogger();
  const { state, saveCreds } = await useMultiFileAuthState(authDir);
  const latest = await fetchLatestBaileysVersion({ signal: AbortSignal.timeout(5000) });
  const sock = makeWASocket({
    auth: { creds: state.creds, keys: makeCacheableSignalKeyStore(state.keys, logger) },
    version: latest.version,
    logger,
    // Chrome (Ubuntu) sends CompanionWebClientType.CHROME (1), which WhatsApp
    // requires for 8-digit phone-number pairing codes as well as QR linking
    // (Browsers.macOS('Desktop') maps to deprecated ELECTRON=7 and fails code linking).
    browser: Browsers.ubuntu('Chrome'),
    markOnlineOnConnect: false,
    syncFullHistory: false,
    generateHighQualityLinkPreview: false,
  });
  return { sock: sock satisfies WaSocketLike, saveCreds };
};
