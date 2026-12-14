import {
  ArrowDown,
  ArrowRight,
  ArrowUp,
  Bot,
  Check,
  Copy,
  Download,
  ExternalLink,
  FileText,
  Globe,
  Pencil,
  Play,
  Plus,
  RefreshCw,
  Save,
  Search,
  Send,
  Trash2,
  Upload,
  X,
} from 'lucide-react';
import { Fragment, useEffect, useMemo, useRef, useState, type DragEvent, type FormEvent, type ReactNode } from 'react';
import { apiFetch } from '../api';
import type {
  AiAgent,
  AiAgentFile,
  AiAgentRun,
  AiAgentTask,
  Article,
  AvailableModelGroup,
  ExtractedUrlPreview,
  Niche,
  TextProviderId,
} from '../types';
import { markdownToFullHtml } from '../utils/markdownHtml';
import { AgentTasksPanel } from './AgentTasksPanel';

interface AgentsViewProps {
  agents: AiAgent[];
  niches: Niche[];
  modelCatalog: {
    groups: AvailableModelGroup[];
    defaultProvider: TextProviderId;
    defaultModel: string;
  } | null;
  createModalOpen: boolean;
  onOpenCreateModal: () => void;
  onCloseCreateModal: () => void;
  onRefresh: () => Promise<void>;
  onOpenArticleInPipeline: (article: Article) => Promise<void>;
}

interface PendingMdFile {
  filename: string;
  content: string;
}

const MAX_CLIENT_FILE_BYTES = 512 * 1024;
const MAX_INSTRUCTION_BUDGET = 60000;

async function copyTextSafe(text: string): Promise<void> {
  try {
    await navigator.clipboard.writeText(text);
  } catch {
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.style.position = 'fixed';
    ta.style.opacity = '0';
    document.body.appendChild(ta);
    ta.focus();
    ta.select();
    document.execCommand('copy');
    document.body.removeChild(ta);
  }
}

function downloadMarkdownFile(filename: string, content: string) {
  const blob = new Blob([content], { type: 'text/markdown;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename.endsWith('.md') ? filename : `${filename}.md`;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  URL.revokeObjectURL(url);
}

function downloadHtmlFile(filename: string, htmlContent: string) {
  const fullDoc = `<!doctype html>\n<html lang="ru">\n<head>\n  <meta charset="utf-8" />\n</head>\n<body>\n${htmlContent}\n</body>\n</html>`;
  const blob = new Blob([fullDoc], { type: 'text/html;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename.endsWith('.html') ? filename : `${filename}.html`;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  URL.revokeObjectURL(url);
}

function getSafeExternalHref(url: string): string | null {
  const trimmed = (url || '').trim();
  return /^https?:\/\/[^\s<>"']+$/i.test(trimmed) ? trimmed : null;
}

function detectUrlsClient(text: string): string[] {
  const matches = text.match(/https?:\/\/[^\s<>"'`]+/gi) || [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of matches) {
    const clean = raw.replace(/[.,;!?)\]}»"']+$/g, '');
    if (clean && !seen.has(clean)) {
      seen.add(clean);
      out.push(clean);
      if (out.length >= 3) break;
    }
  }
  return out;
}

async function readMdFilesFromFileList(fileList: FileList | File[]): Promise<{
  files: PendingMdFile[];
  warnings: string[];
}> {
  const files: PendingMdFile[] = [];
  const warnings: string[] = [];
  const arr = Array.from(fileList);

  for (const file of arr) {
    if (!/\.(md|markdown|txt)$/i.test(file.name)) {
      warnings.push(`Файл «${file.name}» пропущен: выберите .md или .markdown файл.`);
      continue;
    }
    if (file.size > MAX_CLIENT_FILE_BYTES) {
      warnings.push(`Файл «${file.name}» превышает лимит 512 КБ.`);
      continue;
    }
    const content = await file.text();
    if (!content.trim()) {
      warnings.push(`Файл «${file.name}» пустой.`);
      continue;
    }
    const normalizedName = /\.(md|markdown)$/i.test(file.name) ? file.name : `${file.name.replace(/\.txt$/i, '')}.md`;
    files.push({ filename: normalizedName, content });
  }
  return { files, warnings };
}

function renderInlineFormatting(text: string): ReactNode[] {
  const tokens = text.split(/(\*\*[^*]+\*\*|~~[^~]+~~|`[^`]+`|\[[^\]]+\]\(https?:\/\/[^)\s]+\))/g);
  return tokens.map((part, idx) => {
    if (part.startsWith('**') && part.endsWith('**') && part.length > 4) {
      return (
        <strong key={idx} className="font-semibold text-slate-900 dark:text-slate-100">
          {part.slice(2, -2)}
        </strong>
      );
    }
    if (part.startsWith('~~') && part.endsWith('~~') && part.length > 4) {
      return (
        <del key={idx} className="line-through text-slate-400">
          {part.slice(2, -2)}
        </del>
      );
    }
    if (part.startsWith('`') && part.endsWith('`') && part.length > 2) {
      return (
        <code key={idx} className="px-1.5 py-0.5 text-xs font-mono bg-slate-100 dark:bg-slate-800 rounded">
          {part.slice(1, -1)}
        </code>
      );
    }
    const linkMatch = part.match(/^\[([^\]]+)\]\((https?:\/\/[^)\s]+)\)$/);
    if (linkMatch) {
      return (
        <a
          key={idx}
          href={linkMatch[2]}
          target="_blank"
          rel="noopener noreferrer"
          className="text-blue-700 dark:text-blue-400 underline"
        >
          {linkMatch[1]}
        </a>
      );
    }
    return <Fragment key={idx}>{part}</Fragment>;
  });
}

function SafeMarkdownArticle({ markdown }: { markdown: string }) {
  const lines = markdown.split('\n');
  const blocks: ReactNode[] = [];
  let ulItems: string[] = [];
  let olItems: string[] = [];

  const flushLists = (keyPrefix: string) => {
    if (ulItems.length > 0) {
      blocks.push(
        <ul key={`${keyPrefix}-ul`} className="list-disc pl-5 space-y-1.5 text-sm text-slate-700 dark:text-slate-300">
          {ulItems.map((item, i) => (
            <li key={i} className="leading-relaxed">
              {renderInlineFormatting(item)}
            </li>
          ))}
        </ul>,
      );
      ulItems = [];
    }
    if (olItems.length > 0) {
      blocks.push(
        <ol key={`${keyPrefix}-ol`} className="list-decimal pl-5 space-y-1.5 text-sm text-slate-700 dark:text-slate-300">
          {olItems.map((item, i) => (
            <li key={i} className="leading-relaxed">
              {renderInlineFormatting(item)}
            </li>
          ))}
        </ol>,
      );
      olItems = [];
    }
  };

  for (let idx = 0; idx < lines.length; idx += 1) {
    const line = lines[idx].trim();
    if (!line) {
      flushLists(`b-${idx}`);
      continue;
    }
    if (line.startsWith('```')) {
      flushLists(`code-${idx}`);
      const codeLines: string[] = [];
      idx += 1;
      while (idx < lines.length && !lines[idx].trim().startsWith('```')) {
        codeLines.push(lines[idx]);
        idx += 1;
      }
      blocks.push(
        <pre key={`pre-${idx}`} className="p-3 bg-slate-100 dark:bg-slate-900 rounded-lg text-xs font-mono overflow-x-auto">
          <code>{codeLines.join('\n')}</code>
        </pre>,
      );
      continue;
    }
    if (/^[-*+]\s+/.test(line)) {
      if (olItems.length > 0) flushLists(`ol-${idx}`);
      ulItems.push(line.replace(/^[-*+]\s+/, ''));
      continue;
    }
    if (/^\d+\.\s+/.test(line)) {
      if (ulItems.length > 0) flushLists(`ul-${idx}`);
      olItems.push(line.replace(/^\d+\.\s+/, ''));
      continue;
    }
    flushLists(`b-${idx}`);

    const hMatch = line.match(/^(#{1,6})\s+(.+)$/);
    if (hMatch) {
      const lvl = hMatch[1].length;
      const content = renderInlineFormatting(hMatch[2]);
      if (lvl === 1) {
        blocks.push(
          <h1 key={`h1-${idx}`} className="text-xl font-bold text-slate-900 dark:text-slate-100 pb-1">
            {content}
          </h1>,
        );
      } else if (lvl === 2) {
        blocks.push(
          <h2 key={`h2-${idx}`} className="text-lg font-bold text-slate-900 dark:text-slate-100 pt-3">
            {content}
          </h2>,
        );
      } else {
        blocks.push(
          <h3 key={`h3-${idx}`} className="text-base font-semibold text-slate-900 dark:text-slate-100 pt-2">
            {content}
          </h3>,
        );
      }
    } else if (/^([-*_])(?:\s*\1){2,}\s*$/.test(line)) {
      blocks.push(<hr key={`hr-${idx}`} className="border-slate-200 dark:border-slate-800 my-2" />);
    } else if (line.startsWith('>')) {
      blocks.push(
        <blockquote
          key={`bq-${idx}`}
          className="pl-3.5 border-l-2 border-blue-600 text-sm italic text-slate-600 dark:text-slate-300"
        >
          {renderInlineFormatting(line.replace(/^>\s?/, ''))}
        </blockquote>,
      );
    } else {
      blocks.push(
        <p key={`p-${idx}`} className="text-sm text-slate-700 dark:text-slate-300 leading-relaxed">
          {renderInlineFormatting(line)}
        </p>,
      );
    }
  }
  flushLists('end');

  return <div className="space-y-3">{blocks}</div>;
}

export function AgentsView({
  agents,
  niches,
  modelCatalog,
  createModalOpen,
  onOpenCreateModal,
  onCloseCreateModal,
  onRefresh,
  onOpenArticleInPipeline,
}: AgentsViewProps) {
  const [selectedAgentId, setSelectedAgentId] = useState<number | null>(agents[0]?.id ?? null);
  const [activeTab, setActiveTab] = useState<'sandbox' | 'tasks' | 'instructions' | 'files'>('sandbox');
  const [search, setSearch] = useState('');
  const [error, setError] = useState('');

  // Создание агента (модальное окно)
  const [newName, setNewName] = useState('');
  const [newDesc, setNewDesc] = useState('');
  const [newProvider, setNewProvider] = useState<TextProviderId | ''>('');
  const [newModel, setNewModel] = useState('');
  const [newTemp, setNewTemp] = useState(0.7);
  const [newInstruction, setNewInstruction] = useState('');
  const [newFiles, setNewFiles] = useState<PendingMdFile[]>([]);
  const [creating, setCreating] = useState(false);
  const [createDragActive, setCreateDragActive] = useState(false);

  // Редактирование выбранного агента
  const [editName, setEditName] = useState('');
  const [editDesc, setEditDesc] = useState('');
  const [editProvider, setEditProvider] = useState<TextProviderId | ''>('');
  const [editModel, setEditModel] = useState('');
  const [editCustomModelMode, setEditCustomModelMode] = useState(false);
  const [editTemp, setEditTemp] = useState(0.7);
  const [editInstruction, setEditInstruction] = useState('');
  const [savingAgent, setSavingAgent] = useState(false);
  const [savedNotice, setSavedNotice] = useState('');

  // Подтверждение удаления агента
  const [confirmDeleteAgent, setConfirmDeleteAgent] = useState<AiAgent | null>(null);
  const [deletingAgent, setDeletingAgent] = useState(false);

  // .md файлы выбранного агента
  const [filesDragActive, setFilesDragActive] = useState(false);
  const [uploadingFiles, setUploadingFiles] = useState(false);
  const [showManualMdForm, setShowManualMdForm] = useState(false);
  const [manualMdName, setManualMdName] = useState('');
  const [manualMdContent, setManualMdContent] = useState('');
  const [editingFile, setEditingFile] = useState<AiAgentFile | null>(null);
  const [editingFileName, setEditingFileName] = useState('');
  const [editingFileContent, setEditingFileContent] = useState('');
  const [savingFileModal, setSavingFileModal] = useState(false);
  const [confirmDeleteFile, setConfirmDeleteFile] = useState<AiAgentFile | null>(null);

  // Песочница запуска статьи (одно общее поле)
  const [sandboxInput, setSandboxInput] = useState('');
  const [sandboxNicheId, setSandboxNicheId] = useState<number | ''>('');
  const [sandboxTargetChars, setSandboxTargetChars] = useState<number>(4500);
  const [extractingUrls, setExtractingUrls] = useState(false);
  const [urlPreviews, setUrlPreviews] = useState<ExtractedUrlPreview[]>([]);
  const [runningSandbox, setRunningSandbox] = useState(false);
  const [runs, setRuns] = useState<AiAgentRun[]>([]);
  const [activeRunId, setActiveRunId] = useState<number | null>(null);
  const [outputViewMode, setOutputViewMode] = useState<'preview' | 'markdown' | 'html'>('preview');
  const [copiedRun, setCopiedRun] = useState(false);
  const [promotingRunId, setPromotingRunId] = useState<number | null>(null);
  const [publishingDleRunId, setPublishingDleRunId] = useState<number | null>(null);

  // Последовательная очередь заданий и RSS
  const [tasks, setTasks] = useState<AiAgentTask[]>([]);
  const [queueRunning, setQueueRunning] = useState(false);

  const createFileInputRef = useRef<HTMLInputElement | null>(null);
  const agentFileInputRef = useRef<HTMLInputElement | null>(null);

  const selectedAgent = useMemo(
    () => agents.find((a) => a.id === selectedAgentId) || agents[0] || null,
    [agents, selectedAgentId],
  );

  const filteredAgents = useMemo(() => {
    const q = search.trim().toLowerCase();
    if (!q) return agents;
    return agents.filter(
      (a) =>
        a.name.toLowerCase().includes(q) ||
        a.description.toLowerCase().includes(q) ||
        a.model_id.toLowerCase().includes(q),
    );
  }, [agents, search]);

  const groups = modelCatalog?.groups || [];

  const selectedEditGroup = useMemo(
    () => groups.find((g) => g.provider_id === editProvider) || null,
    [groups, editProvider],
  );

  const selectedCreateGroup = useMemo(
    () => groups.find((g) => g.provider_id === newProvider) || null,
    [groups, newProvider],
  );

  const detectedUrlsInInput = useMemo(() => detectUrlsClient(sandboxInput), [sandboxInput]);

  const activeRun = useMemo(
    () => runs.find((r) => r.id === activeRunId) || runs[0] || null,
    [runs, activeRunId],
  );

  const activeRunHtml = useMemo(() => {
    if (!activeRun) return '';
    return activeRun.output_markdown && activeRun.output_markdown.trim()
      ? markdownToFullHtml(activeRun.output_markdown)
      : activeRun.output_html || '';
  }, [activeRun]);

  // Синхронизируем форму редактора при смене выбранного агента
  useEffect(() => {
    if (!selectedAgent) {
      setSelectedAgentId(null);
      setRuns([]);
      setTasks([]);
      setQueueRunning(false);
      setActiveRunId(null);
      return;
    }
    if (selectedAgentId !== selectedAgent.id) {
      setSelectedAgentId(selectedAgent.id);
    }
    setEditName(selectedAgent.name);
    setEditDesc(selectedAgent.description || '');
    setEditProvider(selectedAgent.provider_id || '');
    setEditModel(selectedAgent.model_id || '');
    setEditTemp(Number.isFinite(selectedAgent.temperature) ? selectedAgent.temperature : 0.7);
    setEditInstruction(selectedAgent.system_instruction || '');
    setSavedNotice('');
    setError('');
    setUrlPreviews([]);

    const grp = groups.find((g) => g.provider_id === selectedAgent.provider_id);
    const inList = !selectedAgent.model_id || (grp ? grp.models.includes(selectedAgent.model_id) : false);
    setEditCustomModelMode(Boolean(selectedAgent.model_id && grp && !inList));
  }, [selectedAgent?.id, selectedAgent?.updated_at]);

  // Загружаем историю запусков и очередь заданий выбранного агента
  useEffect(() => {
    if (!selectedAgent) return;
    let cancelled = false;
    apiFetch<AiAgentRun[]>(`/agents/${selectedAgent.id}/runs`)
      .then((rows) => {
        if (cancelled) return;
        setRuns(rows);
        setActiveRunId(rows[0]?.id ?? null);
      })
      .catch(() => {
        if (!cancelled) {
          setRuns([]);
          setActiveRunId(null);
        }
      });

    apiFetch<{ tasks: AiAgentTask[]; queueRunning: boolean }>(`/agents/${selectedAgent.id}/tasks`)
      .then((res) => {
        if (cancelled) return;
        setTasks(res.tasks || []);
        setQueueRunning(Boolean(res.queueRunning));
      })
      .catch(() => {
        if (!cancelled) {
          setTasks([]);
          setQueueRunning(false);
        }
      });
    return () => {
      cancelled = true;
    };
  }, [selectedAgent?.id]);

  // Автообновление очереди заданий и запусков, пока идёт последовательное выполнение
  useEffect(() => {
    if (!selectedAgent) return;
    const hasRunningTask = queueRunning || tasks.some((t) => t.status === 'running');
    if (!hasRunningTask) return;
    const timer = setInterval(() => {
      apiFetch<{ tasks: AiAgentTask[]; queueRunning: boolean }>(`/agents/${selectedAgent.id}/tasks`)
        .then((res) => {
          setTasks(res.tasks || []);
          setQueueRunning(Boolean(res.queueRunning));
        })
        .catch(() => undefined);
      apiFetch<AiAgentRun[]>(`/agents/${selectedAgent.id}/runs`)
        .then((rows) => {
          setRuns(rows);
        })
        .catch(() => undefined);
    }, 3500);
    return () => clearInterval(timer);
  }, [selectedAgent?.id, queueRunning, tasks]);

  // При открытии создания по умолчанию подставляем основной подключённый провайдер из Настроек
  useEffect(() => {
    if (createModalOpen && groups.length > 0 && !newProvider) {
      const defProv = modelCatalog?.defaultProvider;
      const matching = groups.find((g) => g.provider_id === defProv) || groups[0];
      setNewProvider(matching.provider_id);
      setNewModel(
        matching.provider_id === defProv && modelCatalog?.defaultModel
          ? modelCatalog.defaultModel
          : matching.default_model,
      );
    }
  }, [createModalOpen, groups, modelCatalog, newProvider]);

  function getProviderDisplayLabel(agent: AiAgent): string {
    if (!agent.provider_id) {
      return `Из Настроек (${modelCatalog?.defaultProvider || 'по умолчанию'}:${agent.model_id || modelCatalog?.defaultModel || ''})`;
    }
    const grp = groups.find((g) => g.provider_id === agent.provider_id);
    const provLabel = grp ? grp.provider_name.split(' (')[0] : `${agent.provider_id} (не настроен)`;
    return `${provLabel} · ${agent.model_id || grp?.default_model || 'по умолчанию'}`;
  }

  async function handleCreateAgent(e: FormEvent) {
    e.preventDefault();
    if (!newName.trim()) return;
    setCreating(true);
    setError('');
    try {
      const created = await apiFetch<AiAgent>('/agents', {
        method: 'POST',
        body: JSON.stringify({
          name: newName.trim(),
          description: newDesc.trim(),
          system_instruction: newInstruction.trim(),
          provider_id: newProvider,
          model_id: newModel.trim(),
          temperature: newTemp,
          files: newFiles,
        }),
      });
      setNewName('');
      setNewDesc('');
      setNewInstruction('');
      setNewFiles([]);
      onCloseCreateModal();
      await onRefresh();
      setSelectedAgentId(created.id);
      setActiveTab('sandbox');
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Не удалось создать AI-агента.');
    } finally {
      setCreating(false);
    }
  }

  async function handleSaveAgent(e: FormEvent) {
    e.preventDefault();
    if (!selectedAgent || !editName.trim()) return;
    setSavingAgent(true);
    setSavedNotice('');
    setError('');
    try {
      await apiFetch<AiAgent>(`/agents/${selectedAgent.id}`, {
        method: 'PATCH',
        body: JSON.stringify({
          name: editName.trim(),
          description: editDesc.trim(),
          system_instruction: editInstruction,
          provider_id: editProvider,
          model_id: editModel.trim(),
          temperature: editTemp,
        }),
      });
      await onRefresh();
      setSavedNotice('Настройки агента сохранены.');
      setTimeout(() => setSavedNotice(''), 3000);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Не удалось сохранить изменения.');
    } finally {
      setSavingAgent(false);
    }
  }

  async function handleDeleteAgent() {
    if (!confirmDeleteAgent) return;
    setDeletingAgent(true);
    setError('');
    try {
      const deletedId = confirmDeleteAgent.id;
      await apiFetch(`/agents/${deletedId}`, { method: 'DELETE' });
      setConfirmDeleteAgent(null);
      if (selectedAgentId === deletedId) {
        setSelectedAgentId(null);
      }
      await onRefresh();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Не удалось удалить агента.');
    } finally {
      setDeletingAgent(false);
    }
  }

  async function handleUploadFilesToSelected(fileList: FileList | File[]) {
    if (!selectedAgent) return;
    setError('');
    const { files, warnings } = await readMdFilesFromFileList(fileList);
    if (warnings.length > 0) {
      setError(warnings.join(' '));
    }
    if (files.length === 0) return;

    setUploadingFiles(true);
    try {
      await apiFetch<AiAgent>(`/agents/${selectedAgent.id}/files`, {
        method: 'POST',
        body: JSON.stringify({ files }),
      });
      await onRefresh();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Не удалось загрузить .md файлы.');
    } finally {
      setUploadingFiles(false);
    }
  }

  async function handleCreateManualMd(e: FormEvent) {
    e.preventDefault();
    if (!selectedAgent || !manualMdName.trim() || !manualMdContent.trim()) return;
    setUploadingFiles(true);
    setError('');
    try {
      await apiFetch<AiAgent>(`/agents/${selectedAgent.id}/files`, {
        method: 'POST',
        body: JSON.stringify({
          filename: manualMdName.trim(),
          content: manualMdContent,
        }),
      });
      setManualMdName('');
      setManualMdContent('');
      setShowManualMdForm(false);
      await onRefresh();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Не удалось добавить .md инструкцию.');
    } finally {
      setUploadingFiles(false);
    }
  }

  async function handleToggleFile(file: AiAgentFile) {
    if (!selectedAgent) return;
    try {
      await apiFetch(`/agents/${selectedAgent.id}/files/${file.id}`, {
        method: 'PATCH',
        body: JSON.stringify({ is_enabled: file.is_enabled === 1 ? 0 : 1 }),
      });
      await onRefresh();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Не удалось обновить статус файла.');
    }
  }

  async function handleMoveFile(file: AiAgentFile, dir: 'up' | 'down') {
    if (!selectedAgent) return;
    try {
      await apiFetch(`/agents/${selectedAgent.id}/files/${file.id}`, {
        method: 'PATCH',
        body: JSON.stringify({ move: dir }),
      });
      await onRefresh();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Не удалось изменить порядок файлов.');
    }
  }

  async function handleSaveEditingFile(e: FormEvent) {
    e.preventDefault();
    if (!selectedAgent || !editingFile || !editingFileName.trim() || !editingFileContent.trim()) return;
    setSavingFileModal(true);
    setError('');
    try {
      await apiFetch(`/agents/${selectedAgent.id}/files/${editingFile.id}`, {
        method: 'PATCH',
        body: JSON.stringify({
          filename: editingFileName.trim(),
          content: editingFileContent,
        }),
      });
      setEditingFile(null);
      await onRefresh();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Не удалось сохранить .md файл.');
    } finally {
      setSavingFileModal(false);
    }
  }

  async function handleConfirmDeleteFile() {
    if (!selectedAgent || !confirmDeleteFile) return;
    try {
      await apiFetch(`/agents/${selectedAgent.id}/files/${confirmDeleteFile.id}`, {
        method: 'DELETE',
      });
      setConfirmDeleteFile(null);
      await onRefresh();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Не удалось удалить файл.');
    }
  }

  async function handleExtractUrlsPreview() {
    if (detectedUrlsInInput.length === 0) return;
    setExtractingUrls(true);
    setError('');
    try {
      const res = await apiFetch<{ urls: ExtractedUrlPreview[] }>('/agents/extract-urls', {
        method: 'POST',
        body: JSON.stringify({ text: sandboxInput }),
      });
      setUrlPreviews(res.urls || []);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Ошибка извлечения данных по ссылке.');
    } finally {
      setExtractingUrls(false);
    }
  }

  async function handleRunSandbox(e: FormEvent) {
    e.preventDefault();
    if (!selectedAgent || !sandboxInput.trim()) return;
    setRunningSandbox(true);
    setError('');
    try {
      const res = await apiFetch<{ run: AiAgentRun; extractedUrls: ExtractedUrlPreview[] }>(
        `/agents/${selectedAgent.id}/run`,
        {
          method: 'POST',
          body: JSON.stringify({
            input_text: sandboxInput.trim(),
            niche_id: sandboxNicheId === '' ? null : Number(sandboxNicheId),
            target_char_count: sandboxTargetChars,
          }),
        },
      );
      if (res.extractedUrls?.length) {
        setUrlPreviews(res.extractedUrls);
      }
      setRuns((prev) => [res.run, ...prev]);
      setActiveRunId(res.run.id);
      setOutputViewMode('preview');
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Ошибка запуска агента.');
    } finally {
      setRunningSandbox(false);
    }
  }

  async function handlePromoteRun(run: AiAgentRun) {
    if (!selectedAgent) return;
    setPromotingRunId(run.id);
    setError('');
    try {
      const targetNicheId = sandboxNicheId !== '' ? Number(sandboxNicheId) : run.niche_id || niches[0]?.id;
      const article = await apiFetch<Article>(`/agents/${selectedAgent.id}/runs/${run.id}/to-pipeline`, {
        method: 'POST',
        body: JSON.stringify({ niche_id: targetNicheId }),
      });
      setRuns((prev) => prev.map((r) => (r.id === run.id ? { ...r, article_id: article.id } : r)));
      await onOpenArticleInPipeline(article);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Не удалось перенести статью в конвейер.');
    } finally {
      setPromotingRunId(null);
    }
  }

  async function handlePublishRunToDle(runId: number) {
    if (!selectedAgent) return;
    setPublishingDleRunId(runId);
    setError('');
    try {
      const updatedRun = await apiFetch<AiAgentRun>(`/agents/${selectedAgent.id}/runs/${runId}/publish-dle`, {
        method: 'POST',
        body: JSON.stringify({}),
      });
      setRuns((prev) => prev.map((r) => (r.id === runId ? updatedRun : r)));
      if (updatedRun.dle_status === 'failed' && updatedRun.dle_error) {
        setError(updatedRun.dle_error);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Ошибка публикации статьи в DLE 17.1.');
    } finally {
      setPublishingDleRunId(null);
    }
  }

  async function handleDeleteRun(runId: number) {
    if (!selectedAgent) return;
    try {
      await apiFetch(`/agents/${selectedAgent.id}/runs/${runId}`, { method: 'DELETE' });
      setRuns((prev) => {
        const next = prev.filter((r) => r.id !== runId);
        if (activeRunId === runId) {
          setActiveRunId(next[0]?.id ?? null);
        }
        return next;
      });
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Не удалось удалить запись запуска.');
    }
  }

  function handleDropOnCreate(e: DragEvent<HTMLDivElement>) {
    e.preventDefault();
    setCreateDragActive(false);
    if (!e.dataTransfer.files?.length) return;
    void readMdFilesFromFileList(e.dataTransfer.files).then(({ files, warnings }) => {
      if (warnings.length) setError(warnings.join(' '));
      if (files.length) {
        setNewFiles((prev) => [...prev, ...files].slice(0, 12));
      }
    });
  }

  function handleDropOnAgentFiles(e: DragEvent<HTMLDivElement>) {
    e.preventDefault();
    setFilesDragActive(false);
    if (e.dataTransfer.files?.length) {
      void handleUploadFilesToSelected(e.dataTransfer.files);
    }
  }

  const totalActiveChars = selectedAgent?.total_instruction_chars ?? 0;
  const overBudget = totalActiveChars > MAX_INSTRUCTION_BUDGET;

  return (
    <div className="space-y-5">
      {error && !createModalOpen && !editingFile && (
        <div className="p-3.5 text-xs text-red-700 dark:text-red-400 bg-red-50 dark:bg-red-950/40 border border-red-200 dark:border-red-900 rounded-xl flex items-center justify-between gap-3">
          <span>{error}</span>
          <button type="button" onClick={() => setError('')} className="text-red-500 hover:text-red-700 p-1">
            <X className="w-3.5 h-3.5" />
          </button>
        </div>
      )}

      {agents.length === 0 ? (
        <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl p-12 text-center space-y-3">
          <div className="w-11 h-11 mx-auto rounded-xl bg-slate-100 dark:bg-slate-800 flex items-center justify-center text-slate-700 dark:text-slate-200">
            <Bot className="w-5 h-5" />
          </div>
          <h2 className="text-base font-semibold text-slate-900 dark:text-slate-100">AI-агенты пока не созданы</h2>
          <p className="text-xs text-slate-500 dark:text-slate-400 max-w-lg mx-auto leading-relaxed">
            Создайте первого редакторского агента: задайте текстовую роль, загрузите базу регламентов в формате{' '}
            <span className="font-mono">.md</span> и выберите подключённую LLM-модель из Настроек для написания статей по ссылкам, инфоповодам и тезисам.
          </p>
          <div className="pt-1">
            <button
              type="button"
              onClick={onOpenCreateModal}
              className="px-4 py-2 text-xs font-medium bg-blue-700 hover:bg-blue-800 dark:bg-blue-600 dark:hover:bg-blue-500 text-white rounded-lg inline-flex items-center gap-1.5 whitespace-nowrap"
            >
              <Plus className="w-4 h-4" />
              Создать агента
            </button>
          </div>
        </div>
      ) : (
        <div className="grid grid-cols-1 lg:grid-cols-12 gap-5 items-start">
          {/* Левая колонка: список агентов */}
          <aside className="lg:col-span-4 bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl overflow-hidden">
            <div className="p-4 border-b border-slate-200 dark:border-slate-800 space-y-3">
              <div className="flex items-center justify-between gap-2">
                <h2 className="text-sm font-semibold text-slate-900 dark:text-slate-100">
                  Агенты ({filteredAgents.length})
                </h2>
                <button
                  type="button"
                  onClick={onOpenCreateModal}
                  className="px-2.5 py-1.5 text-xs font-medium bg-slate-100 dark:bg-slate-800 hover:bg-slate-200 dark:hover:bg-slate-700 text-slate-800 dark:text-slate-200 rounded-lg inline-flex items-center gap-1 whitespace-nowrap"
                >
                  <Plus className="w-3.5 h-3.5" />
                  Новый
                </button>
              </div>
              <div className="relative">
                <Search className="w-3.5 h-3.5 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" />
                <input
                  type="text"
                  value={search}
                  onChange={(e) => setSearch(e.target.value)}
                  placeholder="Поиск по имени или модели..."
                  className="w-full pl-8 pr-3 py-1.5 text-xs bg-slate-50 dark:bg-slate-950 text-slate-900 dark:text-slate-100 border border-slate-200 dark:border-slate-800 rounded-lg focus:outline-none focus:ring-2 focus:ring-blue-600"
                />
              </div>
            </div>

            <div className="divide-y divide-slate-100 dark:divide-slate-800 max-h-[680px] overflow-y-auto">
              {filteredAgents.length === 0 ? (
                <div className="p-6 text-center text-xs text-slate-500 dark:text-slate-400">
                  Ничего не найдено по запросу «{search}».
                </div>
              ) : (
                filteredAgents.map((agent) => {
                  const isActive = selectedAgent?.id === agent.id;
                  const providerWarning =
                    agent.provider_id && !groups.some((g) => g.provider_id === agent.provider_id);

                  return (
                    <button
                      key={agent.id}
                      type="button"
                      onClick={() => setSelectedAgentId(agent.id)}
                      className={`w-full text-left px-4 py-3.5 transition-colors space-y-1.5 ${
                        isActive
                          ? 'bg-blue-50/70 dark:bg-blue-950/40'
                          : 'hover:bg-slate-50 dark:hover:bg-slate-800/50'
                      }`}
                    >
                      <div className="flex items-center justify-between gap-2">
                        <span
                          className={`text-sm font-semibold truncate ${
                            isActive
                              ? 'text-blue-800 dark:text-blue-300'
                              : 'text-slate-900 dark:text-slate-100'
                          }`}
                        >
                          {agent.name}
                        </span>
                        <span className="text-[11px] font-mono tabular-nums text-slate-500 dark:text-slate-400 shrink-0">
                          {agent.active_files_count ?? 0} MD
                        </span>
                      </div>

                      {agent.description && (
                        <p className="text-xs text-slate-500 dark:text-slate-400 line-clamp-1">{agent.description}</p>
                      )}

                      <div className="text-[11px] text-slate-500 dark:text-slate-400 flex flex-wrap items-center gap-1.5 font-mono tabular-nums">
                        <span className={providerWarning ? 'text-amber-700 dark:text-amber-400' : ''}>
                          {agent.provider_id || modelCatalog?.defaultProvider || 'settings'}
                        </span>
                        <span aria-hidden="true">·</span>
                        <span className="truncate max-w-[160px]">
                          {agent.model_id || modelCatalog?.defaultModel || 'по умолчанию'}
                        </span>
                        <span aria-hidden="true">·</span>
                        <span>{(agent.total_instruction_chars || 0).toLocaleString('ru-RU')} зн.</span>
                      </div>
                    </button>
                  );
                })
              )}
            </div>
          </aside>

          {/* Правая рабочая область выбранного агента */}
          {selectedAgent && (
            <section className="lg:col-span-8 bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl overflow-hidden">
              {/* Заголовок выбранного агента и переключатель вкладок */}
              <div className="px-6 py-4 border-b border-slate-200 dark:border-slate-800 flex flex-wrap items-center justify-between gap-4">
                <div className="min-w-0">
                  <h2 className="text-base font-semibold text-slate-900 dark:text-slate-100 truncate">
                    {selectedAgent.name}
                  </h2>
                  <div className="text-xs text-slate-500 dark:text-slate-400 mt-0.5 flex flex-wrap items-center gap-1.5">
                    <span>{getProviderDisplayLabel(selectedAgent)}</span>
                    <span aria-hidden="true">·</span>
                    <span className="font-mono tabular-nums">
                      {selectedAgent.active_files_count ?? 0} из {selectedAgent.files_count ?? 0} .md активно
                    </span>
                    <span aria-hidden="true">·</span>
                    <span className={`font-mono tabular-nums ${overBudget ? 'text-amber-700 dark:text-amber-400' : ''}`}>
                      {totalActiveChars.toLocaleString('ru-RU')} зн.
                    </span>
                  </div>
                </div>

                <div className="flex flex-wrap items-center gap-1 p-1 bg-slate-100 dark:bg-slate-950 rounded-lg">
                  <button
                    type="button"
                    onClick={() => setActiveTab('sandbox')}
                    className={`px-3 py-1.5 text-xs font-medium rounded-md transition-colors whitespace-nowrap shrink-0 ${
                      activeTab === 'sandbox'
                        ? 'bg-white dark:bg-slate-800 text-slate-900 dark:text-slate-100 shadow-sm'
                        : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-200'
                    }`}
                  >
                    Песочница статьи
                  </button>
                  <button
                    type="button"
                    onClick={() => setActiveTab('tasks')}
                    className={`px-3 py-1.5 text-xs font-medium rounded-md transition-colors whitespace-nowrap shrink-0 ${
                      activeTab === 'tasks'
                        ? 'bg-white dark:bg-slate-800 text-slate-900 dark:text-slate-100 shadow-sm'
                        : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-200'
                    }`}
                  >
                    Задания и RSS ({tasks.length})
                  </button>
                  <button
                    type="button"
                    onClick={() => setActiveTab('instructions')}
                    className={`px-3 py-1.5 text-xs font-medium rounded-md transition-colors whitespace-nowrap shrink-0 ${
                      activeTab === 'instructions'
                        ? 'bg-white dark:bg-slate-800 text-slate-900 dark:text-slate-100 shadow-sm'
                        : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-200'
                    }`}
                  >
                    Инструкции и LLM
                  </button>
                  <button
                    type="button"
                    onClick={() => setActiveTab('files')}
                    className={`px-3 py-1.5 text-xs font-medium rounded-md transition-colors whitespace-nowrap shrink-0 ${
                      activeTab === 'files'
                        ? 'bg-white dark:bg-slate-800 text-slate-900 dark:text-slate-100 shadow-sm'
                        : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-200'
                    }`}
                  >
                    Файлы .md ({selectedAgent.files?.length || 0})
                  </button>
                </div>
              </div>

              {/* ВКЛАДКА 1: ПЕСОЧНИЦА СТАТЬИ */}
              {activeTab === 'sandbox' && (
                <div className="p-6 space-y-6">
                  <form onSubmit={handleRunSandbox} className="space-y-3">
                    <div>
                      <div className="flex items-center justify-between gap-2 mb-1.5">
                        <label className="text-xs font-medium text-slate-700 dark:text-slate-300">
                          Задание для агента (ссылка на сайт, инфоповод или текст — всё в одном поле)
                        </label>
                        {detectedUrlsInInput.length > 0 && (
                          <span className="text-[11px] font-mono tabular-nums text-blue-700 dark:text-blue-400">
                            Ссылок в тексте: {detectedUrlsInInput.length}
                          </span>
                        )}
                      </div>
                      <textarea
                        rows={5}
                        value={sandboxInput}
                        onChange={(e) => setSandboxInput(e.target.value)}
                        required
                        placeholder="Вставьте ссылку (https://...), напишите новость, инфоповод, тезисы или желаемый угол подачи. Агент автоматически прочитает содержимое ссылок и напишет статью по вашим инструкциям."
                        className="w-full p-3.5 text-sm bg-slate-50 dark:bg-slate-950 text-slate-900 dark:text-slate-100 border border-slate-300 dark:border-slate-700 rounded-xl focus:outline-none focus:ring-2 focus:ring-blue-600"
                      />
                    </div>

                    {detectedUrlsInInput.length > 0 && (
                      <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-slate-500 dark:text-slate-400">
                        <span>
                          Содержимое страниц по ссылкам извлечётся автоматически при запуске.
                        </span>
                        <button
                          type="button"
                          disabled={extractingUrls}
                          onClick={() => void handleExtractUrlsPreview()}
                          className="px-3 py-1.5 text-xs font-medium bg-slate-100 dark:bg-slate-800 hover:bg-slate-200 dark:hover:bg-slate-700 text-slate-800 dark:text-slate-200 rounded-lg inline-flex items-center gap-1.5 whitespace-nowrap"
                        >
                          {extractingUrls ? (
                            <RefreshCw className="w-3.5 h-3.5 animate-spin" />
                          ) : (
                            <Globe className="w-3.5 h-3.5" />
                          )}
                          {extractingUrls ? 'Чтение ссылки...' : 'Проверить текст по ссылкам'}
                        </button>
                      </div>
                    )}

                    {urlPreviews.length > 0 && (
                      <div className="border border-slate-200 dark:border-slate-800 rounded-xl divide-y divide-slate-200 dark:divide-slate-800 bg-slate-50/60 dark:bg-slate-950/60">
                        {urlPreviews.map((item) => (
                          <div key={item.url} className="p-3 space-y-1 text-xs">
                            <div className="flex items-center justify-between gap-2">
                              <span className="font-medium text-slate-800 dark:text-slate-200 truncate">
                                {item.ok ? item.title || item.url : item.url}
                              </span>
                              <span
                                className={`font-mono tabular-nums shrink-0 ${
                                  item.ok
                                    ? 'text-emerald-700 dark:text-emerald-400'
                                    : 'text-amber-700 dark:text-amber-400'
                                }`}
                              >
                                {item.ok ? `${item.char_count.toLocaleString('ru-RU')} зн.` : 'Не прочитано'}
                              </span>
                            </div>
                            {item.ok ? (
                              <p className="text-slate-500 dark:text-slate-400 line-clamp-2">{item.excerpt}</p>
                            ) : (
                              <p className="text-amber-700 dark:text-amber-400">{item.error}</p>
                            )}
                          </div>
                        ))}
                      </div>
                    )}

                    <div className="flex flex-wrap items-center justify-between gap-3 pt-1">
                      <div className="flex flex-wrap items-center gap-2.5">
                        <select
                          value={sandboxNicheId}
                          onChange={(e) => setSandboxNicheId(e.target.value ? Number(e.target.value) : '')}
                          className="px-3 py-2 text-xs bg-white dark:bg-slate-950 text-slate-800 dark:text-slate-200 border border-slate-300 dark:border-slate-700 rounded-lg"
                        >
                          <option value="">Без привязки к нише</option>
                          {niches.map((n) => (
                            <option key={n.id} value={n.id}>
                              Ниша: {n.name}
                            </option>
                          ))}
                        </select>

                        <select
                          value={sandboxTargetChars}
                          onChange={(e) => setSandboxTargetChars(Number(e.target.value))}
                          className="px-3 py-2 text-xs bg-white dark:bg-slate-950 text-slate-800 dark:text-slate-200 border border-slate-300 dark:border-slate-700 rounded-lg font-mono tabular-nums"
                        >
                          <option value={3000}>~3 000 зн.</option>
                          <option value={4500}>~4 500 зн.</option>
                          <option value={6500}>~6 500 зн.</option>
                          <option value={8500}>~8 500 зн.</option>
                        </select>
                      </div>

                      <button
                        type="submit"
                        disabled={runningSandbox || !sandboxInput.trim()}
                        className="px-4 py-2 text-xs font-medium bg-blue-700 hover:bg-blue-800 dark:bg-blue-600 dark:hover:bg-blue-500 disabled:opacity-50 text-white rounded-lg inline-flex items-center gap-1.5 whitespace-nowrap shrink-0"
                      >
                        {runningSandbox ? (
                          <RefreshCw className="w-3.5 h-3.5 animate-spin" />
                        ) : (
                          <Play className="w-3.5 h-3.5" />
                        )}
                        {runningSandbox ? 'Агент пишет статью...' : 'Написать статью'}
                      </button>
                    </div>
                  </form>

                  {/* Результат генерации */}
                  {activeRun ? (
                    <div className="pt-5 border-t border-slate-200 dark:border-slate-800 space-y-4">
                      <div className="flex flex-wrap items-center justify-between gap-3">
                        <div className="flex items-center gap-1 p-1 bg-slate-100 dark:bg-slate-950 rounded-lg">
                          <button
                            type="button"
                            onClick={() => setOutputViewMode('preview')}
                            className={`px-2.5 py-1 text-xs font-medium rounded-md whitespace-nowrap ${
                              outputViewMode === 'preview'
                                ? 'bg-white dark:bg-slate-800 text-slate-900 dark:text-slate-100 shadow-sm'
                                : 'text-slate-600 dark:text-slate-400'
                            }`}
                          >
                            Предпросмотр
                          </button>
                          <button
                            type="button"
                            onClick={() => setOutputViewMode('markdown')}
                            className={`px-2.5 py-1 text-xs font-medium rounded-md whitespace-nowrap ${
                              outputViewMode === 'markdown'
                                ? 'bg-white dark:bg-slate-800 text-slate-900 dark:text-slate-100 shadow-sm'
                                : 'text-slate-600 dark:text-slate-400'
                            }`}
                          >
                            Markdown
                          </button>
                          <button
                            type="button"
                            onClick={() => setOutputViewMode('html')}
                            className={`px-2.5 py-1 text-xs font-medium rounded-md whitespace-nowrap ${
                              outputViewMode === 'html'
                                ? 'bg-white dark:bg-slate-800 text-slate-900 dark:text-slate-100 shadow-sm'
                                : 'text-slate-600 dark:text-slate-400'
                            }`}
                          >
                            HTML
                          </button>
                        </div>

                        <div className="text-xs text-slate-500 dark:text-slate-400 font-mono tabular-nums flex flex-wrap items-center gap-2">
                          <span>{activeRun.provider_used}</span>
                          <span aria-hidden="true">·</span>
                          <span>
                            {outputViewMode === 'html'
                              ? `${activeRunHtml.length.toLocaleString('ru-RU')} HTML зн.`
                              : `${activeRun.output_markdown.length.toLocaleString('ru-RU')} зн.`}
                          </span>
                          <span aria-hidden="true">·</span>
                          <span>{activeRun.tokens_used.toLocaleString('ru-RU')} ток.</span>
                          <span aria-hidden="true">·</span>
                          <span>{(activeRun.duration_ms / 1000).toFixed(1)} с</span>
                        </div>
                      </div>

                      <div className="p-5 bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-800 rounded-xl max-h-[520px] overflow-y-auto">
                        {outputViewMode === 'preview' ? (
                          <SafeMarkdownArticle markdown={activeRun.output_markdown} />
                        ) : outputViewMode === 'html' ? (
                          <pre className="text-xs font-mono text-slate-800 dark:text-slate-200 whitespace-pre-wrap break-words leading-relaxed">
                            <code>{activeRunHtml}</code>
                          </pre>
                        ) : (
                          <pre className="text-xs font-mono text-slate-800 dark:text-slate-200 whitespace-pre-wrap break-words leading-relaxed">
                            {activeRun.output_markdown}
                          </pre>
                        )}
                      </div>

                      {activeRun.dle_status === 'published' && (
                        <div className="px-3.5 py-2 text-xs bg-emerald-50 dark:bg-emerald-950/30 border border-emerald-200 dark:border-emerald-900 rounded-lg flex flex-wrap items-center justify-between gap-2 text-emerald-800 dark:text-emerald-300">
                          <span>Опубликовано в DLE 17.1 (ID {activeRun.dle_post_id || '—'})</span>
                          {getSafeExternalHref(activeRun.dle_post_url) && (
                            <a
                              href={getSafeExternalHref(activeRun.dle_post_url)!}
                              target="_blank"
                              rel="noopener noreferrer"
                              className="inline-flex items-center gap-1 underline font-medium"
                            >
                              Открыть на сайте
                              <ExternalLink className="w-3 h-3" />
                            </a>
                          )}
                        </div>
                      )}

                      {activeRun.dle_status === 'failed' && activeRun.dle_error && (
                        <div className="px-3.5 py-2 text-xs bg-amber-50 dark:bg-amber-950/30 border border-amber-200 dark:border-amber-900 rounded-lg text-amber-800 dark:text-amber-300">
                          Ошибка отправки в DLE: {activeRun.dle_error}
                        </div>
                      )}

                      <div className="flex flex-wrap items-center justify-between gap-3">
                        <div className="flex flex-wrap items-center gap-2">
                          <button
                            type="button"
                            onClick={() => {
                              const payload = outputViewMode === 'html' ? activeRunHtml : activeRun.output_markdown;
                              void copyTextSafe(payload);
                              setCopiedRun(true);
                              setTimeout(() => setCopiedRun(false), 2000);
                            }}
                            className="px-3 py-1.5 text-xs font-medium bg-slate-100 dark:bg-slate-800 hover:bg-slate-200 dark:hover:bg-slate-700 text-slate-800 dark:text-slate-200 rounded-lg inline-flex items-center gap-1.5 whitespace-nowrap"
                          >
                            {copiedRun ? <Check className="w-3.5 h-3.5" /> : <Copy className="w-3.5 h-3.5" />}
                            {copiedRun
                              ? 'Скопировано'
                              : outputViewMode === 'html'
                                ? 'Копировать HTML'
                                : 'Копировать Markdown'}
                          </button>

                          {outputViewMode !== 'html' && (
                            <button
                              type="button"
                              onClick={() => {
                                void copyTextSafe(activeRunHtml);
                                setCopiedRun(true);
                                setTimeout(() => setCopiedRun(false), 2000);
                              }}
                              className="px-3 py-1.5 text-xs font-medium bg-slate-100 dark:bg-slate-800 hover:bg-slate-200 dark:hover:bg-slate-700 text-slate-800 dark:text-slate-200 rounded-lg inline-flex items-center gap-1.5 whitespace-nowrap"
                            >
                              <Copy className="w-3.5 h-3.5" />
                              Копировать HTML
                            </button>
                          )}

                          <button
                            type="button"
                            onClick={() =>
                              outputViewMode === 'html'
                                ? downloadHtmlFile(`agent_${selectedAgent.id}_article_${activeRun.id}.html`, activeRunHtml)
                                : downloadMarkdownFile(`agent_${selectedAgent.id}_article_${activeRun.id}.md`, activeRun.output_markdown)
                            }
                            className="px-3 py-1.5 text-xs font-medium bg-slate-100 dark:bg-slate-800 hover:bg-slate-200 dark:hover:bg-slate-700 text-slate-800 dark:text-slate-200 rounded-lg inline-flex items-center gap-1.5 whitespace-nowrap"
                          >
                            <Download className="w-3.5 h-3.5" />
                            {outputViewMode === 'html' ? 'Скачать .html' : 'Скачать .md'}
                          </button>
                        </div>

                        <div className="flex flex-wrap items-center gap-2">
                          <button
                            type="button"
                            disabled={publishingDleRunId === activeRun.id}
                            onClick={() => void handlePublishRunToDle(activeRun.id)}
                            className="px-3.5 py-2 text-xs font-medium bg-slate-100 dark:bg-slate-800 hover:bg-slate-200 dark:hover:bg-slate-700 disabled:opacity-50 text-slate-800 dark:text-slate-200 rounded-lg inline-flex items-center gap-1.5 whitespace-nowrap"
                          >
                            {publishingDleRunId === activeRun.id ? (
                              <RefreshCw className="w-3.5 h-3.5 animate-spin" />
                            ) : (
                              <Send className="w-3.5 h-3.5" />
                            )}
                            {publishingDleRunId === activeRun.id
                              ? 'Отправка в DLE...'
                              : activeRun.dle_status === 'published'
                                ? 'Отправить в DLE повторно'
                                : 'Опубликовать в DLE'}
                          </button>

                          <button
                            type="button"
                            disabled={promotingRunId === activeRun.id}
                            onClick={() => void handlePromoteRun(activeRun)}
                            className="px-4 py-2 text-xs font-medium bg-slate-900 dark:bg-blue-600 hover:bg-slate-800 dark:hover:bg-blue-500 disabled:opacity-50 text-white rounded-lg inline-flex items-center gap-1.5 whitespace-nowrap"
                          >
                            <ArrowRight className="w-3.5 h-3.5" />
                            {promotingRunId === activeRun.id
                              ? 'Перенос...'
                              : activeRun.article_id
                                ? 'Открыть копию в Конвейере'
                                : 'Сохранить в Конвейер статей'}
                          </button>
                        </div>
                      </div>

                      {runs.length > 1 && (
                        <div className="pt-3 border-t border-slate-200 dark:border-slate-800 space-y-2">
                          <div className="text-xs font-medium text-slate-600 dark:text-slate-400">
                            История запусков агента ({runs.length})
                          </div>
                          <div className="divide-y divide-slate-200 dark:divide-slate-800 border border-slate-200 dark:border-slate-800 rounded-lg max-h-48 overflow-y-auto">
                            {runs.map((r) => (
                              <div
                                key={r.id}
                                className={`px-3 py-2 flex items-center justify-between gap-3 text-xs ${
                                  r.id === activeRun.id
                                    ? 'bg-blue-50/60 dark:bg-blue-950/30'
                                    : 'hover:bg-slate-50 dark:hover:bg-slate-800/40'
                                }`}
                              >
                                <button
                                  type="button"
                                  onClick={() => setActiveRunId(r.id)}
                                  className="flex-1 min-w-0 text-left truncate text-slate-800 dark:text-slate-200"
                                >
                                  {r.input_text}
                                </button>
                                <span className="font-mono tabular-nums text-[11px] text-slate-400 shrink-0">
                                  {r.output_markdown.length.toLocaleString('ru-RU')} зн.
                                </span>
                                <button
                                  type="button"
                                  onClick={() => void handleDeleteRun(r.id)}
                                  title="Удалить запуск"
                                  className="p-1 text-slate-400 hover:text-red-600 dark:hover:text-red-400 shrink-0"
                                >
                                  <Trash2 className="w-3.5 h-3.5" />
                                </button>
                              </div>
                            ))}
                          </div>
                        </div>
                      )}
                    </div>
                  ) : (
                    <div className="pt-4 border-t border-slate-200 dark:border-slate-800 text-xs text-slate-500 dark:text-slate-400">
                      Здесь появится готовая статья после запуска агента. Вы сможете сразу скопировать Markdown, скачать `.md` или перенести статью в Конвейер для генерации иллюстраций и 10-пт проверки.
                    </div>
                  )}
                </div>
              )}

              {/* ВКЛАДКА 2: ПОСЛЕДОВАТЕЛЬНАЯ ОЧЕРЕДЬ ЗАДАНИЙ, RSS-ПАРСЕР И DLE 17.1 */}
              {activeTab === 'tasks' && (
                <AgentTasksPanel
                  agent={selectedAgent}
                  niches={niches}
                  tasks={tasks}
                  queueRunning={queueRunning}
                  onTasksChange={(nextTasks, nextRunning) => {
                    setTasks(nextTasks);
                    setQueueRunning(nextRunning);
                  }}
                  onRefreshAll={async () => {
                    await onRefresh();
                    const freshRuns = await apiFetch<AiAgentRun[]>(`/agents/${selectedAgent.id}/runs`).catch(() => null);
                    if (freshRuns) setRuns(freshRuns);
                  }}
                  onError={setError}
                />
              )}

              {/* ВКЛАДКА 3: ИНСТРУКЦИИ И ВЫБОР ПОДКЛЮЧЁННОЙ LLM */}
              {activeTab === 'instructions' && (
                <form onSubmit={handleSaveAgent} className="p-6 space-y-5">
                  <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                    <div className="space-y-1">
                      <label className="block text-xs font-medium text-slate-600 dark:text-slate-400">
                        Название агента
                      </label>
                      <input
                        type="text"
                        value={editName}
                        onChange={(e) => setEditName(e.target.value)}
                        required
                        maxLength={120}
                        className="w-full px-3 py-2 text-sm bg-slate-50 dark:bg-slate-950 text-slate-900 dark:text-slate-100 border border-slate-300 dark:border-slate-700 rounded-lg focus:outline-none focus:ring-2 focus:ring-blue-600"
                      />
                    </div>

                    <div className="space-y-1">
                      <label className="block text-xs font-medium text-slate-600 dark:text-slate-400">
                        Краткое описание роли
                      </label>
                      <input
                        type="text"
                        value={editDesc}
                        onChange={(e) => setEditDesc(e.target.value)}
                        maxLength={300}
                        placeholder="Напр.: Резкий разбор новостей IT без канцелярита"
                        className="w-full px-3 py-2 text-sm bg-slate-50 dark:bg-slate-950 text-slate-900 dark:text-slate-100 border border-slate-300 dark:border-slate-700 rounded-lg focus:outline-none focus:ring-2 focus:ring-blue-600"
                      />
                    </div>
                  </div>

                  {/* Блок выбора доступной LLM из Настроек */}
                  <div className="p-4 bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-800 rounded-xl space-y-3">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <span className="text-xs font-semibold text-slate-800 dark:text-slate-200">
                        LLM-модель (из подключённых в Настройках)
                      </span>
                      <span className="text-[11px] text-slate-500 dark:text-slate-400">
                        Доступно провайдеров: <span className="font-mono tabular-nums">{groups.length}</span>
                      </span>
                    </div>

                    <div className="grid grid-cols-1 md:grid-cols-3 gap-3">
                      <div className="space-y-1">
                        <label className="block text-[11px] text-slate-500 dark:text-slate-400">Провайдер</label>
                        <select
                          value={editProvider}
                          onChange={(e) => {
                            const nextProv = e.target.value as TextProviderId | '';
                            setEditProvider(nextProv);
                            setEditCustomModelMode(false);
                            if (!nextProv) {
                              setEditModel('');
                            } else {
                              const grp = groups.find((g) => g.provider_id === nextProv);
                              setEditModel(grp?.default_model || '');
                            }
                          }}
                          className="w-full px-3 py-2 text-xs bg-white dark:bg-slate-900 text-slate-900 dark:text-slate-100 border border-slate-300 dark:border-slate-700 rounded-lg"
                        >
                          <option value="">
                            По умолчанию из Настроек ({modelCatalog?.defaultProvider || 'wormsoft'})
                          </option>
                          {groups.map((g) => (
                            <option key={g.provider_id} value={g.provider_id}>
                              {g.provider_name}
                            </option>
                          ))}
                        </select>
                      </div>

                      <div className="space-y-1">
                        <div className="flex items-center justify-between gap-1">
                          <label className="block text-[11px] text-slate-500 dark:text-slate-400">
                            Модель {selectedEditGroup?.live ? '· актуальный список' : ''}
                          </label>
                          {editProvider && (
                            <button
                              type="button"
                              onClick={() => setEditCustomModelMode((v) => !v)}
                              className="text-[11px] text-blue-700 dark:text-blue-400 hover:underline"
                            >
                              {editCustomModelMode ? 'Из списка' : 'Ввести вручную'}
                            </button>
                          )}
                        </div>

                        {!editProvider ? (
                          <input
                            type="text"
                            disabled
                            value={modelCatalog?.defaultModel || 'Наследуется из Настроек'}
                            className="w-full px-3 py-2 text-xs font-mono bg-slate-100 dark:bg-slate-900 text-slate-500 border border-slate-200 dark:border-slate-800 rounded-lg"
                          />
                        ) : editCustomModelMode || !selectedEditGroup ? (
                          <input
                            type="text"
                            value={editModel}
                            onChange={(e) => setEditModel(e.target.value)}
                            placeholder={selectedEditGroup?.default_model || 'Имя модели'}
                            className="w-full px-3 py-2 text-xs font-mono bg-white dark:bg-slate-900 text-slate-900 dark:text-slate-100 border border-slate-300 dark:border-slate-700 rounded-lg"
                          />
                        ) : (
                          <select
                            value={editModel}
                            onChange={(e) => setEditModel(e.target.value)}
                            className="w-full px-3 py-2 text-xs font-mono bg-white dark:bg-slate-900 text-slate-900 dark:text-slate-100 border border-slate-300 dark:border-slate-700 rounded-lg"
                          >
                            {selectedEditGroup.models.map((m) => (
                              <option key={m} value={m}>
                                {m}
                              </option>
                            ))}
                          </select>
                        )}
                      </div>

                      <div className="space-y-1">
                        <label className="block text-[11px] text-slate-500 dark:text-slate-400">
                          Креативность (температура): <span className="font-mono tabular-nums">{editTemp.toFixed(1)}</span>
                        </label>
                        <select
                          value={String(editTemp)}
                          onChange={(e) => setEditTemp(Number(e.target.value))}
                          className="w-full px-3 py-2 text-xs bg-white dark:bg-slate-900 text-slate-900 dark:text-slate-100 border border-slate-300 dark:border-slate-700 rounded-lg"
                        >
                          <option value="0.3">0.3 · Точный и фактологичный</option>
                          <option value="0.5">0.5 · Сдержанный редакторский</option>
                          <option value="0.7">0.7 · Сбалансированный (реком.)</option>
                          <option value="0.9">0.9 · Выразительный и авторский</option>
                        </select>
                      </div>
                    </div>

                    {editProvider && !selectedEditGroup && (
                      <p className="text-xs text-amber-700 dark:text-amber-400">
                        Провайдер «{editProvider}» сейчас не подключён в окружении (.env). Выберите другой из списка или режим «По умолчанию из Настроек».
                      </p>
                    )}
                  </div>

                  <div className="space-y-1.5">
                    <div className="flex items-center justify-between gap-2">
                      <label className="text-xs font-medium text-slate-600 dark:text-slate-400">
                        Текстовые инструкции (System Prompt)
                      </label>
                      <span className="text-[11px] font-mono tabular-nums text-slate-400">
                        {editInstruction.length.toLocaleString('ru-RU')} зн.
                      </span>
                    </div>
                    <textarea
                      rows={9}
                      value={editInstruction}
                      onChange={(e) => setEditInstruction(e.target.value)}
                      placeholder="Опишите роль агента, целевую аудиторию, тон голоса, правила структуры, запрещённые приёмы и формат подачи..."
                      className="w-full p-3.5 text-sm bg-slate-50 dark:bg-slate-950 text-slate-900 dark:text-slate-100 border border-slate-300 dark:border-slate-700 rounded-xl focus:outline-none focus:ring-2 focus:ring-blue-600 leading-relaxed"
                    />
                  </div>

                  <div className="flex flex-wrap items-center justify-between gap-3 pt-2 border-t border-slate-200 dark:border-slate-800">
                    <button
                      type="button"
                      onClick={() => setConfirmDeleteAgent(selectedAgent)}
                      className="px-3.5 py-2 text-xs font-medium text-red-700 dark:text-red-400 hover:bg-red-50 dark:hover:bg-red-950/40 rounded-lg inline-flex items-center gap-1.5 whitespace-nowrap"
                    >
                      <Trash2 className="w-3.5 h-3.5" />
                      Удалить агента
                    </button>

                    <div className="flex items-center gap-3">
                      {savedNotice && (
                        <span className="text-xs text-emerald-700 dark:text-emerald-400">{savedNotice}</span>
                      )}
                      <button
                        type="submit"
                        disabled={savingAgent}
                        className="px-4 py-2 text-xs font-medium bg-blue-700 hover:bg-blue-800 dark:bg-blue-600 dark:hover:bg-blue-500 disabled:opacity-50 text-white rounded-lg inline-flex items-center gap-1.5 whitespace-nowrap"
                      >
                        <Save className="w-3.5 h-3.5" />
                        {savingAgent ? 'Сохранение...' : 'Сохранить настройки'}
                      </button>
                    </div>
                  </div>
                </form>
              )}

              {/* ВКЛАДКА 3: БАЗА .MD-ФАЙЛОВ ИНСТРУКЦИЙ */}
              {activeTab === 'files' && (
                <div className="p-6 space-y-5">
                  <div
                    onDragOver={(e) => {
                      e.preventDefault();
                      setFilesDragActive(true);
                    }}
                    onDragLeave={() => setFilesDragActive(false)}
                    onDrop={handleDropOnAgentFiles}
                    className={`border border-dashed rounded-xl p-6 text-center space-y-2.5 transition-colors ${
                      filesDragActive
                        ? 'border-blue-600 bg-blue-50/50 dark:bg-blue-950/30'
                        : 'border-slate-300 dark:border-slate-700 bg-slate-50/60 dark:bg-slate-950/50'
                    }`}
                  >
                    <input
                      ref={agentFileInputRef}
                      type="file"
                      multiple
                      accept=".md,.markdown,text/markdown,text/plain"
                      className="hidden"
                      onChange={(e) => {
                        if (e.target.files?.length) {
                          void handleUploadFilesToSelected(e.target.files);
                          e.target.value = '';
                        }
                      }}
                    />
                    <Upload className="w-5 h-5 mx-auto text-slate-400" />
                    <div className="text-xs text-slate-700 dark:text-slate-300">
                      Перетащите сюда один или несколько файлов <span className="font-mono">.md</span> (редполитика, примеры, структура)
                    </div>
                    <div className="flex flex-wrap items-center justify-center gap-2 pt-1">
                      <button
                        type="button"
                        disabled={uploadingFiles}
                        onClick={() => agentFileInputRef.current?.click()}
                        className="px-3.5 py-1.5 text-xs font-medium bg-blue-700 hover:bg-blue-800 dark:bg-blue-600 dark:hover:bg-blue-500 disabled:opacity-50 text-white rounded-lg inline-flex items-center gap-1.5 whitespace-nowrap"
                      >
                        <Upload className="w-3.5 h-3.5" />
                        {uploadingFiles ? 'Загрузка...' : 'Выбрать .md файлы'}
                      </button>
                      <button
                        type="button"
                        onClick={() => setShowManualMdForm((v) => !v)}
                        className="px-3.5 py-1.5 text-xs font-medium bg-white dark:bg-slate-900 border border-slate-300 dark:border-slate-700 hover:bg-slate-100 dark:hover:bg-slate-800 text-slate-700 dark:text-slate-200 rounded-lg inline-flex items-center gap-1.5 whitespace-nowrap"
                      >
                        <Plus className="w-3.5 h-3.5" />
                        Создать .md вручную
                      </button>
                    </div>
                  </div>

                  {showManualMdForm && (
                    <form
                      onSubmit={handleCreateManualMd}
                      className="p-4 bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-800 rounded-xl space-y-3"
                    >
                      <div className="flex items-center justify-between gap-2">
                        <span className="text-xs font-semibold text-slate-800 dark:text-slate-200">
                          Новый Markdown-файл инструкций
                        </span>
                        <button
                          type="button"
                          onClick={() => setShowManualMdForm(false)}
                          className="p-1 text-slate-400 hover:text-slate-700"
                        >
                          <X className="w-4 h-4" />
                        </button>
                      </div>
                      <input
                        type="text"
                        value={manualMdName}
                        onChange={(e) => setManualMdName(e.target.value)}
                        required
                        placeholder="Имя файла, напр. tone_of_voice.md"
                        className="w-full px-3 py-2 text-xs font-mono bg-white dark:bg-slate-900 text-slate-900 dark:text-slate-100 border border-slate-300 dark:border-slate-700 rounded-lg"
                      />
                      <textarea
                        rows={6}
                        value={manualMdContent}
                        onChange={(e) => setManualMdContent(e.target.value)}
                        required
                        placeholder="# Правила стиля&#10;- Пиши короткими абзацами..."
                        className="w-full p-3 text-xs font-mono bg-white dark:bg-slate-900 text-slate-900 dark:text-slate-100 border border-slate-300 dark:border-slate-700 rounded-lg"
                      />
                      <div className="flex justify-end gap-2">
                        <button
                          type="submit"
                          disabled={uploadingFiles}
                          className="px-4 py-1.5 text-xs font-medium bg-slate-900 dark:bg-blue-600 text-white rounded-lg whitespace-nowrap"
                        >
                          Сохранить файл
                        </button>
                      </div>
                    </form>
                  )}

                  <div className="flex items-center justify-between gap-2 text-xs text-slate-500 dark:text-slate-400">
                    <span>
                      Активные файлы объединяются с текстовой инструкцией по порядку сверху вниз.
                    </span>
                    <span className={`font-mono tabular-nums ${overBudget ? 'text-amber-700 dark:text-amber-400 font-medium' : ''}`}>
                      Бюджет контекста: {totalActiveChars.toLocaleString('ru-RU')} / {MAX_INSTRUCTION_BUDGET.toLocaleString('ru-RU')} зн.
                    </span>
                  </div>

                  {!selectedAgent.files || selectedAgent.files.length === 0 ? (
                    <div className="py-8 text-center text-xs text-slate-500 dark:text-slate-400 border border-slate-200 dark:border-slate-800 rounded-xl">
                      У этого агента пока нет загруженных <span className="font-mono">.md</span>-файлов.
                    </div>
                  ) : (
                    <div className="border border-slate-200 dark:border-slate-800 rounded-xl divide-y divide-slate-200 dark:divide-slate-800">
                      {selectedAgent.files.map((file, idx) => (
                        <div
                          key={file.id}
                          className={`px-4 py-3 flex flex-wrap items-center justify-between gap-3 ${
                            file.is_enabled === 1 ? '' : 'opacity-60 bg-slate-50/70 dark:bg-slate-950/60'
                          }`}
                        >
                          <div className="flex items-center gap-3 min-w-0 flex-1">
                            <FileText className="w-4 h-4 text-slate-400 shrink-0" />
                            <div className="min-w-0">
                              <div className="text-xs font-mono font-medium text-slate-900 dark:text-slate-100 truncate">
                                {file.filename}
                              </div>
                              <div className="text-[11px] text-slate-500 dark:text-slate-400 font-mono tabular-nums">
                                {file.char_count.toLocaleString('ru-RU')} зн. · {file.is_enabled === 1 ? 'Включён' : 'Отключён'}
                              </div>
                            </div>
                          </div>

                          <div className="flex items-center gap-1.5 shrink-0">
                            <button
                              type="button"
                              onClick={() => void handleToggleFile(file)}
                              className={`px-2.5 py-1 text-[11px] font-medium rounded-md transition-colors whitespace-nowrap ${
                                file.is_enabled === 1
                                  ? 'bg-emerald-50 dark:bg-emerald-950/50 text-emerald-700 dark:text-emerald-400 border border-emerald-200 dark:border-emerald-900'
                                  : 'bg-slate-100 dark:bg-slate-800 text-slate-600 dark:text-slate-400'
                              }`}
                            >
                              {file.is_enabled === 1 ? 'Вкл' : 'Выкл'}
                            </button>
                            <button
                              type="button"
                              disabled={idx === 0}
                              onClick={() => void handleMoveFile(file, 'up')}
                              title="Выше"
                              className="p-1.5 text-slate-400 hover:text-slate-700 dark:hover:text-slate-200 disabled:opacity-30 rounded-md"
                            >
                              <ArrowUp className="w-3.5 h-3.5" />
                            </button>
                            <button
                              type="button"
                              disabled={idx === selectedAgent.files!.length - 1}
                              onClick={() => void handleMoveFile(file, 'down')}
                              title="Ниже"
                              className="p-1.5 text-slate-400 hover:text-slate-700 dark:hover:text-slate-200 disabled:opacity-30 rounded-md"
                            >
                              <ArrowDown className="w-3.5 h-3.5" />
                            </button>
                            <button
                              type="button"
                              onClick={() => {
                                setEditingFile(file);
                                setEditingFileName(file.filename);
                                setEditingFileContent(file.content);
                              }}
                              title="Просмотр / редактирование"
                              className="p-1.5 text-slate-500 hover:text-blue-700 dark:hover:text-blue-400 rounded-md"
                            >
                              <Pencil className="w-3.5 h-3.5" />
                            </button>
                            <button
                              type="button"
                              onClick={() => setConfirmDeleteFile(file)}
                              title="Удалить файл"
                              className="p-1.5 text-slate-400 hover:text-red-600 dark:hover:text-red-400 rounded-md"
                            >
                              <Trash2 className="w-3.5 h-3.5" />
                            </button>
                          </div>
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              )}
            </section>
          )}
        </div>
      )}

      {/* Модальное окно создания нового AI-агента */}
      {createModalOpen && (
        <div
          className="fixed inset-0 z-50 bg-slate-950/70 flex items-center justify-center p-4"
          onClick={onCloseCreateModal}
        >
          <div
            className="w-full max-w-2xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl p-6 space-y-4 max-h-[90vh] overflow-y-auto"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-start justify-between gap-4">
              <div>
                <h3 className="text-base font-semibold text-slate-900 dark:text-slate-100">Создать AI-агента</h3>
                <p className="text-xs text-slate-500 dark:text-slate-400 mt-0.5">
                  Настройте роль, выберите модель из подключённых в Настройках и прикрепите текстовые или .md инструкции.
                </p>
              </div>
              <button
                type="button"
                onClick={onCloseCreateModal}
                className="p-1.5 text-slate-400 hover:text-slate-700 dark:hover:text-slate-200 rounded-lg"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <form onSubmit={handleCreateAgent} className="space-y-4">
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div className="space-y-1">
                  <label className="block text-xs font-medium text-slate-600 dark:text-slate-400">
                    Название агента
                  </label>
                  <input
                    type="text"
                    value={newName}
                    onChange={(e) => setNewName(e.target.value)}
                    required
                    autoFocus
                    maxLength={120}
                    placeholder="Напр.: Ньюсмейкер IT и гаджетов"
                    className="w-full px-3 py-2 text-sm bg-slate-50 dark:bg-slate-950 text-slate-900 dark:text-slate-100 border border-slate-300 dark:border-slate-700 rounded-lg focus:outline-none focus:ring-2 focus:ring-blue-600"
                  />
                </div>
                <div className="space-y-1">
                  <label className="block text-xs font-medium text-slate-600 dark:text-slate-400">
                    Краткое описание
                  </label>
                  <input
                    type="text"
                    value={newDesc}
                    onChange={(e) => setNewDesc(e.target.value)}
                    maxLength={300}
                    placeholder="Статьи по ссылкам и инфоповодам"
                    className="w-full px-3 py-2 text-sm bg-slate-50 dark:bg-slate-950 text-slate-900 dark:text-slate-100 border border-slate-300 dark:border-slate-700 rounded-lg focus:outline-none focus:ring-2 focus:ring-blue-600"
                  />
                </div>
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                <div className="space-y-1">
                  <label className="block text-xs font-medium text-slate-600 dark:text-slate-400">
                    Подключённый провайдер
                  </label>
                  <select
                    value={newProvider}
                    onChange={(e) => {
                      const next = e.target.value as TextProviderId | '';
                      setNewProvider(next);
                      const grp = groups.find((g) => g.provider_id === next);
                      setNewModel(grp?.default_model || '');
                    }}
                    className="w-full px-3 py-2 text-xs bg-slate-50 dark:bg-slate-950 text-slate-900 dark:text-slate-100 border border-slate-300 dark:border-slate-700 rounded-lg"
                  >
                    <option value="">По умолчанию из Настроек</option>
                    {groups.map((g) => (
                      <option key={g.provider_id} value={g.provider_id}>
                        {g.provider_name}
                      </option>
                    ))}
                  </select>
                </div>

                <div className="space-y-1">
                  <label className="block text-xs font-medium text-slate-600 dark:text-slate-400">
                    Модель LLM
                  </label>
                  {!newProvider || !selectedCreateGroup ? (
                    <input
                      type="text"
                      disabled
                      value={modelCatalog?.defaultModel || 'Из Настроек'}
                      className="w-full px-3 py-2 text-xs font-mono bg-slate-100 dark:bg-slate-900 text-slate-500 border border-slate-200 dark:border-slate-800 rounded-lg"
                    />
                  ) : (
                    <select
                      value={newModel}
                      onChange={(e) => setNewModel(e.target.value)}
                      className="w-full px-3 py-2 text-xs font-mono bg-slate-50 dark:bg-slate-950 text-slate-900 dark:text-slate-100 border border-slate-300 dark:border-slate-700 rounded-lg"
                    >
                      {selectedCreateGroup.models.map((m) => (
                        <option key={m} value={m}>
                          {m}
                        </option>
                      ))}
                    </select>
                  )}
                </div>

                <div className="space-y-1">
                  <label className="block text-xs font-medium text-slate-600 dark:text-slate-400">
                    Температура
                  </label>
                  <select
                    value={String(newTemp)}
                    onChange={(e) => setNewTemp(Number(e.target.value))}
                    className="w-full px-3 py-2 text-xs bg-slate-50 dark:bg-slate-950 text-slate-900 dark:text-slate-100 border border-slate-300 dark:border-slate-700 rounded-lg"
                  >
                    <option value="0.3">0.3 · Точный</option>
                    <option value="0.7">0.7 · Сбалансированный</option>
                    <option value="0.9">0.9 · Креативный</option>
                  </select>
                </div>
              </div>

              <div className="space-y-1">
                <label className="block text-xs font-medium text-slate-600 dark:text-slate-400">
                  Текстовая инструкция агента
                </label>
                <textarea
                  rows={5}
                  value={newInstruction}
                  onChange={(e) => setNewInstruction(e.target.value)}
                  placeholder="Ты — опытный автор Дзена. Пиши живо, с конкретными цифрами и сильным заходом в первых трёх абзацах..."
                  className="w-full p-3 text-sm bg-slate-50 dark:bg-slate-950 text-slate-900 dark:text-slate-100 border border-slate-300 dark:border-slate-700 rounded-lg focus:outline-none focus:ring-2 focus:ring-blue-600"
                />
              </div>

              <div
                onDragOver={(e) => {
                  e.preventDefault();
                  setCreateDragActive(true);
                }}
                onDragLeave={() => setCreateDragActive(false)}
                onDrop={handleDropOnCreate}
                className={`border border-dashed rounded-lg p-4 space-y-2 transition-colors ${
                  createDragActive
                    ? 'border-blue-600 bg-blue-50/50 dark:bg-blue-950/30'
                    : 'border-slate-300 dark:border-slate-700 bg-slate-50 dark:bg-slate-950'
                }`}
              >
                <input
                  ref={createFileInputRef}
                  type="file"
                  multiple
                  accept=".md,.markdown,text/markdown,text/plain"
                  className="hidden"
                  onChange={(e) => {
                    if (e.target.files?.length) {
                      void readMdFilesFromFileList(e.target.files).then(({ files, warnings }) => {
                        if (warnings.length) setError(warnings.join(' '));
                        if (files.length) setNewFiles((prev) => [...prev, ...files].slice(0, 12));
                      });
                      e.target.value = '';
                    }
                  }}
                />
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="text-xs text-slate-600 dark:text-slate-400">
                    Инструкции в формате <span className="font-mono">.md</span> (можно выбрать несколько файлов)
                  </span>
                  <button
                    type="button"
                    onClick={() => createFileInputRef.current?.click()}
                    className="px-3 py-1.5 text-xs font-medium bg-white dark:bg-slate-900 border border-slate-300 dark:border-slate-700 hover:bg-slate-100 dark:hover:bg-slate-800 text-slate-700 dark:text-slate-200 rounded-lg inline-flex items-center gap-1.5 whitespace-nowrap"
                  >
                    <Upload className="w-3.5 h-3.5" />
                    Загрузить .md
                  </button>
                </div>

                {newFiles.length > 0 && (
                  <div className="divide-y divide-slate-200 dark:divide-slate-800 border border-slate-200 dark:border-slate-800 rounded-lg bg-white dark:bg-slate-900">
                    {newFiles.map((f, idx) => (
                      <div key={`${f.filename}-${idx}`} className="px-3 py-1.5 flex items-center justify-between gap-2 text-xs">
                        <span className="font-mono text-slate-800 dark:text-slate-200 truncate">{f.filename}</span>
                        <div className="flex items-center gap-2 shrink-0">
                          <span className="font-mono tabular-nums text-[11px] text-slate-400">
                            {f.content.length.toLocaleString('ru-RU')} зн.
                          </span>
                          <button
                            type="button"
                            onClick={() => setNewFiles((prev) => prev.filter((_, i) => i !== idx))}
                            className="p-1 text-slate-400 hover:text-red-600"
                          >
                            <X className="w-3.5 h-3.5" />
                          </button>
                        </div>
                      </div>
                    ))}
                  </div>
                )}
              </div>

              {error && <div className="text-xs text-red-600 dark:text-red-400">{error}</div>}

              <div className="flex items-center justify-end gap-2 pt-1">
                <button
                  type="button"
                  onClick={onCloseCreateModal}
                  className="px-3.5 py-2 text-xs font-medium text-slate-600 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800 rounded-lg whitespace-nowrap"
                >
                  Отмена
                </button>
                <button
                  type="submit"
                  disabled={creating}
                  className="px-4 py-2 text-xs font-medium bg-blue-700 hover:bg-blue-800 dark:bg-blue-600 dark:hover:bg-blue-500 disabled:opacity-50 text-white rounded-lg inline-flex items-center gap-1.5 whitespace-nowrap"
                >
                  <Plus className="w-3.5 h-3.5" />
                  {creating ? 'Создание...' : 'Создать агента'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* Модальное окно просмотра / редактирования .md файла */}
      {editingFile && (
        <div
          className="fixed inset-0 z-50 bg-slate-950/70 flex items-center justify-center p-4"
          onClick={() => setEditingFile(null)}
        >
          <div
            className="w-full max-w-2xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl p-6 space-y-4"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-start justify-between gap-4">
              <div>
                <h3 className="text-base font-semibold text-slate-900 dark:text-slate-100">
                  Редактирование .md инструкций
                </h3>
                <p className="text-xs text-slate-500 dark:text-slate-400 font-mono tabular-nums mt-0.5">
                  {editingFileContent.length.toLocaleString('ru-RU')} знаков
                </p>
              </div>
              <button
                type="button"
                onClick={() => setEditingFile(null)}
                className="p-1.5 text-slate-400 hover:text-slate-700 dark:hover:text-slate-200 rounded-lg"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <form onSubmit={handleSaveEditingFile} className="space-y-3">
              <input
                type="text"
                value={editingFileName}
                onChange={(e) => setEditingFileName(e.target.value)}
                required
                className="w-full px-3 py-2 text-xs font-mono bg-slate-50 dark:bg-slate-950 text-slate-900 dark:text-slate-100 border border-slate-300 dark:border-slate-700 rounded-lg"
              />
              <textarea
                rows={12}
                value={editingFileContent}
                onChange={(e) => setEditingFileContent(e.target.value)}
                required
                className="w-full p-3 text-xs font-mono bg-slate-50 dark:bg-slate-950 text-slate-900 dark:text-slate-100 border border-slate-300 dark:border-slate-700 rounded-lg leading-relaxed"
              />
              <div className="flex items-center justify-end gap-2">
                <button
                  type="button"
                  onClick={() => setEditingFile(null)}
                  className="px-3.5 py-2 text-xs font-medium text-slate-600 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800 rounded-lg"
                >
                  Отмена
                </button>
                <button
                  type="submit"
                  disabled={savingFileModal}
                  className="px-4 py-2 text-xs font-medium bg-blue-700 hover:bg-blue-800 dark:bg-blue-600 dark:hover:bg-blue-500 text-white rounded-lg"
                >
                  {savingFileModal ? 'Сохранение...' : 'Сохранить файл'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* Модальное окно подтверждения удаления агента */}
      {confirmDeleteAgent && (
        <div
          className="fixed inset-0 z-50 bg-slate-950/70 flex items-center justify-center p-4"
          onClick={() => !deletingAgent && setConfirmDeleteAgent(null)}
        >
          <div
            className="w-full max-w-md bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl p-6 space-y-4"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-start justify-between gap-3">
              <h3 className="text-base font-semibold text-slate-900 dark:text-slate-100">
                Удалить AI-агента?
              </h3>
              <button
                type="button"
                disabled={deletingAgent}
                onClick={() => setConfirmDeleteAgent(null)}
                className="p-1 text-slate-400 hover:text-slate-700 dark:hover:text-slate-200 rounded-lg"
              >
                <X className="w-4 h-4" />
              </button>
            </div>
            <p className="text-xs text-slate-500 dark:text-slate-400">
              Агент <span className="font-medium text-slate-800 dark:text-slate-200">«{confirmDeleteAgent.name}»</span>, его база <span className="font-mono">.md</span>-файлов и история запусков будут удалены.
            </p>
            <div className="flex items-center justify-end gap-2 pt-2">
              <button
                type="button"
                disabled={deletingAgent}
                onClick={() => setConfirmDeleteAgent(null)}
                className="px-3.5 py-2 text-xs font-medium bg-slate-100 dark:bg-slate-800 text-slate-700 dark:text-slate-200 rounded-lg"
              >
                Отмена
              </button>
              <button
                type="button"
                disabled={deletingAgent}
                onClick={() => void handleDeleteAgent()}
                className="px-4 py-2 text-xs font-medium bg-red-600 hover:bg-red-700 text-white rounded-lg inline-flex items-center gap-1.5"
              >
                <Trash2 className="w-3.5 h-3.5" />
                {deletingAgent ? 'Удаление...' : 'Удалить'}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Модальное окно подтверждения удаления .md файла */}
      {confirmDeleteFile && (
        <div
          className="fixed inset-0 z-50 bg-slate-950/70 flex items-center justify-center p-4"
          onClick={() => setConfirmDeleteFile(null)}
        >
          <div
            className="w-full max-w-md bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl p-6 space-y-4"
            onClick={(e) => e.stopPropagation()}
          >
            <h3 className="text-base font-semibold text-slate-900 dark:text-slate-100">
              Удалить файл инструкций?
            </h3>
            <p className="text-xs text-slate-500 dark:text-slate-400">
              Файл <span className="font-mono text-slate-800 dark:text-slate-200">{confirmDeleteFile.filename}</span> будет удалён у этого агента.
            </p>
            <div className="flex items-center justify-end gap-2 pt-2">
              <button
                type="button"
                onClick={() => setConfirmDeleteFile(null)}
                className="px-3.5 py-2 text-xs font-medium bg-slate-100 dark:bg-slate-800 text-slate-700 dark:text-slate-200 rounded-lg"
              >
                Отмена
              </button>
              <button
                type="button"
                onClick={() => void handleConfirmDeleteFile()}
                className="px-4 py-2 text-xs font-medium bg-red-600 hover:bg-red-700 text-white rounded-lg"
              >
                Удалить
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
