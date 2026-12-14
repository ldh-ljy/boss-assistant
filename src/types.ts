import { z } from 'zod';

export const districtsSchema = z.union([z.string(), z.array(z.string())])
  .transform(value => {
    const input = Array.isArray(value) ? value.join('，') : value;
    const parts = input.normalize('NFKC').split(/[,，、;；\r\n]+/);
    const districts = parts.map(part => part.trim().replace(/^[【\[]|[】\]]$/g, '').trim()).filter(Boolean);
    return [...new Set(districts)];
  })
  .pipe(z.array(z.string().max(40, '每个区县名称不能超过 40 个字符。')));

export const selectorsSchema = z.object({
  jobCard: z.string().default('li.job-card-box'),
  jobLink: z.string().default('a[href*="/job_detail/"]'),
  jobTitle: z.string().default('.job-banner h1, .info-primary h1'),
  company: z.string().default('.sider-company .company-info a, .sider-company .company-info, .company-name'),
  recruiter: z.string().default('.job-boss-info h2, .boss-info-attr .name, .boss-info .name'),
  recruiterActivity: z.string().default('.job-boss-info h2, .boss-info-attr .boss-active-time, .boss-info .boss-active-time'),
  description: z.string().default('.job-sec-text'),
  salary: z.string().default('.job-banner .salary, .info-primary .salary'),
  location: z.string().default('.job-banner .text-city, .info-primary .text-city, .job-banner .city'),
  workAddress: z.string().default('.job-location .location-address'),
  startChat: z.string().default('a.btn-startchat, a.op-btn-chat'),
  input: z.string().default('#chat-input[contenteditable="true"], textarea.input-area'),
  send: z.string().default('div.send-message, button[type="send"], button.btn-send'),
  chatIdentity: z.string().default('.chat-conversation .base-info, .chat-user-info, .chat-info, .chat-header').transform(value => value === '.chat-user-info, .chat-info, .chat-header' ? '.chat-conversation .base-info, .chat-user-info, .chat-info, .chat-header' : value),
  chatListItem: z.string().default('li[role="listitem"], .user-list li'),
  incoming: z.string().default('.message-item.item-friend .message-content .text, .message-item.friend .text, .message-item.received .text').transform(value => value === '.message-item.friend .text, .message-item.received .text' ? '.message-item.item-friend .message-content .text, .message-item.friend .text, .message-item.received .text' : value),
  outgoing: z.string().default('.message-item.item-myself .message-content .text, .message-item.my .text, .message-item.sent .text').transform(value => value === '.message-item.my .text, .message-item.sent .text' ? '.message-item.item-myself .message-content .text, .message-item.my .text, .message-item.sent .text' : value),
  sentResume: z.string().default('.message-item.my .resume-card, .message-item.sent .resume-card'),
  resumeButton: z.string().default('[aria-label="发送简历"], [title="发送简历"]'),
  resumeDialog: z.string().default('[role="dialog"], .dialog-container'),
  resumeItem: z.string().default('.resume-item'),
  resumeConfirm: z.string().default('button, a.btn'),
  challenge: z.string().default('.geetest_panel, .captcha-container, iframe[src*="captcha"], .verify-wrap'),
  greetingSent: z.string().default('.greet-boss-dialog .greet-boss-header'),
});
export const configSchema = z.object({
  profile: z.string().max(30000, '简历事实不能超过 30000 个字符。').default(''),
  profileConfirmed: z.boolean().default(false),
  keywords: z.array(z.string()).default([]),
  cities: z.array(z.string()).default([]),
  districts: districtsSchema.default([]),
  minSalaryK: z.number().min(0).max(500).default(0),
  maxSalaryK: z.number().min(0).max(500).default(30),
  excludes: z.array(z.string()).default([]),
  jdExcludes: z.array(z.string().trim().min(1, 'JD 排除关键词不能为空。').max(100, '每个 JD 排除关键词不能超过 100 个字符。')).max(100, 'JD 排除关键词最多可设置 100 个。').default(['短期', '外派', '驻场']),
  maxInactiveDays: z.number().int().min(0).max(365).default(7),
  autoScanLimit: z.number().int().min(1).default(50),
  readIntervalSeconds: z.number().min(1.5).max(60).refine(value => Number.isInteger(value * 2), '请以 0.5 秒为单位').default(1.5),
  batchPauseMinutes: z.number().min(0).max(60).refine(value => Number.isInteger(value * 2), '请以 0.5 分钟为单位').default(2),
  greetingIntervalSeconds: z.number().int().min(8).max(120).default(8),
  defaultGreeting: z.string().max(500, '手动招呼模板不能超过 500 个字符。').default('您好，我对这个岗位很感兴趣，希望有机会进一步沟通。'),
  resumeName: z.string().max(200, '附件简历名称不能超过 200 个字符。').default(''),
  browserPath: z.string().default(''),
  browserCompatibility: z.boolean().default(true),
  pollSeconds: z.number().int().min(30).max(3600).default(60),
  batchLimit: z.number().int().min(1).max(50).default(5),
  autoResume: z.boolean().default(false),
  greetingMode: z.enum(['platform', 'compose']).default('platform'),
  recruitingEmailProvider: z.enum(['http', 'claude']).default('http'),
  recruitingEmailAgentUrl: z.string().trim().max(2000, '邮箱查询 Agent 地址不能超过 2000 个字符。').default(''),
  ai: z.object({
    enabled: z.boolean().default(false),
    baseUrl: z.string().default(''),
    model: z.string().default(''),
  }).default({ enabled: false, baseUrl: '', model: '' }),
  selectors: selectorsSchema.default(() => selectorsSchema.parse({})),
});
export type Config = z.infer<typeof configSchema>;
export type Selectors = Config['selectors'];
export interface FilterIssue { rule: string; detail: string }
export interface PlatformRestriction {
  reason: string;
  source?: string;
  status?: number;
  recoveryAt?: string;
}
export interface ScreenReport {
  startedAt: string;
  reviewedJobIds?: string[];
  excluded: Array<{ jobId: string; issues: FilterIssue[] }>;
  coverage?: Array<{ district: string; keyword: string; limit: number; scanned: number }>;
  restriction?: PlatformRestriction;
}
export interface RecruitingContact {
  email: string;
  sourceUrl: string;
  evidence: string;
}
export type RecruitingEmailResult = { checkedAt: string } & (
  | { kind: 'job' | 'company'; contact: RecruitingContact }
  | { kind: 'not_found' }
);
export type JobState = 'draft' | 'filtered' | 'queued' | 'greeting' | 'waiting_reply' | 'reply_review' | 'resume_ready' | 'sending_resume' | 'resume_sent' | 'closed' | 'review' | 'uncertain';
export interface Job {
  id: string; url: string; title: string; company: string; recruiter: string;
  salary: string; location: string; description: string; greeting: string; score: number | null;
  recruiterActivity?: string;
  workAddress?: string;
  contactConfirmed?: boolean;
  reasons: string[]; gaps: string[]; state: JobState; note: string;
  chatUrl: string; lastIncoming: string; lastMessage: string; resumeRequested: boolean;
  resumeName: string; createdAt: string; updatedAt: string;
}
export interface Incoming { fingerprint: string; text: string }
export interface GreetingResult { chatUrl: string; evidence: string }
export interface Adapter {
  discover?(config: Config, checkpoint: () => void, candidateLimit?: number): Promise<Array<{ url: string; title?: string }>>;
  inspect(url?: string, readDescription?: (address: Pick<Job, 'location' | 'workAddress'>) => boolean): Promise<Partial<Job> & { diagnostics?: unknown }>;
  collect(url: string): Promise<Array<Partial<Job> & { url: string }>>;
  greet(job: Job, config: Config, checkpoint: () => void): Promise<GreetingResult>;
  messages(job: Job, config: Config): Promise<Incoming[]>;
  sendResume(job: Job, config: Config, checkpoint: () => void): Promise<string>;
}
export class ReviewError extends Error {}
export class PlatformRestrictionError extends ReviewError {
  constructor(readonly restriction: PlatformRestriction) {
    const { reason, source, status, recoveryAt } = restriction;
    const recovery = recoveryAt ? `，将于 ${recoveryAt} 恢复正常` : '';
    const head = status === 403 || reason === '访问受限'
      ? `BOSS ${status === 403 ? '403 ' : ''}访问受限${reason && reason !== '访问受限' ? `（${reason}）` : ''}`
      : `BOSS ${source || '页面'}提示「${reason}」`;
    super(`${head}${recovery}，任务已停止`);
  }
}
export interface DuplicateRecipientGroup {
  company: string;
  recruiter: string;
  jobIds: string[];
}
export class DuplicateRecipientError extends Error {
  readonly code = 'duplicate_recipient';
  constructor(readonly groups: DuplicateRecipientGroup[]) {
    const labels = groups.slice(0, 3).map(g => `${g.company} · ${g.recruiter}（${g.jobIds.length} 个）`).join('、');
    const more = groups.length > 3 ? ` 等 ${groups.length} 组` : '';
    super(`本次选择中有同公司、同招聘者（${labels}${more}），请只保留一个岗位`);
  }
}
export class UncertainError extends Error {}
export class PausedError extends Error {}
export function jobUrl(value: string): string {
  const url = new URL(value);
  if (url.protocol !== 'https:' || url.hostname !== 'www.zhipin.com' || url.username || url.password || url.port || !/^\/job_detail\/[\w-]+\.html$/.test(url.pathname)) {
    throw new Error('请使用 https://www.zhipin.com/job_detail/…html 职位详情链接');
  }
  return `${url.origin}${url.pathname}`;
}
export function bossPageUrl(value: string): string {
  const url = new URL(value);
  if (url.protocol !== 'https:' || url.hostname !== 'www.zhipin.com' || url.username || url.password) throw new Error('只允许 BOSS 官网 HTTPS 页面');
  return url.href;
}
export function classifyReply(text: string): 'closed' | 'resume' | 'question' {
  if (/招满|暂停招聘|暂不考虑|不合适|不匹配|已关闭/.test(text)) return 'closed';
  // Negations, delayed requests and questions about past sends require human review.
  if (/之后|稍后|等.{0,12}再|暂时|先别|先不要|不用|不需要|无需|不要|不必|不方便|发过|发了吗|发了没|已经.{0,8}发|收到.{0,8}简历|简历.{0,8}收到/.test(text)) return 'question';
  if (/(?:请|麻烦|方便|可以|能否|能不能).{0,12}(?:发|传|提供|给).{0,12}简历|(?:^|[，,。！!])\s*(?:发|传|提供|给).{0,10}简历|简历.{0,4}(?:发|传|给).{0,4}(?:我|过来|一下|看看)/.test(text.trim())) return 'resume';
  return 'question';
}
