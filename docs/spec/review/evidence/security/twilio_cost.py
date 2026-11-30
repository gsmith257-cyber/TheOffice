"""Check the plan's SMS purchasing example ($15 all-in ceiling, line 216) against Twilio's
US A2P 10DLC registration fees. Network policy blocked twilio.com; the fee figures below come
from a web search on 2026-11-29 that surfaced Twilio support article 1260803965530 and the
Campaign Vetting FAQ (11587910480155). They are inputs, not fetched verbatim. Run: python3 -I twilio_cost.py
"""
fees = {  # USD, one-time unless noted (search-derived, Twilio support pages, effective 2025-08-01)
    "brand_registration_one_time": 4.50,
    "campaign_vetting_one_time": 15.00,
    "campaign_monthly_low": 1.50,  # 'Low volume standard' lower bound quoted by Twilio overview
    "campaign_monthly_standard": 10.00,
}
ceiling = 15.00
first_month_min = fees["brand_registration_one_time"] + fees["campaign_vetting_one_time"] + fees["campaign_monthly_low"]
print(f"plan ceiling for the SMS trial (line 216): ${ceiling:.2f}")
print(f"registration alone, before any number rental or message: ${fees['brand_registration_one_time']+fees['campaign_vetting_one_time']:.2f}")
print(f"cheapest first month incl. lowest campaign fee: ${first_month_min:.2f}  -> exceeds ceiling by ${first_month_min-ceiling:.2f}")
print("the plan requires 'any required registration before going live', so the $15 trial cannot go live on Twilio 10DLC;"
      " the GM-approvable path silently becomes a director-level ($20+) or toll-free-verification decision")
