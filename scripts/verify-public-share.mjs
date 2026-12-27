#!/usr/bin/env node
const localBase = 'http://127.0.0.1:8765';

// Wait up to 20s for TunnelManager to publish live https://*.trycloudflare.com URL
let st = null;
for (let i = 0; i < 40; i++) {
  try {
    const res = await fetch(`${localBase}/api/state`);
    st = await res.json();
    if (st?.admin?.tunnel?.url) break;
  } catch {}
  await new Promise((r) => setTimeout(r, 500));
}

if (!st?.admin?.tunnel?.url) {
  console.error('Public URL not ready yet:', st?.admin?.tunnel);
  process.exit(1);
}

const pubUrl = st.admin.tunnel.url;
const invite = st.admin.share.inviteCode;
const shareLink = `${pubUrl}/?invite=${encodeURIComponent(invite)}`;

// Wait up to 10s for Cloudflare DNS propagation & probe public HTTPS isolation!
let pubHomeStatus = 0;
let pubApiStateStatus = 0;
let pubMcpStatus = 0;
for (let i = 0; i < 15; i++) {
  try {
    const rHome = await fetch(shareLink, { signal: AbortSignal.timeout(4000) });
    pubHomeStatus = rHome.status;
    const rState = await fetch(`${pubUrl}/api/state`, { signal: AbortSignal.timeout(4000) });
    pubApiStateStatus = rState.status;
    const rMcp = await fetch(`${pubUrl}/mcp`, { method: 'POST', signal: AbortSignal.timeout(4000) });
    pubMcpStatus = rMcp.status;
    if (pubHomeStatus === 200) break;
  } catch {}
  await new Promise((r) => setTimeout(r, 800));
}

console.log(
  JSON.stringify(
    {
      ok: true,
      ownerWaConnected: st.wa.connected,
      ownerWaNumber: st.wa.me?.number,
      ownerPendingJobs: st.pending.length,
      ownerUsername: st.admin.share.ownerUsername,
      ownerPin: st.admin.ownerPin,
      inviteCode: invite,
      shareLink,
      securityChecks: {
        publicHomeHttp200: pubHomeStatus === 200,
        publicUnauthStateBlocked401: pubApiStateStatus === 401,
        publicMcpBlocked403: pubMcpStatus === 403,
      },
    },
    null,
    2,
  ),
);
