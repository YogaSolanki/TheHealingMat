/**
 * Browser: prefer same-origin `/api` (Next rewrite → backend).
 * Server Components: relative URLs fail in Node fetch — call the backend absolute URL.
 */
import {
  forceLogoutDeactivatedAccount,
  getStoredToken,
  isAccountDeactivatedMessage,
} from "@/lib/auth-storage";

function resolveApiUrl() {
  let configured = (process.env.NEXT_PUBLIC_API_URL ?? "/api").replace(/\/$/, "") || "/api";

  // Common misconfig: "localhost:4000/api" without a scheme.
  if (
    configured &&
    !configured.startsWith("/") &&
    !configured.startsWith("http://") &&
    !configured.startsWith("https://")
  ) {
    configured = `http://${configured}`;
  }

  if (configured.startsWith("http://") || configured.startsWith("https://")) {
    return configured;
  }
  if (typeof window === "undefined") {
    const backend = (
      process.env.BACKEND_URL ?? "http://localhost:4000"
    ).replace(/\/$/, "");
    const prefix = configured.startsWith("/") ? configured : `/${configured}`;
    return `${backend}${prefix}`;
  }
  return configured;
}

export const API_URL = resolveApiUrl();

/** Resolve stored media path (e.g. /uploads/…) to an absolute URL. */
export function mediaUrl(path: string | null | undefined) {
  if (!path) return null;
  if (/^https?:\/\//i.test(path)) return path;
  const origin =
    API_URL.startsWith("http://") || API_URL.startsWith("https://")
      ? API_URL.replace(/\/api\/?$/, "")
      : typeof window !== "undefined"
        ? window.location.origin
        : (process.env.BACKEND_URL ?? "http://localhost:4000").replace(
            /\/$/,
            "",
          );
  return `${origin}${path.startsWith("/") ? path : `/${path}`}`;
}

export type HealthResponse = {
  status: "ok" | "degraded";
  service: string;
  database: "up" | "down";
  timestamp: string;
};

export type Region = "india" | "outside_india";

export type PublicUser = {
  id: string;
  fullName: string;
  state: string | null;
  preferredClassTime: string | null;
  region: Region;
  mobile: string | null;
  email: string | null;
  /** Reward delivery autofill only — not shown on My Account personal info. */
  deliveryEmail: string | null;
  /** Reward delivery autofill only — not shown on My Account personal info. */
  deliveryAddress: string | null;
  referralCode: string;
  accessLink: string;
  hasUsedFreeTrial: boolean;
  /** False until the member chooses their own password. */
  hasPassword: boolean;
  /** True when this account was created via a referral link. */
  wasReferred?: boolean;
  /** Referrer's display name when the account was referred. */
  referredByName?: string | null;
  role: string;
};

export type OtpRequestResponse = {
  challengeId: string;
  expiresIn: number;
  channel: "sms" | "email";
  /** India: how the code was delivered. Defaults to whatsapp when omitted by older APIs. */
  delivery?: "whatsapp" | "sms" | "email";
  destinationMasked: string;
  accountExists: boolean;
  devOtp?: string;
};

export type OtpVerifyResponse = {
  accessToken: string;
  tokenType: string;
  expiresIn: number;
  isNewAccount: boolean;
  user: PublicUser;
};

export type OrientationSlot = {
  id: string;
  label: string;
  startsAt: string;
  seatsLeft: number;
};

export type NextCohortResponse = {
  cohort: {
    id: string;
    label: string;
    startsAt: string;
    endsAt: string;
    registrationOpensAt: string;
  };
  orientationSlots: OrientationSlot[];
  note: string;
};

export type TrialAccountResponse = {
  hasTrial: boolean;
  account: {
    id: string;
    fullName: string;
    region: Region;
    mobile: string | null;
    email: string | null;
    referralCode: string;
    accessLink: string;
    hasUsedFreeTrial: boolean;
  };
  trial?: {
    id: string;
    status: string;
    cohortLabel: string;
    trialStartsAt: string;
    trialEndsAt: string;
    orientation: {
      id: string;
      label: string;
      startsAt: string;
    } | null;
    registeredAt: string;
  };
};

const USER_FACING_GENERIC_ERROR = "Something went wrong. Please try again.";

function isTechnicalErrorMessage(message: string, status?: number) {
  if (status != null && status >= 500) return true;
  const trimmed = message.trim();
  if (!trimmed) return true;
  return (
    /^request failed(\s*\(\d+\))?$/i.test(trimmed) ||
    /internal server error/i.test(trimmed) ||
    /status code\s*5\d\d/i.test(trimmed) ||
    /failed to fetch|networkerror|load failed|network request failed/i.test(
      trimmed,
    )
  );
}

/** Safe copy for UI / toasts — never exposes raw 5xx / network noise. */
export function toUserFacingError(
  err: unknown,
  fallback = USER_FACING_GENERIC_ERROR,
) {
  if (!(err instanceof Error)) return fallback;
  const message = err.message.trim();
  if (!message || isTechnicalErrorMessage(message)) return fallback;
  // Nest default for bare 401 responses.
  if (/^unauthorized$/i.test(message)) return "Invalid credentials";
  return message;
}

function readResponseErrorMessage(
  data: unknown,
  status: number,
  fallback = USER_FACING_GENERIC_ERROR,
) {
  const raw =
    typeof data === "object" &&
    data &&
    "message" in data &&
    (data as { message?: string | string[] }).message
      ? Array.isArray((data as { message: string | string[] }).message)
        ? (data as { message: string[] }).message.join(", ")
        : String((data as { message: string }).message)
      : "";
  if (!raw.trim() || isTechnicalErrorMessage(raw, status)) {
    return fallback;
  }
  if (status === 401 && /^unauthorized$/i.test(raw.trim())) {
    return "Invalid credentials";
  }
  return raw.trim();
}

async function parseJson<T>(response: Response): Promise<T> {
  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    const message = readResponseErrorMessage(data, response.status);
    // Inactive account: drop local session so the member cannot stay signed in.
    if (
      response.status === 401 &&
      isAccountDeactivatedMessage(message) &&
      getStoredToken()
    ) {
      forceLogoutDeactivatedAccount(message);
    }
    throw new Error(message);
  }
  return data as T;
}

export async function getHealth(): Promise<HealthResponse> {
  const response = await fetch(`${API_URL}/health`, { cache: "no-store" });
  return parseJson<HealthResponse>(response);
}

export type PublicSiteSettings = {
  /** When false, free trial CTAs/signup are off (membership only). */
  trialEnabled: boolean;
};

export async function getPublicSiteSettings(): Promise<PublicSiteSettings> {
  const response = await fetch(`${API_URL}/settings/public`, {
    cache: "no-store",
  });
  return parseJson<PublicSiteSettings>(response);
}

export async function getVisitorRegion(): Promise<{
  region: Region;
  country: string | null;
  detected?: boolean;
  source?: string;
}> {
  const response = await fetch(`${API_URL}/auth/region`, { cache: "no-store" });
  return parseJson<{
    region: Region;
    country: string | null;
    detected?: boolean;
    source?: string;
  }>(response);
}

export async function requestOtp(input: {
  region: Region;
  purpose: "login" | "signup" | "password_reset";
  mobile?: string;
  email?: string;
  /** India only. Default WhatsApp (AiSensy); pass `sms` for MSG91 SMS. */
  delivery?: "whatsapp" | "sms";
}): Promise<OtpRequestResponse> {
  const response = await fetch(`${API_URL}/auth/otp/request`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(input),
  });
  return parseJson<OtpRequestResponse>(response);
}

export async function resetPassword(input: {
  challengeId: string;
  code: string;
  password: string;
}): Promise<{ success: boolean; message: string; user?: PublicUser }> {
  const response = await fetch(`${API_URL}/auth/password/reset`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(input),
  });
  return parseJson<{ success: boolean; message: string; user?: PublicUser }>(
    response,
  );
}

export async function changePassword(
  accessToken: string,
  input: {
    currentPassword: string;
    newPassword: string;
  },
): Promise<{ success: boolean; message: string; user?: PublicUser }> {
  const response = await fetch(`${API_URL}/auth/password/change`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${accessToken}`,
    },
    body: JSON.stringify(input),
  });
  return parseJson<{ success: boolean; message: string; user?: PublicUser }>(
    response,
  );
}

export async function updateProfile(
  accessToken: string,
  input: {
    fullName: string;
    state?: string | null;
    preferredClassTime?: string | null;
    region?: Region;
  },
): Promise<{ success: boolean; message: string; user: PublicUser }> {
  const response = await fetch(`${API_URL}/auth/profile`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${accessToken}`,
    },
    body: JSON.stringify(input),
  });
  return parseJson<{ success: boolean; message: string; user: PublicUser }>(response);
}

export async function applyReferralCode(
  accessToken: string,
  referralCode: string,
): Promise<{ success: boolean; message: string; user: PublicUser }> {
  const response = await fetch(`${API_URL}/auth/referral`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${accessToken}`,
    },
    body: JSON.stringify({ referralCode: referralCode.trim() }),
  });
  return parseJson<{ success: boolean; message: string; user: PublicUser }>(
    response,
  );
}

export async function verifyOtp(input: {
  challengeId: string;
  code: string;
  fullName?: string;
  password?: string;
  referralCode?: string;
  signupIntent?: "trial" | "membership";
}): Promise<OtpVerifyResponse> {
  const password = input.password?.trim();
  const body = {
    challengeId: input.challengeId,
    code: input.code,
    ...(input.fullName?.trim() ? { fullName: input.fullName.trim() } : {}),
    ...(password ? { password } : {}),
    ...(input.referralCode?.trim()
      ? { referralCode: input.referralCode.trim() }
      : {}),
    ...(input.signupIntent ? { signupIntent: input.signupIntent } : {}),
  };
  const response = await fetch(`${API_URL}/auth/otp/verify`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  return parseJson<OtpVerifyResponse>(response);
}

export async function userLogin(input: {
  region: Region;
  mobile?: string;
  email?: string;
  password: string;
}): Promise<OtpVerifyResponse> {
  const response = await fetch(`${API_URL}/auth/login`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(input),
  });
  return parseJson<OtpVerifyResponse>(response);
}

export async function getNextCohort(): Promise<NextCohortResponse> {
  const response = await fetch(`${API_URL}/trials/next-cohort`, {
    cache: "no-store",
  });
  return parseJson<NextCohortResponse>(response);
}

export async function registerTrial(
  accessToken: string,
  orientationSlotId: string,
): Promise<TrialAccountResponse> {
  const response = await fetch(`${API_URL}/trials/register`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${accessToken}`,
    },
    body: JSON.stringify({ orientationSlotId }),
  });
  return parseJson<TrialAccountResponse>(response);
}

/** Start the free trial for an eligible logged-in member (skips if already used). */
export async function startFreeTrial(
  accessToken: string,
): Promise<TrialAccountResponse> {
  const response = await fetch(`${API_URL}/trials/start`, {
    method: "POST",
    headers: { Authorization: `Bearer ${accessToken}` },
  });
  return parseJson<TrialAccountResponse>(response);
}

export async function getMyTrial(
  accessToken: string,
): Promise<TrialAccountResponse> {
  const response = await fetch(`${API_URL}/trials/me`, {
    headers: { Authorization: `Bearer ${accessToken}` },
    cache: "no-store",
  });
  return parseJson<TrialAccountResponse>(response);
}

export async function resolveAccessLink(
  slug: string,
): Promise<{ valid: true; slug: string }> {
  const response = await fetch(
    `${API_URL}/auth/access/${encodeURIComponent(slug)}`,
    { cache: "no-store" },
  );
  return parseJson<{ valid: true; slug: string }>(response);
}

export type PersonalLinkJoinResponse = {
  status: "live" | "no_session" | "inactive" | "scheduled";
  accessState: "trial" | "active" | "expired" | "scheduled" | "pending";
  /** Which schedule was used for this link owner (trial vs membership). */
  audience?: "trial" | "member" | null;
  trialStartsAt: string | null;
  url: string | null;
  slot: string | null;
  next: { label: string; when: "today" | "tomorrow" } | null;
};

/** Personal session link join — no auth. Uses link owner's plan + IST live class. */
export async function joinViaAccessLink(
  slug: string,
  options?: { at?: string | null },
): Promise<PersonalLinkJoinResponse> {
  const at = options?.at?.trim() || new Date().toISOString();
  const query = `?at=${encodeURIComponent(at)}`;
  const response = await fetch(
    `${API_URL}/auth/access/${encodeURIComponent(slug)}/join${query}`,
    { cache: "no-store" },
  );
  return parseJson<PersonalLinkJoinResponse>(response);
}

export async function getAuthMe(accessToken: string): Promise<PublicUser> {
  const response = await fetch(`${API_URL}/auth/me`, {
    headers: { Authorization: `Bearer ${accessToken}` },
    cache: "no-store",
  });
  return parseJson<PublicUser>(response);
}

export type ContactSubmitResponse = {
  success: boolean;
  message: string;
  id: string;
};

export async function submitContact(input: {
  name: string;
  phone: string;
  email?: string;
  message: string;
  website?: string;
  formOpenedAt: number;
}): Promise<ContactSubmitResponse> {
  const response = await fetch(`${API_URL}/contact`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(input),
  });
  return parseJson<ContactSubmitResponse>(response);
}

export async function submitCorporateEnquiry(input: {
  name: string;
  company: string;
  email: string;
  phone: string;
  message: string;
  website?: string;
  formOpenedAt: number;
}): Promise<ContactSubmitResponse> {
  const response = await fetch(`${API_URL}/contact/corporate`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(input),
  });
  return parseJson<ContactSubmitResponse>(response);
}

export type MembershipPlanMonths = number;

export type MembershipCurrency = "INR" | "USD";

export type PublicMembershipPlan = {
  id: string;
  months: number;
  name: string;
  /** Minor units: paise for INR, cents for USD. */
  listPricePaise: number;
  /** Per-day marketing figure: rupees for INR, cents for USD. */
  perDayRupees: number;
  offerPricePaise: number | null;
  featured: boolean;
  perk: string | null;
  currency: MembershipCurrency;
  offer: { title: string; badge: string } | null;
};

export type MembershipPlansResponse = {
  plans: PublicMembershipPlan[];
  region?: Region;
  currency?: MembershipCurrency;
  offer: {
    id: string;
    title: string;
    badge: string;
    startsAt: string | null;
    endsAt: string | null;
  } | null;
};

export type MembershipQuote = {
  planMonths: number;
  planName: string;
  originalPricePaise: number;
  listPricePaise: number;
  discountPaise: number;
  amountPaise: number;
  discountLabel: string;
  couponCode: string | null;
  offer: { title: string; badge: string } | null;
  currency: MembershipCurrency;
  referralDiscountAvailable?: boolean;
  referralDiscountApplied?: boolean;
  referralDiscountPercent?: number;
  /** List price is the corporate plan per-seat price (not catalog/offer). */
  corporatePricing?: boolean;
};

export type PublicMembership = {
  id: string;
  planName: string;
  planMonths: number;
  status: "active" | "scheduled" | "expired";
  startsAt: string;
  endsAt: string;
  listPricePaise: number;
  discountPaise: number;
  amountPaidPaise: number;
  currency?: MembershipCurrency;
  razorpayPaymentId: string | null;
  razorpayInvoiceId?: string | null;
  razorpayInvoiceUrl?: string | null;
  paidAt: string;
  /** True when a branded PDF invoice can be downloaded (paid amount > 0). */
  invoiceDownloadable?: boolean;
  /** Issued invoice number when available. */
  invoiceNumber?: string | null;
  /** Admin membership upgrade (additional payment invoice). */
  isUpgrade?: boolean;
};

export type MembershipAccessResponse = {
  state: "trial" | "active" | "expired" | "scheduled" | "pending";
  /** True when the member has an active 12-month membership (e-book entitlement). */
  ebookDownloadable?: boolean;
  /** External PDF URL used when the API stream fails (e.g. Google Drive). */
  ebookFallbackUrl?: string | null;
  current: PublicMembership | null;
  scheduled: PublicMembership | null;
  lastExpired: PublicMembership | null;
  trial: {
    status?: string;
    startsAt: string;
    endsAt: string;
  } | null;
};

export type CreateOrderResponse = {
  skipCheckout: boolean;
  order_id: string | null;
  amount: number;
  currency: string;
  key_id: string;
  membership?: PublicMembership;
};

export type VerifyPaymentResponse = {
  success: boolean;
  membership: PublicMembership | null;
};

function authHeaders(accessToken: string) {
  return {
    "Content-Type": "application/json",
    Authorization: `Bearer ${accessToken}`,
  };
}

export async function listMembershipPlans(
  region?: Region,
): Promise<MembershipPlansResponse> {
  const query = region ? `?region=${encodeURIComponent(region)}` : "";
  const response = await fetch(`${API_URL}/memberships/plans${query}`, {
    cache: "no-store",
  });
  return parseJson<MembershipPlansResponse>(response);
}

export async function quoteMembership(
  accessToken: string,
  input: {
    planMonths: number;
    couponCode?: string;
    applyReferralDiscount?: boolean;
    domainVerificationId?: string;
  },
): Promise<MembershipQuote> {
  const response = await fetch(`${API_URL}/memberships/quote`, {
    method: "POST",
    headers: authHeaders(accessToken),
    body: JSON.stringify(input),
  });
  return parseJson<MembershipQuote>(response);
}

export type CorporateCouponInspect =
  | { isCorporate: false }
  | {
      isCorporate: true;
      code: string;
      discountType: string;
      discountValue: number;
      discountLabel: string;
      allowedDomains: string[];
      planMonths: number | null;
      planName: string | null;
      companyName: string | null;
      employeeCount: number | null;
      remainingUses: number;
    };

export async function inspectCorporateCoupon(
  accessToken: string,
  couponCode: string,
): Promise<CorporateCouponInspect> {
  const response = await fetch(
    `${API_URL}/memberships/corporate-coupon/inspect`,
    {
      method: "POST",
      headers: authHeaders(accessToken),
      body: JSON.stringify({ couponCode }),
    },
  );
  return parseJson<CorporateCouponInspect>(response);
}

export async function requestCorporateCouponOtp(
  accessToken: string,
  input: { couponCode: string; email: string },
) {
  const response = await fetch(
    `${API_URL}/memberships/corporate-coupon/request-otp`,
    {
      method: "POST",
      headers: authHeaders(accessToken),
      body: JSON.stringify(input),
    },
  );
  return parseJson<{
    success: boolean;
    message: string;
    expiresInSeconds: number;
    email: string;
    allowedDomains: string[];
    /** Non-production only when email delivery is not configured. */
    devOtp?: string;
  }>(response);
}

export async function verifyCorporateCouponOtp(
  accessToken: string,
  input: { couponCode: string; email: string; code: string },
) {
  const response = await fetch(
    `${API_URL}/memberships/corporate-coupon/verify-otp`,
    {
      method: "POST",
      headers: authHeaders(accessToken),
      body: JSON.stringify(input),
    },
  );
  return parseJson<{
    success: boolean;
    domainVerificationId: string;
    email: string;
    couponCode: string;
    expiresAt: string;
  }>(response);
}

export async function getMyMembership(
  accessToken: string,
): Promise<MembershipAccessResponse> {
  const response = await fetch(`${API_URL}/memberships/me`, {
    headers: { Authorization: `Bearer ${accessToken}` },
    cache: "no-store",
  });
  return parseJson<MembershipAccessResponse>(response);
}

export type PublicSessionTiming = {
  id: string;
  label: string;
  sortOrder: number;
  active: boolean;
  isSpecial?: boolean;
  isSundayQa?: boolean;
  isTrial?: boolean;
  createdAt: string;
  updatedAt: string;
};

/** Active class start times from Admin → Settings → Session timings. */
export async function listSessionTimings(): Promise<PublicSessionTiming[]> {
  const response = await fetch(`${API_URL}/session-timings`, {
    cache: "no-store",
  });
  return parseJson<PublicSessionTiming[]>(response);
}

export type TodaySessionSlot = {
  id: string;
  sessionTimingId: string;
  sessionTimeLabel: string;
  isSpecial?: boolean;
  isSundayQa?: boolean;
  isTrial?: boolean;
};

export type TodaySessionsAudience = "trial" | "member";

export type TodaySessionsResponse = {
  date: string;
  dayLabel: string;
  sessions: TodaySessionSlot[];
  /** Which schedule the server filtered for (trial vs membership). */
  audience?: TodaySessionsAudience;
  todayTopic?: string;
  tomorrowTopic?: string;
};

/** Session times scheduled for today via Admin → Class Management. */
export async function getTodaySessions(
  accessToken: string,
): Promise<TodaySessionsResponse> {
  const response = await fetch(`${API_URL}/sessions/today`, {
    headers: { Authorization: `Bearer ${accessToken}` },
    cache: "no-store",
  });
  return parseJson<TodaySessionsResponse>(response);
}

export async function getLiveSessionUrl(
  accessToken: string,
  options?: { at?: string | null },
): Promise<{
  url: string | null;
  slot: string | null;
  next: { label: string; when: "today" | "tomorrow" } | null;
}> {
  const at = options?.at?.trim() || new Date().toISOString();
  const query = `?at=${encodeURIComponent(at)}`;
  const response = await fetch(`${API_URL}/sessions/live${query}`, {
    headers: { Authorization: `Bearer ${accessToken}` },
    cache: "no-store",
  });
  return parseJson<{
    url: string | null;
    slot: string | null;
    next: { label: string; when: "today" | "tomorrow" } | null;
  }>(response);
}

export async function createRazorpayOrder(
  accessToken: string,
  input: {
    planMonths?: number;
    amount?: number;
    currency?: string;
    receipt?: string;
    couponCode?: string;
    startMode?: "now" | "after_current";
    startsOn?: string;
    applyReferralDiscount?: boolean;
    domainVerificationId?: string;
    /** Latest quoted payable amount; server rejects if price changed. */
    expectedAmountPaise?: number;
  },
): Promise<CreateOrderResponse> {
  const response = await fetch(`${API_URL}/create-order`, {
    method: "POST",
    headers: authHeaders(accessToken),
    body: JSON.stringify(input),
  });
  return parseJson<CreateOrderResponse>(response);
}

export async function verifyRazorpayPayment(
  accessToken: string,
  input: {
    razorpay_order_id: string;
    razorpay_payment_id: string;
    razorpay_signature: string;
  },
): Promise<VerifyPaymentResponse> {
  const response = await fetch(`${API_URL}/verify-payment`, {
    method: "POST",
    headers: authHeaders(accessToken),
    body: JSON.stringify(input),
  });
  return parseJson<VerifyPaymentResponse>(response);
}

async function downloadAuthenticatedPdf(
  accessToken: string,
  path: string,
  fallbackFilename: string,
  errorFallback: string,
) {
  const response = await fetch(`${API_URL}${path}`, {
    headers: { Authorization: `Bearer ${accessToken}` },
    cache: "no-store",
  });

  if (!response.ok) {
    const body = (await response.json().catch(() => ({}))) as {
      message?: string | string[];
    };
    throw new Error(
      readResponseErrorMessage(body, response.status, errorFallback),
    );
  }

  const contentType = response.headers.get("Content-Type") || "";
  if (contentType.includes("application/json")) {
    const body = (await response.json()) as { url?: string };
    if (!body.url) {
      throw new Error("Download link is unavailable.");
    }
    window.open(body.url, "_blank", "noopener,noreferrer");
    return;
  }

  const blob = await response.blob();
  const disposition = response.headers.get("Content-Disposition") || "";
  const match = disposition.match(/filename="?([^"]+)"?/i);
  const filename = match?.[1] || fallbackFilename;

  const url = URL.createObjectURL(blob);
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = filename;
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
  URL.revokeObjectURL(url);
}

export async function downloadMembershipInvoice(
  accessToken: string,
  membershipId: string,
) {
  return downloadAuthenticatedPdf(
    accessToken,
    `/memberships/${membershipId}/invoice`,
    "the-healing-mat-invoice.pdf",
    "Unable to download invoice.",
  );
}

/** Active 12-month members only. Opens fallback URL if the API stream fails. */
export async function downloadMembershipEbook(
  accessToken: string,
  fallbackUrl?: string | null,
) {
  try {
    return await downloadAuthenticatedPdf(
      accessToken,
      "/memberships/ebook",
      "E-Book_Weight Loss Without The Drama.pdf",
      "Unable to download the e-book.",
    );
  } catch (err) {
    const url = fallbackUrl?.trim();
    if (url) {
      window.open(url, "_blank", "noopener,noreferrer");
      return;
    }
    throw err;
  }
}

export type ReferralStatus =
  | "SUCCESSFUL"
  | "TRIAL"
  | "MEMBERSHIP PENDING"
  | "REGISTERED";

export type ReferralListItem = {
  id: string;
  fullName: string;
  status: ReferralStatus;
  note: string;
  referredOn: string;
};

export type MyReferralsResponse = {
  successfulCount: number;
  referrals: ReferralListItem[];
  /** Site-wide discount % for referred friends at checkout. */
  referralDiscountPercent?: number;
  /**
   * Admin-editable share message template.
   * Placeholders: {{referralCode}}, {{referralLink}}, {{discountPercent}}
   */
  referralMessageTemplate?: string;
};

export async function getMyReferrals(
  accessToken: string,
): Promise<MyReferralsResponse> {
  const response = await fetch(`${API_URL}/referrals/me`, {
    headers: { Authorization: `Bearer ${accessToken}` },
    cache: "no-store",
  });
  return parseJson<MyReferralsResponse>(response);
}

export type MemberMilestoneStatus =
  | "locked"
  | "unlocked"
  | "pending"
  | "fulfilled"
  | "rejected";

export type MemberMilestone = {
  id: string;
  referralCount: number;
  rewardTitle: string;
  rewardDescription: string;
  imageUrl: string | null;
  status: MemberMilestoneStatus;
  canRedeem: boolean;
  requestId: string | null;
  requestedAt: string | null;
};

export type MyMilestonesResponse = {
  successfulCount: number;
  milestones: MemberMilestone[];
};

export async function getMyMilestones(
  accessToken: string,
): Promise<MyMilestonesResponse> {
  const response = await fetch(`${API_URL}/referrals/milestones`, {
    headers: { Authorization: `Bearer ${accessToken}` },
    cache: "no-store",
  });
  return parseJson<MyMilestonesResponse>(response);
}

export async function requestMilestoneRedeem(
  accessToken: string,
  milestoneId: string,
  input?: { email?: string; address?: string },
) {
  const response = await fetch(
    `${API_URL}/referrals/milestones/${milestoneId}/redeem`,
    {
      method: "POST",
      headers: {
        Authorization: `Bearer ${accessToken}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(input ?? {}),
    },
  );
  return parseJson<{
    id: string;
    milestoneId: string;
    referralCount: number;
    status: string;
    deliveryEmail?: string | null;
    deliveryAddress?: string | null;
    createdAt: string;
  }>(response);
}

export type MemberCoupon = {
  id: string;
  code: string;
  discountType: "percent" | "fixed";
  discountValue: number;
  discountLabel: string;
  /** When set, coupon only applies to this membership term. */
  planMonths?: number | null;
  maxUses?: number;
  usageCount?: number;
  startsAt?: string | null;
  /** null = never expires. */
  expiresAt?: string | null;
};

export type MyCouponsResponse = {
  coupons: MemberCoupon[];
};

export async function getMyCoupons(
  accessToken: string,
): Promise<MyCouponsResponse> {
  const response = await fetch(`${API_URL}/coupons/me`, {
    headers: { Authorization: `Bearer ${accessToken}` },
    cache: "no-store",
  });
  return parseJson<MyCouponsResponse>(response);
}
