/**
 * Real-world proof for the marketing home page. Only real, permitted entries go here; a list
 * that is still empty renders nothing. Never add placeholder quotes, sample numbers or a
 * stand-in founder.
 */

export interface Testimonial {
  /** One specific outcome in the customer's words, e.g. a check found or a draw released faster. */
  quote: string;
  /** The name as the customer approved it (first name, or first name and last initial). */
  name: string;
  role: string;
  firm: string;
  /** Optional photo URL, only with the customer's permission. */
  photoUrl?: string;
}

// Owner supplied, verbatim (2026-12-01). The home page shows the first entry under the hero.
// TODO(owner): add more testimonials from deployed firms as they are permitted.
export const TESTIMONIALS: Testimonial[] = [
  {
    quote:
      "Was excited to see another option to process all the insurance checks we handle. We have been able to get the money faster, jobs done quicker, and P&L tracked correctly. It was the right decision to switch to ChecksOps.",
    name: "Austin",
    firm: "C1C",
    role: "Contractor",
  },
];

export interface UsageStat {
  /** The number as published, e.g. "12". */
  value: string;
  /** What it counts, e.g. "firms live". */
  label: string;
  /**
   * The same number as it appears in `value`, e.g. 1000000 for "Over $1,000,000". When set, the
   * home page counts up to it. It must be a real, checked figure: the page never shows more.
   */
  countTo?: number;
}

// Owner supplied (2026-12-01; processed total raised to $2,000,000 and integrations line
// added 2026-12-10; deposit time changed to 48–72 hours 2026-12-14, then 4 business days 2026-12-19). The strip stays hidden unless this list and
// USAGE_STATS_UPDATED_ON are both set.
export const USAGE_STATS: UsageStat[] = [
  { value: "Over $2,000,000", label: "processed using ChecksOps", countTo: 2_000_000 },
  { value: "4 business days", label: "to deposit a claim check" },
  { value: "Integrations", label: "we have begun integrating — coming soon" },
];
/** Date the usage numbers were last checked, e.g. "November 6, 2026". */
export const USAGE_STATS_UPDATED_ON = "December 10, 2026";

export interface Founder {
  name: string;
  role: string;
  photoUrl: string;
  linkedInUrl: string;
  /** One paragraph: the claim-check problem from inside the industry, in the founder's words. */
  story: string;
}

// TODO(owner): add the founder's name, role, real photo, LinkedIn URL and a one-paragraph
// "why I built this". The block (home page, above the demo form) stays hidden while null.
export const FOUNDER: Founder | null = null;

export interface ExternalSignal {
  /** e.g. "Product Hunt", "Capterra", or a trade publication. */
  source: string;
  /** What it says, e.g. "4.8 from 23 reviews" or the headline of a mention. */
  text: string;
  /** When it happened, e.g. "October 2026". Required: undated signals are not shown. */
  date: string;
  url: string;
}

// TODO(owner): add dated third-party signals (review-site rating with review count, a
// Product Hunt badge, a trade-press mention). The strip stays hidden while this is empty.
export const EXTERNAL_SIGNALS: ExternalSignal[] = [];

export interface HeroScreenshot {
  /** Image in public/, e.g. "/marketing/hero-dashboard.png". */
  src: string;
  /** What the screen shows, e.g. "ChecksOps check pipeline for a public adjusting firm: 12 checks ready for deposit". */
  alt: string;
  width: number;
  height: number;
}

// TODO(owner): add a real, permission-cleared screenshot of a firm's ChecksOps dashboard
// (payee names and claim numbers blurred or cleared with the firm). The hero shows the sample
// mock until this is set.
export const HERO_SCREENSHOT: HeroScreenshot | null = null;
