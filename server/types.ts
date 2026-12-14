export type TextProviderId =
  | 'gemini'
  | 'zai'
  | 'ollama'
  | 'wormsoft'
  | 'openai'
  | 'deepseek'
  | 'openrouter'
  | 'groq'
  | 'qwen'
  | 'mistral'
  | 'xai'
  | 'together'
  | 'anthropic'
  | 'yandex'
  | 'custom_openai';

export type ImageProviderId = 'gemini' | 'zai' | 'openai' | 'kandinsky' | 'disabled';

export interface Niche {
  id: number;
  name: string;
  rpm_range: string;
  growth_note: string;
  ai_fit: string;
  default_tone: string;
  cpa_notes: string;
  is_top10: number;
  created_at: string;
}

export interface CpaOffer {
  id: number;
  niche_id: number;
  niche_name?: string;
  title: string;
  affiliate_url: string;
  anchor_text: string;
  payout_note: string;
  pitch_hint: string;
  is_active: number;
  created_at: string;
}

export interface Topic {
  id: number;
  niche_id: number;
  niche_name?: string;
  title: string;
  angle: string;
  source: 'trend_rss' | 'ai_search' | 'manual';
  source_url: string;
  demand_score: number;
  competition_score: number;
  niche_fit_score: number;
  cpa_score: number;
  priority_score: number;
  status: 'new' | 'approved' | 'in_progress' | 'completed' | 'rejected';
  created_at: string;
}

export interface RagSample {
  id: number;
  niche_id: number;
  niche_name?: string;
  title: string;
  content: string;
  style_summary: string;
  embedding_json: string;
  avg_sentence_len: number;
  avg_paragraph_sentences: number;
  subjectivity_score: number;
  created_at: string;
}

export interface ValidatorCheckItem {
  id: number;
  code: string;
  label: string;
  criterion: string;
  status: 'pass' | 'warn' | 'fail';
  actual: string;
  action: string;
  details?: string;
}

export interface ValidatorReport {
  passed_count: number;
  total_count: number;
  overall_status: 'ready' | 'needs_humanizer' | 'needs_injector' | 'needs_rewrite' | 'manual_check';
  char_count: number;
  em_dash_count: number;
  cliche_matches: string[];
  checks: ValidatorCheckItem[];
  first_three_paragraphs_ok: boolean;
}

export interface FactcheckFlag {
  claim: string;
  severity: 'high' | 'medium' | 'low';
  reason: string;
  suggestion: string;
}

export interface ArticleImage {
  role: 'cover' | 'inline_1' | 'inline_2';
  url: string;
  filename: string;
  prompt: string;
  caption: string;
  authenticity_note: string;
}

export interface PipelineStageState {
  stage: number;
  key: string;
  name: string;
  status: 'pending' | 'running' | 'done' | 'error';
  duration_ms?: number;
  summary?: string;
  error?: string;
}

export type PipelineMode = 'economy' | 'balanced' | 'full';

export interface FallbackProviderTarget {
  provider: TextProviderId;
  model: string;
}

export interface Article {
  id: number;
  topic_id: number | null;
  niche_id: number;
  niche_name?: string;
  cpa_offer_id: number | null;
  title: string;
  subtitle: string;
  rubric: string;
  tags_json: string;
  preview_description: string;
  provider_used: string;
  tokens_used: number;
  status: 'queued' | 'generating' | 'needs_review' | 'ready' | 'published_tg' | 'failed';
  current_stage: number;
  stages_json: string;
  strategist_brief_json: string;
  seo_core_json: string;
  architect_plan: string;
  draft_text: string;
  stylist_text: string;
  final_markdown: string;
  final_html: string;
  validator_json: string;
  factcheck_flags_json: string;
  images_json: string;
  telegram_status: string;
  telegram_message_id: string;
  error_message: string;
  source_context?: string;
  agent_id?: number | null;
  agent_name?: string;
  next_retry_at?: number;
  retry_attempts?: number;
  created_at: string;
  updated_at: string;
}

export interface AppSettings {
  text_provider: TextProviderId;
  text_model: string;
  fast_model: string;
  pipeline_mode: PipelineMode;
  auto_fallback_enabled: boolean;
  fallback_providers: FallbackProviderTarget[];
  image_provider: ImageProviderId;
  image_model: string;
  custom_openai_base_url: string;
  custom_openai_model: string;
  ollama_base_url: string;
  topic_auto_approve_threshold: number;
  target_char_count: number;
  telegram_enabled: boolean;
  telegram_channel_id: string;
  humanizer_enabled: boolean;
  intent_matching_enabled: boolean;
}

export interface ProviderStatus {
  id: string;
  name: string;
  kind: 'text' | 'image' | 'telegram';
  configured: boolean;
  note: string;
  defaultModel: string;
}

export interface PromptItem {
  id: number;
  title: string;
  content: string;
  created_at: string;
  updated_at: string;
}

export interface AiAgentFile {
  id: number;
  agent_id: number;
  filename: string;
  content: string;
  char_count: number;
  is_enabled: number;
  sort_order: number;
  created_at: string;
}

export interface AiAgent {
  id: number;
  name: string;
  description: string;
  system_instruction: string;
  provider_id: TextProviderId | '';
  model_id: string;
  temperature: number;
  created_at: string;
  updated_at: string;
  files?: AiAgentFile[];
  files_count?: number;
  active_files_count?: number;
  total_instruction_chars?: number;
  pending_tasks_count?: number;
  running_tasks_count?: number;
}

export interface AiAgentRun {
  id: number;
  agent_id: number;
  task_id?: number | null;
  niche_id: number | null;
  niche_name?: string;
  input_text: string;
  extracted_urls_json: string;
  output_markdown: string;
  output_html: string;
  rss_item_url: string;
  dle_status: 'not_sent' | 'published' | 'failed';
  dle_post_id: string;
  dle_post_url: string;
  dle_error: string;
  provider_used: string;
  tokens_used: number;
  duration_ms: number;
  article_id: number | null;
  created_at: string;
}

export interface AiAgentTask {
  id: number;
  agent_id: number;
  task_type: 'manual' | 'rss';
  title: string;
  input_text: string;
  rss_urls_json: string;
  rss_keywords: string;
  max_items_per_run: number;
  fetch_full_article: number;
  niche_id: number | null;
  niche_name?: string;
  target_char_count: number;
  auto_publish_dle: number;
  dle_category: string;
  schedule_minutes: number;
  status: 'pending' | 'running' | 'completed' | 'paused_limit' | 'failed';
  sort_order: number;
  runs_count: number;
  next_run_at: number;
  last_run_at: string;
  last_error: string;
  created_at: string;
  updated_at: string;
}

export interface RssFeedItem {
  guid: string;
  title: string;
  link: string;
  description: string;
  pubDate: string;
  feedUrl: string;
}

export interface DleConfigPublic {
  enabled: boolean;
  site_url: string;
  endpoint_path: string;
  default_category: string;
  author: string;
  approve: number;
  allow_main: number;
  api_key_configured: boolean;
  api_key_source: 'env' | 'db' | 'none';
  api_key_masked: string;
}

export interface DleCategoryItem {
  id: string;
  name: string;
  alt_name?: string;
}

export interface AvailableModelGroup {
  provider_id: TextProviderId;
  provider_name: string;
  default_model: string;
  note: string;
  models: string[];
  live: boolean;
}

export interface ExtractedUrlPreview {
  url: string;
  ok: boolean;
  title: string;
  excerpt: string;
  char_count: number;
  error?: string;
}

