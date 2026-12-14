import dns from 'node:dns/promises';
import net from 'node:net';
import { db, getSettings } from './db.ts';
import { evaluateAndSave } from './pipeline.ts';
import {
  fetchOllamaModels,
  fetchWormsoftModels,
  generateText,
  getProviderStatuses,
  isTextProviderConfigured,
} from './providers.ts';
import type {
  AiAgent,
  AiAgentFile,
  AiAgentRun,
  Article,
  AvailableModelGroup,
  ExtractedUrlPreview,
  Niche,
  RagSample,
  TextProviderId,
} from './types.ts';
import { BANNED_CLICHES } from './validator.ts';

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

  return agents.map((agent) => {
    const files = filesByAgent.get(agent.id) || [];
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

export async function runAgentSandbox(
  agentId: number,
  payload: {
    input_text: string;
    niche_id?: number | null;
    target_char_count?: number;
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
  const targetChars = Math.min(12000, Math.max(1500, Number(payload.target_char_count || settings.target_char_count || 4500)));

  const urls = extractUrlsFromText(inputText);
  const extractedUrls = urls.length > 0 ? await Promise.all(urls.map((u) => fetchSafeUrlContent(u))) : [];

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
    ? `\nЦелевая ниша Дзена: «${niche.name}» (тон: ${niche.default_tone}).${
        ragSample ? `\nСтилевой ориентир ниши (только ритм, НЕ копировать факты):\n${ragSample.content.slice(0, 500)}` : ''
      }`
    : '';

  const humanizerNote = settings.humanizer_enabled
    ? `\n- Живой человеческий стиль, без канцелярита и штампов (${BANNED_CLICHES.slice(0, 12).join(', ')}).`
    : '';

  const systemInstruction = `${assembled.combinedInstruction}

ОБЩИЕ ТРЕБОВАНИЯ К РЕЗУЛЬТАТУ:
- Напиши готовую статью для публикации в формате чистого Markdown: начни с заголовка \`# Заголовок\`, используй подзаголовки \`##\`, абзацы и списки \`-\`.
- Не добавляй HTML-теги вроде <div> или <span> и не пиши служебные комментарии «Вот ваша статья:».
- Ориентировочный объём текста: ~${targetChars} знаков с пробелами.
- Если дан URL-источник — переработай факты, цифры и суть в оригинальный авторский материал, не копируя исходник дословно.${humanizerNote}`;

  const prompt = `ЗАДАНИЕ / МАТЕРИАЛ ОТ ПОЛЬЗОВАТЕЛЯ:
${inputText}
${urlContextBlocks ? `\n\nДАННЫЕ, ИЗВЛЕЧЁННЫЕ ПО ССЫЛКАМ:\n${urlContextBlocks}` : ''}
${failedUrlsNote ? `\n\nПРЕДУПРЕЖДЕНИЕ ПО ССЫЛКАМ (опирайся только на текст пользователя):\n${failedUrlsNote}` : ''}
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

  const info = db
    .prepare(
      `INSERT INTO ai_agent_runs (agent_id, niche_id, input_text, extracted_urls_json, output_markdown, provider_used, tokens_used, duration_ms)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      agentId,
      niche ? niche.id : null,
      inputText,
      JSON.stringify(extractedUrls),
      gen.text,
      gen.providerUsed,
      gen.tokensUsed,
      durationMs,
    );

  const run = db
    .prepare(
      `SELECT r.*, n.name as niche_name
       FROM ai_agent_runs r
       LEFT JOIN niches n ON n.id = r.niche_id
       WHERE r.id = ?`,
    )
    .get(info.lastInsertRowid) as AiAgentRun;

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
