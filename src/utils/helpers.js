import crypto from 'crypto';
import mongoose from 'mongoose';

export const isValidId = (id) => mongoose.Types.ObjectId.isValid(String(id || '')) && String(id).length === 24;

export const normEmail = (v) => String(v || '').trim().toLowerCase();

export const generateOTP = () => String(crypto.randomInt(0, 1000000)).padStart(6, '0');

export const escapeHtml = (s) =>
  String(s ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');

export const escapeRegex = (s) => String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** Detects the script/language of a prompt: Hindi (Devanagari), Hinglish (romanized) or English. */
export function detectLanguage(text = '') {
  const t = String(text);
  if (/[\u0900-\u097F]/.test(t)) return 'Hindi';
  if (
    /\b(kya|kaise|kaisa|hai|hain|nahi|nahin|mujhe|mera|meri|aap|tum|kar|karo|karna|batao|bata|dena|do|chahiye|aur|ka|ki|ke|ko|se|mein|main|accha|theek|samjhao|kahan|kab|kyun|kyu|bhai|yaar)\b/i.test(
      t
    ) &&
    (t.match(/\b(kya|kaise|hai|hain|nahi|mujhe|mera|aap|tum|karo|batao|chahiye|aur|ka|ki|ke|ko|se|mein|main)\b/gi) || [])
      .length >= 2
  ) {
    return 'Hinglish';
  }
  return 'English';
}

