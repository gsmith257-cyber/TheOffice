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

On 29 November 2026 the federal rules in 16 C.F.R. Parts 316, 435 and 465 and Utah Code § 13-77-103 were read from their official sources. ROSCA and the California statutes could not be reached, and 15 U.S.C. § 7704 was not checked. Counsel confirms each citation and its current text before the first live pilot. That confirmation is a box in build plan PR-14.

## Monitoring

- A weekly job checks the provider terms recorded in each connector manifest for changes.
- Each sanctions-relevant transaction rechecks the current list at the time of the transaction. At launch the U.S.-only constraint keeps this to the processor's own screening.
- A change in law, provider terms or product scope reopens every case that cites it.
