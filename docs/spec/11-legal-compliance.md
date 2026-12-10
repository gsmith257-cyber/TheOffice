# Legal and compliance

Compliance agents do legal research and apply reviewed playbooks. They do not give legal opinions, sign, file or represent anyone. Professional judgment goes to the people named in owner decision O-6. This document is a design for routing that work, not legal advice.

## One role, several playbooks

At launch one Compliance role covers four specialties. Each specialty is a set of playbooks, and a specialty becomes its own role when its case volume justifies one.

| Specialty | Typical triggers | Output |
|---|---|---|
| U.S. law | a launch, a terms or refund-policy change, an advertising claim, an IP or privacy question | sourced analysis, a playbook match, or a referral to counsel |
| Export and sanctions | any sale outside the United States, a new end user or end use, a screening match | at launch, a block. Exports are a non-goal. |
| International | any non-U.S. customer, data transfer or tax question | at launch, a block |
| Compliance operations | a new campaign or connector, changed vendor terms, missing consent, an overdue filing, a failed control | a dated compliance obligation on the case, listed in the compliance case register, an allow, allow-with-conditions or block decision, and a follow-up test |

Any role can open a case. Policy opens one automatically on a trigger. A case records the activity, entity, product, jurisdictions, data categories, counterparties, evidence, primary authorities, effective dates, uncertainty, the affected action and the next review date. The case lifecycle is in the [domain model](03-domain-model.md).

- A case that no reviewed playbook covers blocks its action until a human decides.
- An open case is decided only under reviewed playbooks in [`playbooks/`](../../playbooks/) that match it, with the outcome they give. The case playbook whose trigger is the case's reason decides with the outcome it states, and the decision names each playbook as `id@version`. A launch case is the exception: only a gate run decides one, as [how the gate runs](#how-the-gate-runs) says. A referral goes to counsel, the accountant or the owner. A referred case is decided only by the human decision the owner records. It names who decided, who must be the one the case was last referred to, and the day. The day is a real date from the day of the referral to the day the decision is recorded, each as a day anywhere on Earth (UTC−12 and UTC+14), because an entity has no time zone yet. Compliance cannot record it.
- Every case call acts only on a case of the caller's own entity, and opens one only on a business of that entity. A case or business of another entity is unknown to it, whatever the caller's role. Roles carry no entity, so the owner is the role named owner, as the authority's hold release reads it, and the case's entity is checked against the caller's.
- Opening a case that names an affected action kind holds that action class for the business in the same transaction. Allow and allow with conditions release the hold and record the conditions on the release. Block and a referral keep it, and a referral opens an owner exception. A decided case reopens at its review date, or when a source it cites changes, and its action is held again (G-48).
- A sale billed outside the checkout countries opens a case (G-51). Its playbook, `case.billing_country` in [`playbooks/cases.json`](../../playbooks/cases.json), decides it `block`, and Compliance submits the refund of what the charge has left to the original charge itself. The refund goes through the ordinary approval path, so no person files it and the routed approver decides it like any other refund. A refund the authority refuses, or a charge the processor has not reported, leaves the case open for the next run. What is left is the authority's own count, which it checks again in the transaction that records the refund, so two runs at once submit one refund: the charge less the larger of the refunds Stripe reported and the refund requests the executor may have sent, and less the requests not yet sent. When another run's refund already covers the charge, no run reports a refusal, and the one decision names the refund that covers it. A refund request covers the charge only while it is pending, in flight or done, never once it was rejected, returned, expired or failed.
- A budget approval never releases a compliance hold.
- U.S. export controls and Treasury sanctions are separate checks. A negative name search alone settles neither classification, end use, ownership nor license questions.
- Finance owns tax calculation and the tax calendar, with professional support.

## Launch gate

`control` blocks checkout and every outbound campaign for a venture until each check below passes a test in the rehearsal environment. Each check is a playbook with a test, and the rehearsal in the [build plan](13-build-plan.md) runs all of them. The documents a venture publishes, such as its terms, privacy notice and refund policy, come from legal templates in the [company library](19-company-library.md), which counsel confirms once per template, not once per venture.

| Check | What the test shows | Source the playbook cites |
|---|---|---|
| AI disclosure | every customer-facing message and chat says it comes from an AI agent, before any sales pitch | Cal. Bus. & Prof. Code § 17941. Utah Code § 13-77-103. The model provider's usage policy requires the disclosure for consumer-facing agents. |
| Automatic renewal | the checkout shows the renewal terms before billing, takes express affirmative consent, sends the required notices, and offers online cancellation that works in one session | 15 U.S.C. § 8403 (ROSCA). Cal. Bus. & Prof. Code § 17602, as amended effective 1 July 2025. |
| Commercial email | each commercial email carries a valid physical postal address and an opt-out that takes no more than a reply email or one web page, and an opt-out is honored | 15 U.S.C. § 7704 (CAN-SPAM). 16 C.F.R. §§ 316.2(p) and 316.5, read from eCFR on 29 November 2026. A virtual mailbox qualifies only if it is registered with a commercial mail receiving agency. |
| Reviews and testimonials | no review that misrepresents that the reviewer exists or used the product, whoever or whatever writes it. No incentive conditioned on the review's sentiment, and no review suppression. | 16 C.F.R. §§ 465.2, 465.4 and 465.7, read from eCFR on 29 November 2026 |
| Privacy | a published privacy notice that matches the data the venture actually collects, and says that support conversations are kept in agent transcripts for up to 30 days, longer under a legal hold | state privacy law, per counsel |
| Refund policy | the published refund policy matches the processor's settings and the treasury holdback | the offer's own terms |
| Shipping times, for physical goods | each offer states a shipping time the fulfillment partner's API can meet, and a delayed order triggers the delay notice and the option to cancel | 16 C.F.R. § 435.2, read from eCFR on 29 November 2026 |
| Product safety, for physical goods | the product, its partner and the readiness plan pass a compliance case with counsel's review before the first listing | per counsel |
| Sales tax, for physical goods | the Controller and the accountant have set up registration and collection for each state where the venture must collect | per the accountant |
| Service terms, for services | published terms state what the agents deliver, by when, and the remedy when they miss it | the offer's own terms |

### How the gate runs

- Each check is a pure function of the venture's configuration in `packages/control/compliance/checks.ts`. Its playbook in [`playbooks/launch.json`](../../playbooks/launch.json) names the sources it cites and its tests: patches to a passing venture in [`playbooks/fixtures.json`](../../playbooks/fixtures.json) that must fail with exactly the reasons they name. A reason that no test covers fails the playbook lint.
- Each offer digest (G-49) has one launch case: the first opened for that digest on the business's own entity. A gate run decides it `allow` when every check that applies to the offer's kind passes, and `block` otherwise. A gate run happens only in the rehearsal environment, which the processor connector's own environment names: a production connector refuses it. The decision records the digest, the rehearsal run, each check with its playbook and version, and each failure. That decision is the pass, and only a gate run writes one. `decideCase` and `referCase` refuse a launch case, so no caller decides one by hand and none refers one, and no human decision is a pass either. Reopening one by hand only takes its pass away. Another entity's gate run for the offer is refused, so it can neither pass the offer nor lock out the offer's own runs. Checkout counts a decision as a pass only when it is `allow` and its record names the digest checkout opens and no failure, and it reads each playbook's version from that record's checks. The launch case reopens at each later run, and at its review date, 30 days after the run. One path remains: code that holds control's database role can append a decision event itself, as it can any event, for example through the case module's `append`. No case call and no tool takes a launch decision, and a test pins this limit.
- `control` opens a checkout, at the price and name that were checked, only while the launch case of the offer's current digest stands decided `allow` with a pass for every check that applies, under that check's current playbook version. A pass under an older version is no pass. In production, counsel must also have confirmed every source and template the passing playbooks rest on. Production is the processor connector's own environment, never the caller's word.
- An offer with a renewal opens no checkout, and `control` refuses it with `no_subscription_checkout`. The processor connector opens only Stripe's one-time payment session, which can neither show the renewal terms and unticked box the gate checked nor bill the renewal. A subscription checkout is a processor connector change.
- The legal templates are in [`playbooks/templates/`](../../playbooks/templates/), with their named variables in [`playbooks/templates.json`](../../playbooks/templates.json). The commercial email footer is the mail adapter's own rendering, so the gate checks what the adapter sends.

### What is not wired yet

PR-14 builds the rules above. These parts of G-48, G-49 and G-51 have no caller yet, or an input that falls short:

- Campaigns. `launchBlockers` is the check a campaign sender asks before a send. A `mail.send` cannot say whether it is a campaign, so since PR-11a the authority asks its `launch` source for every new customer message except a contact's confirmation link, and refuses with `launch_gate` while the source names a blocker. `launchBlockers` takes an offer, and no registry maps a business to its offer yet, so nothing wires that source, and the authority refuses every such message with `launch_gate` until something does.
- The end of a covering refund. The daily job is the operating loop's case review [cycle](14-operating-loop.md#cycles), which calls `reopenDue` each day with its local day, so a case reopens on its review date in the entity's local time. A G-51 refund that a rejected request left short waits for that reopening. So does a G-51 case decided as covered by another refund request that is later rejected, returned, expired or failed: nothing reopens it when that request ends.
- The weekly terms check. It needs a terms URL and SHA-256 in each connector manifest, from `packages/core/connector`. `reopenDue` takes the changed source ids.
- The nightly diffs. Nothing compares the published privacy notice, refund window and shipping times with the live systems yet.
- What the gate reads. Every check reads the venture's declared configuration, not the live checkout, processor, treasury or fulfillment partner. The checkout's own settings, such as its consent box, are not in the offer digest, so a change to them after a pass needs another gate run, and nothing starts one. A venture that declares no customer message passes the AI disclosure check on its mail footer alone.
- What a charge has left. Stripe reports a charge's refunds as one running total with no refund ids, so the authority cannot tell whether that total already holds a refund the executor sent. It counts the larger of the two. After a refund made outside the system is reported, a sent refund that Stripe has not reported yet adds nothing, so what is left reads high by up to that refund, and G-51 asks for that much. Stripe refuses the excess when the refund executes, so no money moves beyond the charge, and the approver sees one refund that fails. Counting each refund once needs each refund's id from Stripe, which is a processor connector change.

### Sources and counsel

[`playbooks/sources.json`](../../playbooks/sources.json) holds each cited source with its URL, the text quoted and the date it was read. On 7 December 2026, 16 C.F.R. §§ 316.2(p), 316.5, 435.2, 465.2, 465.4 and 465.7 were read from eCFR, and Utah Code § 13-77-103 from le.utah.gov. Subsection (1)(a) of its current version, effective 7 May 2025, ties the disclosure to when the individual "asks or otherwise prompts the supplier". The gate asks for more, the disclosure first in every message, and counsel confirms which source that rests on. ROSCA, 15 U.S.C. § 7704 and the California statutes could not be reached from the builder environment, so their entries hold no quote.

Every source and template is unconfirmed by counsel until counsel fills its `counsel` record: who confirmed it, the day, and the SHA-256 of the text confirmed. A changed quote or template no longer matches the hash and reads as unconfirmed again. Counsel confirms each citation and its current text before the first live pilot. That confirmation is the Live box of build plan PR-14.

## Monitoring

- A weekly job checks the provider terms recorded in each connector manifest for changes.
- Each sanctions-relevant transaction rechecks the current list at the time of the transaction. At launch the U.S.-only constraint keeps this to the processor's own screening.
- A change in law, provider terms or product scope reopens every case that cites it.
