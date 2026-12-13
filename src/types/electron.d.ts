export interface ElectronAPI {
  // Window controls
  minimizeWindow: () => Promise<void>
  maximizeWindow: () => Promise<void>
  closeWindow: () => Promise<void>
  printIdCard: (html: string) => Promise<{ success: boolean; message?: string }>

  // Members
  getMembers: () => Promise<Member[]>
  getMember: (id: number) => Promise<Member>
  createMember: (member: CreateMemberInput) => Promise<any>
  updateMember: (id: number, member: UpdateMemberInput) => Promise<any>
  deleteMember: (id: number) => Promise<any>
  // P3: Plan freeze (admin-only)
  freezeMember: (id: number, freezeData: { reason: string; custom_reason?: string; days: number; attachment?: string }) => Promise<{ success: boolean; message?: string }>
  unfreezeMember: (id: number) => Promise<{ success: boolean; message?: string }>
  autoResumeFrozenPlans: () => Promise<{ resumed: number }>
  searchMembers: (query: string) => Promise<Member[]>
  getMembersPage: (opts?: { offset?: number; limit?: number; search?: string }) => Promise<{ rows: Member[]; total: number; offset: number; limit: number }>
  checkMemberIdExists: (memberId: string) => Promise<{ id: number; name: string } | null>
  getLastMemberId: () => Promise<{ last: number; next: number }>

  // Referral rewards (P2 5.8)
  redeemFreeMonth: (memberId: number) => Promise<{ success: boolean; message?: string; planEnd?: string; points?: number }>

  // Plans
  getPlans: () => Promise<Plan[]>
  createPlan: (plan: CreatePlanInput) => Promise<any>
  updatePlan: (id: number, plan: UpdatePlanInput) => Promise<any>
  deletePlan: (id: number) => Promise<any>

  // Check-ins
  getCheckins: (date?: string, opts?: { offset?: number; limit?: number }) => Promise<Checkin[]>
  getCheckinsCount: (date?: string) => Promise<number>
  getMemberCheckins: (memberId: number, limit?: number) => Promise<Checkin[]>
  createCheckin: (checkin: CreateCheckinInput) => Promise<{ success: boolean; reason?: string; message?: string; id?: number }>
  getActiveCheckins: () => Promise<ActiveCheckin[]>
  checkoutMember: (checkinId: number) => Promise<{ success: boolean }>

  // Guest / trial check-ins
  createGuestCheckin: (guest: { name: string; phone?: string; type?: string }) => Promise<any>
  getGuestCheckins: (date?: string) => Promise<GuestCheckin[]>
  getGuestCheckinsCount: (date?: string) => Promise<number>
  checkoutGuest: (id: number) => Promise<{ success: boolean }>

  // Stats
  getTodayStats: () => Promise<TodayStats>
  getExpiringSoon: () => Promise<Member[]>

  // Fingerprint (native U.are.U SDK — worker thread)
  getFingerprintStatus: () => Promise<FingerprintStatus>
  captureFingerprint: (timeoutMs?: number) => Promise<FingerprintCaptureResult>
  stopFingerprintCapture: () => Promise<void>
  createFingerprintFmd: (imageBase64: string) => Promise<{ fmdBase64: string } | { error: string }>
  identifyFingerprint: (fmdBase64: string, templates: { fmdBase64: string }[]) => Promise<{ index: number } | { error: string }>
  getAllFingerprintTemplates: () => Promise<FingerprintTemplateInfo[]>
  replaceFingerprints: (memberId: number, fingerprints: { fmdBase64?: string; quality?: number }[]) => Promise<{ success: boolean }>
  getAllStaffFingerprintTemplates: () => Promise<StaffFingerprintTemplateInfo[]>
  replaceStaffFingerprints: (staffId: number, fingerprints: { fmdBase64?: string; quality?: number }[]) => Promise<{ success: boolean }>

  // Payments
  getPayments: (memberId?: number, opts?: { offset?: number; limit?: number }) => Promise<Payment[]>
  getPaymentsCount: (memberId?: number) => Promise<number>
  createPayment: (payment: CreatePaymentInput) => Promise<any>
  updatePaymentStatus: (id: number, status: 'completed' | 'refunded' | 'voided', note?: string) =>
    Promise<{ success: boolean; message?: string }>

  // Coaches
  getCoaches: () => Promise<Coach[]>
  getCoach: (id: number) => Promise<Coach>
  createCoach: (coach: CreateCoachInput) => Promise<any>
  updateCoach: (id: number, coach: CreateCoachInput) => Promise<any>
  deleteCoach: (id: number) => Promise<any>
  getCoachMembers: (coachId: number) => Promise<Member[]>

  // Coach Fee Payments
  getCoachFeePayments: (coachId: number) => Promise<CoachFeePayment[]>
  createCoachFeePayment: (payment: CreateCoachFeePaymentInput) => Promise<any>
  getCoachFeeCollected: (coachId: number) => Promise<number>

  // Coach Payment Tracking
  getCoachPaymentsByDate: (coachId: number, date: string) => Promise<{ payments: CoachFeePayment[]; dailyTotal: number }>
  getCoachMonthlyTotal: (coachId: number, date: string) => Promise<number>
  getCoachMonthlyPayments: (coachId: number, date: string) => Promise<CoachFeePayment[]>

// Reports
  getDailyReport: (date: string) => Promise<DailyReport>
  getMonthlyReport: (yearMonth: string) => Promise<MonthlyReport>
  getNewMembers: (range: { from: string; to: string }) => Promise<Member[]>
  getAtRiskMembers: () => Promise<AtRiskMember[]>
  sendRenewalReminders: () => Promise<{
    success: boolean
    message?: string
    sent: number
    skipped: number
    smsSent: number
    smsSkipped: number
    results: { member_id: number; name: string; channel: string; sent: boolean; message: string }[]
  }>
  sendReportEmail: (data: { html: string; recipient: string; appName: string; filename: string }) =>
    Promise<{ success: boolean; filePath?: string; message?: string }>
  testSmtp: () => Promise<{ success: boolean; message: string }>

  // Activity Logs
  createActivityLog: (log: CreateActivityLogInput) => Promise<any>
  getActivityLogs: (opts?: { limit?: number; user?: string; action?: string; offset?: number }) => Promise<ActivityLog[]>

  // Backup & Restore
  createBackup: () => Promise<{ success: boolean; path?: string; reason?: string }>
  restoreBackup: (password?: string) => Promise<{ success: boolean; reason?: string; message?: string }>

  // Kiosk window
  getKioskStatus: () => Promise<{ open: boolean }>
  openKioskWindow: () => Promise<void>
  closeKioskWindow: () => Promise<void>
  onKioskStatusChanged: (callback: (open: boolean) => void) => () => void

  // Auth / Staff
  login: (username: string, password: string) => Promise<{ success: boolean; user?: StaffUser; message?: string }>
  getUsers: () => Promise<StaffUser[]>
  createUser: (user: CreateStaffInput) => Promise<{ success: boolean; message?: string; id?: number }>
  updateUser: (id: number, user: UpdateStaffInput) => Promise<{ success: boolean; message?: string }>
  deleteUser: (id: number) => Promise<{ success: boolean; message?: string }>

// App info
  getVersion: () => Promise<string>

  // Settings
  getSettings: () => Promise<Record<string, string>>
  getSetting: (key: string) => Promise<string | null>
  getSecretStatus: (key: string) => Promise<{ stored: boolean; decrypted: boolean }>
  saveSetting: (key: string, value: string) => Promise<void>
  saveSettings: (settings: Record<string, string>) => Promise<void>

  // SMS (GSM modem with a SIM card)
  listSmsPorts: () => Promise<SmsPort[]>
  verifySms: () => Promise<SmsStatus>
  getSmsStatus: () => Promise<SmsStatus>
  sendTestSms: (recipient: string) => Promise<{ success: boolean; message: string; id?: number }>
  getSmsLogs: (limit?: number) => Promise<SmsLog[]>
  retrySms: (id: number) => Promise<{ success: boolean }>
  onSmsStatus: (callback: (status: SmsStatus) => void) => () => void

  // Theme
  getTheme: () => Promise<string | null>
  saveTheme: (theme: string) => Promise<void>

  // License Activation
  validateLicense: (key: string) => Promise<{ valid: boolean; message: string }>
  getLicenseInfo: () => Promise<{ activated: boolean; hasStoredLicense?: boolean; machineId: string | null; storedMachineId: string | null; message?: string }>

  // Auto-update
  checkForUpdates: () => Promise<{ status: string; message?: string }>
  restartApp: () => Promise<void>
  restartAppWithBackup: () => Promise<{ success: boolean; path?: string; message?: string }>
  onUpdateStatus: (callback: (status: UpdateStatus) => void) => () => void

  // Cross-window data refresh (P2 6.5): fires when any window mutates data
  // (e.g. a kiosk check-in), so this window can re-fetch its dashboard/lists.
  onDataChanged: (callback: () => void) => () => void
}

export interface Coach {
  id: number
  name: string
  email?: string
  phone?: string
  specialty?: string
  professional_fee?: number
  professional_fee_daily?: number
  created_at: string
}

export interface CreateCoachInput {
  name: string
  email?: string
  phone?: string
  specialty?: string
  professional_fee?: number
  professional_fee_daily?: number
}

export interface SmsLog {
  id: number
  recipient: string
  sender_id: string
  message: string
  type: 'plain' | 'unicode'
  status: 'PENDING' | 'SENT' | 'FAILED'
  attempts: number
  last_error: string | null
  created_at: string
  sent_at: string | null
}

export interface SmsPort {
  path: string
  label: string
}

export interface SmsStatus {
  verified: boolean
  kind:
    | 'off'
    | 'simulator'
    | 'not_configured'
    | 'ok'
    | 'no_port'
    | 'busy'
    | 'no_response'
    | 'no_sim'
    | 'pin_locked'
    | 'no_network'
    | 'no_signal'
    | 'timeout'
    | 'error'
    | 'unknown'
  message: string
  checkedAt: number
}

export interface WaiverTemplate {
  id: number
  title: string
  content: string
  updated_at?: string
  is_default?: boolean
}

export interface Member {
  id: number
  member_id: string
  name: string
  email?: string
  phone?: string
  photo?: string
  emergency_contact?: string
  emergency_phone?: string
  plan_id?: number
  plan_start?: string
  plan_end?: string
  height?: number
  weight?: number
  birthday?: string
  coach_id?: number
  coaching_start?: string
  coaching_end?: string
  coach_fee_type?: 'monthly' | 'daily'
  sessions_used: number
  balance: number
  status: 'active' | 'inactive' | 'expired'
  created_at: string
  waiver_agreed_at?: string
  waiver_template_id?: number
  plan_name?: string
  coach_name?: string
  plan_type?: string
  plan_sessions?: number
  /** Member who referred this member (P2 5.8 referral rewards). */
  referrer_id?: number
  /** Referral reward points balance — 100 points redeem for 1 free month. */
  points?: number
  /** P4: membership registration — the client opted in as a gym member ("Is a Member") */
  is_member?: number
  /** P3: Plan freeze status */
  frozen?: number
  freeze_reason?: string
  freeze_days?: number
  freeze_start?: string
  freeze_end?: string
  freeze_attachment?: string
}

export interface CreateMemberInput {
  member_id: string
  name: string
  email?: string
  phone?: string
  photo?: string
  emergency_contact?: string
  emergency_phone?: string
  plan_id?: number
  plan_start?: string
  plan_end?: string
  height?: number
  weight?: number
  birthday?: string
  coach_id?: number
  coaching_start?: string
  coaching_end?: string
  coach_fee_type?: 'monthly' | 'daily'
  balance?: number
  waiver_agreed_at?: string
  waiver_template_id?: number
  /** Member who referred this member — referrer earns 20 reward points (P2 5.8). */
  referrer_id?: number
  /** P4: membership registration — the client opted in as a gym member ("Is a Member") */
  is_member?: number
}

export interface UpdateMemberInput {
  name: string
  email?: string
  phone?: string
  photo?: string
  emergency_contact?: string
  emergency_phone?: string
  plan_id?: number
  plan_start?: string
  plan_end?: string
  height?: number
  weight?: number
  birthday?: string
  coach_id?: number
  coaching_start?: string
  coaching_end?: string
  coach_fee_type?: 'monthly' | 'daily'
  balance?: number
  status?: 'active' | 'inactive' | 'expired'
  waiver_agreed_at?: string
  waiver_template_id?: number
  sessions_used?: number
  /** P4: membership registration — the client opted in as a gym member ("Is a Member") */
  is_member?: number
}

export interface Plan {
  id: number
  name: string
  type: 'monthly' | 'quarterly' | 'annual' | 'session_pack' | 'family' | 'daily'
  duration_days?: number
  sessions?: number
  price: number
  /** P4: members-only plan — only clients flagged is_member can avail it */
  members_only?: number
  /** P4: members-only promo price (undefined = no promo) */
  promo_price?: number | null
  created_at: string
}

export interface CreatePlanInput {
  name: string
  type: 'monthly' | 'quarterly' | 'annual' | 'session_pack' | 'family' | 'daily'
  duration_days?: number
  sessions?: number
  price: number
  /** P4: members-only plan — only clients flagged is_member can avail it */
  members_only?: number
  /** P4: members-only promo price (undefined = no promo) */
  promo_price?: number | null
}

export interface UpdatePlanInput {
  name: string
  type: 'monthly' | 'quarterly' | 'annual' | 'session_pack' | 'family' | 'daily'
  duration_days?: number
  sessions?: number
  price: number
  /** P4: members-only plan — only clients flagged is_member can avail it */
  members_only?: number
  /** P4: members-only promo price (undefined = no promo) */
  promo_price?: number | null
}

export interface Checkin {
  id: number
  member_id: number
  timestamp: string
  method: 'fingerprint' | 'manual'
  match_confidence?: number
  status: 'success' | 'failed' | 'override'
  checked_out_at?: string
  name?: string
  member_code?: string
  member_photo?: string
}

export interface ActiveCheckin extends Checkin {
  balance?: number
}

export interface CreateCheckinInput {
  member_id: number
  method: 'fingerprint' | 'manual'
  match_confidence?: number
  status?: 'success' | 'failed' | 'override'
}

export interface Payment {
  id: number
  member_id: number
  amount: number
  type: 'new_plan' | 'renewal' | 'top_up'
  plan_id?: number
  payment_method?: string
  transaction_ref?: string
  staff_id?: number
  status?: 'completed' | 'refunded' | 'voided'
  note?: string
  created_at: string
  name?: string
  member_name?: string
  member_code?: string
  plan_name?: string
}

export interface CreatePaymentInput {
  member_id: number
  amount: number
  type: 'new_plan' | 'renewal' | 'top_up'
  plan_id?: number
  payment_method?: string
  transaction_ref?: string
  staff_id?: number
}

/** Per-coach summary embedded in daily/monthly reports (P3 coach report).
 *  periodCollected is the fee revenue for the report period (day or month). */
export interface ReportCoachSummary {
  coach_id: number
  coach_name: string
  specialty?: string | null
  totalMembers: number
  activeMembers: number
  periodCollected: number
  totalCollected: number
}

export interface ReportMemberTypeSplit {
  bucket: 'monthly' | 'daily' | 'other'
  count: number
  total: number
}

export interface DailyReport {
  date: string
  totalRevenue: number
  byType: { type: string; count: number; total: number }[]
  byMethod: { payment_method: string; count: number; total: number }[]
  /** Payments split by the paying member's plan type: monthly vs daily vs other. */
  byMemberType: ReportMemberTypeSplit[]
  transactions: Payment[]
  newMembers: number
  renewals: number
  outstandingCount: number
  outstanding: { id: number; member_id: string; name: string; balance: number }[]
  coaches: ReportCoachSummary[]
}

export interface MonthlyReportWeek {
  week: string
  total: number
  count: number
}

export interface ReportNewMember {
  id: number
  member_id: string
  name: string
  plan_name?: string
  created_at: string
}

export interface ReportRenewal {
  payment_id: number
  id: number
  member_id: string
  name: string
  plan_name?: string
  amount: number
  created_at: string
}

/** One coach's monthly coaching availments, split by fee type. */
export interface CoachAvailment {
  coach_id: number
  coach_name: string
  fee_type: 'monthly' | 'daily'
  /** The coach's rate for this fee type (professional_fee / professional_fee_daily). */
  fee: number
  /** Members whose first-ever payment to this coach was this month. */
  new_count: number
  /** Members who had paid this coach before and paid again this month. */
  renewed_count: number
}

export interface MonthlyReport {
  yearMonth: string
  totalRevenue: number
  previousMonthRevenue: number
  percentChange: number
  weekly: MonthlyReportWeek[]
  byPlanType: { plan_type: string; count: number; total: number }[]
  byMethod: { payment_method: string; count: number; total: number }[]
  /** Payments split by the paying member's plan type: monthly vs daily vs other. */
  byMemberType: ReportMemberTypeSplit[]
  newMembers: number
  renewals: number
  churned: number
  outstanding: { id: number; member_id: string; name: string; balance: number }[]
  outstandingCount: number
  activeMemberCount: number
  avgRevenuePerMember: number
  coaches: ReportCoachSummary[]
  /** Members who joined this month (matches the newMembers count). */
  newMemberList: ReportNewMember[]
  /** Members whose plan was renewed this month (matches the renewals count). */
  renewedList: ReportRenewal[]
  /** Who availed coaching this month, split monthly vs daily. */
  coachAvailments: CoachAvailment[]
}

export interface CoachFeePayment {
  id: number
  coach_id: number
  member_id: number
  amount: number
  notes?: string
  created_at: string
  member_name?: string
  member_code?: string
  coach_name?: string
  /** Paying member's coaching fee type — used to split daily vs monthly totals in Payment Tracking. */
  coach_fee_type?: 'monthly' | 'daily'
}

export interface CreateCoachFeePaymentInput {
  coach_id: number
  member_id: number
  amount: number
  notes?: string
}

export interface GuestCheckin {
  id: number
  name: string
  phone?: string
  type: 'guest' | 'trial'
  created_at: string
  checked_out_at?: string | null
}

export interface ActivityLog {
  id: number
  action: string
  entity_type: string
  entity_id?: number
  details?: string
  user: string
  created_at: string
}

export interface CreateActivityLogInput {
  action: string
  entity_type: string
  entity_id?: number
  details?: string
  user?: string
}

export interface StaffUser {
  id: number
  username: string
  role: 'admin' | 'staff'
  photo?: string
  display_name?: string
  created_at: string
}

export interface CreateStaffInput {
  username: string
  password: string
  role: 'admin' | 'staff'
  display_name?: string
  photo?: string
}

export interface UpdateStaffInput {
  username?: string
  password?: string
  role?: 'admin' | 'staff'
  display_name?: string
  photo?: string
}

export interface UpdateStatus {
  status: 'checking' | 'available' | 'downloading' | 'downloaded' | 'up-to-date' | 'error'
  message: string
  version?: string
  percent?: number
  bytesPerSecond?: number
  transferred?: number
  total?: number
  error?: string
  info?: any
}

export interface TodayStats {
  totalCheckins: number
  activeMembers: number
  expiredMembers: number
  expiringThisWeek: number
}

export interface FingerprintSample {
  success: boolean
  qualityCode: number
  error: number
  width: number
  height: number
  resolution: number
  imageSize: number
  /** ANSI-381 FID bytes (base64) — input for createFingerprintFmd */
  imageBase64: string
}

export interface FingerprintStatusStep {
  name: string
  ok: boolean
  message: string
}

export interface FingerprintStatus {
  available: boolean
  readerName: string
  steps: FingerprintStatusStep[]
}

export type FingerprintCaptureResult =
  | { ok: true; sample: FingerprintSample }
  | { ok: false; reason: 'unavailable' | 'device' | 'timeout' | 'cancelled'; message?: string }

export interface FingerprintTemplateInfo {
  member_id: number
  member_name: string
  status: string
  fmdBase64: string
}

export interface StaffFingerprintTemplateInfo {
  staff_id: number
  username: string
  display_name?: string | null
  role: 'admin' | 'staff'
  fmdBase64: string
}

export interface AtRiskMember {
  id: number
  member_id: string
  name: string
  email?: string | null
  plan_name?: string | null
  plan_end?: string | null
  checkins_recent: number
  checkins_prev: number
  drop_pct: number
  days_since_last_checkin: number | null
}

declare global {
  interface Window {
    electronAPI: ElectronAPI
  }
}
