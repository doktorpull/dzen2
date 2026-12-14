import dns from 'node:dns/promises';
import net from 'node:net';
import { XMLParser } from 'fast-xml-parser';
import { db, getSettings } from './db.ts';
import { publishMarkdownToDle } from './dle.ts';
import { evaluateAndSave } from './pipeline.ts';
import {
  fetchOllamaModels,
  fetchWormsoftLimits,
  fetchWormsoftModels,
  generateText,
  getProviderStatuses,
  isRecoverableLimitError,
  isTextProviderConfigured,
} from './providers.ts';
import type {
  AiAgent,
  AiAgentFile,
  AiAgentRun,
  AiAgentTask,
  Article,
  AvailableModelGroup,
  ExtractedUrlPreview,
  Niche,
  RagSample,
  RssFeedItem,
  TextProviderId,
} from './types.ts';
import { BANNED_CLICHES, markdownToCleanHtml } from './validator.ts';

export const MAX_AGENT_FILES = 12;
export const MAX_AGENT_FILE_CHARS = 150000;
export const MAX_COMBINED_INSTRUCTION_CHARS = 60000;
const MAX_URL_FETCH_BYTES = 1_500_000;
const MAX_EXTRACTED_CHARS_PER_URL = 8000;

const PROVIDER_MODEL_PRESETS: Record<TextProviderId, string[]> = {
  wormsoft: [
    'deepseek-ai/deepseek-v4-flash',
    'openai/gpt-6-luna',
    'anthropic/claude-haiku-5.5',
    'anthropic/claude-sonnet-5',
    'xiaomi/mimo-v2.6-flash',
    'qwen/qwen3.6:35b-a3b',
  ],
  gemini: ['gemini-4-hydrogen', 'gemini-3.1-flash-lite', 'gemini-4-argon'],
  zai: ['glm-4.5', 'glm-4.5-air', 'glm-4.5-flash', 'glm-4-plus'],
  ollama: ['qwen2.5:14b', 'llama3.3', 'gemma3:12b', 'deepseek-r1:14b'],
  openrouter: ['openai/gpt-4o-mini', 'anthropic/claude-3.5-sonnet', 'deepseek/deepseek-chat', 'google/gemini-2.5-flash'],
  deepseek: ['deepseek-chat', 'deepseek-reasoner'],
  openai: ['gpt-4o', 'gpt-4o-mini', 'gpt-4.1'],
  groq: ['llama-3.3-70b-versatile', 'qwen-qwq-32b', 'mixtral-8x7b-32768'],
  qwen: ['qwen-plus', 'qwen-max', 'qwen-turbo'],
  mistral: ['mistral-large-latest', 'mistral-small-latest'],
  xai: ['grok-3-mini', 'grok-3'],
  together: ['meta-llama/Llama-3.3-70B-Instruct-Turbo', 'Qwen/Qwen2.5-72B-Instruct-Turbo'],
  anthropic: ['claude-3-5-sonnet-latest', 'claude-3-7-sonnet-latest'],
  yandex: ['yandexgpt/latest', 'yandexgpt-lite/latest'],
  custom_openai: ['gpt-4o-mini', 'gpt-4o'],
};

export async function getAvailableProviderModels(): Promise<{
  groups: AvailableModelGroup[];
  defaultProvider: TextProviderId;
  defaultModel: string;
}> {
  const settings = getSettings();
  const configuredProviders = getProviderStatuses().filter((p) => p.kind === 'text' && p.configured);

  const hasWormsoft = configuredProviders.some((p) => p.id === 'wormsoft');
  const hasOllama = configuredProviders.some((p) => p.id === 'ollama');

  const [wsResult, ollamaResult] = await Promise.allSettled([
    hasWormsoft ? fetchWormsoftModels() : Promise.resolve({ models: [] as string[] }),
    hasOllama ? fetchOllamaModels(settings.ollama_base_url) : Promise.resolve({ models: [] as string[] }),
  ]);

  const wsLive =
    wsResult.status === 'fulfilled'
      ? wsResult.value.models
          .map((m) => (typeof m === 'string' ? m : m?.id || ''))
          .filter(Boolean)
      : [];
  const ollamaLive = ollamaResult.status === 'fulfilled' ? ollamaResult.value.models : [];

  const groups: AvailableModelGroup[] = configuredProviders.map((prov) => {
    const id = prov.id as TextProviderId;
    const preset = PROVIDER_MODEL_PRESETS[id] || [prov.defaultModel];
    let models = [...preset];
    let live = false;

    if (id === 'wormsoft' && wsLive.length > 0) {
      models = Array.from(new Set([...preset, ...wsLive]));
      live = true;
    } else if (id === 'ollama' && ollamaLive.length > 0) {
      models = Array.from(new Set([...ollamaLive, ...preset]));
      live = true;
    } else if (id === 'custom_openai' && settings.custom_openai_model) {
      models = Array.from(new Set([settings.custom_openai_model, ...preset]));
    }

    if (id === settings.text_provider && settings.text_model && !models.includes(settings.text_model)) {
      models.unshift(settings.text_model);
    }

    return {
      provider_id: id,
      provider_name: prov.name,
      default_model: id === settings.text_provider ? settings.text_model || prov.defaultModel : prov.defaultModel,
      note: prov.note,
      models,
      live,
    };
  });

  return {
    groups,
    defaultProvider: settings.text_provider,
    defaultModel: settings.text_model,
  };
}

export function listAgentsWithFiles(): AiAgent[] {
  const agents = db.prepare('SELECT * FROM ai_agents ORDER BY updated_at DESC, id DESC').all() as AiAgent[];
  const allFiles = db
    .prepare('SELECT * FROM ai_agent_files ORDER BY sort_order ASC, id ASC')
    .all() as AiAgentFile[];

  const filesByAgent = new Map<number, AiAgentFile[]>();
  for (const f of allFiles) {
    const arr = filesByAgent.get(f.agent_id) || [];
    arr.push(f);
    filesByAgent.set(f.agent_id, arr);
  }

  const taskCounts = db
    .prepare(
      `SELECT agent_id,
              SUM(CASE WHEN status IN ('pending', 'paused_limit') THEN 1 ELSE 0 END) as pending_cnt,
              SUM(CASE WHEN status = 'running' THEN 1 ELSE 0 END) as running_cnt
       FROM ai_agent_tasks
       GROUP BY agent_id`,
    )
    .all() as Array<{ agent_id: number; pending_cnt: number; running_cnt: number }>;

  const taskCountMap = new Map(taskCounts.map((r) => [r.agent_id, r]));

  return agents.map((agent) => {
    const files = filesByAgent.get(agent.id) || [];
    const activeFiles = files.filter((f) => f.is_enabled === 1);
    const totalChars =
      (agent.system_instruction?.length || 0) + activeFiles.reduce((sum, f) => sum + (f.char_count || f.content.length), 0);
    const counts = taskCountMap.get(agent.id);
    return {
      ...agent,
      files,
      files_count: files.length,
      active_files_count: activeFiles.length,
      total_instruction_chars: totalChars,
      pending_tasks_count: Number(counts?.pending_cnt || 0),
      running_tasks_count: Number(counts?.running_cnt || 0),
    };
  });
}

export function getAgentWithFiles(agentId: number): AiAgent | null {
  const agent = db.prepare('SELECT * FROM ai_agents WHERE id = ?').get(agentId) as AiAgent | undefined;
  if (!agent) return null;
  const files = db
    .prepare('SELECT * FROM ai_agent_files WHERE agent_id = ? ORDER BY sort_order ASC, id ASC')
    .all(agentId) as AiAgentFile[];
  const activeFiles = files.filter((f) => f.is_enabled === 1);
  const totalChars =
    (agent.system_instruction?.length || 0) + activeFiles.reduce((sum, f) => sum + (f.char_count || f.content.length), 0);
  return {
    ...agent,
    files,
    files_count: files.length,
    active_files_count: activeFiles.length,
    total_instruction_chars: totalChars,
  };
}

export function buildAgentInstructionBlock(
  agentId: number,
  maxChars = MAX_COMBINED_INSTRUCTION_CHARS,
): {
  agent: AiAgent;
  combinedInstruction: string;
  totalChars: number;
  truncated: boolean;
} | null {
  const agent = getAgentWithFiles(agentId);
  if (!agent) return null;

  const parts: string[] = [];
  parts.push(`РОЛЬ И ПРАВИЛА AI-АГЕНТА «${agent.name}»:`);
  if (agent.description.trim()) {
    parts.push(`Специализация: ${agent.description.trim()}`);
  }
  if (agent.system_instruction.trim()) {
    parts.push(agent.system_instruction.trim());
  }

  const activeFiles = (agent.files || []).filter((f) => f.is_enabled === 1 && f.content.trim());
  for (const file of activeFiles) {
    parts.push(`--- База инструкций (.md): ${file.filename} ---\n${file.content.trim()}`);
  }

  const fullText = parts.join('\n\n');
  const truncated = fullText.length > maxChars;
  const combinedInstruction = truncated ? `${fullText.slice(0, maxChars)}\n\n[Инструкции сокращены до лимита контекста]` : fullText;

  return {
    agent,
    combinedInstruction,
    totalChars: fullText.length,
    truncated,
  };
}

// ------------------------------------------------------------------
// Безопасное извлечение URL и очистка веб-страниц (SSRF-защита)
// ------------------------------------------------------------------
export function extractUrlsFromText(text: string): string[] {
  const matches = text.match(/https?:\/\/[^\s<>"'`]+/gi) || [];
  const cleaned: string[] = [];
  const seen = new Set<string>();
  for (const raw of matches) {
    const trimmed = raw.replace(/[.,;!?)\]}»"']+$/g, '');
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    cleaned.push(trimmed);
    if (cleaned.length >= 3) break;
  }
  return cleaned;
}

function isBlockedIpv4(ip: string): boolean {
  const parts = ip.split('.').map(Number);
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return true;
  const [a, b] = parts;
  if (a === 0) return true; // 0.0.0.0/8
  if (a === 10) return true; // 10.0.0.0/8
  if (a === 127) return true; // 127.0.0.0/8 loopback
  if (a === 169 && b === 254) return true; // 169.254.0.0/16 link-local & metadata
  if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12
  if (a === 192 && b === 168) return true; // 192.168.0.0/16
  if (a === 100 && b >= 64 && b <= 127) return true; // 100.64.0.0/10 CGNAT
  if (a >= 224) return true; // multicast / reserved
  return false;
}

function isBlockedIpAddress(ip: string): boolean {
  const normalized = ip.trim().toLowerCase();
  const ver = net.isIP(normalized);
  if (ver === 4) {
    return isBlockedIpv4(normalized);
  }
  if (ver === 6) {
    if (normalized === '::' || normalized === '::1') return true;
    if (normalized.startsWith('fe80:') || normalized.startsWith('fc') || normalized.startsWith('fd') || normalized.startsWith('ff')) {
      return true;
    }
    const mappedV4 = normalized.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/);
    if (mappedV4) {
      return isBlockedIpv4(mappedV4[1]);
    }
    return false;
  }
  return true;
}

async function validateExternalUrl(rawUrl: string): Promise<URL> {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Error('Некорректный формат ссылки.');
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error('Поддерживаются только http:// и https:// ссылки.');
  }
  if (parsed.username || parsed.password) {
    throw new Error('Ссылки с логином или паролем запрещены.');
  }

  const host = parsed.hostname.toLowerCase();
  if (
    !host ||
    host === 'localhost' ||
    host.endsWith('.localhost') ||
    host.endsWith('.local') ||
    host.endsWith('.internal') ||
    host.endsWith('.arpa')
  ) {
    throw new Error('Локальные и внутренние адреса запрещены.');
  }

  if (net.isIP(host)) {
    if (isBlockedIpAddress(host)) {
      throw new Error('Доступ к локальным или приватным IP-адресам запрещён.');
    }
    return parsed;
  }

  let records: Array<{ address: string; family: number }>;
  try {
    records = await dns.lookup(host, { all: true });
  } catch {
    throw new Error(`Не удалось определить адрес домена ${host}.`);
  }
  if (!records.length || records.some((rec) => isBlockedIpAddress(rec.address))) {
    throw new Error('Домен указывает на локальный или приватный IP-адрес.');
  }
  return parsed;
}

function decodeHtmlEntities(str: string): string {
  return str
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&mdash;/gi, '—')
    .replace(/&ndash;/gi, '–')
    .replace(/&laquo;/gi, '«')
    .replace(/&raquo;/gi, '»')
    .replace(/&#(\d+);/g, (_m, dec) => {
      const code = Number(dec);
      return Number.isFinite(code) && code > 0 && code < 1114111 ? String.fromCodePoint(code) : '';
    });
}

function extractReadableTextFromHtml(html: string): { title: string; description: string; text: string } {
  const titleMatch = html.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
  const title = titleMatch ? decodeHtmlEntities(titleMatch[1].replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim()) : '';

  const descMatch =
    html.match(/<meta[^>]+name=["']description["'][^>]+content=["']([\s\S]*?)["'][^>]*>/i) ||
    html.match(/<meta[^>]+content=["']([\s\S]*?)["'][^>]+name=["']description["'][^>]*>/i) ||
    html.match(/<meta[^>]+property=["']og:description["'][^>]+content=["']([\s\S]*?)["'][^>]*>/i);
  const description = descMatch ? decodeHtmlEntities(descMatch[1].replace(/\s+/g, ' ').trim()) : '';

  const mainCandidate =
    html.match(/<article[^>]*>([\s\S]*?)<\/article>/i)?.[1] ||
    html.match(/<main[^>]*>([\s\S]*?)<\/main>/i)?.[1] ||
    html.match(/<body[^>]*>([\s\S]*?)<\/body>/i)?.[1] ||
    html;

  const stripped = mainCandidate
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<noscript[\s\S]*?<\/noscript>/gi, ' ')
    .replace(/<svg[\s\S]*?<\/svg>/gi, ' ')
    .replace(/<(nav|header|footer|aside|form)[^>]*>[\s\S]*?<\/\1>/gi, ' ')
    .replace(/<\/(p|div|h1|h2|h3|h4|h5|h6|li|tr|section|blockquote|br)\s*>/gi, '\n')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<[^>]+>/g, ' ');

  const cleanedLines = decodeHtmlEntities(stripped)
    .split('\n')
    .map((line) => line.replace(/[ \t]+/g, ' ').trim())
    .filter((line) => line.length >= 25 || /^[А-ЯA-Z0-9#«—-]/.test(line))
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();

  return {
    title,
    description,
    text: cleanedLines.slice(0, MAX_EXTRACTED_CHARS_PER_URL),
  };
}

export async function fetchSafeUrlContent(rawUrl: string): Promise<ExtractedUrlPreview> {
  try {
    let currentUrl = await validateExternalUrl(rawUrl);
    let response: Response | null = null;

    for (let hop = 0; hop < 4; hop++) {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 9000);
      try {
        response = await fetch(currentUrl.toString(), {
          method: 'GET',
          redirect: 'manual',
          signal: controller.signal,
          headers: {
            'User-Agent': 'Mozilla/5.0 (compatible; DzenAIStudio/1.0)',
            Accept: 'text/html,application/xhtml+xml,text/plain,text/markdown;q=0.9,*/*;q=0.5',
            'Accept-Language': 'ru-RU,ru;q=0.9,en;q=0.8',
          },
        });
      } finally {
        clearTimeout(timer);
      }

      if (response.status >= 300 && response.status < 400) {
        const location = response.headers.get('location');
        if (!location) break;
        const nextUrl = new URL(location, currentUrl).toString();
        currentUrl = await validateExternalUrl(nextUrl);
        continue;
      }
      break;
    }

    if (!response) {
      return { url: rawUrl, ok: false, title: '', excerpt: '', char_count: 0, error: 'Не удалось получить ответ от сайта.' };
    }
    if (!response.ok) {
      return {
        url: rawUrl,
        ok: false,
        title: '',
        excerpt: '',
        char_count: 0,
        error: `Сайт вернул статус ${response.status}`,
      };
    }

    const contentType = (response.headers.get('content-type') || '').toLowerCase();
    if (
      contentType &&
      !contentType.includes('text/') &&
      !contentType.includes('xhtml') &&
      !contentType.includes('xml') &&
      !contentType.includes('json')
    ) {
      return {
        url: rawUrl,
        ok: false,
        title: '',
        excerpt: '',
        char_count: 0,
        error: `Неподдерживаемый тип контента (${contentType.split(';')[0]})`,
      };
    }

    const reader = response.body?.getReader();
    let rawBody = '';
    if (reader) {
      const decoder = new TextDecoder('utf-8', { fatal: false });
      let received = 0;
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        received += value.byteLength;
        rawBody += decoder.decode(value, { stream: true });
        if (received >= MAX_URL_FETCH_BYTES) {
          await reader.cancel().catch(() => undefined);
          break;
        }
      }
      rawBody += decoder.decode();
    } else {
      rawBody = (await response.text()).slice(0, MAX_URL_FETCH_BYTES);
    }

    if (contentType.includes('text/plain') || contentType.includes('text/markdown')) {
      const text = rawBody.trim().slice(0, MAX_EXTRACTED_CHARS_PER_URL);
      return {
        url: currentUrl.toString(),
        ok: Boolean(text),
        title: currentUrl.hostname,
        excerpt: text,
        char_count: text.length,
        error: text ? undefined : 'Страница не содержит текста.',
      };
    }

    const extracted = extractReadableTextFromHtml(rawBody);
    const combinedExcerpt = [extracted.description, extracted.text].filter(Boolean).join('\n\n').slice(0, MAX_EXTRACTED_CHARS_PER_URL);
    if (!combinedExcerpt) {
      return {
        url: currentUrl.toString(),
        ok: false,
        title: extracted.title,
        excerpt: '',
        char_count: 0,
        error: 'Не удалось извлечь текст со страницы (возможно, сайт требует JS или защищён от ботов).',
      };
    }

    return {
      url: currentUrl.toString(),
      ok: true,
      title: extracted.title || currentUrl.hostname,
      excerpt: combinedExcerpt,
      char_count: combinedExcerpt.length,
    };
  } catch (err) {
    return {
      url: rawUrl,
      ok: false,
      title: '',
      excerpt: '',
      char_count: 0,
      error: err instanceof Error ? err.message : 'Ошибка загрузки страницы.',
    };
  }
}

export async function publishAgentRunToDle(
  agentId: number,
  runId: number,
  categoryOverride?: string,
): Promise<AiAgentRun> {
  const run = db
    .prepare('SELECT * FROM ai_agent_runs WHERE id = ? AND agent_id = ?')
    .get(runId, agentId) as AiAgentRun | undefined;
  if (!run) {
    throw new Error('Запуск агента не найден.');
  }

  const res = await publishMarkdownToDle({
    markdown: run.output_markdown,
    htmlOverride: run.output_html || markdownToCleanHtml(run.output_markdown),
    category: categoryOverride,
    sourceUrl: run.rss_item_url || '',
  });

  if (res.ok) {
    db.prepare(
      `UPDATE ai_agent_runs
       SET dle_status = 'published', dle_post_id = ?, dle_post_url = ?, dle_error = ''
       WHERE id = ?`,
    ).run(res.postId, res.postUrl, runId);
  } else {
    db.prepare(
      `UPDATE ai_agent_runs
       SET dle_status = 'failed', dle_error = ?
       WHERE id = ?`,
    ).run(res.error || 'Ошибка публикации в DLE', runId);
  }

  return db
    .prepare(
      `SELECT r.*, n.name as niche_name
       FROM ai_agent_runs r
       LEFT JOIN niches n ON n.id = r.niche_id
       WHERE r.id = ?`,
    )
    .get(runId) as AiAgentRun;
}

export async function runAgentSandbox(
  agentId: number,
  payload: {
    input_text: string;
    niche_id?: number | null;
    target_char_count?: number;
    task_id?: number | null;
    rss_item_url?: string;
    pre_extracted_urls?: ExtractedUrlPreview[];
    auto_publish_dle?: boolean;
    dle_category?: string;
  },
): Promise<{ run: AiAgentRun; extractedUrls: ExtractedUrlPreview[] }> {
  const assembled = buildAgentInstructionBlock(agentId);
  if (!assembled) {
    throw new Error('AI-агент не найден.');
  }

  const inputText = (payload.input_text || '').trim();
  if (!inputText) {
    throw new Error('Введите ссылку, инфоповод или текст для написания статьи.');
  }

  const settings = getSettings();
  const agent = assembled.agent;
  const targetChars = Math.min(12000, Math.max(1200, Number(payload.target_char_count || settings.target_char_count || 4500)));

  let extractedUrls: ExtractedUrlPreview[] = [];
  if (payload.pre_extracted_urls) {
    extractedUrls = payload.pre_extracted_urls;
  } else {
    const urls = extractUrlsFromText(inputText);
    extractedUrls = urls.length > 0 ? await Promise.all(urls.map((u) => fetchSafeUrlContent(u))) : [];
  }

  const niche = payload.niche_id
    ? (db.prepare('SELECT * FROM niches WHERE id = ?').get(Number(payload.niche_id)) as Niche | undefined)
    : undefined;
  const ragSample = niche
    ? (db.prepare('SELECT * FROM rag_samples WHERE niche_id = ? ORDER BY id DESC LIMIT 1').get(niche.id) as RagSample | undefined)
    : undefined;

  const urlContextBlocks = extractedUrls
    .filter((item) => item.ok && item.excerpt)
    .map(
      (item, idx) =>
        `[ИСТОЧНИК ПО ССЫЛКЕ ${idx + 1}: ${item.url}]\nЗаголовок страницы: ${item.title}\nИзвлечённый текст:\n${item.excerpt}`,
    )
    .join('\n\n');

  const failedUrlsNote = extractedUrls
    .filter((item) => !item.ok)
    .map((item) => `• ${item.url} — не удалось загрузить (${item.error || 'ошибка доступа'})`)
    .join('\n');

  const nicheBlock = niche
    ? `\nЦелевая ниша: «${niche.name}» (тон: ${niche.default_tone}).${
        ragSample ? `\nСтилевой ориентир ниши (только ритм, НЕ копировать факты):\n${ragSample.content.slice(0, 500)}` : ''
      }`
    : '';

  const humanizerNote = settings.humanizer_enabled
    ? `\n- Живой человеческий стиль, без канцелярита и штампов (${BANNED_CLICHES.slice(0, 12).join(', ')}).`
    : '';

  const systemInstruction = `${assembled.combinedInstruction}

ОБЩИЕ ТРЕБОВАНИЯ К РЕЗУЛЬТАТУ:
- Напиши готовую статью для публикации в формате чистого Markdown: начни с заголовка \`# Заголовок\`, используй подзаголовки \`##\`, абзацы, списки \`-\` или \`1.\`, цитаты \`>\`, выделение \`**жирным**\` и \`*курсивом*\`.
- Не пиши служебные комментарии вроде «Вот ваша статья:».
- Ориентировочный объём текста: ~${targetChars} знаков с пробелами.
- Если дан URL-источник или новостной инфоповод — переработай факты, цифры и суть в оригинальный авторский материал, не копируя исходник дословно.${humanizerNote}`;

  const prompt = `ЗАДАНИЕ / МАТЕРИАЛ ОТ ПОЛЬЗОВАТЕЛЯ:
${inputText}
${urlContextBlocks ? `\n\nДАННЫЕ, ИЗВЛЕЧЁННЫЕ ПО ССЫЛКАМ:\n${urlContextBlocks}` : ''}
${failedUrlsNote ? `\n\nПРЕДУПРЕЖДЕНИЕ ПО ССЫЛКАМ (опирайся только на переданный текст):\n${failedUrlsNote}` : ''}
${nicheBlock}

Напиши готовую статью строго следуя инструкциям агента и загруженным .md-регламентам.`;

  let providerOverride: TextProviderId | undefined;
  let modelOverride: string | undefined;

  if (agent.provider_id && isTextProviderConfigured(agent.provider_id)) {
    providerOverride = agent.provider_id;
    modelOverride = agent.model_id?.trim() || undefined;
  } else if (!agent.provider_id && agent.model_id?.trim()) {
    modelOverride = agent.model_id.trim();
  }

  const startedAt = Date.now();
  const gen = await generateText(settings, {
    systemInstruction,
    prompt,
    providerOverride,
    modelOverride,
    temperature: Number.isFinite(agent.temperature) ? agent.temperature : 0.7,
  });
  const durationMs = Date.now() - startedAt;
  const outputHtml = markdownToCleanHtml(gen.text);

  const info = db
    .prepare(
      `INSERT INTO ai_agent_runs (agent_id, task_id, niche_id, input_text, extracted_urls_json, output_markdown, output_html, rss_item_url, provider_used, tokens_used, duration_ms)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      agentId,
      payload.task_id ?? null,
      niche ? niche.id : null,
      inputText,
      JSON.stringify(extractedUrls),
      gen.text,
      outputHtml,
      payload.rss_item_url || '',
      gen.providerUsed,
      gen.tokensUsed,
      durationMs,
    );

  const runId = Number(info.lastInsertRowid);
  if (payload.auto_publish_dle) {
    await publishAgentRunToDle(agentId, runId, payload.dle_category);
  }

  const run = db
    .prepare(
      `SELECT r.*, n.name as niche_name
       FROM ai_agent_runs r
       LEFT JOIN niches n ON n.id = r.niche_id
       WHERE r.id = ?`,
    )
    .get(runId) as AiAgentRun;

  return { run, extractedUrls };
}

export async function promoteRunToPipeline(
  agentId: number,
  runId: number,
  nicheId?: number | null,
): Promise<Article> {
  const run = db
    .prepare('SELECT * FROM ai_agent_runs WHERE id = ? AND agent_id = ?')
    .get(runId, agentId) as AiAgentRun | undefined;
  if (!run) {
    throw new Error('Запуск агента не найден.');
  }

  const agent = db.prepare('SELECT * FROM ai_agents WHERE id = ?').get(agentId) as AiAgent | undefined;
  const targetNicheId =
    Number(nicheId || run.niche_id) ||
    (db.prepare('SELECT id FROM niches ORDER BY is_top10 DESC, id ASC LIMIT 1').get() as { id: number } | undefined)?.id;

  if (!targetNicheId) {
    throw new Error('Не найдена целевая ниша для сохранения статьи.');
  }

  const rawMd = (run.output_markdown || '').trim();
  const lines = rawMd.split('\n');
  let title = 'Статья от AI-агента';
  let bodyMd = rawMd;

  if (lines[0]?.trim().startsWith('#')) {
    title = lines[0].replace(/^#+\s*/, '').trim().slice(0, 120) || title;
    bodyMd = lines.slice(1).join('\n').trim() || rawMd;
  } else {
    const firstNonEmpty = lines.find((l) => l.trim().length > 0)?.trim() || '';
    if (firstNonEmpty) {
      title = firstNonEmpty.replace(/[*_`#]/g, '').slice(0, 100);
    }
  }

  const info = db
    .prepare(
      `INSERT INTO articles (niche_id, agent_id, title, provider_used, tokens_used, status, current_stage, draft_text, stylist_text, source_context)
       VALUES (?, ?, ?, ?, ?, 'ready', 7, ?, ?, ?)`,
    )
    .run(
      targetNicheId,
      agentId,
      title,
      `${run.provider_used}${agent ? ` · агент «${agent.name}»` : ''}`,
      run.tokens_used || 0,
      bodyMd,
      bodyMd,
      run.input_text,
    );

  const articleId = Number(info.lastInsertRowid);
  await evaluateAndSave(articleId, bodyMd, targetNicheId, true);

  db.prepare('UPDATE ai_agent_runs SET article_id = ? WHERE id = ?').run(articleId, runId);

  return db
    .prepare(
      `SELECT a.*, n.name as niche_name, ag.name as agent_name
       FROM articles a
       JOIN niches n ON n.id = a.niche_id
       LEFT JOIN ai_agents ag ON ag.id = a.agent_id
       WHERE a.id = ?`,
    )
    .get(articleId) as Article;
}

// ------------------------------------------------------------------
// RSS-парсер новостей для AI-агентов (RSS 2.0 + Atom, SSRF-безопасно)
// ------------------------------------------------------------------
function stripHtmlTags(raw: string): string {
  return decodeHtmlEntities(raw.replace(/<[^>]+>/g, ' '))
    .replace(/\s+/g, ' ')
    .trim();
}

function extractXmlText(val: unknown): string {
  if (val == null) return '';
  if (typeof val === 'string' || typeof val === 'number') return String(val).trim();
  if (typeof val === 'object') {
    const obj = val as Record<string, unknown>;
    if (obj['#text'] !== undefined) return String(obj['#text']).trim();
    if (obj['@_href'] !== undefined) return String(obj['@_href']).trim();
  }
  return '';
}

function extractAtomLink(linkField: unknown): string {
  if (!linkField) return '';
  if (typeof linkField === 'string') return linkField.trim();
  if (Array.isArray(linkField)) {
    const alt = linkField.find((l) => typeof l === 'object' && l && (l as Record<string, unknown>)['@_rel'] === 'alternate');
    const chosen = alt || linkField[0];
    return extractAtomLink(chosen);
  }
  if (typeof linkField === 'object') {
    const obj = linkField as Record<string, unknown>;
    return String(obj['@_href'] || obj['#text'] || '').trim();
  }
  return '';
}

export async function fetchSafeRssFeedItems(
  feedUrls: string[],
  keywordsCsv = '',
): Promise<{ items: RssFeedItem[]; errors: Array<{ url: string; error: string }> }> {
  const parser = new XMLParser({
    ignoreAttributes: false,
    attributeNamePrefix: '@_',
    trimValues: true,
  });

  const cleanUrls = Array.from(
    new Set(
      feedUrls
        .map((u) => u.trim())
        .filter((u) => /^https?:\/\//i.test(u)),
    ),
  ).slice(0, 10);

  const keywords = keywordsCsv
    .split(',')
    .map((k) => k.trim().toLowerCase())
    .filter(Boolean);

  const items: RssFeedItem[] = [];
  const errors: Array<{ url: string; error: string }> = [];

  for (const feedUrl of cleanUrls) {
    try {
      let currentUrl = await validateExternalUrl(feedUrl);
      let res: Response | null = null;
      for (let hop = 0; hop < 4; hop++) {
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), 10000);
        try {
          res = await fetch(currentUrl.toString(), {
            method: 'GET',
            redirect: 'manual',
            signal: controller.signal,
            headers: {
              'User-Agent': 'Mozilla/5.0 (compatible; DzenAIStudio-RSS/1.0)',
              Accept: 'application/rss+xml, application/atom+xml, application/xml, text/xml;q=0.9, */*;q=0.5',
            },
          });
        } finally {
          clearTimeout(timer);
        }
        if (res.status >= 300 && res.status < 400) {
          const location = res.headers.get('location');
          if (!location) break;
          currentUrl = await validateExternalUrl(new URL(location, currentUrl).toString());
          continue;
        }
        break;
      }

      if (!res || !res.ok) {
        errors.push({ url: feedUrl, error: `HTTP ${res?.status || 'no response'}` });
        continue;
      }

      const xml = (await res.text()).slice(0, MAX_URL_FETCH_BYTES);
      const parsed = parser.parse(xml) as {
        rss?: { channel?: { item?: unknown } };
        feed?: { entry?: unknown };
      };

      const rssRaw = parsed?.rss?.channel?.item;
      const atomRaw = parsed?.feed?.entry;
      const rawList = rssRaw
        ? Array.isArray(rssRaw)
          ? rssRaw
          : [rssRaw]
        : atomRaw
          ? Array.isArray(atomRaw)
            ? atomRaw
            : [atomRaw]
          : [];

      for (const entry of rawList.slice(0, 25)) {
        const obj = entry as Record<string, unknown>;
        const title = stripHtmlTags(extractXmlText(obj.title));
        const link = rssRaw ? extractXmlText(obj.link) : extractAtomLink(obj.link);
        const guid = extractXmlText(obj.guid) || extractXmlText(obj.id) || link || title;
        const rawDesc =
          extractXmlText(obj['content:encoded']) ||
          extractXmlText(obj.content) ||
          extractXmlText(obj.description) ||
          extractXmlText(obj.summary);
        const description = stripHtmlTags(rawDesc).slice(0, 2000);
        const pubDate = extractXmlText(obj.pubDate) || extractXmlText(obj.published) || extractXmlText(obj.updated);

        if (!title) continue;
        if (keywords.length > 0) {
          const haystack = `${title} ${description}`.toLowerCase();
          if (!keywords.some((kw) => haystack.includes(kw))) {
            continue;
          }
        }

        items.push({
          guid: guid.slice(0, 400),
          title: title.slice(0, 300),
          link,
          description,
          pubDate,
          feedUrl,
        });
      }
    } catch (err) {
      errors.push({
        url: feedUrl,
        error: err instanceof Error ? err.message : 'Ошибка чтения RSS-ленты',
      });
    }
  }

  return { items, errors };
}

// ------------------------------------------------------------------
// Последовательная очередь заданий AI-агента и RSS-автопостинг
// ------------------------------------------------------------------
export function listAgentTasks(agentId: number): AiAgentTask[] {
  return db
    .prepare(
      `SELECT t.*, n.name as niche_name
       FROM ai_agent_tasks t
       LEFT JOIN niches n ON n.id = t.niche_id
       WHERE t.agent_id = ?
       ORDER BY t.sort_order ASC, t.id ASC`,
    )
    .all(agentId) as AiAgentTask[];
}

export function createAgentTask(
  agentId: number,
  payload: {
    task_type?: 'manual' | 'rss';
    title?: string;
    input_text?: string;
    rss_urls?: string[];
    rss_keywords?: string;
    max_items_per_run?: number;
    fetch_full_article?: boolean | number;
    niche_id?: number | null;
    target_char_count?: number;
    auto_publish_dle?: boolean | number;
    dle_category?: string;
    schedule_minutes?: number;
  },
): AiAgentTask {
  const agent = db.prepare('SELECT id FROM ai_agents WHERE id = ?').get(agentId) as { id: number } | undefined;
  if (!agent) {
    throw new Error('AI-агент не найден.');
  }

  const taskType: 'manual' | 'rss' = payload.task_type === 'rss' ? 'rss' : 'manual';
  const rssUrls = Array.isArray(payload.rss_urls)
    ? payload.rss_urls.map((u) => String(u).trim()).filter((u) => /^https?:\/\//i.test(u)).slice(0, 10)
    : [];
  const inputText = String(payload.input_text || '').trim();

  if (taskType === 'manual' && !inputText) {
    throw new Error('Укажите текст задания или ссылку для обработки.');
  }
  if (taskType === 'rss' && rssUrls.length === 0) {
    throw new Error('Добавьте хотя бы один корректный URL RSS-ленты (http:// или https://).');
  }

  const fallbackTitle =
    taskType === 'rss'
      ? `RSS: ${rssUrls[0].replace(/^https?:\/\//i, '').slice(0, 60)}`
      : inputText.slice(0, 70);
  const cleanTitle = (String(payload.title || '').trim() || fallbackTitle).slice(0, 140);

  const maxSort = db
    .prepare('SELECT COALESCE(MAX(sort_order), 0) as max_order FROM ai_agent_tasks WHERE agent_id = ?')
    .get(agentId) as { max_order: number };

  const maxItems = Math.min(10, Math.max(1, Number(payload.max_items_per_run || 1)));
  const targetChars = Math.min(12000, Math.max(1200, Number(payload.target_char_count || 3500)));
  const scheduleMinutes = Math.max(0, Math.min(10080, Number(payload.schedule_minutes || 0)));
  const cleanCat = String(payload.dle_category || '')
    .replace(/[^\d,]/g, '')
    .replace(/^,+|,+$/g, '');

  const info = db
    .prepare(
      `INSERT INTO ai_agent_tasks (
         agent_id, task_type, title, input_text, rss_urls_json, rss_keywords,
         max_items_per_run, fetch_full_article, niche_id, target_char_count,
         auto_publish_dle, dle_category, schedule_minutes, status, sort_order
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?)`,
    )
    .run(
      agentId,
      taskType,
      cleanTitle,
      inputText,
      JSON.stringify(rssUrls),
      String(payload.rss_keywords || '').trim().slice(0, 300),
      maxItems,
      payload.fetch_full_article === false || payload.fetch_full_article === 0 ? 0 : 1,
      payload.niche_id ? Number(payload.niche_id) : null,
      targetChars,
      payload.auto_publish_dle ? 1 : 0,
      cleanCat,
      scheduleMinutes,
      Number(maxSort.max_order || 0) + 1,
    );

  return db
    .prepare(
      `SELECT t.*, n.name as niche_name FROM ai_agent_tasks t LEFT JOIN niches n ON n.id = t.niche_id WHERE t.id = ?`,
    )
    .get(info.lastInsertRowid) as AiAgentTask;
}

export function updateAgentTask(
  agentId: number,
  taskId: number,
  patch: {
    title?: string;
    input_text?: string;
    rss_urls?: string[];
    rss_keywords?: string;
    max_items_per_run?: number;
    fetch_full_article?: boolean | number;
    niche_id?: number | null;
    target_char_count?: number;
    auto_publish_dle?: boolean | number;
    dle_category?: string;
    schedule_minutes?: number;
    status?: AiAgentTask['status'];
    move?: 'up' | 'down';
  },
): AiAgentTask[] {
  const existing = db
    .prepare('SELECT * FROM ai_agent_tasks WHERE id = ? AND agent_id = ?')
    .get(taskId, agentId) as AiAgentTask | undefined;
  if (!existing) {
    throw new Error('Задание не найдено.');
  }

  if (patch.move === 'up' || patch.move === 'down') {
    const tasks = db
      .prepare('SELECT id, sort_order FROM ai_agent_tasks WHERE agent_id = ? ORDER BY sort_order ASC, id ASC')
      .all(agentId) as Array<{ id: number; sort_order: number }>;
    const idx = tasks.findIndex((t) => t.id === taskId);
    const swapIdx = patch.move === 'up' ? idx - 1 : idx + 1;
    if (idx >= 0 && swapIdx >= 0 && swapIdx < tasks.length) {
      const tx = db.transaction(() => {
        const [moved] = tasks.splice(idx, 1);
        tasks.splice(swapIdx, 0, moved);
        const upd = db.prepare('UPDATE ai_agent_tasks SET sort_order = ? WHERE id = ?');
        tasks.forEach((t, orderIdx) => upd.run(orderIdx + 1, t.id));
      });
      tx();
    }
    return listAgentTasks(agentId);
  }

  const nextTitle = patch.title !== undefined ? String(patch.title).trim().slice(0, 140) || existing.title : existing.title;
  const nextInput = patch.input_text !== undefined ? String(patch.input_text).trim() : existing.input_text;
  const nextRssUrlsJson =
    patch.rss_urls !== undefined
      ? JSON.stringify(
          patch.rss_urls
            .map((u) => String(u).trim())
            .filter((u) => /^https?:\/\//i.test(u))
            .slice(0, 10),
        )
      : existing.rss_urls_json;
  const nextKeywords =
    patch.rss_keywords !== undefined ? String(patch.rss_keywords).trim().slice(0, 300) : existing.rss_keywords;
  const nextMaxItems =
    patch.max_items_per_run !== undefined
      ? Math.min(10, Math.max(1, Number(patch.max_items_per_run || 1)))
      : existing.max_items_per_run;
  const nextFetchFull =
    patch.fetch_full_article !== undefined
      ? patch.fetch_full_article
        ? 1
        : 0
      : existing.fetch_full_article;
  const nextNicheId = patch.niche_id !== undefined ? (patch.niche_id ? Number(patch.niche_id) : null) : existing.niche_id;
  const nextTargetChars =
    patch.target_char_count !== undefined
      ? Math.min(12000, Math.max(1200, Number(patch.target_char_count || 3500)))
      : existing.target_char_count;
  const nextAutoDle =
    patch.auto_publish_dle !== undefined ? (patch.auto_publish_dle ? 1 : 0) : existing.auto_publish_dle;
  const nextCat =
    patch.dle_category !== undefined
      ? String(patch.dle_category)
          .replace(/[^\d,]/g, '')
          .replace(/^,+|,+$/g, '')
      : existing.dle_category;
  const nextSched =
    patch.schedule_minutes !== undefined
      ? Math.max(0, Math.min(10080, Number(patch.schedule_minutes || 0)))
      : existing.schedule_minutes;

  let nextStatus = patch.status || existing.status;
  let nextRunAt = existing.next_run_at;
  let lastError = existing.last_error;
  if (patch.status === 'pending') {
    nextStatus = 'pending';
    nextRunAt = 0;
    lastError = '';
  }

  db.prepare(
    `UPDATE ai_agent_tasks
     SET title = ?, input_text = ?, rss_urls_json = ?, rss_keywords = ?,
         max_items_per_run = ?, fetch_full_article = ?, niche_id = ?,
         target_char_count = ?, auto_publish_dle = ?, dle_category = ?,
         schedule_minutes = ?, status = ?, next_run_at = ?, last_error = ?,
         updated_at = datetime('now')
     WHERE id = ? AND agent_id = ?`,
  ).run(
    nextTitle,
    nextInput,
    nextRssUrlsJson,
    nextKeywords,
    nextMaxItems,
    nextFetchFull,
    nextNicheId,
    nextTargetChars,
    nextAutoDle,
    nextCat,
    nextSched,
    nextStatus,
    nextRunAt,
    lastError,
    taskId,
    agentId,
  );

  return listAgentTasks(agentId);
}

export function deleteAgentTask(agentId: number, taskId: number): AiAgentTask[] {
  db.prepare('DELETE FROM ai_agent_tasks WHERE id = ? AND agent_id = ?').run(taskId, agentId);
  return listAgentTasks(agentId);
}

const runningAgentQueues = new Set<number>();

export function isAgentQueueRunning(agentId: number): boolean {
  return runningAgentQueues.has(agentId);
}

async function computeNextPauseResetTimestamp(errMessage: string): Promise<{ nextRetryAt: number; notice: string }> {
  const nowSec = Math.floor(Date.now() / 1000);
  if (/balance_insufficient|кредиты|лимит.*подписк/i.test(errMessage)) {
    const ws = await fetchWormsoftLimits(true).catch(() => ({ limits: null }));
    const resetAt =
      ws.limits?.subscriptionLimitResetAt && ws.limits.subscriptionLimitResetAt > nowSec
        ? ws.limits.subscriptionLimitResetAt + 10
        : nowSec + 300;
    const hhmm = new Date(resetAt * 1000).toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit' });
    return {
      nextRetryAt: resetAt,
      notice: `Пауза: лимит WormSoft исчерпан. Автопродолжение в ${hhmm}.`,
    };
  }
  return {
    nextRetryAt: nowSec + 70,
    notice: `Временное ограничение скорости API. Повтор через 1 мин.`,
  };
}

async function executeSingleAgentTask(task: AiAgentTask): Promise<'completed' | 'paused_limit' | 'failed'> {
  db.prepare(`UPDATE ai_agent_tasks SET status = 'running', last_error = '', updated_at = datetime('now') WHERE id = ?`).run(
    task.id,
  );

  try {
    if (task.task_type === 'manual') {
      await runAgentSandbox(task.agent_id, {
        input_text: task.input_text,
        niche_id: task.niche_id,
        target_char_count: task.target_char_count,
        task_id: task.id,
        auto_publish_dle: Boolean(task.auto_publish_dle),
        dle_category: task.dle_category,
      });

      db.prepare(
        `UPDATE ai_agent_tasks
         SET status = 'completed', runs_count = runs_count + 1, next_run_at = 0,
             last_run_at = datetime('now'), last_error = '', updated_at = datetime('now')
         WHERE id = ?`,
      ).run(task.id);
      return 'completed';
    }

    // RSS-задание
    let rssUrls: string[] = [];
    try {
      rssUrls = JSON.parse(task.rss_urls_json || '[]') as string[];
    } catch {
      rssUrls = [];
    }
    if (rssUrls.length === 0) {
      throw new Error('В RSS-задании не указаны ссылки на ленты.');
    }

    const { items, errors } = await fetchSafeRssFeedItems(rssUrls, task.rss_keywords);
    if (items.length === 0 && errors.length > 0) {
      throw new Error(`Не удалось загрузить RSS: ${errors.map((e) => `${e.url} (${e.error})`).join('; ')}`);
    }

    const seenRows = db
      .prepare('SELECT item_key FROM ai_agent_seen_items WHERE agent_id = ?')
      .all(task.agent_id) as Array<{ item_key: string }>;
    const seenKeys = new Set(seenRows.map((r) => r.item_key));

    const freshItems = items.filter((item) => !seenKeys.has(item.guid)).slice(0, task.max_items_per_run || 1);
    let processedNow = 0;

    for (const item of freshItems) {
      const preExtracted: ExtractedUrlPreview[] = [];
      if (task.fetch_full_article && item.link) {
        const fetched = await fetchSafeUrlContent(item.link);
        if (fetched.ok) {
          preExtracted.push(fetched);
        }
      }

      const combinedInput = [
        `НОВОСТНОЙ ИНФОПОВОД ИЗ RSS-ЛЕНТЫ (${item.feedUrl}):`,
        `Заголовок источника: ${item.title}`,
        item.link ? `Ссылка на новость: ${item.link}` : '',
        item.pubDate ? `Дата публикации: ${item.pubDate}` : '',
        item.description ? `Краткое описание RSS:\n${item.description}` : '',
        task.input_text ? `\nДОПОЛНИТЕЛЬНАЯ ИНСТРУКЦИЯ ПО ЗАДАНИЮ:\n${task.input_text}` : '',
      ]
        .filter(Boolean)
        .join('\n');

      const { run } = await runAgentSandbox(task.agent_id, {
        input_text: combinedInput,
        niche_id: task.niche_id,
        target_char_count: task.target_char_count,
        task_id: task.id,
        rss_item_url: item.link || item.feedUrl,
        pre_extracted_urls: preExtracted,
        auto_publish_dle: Boolean(task.auto_publish_dle),
        dle_category: task.dle_category,
      });

      db.prepare(
        `INSERT OR IGNORE INTO ai_agent_seen_items (agent_id, task_id, item_key, item_url, item_title, run_id)
         VALUES (?, ?, ?, ?, ?, ?)`,
      ).run(task.agent_id, task.id, item.guid, item.link || '', item.title, run.id);

      seenKeys.add(item.guid);
      processedNow += 1;
    }

    const nowSec = Math.floor(Date.now() / 1000);
    const nextStatus = task.schedule_minutes > 0 ? 'pending' : 'completed';
    const nextRunAt = task.schedule_minutes > 0 ? nowSec + task.schedule_minutes * 60 : 0;
    const infoNote =
      processedNow === 0 && errors.length > 0
        ? `Новых новостей нет; ошибки RSS: ${errors[0].error}`
        : processedNow === 0
          ? 'Новых непросмотренных новостей в RSS-лентах пока нет.'
          : '';

    db.prepare(
      `UPDATE ai_agent_tasks
       SET status = ?, runs_count = runs_count + ?, next_run_at = ?,
           last_run_at = datetime('now'), last_error = ?, updated_at = datetime('now')
       WHERE id = ?`,
    ).run(nextStatus, processedNow > 0 ? processedNow : 0, nextRunAt, infoNote, task.id);

    return 'completed';
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    if (isRecoverableLimitError(err)) {
      const pause = await computeNextPauseResetTimestamp(message);
      db.prepare(
        `UPDATE ai_agent_tasks
         SET status = 'paused_limit', next_run_at = ?, last_error = ?, updated_at = datetime('now')
         WHERE id = ?`,
      ).run(pause.nextRetryAt, pause.notice, task.id);
      return 'paused_limit';
    }

    const nowSec = Math.floor(Date.now() / 1000);
    const fallbackStatus = task.schedule_minutes > 0 ? 'pending' : 'failed';
    const nextRunAt = task.schedule_minutes > 0 ? nowSec + Math.max(5, task.schedule_minutes) * 60 : 0;
    db.prepare(
      `UPDATE ai_agent_tasks
       SET status = ?, next_run_at = ?, last_error = ?, updated_at = datetime('now')
       WHERE id = ?`,
    ).run(fallbackStatus, nextRunAt, message.slice(0, 500), task.id);
    return 'failed';
  }
}

export async function runAgentQueueSequentially(agentId: number, specificTaskId?: number): Promise<{
  started: boolean;
  processed: number;
  message: string;
}> {
  if (runningAgentQueues.has(agentId)) {
    return {
      started: false,
      processed: 0,
      message: 'Очередь этого агента уже выполняется последовательно.',
    };
  }

  const nowSec = Math.floor(Date.now() / 1000);
  if (specificTaskId) {
    db.prepare(
      `UPDATE ai_agent_tasks SET status = 'pending', next_run_at = 0, last_error = '', updated_at = datetime('now')
       WHERE id = ? AND agent_id = ?`,
    ).run(specificTaskId, agentId);
  }

  const initialTasks = db
    .prepare(
      `SELECT * FROM ai_agent_tasks
       WHERE agent_id = ?
         AND ((status = 'pending' AND (next_run_at = 0 OR next_run_at <= ?))
              OR (status = 'paused_limit' AND next_run_at <= ?))
         ${specificTaskId ? 'AND id = ?' : ''}
       ORDER BY sort_order ASC, id ASC`,
    )
    .all(...(specificTaskId ? [agentId, nowSec, nowSec, specificTaskId] : [agentId, nowSec, nowSec])) as AiAgentTask[];

  if (initialTasks.length === 0) {
    return {
      started: false,
      processed: 0,
      message: 'Нет готовых к запуску заданий в очереди.',
    };
  }

  runningAgentQueues.add(agentId);
  // Запускаем последовательное выполнение в фоне, чтобы HTTP-ответ не зависал по таймауту
  void (async () => {
    try {
      while (true) {
        const curSec = Math.floor(Date.now() / 1000);
        const nextTask = db
          .prepare(
            `SELECT * FROM ai_agent_tasks
             WHERE agent_id = ?
               AND ((status = 'pending' AND (next_run_at = 0 OR next_run_at <= ?))
                    OR (status = 'paused_limit' AND next_run_at <= ?))
               ${specificTaskId ? 'AND id = ?' : ''}
             ORDER BY sort_order ASC, id ASC
             LIMIT 1`,
          )
          .get(...(specificTaskId ? [agentId, curSec, curSec, specificTaskId] : [agentId, curSec, curSec])) as
          | AiAgentTask
          | undefined;

        if (!nextTask) break;
        const outcome = await executeSingleAgentTask(nextTask);
        if (outcome === 'paused_limit') {
          break;
        }
        if (specificTaskId) {
          break;
        }
      }
    } finally {
      runningAgentQueues.delete(agentId);
    }
  })();

  return {
    started: true,
    processed: initialTasks.length,
    message: `Запущено последовательное выполнение заданий (${initialTasks.length} шт.).`,
  };
}

export function startAgentTaskWatchdog(): void {
  try {
    db.prepare(`UPDATE ai_agent_tasks SET status = 'pending' WHERE status = 'running'`).run();
  } catch (err) {
    console.error('Agent task recovery error:', err);
  }

  let checking = false;
  const tick = async () => {
    if (checking) return;
    checking = true;
    try {
      const nowSec = Math.floor(Date.now() / 1000);
      const readyAgents = db
        .prepare(
          `SELECT DISTINCT agent_id
           FROM ai_agent_tasks
           WHERE (status = 'pending' AND (next_run_at = 0 OR next_run_at <= ?))
              OR (status = 'paused_limit' AND next_run_at <= ?)`,
        )
        .all(nowSec, nowSec) as Array<{ agent_id: number }>;

      for (const row of readyAgents) {
        if (!runningAgentQueues.has(row.agent_id)) {
          await runAgentQueueSequentially(row.agent_id);
        }
      }
    } catch (err) {
      console.error('Agent task watchdog error:', err);
    } finally {
      checking = false;
    }
  };

  setTimeout(() => void tick(), 5000);
  setInterval(() => void tick(), 25000);
}
