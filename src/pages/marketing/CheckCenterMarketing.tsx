import { useEffect, useState } from "react";
import { Link, useLocation } from "react-router-dom";
import { submitDemoRequest } from "@/lib/demoRequest";
import { toast } from "sonner";
import { CheckOpsLogo } from "@/components/marketing/CheckOpsLogo";
import { CountUpStat } from "@/components/marketing/CountUpStat";
import { MarketingMenuButton, MarketingMobileMenu } from "@/components/marketing/MarketingMobileMenu";
import { ExternalSignalStrip, FounderBlock, FounderFooterLink } from "@/components/marketing/MarketingProof";
import { usePageMeta } from "@/hooks/usePageMeta";
import { useBlogHasArticles, useNavItemsWithBlog } from "@/hooks/useBlogArticles";
import { COMPARISON_LINKS, HOME_FAQ as FAQ, HOME_PAGE } from "@/pages/marketing/marketingPages";
import { TESTIMONIALS, USAGE_STATS, USAGE_STATS_UPDATED_ON } from "@/pages/marketing/marketingProof";
import { ROLLOUT_GUARANTEE } from "@/pages/marketing/marketingPricing";
import "./CheckCenterMarketing.css";

const SUPPORT_EMAIL = "support@checksops.com";

// Header links and the phone menu. Each href is the id of a section below.
const NAV_ITEMS = [
  { label: "How it works", href: "#how" },
  { label: "Partners & payouts", href: "#partners" },
  { label: "Questions", href: "#questions" },
];

const OUTCOMES = [
  {
    before: "“Where is that check?”",
    title: "Every check has one place and one next step.",
    text: "Checks are grouped by claim, so a carrier, lender or homeowner gets an answer in one look, with the history to back it up.",
  },
  {
    before: "“Who still has to sign?”",
    title: "Payees sign from their phone.",
    text: "Send a secure link by email or text. You see who has signed and who has not, and the check moves to deposit when the last signature lands.",
  },
  {
    before: "“What did we make on it?”",
    title: "Received, released, and what you kept.",
    text: "Each check shows what came in, who was paid from it, and your profit so far. Every later payout updates the number.",
  },
];

const STEPS = [
  {
    title: "Upload the check",
    text: "Snap a photo or drop a PDF. ChecksOps reads the amount, check number, carrier and every payee line for you to confirm.",
  },
  {
    title: "Collect signatures",
    text: "Each payee endorses digitally. Mortgage company on the check? Track the loss draft, documents and releases alongside it.",
  },
  {
    title: "Deposit",
    text: "Deposit electronically once everyone has signed, or take it to the branch. Your firm decides, and the status follows the check.",
  },
  {
    title: "Pay out",
    text: "Send partners, vendors and subs their share from your firm's own wallet or bank, tied to the check it came from.",
  },
];

const CONTROL_POINTS = [
  "Each firm has its own wallet and its own data, separate from every other firm.",
  "Every upload, signature, decision and payout is recorded with who did it and when.",
  "Staff and partners see only what their role allows.",
];

const EMPTY_FORM = { name: "", email: "", company: "", role: "", notes: "", website: "" };

/** The one dark panel of the page: a check's Funds view, with sample figures. */
const CheckPanel = () => (
  <div className="panel" role="img" aria-label="Example of a check in ChecksOps (sample data)">
    <div className="panel-head">
      <b>Check #2322</b>
      <span>Sample claim · sample figures</span>
    </div>
    <div className="amount">$6,675.84</div>
    <div className="ledger">
      <div className="row"><span>Funds received</span><span>$6,675.84</span></div>
      <div className="row"><span>Released</span><span>− $6,141.77</span></div>
      <div className="row total"><span>Profit so far · 8.0%</span><span>$534.07</span></div>
    </div>
    <div className="to">
      <span>Restoration partner <small>· wallet · Nov 27</small></span>
      <span>$6,141.77 <span className="tag">settled</span></span>
    </div>
    <div className="micr" aria-hidden="true">⑆021000021⑆ 4210 0098 7731⑈ 2322</div>
  </div>
);

export default function CheckCenterMarketing() {
  const [menuOpen, setMenuOpen] = useState(false);
  const blogVisible = useBlogHasArticles();
  const navItems = useNavItemsWithBlog(NAV_ITEMS);
  const location = useLocation();
  usePageMeta(HOME_PAGE);

  // Links such as /#demo from another marketing page land here after a client-side navigation,
  // which does not scroll to the anchor on its own.
  useEffect(() => {
    if (!location.hash) return;
    const el = document.getElementById(decodeURIComponent(location.hash.slice(1)));
    if (el) el.scrollIntoView();
  }, [location.hash]);
  const [submitting, setSubmitting] = useState(false);
  // role and notes have no field on this page; they stay in the payload the demo-request route expects.
  const [form, setForm] = useState(EMPTY_FORM);

  const handleDemoSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!form.name || !form.email) {
      toast.error("Please fill in your name and email");
      return;
    }

    const subject = "ChecksOps Live Demo Request";
    const body = encodeURIComponent(
      `Name: ${form.name}\nEmail: ${form.email}\nCompany: ${form.company}\nRole: ${form.role}\n\nWhat they would like to see:\n${form.notes}`
    );

    setSubmitting(true);
    try {
      const result = await submitDemoRequest(form);
      if (!result.ok) {
        if (result.status === 400) {
          toast.error("Please check your name and email and try again.");
          return;
        }
        window.location.href = `mailto:${SUPPORT_EMAIL}?subject=${encodeURIComponent(subject)}&body=${body}`;
        return;
      }

      toast.success("Request received. We'll be in touch shortly.");
      setForm(EMPTY_FORM);
    } catch (err) {
      window.location.href = `mailto:${SUPPORT_EMAIL}?subject=${encodeURIComponent(subject)}&body=${body}`;
    } finally {
      setSubmitting(false);
    }
  };

  // Proof under the first screen: real entries from marketingProof.ts only.
  const stats = USAGE_STATS_UPDATED_ON ? USAGE_STATS : [];
  const testimonial = TESTIMONIALS[0];

  return (
    // "light" pins the app tokens to their light set for the shared pieces; the page's own
    // colours come from CheckCenterMarketing.css. The visitor's app theme does not apply here.
    <div className="light co-landing">
      <header className="nav">
        <div className="wrap">
          <a className="mark" href="#top"><CheckOpsLogo variant="dark" /></a>
          <div className="nav-right">
            <nav aria-label="Main" className="nav-links">
              {NAV_ITEMS.map((item) => (
                <a key={item.href} className="plain" href={item.href}>{item.label}</a>
              ))}
              {blogVisible && <Link className="plain" to="/blog">Blog</Link>}
              <Link to="/login">Sign in</Link>
              <a className="btn primary small" href="#demo">Book a demo</a>
            </nav>
            <MarketingMenuButton open={menuOpen} onToggle={() => setMenuOpen(!menuOpen)} />
          </div>
        </div>
        <MarketingMobileMenu open={menuOpen} onClose={() => setMenuOpen(false)} items={navItems} demoHref="#demo" />
      </header>

      <main id="top">
        <div className="hero">
          <div className="wrap">
            <div className="hero-copy">
              <p className="eyebrow">For public adjusting firms and restoration partners</p>
              <h1>Know where every claim check stands. <em>Know what you made on it.</em></h1>
              <p className="lede">
                ChecksOps follows each insurance check from the day it arrives to the day the money is
                released: who still has to sign, when it deposited, who was paid, and what your firm kept.
              </p>
              <div className="cta-row">
                <a className="btn primary" href="#demo">Book a 20-minute demo</a>
                <a className="btn ghost" href="#how">See how it works</a>
              </div>
              <p className="fine">No commitment. Most firms are live within two weeks.</p>
              {ROLLOUT_GUARANTEE && (
                <p className="fine">
                  {ROLLOUT_GUARANTEE.text} <Link to={ROLLOUT_GUARANTEE.termsPath}>Terms</Link>
                </p>
              )}
            </div>
            <CheckPanel />
          </div>
        </div>

        {(stats.length > 0 || testimonial) && (
          <section className="proof" aria-label="Proof">
            <div className="wrap">
              {stats.length > 0 && (
                <div className="stats">
                  {stats.map((s) => (
                    <div key={s.label} className="stat">
                      <b>{s.countTo ? <CountUpStat value={s.value} countTo={s.countTo} /> : s.value}</b>
                      <span>{s.label}</span>
                    </div>
                  ))}
                </div>
              )}
              {testimonial && (
                <blockquote>
                  “{testimonial.quote}”
                  <footer>{testimonial.name}, {testimonial.firm} · {testimonial.role.toLowerCase()}</footer>
                </blockquote>
              )}
            </div>
          </section>
        )}
        {/* Dated third-party signals: hidden until marketingProof.ts EXTERNAL_SIGNALS has entries. */}
        <ExternalSignalStrip />

        <section>
          <div className="wrap">
            <div className="sec-head">
              <p className="eyebrow">What changes for your firm</p>
              <h2>Three questions your team stops chasing.</h2>
            </div>
            <div className="outcomes">
              {OUTCOMES.map((o) => (
                <div key={o.title} className="outcome">
                  <p className="before">{o.before}</p>
                  <h3>{o.title}</h3>
                  <p>{o.text}</p>
                </div>
              ))}
            </div>
            <div><a className="btn primary" href="#demo">Book a 20-minute demo</a></div>
          </div>
        </section>

        <section id="how">
          <div className="wrap">
            <div className="sec-head">
              <p className="eyebrow">How it works</p>
              <h2>From the envelope to the payout, in four steps.</h2>
            </div>
            <ol className="steps">
              {STEPS.map((s) => (
                <li key={s.title}><div><h3>{s.title}</h3><p>{s.text}</p></div></li>
              ))}
            </ol>
          </div>
        </section>

        <section id="partners">
          <div className="wrap">
            <div className="two">
              <div>
                <p className="eyebrow">Partners</p>
                <h2>Share a check without giving up control.</h2>
                <p>
                  Share one check or many with a restoration partner. They see only what you share, can
                  upload documents, and cannot change your records. Both sides see the same status.
                </p>
              </div>
              <div>
                <p className="eyebrow">Your money stays yours</p>
                <h2>Your firm runs the process.</h2>
                <ul>
                  {CONTROL_POINTS.map((t) => <li key={t}>{t}</li>)}
                </ul>
                <p className="fine">
                  ChecksOps is workflow software, not a bank. Money movement is provided by a regulated
                  payments partner, and your company remains the merchant of record.
                </p>
              </div>
            </div>
          </div>
        </section>

        <section id="questions">
          <div className="wrap">
            <div className="sec-head">
              <p className="eyebrow">Common questions</p>
              <h2>Before you book.</h2>
            </div>
            <div className="faq">
              {FAQ.map((f, i) => (
                <details key={f.q} open={i === 0}>
                  <summary>{f.q}</summary>
                  <p>{f.a}</p>
                </details>
              ))}
            </div>
          </div>
        </section>

        {/* Founder: hidden until marketingProof.ts FOUNDER is filled in */}
        <FounderBlock />

        <section className="demo" id="demo">
          <div className="wrap">
            <div className="sec-head">
              <p className="eyebrow">Book a demo</p>
              <h2>See your own workflow in ChecksOps.</h2>
              <p>
                A 20-minute live walkthrough: intake, signatures, deposit, payouts, and what a partner
                sees. Built for firms that handle claim checks at volume.
              </p>
            </div>
            <form onSubmit={handleDemoSubmit}>
              <label htmlFor="name">
                Name
                <input id="name" name="name" autoComplete="name" value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} required />
              </label>
              <label htmlFor="email">
                Work email
                <input id="email" name="email" type="email" inputMode="email" autoComplete="email" value={form.email} onChange={(e) => setForm({ ...form, email: e.target.value })} required />
              </label>
              <label htmlFor="company">
                Company
                <input id="company" name="company" autoComplete="organization" value={form.company} onChange={(e) => setForm({ ...form, company: e.target.value })} />
              </label>
              <div aria-hidden="true" className="honeypot">
                <label htmlFor="website">Website</label>
                <input id="website" name="website" type="text" tabIndex={-1} autoComplete="off" value={form.website} onChange={(e) => setForm({ ...form, website: e.target.value })} />
              </div>
              <button className="btn primary" type="submit" disabled={submitting}>
                {submitting ? "Sending…" : "Request a demo"}
              </button>
              <p className="fine">
                By submitting, you agree to be contacted about ChecksOps. See our{" "}
                <Link to="/privacy-notice">Privacy Notice</Link>.
              </p>
            </form>
          </div>
        </section>
      </main>

      <footer className="site">
        <div className="wrap">
          <div className="foot-links">
            <span>© {new Date().getFullYear()} ChecksOps</span>
            <a href={`mailto:${SUPPORT_EMAIL}`}>Support: {SUPPORT_EMAIL}</a>
            <FounderFooterLink />
            <Link to="/login">Sign in</Link>
            <a href="#demo">Book a demo</a>
            {COMPARISON_LINKS.map((l) => (
              <Link key={l.to} to={l.to}>{l.label}</Link>
            ))}
            <Link to="/privacy-notice">Privacy Notice</Link>
            <Link to="/terms">Terms of Service</Link>
          </div>
          <span>ChecksOps is workflow software, not a bank, lender, escrow service, or payment processor.</span>
        </div>
      </footer>
    </div>
  );
}
