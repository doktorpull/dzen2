import cookieParser from 'cookie-parser';
import dotenv from 'dotenv';
import express from 'express';
import fs from 'node:fs';
import path from 'node:path';
import { createServer as createViteServer } from 'vite';
import {
  MAX_AGENT_FILES,
  MAX_AGENT_FILE_CHARS,
  createAgentTask,
  deleteAgentTask,
  extractUrlsFromText,
  fetchSafeRssFeedItems,
  fetchSafeUrlContent,
  getAgentWithFiles,
  getAvailableProviderModels,
  isAgentQueueRunning,
  listAgentTasks,
  listAgentsWithFiles,
  promoteRunToPipeline,
  publishAgentRunToDle,
  runAgentQueueSequentially,
  runAgentSandbox,
  startAgentTaskWatchdog,
  updateAgentTask,
} from './server/agents.ts';
import {
  buildDle17PluginZipBuffer,
  getDlePublicConfig,
  testDleConnection,
  updateDleConfig,
} from './server/dle.ts';
import {
  clearSessionCookie,
  createSessionToken,
  getAdminCredentials,
  getSessionFromRequest,
  requireAuth,
  setSessionCookie,
} from './server/auth.ts';
import { UPLOADS_IMAGES_DIR, db, getSettings, updateSettings } from './server/db.ts';
import {
  buildArticleDocxBuffer,
  buildArticleImagesZipBuffer,
  buildFullDzenHtmlDocument,
  publishArticleViaTelegram,
} from './server/export.ts';
import {
  getActivePipelineCount,
  isPipelineRunning,
  pipelineEmitter,
  rerunArticleStage,
  runArticlePipeline,
} from './server/pipeline.ts';
import {
  fetchOllamaModels,
  fetchWormsoftLimits,
  fetchWormsoftModels,
  generateEmbedding,
  getProviderStatuses,
  testTextProvider,
} from './server/providers.ts';
import { discoverAndScoreTopics } from './server/trends.ts';
import type { Article, Niche, RagSample } from './server/types.ts';
import { computeTextFingerprint, markdownToCleanHtml, runFinalValidator } from './server/validator.ts';

dotenv.config();

const PORT = Number(process.env.PORT) || 3000;
const IS_PROD = process.env.NODE_ENV === 'production';

function buildApiRouter(): express.Router {
  const api = express.Router();
  api.use(express.json({ limit: '5mb' }));

  api.get('/health', (_req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.json({
      ok: true,
      service: 'dzen-ai-studio',
      version: '2.2.0',
      features: ['agents', 'agent-tasks-rss', 'dle-17.1', 'html-tab'],
    });
  });

  // ------------------------------------------------------------------
  // Авторизация
  // ------------------------------------------------------------------
  api.get('/auth/me', (req, res) => {
    const session = getSessionFromRequest(req);
    const creds = getAdminCredentials();
    res.json({
      authenticated: session.authenticated,
      username: session.username || null,
      usingDefaultPassword: creds.usingDefaults,
    });
  });

  api.post('/auth/login', (req, res) => {
    const { username, password } = (req.body || {}) as { username?: string; password?: string };
    const creds = getAdminCredentials();
    if (username === creds.username && password === creds.password) {
      const token = createSessionToken(creds.username);
      setSessionCookie(req, res, token);
      res.json({ ok: true, username: creds.username, token });
      return;
    }
    res.status(401).json({ error: 'Неверный логин или пароль.' });
  });

  api.post('/auth/logout', (req, res) => {
    clearSessionCookie(req, res);
    res.json({ ok: true });
  });

  // Все остальные маршруты требуют сессии администратора
  api.use(requireAuth);

  // ------------------------------------------------------------------
  // Ниши
  // ------------------------------------------------------------------
  api.get('/niches', (_req, res) => {
    const rows = db.prepare('SELECT * FROM niches ORDER BY is_top10 DESC, id ASC').all() as Niche[];
    res.json(rows);
  });

  api.post('/niches', (req, res) => {
    const { name, rpm_range, growth_note, ai_fit, default_tone, cpa_notes } = (req.body || {}) as Partial<Niche>;
    if (!name || !name.trim()) {
      res.status(400).json({ error: 'Укажите название ниши.' });
      return;
    }
    try {
      const info = db
        .prepare(
          `INSERT INTO niches (name, rpm_range, growth_note, ai_fit, default_tone, cpa_notes, is_top10)
           VALUES (?, ?, ?, ?, ?, ?, 0)`,
        )
        .run(
          name.trim(),
          rpm_range || 'Пользовательская ниша',
          growth_note || 'Добавлена вручную',
          ai_fit || 'Высокий',
          default_tone || 'Практический, живой голос от первого лица',
          cpa_notes || '',
        );
      const created = db.prepare('SELECT * FROM niches WHERE id = ?').get(info.lastInsertRowid);
      res.status(201).json(created);
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'Ошибка создания ниши.' });
    }
  });

  api.delete('/niches/:id', (req, res) => {
    const id = Number(req.params.id);
    db.prepare('DELETE FROM niches WHERE id = ? AND is_top10 = 0').run(id);
    res.json({ ok: true });
  });

  // ------------------------------------------------------------------
  // CPA-офферы
  // ------------------------------------------------------------------
  api.get('/cpa-offers', (_req, res) => {
    const rows = db
      .prepare(
        `SELECT o.*, n.name as niche_name FROM cpa_offers o LEFT JOIN niches n ON n.id = o.niche_id ORDER BY o.id DESC`,
      )
      .all();
    res.json(rows);
  });

  api.post('/cpa-offers', (req, res) => {
    const { niche_id, title, affiliate_url, anchor_text, payout_note, pitch_hint } = (req.body || {}) as Record<
      string,
      unknown
    >;
    if (!niche_id || !title || !affiliate_url || !anchor_text) {
      res.status(400).json({ error: 'Заполните нишу, название, URL и анкор ссылки.' });
      return;
    }
    const info = db
      .prepare(
        `INSERT INTO cpa_offers (niche_id, title, affiliate_url, anchor_text, payout_note, pitch_hint)
         VALUES (?, ?, ?, ?, ?, ?)`,
      )
      .run(
        Number(niche_id),
        String(title),
        String(affiliate_url),
        String(anchor_text),
        String(payout_note || ''),
        String(pitch_hint || ''),
      );
    const created = db
      .prepare(`SELECT o.*, n.name as niche_name FROM cpa_offers o LEFT JOIN niches n ON n.id = o.niche_id WHERE o.id = ?`)
      .get(info.lastInsertRowid);
    res.status(201).json(created);
  });

  api.patch('/cpa-offers/:id', (req, res) => {
    const id = Number(req.params.id);
    const { is_active } = (req.body || {}) as { is_active?: number };
    db.prepare('UPDATE cpa_offers SET is_active = ? WHERE id = ?').run(is_active ? 1 : 0, id);
    res.json({ ok: true });
  });

  api.delete('/cpa-offers/:id', (req, res) => {
    db.prepare('DELETE FROM cpa_offers WHERE id = ?').run(Number(req.params.id));
    res.json({ ok: true });
  });

  // ------------------------------------------------------------------
  // Модуль 1: Темы и Радар трендов
  // ------------------------------------------------------------------
  api.get('/topics', (req, res) => {
    const nicheId = req.query.nicheId ? Number(req.query.nicheId) : null;
    const rows = nicheId
      ? db
          .prepare(
            `SELECT t.*, n.name as niche_name FROM topics t JOIN niches n ON n.id = t.niche_id WHERE t.niche_id = ? ORDER BY t.id DESC`,
          )
          .all(nicheId)
      : db
          .prepare(
            `SELECT t.*, n.name as niche_name FROM topics t JOIN niches n ON n.id = t.niche_id ORDER BY t.id DESC LIMIT 100`,
          )
          .all();
    res.json(rows);
  });

  api.post('/topics/discover', async (req, res) => {
    try {
      const { niche_id, custom_focus } = (req.body || {}) as { niche_id?: number; custom_focus?: string };
      if (!niche_id) {
        res.status(400).json({ error: 'Выберите нишу для поиска трендов.' });
        return;
      }
      const created = await discoverAndScoreTopics(Number(niche_id), String(custom_focus || ''));
      res.json(created);
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : 'Ошибка радара трендов.' });
    }
  });

  api.post('/topics', (req, res) => {
    const { niche_id, title, angle } = (req.body || {}) as { niche_id?: number; title?: string; angle?: string };
    if (!niche_id || !title?.trim()) {
      res.status(400).json({ error: 'Укажите нишу и заголовок темы.' });
      return;
    }
    const info = db
      .prepare(
        `INSERT INTO topics (niche_id, title, angle, source, demand_score, competition_score, niche_fit_score, cpa_score, priority_score, status)
         VALUES (?, ?, ?, 'manual', 80, 50, 90, 75, 80, 'approved')`,
      )
      .run(Number(niche_id), title.trim(), String(angle || 'Ручная постановка темы'));
    const created = db
      .prepare(`SELECT t.*, n.name as niche_name FROM topics t JOIN niches n ON n.id = t.niche_id WHERE t.id = ?`)
      .get(info.lastInsertRowid);
    res.status(201).json(created);
  });

  api.patch('/topics/:id', (req, res) => {
    const id = Number(req.params.id);
    const { status } = (req.body || {}) as { status?: string };
    if (!status) {
      res.status(400).json({ error: 'Укажите статус.' });
      return;
    }
    db.prepare('UPDATE topics SET status = ? WHERE id = ?').run(status, id);
    res.json({ ok: true });
  });

  api.delete('/topics/:id', (req, res) => {
    db.prepare('DELETE FROM topics WHERE id = ?').run(Number(req.params.id));
    res.json({ ok: true });
  });

  // ------------------------------------------------------------------
  // Библиотека стиля RAG
  // ------------------------------------------------------------------
  api.get('/rag-samples', (_req, res) => {
    const rows = db
      .prepare(
        `SELECT r.*, n.name as niche_name FROM rag_samples r JOIN niches n ON n.id = r.niche_id ORDER BY r.id DESC`,
      )
      .all();
    res.json(rows);
  });

  api.post('/rag-samples', async (req, res) => {
    const { niche_id, title, content, style_summary } = (req.body || {}) as {
      niche_id?: number;
      title?: string;
      content?: string;
      style_summary?: string;
    };
    if (!niche_id || !title?.trim() || !content?.trim()) {
      res.status(400).json({ error: 'Укажите нишу, заголовок и текст эталонного образца.' });
      return;
    }
    const fp = computeTextFingerprint(content);
    const emb = await generateEmbedding(content);
    const info = db
      .prepare(
        `INSERT INTO rag_samples (niche_id, title, content, style_summary, embedding_json, avg_sentence_len, avg_paragraph_sentences, subjectivity_score)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        Number(niche_id),
        title.trim(),
        content.trim(),
        String(style_summary || `Среднее предложение: ${fp.avgSentenceLen} слов; субъективность: ${Math.round(fp.subjectivityScore * 100)}%`),
        JSON.stringify(emb || []),
        fp.avgSentenceLen,
        fp.avgParagraphSentences,
        fp.subjectivityScore,
      );
    const created = db
      .prepare(`SELECT r.*, n.name as niche_name FROM rag_samples r JOIN niches n ON n.id = r.niche_id WHERE r.id = ?`)
      .get(info.lastInsertRowid);
    res.status(201).json(created);
  });

  api.delete('/rag-samples/:id', (req, res) => {
    db.prepare('DELETE FROM rag_samples WHERE id = ?').run(Number(req.params.id));
    res.json({ ok: true });
  });

  // ------------------------------------------------------------------
  // Пользовательские промты
  // ------------------------------------------------------------------
  api.get('/prompts', (_req, res) => {
    const rows = db.prepare('SELECT * FROM prompts ORDER BY id DESC').all();
    res.json(rows);
  });

  api.post('/prompts', (req, res) => {
    const { title, content } = (req.body || {}) as { title?: string; content?: string };
    if (!title?.trim() || !content?.trim()) {
      res.status(400).json({ error: 'Укажите название и текст промта.' });
      return;
    }
    const info = db
      .prepare('INSERT INTO prompts (title, content) VALUES (?, ?)')
      .run(title.trim().slice(0, 120), content.trim());
    const created = db.prepare('SELECT * FROM prompts WHERE id = ?').get(info.lastInsertRowid);
    res.status(201).json(created);
  });

  api.patch('/prompts/:id', (req, res) => {
    const id = Number(req.params.id);
    const existing = db.prepare('SELECT * FROM prompts WHERE id = ?').get(id) as
      | { id: number; title: string; content: string }
      | undefined;
    if (!existing) {
      res.status(404).json({ error: 'Промт не найден.' });
      return;
    }
    const body = (req.body || {}) as { title?: string; content?: string };
    const nextTitle = body.title !== undefined ? body.title.trim().slice(0, 120) : existing.title;
    const nextContent = body.content !== undefined ? body.content.trim() : existing.content;
    if (!nextTitle || !nextContent) {
      res.status(400).json({ error: 'Название и текст промта не могут быть пустыми.' });
      return;
    }
    db.prepare(`UPDATE prompts SET title = ?, content = ?, updated_at = datetime('now') WHERE id = ?`).run(
      nextTitle,
      nextContent,
      id,
    );
    const updated = db.prepare('SELECT * FROM prompts WHERE id = ?').get(id);
    res.json(updated);
  });

  api.delete('/prompts/:id', (req, res) => {
    db.prepare('DELETE FROM prompts WHERE id = ?').run(Number(req.params.id));
    res.json({ ok: true });
  });

  // ------------------------------------------------------------------
  // AI агенты (профили, .md-база инструкций, песочница)
  // ------------------------------------------------------------------
  api.get('/agents/available-models', async (_req, res) => {
    try {
      const catalog = await getAvailableProviderModels();
      res.json(catalog);
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : 'Не удалось загрузить модели.' });
    }
  });

  api.post('/agents/extract-urls', async (req, res) => {
    try {
      const { text } = (req.body || {}) as { text?: string };
      const urls = extractUrlsFromText(String(text || ''));
      if (urls.length === 0) {
        res.json({ urls: [] });
        return;
      }
      const results = await Promise.all(urls.map((u) => fetchSafeUrlContent(u)));
      res.json({ urls: results });
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : 'Не удалось извлечь данные по ссылке.' });
    }
  });

  api.post('/agents/rss-preview', async (req, res) => {
    try {
      const { rss_urls, rss_keywords } = (req.body || {}) as { rss_urls?: string[]; rss_keywords?: string };
      const result = await fetchSafeRssFeedItems(Array.isArray(rss_urls) ? rss_urls : [], String(rss_keywords || ''));
      res.json(result);
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'Ошибка проверки RSS-ленты.' });
    }
  });

  api.get('/agents/dle/config', (_req, res) => {
    res.json(getDlePublicConfig());
  });

  api.put('/agents/dle/config', (req, res) => {
    res.json(updateDleConfig(req.body || {}));
  });

  api.post('/agents/dle/test', async (_req, res) => {
    const result = await testDleConnection();
    res.status(result.ok ? 200 : 400).json(result);
  });

  api.get('/agents/dle-plugin/download', async (_req, res) => {
    try {
      const zipBuffer = await buildDle17PluginZipBuffer();
      res.setHeader('Content-Type', 'application/zip');
      res.setHeader('Content-Disposition', 'attachment; filename="dzen-ai-publisher-dle17.zip"');
      res.send(zipBuffer);
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : 'Не удалось собрать архив плагина.' });
    }
  });

  api.get('/agents', (_req, res) => {
    res.json(listAgentsWithFiles());
  });

  api.get('/agents/:id', (req, res) => {
    const agent = getAgentWithFiles(Number(req.params.id));
    if (!agent) {
      res.status(404).json({ error: 'AI-агент не найден.' });
      return;
    }
    res.json(agent);
  });

  api.post('/agents', (req, res) => {
    const { name, description, system_instruction, provider_id, model_id, temperature, files } = (req.body || {}) as {
      name?: string;
      description?: string;
      system_instruction?: string;
      provider_id?: string;
      model_id?: string;
      temperature?: number;
      files?: Array<{ filename?: string; content?: string }>;
    };

    const cleanName = String(name || '').trim().slice(0, 120);
    if (!cleanName) {
      res.status(400).json({ error: 'Укажите название AI-агента.' });
      return;
    }

    const tempVal =
      typeof temperature === 'number' && Number.isFinite(temperature)
        ? Math.min(1.5, Math.max(0, temperature))
        : 0.7;

    const incomingFiles = Array.isArray(files) ? files : [];
    if (incomingFiles.length > MAX_AGENT_FILES) {
      res.status(400).json({ error: `Максимум ${MAX_AGENT_FILES} Markdown-файлов на одного агента.` });
      return;
    }

    const tx = db.transaction(() => {
      const info = db
        .prepare(
          `INSERT INTO ai_agents (name, description, system_instruction, provider_id, model_id, temperature)
           VALUES (?, ?, ?, ?, ?, ?)`,
        )
        .run(
          cleanName,
          String(description || '').trim().slice(0, 300),
          String(system_instruction || '').trim().slice(0, MAX_AGENT_FILE_CHARS),
          String(provider_id || '').trim(),
          String(model_id || '').trim(),
          tempVal,
        );
      const agentId = Number(info.lastInsertRowid);

      const insertFile = db.prepare(
        `INSERT INTO ai_agent_files (agent_id, filename, content, char_count, is_enabled, sort_order)
         VALUES (?, ?, ?, ?, 1, ?)`,
      );
      incomingFiles.forEach((f, idx) => {
        const rawFilename = String(f.filename || `instruction_${idx + 1}.md`).trim().slice(0, 120);
        const filename = /\.(md|markdown)$/i.test(rawFilename) ? rawFilename : `${rawFilename}.md`;
        const content = String(f.content || '').slice(0, MAX_AGENT_FILE_CHARS);
        if (content.trim()) {
          insertFile.run(agentId, filename, content, content.length, idx + 1);
        }
      });
      return agentId;
    });

    const createdId = tx();
    res.status(201).json(getAgentWithFiles(createdId));
  });

  api.patch('/agents/:id', (req, res) => {
    const id = Number(req.params.id);
    const existing = getAgentWithFiles(id);
    if (!existing) {
      res.status(404).json({ error: 'AI-агент не найден.' });
      return;
    }

    const body = (req.body || {}) as {
      name?: string;
      description?: string;
      system_instruction?: string;
      provider_id?: string;
      model_id?: string;
      temperature?: number;
    };

    const nextName = body.name !== undefined ? String(body.name).trim().slice(0, 120) : existing.name;
    if (!nextName) {
      res.status(400).json({ error: 'Название агента не может быть пустым.' });
      return;
    }

    const nextDesc = body.description !== undefined ? String(body.description).trim().slice(0, 300) : existing.description;
    const nextInstruction =
      body.system_instruction !== undefined
        ? String(body.system_instruction).trim().slice(0, MAX_AGENT_FILE_CHARS)
        : existing.system_instruction;
    const nextProvider = body.provider_id !== undefined ? String(body.provider_id).trim() : existing.provider_id;
    const nextModel = body.model_id !== undefined ? String(body.model_id).trim() : existing.model_id;
    const nextTemp =
      body.temperature !== undefined && Number.isFinite(Number(body.temperature))
        ? Math.min(1.5, Math.max(0, Number(body.temperature)))
        : existing.temperature;

    db.prepare(
      `UPDATE ai_agents
       SET name = ?, description = ?, system_instruction = ?, provider_id = ?, model_id = ?, temperature = ?, updated_at = datetime('now')
       WHERE id = ?`,
    ).run(nextName, nextDesc, nextInstruction, nextProvider, nextModel, nextTemp, id);

    res.json(getAgentWithFiles(id));
  });

  api.delete('/agents/:id', (req, res) => {
    db.prepare('DELETE FROM ai_agents WHERE id = ?').run(Number(req.params.id));
    res.json({ ok: true });
  });

  api.post('/agents/:id/files', (req, res) => {
    const agentId = Number(req.params.id);
    const agent = getAgentWithFiles(agentId);
    if (!agent) {
      res.status(404).json({ error: 'AI-агент не найден.' });
      return;
    }

    const body = (req.body || {}) as {
      filename?: string;
      content?: string;
      files?: Array<{ filename?: string; content?: string }>;
    };
    const items = Array.isArray(body.files)
      ? body.files
      : body.filename || body.content
        ? [{ filename: body.filename, content: body.content }]
        : [];

    if (items.length === 0) {
      res.status(400).json({ error: 'Передайте хотя бы один файл .md.' });
      return;
    }

    const existingCount = agent.files?.length || 0;
    if (existingCount + items.length > MAX_AGENT_FILES) {
      res.status(400).json({ error: `Максимум ${MAX_AGENT_FILES} Markdown-файлов у одного агента.` });
      return;
    }

    const maxOrder = Math.max(0, ...(agent.files || []).map((f) => Number(f.sort_order) || 0));
    const insertFile = db.prepare(
      `INSERT INTO ai_agent_files (agent_id, filename, content, char_count, is_enabled, sort_order)
       VALUES (?, ?, ?, ?, 1, ?)`,
    );

    const tx = db.transaction(() => {
      items.forEach((f, idx) => {
        const rawFilename = String(f.filename || `instruction_${existingCount + idx + 1}.md`).trim().slice(0, 120);
        const filename = /\.(md|markdown)$/i.test(rawFilename) ? rawFilename : `${rawFilename}.md`;
        const content = String(f.content || '').slice(0, MAX_AGENT_FILE_CHARS);
        if (!content.trim()) return;
        insertFile.run(agentId, filename, content, content.length, maxOrder + idx + 1);
      });
      db.prepare(`UPDATE ai_agents SET updated_at = datetime('now') WHERE id = ?`).run(agentId);
    });
    tx();

    res.status(201).json(getAgentWithFiles(agentId));
  });

  api.patch('/agents/:id/files/:fileId', (req, res) => {
    const agentId = Number(req.params.id);
    const fileId = Number(req.params.fileId);
    const file = db
      .prepare('SELECT * FROM ai_agent_files WHERE id = ? AND agent_id = ?')
      .get(fileId, agentId) as
      | { id: number; agent_id: number; filename: string; content: string; is_enabled: number; sort_order: number }
      | undefined;

    if (!file) {
      res.status(404).json({ error: 'Файл инструкций не найден.' });
      return;
    }

    const body = (req.body || {}) as {
      filename?: string;
      content?: string;
      is_enabled?: boolean | number;
      move?: 'up' | 'down';
    };

    if (body.move === 'up' || body.move === 'down') {
      const files = db
        .prepare('SELECT id, sort_order FROM ai_agent_files WHERE agent_id = ? ORDER BY sort_order ASC, id ASC')
        .all(agentId) as Array<{ id: number; sort_order: number }>;
      const idx = files.findIndex((f) => f.id === fileId);
      const swapIdx = body.move === 'up' ? idx - 1 : idx + 1;
      if (idx >= 0 && swapIdx >= 0 && swapIdx < files.length) {
        const tx = db.transaction(() => {
          const [moved] = files.splice(idx, 1);
          files.splice(swapIdx, 0, moved);
          const upd = db.prepare('UPDATE ai_agent_files SET sort_order = ? WHERE id = ?');
          files.forEach((f, orderIdx) => upd.run(orderIdx + 1, f.id));
          db.prepare(`UPDATE ai_agents SET updated_at = datetime('now') WHERE id = ?`).run(agentId);
        });
        tx();
      }
      res.json(getAgentWithFiles(agentId));
      return;
    }

    const nextFilename = body.filename !== undefined ? String(body.filename).trim().slice(0, 120) || file.filename : file.filename;
    const nextContent =
      body.content !== undefined ? String(body.content).slice(0, MAX_AGENT_FILE_CHARS) : file.content;
    const nextEnabled =
      body.is_enabled !== undefined ? (body.is_enabled ? 1 : 0) : file.is_enabled;

    db.prepare(
      `UPDATE ai_agent_files SET filename = ?, content = ?, char_count = ?, is_enabled = ? WHERE id = ? AND agent_id = ?`,
    ).run(nextFilename, nextContent, nextContent.length, nextEnabled, fileId, agentId);
    db.prepare(`UPDATE ai_agents SET updated_at = datetime('now') WHERE id = ?`).run(agentId);

    res.json(getAgentWithFiles(agentId));
  });

  api.delete('/agents/:id/files/:fileId', (req, res) => {
    const agentId = Number(req.params.id);
    const fileId = Number(req.params.fileId);
    db.prepare('DELETE FROM ai_agent_files WHERE id = ? AND agent_id = ?').run(fileId, agentId);
    db.prepare(`UPDATE ai_agents SET updated_at = datetime('now') WHERE id = ?`).run(agentId);
    res.json(getAgentWithFiles(agentId));
  });

  api.get('/agents/:id/runs', (req, res) => {
    const agentId = Number(req.params.id);
    const rows = db
      .prepare(
        `SELECT r.*, n.name as niche_name
         FROM ai_agent_runs r
         LEFT JOIN niches n ON n.id = r.niche_id
         WHERE r.agent_id = ?
         ORDER BY r.id DESC
         LIMIT 20`,
      )
      .all(agentId);
    res.json(rows);
  });

  api.delete('/agents/:id/runs/:runId', (req, res) => {
    db.prepare('DELETE FROM ai_agent_runs WHERE id = ? AND agent_id = ?').run(
      Number(req.params.runId),
      Number(req.params.id),
    );
    res.json({ ok: true });
  });

  api.post('/agents/:id/run', async (req, res) => {
    try {
      const agentId = Number(req.params.id);
      const { input_text, niche_id, target_char_count } = (req.body || {}) as {
        input_text?: string;
        niche_id?: number | null;
        target_char_count?: number;
      };
      const result = await runAgentSandbox(agentId, {
        input_text: String(input_text || ''),
        niche_id: niche_id ? Number(niche_id) : null,
        target_char_count: target_char_count ? Number(target_char_count) : undefined,
      });
      res.status(201).json(result);
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'Ошибка запуска агента.' });
    }
  });

  api.post('/agents/:id/runs/:runId/to-pipeline', async (req, res) => {
    try {
      const agentId = Number(req.params.id);
      const runId = Number(req.params.runId);
      const { niche_id } = (req.body || {}) as { niche_id?: number | null };
      const article = await promoteRunToPipeline(agentId, runId, niche_id ? Number(niche_id) : null);
      res.status(201).json(article);
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'Не удалось сохранить статью в конвейер.' });
    }
  });

  api.post('/agents/:id/runs/:runId/publish-dle', async (req, res) => {
    try {
      const agentId = Number(req.params.id);
      const runId = Number(req.params.runId);
      const { category } = (req.body || {}) as { category?: string };
      const updatedRun = await publishAgentRunToDle(agentId, runId, category);
      res.json(updatedRun);
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'Ошибка публикации в DLE 17.1.' });
    }
  });

  // Последовательная очередь заданий агента
  api.get('/agents/:id/tasks', (req, res) => {
    const agentId = Number(req.params.id);
    res.json({
      tasks: listAgentTasks(agentId),
      queueRunning: isAgentQueueRunning(agentId),
    });
  });

  api.post('/agents/:id/tasks', (req, res) => {
    try {
      const agentId = Number(req.params.id);
      const task = createAgentTask(agentId, req.body || {});
      res.status(201).json(task);
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'Не удалось создать задание.' });
    }
  });

  api.patch('/agents/:id/tasks/:taskId', (req, res) => {
    try {
      const agentId = Number(req.params.id);
      const taskId = Number(req.params.taskId);
      const tasks = updateAgentTask(agentId, taskId, req.body || {});
      res.json({ tasks, queueRunning: isAgentQueueRunning(agentId) });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'Не удалось обновить задание.' });
    }
  });

  api.delete('/agents/:id/tasks/:taskId', (req, res) => {
    const agentId = Number(req.params.id);
    const taskId = Number(req.params.taskId);
    const tasks = deleteAgentTask(agentId, taskId);
    res.json({ tasks, queueRunning: isAgentQueueRunning(agentId) });
  });

  api.post('/agents/:id/tasks/run-queue', async (req, res) => {
    try {
      const agentId = Number(req.params.id);
      const { task_id } = (req.body || {}) as { task_id?: number };
      const result = await runAgentQueueSequentially(agentId, task_id ? Number(task_id) : undefined);
      res.status(result.started ? 202 : 200).json(result);
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'Не удалось запустить очередь заданий.' });
    }
  });

  // ------------------------------------------------------------------
  // Модули 2, 3, 4: Статьи, 7-этапный пайплайн, Валидатор, Экспорт
  // ------------------------------------------------------------------
  api.get('/articles', (_req, res) => {
    const rows = db
      .prepare(
        `SELECT a.*, n.name as niche_name, ag.name as agent_name
         FROM articles a
         JOIN niches n ON n.id = a.niche_id
         LEFT JOIN ai_agents ag ON ag.id = a.agent_id
         ORDER BY a.id DESC LIMIT 100`,
      )
      .all();
    res.json(rows);
  });

  api.get('/articles/:id', (req, res) => {
    const row = db
      .prepare(
        `SELECT a.*, n.name as niche_name, ag.name as agent_name
         FROM articles a
         JOIN niches n ON n.id = a.niche_id
         LEFT JOIN ai_agents ag ON ag.id = a.agent_id
         WHERE a.id = ?`,
      )
      .get(Number(req.params.id));
    if (!row) {
      res.status(404).json({ error: 'Статья не найдена.' });
      return;
    }
    res.json(row);
  });

  api.post('/articles/generate', (req, res) => {
    const { niche_id, topic_id, title, cpa_offer_id, source_context, agent_id } = (req.body || {}) as {
      niche_id?: number;
      topic_id?: number;
      title?: string;
      cpa_offer_id?: number | null;
      source_context?: string;
      agent_id?: number | null;
    };

    let resolvedNicheId = niche_id ? Number(niche_id) : 0;
    let resolvedTitle = (title || '').trim();

    if (topic_id) {
      const topic = db.prepare('SELECT * FROM topics WHERE id = ?').get(Number(topic_id)) as
        | { id: number; niche_id: number; title: string }
        | undefined;
      if (!topic) {
        res.status(404).json({ error: 'Тема не найдена.' });
        return;
      }
      resolvedNicheId = topic.niche_id;
      if (!resolvedTitle) resolvedTitle = topic.title;
      db.prepare(`UPDATE topics SET status = 'in_progress' WHERE id = ?`).run(topic.id);
    }

    if (!resolvedNicheId || !resolvedTitle) {
      res.status(400).json({ error: 'Укажите нишу и тему для запуска генерации.' });
      return;
    }

    let resolvedAgentId: number | null = null;
    if (agent_id) {
      const existingAgent = db.prepare('SELECT id FROM ai_agents WHERE id = ?').get(Number(agent_id)) as
        | { id: number }
        | undefined;
      if (!existingAgent) {
        res.status(404).json({ error: 'Выбранный AI-агент не найден.' });
        return;
      }
      resolvedAgentId = existingAgent.id;
    }

    const info = db
      .prepare(
        `INSERT INTO articles (topic_id, niche_id, cpa_offer_id, agent_id, title, status, current_stage, source_context)
         VALUES (?, ?, ?, ?, ?, 'queued', 0, ?)`,
      )
      .run(
        topic_id ? Number(topic_id) : null,
        resolvedNicheId,
        cpa_offer_id ? Number(cpa_offer_id) : null,
        resolvedAgentId,
        resolvedTitle,
        String(source_context || ''),
      );

    const articleId = Number(info.lastInsertRowid);
    if (getActivePipelineCount() < 2) {
      void runArticlePipeline(articleId);
    }

    const created = db
      .prepare(
        `SELECT a.*, n.name as niche_name, ag.name as agent_name
         FROM articles a
         JOIN niches n ON n.id = a.niche_id
         LEFT JOIN ai_agents ag ON ag.id = a.agent_id
         WHERE a.id = ?`,
      )
      .get(articleId);
    res.status(202).json(created);
  });

  api.get('/articles/:id/stream', (req, res) => {
    const articleId = Number(req.params.id);
    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache');
    res.setHeader('Connection', 'keep-alive');
    res.flushHeaders?.();

    const onEvent = (payload: unknown) => {
      res.write(`data: ${JSON.stringify(payload)}\n\n`);
    };

    pipelineEmitter.on(`article:${articleId}`, onEvent);
    const keepAlive = setInterval(() => {
      res.write(': ping\n\n');
    }, 15000);

    req.on('close', () => {
      clearInterval(keepAlive);
      pipelineEmitter.off(`article:${articleId}`, onEvent);
    });
  });

  api.post('/articles/:id/retry', (req, res) => {
    const id = Number(req.params.id);
    const article = db.prepare('SELECT * FROM articles WHERE id = ?').get(id) as Article | undefined;
    if (!article) {
      res.status(404).json({ error: 'Статья не найдена.' });
      return;
    }
    if (article.status === 'generating' || isPipelineRunning(id)) {
      res.status(409).json({ error: 'Конвейер уже выполняется для этой статьи.' });
      return;
    }
    db.prepare(`UPDATE articles SET next_retry_at = 0, retry_attempts = 0, error_message = '' WHERE id = ?`).run(id);
    const { mode } = (req.body || {}) as { mode?: 'resume' | 'restart' };
    const resume = mode !== 'restart';
    void runArticlePipeline(id, { resume });
    const updated = db
      .prepare(`SELECT a.*, n.name as niche_name, ag.name as agent_name FROM articles a JOIN niches n ON n.id = a.niche_id LEFT JOIN ai_agents ag ON ag.id = a.agent_id WHERE a.id = ?`)
      .get(id);
    res.status(202).json(updated);
  });

  api.post('/articles/:id/rerun', async (req, res) => {
    try {
      const id = Number(req.params.id);
      const { action } = (req.body || {}) as { action?: 'auto_clean' | 'stylist' | 'injector' | 'visuals' };
      if (!action) {
        res.status(400).json({ error: 'Укажите действие.' });
        return;
      }
      const updated = await rerunArticleStage(id, action);
      res.json(updated);
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : 'Ошибка дожима этапа.' });
    }
  });

  api.patch('/articles/:id', async (req, res) => {
    const id = Number(req.params.id);
    const article = db.prepare('SELECT * FROM articles WHERE id = ?').get(id) as Article | undefined;
    if (!article) {
      res.status(404).json({ error: 'Статья не найдена.' });
      return;
    }

    const { title, subtitle, rubric, preview_description, final_markdown, tags } = (req.body || {}) as {
      title?: string;
      subtitle?: string;
      rubric?: string;
      preview_description?: string;
      final_markdown?: string;
      tags?: string[];
    };

    const nextMd = final_markdown !== undefined ? final_markdown : article.final_markdown;
    const nextHtml = markdownToCleanHtml(nextMd);
    const ragSamples = db.prepare('SELECT * FROM rag_samples WHERE niche_id = ?').all(article.niche_id) as RagSample[];
    const report = runFinalValidator(nextMd, nextHtml, ragSamples, null);

    db.prepare(`
      UPDATE articles
      SET title = ?, subtitle = ?, rubric = ?, preview_description = ?, tags_json = ?,
          final_markdown = ?, final_html = ?, validator_json = ?, updated_at = datetime('now')
      WHERE id = ?
    `).run(
      title ?? article.title,
      subtitle ?? article.subtitle,
      rubric ?? article.rubric,
      preview_description ?? article.preview_description,
      tags ? JSON.stringify(tags) : article.tags_json,
      nextMd,
      nextHtml,
      JSON.stringify(report),
      id,
    );

    const updated = db
      .prepare(`SELECT a.*, n.name as niche_name, ag.name as agent_name FROM articles a JOIN niches n ON n.id = a.niche_id LEFT JOIN ai_agents ag ON ag.id = a.agent_id WHERE a.id = ?`)
      .get(id);
    res.json(updated);
  });

  api.delete('/articles/:id', (req, res) => {
    db.prepare('DELETE FROM articles WHERE id = ?').run(Number(req.params.id));
    res.json({ ok: true });
  });

  // Экспорт
  api.get('/articles/:id/export/:format', async (req, res) => {
    const id = Number(req.params.id);
    const format = req.params.format;
    const article = db.prepare('SELECT * FROM articles WHERE id = ?').get(id) as Article | undefined;
    if (!article) {
      res.status(404).json({ error: 'Статья не найдена.' });
      return;
    }

    const safeSlug = `dzen_article_${id}`;

    if (format === 'md') {
      const md = `# ${article.title}\n\n${article.subtitle ? `_${article.subtitle}_\n\n` : ''}${article.final_markdown}`;
      res.setHeader('Content-Type', 'text/markdown; charset=utf-8');
      res.setHeader('Content-Disposition', `attachment; filename="${safeSlug}.md"`);
      res.send(md);
      return;
    }

    if (format === 'html') {
      const html = buildFullDzenHtmlDocument(article);
      res.setHeader('Content-Type', 'text/html; charset=utf-8');
      res.setHeader('Content-Disposition', `attachment; filename="${safeSlug}.html"`);
      res.send(html);
      return;
    }

    if (format === 'docx') {
      const buf = await buildArticleDocxBuffer(article);
      res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document');
      res.setHeader('Content-Disposition', `attachment; filename="${safeSlug}.docx"`);
      res.send(buf);
      return;
    }

    if (format === 'zip') {
      const zipBuf = await buildArticleImagesZipBuffer(article);
      res.setHeader('Content-Type', 'application/zip');
      res.setHeader('Content-Disposition', `attachment; filename="${safeSlug}_images.zip"`);
      res.send(zipBuf);
      return;
    }

    res.status(400).json({ error: 'Неподдерживаемый формат экспорта.' });
  });

  api.post('/articles/:id/publish-telegram', async (req, res) => {
    const id = Number(req.params.id);
    const article = db.prepare('SELECT * FROM articles WHERE id = ?').get(id) as Article | undefined;
    if (!article) {
      res.status(404).json({ error: 'Статья не найдена.' });
      return;
    }
    const result = await publishArticleViaTelegram(article);
    res.json(result);
  });

  // ------------------------------------------------------------------
  // Настройки и диагностика провайдеров
  // ------------------------------------------------------------------
  api.get('/settings', (_req, res) => {
    res.json({
      settings: getSettings(),
      providers: getProviderStatuses(),
    });
  });

  api.put('/settings', (req, res) => {
    const next = updateSettings(req.body || {});
    res.json({
      settings: next,
      providers: getProviderStatuses(),
    });
  });

  api.post('/settings/test-provider', async (req, res) => {
    const current = getSettings();
    const override = (req.body || {}) as Partial<typeof current>;
    const candidate = { ...current, ...override };
    const result = await testTextProvider(candidate);
    res.status(result.ok ? 200 : 400).json(result);
  });

  api.get('/settings/ollama-models', async (req, res) => {
    const baseUrl = String(req.query.baseUrl || getSettings().ollama_base_url || 'http://127.0.0.1:11434/v1').trim();
    if (!/^https?:\/\//i.test(baseUrl)) {
      res.status(400).json({ models: [], error: 'Некорректный URL сервера Ollama.' });
      return;
    }
    const result = await fetchOllamaModels(baseUrl);
    res.json(result);
  });

  api.get('/settings/wormsoft-status', async (req, res) => {
    const force = req.query.force === '1';
    const result = await fetchWormsoftLimits(force);
    res.json(result);
  });

  api.get('/settings/wormsoft-models', async (_req, res) => {
    const result = await fetchWormsoftModels();
    res.json(result);
  });

  return api;
}

const MAX_CONCURRENT_PIPELINES = 2;

function startQueueWatchdog() {
  // Восстанавливаем «зависшие» после перезапуска сервера статьи обратно в очередь
  try {
    db.prepare(`UPDATE articles SET status = 'queued', next_retry_at = 0 WHERE status = 'generating'`).run();
  } catch (err) {
    console.error('Queue startup recovery error:', err);
  }

  let checking = false;
  const tick = async () => {
    if (checking) return;
    checking = true;
    try {
      const active = getActivePipelineCount();
      if (active >= MAX_CONCURRENT_PIPELINES) return;

      const nowSec = Math.floor(Date.now() / 1000);
      const slots = MAX_CONCURRENT_PIPELINES - active;
      const queuedRows = db
        .prepare(
          `SELECT id, retry_attempts, next_retry_at, error_message
           FROM articles
           WHERE status = 'queued' AND (next_retry_at = 0 OR next_retry_at <= ?)
           ORDER BY id ASC
           LIMIT ?`,
        )
        .all(nowSec, slots) as Array<{
        id: number;
        retry_attempts: number;
        next_retry_at: number;
        error_message: string;
      }>;

      if (queuedRows.length === 0) return;

      const settings = getSettings();
      // Если статья в паузе из-за исчерпания кредитов WormSoft, сначала проверяем обновление лимита
      const needsBalanceCheck =
        settings.text_provider === 'wormsoft' &&
        queuedRows.some((r) => r.retry_attempts > 0 && /balance_insufficient|кредиты|лимиты подписки/i.test(r.error_message || ''));

      if (needsBalanceCheck) {
        const ws = await fetchWormsoftLimits(true);
        if (ws.limits && ws.limits.totalLimit <= 0) {
          const nextReset =
            ws.limits.subscriptionLimitResetAt && ws.limits.subscriptionLimitResetAt > nowSec
              ? ws.limits.subscriptionLimitResetAt + 10
              : nowSec + 300;
          const resumeTimeStr = new Date(nextReset * 1000).toLocaleTimeString('ru-RU', {
            hour: '2-digit',
            minute: '2-digit',
          });
          for (const row of queuedRows) {
            if (row.retry_attempts > 0) {
              db.prepare(
                `UPDATE articles SET next_retry_at = ?, error_message = ?, updated_at = datetime('now') WHERE id = ?`,
              ).run(
                nextReset,
                `Ожидание обновления кредитов WormSoft (автопродолжение в ${resumeTimeStr})`,
                row.id,
              );
            }
          }
          return;
        }
      }

      for (const row of queuedRows) {
        if (!isPipelineRunning(row.id) && getActivePipelineCount() < MAX_CONCURRENT_PIPELINES) {
          void runArticlePipeline(row.id, { resume: true });
        }
      }
    } catch (err) {
      console.error('Queue watchdog tick error:', err);
    } finally {
      checking = false;
    }
  };

  setTimeout(() => void tick(), 3000);
  setInterval(() => void tick(), 20000);
}

async function startServer() {
  const app = express();
  app.use(cookieParser());

  // Redirect literal /dzen (without trailing slash) -> /dzen/
  app.use((req, res, next) => {
    if (req.method === 'GET' && req.originalUrl === '/dzen') {
      res.redirect(301, '/dzen/');
      return;
    }
    next();
  });

  // Serve generated article images under both /uploads/images and /dzen/uploads/images
  app.use('/uploads/images', express.static(UPLOADS_IMAGES_DIR));
  app.use('/dzen/uploads/images', express.static(UPLOADS_IMAGES_DIR));

  // Mount API routes on both /api and /dzen/api
  const apiRouter = buildApiRouter();
  app.use('/api', apiRouter);
  app.use('/dzen/api', apiRouter);

  if (!IS_PROD) {
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });

    // Rewrite /dzen/* requests in dev so Vite serves assets and index.html cleanly
    app.use('/dzen', (req, res, next) => {
      vite.middlewares(req, res, next);
    });
    app.use(vite.middlewares);
  } else {
    const distDir = path.resolve(process.cwd(), 'dist');
    const staticOptions = {
      redirect: false,
      index: false as const,
      setHeaders: (res: express.Response, filePath: string) => {
        if (filePath.endsWith('.html')) {
          res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate');
          res.setHeader('Pragma', 'no-cache');
          res.setHeader('Expires', '0');
        } else if (filePath.includes(`${path.sep}assets${path.sep}`)) {
          res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
        }
      },
    };
    app.use('/dzen', express.static(distDir, staticOptions));
    app.use('/', express.static(distDir, staticOptions));

    const sendSpa = (_req: express.Request, res: express.Response) => {
      const indexFile = path.join(distDir, 'index.html');
      if (fs.existsSync(indexFile)) {
        res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate');
        res.setHeader('Pragma', 'no-cache');
        res.setHeader('Expires', '0');
        res.sendFile(indexFile);
      } else {
        res.status(404).send('Frontend build not found.');
      }
    };

    app.get('/dzen/', sendSpa);
    app.get('/dzen/*', sendSpa);
    app.get('*', sendSpa);
  }

  app.listen(PORT, '0.0.0.0', () => {
    console.log(`Dzen AI Studio server listening on http://0.0.0.0:${PORT} (paths: / and /dzen/)`);
    startQueueWatchdog();
    startAgentTaskWatchdog();
  });
}

startServer().catch((err) => {
  console.error('Failed to start server:', err);
  process.exit(1);
});
