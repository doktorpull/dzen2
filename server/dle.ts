import crypto from 'node:crypto';
import dns from 'node:dns/promises';
import net from 'node:net';
import JSZip from 'jszip';
import { db } from './db.ts';
import type { DleCategoryItem, DleConfigPublic } from './types.ts';
import { markdownToCleanHtml } from './validator.ts';

interface DleInternalConfig {
  enabled: boolean;
  site_url: string;
  endpoint_path: string;
  default_category: string;
  author: string;
  approve: number;
  allow_main: number;
  api_key: string;
  api_key_source: 'env' | 'db' | 'none';
}

function readSettingJson<T>(key: string, fallback: T): T {
  const row = db.prepare('SELECT value FROM settings WHERE key = ?').get(key) as { value: string } | undefined;
  if (!row) return fallback;
  try {
    return JSON.parse(row.value) as T;
  } catch {
    return fallback;
  }
}

function writeSettingJson(key: string, value: unknown): void {
  db.prepare('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(
    key,
    JSON.stringify(value),
  );
}

function maskSecret(secret: string): string {
  if (!secret) return '';
  if (secret.length <= 8) return '••••••••';
  return `${secret.slice(0, 4)}••••${secret.slice(-4)}`;
}

export function getDleInternalConfig(): DleInternalConfig {
  const envKey = (process.env.DLE_API_KEY || '').trim();
  const dbKey = String(readSettingJson<string>('dle_api_key', '')).trim();
  const apiKey = envKey || dbKey;
  const apiKeySource: 'env' | 'db' | 'none' = envKey ? 'env' : dbKey ? 'db' : 'none';

  return {
    enabled: Boolean(readSettingJson<boolean>('dle_enabled', false)),
    site_url: String(readSettingJson<string>('dle_site_url', 'https://simhost.org')).trim().replace(/\/+$/, '') || 'https://simhost.org',
    endpoint_path: String(
      readSettingJson<string>('dle_endpoint_path', '/engine/ajax/controller.php?mod=dzenaipublisher'),
    ).trim() || '/engine/ajax/controller.php?mod=dzenaipublisher',
    default_category: String(readSettingJson<string>('dle_default_category', '1')).trim() || '1',
    author: String(readSettingJson<string>('dle_author', 'admin')).trim() || 'admin',
    approve: Number(readSettingJson<number>('dle_approve', 1)) ? 1 : 0,
    allow_main: Number(readSettingJson<number>('dle_allow_main', 1)) ? 1 : 0,
    api_key: apiKey,
    api_key_source: apiKeySource,
  };
}

export function getDlePublicConfig(): DleConfigPublic {
  const cfg = getDleInternalConfig();
  return {
    enabled: cfg.enabled,
    site_url: cfg.site_url,
    endpoint_path: cfg.endpoint_path,
    default_category: cfg.default_category,
    author: cfg.author,
    approve: cfg.approve,
    allow_main: cfg.allow_main,
    api_key_configured: Boolean(cfg.api_key),
    api_key_source: cfg.api_key_source,
    api_key_masked: maskSecret(cfg.api_key),
  };
}

export function updateDleConfig(patch: {
  enabled?: boolean;
  site_url?: string;
  endpoint_path?: string;
  default_category?: string;
  author?: string;
  approve?: number | boolean;
  allow_main?: number | boolean;
  api_key?: string;
  generate_new_key?: boolean;
}): DleConfigPublic {
  const tx = db.transaction(() => {
    if (patch.enabled !== undefined) writeSettingJson('dle_enabled', Boolean(patch.enabled));
    if (patch.site_url !== undefined) {
      const cleaned = String(patch.site_url).trim().replace(/\/+$/, '');
      if (cleaned) writeSettingJson('dle_site_url', cleaned);
    }
    if (patch.endpoint_path !== undefined) {
      const cleanedPath = String(patch.endpoint_path).trim();
      if (cleanedPath) {
        writeSettingJson('dle_endpoint_path', cleanedPath.startsWith('/') ? cleanedPath : `/${cleanedPath}`);
      }
    }
    if (patch.default_category !== undefined) {
      const cleanCat = String(patch.default_category)
        .replace(/[^\d,]/g, '')
        .replace(/^,+|,+$/g, '');
      writeSettingJson('dle_default_category', cleanCat || '1');
    }
    if (patch.author !== undefined) {
      writeSettingJson('dle_author', String(patch.author).trim().slice(0, 60) || 'admin');
    }
    if (patch.approve !== undefined) writeSettingJson('dle_approve', patch.approve ? 1 : 0);
    if (patch.allow_main !== undefined) writeSettingJson('dle_allow_main', patch.allow_main ? 1 : 0);

    if (patch.generate_new_key) {
      const generated = `dzen_${crypto.randomBytes(24).toString('hex')}`;
      writeSettingJson('dle_api_key', generated);
    } else if (patch.api_key !== undefined) {
      const trimmed = String(patch.api_key).trim();
      if (trimmed) {
        writeSettingJson('dle_api_key', trimmed);
      }
    }
  });
  tx();
  return getDlePublicConfig();
}

function isBlockedIpv4(ip: string): boolean {
  const parts = ip.split('.').map(Number);
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return true;
  const [a, b] = parts;
  if (a === 0 || a === 10 || a === 127) return true;
  if (a === 169 && b === 254) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 100 && b >= 64 && b <= 127) return true;
  if (a >= 224) return true;
  return false;
}

function isBlockedIpAddress(ip: string): boolean {
  const normalized = ip.trim().toLowerCase();
  const ver = net.isIP(normalized);
  if (ver === 4) return isBlockedIpv4(normalized);
  if (ver === 6) {
    if (normalized === '::' || normalized === '::1') return true;
    if (normalized.startsWith('fe80:') || normalized.startsWith('fc') || normalized.startsWith('fd') || normalized.startsWith('ff')) {
      return true;
    }
    const mappedV4 = normalized.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/);
    if (mappedV4) return isBlockedIpv4(mappedV4[1]);
    return false;
  }
  return true;
}

export async function validateDleTargetUrl(rawUrl: string): Promise<URL> {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Error('Некорректный URL сайта DLE.');
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error('Разрешены только http:// и https:// адреса сайта DLE.');
  }
  if (parsed.username || parsed.password) {
    throw new Error('URL с логином или паролем запрещён.');
  }
  const host = parsed.hostname.toLowerCase();
  if (!host || host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local') || host.endsWith('.internal')) {
    throw new Error('Локальные адреса запрещены для интеграции DLE.');
  }
  if (net.isIP(host)) {
    if (isBlockedIpAddress(host)) {
      throw new Error('Приватные и локальные IP-адреса запрещены.');
    }
    return parsed;
  }
  let records: Array<{ address: string }>;
  try {
    records = await dns.lookup(host, { all: true });
  } catch {
    throw new Error(`Не удалось определить IP-адрес для домена ${host}.`);
  }
  if (!records.length || records.some((r) => isBlockedIpAddress(r.address))) {
    throw new Error('Домен DLE указывает на приватный или локальный адрес.');
  }
  return parsed;
}

function buildDleEndpointUrl(cfg: DleInternalConfig, actionQuery?: string): string {
  const base = cfg.site_url.replace(/\/+$/, '');
  const pathPart = cfg.endpoint_path.startsWith('/') ? cfg.endpoint_path : `/${cfg.endpoint_path}`;
  const url = new URL(`${base}${pathPart}`);
  if (actionQuery) {
    url.searchParams.set('action', actionQuery);
  }
  return url.toString();
}

export async function testDleConnection(): Promise<{
  ok: boolean;
  message: string;
  dle_version?: string;
  site_url?: string;
  categories?: DleCategoryItem[];
}> {
  const cfg = getDleInternalConfig();
  if (!cfg.api_key) {
    return {
      ok: false,
      message: 'Не задан секретный ключ плагина DLE (DLE_API_KEY). Нажмите «Сгенерировать ключ» или укажите его в настройках.',
    };
  }

  try {
    const endpoint = buildDleEndpointUrl(cfg, 'ping');
    const validated = await validateDleTargetUrl(endpoint);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 12000);
    let res: Response;
    try {
      res = await fetch(validated.toString(), {
        method: 'GET',
        signal: controller.signal,
        headers: {
          'X-Dzen-Api-Key': cfg.api_key,
          Authorization: `Bearer ${cfg.api_key}`,
          Accept: 'application/json',
          'User-Agent': 'DzenAIStudio-DLE17/1.0',
        },
      });
    } finally {
      clearTimeout(timer);
    }

    const rawText = await res.text();
    let data: { ok?: boolean; error?: string; dle_version?: string; site_url?: string; categories?: DleCategoryItem[] } = {};
    try {
      data = JSON.parse(rawText);
    } catch {
      return {
        ok: false,
        message: `Сайт ${cfg.site_url} вернул не-JSON ответ (HTTP ${res.status}). Проверьте, что плагин dzen-ai-publisher установлен в DLE 17.1.`,
      };
    }

    if (!res.ok || !data.ok) {
      return {
        ok: false,
        message: data.error || `Плагин DLE отклонил запрос (HTTP ${res.status}). Проверьте совпадение API-ключа.`,
      };
    }

    return {
      ok: true,
      message: `Подключение к ${data.site_url || cfg.site_url} успешно (DLE ${data.dle_version || '17.1'}).`,
      dle_version: data.dle_version,
      site_url: data.site_url,
      categories: Array.isArray(data.categories) ? data.categories : [],
    };
  } catch (err) {
    return {
      ok: false,
      message: err instanceof Error ? err.message : 'Ошибка соединения с сайтом DLE.',
    };
  }
}

export interface ParsedDleArticleData {
  title: string;
  metaTitle: string;
  shortStoryHtml: string;
  metaDescription: string;
  metaKeywords: string;
  fullStoryMarkdown: string;
}

function cleanSeoValue(raw: string): string {
  return raw
    .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
    .replace(/\*\*|__|`/g, '')
    .replace(/(^|[\s(])\*([^*\n]+)\*(?=[\s).,!?:;]|$)/g, '$1$2')
    .replace(/^["'«]+|["'»]+$/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

export function extractDleSeoAndBody(rawMarkdown: string): ParsedDleArticleData {
  const rawMd = (rawMarkdown || '').trim();
  const lines = rawMd.split(/\r?\n/);

  let seoTitle = '';
  let seoDescription = '';
  let seoKeywords = '';
  const keptLines: string[] = [];

  for (const line of lines) {
    const normalized = line
      .trim()
      .replace(/^[#>*\-\s]+/, '')
      .replace(/\*\*|__|`/g, '')
      .trim();

    const titleMatch = normalized.match(/^(?:seo[\s_-]*title|meta[\s_-]*title|заголовок\s+seo)\s*[:：]\s*(.+)$/i);
    if (titleMatch) {
      const val = cleanSeoValue(titleMatch[1]);
      if (val && !seoTitle) seoTitle = val;
      continue;
    }

    const descrMatch = normalized.match(/^(?:seo[\s_-]*description|seo[\s_-]*descr|meta[\s_-]*description|описание\s+seo)\s*[:：]\s*(.+)$/i);
    if (descrMatch) {
      const val = cleanSeoValue(descrMatch[1]);
      if (val && !seoDescription) seoDescription = val;
      continue;
    }

    const keyMatch = normalized.match(/^(?:seo[\s_-]*key(?:word)?s?|meta[\s_-]*keywords?|ключевые\s+слова(?:\s+seo)?)\s*[:：]\s*(.+)$/i);
    if (keyMatch) {
      const val = cleanSeoValue(keyMatch[1]);
      if (val) {
        seoKeywords = seoKeywords ? `${seoKeywords}, ${val}` : val;
      }
      continue;
    }

    keptLines.push(line);
  }

  // Убираем пустые строки и разделитель ---, оставшиеся после удаления SEO-шапки
  while (keptLines.length > 0 && (!keptLines[0].trim() || /^-{3,}$/.test(keptLines[0].trim()))) {
    keptLines.shift();
  }
  while (keptLines.length > 0 && (!keptLines[keptLines.length - 1].trim() || /^-{3,}$/.test(keptLines[keptLines.length - 1].trim()))) {
    keptLines.pop();
  }

  let bodyMd = keptLines.join('\n').trim() || rawMd;
  const bodyLines = bodyMd.split(/\r?\n/);
  let fallbackTitle = 'Новость';

  if (bodyLines[0]?.trim().match(/^#\s+/)) {
    fallbackTitle = bodyLines[0].replace(/^#\s+/, '').trim().slice(0, 190) || fallbackTitle;
    const withoutH1 = bodyLines.slice(1).join('\n').trim();
    if (withoutH1) {
      bodyMd = withoutH1;
    }
  } else {
    const first = bodyLines.find((l) => l.trim().length > 0)?.trim() || '';
    if (first) {
      fallbackTitle = first.replace(/[*_`#]/g, '').trim().slice(0, 160) || fallbackTitle;
    }
  }

  const finalTitle = (seoTitle || fallbackTitle).slice(0, 190);
  const finalMetaTitle = (seoTitle || finalTitle).slice(0, 190);

  // Если есть SEO Description — подставляем его и в Краткое описание (short_story), и в Метатег Description (descr)
  let shortStoryHtml = '';
  let metaDescription = '';
  if (seoDescription) {
    shortStoryHtml = markdownToCleanHtml(seoDescription, { blockSpacing: true });
    metaDescription = seoDescription.slice(0, 300);
  } else {
    const bodyParagraphs = bodyMd
      .split(/\n{2,}/)
      .map((p) => p.trim())
      .filter((p) => p && !p.startsWith('#') && !p.startsWith('```'));
    const shortMd = bodyParagraphs.slice(0, 2).join('\n\n') || bodyMd.slice(0, 600);
    shortStoryHtml = markdownToCleanHtml(shortMd, { blockSpacing: true });
    metaDescription = shortMd
      .replace(/[#*_`>\[\]()]/g, ' ')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 300);
  }

  return {
    title: finalTitle,
    metaTitle: finalMetaTitle,
    shortStoryHtml,
    metaDescription,
    metaKeywords: seoKeywords.slice(0, 500),
    fullStoryMarkdown: bodyMd,
  };
}

export async function publishMarkdownToDle(params: {
  markdown: string;
  htmlOverride?: string;
  category?: string;
  author?: string;
  approve?: number;
  allowMain?: number;
  sourceUrl?: string;
  tags?: string[];
}): Promise<{
  ok: boolean;
  postId: string;
  postUrl: string;
  title: string;
  error?: string;
}> {
  const cfg = getDleInternalConfig();
  if (!cfg.api_key) {
    return {
      ok: false,
      postId: '',
      postUrl: '',
      title: '',
      error: 'Не задан секретный ключ DLE (DLE_API_KEY).',
    };
  }

  const rawMd = (params.markdown || '').trim();
  if (!rawMd) {
    return { ok: false, postId: '', postUrl: '', title: '', error: 'Пустой текст статьи для публикации.' };
  }

  const parsed = extractDleSeoAndBody(rawMd);
  const title = parsed.title;
  const fullStoryHtml =
    (params.htmlOverride && params.htmlOverride.trim()) ||
    markdownToCleanHtml(parsed.fullStoryMarkdown, { blockSpacing: true });
  const finalKeywords = parsed.metaKeywords || (params.tags || []).join(', ');

  const category = (params.category || cfg.default_category || '1')
    .replace(/[^\d,]/g, '')
    .replace(/^,+|,+$/g, '') || '1';

  try {
    const endpoint = buildDleEndpointUrl(cfg, 'publish');
    const validated = await validateDleTargetUrl(endpoint);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 15000);

    let res: Response;
    try {
      res = await fetch(validated.toString(), {
        method: 'POST',
        signal: controller.signal,
        headers: {
          'Content-Type': 'application/json',
          'X-Dzen-Api-Key': cfg.api_key,
          Authorization: `Bearer ${cfg.api_key}`,
          Accept: 'application/json',
          'User-Agent': 'DzenAIStudio-DLE17/1.0',
        },
        body: JSON.stringify({
          title,
          short_story: parsed.shortStoryHtml,
          full_story: fullStoryHtml,
          category,
          tags: (params.tags || []).join(', '),
          metatitle: parsed.metaTitle,
          descr: parsed.metaDescription,
          keywords: finalKeywords,
          author: params.author || cfg.author || 'admin',
          approve: params.approve !== undefined ? (params.approve ? 1 : 0) : cfg.approve,
          allow_main: params.allowMain !== undefined ? (params.allowMain ? 1 : 0) : cfg.allow_main,
          source_url: params.sourceUrl || '',
        }),
      });
    } finally {
      clearTimeout(timer);
    }

    const rawText = await res.text();
    let data: { ok?: boolean; id?: number | string; url?: string; error?: string } = {};
    try {
      data = JSON.parse(rawText);
    } catch {
      return {
        ok: false,
        postId: '',
        postUrl: '',
        title,
        error: `Некорректный ответ DLE (HTTP ${res.status}): ${rawText.slice(0, 180)}`,
      };
    }

    if (!res.ok || !data.ok) {
      return {
        ok: false,
        postId: '',
        postUrl: '',
        title,
        error: data.error || `DLE отклонил публикацию (HTTP ${res.status}).`,
      };
    }

    return {
      ok: true,
      postId: String(data.id || ''),
      postUrl: String(data.url || `${cfg.site_url}/index.php?newsid=${data.id || ''}`),
      title,
    };
  } catch (err) {
    return {
      ok: false,
      postId: '',
      postUrl: '',
      title,
      error: err instanceof Error ? err.message : 'Сбой публикации в DLE 17.1.',
    };
  }
}

function escapePhpSingleQuote(val: string): string {
  return val.replace(/\\/g, '\\\\').replace(/'/g, "\\'");
}

export async function buildDle17PluginZipBuffer(): Promise<Buffer> {
  const cfg = getDleInternalConfig();
  const keyForPlugin = cfg.api_key || 'REPLACE_WITH_YOUR_DLE_API_KEY';

  const xmlManifest = `<?xml version="1.0" encoding="utf-8"?>
<dleplugin>
\t<name>Dzen AI Studio Publisher</name>
\t<description>Безопасный REST/AJAX-мост для автопубликации новостей и статей из AI-агентов Dzen AI Studio на DLE 17.1</description>
\t<icon></icon>
\t<version>1.0.0</version>
\t<dleversion>17.1</dleversion>
\t<versioncompare>greater</versioncompare>
\t<needplugin></needplugin>
\t<mnotice>0</mnotice>
\t<mysqlinstall><![CDATA[]]></mysqlinstall>
\t<mysqlupgrade><![CDATA[]]></mysqlupgrade>
\t<mysqlenable><![CDATA[]]></mysqlenable>
\t<mysqldisable><![CDATA[]]></mysqldisable>
\t<mysqldelete><![CDATA[]]></mysqldelete>
</dleplugin>
`;

  const phpEndpoint = `<?php
/*
=====================================================
 Dzen AI Studio Publisher for DataLife Engine 17.1
 Endpoint: /engine/ajax/controller.php?mod=dzenaipublisher
=====================================================
*/

if (!defined('DATALIFEENGINE')) {
    header('HTTP/1.1 403 Forbidden');
    die('Hacking attempt!');
}

header('Content-Type: application/json; charset=utf-8');

$DZEN_API_KEY = '${escapePhpSingleQuote(keyForPlugin)}';

function dzen_json_response($statusCode, $payload) {
    http_response_code($statusCode);
    echo json_encode($payload, JSON_UNESCAPED_UNICODE | JSON_UNESCAPED_SLASHES);
    exit;
}

function dzen_get_request_api_key() {
    if (!empty($_SERVER['HTTP_X_DZEN_API_KEY'])) {
        return trim($_SERVER['HTTP_X_DZEN_API_KEY']);
    }
    $auth = '';
    if (!empty($_SERVER['HTTP_AUTHORIZATION'])) {
        $auth = $_SERVER['HTTP_AUTHORIZATION'];
    } elseif (!empty($_SERVER['REDIRECT_HTTP_AUTHORIZATION'])) {
        $auth = $_SERVER['REDIRECT_HTTP_AUTHORIZATION'];
    }
    if (stripos($auth, 'Bearer ') === 0) {
        return trim(substr($auth, 7));
    }
    return '';
}

$providedKey = dzen_get_request_api_key();
if ($DZEN_API_KEY === '' || $DZEN_API_KEY === 'REPLACE_WITH_YOUR_DLE_API_KEY') {
    dzen_json_response(500, array('ok' => false, 'error' => 'API key is not configured in dzenaipublisher.php'));
}
if ($providedKey === '' || !hash_equals($DZEN_API_KEY, $providedKey)) {
    dzen_json_response(401, array('ok' => false, 'error' => 'Unauthorized: invalid DLE API key'));
}

$action = isset($_GET['action']) ? trim($_GET['action']) : 'publish';

if ($action === 'ping' || $_SERVER['REQUEST_METHOD'] === 'GET') {
    $cats = array();
    $catRes = $db->query("SELECT id, name, alt_name FROM " . PREFIX . "_category ORDER BY posi ASC, id ASC");
    while ($row = $db->get_row($catRes)) {
        $cats[] = array(
            'id' => (string)$row['id'],
            'name' => $row['name'],
            'alt_name' => $row['alt_name']
        );
    }
    dzen_json_response(200, array(
        'ok' => true,
        'dle_version' => isset($config['version_id']) ? $config['version_id'] : '17.1',
        'site_url' => rtrim($config['http_home_url'], '/'),
        'categories' => $cats
    ));
}

if ($_SERVER['REQUEST_METHOD'] !== 'POST') {
    dzen_json_response(405, array('ok' => false, 'error' => 'Method Not Allowed'));
}

$rawBody = file_get_contents('php://input');
$data = json_decode($rawBody, true);
if (!is_array($data)) {
    $data = $_POST;
}

$title = isset($data['title']) ? trim((string)$data['title']) : '';
$shortStory = isset($data['short_story']) ? trim((string)$data['short_story']) : '';
$fullStory = isset($data['full_story']) ? trim((string)$data['full_story']) : '';
$categoryRaw = isset($data['category']) ? trim((string)$data['category']) : '1';
$tagsRaw = isset($data['tags']) ? trim((string)$data['tags']) : '';
$metaTitle = isset($data['metatitle']) ? trim((string)$data['metatitle']) : $title;
$descr = isset($data['descr']) ? trim((string)$data['descr']) : '';
$keywords = isset($data['keywords']) ? trim((string)$data['keywords']) : $tagsRaw;
$authorName = isset($data['author']) ? trim((string)$data['author']) : 'admin';
$approve = isset($data['approve']) ? (intval($data['approve']) ? 1 : 0) : 1;
$allowMain = isset($data['allow_main']) ? (intval($data['allow_main']) ? 1 : 0) : 1;

if ($title === '' || ($shortStory === '' && $fullStory === '')) {
    dzen_json_response(400, array('ok' => false, 'error' => 'title and story body are required'));
}
if ($shortStory === '') {
    $shortStory = $fullStory;
}

// Проверяем и нормализуем категории
$catParts = array_filter(array_map('intval', explode(',', $categoryRaw)), function ($v) { return $v > 0; });
if (empty($catParts)) {
    $catParts = array(1);
}
$categoryList = implode(',', array_unique($catParts));

// Ищем ID автора в dle_users
$safeAuthor = $db->safesql($authorName);
$userRow = $db->super_query("SELECT user_id, name FROM " . PREFIX . "_users WHERE name = '{$safeAuthor}' LIMIT 1");
if (!$userRow) {
    $userRow = $db->super_query("SELECT user_id, name FROM " . PREFIX . "_users ORDER BY user_id ASC LIMIT 1");
}
$userId = $userRow ? intval($userRow['user_id']) : 1;
$finalAuthor = $userRow ? $userRow['name'] : $authorName;

// Транслитерация ЧПУ alt_name через нативную функцию DLE
if (function_exists('totranslit')) {
    $altName = totranslit(stripslashes($title), true, false);
} else {
    $altName = preg_replace('/[^a-z0-9-]+/i', '-', strtolower($title));
}
$altName = trim((string)$altName, '-');
if ($altName === '') {
    $altName = 'news-' . time();
}
$altName = substr($altName, 0, 170);

$thistime = date('Y-m-d H:i:s', time());
$symbol = '';
if (function_exists('dle_substr')) {
    $symbol = dle_substr($title, 0, 1, $config['charset']);
}

$sqlTitle = $db->safesql($title);
$sqlShort = $db->safesql($shortStory);
$sqlFull = $db->safesql($fullStory);
$sqlMeta = $db->safesql($metaTitle);
$sqlDescr = $db->safesql(mb_substr($descr, 0, 300, 'UTF-8'));
$sqlKeywords = $db->safesql($keywords);
$sqlTags = $db->safesql($tagsRaw);
$sqlAlt = $db->safesql($altName);
$sqlCat = $db->safesql($categoryList);
$sqlAuthor = $db->safesql($finalAuthor);
$sqlSymbol = $db->safesql($symbol);

$db->query("INSERT INTO " . PREFIX . "_post
    (date, autor, short_story, full_story, xfields, title, descr, keywords, category, alt_name, comm_num, allow_comm, allow_main, approve, fixed, allow_br, symbol, tags, metatitle)
    VALUES
    ('{$thistime}', '{$sqlAuthor}', '{$sqlShort}', '{$sqlFull}', '', '{$sqlTitle}', '{$sqlDescr}', '{$sqlKeywords}', '{$sqlCat}', '{$sqlAlt}', 0, 1, '{$allowMain}', '{$approve}', 0, 0, '{$sqlSymbol}', '{$sqlTags}', '{$sqlMeta}')");

$newsId = intval($db->insert_id());
if ($newsId <= 0) {
    dzen_json_response(500, array('ok' => false, 'error' => 'Failed to insert into dle_post'));
}

$db->query("INSERT INTO " . PREFIX . "_post_extras (news_id, allow_rate, user_id) VALUES ('{$newsId}', 1, '{$userId}')");

foreach (array_unique($catParts) as $catId) {
    $catIdInt = intval($catId);
    $db->query("INSERT INTO " . PREFIX . "_post_extras_cats (news_id, cat_id) VALUES ('{$newsId}', '{$catIdInt}')");
}

if ($tagsRaw !== '') {
    $tagList = array_unique(array_filter(array_map('trim', explode(',', $tagsRaw))));
    foreach ($tagList as $tagItem) {
        if ($tagItem !== '') {
            $sqlTag = $db->safesql($tagItem);
            $db->query("INSERT INTO " . PREFIX . "_tags (news_id, tag) VALUES ('{$newsId}', '{$sqlTag}')");
        }
    }
}

if ($userId > 0) {
    $db->query("UPDATE " . PREFIX . "_users SET news_num = news_num + 1 WHERE user_id = '{$userId}'");
}

if (function_exists('clear_cache')) {
    clear_cache();
}

$homeUrl = rtrim($config['http_home_url'], '/');
$postUrl = $homeUrl . '/index.php?newsid=' . $newsId;
if (!empty($config['allow_alt_url'])) {
    $firstCatId = intval($catParts[0]);
    $catInfo = $db->super_query("SELECT alt_name FROM " . PREFIX . "_category WHERE id = '{$firstCatId}' LIMIT 1");
    if ($catInfo && !empty($catInfo['alt_name'])) {
        $postUrl = $homeUrl . '/' . $catInfo['alt_name'] . '/' . $newsId . '-' . $altName . '.html';
    } else {
        $postUrl = $homeUrl . '/' . $newsId . '-' . $altName . '.html';
    }
}

dzen_json_response(200, array(
    'ok' => true,
    'id' => $newsId,
    'url' => $postUrl,
    'alt_name' => $altName
));
`;

  const readmeTxt = `Установка плагина Dzen AI Studio Publisher на DLE 17.1 (${cfg.site_url})
===========================================================================

1. В админ-панели DLE 17.1 перейдите:
   Утилиты -> Управление плагинами -> Загрузить плагин.
2. Загрузите этот ZIP-архив целиком (он автоматически установит XML-манифест
   и скопирует файл engine/ajax/dzenaipublisher.php).
   * Если на сервере отключена распаковка файлов плагином, вручную скопируйте
     файл upload/engine/ajax/dzenaipublisher.php в папку /engine/ajax/ на хостинге.
3. Ключ авторизации ($DZEN_API_KEY) в файле dzenaipublisher.php должен совпадать
   с ключом в настройках DLE в Dzen AI Studio (или переменной DLE_API_KEY).
   ${cfg.api_key ? 'Текущий настроенный ключ уже автоматически вшит в PHP-файл этого архива.' : 'Внимание: сначала сгенерируйте ключ в Dzen AI Studio и скачайте архив заново (либо впишите ключ вручную в dzenaipublisher.php).'}
4. Нажмите «Проверить подключение» в разделе AI агенты -> Задания и автопостинг.
`;

  const zip = new JSZip();
  zip.file('dzen-ai-publisher.xml', xmlManifest);
  zip.file('upload/engine/ajax/dzenaipublisher.php', phpEndpoint);
  zip.file('README_SIMHOST_DLE17.txt', readmeTxt);

  return zip.generateAsync({ type: 'nodebuffer' });
}
