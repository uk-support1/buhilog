import { useEffect, useState, useSyncExternalStore } from 'react';
import { db as appDb, type BuhiLogDB, type SyncConfigRow } from '../db/db';
import { getSyncStatus, subscribeSyncStatus, syncNow } from '../sync/auto';
import { getSyncConfig, newToken, pingServer, saveSyncConfig, SyncError } from '../sync/engine';
import indexPhp from '../../server/buhilog-sync/index.php?raw';

const ORIGIN = () => (typeof location !== 'undefined' ? location.origin : 'https://uk-support1.github.io');

function download(name: string, text: string) {
  const url = URL.createObjectURL(new Blob([text], { type: 'text/plain;charset=utf-8' }));
  const a = document.createElement('a');
  a.href = url; a.download = name; a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}
const configPhp = (token: string) => `<?php\n// ぶひろぐ 同期用の設定（この合言葉を知っている端末だけが、データを読み書きできます）\nconst BUHILOG_TOKEN = '${token}';\nconst BUHILOG_ALLOWED_ORIGIN = '${ORIGIN()}';\n`;

/** 設定コード: ほかの端末に、アドレス・合言葉・パスフレーズをまとめて移すための文字（コピー＆貼り付け用） */
const encodeCode = (c: { url: string; token: string; passphrase: string }) => btoa(unescape(encodeURIComponent(JSON.stringify(c))));
const decodeCode = (s: string): { url: string; token: string; passphrase: string } | null => {
  try {
    const o = JSON.parse(decodeURIComponent(escape(atob(s.trim()))));
    return typeof o.url === 'string' && typeof o.token === 'string' && typeof o.passphrase === 'string' ? o : null;
  } catch { return null; }
};

const when = (t?: number) => (t ? new Date(t).toLocaleString('ja-JP', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' }) : 'まだ');

export function SyncPanel({ db = appDb, onPulled }: { db?: BuhiLogDB; onPulled?: () => void }) {
  const status = useSyncExternalStore(subscribeSyncStatus, getSyncStatus);
  const [cfg, setCfg] = useState<SyncConfigRow | null>(null);
  const [url, setUrl] = useState('');
  const [token, setToken] = useState('');
  const [pass, setPass] = useState('');
  const [show, setShow] = useState(false);
  const [code, setCode] = useState('');
  const [msg, setMsg] = useState('');
  const [err, setErr] = useState('');
  const [busy, setBusy] = useState(false);

  const load = async () => {
    const c = (await getSyncConfig(db)) ?? null;
    setCfg(c);
    if (c) { setUrl(c.url); setToken(c.token); setPass(c.passphrase); }
  };
  useEffect(() => { void load(); }, [db]);
  useEffect(() => { void load(); }, [status.state, status.lastSyncAt]);

  const guard = async (f: () => Promise<void>) => {
    setBusy(true); setErr(''); setMsg('');
    try { await f(); } catch (e) { setErr(e instanceof SyncError || e instanceof Error ? e.message : '失敗しました'); } finally { setBusy(false); }
  };
  const normUrl = () => url.trim();
  const ready = normUrl().startsWith('https://') && token.trim().length >= 16 && pass.length >= 6;

  const test = () => guard(async () => {
    await pingServer(normUrl(), token.trim());
    setMsg('つながりました。合言葉も合っています。');
  });
  const turnOn = () => guard(async () => {
    await pingServer(normUrl(), token.trim());
    await saveSyncConfig(db, { url: normUrl(), token: token.trim(), passphrase: pass, enabled: true, lastError: undefined });
    await syncNow(db, { onPulled });
    const st = getSyncStatus();
    if (st.state === 'error') throw new SyncError(st.errorCode ?? 'server', st.error ?? '同期に失敗しました');
    setMsg('同期をオンにしました。いまのデータを、サーバーと足し合わせました。');
    await load();
  });
  const turnOff = () => guard(async () => {
    if (!confirm('この端末の同期をやめます。サーバーのデータは消えません。よろしいですか？')) return;
    await saveSyncConfig(db, { enabled: false });
    setMsg('同期をやめました。');
    await load();
  });
  const now = () => guard(async () => { await syncNow(db, { onPulled }); const st = getSyncStatus(); if (st.state === 'error') throw new SyncError(st.errorCode ?? 'server', st.error ?? '失敗しました'); setMsg('同期しました。'); });
  const useCode = () => {
    const c = decodeCode(code);
    if (!c) { setErr('設定コードが読み取れません。コピーし直してください。'); return; }
    setUrl(c.url); setToken(c.token); setPass(c.passphrase); setCode(''); setMsg('設定を入れました。「同期をオンにする」を押してください。'); setErr('');
  };

  const on = !!cfg?.enabled;
  return (
    <section className="card syncpanel" aria-label="端末どうしの同期">
      <h2>端末どうしの同期（自動）</h2>
      <p className="muted small">iPhoneとパソコンの記録を、自分のサーバー（さくらのレンタルサーバー）を経由して、自動でそろえます。サーバーに置くデータは、この端末で暗号化したものだけで、パスフレーズがないと読めません。アプリを開いたときや、記録を保存したときに、自動で同期します。</p>
      {on && (
        <div role="status" className={`syncstate ${status.state}`}>
          {status.state === 'syncing' && '同期しています…'}
          {status.state === 'idle' && <>同期できています（最後: {when(status.lastSyncAt ?? cfg?.lastSyncAt)}）</>}
          {status.state === 'error' && <>同期できていません：{status.error ?? cfg?.lastError}</>}
          {status.state === 'off' && <>同期はオンです（最後: {when(cfg?.lastSyncAt)}）</>}
        </div>
      )}
      <details open={!on}>
        <summary><strong>{on ? '設定を見る・変える' : '設定する'}</strong></summary>
        <ol className="small">
          <li>下の「サーバー用のファイル」を2つ、ダウンロードします。</li>
          <li>さくらのサーバーの「ファイルマネージャー」で、公開のフォルダ（www）の中に「buhilog-sync」というフォルダを作り、2つのファイルを入れます。</li>
          <li>そのフォルダのアドレス（例: https://○○.sakura.ne.jp/buhilog-sync/index.php）を、下に入れます。</li>
          <li>「接続テスト」でつながったら、「同期をオンにする」を押します。</li>
        </ol>
        <label className="field">サーバーのアドレス（https:// で始まるもの）
          <input aria-label="サーバーのアドレス" inputMode="url" placeholder="https://〇〇.sakura.ne.jp/buhilog-sync/index.php" value={url} onChange={(e) => setUrl(e.target.value)} disabled={on} />
        </label>
        <label className="field">合言葉（トークン）
          <div className="row">
            <input aria-label="合言葉" value={token} onChange={(e) => setToken(e.target.value)} disabled={on} className="grow" />
            {!on && <button type="button" onClick={() => setToken(newToken())}>新しく作る</button>}
          </div>
        </label>
        <label className="field">パスフレーズ（6文字以上。暗号化に使います。忘れるとデータを読めなくなるので、控えてください）
          <div className="row">
            <input aria-label="パスフレーズ" type={show ? 'text' : 'password'} value={pass} onChange={(e) => setPass(e.target.value)} disabled={on} className="grow" />
            <button type="button" onClick={() => setShow(!show)}>{show ? '隠す' : '見る'}</button>
          </div>
        </label>
        {!on && (
          <>
            <div className="row wrap">
              <button type="button" disabled={token.trim().length < 16} onClick={() => download('index.php', indexPhp)}>① index.php をダウンロード</button>
              <button type="button" disabled={token.trim().length < 16} onClick={() => download('config.php', configPhp(token.trim()))}>② config.php をダウンロード</button>
            </div>
            {token.trim().length < 16 && <p className="muted small">先に「新しく作る」で、合言葉を作ってください。</p>}
            <div className="row wrap">
              <button type="button" disabled={busy || !ready} onClick={() => void test()}>接続テスト</button>
              <button type="button" className="primary" disabled={busy || !ready} onClick={() => void turnOn()}>同期をオンにする</button>
            </div>
            <p className="muted small">2台目の端末では、1台目の「設定コード」を貼り付けると、入力の手間が省けます。</p>
            <label className="field">設定コードを貼り付ける（2台目の端末用）
              <div className="row"><input aria-label="設定コード" value={code} onChange={(e) => setCode(e.target.value)} className="grow" /><button type="button" onClick={useCode} disabled={!code.trim()}>入れる</button></div>
            </label>
          </>
        )}
        {on && (
          <div className="row wrap">
            <button type="button" className="primary" disabled={busy} onClick={() => void now()}>今すぐ同期</button>
            <button type="button" onClick={() => { void navigator.clipboard?.writeText(encodeCode({ url: cfg!.url, token: cfg!.token, passphrase: cfg!.passphrase })).then(() => setMsg('設定コードをコピーしました。ほかの端末で貼り付けてください（人に見せないでください）。')); }}>設定コードをコピー（ほかの端末用）</button>
            <button type="button" className="danger" disabled={busy} onClick={() => void turnOff()}>同期をやめる</button>
          </div>
        )}
      </details>
      {msg && <p role="status" className="ok">{msg}</p>}
      {err && <p role="alert" className="err">{err}</p>}
    </section>
  );
}
