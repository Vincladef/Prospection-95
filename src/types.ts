import type { TrulyReport } from "./lib/truly";
import type { MailProvider, TrulyStatus } from "./lib/mail";
export type MessageStatus =
  | "draft"
  | "prepared"
  | "pending_approval"
  | "approved"
  | "scheduled"
  | "reserved"
  | "sending"
  | "smtp_accepted"
  | "uncertain"
  | "failed"
  | "cancelled"
  | "received"
  | "sent_manually";

export type CampaignStatus = "inactive" | "active" | "existing_only" | "archived";

export interface SequenceContent {
  subject: string;
  subjectInstructions: string;
  steps: [string, string, string, string, string, string];
  stepInstructions: [string, string, string, string, string, string];
}

export interface Campaign {
  id: string;
  folderId: string | null;
  name: string;
  status: CampaignStatus;
  targetDescription: string;
  dailyNewContactGoal: number;
  validationPolicy: "manual" | "automatic";
  senderStrategy: "fixed" | "pool";
  fixedSenderAccountId: string | null;
  senderAccountIds: string[];
  aiInstructions: string;
  writingIterations: string[];
  replyInstructions: string;
  replyMode: "draft" | "automatic";
  replyAutoScope: "first" | "all";
  replyIterations: string[];
  trackingOpensEnabled: boolean;
  trackingClicksEnabled: boolean;
  advancedInteractionsEnabled?:boolean;
  readDelayEnabled?:boolean;
  readingTimeEnabled?:boolean;
  experimentPolicy: "continue" | "stabilize";
  nextTestInstructions: string;
  importedDisabled: boolean;
  version: number;
  sequence: SequenceContent;
  updatedAt: string;
  stats: CampaignStats;
}

export interface CampaignStats {
  engagement?:EngagementMetrics|null;
  /** New contacts attached during today's Europe/Paris calendar day. */
  newContactsToday?: number;
  /** Prospects in an unfinished AI writing cycle. */
  writingInProgress?: number;
  sent: number;
  contacted: number;
  opened: number;
  clicked: number;
  replied: number;
  unclassifiedReplies: number;
  openRate: number | null;
  clickRate: number | null;
  firstSentAt: string | null;
  lastSentAt: string | null;
}

export interface CampaignFolder {
  id: string;
  name: string;
  position: number;
}

export interface BlacklistEntry {
  id: string;
  matchType: "email" | "domain";
  matchValue: string;
  reason: string | null;
  createdAt: string;
}

export interface BlacklistPage {
  entries: BlacklistEntry[];
  total: number;
}

export interface Prospect {
  id: string;
  createdAt: string | null;
  campaignId: string | null;
  campaignName: string | null;
  organizationName: string | null;
  name: string;
  email: string | null;
  contactRaw: string | null;
  website: string | null;
  contactState: string;
  messageStatus: MessageStatus | null;
  statusStep?: string | null;
  lastSentStep?: string | null;
  lastOutboundAt?: string | null;
  lastActivityAt?: string | null;
  lastActivityKind?: "added"|"prospect"|"writing"|"message"|null;
  replyProgress?: { state: string; completed: number; total: number; subject: string; body: string; dueAt: string | null; errorCode?: string | null } | null;
  conversationMessages?: Array<{ id: string; direction: string; kind: string; subject: string; body: string; at: string | null }>;
  step: string | null;
  lastSentAt: string | null;
  senderEmail: string | null;
  openObserved: boolean;
  clickObserved: boolean;
  firstOpenAt: string | null;
  lastOpenAt: string | null;
  firstClickAt: string | null;
  lastClickAt: string | null;
  openObservationCount: number;
  clickObservationCount: number;
  alreadyContacted: boolean;
  excluded: boolean;
  exclusionReason: string | null;
  variantLabel: string | null;
  writingIterationStatus: "pending" | "running" | "completed" | "cancelled" | "unknown";
  writingProgressKnown?: boolean;
  writingIterationError?: string | null;
  writingIterationsCompleted: number;
  writingIterationsTotal: number;
  hasOutboundMessages: boolean;
  subject: string;
  messages: [string, string, string, string, string, string];
  version: number;
}

export interface MailAccount {
  provider: MailProvider;
  deliveryMode: "trulyinbox" | "off";
  trulyStatus: TrulyStatus;
  trulyAt?: string | null;
  kernelDaily?: boolean;
  kernelState?: import("./lib/truly").ReportState | null;
  trulyDeclaredAt?: string | null;
  id: string;
  email: string;
  displayName: string | null;
  role: "sender" | "primary";
  status: "configuring" | "active" | "suspended" | "error" | "deleted";
  hasCredential: boolean;
  dailyLimit: number;
  warmupDailyLimit: number | null;
  sendDays: number[];
  sendStart: string;
  sendEnd: string;
  timezone: string;
  randomizeSendTimes: boolean;
  progressiveRampEnabled: boolean;
  pausedAt: string | null;
  pauseSource: string | null;
  pauseReason: string | null;
  smtpVerifiedAt: string | null;
  imapVerifiedAt: string | null;
  lastSyncAt: string | null;
  lastErrorCode: string | null;
  effectiveDailyLimit?: number;
  deliverabilityScore?: number | null;
  deliverabilityAssessedAt?: string | null;
  lastScoredDeliverability?: {score:number;at:string}|null;
  deliverabilityDecisions?: Array<{id:string;action:string;limit:number;score:number|null;rationale:string;evidence:Array<{kind:string;id:string}>;at:string}>;
  verifierResults: DeliverabilityResult[];
  verifierObservedAt: string | null;
  version: number;
}

export interface DeliverabilityResult {
  provider: string;
  overallState: string;
  dimension: string | null;
  status: string | null;
  value: string | null;
  observedAt: string;
}

export interface InstructionAttachment {
  id: string;
  scope: "global" | "campaign";
  campaignId: string | null;
  fieldKey: string;
  filename: string;
  contentType: string;
  sizeBytes: number;
  hasExtractedText: boolean;
  createdAt: string;
}

export interface MailVerificationResult {
  smtp: boolean;
  imap: boolean;
  checkedAt: string;
  errorCode?: string;
}

export interface MailTestSendResult {
  state: "accepted" | "failed" | "uncertain";
  checkedAt: string;
  messageId?: string;
  errorCode?: string;
}

export interface DeliverabilityProvider {
  id: string;
  name: string;
  url: string;
  enabled: boolean;
  needsTestEmail: boolean;
  capability: string;
  builtIn: boolean;
  quotaScope: string;
  quotaConfidence: "documented" | "observed" | "estimated" | "unknown";
  nextEligibleAt: string | null;
  lastUsedAt: string | null;
}

export interface ExperimentVariant {
  version?: number;
  id: string;
  label: string;
  name: string | null;
  allocationWeight: number;
  overrides: Record<string, unknown>;
  assignedCount: number;
  engagement?:EngagementMetrics|null;
  sentCount: number;
  contactedCount?: number;
  repliedProspectCount?: number;
  openRate?: number | null;
  clickRate?: number | null;
  replyRate?: number | null;
  humanReplyCount: number;
  unclassifiedReplyCount: number;
  positiveReplyCount: number;
  confirmedMeetingCount: number;
  openCount: number;
  clickCount: number;
}

export interface Experiment {
  id: string;
  campaignId: string;
  name: string;
  status: string;
  scope: string;
  comparablePopulation: boolean;
  allocationMethod: "balanced_random" | "descriptive_groups";
  thresholdContactsPerVariant: number;
  thresholdReplies: number;
  winnerVariantId: string | null;
  winnerVariantLabel: string | null;
  decision: string | null;
  matureAt: string | null;
  variants: ExperimentVariant[];
}

export interface AppSettings {
  timezone: string;
  outboundEnabled: boolean;
  vaultConfigured: boolean;
  emergencyStop: boolean;
  emergencyStopReason: string | null;
  generalWritingInstructions: string;
  defaultSendDays: number[];
  defaultSendStart: string;
  defaultSendEnd: string;
  version: number;
}

export interface DashboardData {
  settings: AppSettings;
  folders: CampaignFolder[];
  campaigns: Campaign[];
  prospects: Prospect[];
  mailAccounts: MailAccount[];
  providers: DeliverabilityProvider[];
  experiments: Experiment[];
  attachments: InstructionAttachment[];
  totals: {
    prospects: number;
    pendingApproval: number;
    scheduled: number;
    sent: number;
    replied: number;
    excluded: number;
  };
}

export interface ApiErrorPayload {
  error?: string;
  message?: string;
  code?: string;
  details?: unknown;
}

export interface ImportPreview {
  importId?: string;
  rows: number;
  campaigns: number;
  validEmails: number;
  nonEmailContacts: number;
  exclusions: number;
  alreadyContacted: number;
  duplicates: number;
  warnings: string[];
}

export interface ReadingMetrics {
 enabledMessages:number;attemptedMessages:number;samples:number;measuredProspects:number;meanSeconds:number|null;
 cappedSamples:number;incompatibleMessages:number;failedMessages:number;budgetLimitedMessages:number;
}

export interface InteractionProfile {
 provider:string;transport:string;automation:boolean|null;requests:number;samples:number;measuredProspects:number;
 meanSeconds:number|null;capped:number;attempts:number;failed:number;budget:number;
}
export type MailboxFolder = "inbox"|"action"|"waiting"|"archive"|"other"|"negative"|"positive";
export type ResponseClassification = "positive"|"negative"|"information"|"meeting"|"ambiguous"|"opposition"|"automatic_reply"|"out_of_office"|"bounce"|"unrelated";
export interface MailboxThread {
 provider?: MailProvider;
 id:string;accountId:string;accountEmail:string;conversationId:string|null;prospectId:string|null;
 campaignId:string|null;campaignName:string|null;name:string;email:string;organization:string|null;subject:string;
 category:"normal"|"automatic"|"warmup";archived:boolean;unread:boolean;priority:boolean;needsReply:boolean;version:number;
 lastMessageId:string;lastMessageAt:string;snippet:string;lastDirection:string;lastSyncedAt:string|null;syncError:string|null;pendingSync:number;
 responseClassification?:ResponseClassification|null;responseAnalyzedAt?:string|null;responseConfidence?:number|null;responseRationale?:string|null;
}
export interface MailboxPage {
 threads:MailboxThread[];total:number;page:number;counts:Record<MailboxFolder|"unread",number>;
 accounts:Array<{id:string;email:string;status:string;lastSyncAt:string|null;lastErrorCode:string|null;lastUid:string;caughtUpAt:string|null}>;
}
export interface MailboxMessage {id:string;direction:string;kind:string;subject:string;body:string;from:string;to:string[];cc:string[];status:string;at:string}
export interface MailboxDetail {
 thread:MailboxThread&{gmailUrl:string|null;draftBody:string;draftVersion:number;draftSyncedVersion:number;draftRemoteBody:string|null;canReply:boolean;replyContextChanged?:boolean;followupsStoppedAt:string|null;nextFollowupAt:string|null};
 messages:MailboxMessage[];hasOlder:boolean;
 send:{id:string;status:string;errorCode:string|null;body:string}|null;
}
export interface EngagementMetrics {
 contexts?:InteractionProfile[];
 reading?:ReadingMetrics|null;
 measuredMessages:number;observedMessages:number;openRequests:number|null;repeatedOpenMessages:number|null;
 proxyOpenRequests:number;automatedOpenRequests:number;directOpenRequests:number;
 meanOpenIntervalSeconds:number|null;delaySamples:number;meanOpenToClickSeconds:number|null;
}

export interface PlacementCheck {
  spam?: number;
  classified?: number;
  started_at?: string|null;
  id: string;
  account_id: string;
  service: string;
  status: string;
  requested_at: string;
  smtp_state: string | null;
  report_status: string | null;
  observed_at: string | null;
  error_code: string | null;
}

export interface TrulyReading {
  account_id:string;
  day:string;
  source:"manual"|"api";
  sent:number;
  spam:number;
  delivered:number|null;
  bounced:number|null;
}
export interface BobworkObservation {
  at: string;
  spamRate7d: number | null;
  sent7d: number | null;
  errors7d: number | null;
}
export interface DeliveryHistory {
  readings: TrulyReading[];
  reports: TrulyReport[];
  tests: PlacementCheck[];
  bobwork: BobworkObservation[];
  changes: {changed_at:string;mode:string;stop_pending:string|null}[];
}
