type Connection = { type?: string; effectiveType?: string; saveData?: boolean };

export function connectionInfo() {
  return typeof navigator === 'undefined' ? undefined
    : (navigator as Navigator & { connection?: Connection }).connection;
}

export function uploadConcurrency(normal: number) {
  const network = connectionInfo();
  if (network?.saveData || ['slow-2g', '2g'].includes(network?.effectiveType ?? '')) return 1;
  if (network?.effectiveType === '3g' || network?.type === 'cellular') return Math.min(normal, 2);
  return normal;
}

const preference = 'punchlist-wifi-team-attachments';
export function wifiOnly() {
  try { return localStorage.getItem(preference) === 'true'; } catch { return false; }
}

export function setWifiOnly(value: boolean) {
  localStorage.setItem(preference, String(value));
}

export function waitingForWifi() {
  return wifiOnly() && !['wifi', 'ethernet'].includes(connectionInfo()?.type ?? '');
}

export class WaitingForWifi extends Error {}
