import crypto from 'crypto';
import {
  sendLoginAlertEmail,
  sendNewDeviceAlertEmail,
} from '../services/email.service.js';

const MAX_DEVICES = 20;

export function extractDeviceInfo(req) {
  const fwd = String(req.headers['x-forwarded-for'] || '').split(',')[0].trim();
  const ip = (fwd || req.ip || req.socket?.remoteAddress || '').replace(/^::ffff:/, '') || 'Unavailable';
  const ua = String(req.headers['user-agent'] || '');
  const explicit = String(req.headers['x-device-fingerprint'] || '').trim();
  const fingerprint =
    explicit || 'ua-' + crypto.createHash('sha1').update(`${ua}|${ip}`).digest('hex').slice(0, 16);

  let deviceLabel = String(req.headers['x-device-label'] || '').trim().slice(0, 80);
  if (!deviceLabel) {
    if (fingerprint.startsWith('aimall-android-')) deviceLabel = 'AISA Android App';
    else if (fingerprint.startsWith('aimall-ios-')) deviceLabel = 'AISA iOS App';
    else if (fingerprint.startsWith('aimall-web-')) deviceLabel = 'Web Browser';
    else if (/android/i.test(ua)) deviceLabel = 'Android Device';
    else if (/iphone|ipad|ios/i.test(ua)) deviceLabel = 'iOS Device';
    else if (/windows/i.test(ua)) deviceLabel = 'Windows Browser';
    else if (/mac/i.test(ua)) deviceLabel = 'Mac Browser';
    else if (/linux/i.test(ua)) deviceLabel = 'Linux Browser';
    else deviceLabel = ua.slice(0, 60) || 'Unknown Device';
  }

  const timestamp =
    new Date().toLocaleString('en-IN', { timeZone: 'Asia/Kolkata' }) + ' IST';
  return { ip, fingerprint, hasExplicitFingerprint: Boolean(explicit), deviceLabel, timestamp };
}

/** Upserts the device on the user doc (does not save). Returns whether it was new. */
function upsertDevice(user, info) {
  const now = new Date();
  const existing = user.knownDevices.find((d) => d.fingerprint === info.fingerprint);
  if (existing) {
    existing.lastSeen = now;
    existing.label = info.deviceLabel;
    existing.ip = info.ip;
    existing.isActive = true;
    existing.loggedOutAt = undefined;
    return false;
  }
  user.knownDevices.push({
    fingerprint: info.fingerprint,
    label: info.deviceLabel,
    ip: info.ip,
    firstSeen: now,
    lastSeen: now,
    isActive: true,
  });
  while (user.knownDevices.length > MAX_DEVICES) user.knownDevices.shift();
  return true;
}

export async function recordDeviceAndNotify(user, req, { isSignup = false, onlyIfNewDevice = false } = {}) {
  const info = extractDeviceInfo(req);
  const hadPriorDevices = user.knownDevices.length > 0;
  const isNewDevice = !user.knownDevices.some((d) => d.fingerprint === info.fingerprint);

  if (onlyIfNewDevice && (!info.hasExplicitFingerprint || !hadPriorDevices || !isNewDevice)) {
    return info;
  }

  upsertDevice(user, info);
  user.markModified('knownDevices');
  await user.save();

  if (isSignup) return info;

  const payload = { deviceLabel: info.deviceLabel, ip: info.ip, timestamp: info.timestamp };
  if (hadPriorDevices && isNewDevice) {
    void sendNewDeviceAlertEmail(user.email, user.name, payload).catch(() => {});
  } else if (!onlyIfNewDevice) {
    void sendLoginAlertEmail(user.email, user.name, payload).catch(() => {});
  }
  return info;
}

export async function touchActiveDevice(user, req) {
  const info = extractDeviceInfo(req);
  upsertDevice(user, info);
  user.markModified('knownDevices');
  await user.save();
  return info;
}

export async function markDeviceLoggedOut(user, fingerprint) {
  const d = user.knownDevices.find((x) => x.fingerprint === fingerprint);
  if (!d) return false;
  d.isActive = false;
  d.loggedOutAt = new Date();
  user.markModified('knownDevices');
  await user.save();
  return true;
}

export function buildActiveSessionsList(user, currentFingerprint) {
  return user.knownDevices
    .filter((d) => d.isActive !== false)
    .map((d) => ({
      fingerprint: d.fingerprint,
      label: d.label || 'Unknown Device',
      ip: d.ip || '',
      firstSeen: d.firstSeen,
      lastSeen: d.lastSeen,
      isActive: true,
      isCurrent: d.fingerprint === currentFingerprint,
    }))
    .sort((a, b) => {
      if (a.isCurrent !== b.isCurrent) return a.isCurrent ? -1 : 1;
      return new Date(b.lastSeen || 0) - new Date(a.lastSeen || 0);
    });
}

