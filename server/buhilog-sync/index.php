<?php
/**
 * ぶひろぐ 同期用の受付（さくらのレンタルサーバーなどに置く、PHPのファイル）。
 * 置くデータは、ぶひろぐの中で暗号化されたものだけです。この受付は、中身を読めません。
 * 決まり: docs/SYNC_SERVER.md
 */
declare(strict_types=1);

require __DIR__ . '/config.php'; // BUHILOG_TOKEN（合言葉）と BUHILOG_ALLOWED_ORIGIN（ぶひろぐのアドレス）を決めたファイル

const MAX_BYTES = 25 * 1024 * 1024;

function out(array $body, int $status = 200) {
    http_response_code($status);
    header('Content-Type: application/json; charset=utf-8');
    header('Cache-Control: no-store');
    echo json_encode($body, JSON_UNESCAPED_UNICODE | JSON_UNESCAPED_SLASHES);
    exit;
}

// ぶひろぐのアドレスからの呼び出しだけを許す（ブラウザの決まり: CORS）
$origin = $_SERVER['HTTP_ORIGIN'] ?? '';
if ($origin !== '' && $origin === BUHILOG_ALLOWED_ORIGIN) {
    header('Access-Control-Allow-Origin: ' . $origin);
    header('Vary: Origin');
    header('Access-Control-Allow-Methods: POST, OPTIONS');
    header('Access-Control-Allow-Headers: Content-Type');
    header('Access-Control-Max-Age: 86400');
}
if (($_SERVER['REQUEST_METHOD'] ?? '') === 'OPTIONS') { http_response_code(204); exit; }
if (($_SERVER['REQUEST_METHOD'] ?? '') !== 'POST') {
    // ブラウザで直接開いたとき用の、動作確認のメッセージ
    out(['ok' => true, 'service' => 'buhilog-sync', 'message' => '準備できています。ぶひろぐのアプリから使います。']);
}

$raw = file_get_contents('php://input', false, null, 0, MAX_BYTES + 1);
if ($raw === false || strlen($raw) > MAX_BYTES) out(['ok' => false, 'code' => 'too-large'], 413);
$req = json_decode($raw, true);
if (!is_array($req)) out(['ok' => false, 'code' => 'bad-request'], 400);

// 合言葉（トークン）の確認。まちがいは、少し待たせる（あてずっぽうを防ぐ）
$token = is_string($req['token'] ?? null) ? $req['token'] : '';
if (!hash_equals(BUHILOG_TOKEN, $token)) { usleep(400000); out(['ok' => false, 'code' => 'auth'], 200); }

$dir = __DIR__ . '/data';
if (!is_dir($dir)) {
    if (!@mkdir($dir, 0700, true) && !is_dir($dir)) out(['ok' => false, 'code' => 'server', 'message' => 'dataフォルダを作れません'], 500);
}
// dataフォルダの中は、外から直接開けないようにする
if (!is_file($dir . '/.htaccess')) @file_put_contents($dir . '/.htaccess', "Options -Indexes\n<IfModule mod_authz_core.c>\nRequire all denied\n</IfModule>\n<IfModule !mod_authz_core.c>\nOrder deny,allow\nDeny from all\n</IfModule>\n");
$store = $dir . '/store.json';
$lockFile = fopen($dir . '/lock', 'c');
if ($lockFile === false || !flock($lockFile, LOCK_EX)) out(['ok' => false, 'code' => 'server', 'message' => 'ロックできません'], 500);

$cur = ['version' => 0, 'envelope' => null];
if (is_file($store)) {
    $json = json_decode((string) file_get_contents($store), true);
    if (is_array($json) && isset($json['version'])) $cur = ['version' => (int) $json['version'], 'envelope' => $json['envelope'] ?? null];
}

$op = $req['op'] ?? '';
if ($op === 'ping') out(['ok' => true, 'version' => $cur['version']]);
if ($op === 'get') out(['ok' => true, 'version' => $cur['version'], 'envelope' => $cur['envelope']]);
if ($op === 'put') {
    $env = $req['envelope'] ?? null;
    $ver = $req['version'] ?? null;
    if (!is_array($env) || !is_int($ver)) out(['ok' => false, 'code' => 'bad-request'], 400);
    if ($ver !== $cur['version']) out(['ok' => false, 'code' => 'conflict', 'version' => $cur['version']]); // ほかの端末が先に書いた
    $next = ['version' => $cur['version'] + 1, 'envelope' => $env];
    $tmp = $dir . '/store.tmp';
    if (file_put_contents($tmp, json_encode($next, JSON_UNESCAPED_UNICODE | JSON_UNESCAPED_SLASHES)) === false) out(['ok' => false, 'code' => 'server', 'message' => '書き込めません'], 500);
    if (is_file($store)) @copy($store, $dir . '/store.prev.json'); // 1つ前の版を控えておく（万一のため）
    if (!@rename($tmp, $store)) out(['ok' => false, 'code' => 'server', 'message' => '保存できません'], 500);
    out(['ok' => true, 'version' => $next['version']]);
}
out(['ok' => false, 'code' => 'bad-op'], 400);
