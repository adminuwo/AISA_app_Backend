import User from '../models/User.js';

const EXPO_URL = 'https://exp.host/--/api/v2/push/send';
const isExpoToken = (t) => typeof t === 'string' && /^(ExponentPushToken|ExpoPushToken)\[/.test(t);

/** Sends an Expo push for each notification doc. Never throws. */
export async function sendExpoPushNotifications(docs = []) {
  try {
    const list = (Array.isArray(docs) ? docs : [docs]).filter((d) => d && d.userId);
    if (!list.length) return;

    const userIds = [...new Set(list.map((d) => String(d.userId)))];
    const users = await User.find({ _id: { $in: userIds }, 'expoPushTokens.0': { $exists: true } })
      .select('expoPushTokens')
      .lean();
    const tokensByUser = new Map(users.map((u) => [String(u._id), u.expoPushTokens]));

    const messages = [];
    for (const doc of list) {
      for (const token of tokensByUser.get(String(doc.userId)) || []) {
        if (!isExpoToken(token)) continue;
        messages.push({
          to: token,
          sound: 'default',
          title: doc.title || 'AISA Notification',
          body: doc.message || '',
          priority: 'high',
          channelId: 'aimall-alerts',
          data: { notificationId: String(doc._id), type: doc.type || 'info' },
        });
      }
    }
    if (!messages.length) return;

    const invalid = [];
    for (let i = 0; i < messages.length; i += 100) {
      const batch = messages.slice(i, i + 100);
      const res = await fetch(EXPO_URL, {
        method: 'POST',
        headers: {
          Accept: 'application/json',
          'Accept-encoding': 'gzip, deflate',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(batch),
      });
      const json = await res.json().catch(() => null);
      (json?.data || []).forEach((ticket, idx) => {
        if (ticket?.status === 'error' && ticket?.details?.error === 'DeviceNotRegistered') {
          invalid.push(batch[idx].to);
        }
      });
    }
    if (invalid.length) {
      await User.updateMany(
        { expoPushTokens: { $in: invalid } },
        { $pull: { expoPushTokens: { $in: invalid } } }
      );
    }
  } catch (err) {
    console.warn('[push] failed:', err.message);
  }
}

