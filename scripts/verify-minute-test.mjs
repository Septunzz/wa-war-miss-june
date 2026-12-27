#!/usr/bin/env node
const base = 'http://127.0.0.1:8765';
const st0 = await (await fetch(`${base}/api/state`)).json();
const nowMs = st0.clock.now_ms;
// Next exact :00 minute boundary (with at least 8s lead time)
const nextMinuteMs = (Math.floor((nowMs + 8000) / 60000) + 1) * 60000;
const wibDate = new Date(nextMinuteMs + 7 * 3600000);
const pad = (n) => String(n).padStart(2, '0');
const hhmm = `${pad(wibDate.getUTCHours())}:${pad(wibDate.getUTCMinutes())}`;
const whenStr = `${wibDate.getUTCFullYear()}-${pad(wibDate.getUTCMonth() + 1)}-${pad(wibDate.getUTCDate())} ${hhmm}:00`;
const tag = `[TES ANTI-KECEPATAN ${hhmm}]`;

const createRes = await (
  await fetch(`${base}/api/schedules`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      to: 'saya',
      when: whenStr,
      text: `${tag} Masuk tepat menit ${hhmm} & cuma 1x kirim!`,
      war_mode: true,
      label: `Verifikasi Menit ${hhmm}`,
    }),
  })
).json();

if (!createRes.ok) {
  console.error('Failed to schedule test:', createRes);
  process.exit(1);
}

const jobId = createRes.data.id;
console.log(`Scheduled ${jobId} -> target ${createRes.data.fire_at_wib} (+${createRes.data.offset_ms}ms)`);

// Poll /api/state every 150ms (stress-testing concurrent polling across firing!)
const deadline = Date.now() + 90000;
while (Date.now() < deadline) {
  const st = await (await fetch(`${base}/api/state`)).json();
  const done = st.history.find((j) => j.id === jobId);
  if (done) {
    console.log('RESULT:', JSON.stringify(done, null, 2));
    process.exit(0);
  }
  await new Promise((r) => setTimeout(r, 150));
}
console.error('Timed out waiting for minute boundary');
process.exit(1);
