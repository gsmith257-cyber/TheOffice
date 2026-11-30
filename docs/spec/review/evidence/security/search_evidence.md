# Web-search evidence (2026-11-29)

Direct fetches of the plan's cited provider pages failed. The session proxy refused
support.mercury.com, docs.mercury.com, learn.microsoft.com, twilio.com, stripe.com,
shopify.com, ftc.gov, ecfr.gov, leginfo.legislature.ca.gov and le.utah.gov. Microsoft, Temporal,
Stripe and Twilio material was fetched instead from their public GitHub doc and spec repos into ./web.
Everything below comes from the WebSearch tool. Its result text is a model-written summary of the
pages, with short quoted fragments. Treat it as a pointer to the primary page, not a verbatim copy.

## Mercury
- The page the plan cites exists: search result "Agent cards: Giving AI agents a card of their own"
  is at https://support.mercury.com/hc/en-us/articles/51299754284948/ (launched Aug 2026 per fintech.global).
  Summary: "Agents can't create cards or raise their own limits. An agent card can only be created by a person
  in the Mercury web or mobile app." Credentials are retrievable "through its API or CLI".
- https://docs.mercury.com/docs/send-money and /reference/requestsendmoney: "the approver must be an authorized
  user with send-money permission who is not the API token creator"; "the approving user will need to have proper
  send money permissions"; createTransaction "is sent immediately without approval"; Send Money scope "requires IP
  whitelist". A dashboard support article (31277592110356) says a requester who is also an assigned approver "will be
  skipped in the approval process and count as an approver". That describes the dashboard and may differ from the API rule.

## Twilio (A2P 10DLC fees, support article 1260803965530; vetting FAQ 11587910480155)
- Brand registration one-time $4.50 (was $4.00, changed 2025-08-01). Campaign vetting one-time $15, non-refundable.
  Monthly campaign fee $1.50-$10 (sole prop $2, standard $10). Standard brand secondary vetting $41.50.

## Shopify Terms of Service (https://shopify.com/terms, updated 2026-05-11)
- "You agree not to access the Services or monitor any material or information from the Services using any robot,
  spider, scraper, or other automated means."
- Shopify may "reject your application for an Account, or cancel an existing Account, for any reason, at our sole discretion."

## Law (search summaries of primary sources. The official hosts were blocked.)
- Cal. Bus. & Prof. Code 17941 (SB 1001, 2018): unlawful to use a bot to communicate with a person in California
  online with intent to mislead about its artificial identity to incentivize a purchase or sale. Safe harbor if the
  disclosure is "clear, conspicuous, and reasonably designed to inform persons with whom the bot communicates or interacts that it is a bot".
- Utah Code 13-77-103 (recodified from 13-75-103 by SB 226, 2025; chapter amended 2026): a supplier using generative AI to interact
  with a person must disclose that the person is interacting with AI when the person makes a "clear and unambiguous request". 13-77-104 gives a safe harbor for proactive disclosure.
- 16 CFR Part 465 (FTC Rule on Consumer Reviews and Testimonials, 89 FR 68034, Aug 22 2024, effective Oct 21 2024): 465.2 bars
  writing, creating, buying or disseminating reviews that misrepresent that the reviewer exists or had actual experience. The FTC
  says this covers AI-generated fake reviews.
- Cal. Bus. & Prof. Code 17602 as amended by AB 2863 (effective 2025-07-01): express affirmative consent to the automatic-renewal
  terms, an annual reminder, notice of material changes, and online "click to cancel".
- 15 U.S.C. 8403 (ROSCA): for negative-option sales online, clear disclosure of material terms before billing, express informed
  consent before charging, and simple mechanisms to stop recurring charges. The FTC's 2024 Negative Option Rule amendments were
  vacated by the 8th Circuit in July 2025, so ROSCA and state ARLs are the operative law.
- 15 U.S.C. 7704(a)(5)(A)(iii) (CAN-SPAM): commercial email must include "a valid physical postal address of the sender".
