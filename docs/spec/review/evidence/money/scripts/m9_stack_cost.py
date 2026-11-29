"""M9: section 6 stack as a monthly burn against the $60 tools allocation and $500.
Every price carries its source. PRIMARY = page fetched from the vendor in this session
(saved under fetched/). SEARCH = taken from a web-search result summary because the
vendor host is outside this session's allowed network; treat as unverified."""
import sys, os
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from treasury import *

P = {  # cents per month
 "Azure PostgreSQL Flexible B1ms (compute only)": (1200, "SEARCH third-party cost table; azure.microsoft.com and prices.azure.com not reachable"),
 "Azure App Service B1 Linux":                   (1314, "SEARCH a Microsoft Q&A post from Nov 2025; azure.microsoft.com not reachable"),
 "QuickBooks Online Simple Start (list)":        (3800, "SEARCH Intuit pricing snippet, $19 for the first 3 months; quickbooks.intuit.com not reachable"),
 "Metabase Cloud Starter":                       (10000, "SEARCH metabase.com snippet; open-source self-host is $0 plus its own compute"),
 "Temporal Cloud (low)":                         (0, "SEARCH reports a no-minimum pay-as-you-go plan since Sep 2026; temporal.io not reachable"),
 "Temporal Cloud (high)":                        (10000, "SEARCH older $100 Essentials minimum; sources conflict"),
 "Microsoft 365 Business Basic, 1 seat":         (700, "SEARCH $7 since 1 Jul 2026; microsoft.com returned a block page"),
 "OPA":                                          (0, "open source, no licence fee; runs on the compute above. Not priced"),
 "Azure Key Vault":                              (0, "NOT FETCHED: no price obtained; left at $0"),
 "Exchange shared mailbox / Exchange Online P1": (0, "NOT FETCHED: no price obtained; left at $0"),
}
for k, (c, src) in P.items(): print(f"  {usd(c):>8}/mo  {k:<46} [{src}]")

def tot(*names): return sum(P[n][0] for n in names)
S = {
 "S1 one modest Azure deployment (Postgres + app host)": tot("Azure PostgreSQL Flexible B1ms (compute only)", "Azure App Service B1 Linux"),
 "S2 S1 + QuickBooks Online":                            tot("Azure PostgreSQL Flexible B1ms (compute only)", "Azure App Service B1 Linux", "QuickBooks Online Simple Start (list)"),
 "S3 section 6 table as hosted services, low":           tot("Azure PostgreSQL Flexible B1ms (compute only)", "Azure App Service B1 Linux", "QuickBooks Online Simple Start (list)", "Metabase Cloud Starter", "Temporal Cloud (low)", "Microsoft 365 Business Basic, 1 seat"),
 "S4 section 6 table as hosted services, high":          tot("Azure PostgreSQL Flexible B1ms (compute only)", "Azure App Service B1 Linux", "QuickBooks Online Simple Start (list)", "Metabase Cloud Starter", "Temporal Cloud (high)", "Microsoft 365 Business Basic, 1 seat"),
}
TOOLS, F0 = split(40000)["tools"], 40000
print(f"\n  tools allocation {usd(TOOLS)} is 15% of opening free cash, granted once; free cash {usd(F0)}; cash {usd(50000)}")
print(f"  {'scenario':<54}{'burn/mo':>9}{'tools lasts':>13}{'all F lasts':>13}{'new free cash/mo to refill tools at 15%':>42}{'= subscribers at $40':>22}")
for name, burn in S.items():
    need = burn * 10000 // 1500
    print(f"  {name:<54}{usd(burn):>9}{TOOLS/burn:>10.1f} mo{F0/burn:>10.1f} mo{usd(need):>42}{need/4000:>22.1f}")

print("\n  Subscriptions (owner-paid by default). Claude Max $100/mo and Ultra $200/mo are PRIMARY (support.claude.com, claude.com/pricing).")
print("  ChatGPT Pro 500 at $500/mo is SEARCH (help.openai.com not reachable).")
subs = 10000 * 2 + 50000
print(f"  one Pro 500 + two Max = {usd(subs)}/mo = {subs/50000:.1f}x the opening cash every month")
t = Treasury(50000); t.add_obligation("seat renewals switched to company-paid", subs)
print(f"  'Switching a renewal to company-paid immediately reserves its actual upcoming charge': F={usd(t.F)}, shortfall {usd(reserve_target(t.B)+t.O-t.B)}")
print(f"  'economic profit after the allocated cost of the supplied subscriptions' breaks even at {subs/4000:.1f} subscribers of the section 3 offer ($40 contribution); the budget buys 4 to 5 (M7)")
