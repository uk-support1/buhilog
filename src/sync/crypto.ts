/**
 * 同期するデータの暗号化（パスフレーズから鍵を作り、AES-GCMで暗号化する）。
 * サーバーに置かれるのは暗号化したものだけで、サーバーの中身を見られても読めない。
 * 小さくするため、暗号化の前に gzip で圧縮する（使えない環境では圧縮しない）。
 */
export class SyncCryptoError extends Error {
  constructor(public code: 'wrong-passphrase' | 'bad-format', message: string) { super(message); }
}

export interface Envelope { v: 1; iter: number; salt: string; iv: string; gz: boolean; data: string }

/** 鍵を作る反復回数（大きいほど、あてずっぽうに強い）。試験では小さくして速くする */
export const kdf = { iterations: 200_000 };
type Bytes = Uint8Array<ArrayBuffer>;
const enc = new TextEncoder();
const dec = new TextDecoder();
const b64 = (u: Uint8Array) => { let s = ''; for (let i = 0; i < u.length; i += 0x8000) s += String.fromCharCode(...u.subarray(i, i + 0x8000)); return btoa(s); };
const unb64 = (s: string): Bytes => Uint8Array.from(atob(s), (c) => c.charCodeAt(0)) as Bytes;

async function keyFrom(pass: string, salt: Bytes, iter: number): Promise<CryptoKey> {
  const base = await crypto.subtle.importKey('raw', enc.encode(pass), 'PBKDF2', false, ['deriveKey']);
  return crypto.subtle.deriveKey({ name: 'PBKDF2', hash: 'SHA-256', salt, iterations: iter }, base, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
}

async function pipe(bytes: Bytes, stream: CompressionStream | DecompressionStream): Promise<Bytes> {
  const out = new Response(new Blob([bytes]).stream().pipeThrough(stream));
  return new Uint8Array(await out.arrayBuffer()) as Bytes;
}
const canGzip = typeof CompressionStream !== 'undefined' && typeof DecompressionStream !== 'undefined';

export async function encryptText(plain: string, pass: string): Promise<Envelope> {
  const salt = crypto.getRandomValues(new Uint8Array(16)) as Bytes;
  const iv = crypto.getRandomValues(new Uint8Array(12)) as Bytes;
  let bytes = enc.encode(plain) as Bytes;
  let gz = false;
  if (canGzip) { try { bytes = await pipe(bytes, new CompressionStream('gzip')); gz = true; } catch { gz = false; bytes = enc.encode(plain) as Bytes; } }
  const key = await keyFrom(pass, salt, kdf.iterations);
  const cipher = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, bytes));
  return { v: 1, iter: kdf.iterations, salt: b64(salt), iv: b64(iv), gz, data: b64(cipher) };
}

export async function decryptText(env: Envelope, pass: string): Promise<string> {
  if (!env || env.v !== 1 || typeof env.data !== 'string') throw new SyncCryptoError('bad-format', '同期データの形式が正しくありません。');
  let plain: Bytes;
  try {
    const key = await keyFrom(pass, unb64(env.salt), env.iter);
    plain = new Uint8Array(await crypto.subtle.decrypt({ name: 'AES-GCM', iv: unb64(env.iv) }, key, unb64(env.data))) as Bytes;
  } catch {
    throw new SyncCryptoError('wrong-passphrase', 'パスフレーズが違うか、データが壊れています。');
  }
  if (env.gz) {
    if (!canGzip) throw new SyncCryptoError('bad-format', 'この端末では、圧縮されたデータを開けません。');
    plain = await pipe(plain, new DecompressionStream('gzip'));
  }
  return dec.decode(plain);
}
