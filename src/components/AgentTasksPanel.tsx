import {
  ArrowDown,
  ArrowUp,
  Check,
  ChevronDown,
  ChevronUp,
  Download,
  KeyRound,
  ListOrdered,
  Pencil,
  Play,
  Plus,
  RefreshCw,
  RotateCcw,
  Rss,
  Save,
  Send,
  Settings2,
  Trash2,
  X,
} from 'lucide-react';
import { useEffect, useState, type FormEvent } from 'react';
import { apiFetch, authedApiUrl } from '../api';
import type {
  AiAgent,
  AiAgentTask,
  DleCategoryItem,
  DleConfigPublic,
  Niche,
  RssFeedItem,
} from '../types';

interface AgentTasksPanelProps {
  agent: AiAgent;
  niches: Niche[];
  tasks: AiAgentTask[];
  queueRunning: boolean;
  onTasksChange: (tasks: AiAgentTask[], queueRunning: boolean) => void;
  onRefreshAll: () => Promise<void>;
  onError: (msg: string) => void;
}

function parseRssUrls(rawJson: string): string[] {
  try {
    const arr = JSON.parse(rawJson || '[]');
    return Array.isArray(arr) ? arr.map(String) : [];
  } catch {
    return [];
  }
}

function formatTaskStatus(task: AiAgentTask): { label: string; toneClass: string } {
  switch (task.status) {
    case 'running':
      return { label: 'Выполняется...', toneClass: 'text-blue-700 dark:text-blue-400' };
    case 'completed':
      return { label: 'Выполнено', toneClass: 'text-emerald-700 dark:text-emerald-400' };
    case 'paused_limit':
      return { label: 'Пауза по лимиту', toneClass: 'text-amber-700 dark:text-amber-400' };
    case 'failed':
      return { label: 'Ошибка', toneClass: 'text-red-700 dark:text-red-400' };
    default:
      if (task.next_run_at > 0 && task.schedule_minutes > 0) {
        const timeStr = new Date(task.next_run_at * 1000).toLocaleTimeString('ru-RU', {
          hour: '2-digit',
          minute: '2-digit',
        });
        return { label: `Ожидание (след. в ${timeStr})`, toneClass: 'text-slate-600 dark:text-slate-300' };
      }
      return { label: 'В очереди', toneClass: 'text-slate-600 dark:text-slate-300' };
  }
}

function formatScheduleLabel(minutes: number): string {
  if (!minutes || minutes <= 0) return 'Разово';
  if (minutes < 60) return `Каждые ${minutes} мин`;
  if (minutes === 60) return 'Каждый час';
  if (minutes === 1440) return 'Раз в сутки';
  return `Каждые ${Math.round(minutes / 60)} ч`;
}

export function AgentTasksPanel({
  agent,
  niches,
  tasks,
  queueRunning,
  onTasksChange,
  onRefreshAll,
  onError,
}: AgentTasksPanelProps) {
  // Форма создания задания
  const [taskType, setTaskType] = useState<'manual' | 'rss'>('rss');
  const [title, setTitle] = useState('');
  const [inputText, setInputText] = useState('');
  const [rssUrlsText, setRssUrlsText] = useState('');
  const [rssKeywords, setRssKeywords] = useState('');
  const [maxItemsPerRun, setMaxItemsPerRun] = useState(1);
  const [fetchFullArticle, setFetchFullArticle] = useState(true);
  const [nicheId, setNicheId] = useState<number | ''>('');
  const [targetCharCount, setTargetCharCount] = useState(3500);
  const [autoPublishDle, setAutoPublishDle] = useState(true);
  const [dleCategory, setDleCategory] = useState('');
  const [scheduleMinutes, setScheduleMinutes] = useState(60);
  const [creatingTask, setCreatingTask] = useState(false);

  // Предпросмотр RSS при настройке задания
  const [testingRss, setTestingRss] = useState(false);
  const [rssPreviewItems, setRssPreviewItems] = useState<RssFeedItem[]>([]);
  const [rssPreviewErrors, setRssPreviewErrors] = useState<Array<{ url: string; error: string }>>([]);

  // Очередь и редактирование задания
  const [startingQueue, setStartingQueue] = useState(false);
  const [queueNotice, setQueueNotice] = useState('');
  const [editingTask, setEditingTask] = useState<AiAgentTask | null>(null);
  const [editTitle, setEditTitle] = useState('');
  const [editInput, setEditInput] = useState('');
  const [editRssText, setEditRssText] = useState('');
  const [editKeywords, setEditKeywords] = useState('');
  const [editMaxItems, setEditMaxItems] = useState(1);
  const [editFetchFull, setEditFetchFull] = useState(true);
  const [editAutoDle, setEditAutoDle] = useState(false);
  const [editDleCategory, setEditDleCategory] = useState('');
  const [editSchedule, setEditSchedule] = useState(0);
  const [savingEdit, setSavingEdit] = useState(false);

  // Настройки DLE 17.1 (simhost.org)
  const [dlePanelOpen, setDlePanelOpen] = useState(false);
  const [dleConfig, setDleConfig] = useState<DleConfigPublic | null>(null);
  const [dleSiteUrl, setDleSiteUrl] = useState('https://simhost.org');
  const [dleEndpointPath, setDleEndpointPath] = useState('/engine/ajax/controller.php?mod=dzenaipublisher');
  const [dleDefaultCat, setDleDefaultCat] = useState('1');
  const [dleAuthor, setDleAuthor] = useState('admin');
  const [dleApprove, setDleApprove] = useState(1);
  const [dleAllowMain, setDleAllowMain] = useState(1);
  const [dleNewApiKey, setDleNewApiKey] = useState('');
  const [savingDle, setSavingDle] = useState(false);
  const [testingDle, setTestingDle] = useState(false);
  const [dleTestResult, setDleTestResult] = useState<{
    ok: boolean;
    message: string;
    categories?: DleCategoryItem[];
  } | null>(null);

  useEffect(() => {
    apiFetch<DleConfigPublic>('/agents/dle/config')
      .then((cfg) => {
        setDleConfig(cfg);
        setDleSiteUrl(cfg.site_url || 'https://simhost.org');
        setDleEndpointPath(cfg.endpoint_path || '/engine/ajax/controller.php?mod=dzenaipublisher');
        setDleDefaultCat(cfg.default_category || '1');
        setDleAuthor(cfg.author || 'admin');
        setDleApprove(cfg.approve ? 1 : 0);
        setDleAllowMain(cfg.allow_main ? 1 : 0);
      })
      .catch(() => undefined);
  }, []);

  function splitRssLines(raw: string): string[] {
    return raw
      .split(/[\n,;\s]+/)
      .map((s) => s.trim())
      .filter((s) => /^https?:\/\//i.test(s));
  }

  async function handlePreviewRss() {
    const urls = splitRssLines(rssUrlsText);
    if (urls.length === 0) {
      onError('Добавьте хотя бы одну ссылку на RSS-ленту (начинающуюся с http:// или https://).');
      return;
    }
    setTestingRss(true);
    onError('');
    try {
      const res = await apiFetch<{ items: RssFeedItem[]; errors: Array<{ url: string; error: string }> }>(
        '/agents/rss-preview',
        {
          method: 'POST',
          body: JSON.stringify({ rss_urls: urls, rss_keywords: rssKeywords }),
        },
      );
      setRssPreviewItems(res.items || []);
      setRssPreviewErrors(res.errors || []);
    } catch (err) {
      onError(err instanceof Error ? err.message : 'Не удалось загрузить RSS-ленту.');
    } finally {
      setTestingRss(false);
    }
  }

  async function handleCreateTask(e: FormEvent) {
    e.preventDefault();
    const rssUrls = splitRssLines(rssUrlsText);
    if (taskType === 'rss' && rssUrls.length === 0) {
      onError('Укажите хотя бы один URL RSS-ленты в поле источников.');
      return;
    }
    if (taskType === 'manual' && !inputText.trim()) {
      onError('Введите текст задания или ссылку на статью.');
      return;
    }

    setCreatingTask(true);
    onError('');
    try {
      const created = await apiFetch<AiAgentTask>(`/agents/${agent.id}/tasks`, {
        method: 'POST',
        body: JSON.stringify({
          task_type: taskType,
          title: title.trim(),
          input_text: inputText.trim(),
          rss_urls: rssUrls,
          rss_keywords: rssKeywords.trim(),
          max_items_per_run: maxItemsPerRun,
          fetch_full_article: fetchFullArticle,
          niche_id: nicheId === '' ? null : Number(nicheId),
          target_char_count: targetCharCount,
          auto_publish_dle: autoPublishDle,
          dle_category: dleCategory.trim(),
          schedule_minutes: taskType === 'rss' ? scheduleMinutes : 0,
        }),
      });
      onTasksChange([...tasks, created], queueRunning);
      setTitle('');
      if (taskType === 'manual') {
        setInputText('');
      }
      setRssPreviewItems([]);
      setRssPreviewErrors([]);
      await onRefreshAll();
    } catch (err) {
      onError(err instanceof Error ? err.message : 'Не удалось добавить задание.');
    } finally {
      setCreatingTask(false);
    }
  }

  async function handleRunQueue(specificTaskId?: number) {
    setStartingQueue(true);
    setQueueNotice('');
    onError('');
    try {
      const res = await apiFetch<{ started: boolean; processed: number; message: string }>(
        `/agents/${agent.id}/tasks/run-queue`,
        {
          method: 'POST',
          body: JSON.stringify(specificTaskId ? { task_id: specificTaskId } : {}),
        },
      );
      setQueueNotice(res.message);
      const refreshed = await apiFetch<{ tasks: AiAgentTask[]; queueRunning: boolean }>(`/agents/${agent.id}/tasks`);
      onTasksChange(refreshed.tasks, refreshed.queueRunning);
      await onRefreshAll();
    } catch (err) {
      onError(err instanceof Error ? err.message : 'Не удалось запустить очередь заданий.');
    } finally {
      setStartingQueue(false);
    }
  }

  async function handleMoveTask(taskId: number, dir: 'up' | 'down') {
    try {
      const res = await apiFetch<{ tasks: AiAgentTask[]; queueRunning: boolean }>(
        `/agents/${agent.id}/tasks/${taskId}`,
        {
          method: 'PATCH',
          body: JSON.stringify({ move: dir }),
        },
      );
      onTasksChange(res.tasks, res.queueRunning);
    } catch (err) {
      onError(err instanceof Error ? err.message : 'Не удалось изменить порядок заданий.');
    }
  }

  async function handleResetTaskPending(taskId: number) {
    try {
      const res = await apiFetch<{ tasks: AiAgentTask[]; queueRunning: boolean }>(
        `/agents/${agent.id}/tasks/${taskId}`,
        {
          method: 'PATCH',
          body: JSON.stringify({ status: 'pending' }),
        },
      );
      onTasksChange(res.tasks, res.queueRunning);
    } catch (err) {
      onError(err instanceof Error ? err.message : 'Не удалось вернуть задание в очередь.');
    }
  }

  async function handleDeleteTask(taskId: number) {
    try {
      const res = await apiFetch<{ tasks: AiAgentTask[]; queueRunning: boolean }>(
        `/agents/${agent.id}/tasks/${taskId}`,
        {
          method: 'DELETE',
        },
      );
      onTasksChange(res.tasks, res.queueRunning);
      await onRefreshAll();
    } catch (err) {
      onError(err instanceof Error ? err.message : 'Не удалось удалить задание.');
    }
  }

  function openEditModal(task: AiAgentTask) {
    setEditingTask(task);
    setEditTitle(task.title);
    setEditInput(task.input_text);
    setEditRssText(parseRssUrls(task.rss_urls_json).join('\n'));
    setEditKeywords(task.rss_keywords || '');
    setEditMaxItems(task.max_items_per_run || 1);
    setEditFetchFull(task.fetch_full_article === 1);
    setEditAutoDle(task.auto_publish_dle === 1);
    setEditDleCategory(task.dle_category || '');
    setEditSchedule(task.schedule_minutes || 0);
  }

  async function handleSaveTaskEdit(e: FormEvent) {
    e.preventDefault();
    if (!editingTask) return;
    setSavingEdit(true);
    onError('');
    try {
      const res = await apiFetch<{ tasks: AiAgentTask[]; queueRunning: boolean }>(
        `/agents/${agent.id}/tasks/${editingTask.id}`,
        {
          method: 'PATCH',
          body: JSON.stringify({
            title: editTitle.trim(),
            input_text: editInput.trim(),
            rss_urls: editingTask.task_type === 'rss' ? splitRssLines(editRssText) : undefined,
            rss_keywords: editKeywords.trim(),
            max_items_per_run: editMaxItems,
            fetch_full_article: editFetchFull,
            auto_publish_dle: editAutoDle,
            dle_category: editDleCategory.trim(),
            schedule_minutes: editingTask.task_type === 'rss' ? editSchedule : 0,
          }),
        },
      );
      onTasksChange(res.tasks, res.queueRunning);
      setEditingTask(null);
    } catch (err) {
      onError(err instanceof Error ? err.message : 'Не удалось сохранить настройки задания.');
    } finally {
      setSavingEdit(false);
    }
  }

  async function handleSaveDleSettings(generateKey = false) {
    setSavingDle(true);
    setDleTestResult(null);
    onError('');
    try {
      const updated = await apiFetch<DleConfigPublic>('/agents/dle/config', {
        method: 'PUT',
        body: JSON.stringify({
          site_url: dleSiteUrl.trim(),
          endpoint_path: dleEndpointPath.trim(),
          default_category: dleDefaultCat.trim(),
          author: dleAuthor.trim(),
          approve: dleApprove,
          allow_main: dleAllowMain,
          ...(generateKey ? { generate_new_key: true } : dleNewApiKey.trim() ? { api_key: dleNewApiKey.trim() } : {}),
        }),
      });
      setDleConfig(updated);
      setDleNewApiKey('');
      setDleTestResult({
        ok: true,
        message: generateKey
          ? `Сгенерирован новый ключ (${updated.api_key_masked}). Скачайте ZIP плагина заново и установите на DLE.`
          : 'Настройки DLE 17.1 сохранены.',
      });
    } catch (err) {
      onError(err instanceof Error ? err.message : 'Не удалось сохранить настройки DLE.');
    } finally {
      setSavingDle(false);
    }
  }

  async function handleTestDleConnection() {
    setTestingDle(true);
    setDleTestResult(null);
    try {
      const res = await apiFetch<{
        ok: boolean;
        message: string;
        dle_version?: string;
        categories?: DleCategoryItem[];
      }>('/agents/dle/test', { method: 'POST' });
      setDleTestResult({ ok: res.ok, message: res.message, categories: res.categories });
    } catch (err) {
      setDleTestResult({
        ok: false,
        message: err instanceof Error ? err.message : 'Не удалось подключиться к DLE 17.1.',
      });
    } finally {
      setTestingDle(false);
    }
  }

  const readyCount = tasks.filter((t) => t.status === 'pending' || t.status === 'paused_limit').length;

  return (
    <div className="p-6 space-y-6">
      {/* Панель интеграции DLE 17.1 (simhost.org) */}
      <div className="border border-slate-200 dark:border-slate-800 rounded-xl bg-slate-50/70 dark:bg-slate-950/60 overflow-hidden">
        <button
          type="button"
          onClick={() => setDlePanelOpen((v) => !v)}
          className="w-full px-4 py-3 flex items-center justify-between gap-3 text-left hover:bg-slate-100/70 dark:hover:bg-slate-900/60 transition-colors"
        >
          <div className="flex items-center gap-2.5 min-w-0">
            <Settings2 className="w-4 h-4 text-blue-700 dark:text-blue-400 shrink-0" />
            <div className="min-w-0">
              <div className="text-xs font-semibold text-slate-900 dark:text-slate-100 truncate">
                Автопубликация в DLE 17.1 · {dleConfig?.site_url || 'https://simhost.org'}
              </div>
              <div className="text-[11px] text-slate-500 dark:text-slate-400 font-mono truncate">
                {dleConfig?.api_key_configured
                  ? `Ключ настроен (${dleConfig.api_key_masked}, ${dleConfig.api_key_source === 'env' ? '.env' : 'сервер'}) · Категория ID ${dleConfig.default_category}`
                  : 'Ключ не задан — сгенерируйте ключ и скачайте плагин DLE 17.1 (.zip)'}
              </div>
            </div>
          </div>
          <div className="flex items-center gap-2 shrink-0 text-xs text-slate-500 dark:text-slate-400">
            <span>{dlePanelOpen ? 'Скрыть' : 'Настроить плагин DLE'}</span>
            {dlePanelOpen ? <ChevronUp className="w-4 h-4" /> : <ChevronDown className="w-4 h-4" />}
          </div>
        </button>

        {dlePanelOpen && (
          <div className="p-4 border-t border-slate-200 dark:border-slate-800 space-y-4 bg-white dark:bg-slate-900">
            <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
              <div className="space-y-1">
                <label className="block text-[11px] font-medium text-slate-600 dark:text-slate-400">URL сайта DLE 17.1</label>
                <input
                  type="url"
                  value={dleSiteUrl}
                  onChange={(e) => setDleSiteUrl(e.target.value)}
                  placeholder="https://simhost.org"
                  className="w-full px-3 py-2 text-xs font-mono bg-slate-50 dark:bg-slate-950 text-slate-900 dark:text-slate-100 border border-slate-300 dark:border-slate-700 rounded-lg"
                />
              </div>
              <div className="space-y-1">
                <label className="block text-[11px] font-medium text-slate-600 dark:text-slate-400">Путь плагина в DLE</label>
                <input
                  type="text"
                  value={dleEndpointPath}
                  onChange={(e) => setDleEndpointPath(e.target.value)}
                  className="w-full px-3 py-2 text-xs font-mono bg-slate-50 dark:bg-slate-950 text-slate-900 dark:text-slate-100 border border-slate-300 dark:border-slate-700 rounded-lg"
                />
              </div>
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-4 gap-3">
              <div className="space-y-1">
                <label className="block text-[11px] font-medium text-slate-600 dark:text-slate-400">Категория по ум. (ID)</label>
                <input
                  type="text"
                  value={dleDefaultCat}
                  onChange={(e) => setDleDefaultCat(e.target.value)}
                  placeholder="1"
                  className="w-full px-3 py-2 text-xs font-mono bg-slate-50 dark:bg-slate-950 text-slate-900 dark:text-slate-100 border border-slate-300 dark:border-slate-700 rounded-lg"
                />
              </div>
              <div className="space-y-1">
                <label className="block text-[11px] font-medium text-slate-600 dark:text-slate-400">Логин автора в DLE</label>
                <input
                  type="text"
                  value={dleAuthor}
                  onChange={(e) => setDleAuthor(e.target.value)}
                  placeholder="admin"
                  className="w-full px-3 py-2 text-xs bg-slate-50 dark:bg-slate-950 text-slate-900 dark:text-slate-100 border border-slate-300 dark:border-slate-700 rounded-lg"
                />
              </div>
              <div className="space-y-1">
                <label className="block text-[11px] font-medium text-slate-600 dark:text-slate-400">Публикация</label>
                <select
                  value={String(dleApprove)}
                  onChange={(e) => setDleApprove(Number(e.target.value))}
                  className="w-full px-3 py-2 text-xs bg-slate-50 dark:bg-slate-950 text-slate-900 dark:text-slate-100 border border-slate-300 dark:border-slate-700 rounded-lg"
                >
                  <option value="1">Сразу на сайт (approve=1)</option>
                  <option value="0">На модерацию (approve=0)</option>
                </select>
              </div>
              <div className="space-y-1">
                <label className="block text-[11px] font-medium text-slate-600 dark:text-slate-400">На главную</label>
                <select
                  value={String(dleAllowMain)}
                  onChange={(e) => setDleAllowMain(Number(e.target.value))}
                  className="w-full px-3 py-2 text-xs bg-slate-50 dark:bg-slate-950 text-slate-900 dark:text-slate-100 border border-slate-300 dark:border-slate-700 rounded-lg"
                >
                  <option value="1">Выводить на главной</option>
                  <option value="0">Только в категории</option>
                </select>
              </div>
            </div>

            <div className="grid grid-cols-1 md:grid-cols-2 gap-3 items-end">
              <div className="space-y-1">
                <label className="block text-[11px] font-medium text-slate-600 dark:text-slate-400">
                  Секретный ключ плагина (оставьте пустым, чтобы не менять)
                </label>
                <input
                  type="password"
                  value={dleNewApiKey}
                  onChange={(e) => setDleNewApiKey(e.target.value)}
                  placeholder={dleConfig?.api_key_configured ? `Текущий: ${dleConfig.api_key_masked}` : 'Введите ключ или нажмите «Сгенерировать»'}
                  className="w-full px-3 py-2 text-xs font-mono bg-slate-50 dark:bg-slate-950 text-slate-900 dark:text-slate-100 border border-slate-300 dark:border-slate-700 rounded-lg"
                />
              </div>

              <div className="flex flex-wrap items-center gap-2">
                <button
                  type="button"
                  disabled={savingDle}
                  onClick={() => void handleSaveDleSettings(true)}
                  className="px-3 py-2 text-xs font-medium bg-slate-100 dark:bg-slate-800 hover:bg-slate-200 dark:hover:bg-slate-700 text-slate-800 dark:text-slate-200 rounded-lg inline-flex items-center gap-1.5 whitespace-nowrap"
                >
                  <KeyRound className="w-3.5 h-3.5" />
                  Сгенерировать ключ
                </button>
                <button
                  type="button"
                  disabled={savingDle}
                  onClick={() => void handleSaveDleSettings(false)}
                  className="px-3 py-2 text-xs font-medium bg-blue-700 hover:bg-blue-800 dark:bg-blue-600 dark:hover:bg-blue-500 text-white rounded-lg inline-flex items-center gap-1.5 whitespace-nowrap"
                >
                  <Save className="w-3.5 h-3.5" />
                  Сохранить
                </button>
              </div>
            </div>

            <div className="pt-2 border-t border-slate-200 dark:border-slate-800 flex flex-wrap items-center justify-between gap-2">
              <div className="flex flex-wrap items-center gap-2">
                <a
                  href={authedApiUrl('/agents/dle-plugin/download')}
                  download="dzen-ai-publisher-dle17.zip"
                  className="px-3.5 py-2 text-xs font-medium bg-slate-900 dark:bg-slate-800 hover:bg-slate-800 dark:hover:bg-slate-700 text-white rounded-lg inline-flex items-center gap-1.5 whitespace-nowrap"
                >
                  <Download className="w-3.5 h-3.5" />
                  Скачать плагин DLE 17.1 (.zip)
                </a>
                <button
                  type="button"
                  disabled={testingDle}
                  onClick={() => void handleTestDleConnection()}
                  className="px-3.5 py-2 text-xs font-medium bg-slate-100 dark:bg-slate-800 hover:bg-slate-200 dark:hover:bg-slate-700 text-slate-800 dark:text-slate-200 rounded-lg inline-flex items-center gap-1.5 whitespace-nowrap"
                >
                  {testingDle ? <RefreshCw className="w-3.5 h-3.5 animate-spin" /> : <Send className="w-3.5 h-3.5" />}
                  {testingDle ? 'Проверка...' : 'Проверить подключение'}
                </button>
              </div>
              <span className="text-[11px] text-slate-500 dark:text-slate-400">
                В DLE: Утилиты → Управление плагинами → Загрузить плагин (.zip)
              </span>
            </div>

            {dleTestResult && (
              <div
                className={`p-3 rounded-lg text-xs border space-y-2 ${
                  dleTestResult.ok
                    ? 'bg-emerald-50 dark:bg-emerald-950/30 border-emerald-200 dark:border-emerald-900 text-emerald-800 dark:text-emerald-300'
                    : 'bg-amber-50 dark:bg-amber-950/30 border-amber-200 dark:border-amber-900 text-amber-800 dark:text-amber-300'
                }`}
              >
                <div>{dleTestResult.message}</div>
                {dleTestResult.categories && dleTestResult.categories.length > 0 && (
                  <div className="text-[11px] text-slate-700 dark:text-slate-300">
                    <span className="font-medium">Категории сайта (нажмите ID для подстановки): </span>
                    <span className="inline-flex flex-wrap gap-1.5 mt-1">
                      {dleTestResult.categories.map((cat) => (
                        <button
                          key={cat.id}
                          type="button"
                          onClick={() => setDleCategory(cat.id)}
                          className="px-2 py-0.5 bg-white dark:bg-slate-900 border border-slate-300 dark:border-slate-700 rounded font-mono hover:border-blue-600"
                        >
                          {cat.id}: {cat.name}
                        </button>
                      ))}
                    </span>
                  </div>
                )}
              </div>
            )}
          </div>
        )}
      </div>

      {/* Добавление нового задания в последовательную очередь */}
      <form
        onSubmit={handleCreateTask}
        className="border border-slate-200 dark:border-slate-800 rounded-xl p-4 space-y-4 bg-white dark:bg-slate-900"
      >
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <h3 className="text-sm font-semibold text-slate-900 dark:text-slate-100">
              Добавить задание в последовательную очередь
            </h3>
            <p className="text-xs text-slate-500 dark:text-slate-400">
              Агент выполняет задания строго по порядку сверху вниз — по ссылке/тексту или через RSS-парсер с автопостингом на DLE 17.1.
            </p>
          </div>

          <div className="flex items-center gap-1 p-1 bg-slate-100 dark:bg-slate-950 rounded-lg">
            <button
              type="button"
              onClick={() => setTaskType('rss')}
              className={`px-3 py-1.5 text-xs font-medium rounded-md inline-flex items-center gap-1.5 whitespace-nowrap ${
                taskType === 'rss'
                  ? 'bg-white dark:bg-slate-800 text-slate-900 dark:text-slate-100 shadow-sm'
                  : 'text-slate-600 dark:text-slate-400'
              }`}
            >
              <Rss className="w-3.5 h-3.5" />
              RSS-новости + DLE
            </button>
            <button
              type="button"
              onClick={() => setTaskType('manual')}
              className={`px-3 py-1.5 text-xs font-medium rounded-md inline-flex items-center gap-1.5 whitespace-nowrap ${
                taskType === 'manual'
                  ? 'bg-white dark:bg-slate-800 text-slate-900 dark:text-slate-100 shadow-sm'
                  : 'text-slate-600 dark:text-slate-400'
              }`}
            >
              <ListOrdered className="w-3.5 h-3.5" />
              Текст / ссылка
            </button>
          </div>
        </div>

        <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
          <div className="space-y-1">
            <label className="block text-[11px] font-medium text-slate-600 dark:text-slate-400">
              Название задания (необязательно)
            </label>
            <input
              type="text"
              value={title}
              onChange={(e) => setTitle(e.target.value)}
              maxLength={140}
              placeholder={taskType === 'rss' ? 'Напр.: Игровые новости -> simhost.org' : 'Напр.: Обзор обновления движка'}
              className="w-full px-3 py-2 text-xs bg-slate-50 dark:bg-slate-950 text-slate-900 dark:text-slate-100 border border-slate-300 dark:border-slate-700 rounded-lg"
            />
          </div>

          <div className="grid grid-cols-2 gap-2">
            <div className="space-y-1">
              <label className="block text-[11px] font-medium text-slate-600 dark:text-slate-400">Ниша (опционально)</label>
              <select
                value={nicheId}
                onChange={(e) => setNicheId(e.target.value ? Number(e.target.value) : '')}
                className="w-full px-2.5 py-2 text-xs bg-slate-50 dark:bg-slate-950 text-slate-900 dark:text-slate-100 border border-slate-300 dark:border-slate-700 rounded-lg"
              >
                <option value="">Без ниши</option>
                {niches.map((n) => (
                  <option key={n.id} value={n.id}>
                    {n.name}
                  </option>
                ))}
              </select>
            </div>
            <div className="space-y-1">
              <label className="block text-[11px] font-medium text-slate-600 dark:text-slate-400">Объём (~зн.)</label>
              <select
                value={targetCharCount}
                onChange={(e) => setTargetCharCount(Number(e.target.value))}
                className="w-full px-2.5 py-2 text-xs font-mono tabular-nums bg-slate-50 dark:bg-slate-950 text-slate-900 dark:text-slate-100 border border-slate-300 dark:border-slate-700 rounded-lg"
              >
                <option value={2000}>~2 000 зн.</option>
                <option value={3500}>~3 500 зн.</option>
                <option value={4500}>~4 500 зн.</option>
                <option value={6500}>~6 500 зн.</option>
              </select>
            </div>
          </div>
        </div>

        {taskType === 'rss' && (
          <div className="space-y-3 p-3.5 bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-800 rounded-xl">
            <div className="space-y-1">
              <div className="flex items-center justify-between gap-2">
                <label className="text-xs font-medium text-slate-700 dark:text-slate-300">
                  Источники RSS для парсера (по одной ссылке в строке)
                </label>
                <button
                  type="button"
                  disabled={testingRss}
                  onClick={() => void handlePreviewRss()}
                  className="px-2.5 py-1 text-[11px] font-medium bg-white dark:bg-slate-900 border border-slate-300 dark:border-slate-700 hover:bg-slate-100 dark:hover:bg-slate-800 text-slate-700 dark:text-slate-200 rounded-md inline-flex items-center gap-1"
                >
                  {testingRss ? <RefreshCw className="w-3 h-3 animate-spin" /> : <Rss className="w-3 h-3" />}
                  {testingRss ? 'Загрузка...' : 'Проверить RSS'}
                </button>
              </div>
              <textarea
                rows={3}
                value={rssUrlsText}
                onChange={(e) => setRssUrlsText(e.target.value)}
                required
                placeholder={'https://habr.com/ru/rss/all/all/\nhttps://3dnews.ru/news/rss/'}
                className="w-full p-2.5 text-xs font-mono bg-white dark:bg-slate-900 text-slate-900 dark:text-slate-100 border border-slate-300 dark:border-slate-700 rounded-lg"
              />
            </div>

            {rssPreviewErrors.length > 0 && (
              <div className="text-xs text-amber-700 dark:text-amber-400 space-y-0.5">
                {rssPreviewErrors.map((er, i) => (
                  <div key={i}>
                    {er.url}: {er.error}
                  </div>
                ))}
              </div>
            )}

            {rssPreviewItems.length > 0 && (
              <div className="border border-slate-200 dark:border-slate-800 rounded-lg bg-white dark:bg-slate-900 divide-y divide-slate-100 dark:divide-slate-800 max-h-40 overflow-y-auto">
                {rssPreviewItems.slice(0, 6).map((item, idx) => (
                  <div key={`${item.guid}-${idx}`} className="px-3 py-2 text-xs flex items-center justify-between gap-2">
                    <span className="truncate text-slate-800 dark:text-slate-200">{item.title}</span>
                    {item.pubDate && (
                      <span className="text-[11px] text-slate-400 shrink-0 font-mono">{item.pubDate.slice(0, 16)}</span>
                    )}
                  </div>
                ))}
              </div>
            )}

            <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
              <div className="space-y-1">
                <label className="block text-[11px] text-slate-500 dark:text-slate-400">
                  Фильтр по ключевым словам (через запятую)
                </label>
                <input
                  type="text"
                  value={rssKeywords}
                  onChange={(e) => setRssKeywords(e.target.value)}
                  placeholder="сервер, хостинг, linux, игры..."
                  className="w-full px-2.5 py-1.5 text-xs bg-white dark:bg-slate-900 text-slate-900 dark:text-slate-100 border border-slate-300 dark:border-slate-700 rounded-lg"
                />
              </div>

              <div className="space-y-1">
                <label className="block text-[11px] text-slate-500 dark:text-slate-400">Новостей за один проход</label>
                <select
                  value={maxItemsPerRun}
                  onChange={(e) => setMaxItemsPerRun(Number(e.target.value))}
                  className="w-full px-2.5 py-1.5 text-xs font-mono tabular-nums bg-white dark:bg-slate-900 text-slate-900 dark:text-slate-100 border border-slate-300 dark:border-slate-700 rounded-lg"
                >
                  <option value={1}>1 свежая новость</option>
                  <option value={2}>2 новости подряд</option>
                  <option value={3}>3 новости подряд</option>
                  <option value={5}>5 новостей подряд</option>
                </select>
              </div>

              <div className="space-y-1">
                <label className="block text-[11px] text-slate-500 dark:text-slate-400">Автоповтор RSS</label>
                <select
                  value={scheduleMinutes}
                  onChange={(e) => setScheduleMinutes(Number(e.target.value))}
                  className="w-full px-2.5 py-1.5 text-xs bg-white dark:bg-slate-900 text-slate-900 dark:text-slate-100 border border-slate-300 dark:border-slate-700 rounded-lg"
                >
                  <option value={0}>Разово (только в очереди)</option>
                  <option value={15}>Каждые 15 минут</option>
                  <option value={30}>Каждые 30 минут</option>
                  <option value={60}>Каждый час</option>
                  <option value={180}>Каждые 3 часа</option>
                  <option value={360}>Каждые 6 часов</option>
                  <option value={1440}>Раз в сутки</option>
                </select>
              </div>
            </div>

            <label className="inline-flex items-center gap-2 text-xs text-slate-700 dark:text-slate-300 cursor-pointer">
              <input
                type="checkbox"
                checked={fetchFullArticle}
                onChange={(e) => setFetchFullArticle(e.target.checked)}
                className="rounded border-slate-300"
              />
              Дочитывать полный текст новости по ссылке из RSS (если сайт не блокирует парсинг)
            </label>
          </div>
        )}

        <div className="space-y-1">
          <label className="block text-[11px] font-medium text-slate-600 dark:text-slate-400">
            {taskType === 'rss'
              ? 'Дополнительная установка для переработки новости (опционально)'
              : 'Задание агенту (ссылка на сайт, инфоповод или тезисы)'}
          </label>
          <textarea
            rows={taskType === 'rss' ? 2 : 3}
            value={inputText}
            onChange={(e) => setInputText(e.target.value)}
            required={taskType === 'manual'}
            placeholder={
              taskType === 'rss'
                ? 'Напр.: Перепиши новость живым языком для аудитории simhost.org, добавь краткий вывод для администраторов серверов.'
                : 'Вставьте URL, тему, инфоповод или факты для написания статьи...'
            }
            className="w-full p-2.5 text-xs bg-slate-50 dark:bg-slate-950 text-slate-900 dark:text-slate-100 border border-slate-300 dark:border-slate-700 rounded-lg"
          />
        </div>

        <div className="flex flex-wrap items-center justify-between gap-3 pt-1">
          <div className="flex flex-wrap items-center gap-3">
            <label className="inline-flex items-center gap-2 text-xs text-slate-700 dark:text-slate-300 cursor-pointer">
              <input
                type="checkbox"
                checked={autoPublishDle}
                onChange={(e) => setAutoPublishDle(e.target.checked)}
                className="rounded border-slate-300"
              />
              Автопубликовать в DLE 17.1 ({dleConfig?.site_url || 'simhost.org'})
            </label>

            {autoPublishDle && (
              <input
                type="text"
                value={dleCategory}
                onChange={(e) => setDleCategory(e.target.value)}
                placeholder={`ID категории (ум. ${dleConfig?.default_category || '1'})`}
                className="w-44 px-2.5 py-1.5 text-xs font-mono bg-slate-50 dark:bg-slate-950 text-slate-900 dark:text-slate-100 border border-slate-300 dark:border-slate-700 rounded-lg"
              />
            )}
          </div>

          <button
            type="submit"
            disabled={creatingTask}
            className="px-4 py-2 text-xs font-medium bg-blue-700 hover:bg-blue-800 dark:bg-blue-600 dark:hover:bg-blue-500 disabled:opacity-50 text-white rounded-lg inline-flex items-center gap-1.5 whitespace-nowrap"
          >
            <Plus className="w-3.5 h-3.5" />
            {creatingTask ? 'Добавление...' : 'Добавить в очередь'}
          </button>
        </div>
      </form>

      {/* Список последовательных заданий */}
      <div className="space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <h3 className="text-sm font-semibold text-slate-900 dark:text-slate-100">
              Очередь заданий ({tasks.length})
            </h3>
            <p className="text-xs text-slate-500 dark:text-slate-400">
              {queueRunning
                ? 'Агент последовательно выполняет задания очереди...'
                : readyCount > 0
                  ? `Готово к запуску: ${readyCount} шт.`
                  : 'Новые задания выполняются сверху вниз в заданном порядке.'}
            </p>
          </div>

          <button
            type="button"
            disabled={startingQueue || queueRunning || readyCount === 0}
            onClick={() => void handleRunQueue()}
            className="px-4 py-2 text-xs font-medium bg-slate-900 dark:bg-blue-600 hover:bg-slate-800 dark:hover:bg-blue-500 disabled:opacity-50 text-white rounded-lg inline-flex items-center gap-1.5 whitespace-nowrap"
          >
            {queueRunning || startingQueue ? (
              <RefreshCw className="w-3.5 h-3.5 animate-spin" />
            ) : (
              <Play className="w-3.5 h-3.5" />
            )}
            {queueRunning ? 'Очередь выполняется...' : 'Запустить очередь'}
          </button>
        </div>

        {queueNotice && (
          <div className="p-3 text-xs bg-blue-50 dark:bg-blue-950/30 border border-blue-200 dark:border-blue-900 text-blue-800 dark:text-blue-300 rounded-lg">
            {queueNotice}
          </div>
        )}

        {tasks.length === 0 ? (
          <div className="py-8 text-center text-xs text-slate-500 dark:text-slate-400 border border-slate-200 dark:border-slate-800 rounded-xl">
            У этого агента пока нет заданий в очереди. Добавьте текстовое/URL задание или RSS-ленту выше.
          </div>
        ) : (
          <div className="border border-slate-200 dark:border-slate-800 rounded-xl divide-y divide-slate-200 dark:divide-slate-800">
            {tasks.map((task, idx) => {
              const statusMeta = formatTaskStatus(task);
              const rssList = parseRssUrls(task.rss_urls_json);

              return (
                <div key={task.id} className="p-4 space-y-2">
                  <div className="flex flex-wrap items-start justify-between gap-3">
                    <div className="min-w-0 flex-1 space-y-1">
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="text-[11px] font-mono tabular-nums text-slate-400">#{idx + 1}</span>
                        <span className="text-xs font-semibold text-slate-900 dark:text-slate-100">{task.title}</span>
                        <span className="text-[11px] font-mono text-slate-500 dark:text-slate-400">
                          {task.task_type === 'rss' ? `RSS (${rssList.length} ист.)` : 'Текст / URL'}
                        </span>
                        {task.auto_publish_dle === 1 && (
                          <span className="text-[11px] font-mono text-blue-700 dark:text-blue-400">
                            → DLE кат.{task.dle_category || dleConfig?.default_category || '1'}
                          </span>
                        )}
                      </div>

                      <div className="text-[11px] text-slate-500 dark:text-slate-400 flex flex-wrap items-center gap-2 font-mono tabular-nums">
                        <span className={`font-sans font-medium ${statusMeta.toneClass}`}>{statusMeta.label}</span>
                        <span aria-hidden="true">·</span>
                        <span>{formatScheduleLabel(task.schedule_minutes)}</span>
                        <span aria-hidden="true">·</span>
                        <span>Запусков: {task.runs_count}</span>
                        {task.niche_name && (
                          <>
                            <span aria-hidden="true">·</span>
                            <span className="font-sans">{task.niche_name}</span>
                          </>
                        )}
                      </div>

                      {task.task_type === 'rss' && rssList.length > 0 && (
                        <div className="text-[11px] font-mono text-slate-400 truncate">
                          {rssList.join(' · ')}
                        </div>
                      )}

                      {task.last_error && (
                        <div className="text-xs text-amber-700 dark:text-amber-400">{task.last_error}</div>
                      )}
                    </div>

                    <div className="flex items-center gap-1 shrink-0">
                      <button
                        type="button"
                        disabled={queueRunning || task.status === 'running'}
                        onClick={() => void handleRunQueue(task.id)}
                        title="Выполнить это задание сейчас"
                        className="p-1.5 text-slate-500 hover:text-blue-700 dark:hover:text-blue-400 disabled:opacity-30 rounded-md"
                      >
                        <Play className="w-3.5 h-3.5" />
                      </button>
                      {(task.status === 'completed' || task.status === 'failed' || task.status === 'paused_limit') && (
                        <button
                          type="button"
                          onClick={() => void handleResetTaskPending(task.id)}
                          title="Вернуть в очередь"
                          className="p-1.5 text-slate-500 hover:text-emerald-700 dark:hover:text-emerald-400 rounded-md"
                        >
                          <RotateCcw className="w-3.5 h-3.5" />
                        </button>
                      )}
                      <button
                        type="button"
                        disabled={idx === 0}
                        onClick={() => void handleMoveTask(task.id, 'up')}
                        title="Выше в очереди"
                        className="p-1.5 text-slate-400 hover:text-slate-700 dark:hover:text-slate-200 disabled:opacity-30 rounded-md"
                      >
                        <ArrowUp className="w-3.5 h-3.5" />
                      </button>
                      <button
                        type="button"
                        disabled={idx === tasks.length - 1}
                        onClick={() => void handleMoveTask(task.id, 'down')}
                        title="Ниже в очереди"
                        className="p-1.5 text-slate-400 hover:text-slate-700 dark:hover:text-slate-200 disabled:opacity-30 rounded-md"
                      >
                        <ArrowDown className="w-3.5 h-3.5" />
                      </button>
                      <button
                        type="button"
                        onClick={() => openEditModal(task)}
                        title="Редактировать задание и источники"
                        className="p-1.5 text-slate-500 hover:text-blue-700 dark:hover:text-blue-400 rounded-md"
                      >
                        <Pencil className="w-3.5 h-3.5" />
                      </button>
                      <button
                        type="button"
                        onClick={() => void handleDeleteTask(task.id)}
                        title="Удалить задание"
                        className="p-1.5 text-slate-400 hover:text-red-600 dark:hover:text-red-400 rounded-md"
                      >
                        <Trash2 className="w-3.5 h-3.5" />
                      </button>
                    </div>
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </div>

      {/* Модальное окно редактирования задания */}
      {editingTask && (
        <div
          className="fixed inset-0 z-50 bg-slate-950/70 flex items-center justify-center p-4"
          onClick={() => setEditingTask(null)}
        >
          <div
            className="w-full max-w-xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl p-6 space-y-4 max-h-[90vh] overflow-y-auto"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-start justify-between gap-3">
              <h3 className="text-base font-semibold text-slate-900 dark:text-slate-100">
                Редактирование задания
              </h3>
              <button
                type="button"
                onClick={() => setEditingTask(null)}
                className="p-1 text-slate-400 hover:text-slate-700 dark:hover:text-slate-200 rounded-lg"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <form onSubmit={handleSaveTaskEdit} className="space-y-3">
              <div className="space-y-1">
                <label className="block text-xs font-medium text-slate-600 dark:text-slate-400">Название</label>
                <input
                  type="text"
                  value={editTitle}
                  onChange={(e) => setEditTitle(e.target.value)}
                  required
                  className="w-full px-3 py-2 text-xs bg-slate-50 dark:bg-slate-950 text-slate-900 dark:text-slate-100 border border-slate-300 dark:border-slate-700 rounded-lg"
                />
              </div>

              {editingTask.task_type === 'rss' && (
                <>
                  <div className="space-y-1">
                    <label className="block text-xs font-medium text-slate-600 dark:text-slate-400">
                      RSS-источники (по одному в строке)
                    </label>
                    <textarea
                      rows={4}
                      value={editRssText}
                      onChange={(e) => setEditRssText(e.target.value)}
                      required
                      className="w-full p-2.5 text-xs font-mono bg-slate-50 dark:bg-slate-950 text-slate-900 dark:text-slate-100 border border-slate-300 dark:border-slate-700 rounded-lg"
                    />
                  </div>
                  <div className="grid grid-cols-1 sm:grid-cols-3 gap-2.5">
                    <div className="space-y-1">
                      <label className="block text-[11px] text-slate-500">Ключевые слова</label>
                      <input
                        type="text"
                        value={editKeywords}
                        onChange={(e) => setEditKeywords(e.target.value)}
                        className="w-full px-2.5 py-1.5 text-xs bg-slate-50 dark:bg-slate-950 text-slate-900 dark:text-slate-100 border border-slate-300 dark:border-slate-700 rounded-lg"
                      />
                    </div>
                    <div className="space-y-1">
                      <label className="block text-[11px] text-slate-500">Статей за запуск</label>
                      <select
                        value={editMaxItems}
                        onChange={(e) => setEditMaxItems(Number(e.target.value))}
                        className="w-full px-2.5 py-1.5 text-xs bg-slate-50 dark:bg-slate-950 text-slate-900 dark:text-slate-100 border border-slate-300 dark:border-slate-700 rounded-lg"
                      >
                        <option value={1}>1</option>
                        <option value={2}>2</option>
                        <option value={3}>3</option>
                        <option value={5}>5</option>
                      </select>
                    </div>
                    <div className="space-y-1">
                      <label className="block text-[11px] text-slate-500">Интервал</label>
                      <select
                        value={editSchedule}
                        onChange={(e) => setEditSchedule(Number(e.target.value))}
                        className="w-full px-2.5 py-1.5 text-xs bg-slate-50 dark:bg-slate-950 text-slate-900 dark:text-slate-100 border border-slate-300 dark:border-slate-700 rounded-lg"
                      >
                        <option value={0}>Разово</option>
                        <option value={15}>15 мин</option>
                        <option value={30}>30 мин</option>
                        <option value={60}>1 час</option>
                        <option value={180}>3 часа</option>
                        <option value={360}>6 часов</option>
                        <option value={1440}>24 часа</option>
                      </select>
                    </div>
                  </div>
                  <label className="inline-flex items-center gap-2 text-xs text-slate-700 dark:text-slate-300">
                    <input
                      type="checkbox"
                      checked={editFetchFull}
                      onChange={(e) => setEditFetchFull(e.target.checked)}
                      className="rounded border-slate-300"
                    />
                    Дочитывать полный текст по ссылке из RSS
                  </label>
                </>
              )}

              <div className="space-y-1">
                <label className="block text-xs font-medium text-slate-600 dark:text-slate-400">
                  {editingTask.task_type === 'rss' ? 'Доп. инструкция к новости' : 'Текст задания / ссылка'}
                </label>
                <textarea
                  rows={3}
                  value={editInput}
                  onChange={(e) => setEditInput(e.target.value)}
                  className="w-full p-2.5 text-xs bg-slate-50 dark:bg-slate-950 text-slate-900 dark:text-slate-100 border border-slate-300 dark:border-slate-700 rounded-lg"
                />
              </div>

              <div className="flex flex-wrap items-center gap-3">
                <label className="inline-flex items-center gap-2 text-xs text-slate-700 dark:text-slate-300">
                  <input
                    type="checkbox"
                    checked={editAutoDle}
                    onChange={(e) => setEditAutoDle(e.target.checked)}
                    className="rounded border-slate-300"
                  />
                  Автопубликовать в DLE 17.1
                </label>
                {editAutoDle && (
                  <input
                    type="text"
                    value={editDleCategory}
                    onChange={(e) => setEditDleCategory(e.target.value)}
                    placeholder="ID категории DLE"
                    className="w-36 px-2.5 py-1.5 text-xs font-mono bg-slate-50 dark:bg-slate-950 text-slate-900 dark:text-slate-100 border border-slate-300 dark:border-slate-700 rounded-lg"
                  />
                )}
              </div>

              <div className="flex items-center justify-end gap-2 pt-2">
                <button
                  type="button"
                  onClick={() => setEditingTask(null)}
                  className="px-3.5 py-2 text-xs font-medium text-slate-600 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800 rounded-lg"
                >
                  Отмена
                </button>
                <button
                  type="submit"
                  disabled={savingEdit}
                  className="px-4 py-2 text-xs font-medium bg-blue-700 hover:bg-blue-800 dark:bg-blue-600 text-white rounded-lg inline-flex items-center gap-1.5"
                >
                  <Check className="w-3.5 h-3.5" />
                  {savingEdit ? 'Сохранение...' : 'Сохранить'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}
    </div>
  );
}
