"""Stdlib-only AU field extraction (T6): BANK_FIELD_PATTERNS, validators, extract_australian_banking_fields.

Extracted verbatim from ocr_spark_engine.py so tests/parity (parity_dump.py) and
any stdlib-only consumer can import without torch/cv2/pandas/duckdb/spaCy.
ocr_spark_engine re-exports these names; behaviour is unchanged.
"""
import os
import re
from datetime import date, datetime, timedelta, timezone
from typing import Any, Dict, List, Optional, Tuple

_nlp = None  # spaCy NLP stays in ocr_spark_engine; stdlib extraction never uses it.

BANK_FIELD_PATTERNS: Dict[str, re.Pattern] = {
    "title_salutation": re.compile(
        r"\b(tit[l1]e|sa[l1]utation|honorific|prefix|mr|mrs|ms|miss|dr|prof|rev)\b", re.I
    ),
    "given_names": re.compile(
        r"(given[\s_-]?names?|first[\s_-]?name|forename|christian[\s_-]?name|primary[\s_-]?name|1st[\s_-]?name)\b", re.I
    ),
    "middle_name": re.compile(
        r"(middle[\s_-]?names?|middle[\s_-]?initials?|other[\s_-]?names?|second[\s_-]?name)\b", re.I
    ),
    "family_name": re.compile(
        r"(family[\s_-]?names?|surname|last[\s_-]?name|maiden[\s_-]?name)\b", re.I
    ),
    "date_of_birth": re.compile(
        r"\b(dob|d\.?o\.?b|date[\s_-]?of[\s_-]?birth|birth[\s_-]?date|born(?:[\s_-]?on)?|b[\s_-]?day)\b", re.I
    ),
    "residency_status": re.compile(
        r"(residency[\s_-]?status|citizenship|permanent[\s_-]?resident|visa[\s_-]?holder|australian[\s_-]?citizen|pr[\s_-]?status)\b", re.I
    ),
    "marital_status": re.compile(
        r"(marital[\s_-]?status|relationship[\s_-]?status|single|married|de[\s_-]?facto|defacto|divorced|separated|widowed)\b", re.I
    ),
    "dependants_count": re.compile(
        r"(dependants?|dependents?|children|kids|child[\s_-]?count|number[\s_-]?of[\s_-]?deps)\b", re.I
    ),
    "residential_address": re.compile(
        r"(residential[\s_-]?address|current[\s_-]?address|home[\s_-]?address|street[\s_-]?address|property[\s_-]?address)\b", re.I
    ),
    "address_tenure": re.compile(
        r"(time[\s_-]?at[\s_-]?address|years[\s_-]?at[\s_-]?address|months[\s_-]?residing|tenure[\s_-]?length)\b", re.I
    ),
    "previous_address": re.compile(
        r"(previous[\s_-]?address|prior[\s_-]?residence|former[\s_-]?address|past[\s_-]?address)\b", re.I
    ),
    "housing_situation": re.compile(
        r"(housing[\s_-]?situation|residential[\s_-]?status|renting|mortgaged|owned[\s_-]?outright|boarding|living[\s_-]?with[\s_-]?parents)\b", re.I
    ),
    "mobile_number": re.compile(
        r"\b(mobile[\s_-]?number|mobile|contact[\s_-]?number|cell[\s_-]?phone|phone|tel|ph)\b", re.I
    ),
    "email_address": re.compile(
        r"(email[\s_-]?address|contact[\s_-]?email|electronic[\s_-]?mail)\b", re.I
    ),
    "drivers_licence": re.compile(
        r"\b(driver[s\']?[\s_-]?licen[sc]e|licen[sc]e[\s_-]?(?:number|no)|dl[\s_-]?(?:no|number))\b", re.I
    ),
    "passport_details": re.compile(
        r"\b(passport[\s_-]?number|travel[\s_-]?document|passport[\s_-]?no|issuing[\s_-]?country)\b", re.I
    ),
    "employment_status": re.compile(
        r"(employment[\s_-]?status|full[\s_-]?time|part[\s_-]?time|casual|contractor|self[\s_-]?employed|unemployed)\b", re.I
    ),
    "occupation_industry": re.compile(
        r"(occupation|profession|job[\s_-]?title|industry[\s_-]?sector|vocation|trade)\b", re.I
    ),
    "employer_details": re.compile(
        r"(employer[\s_-]?name|company[\s_-]?name|business[\s_-]?name|organisation|workplace)\b", re.I
    ),
    "employment_tenure": re.compile(
        r"(time[\s_-]?with[\s_-]?employer|years[\s_-]?employed|service[\s_-]?length|employment[\s_-]?duration)\b", re.I
    ),
    "gross_annual_income": re.compile(
        r"(gross[\s_-]?annual[\s_-]?income|base[\s_-]?salary|gross[\s_-]?earnings|total[\s_-]?remuneration|gross[\s_-]?wage)\b", re.I
    ),
    "net_monthly_income": re.compile(
        r"(net[\s_-]?monthly[\s_-]?income|take[\s_-]?home[\s_-]?pay|net[\s_-]?salary|after[\s_-]?tax[\s_-]?income)\b", re.I
    ),
    "salary_frequency": re.compile(
        r"(salary[\s_-]?frequency|pay[\s_-]?cycle|weekly|fortnightly|monthly|annual|per[\s_-]?annum|p\.?a\.?)\b", re.I
    ),
    "other_income": re.compile(
        r"(other[\s_-]?income|rental[\s_-]?income|dividends|bonuses|overtime|family[\s_-]?tax[\s_-]?benefit)\b", re.I
    ),
    "living_expenses": re.compile(
        r"(living[\s_-]?expenses|hem[\s_-]?benchmark|monthly[\s_-]?expenditure|household[\s_-]?expenses|basic[\s_-]?living)\b", re.I
    ),
    "credit_card_limits": re.compile(
        r"(credit[\s_-]?card[\s_-]?limit|card[\s_-]?balance|existing[\s_-]?cards?|revolving[\s_-]?credit)\b", re.I
    ),
    "other_liabilities": re.compile(
        r"(other[\s_-]?liabilities|personal[\s_-]?loans?|car[\s_-]?loan|hecs[\s_-]?help|mortgage[\s_-]?debt)\b", re.I
    ),
    "bsb": re.compile(
        r"\b(bsb|bank[\s_-]?state[\s_-]?branch|branch[\s_-]?code)\b", re.I
    ),
    "account_number": re.compile(
        r"\b(account[\s_-]?number|acc[\s_-]?no|account[\s_-]?#|acc[\s_-]?num)\b", re.I
    ),
    "abn": re.compile(
        r"\b(abn|australian[\s_-]?business[\s_-]?number|acn)\b", re.I
    ),
    "tax_file_number": re.compile(
        r"\b(tax[\s_-]?file[\s_-]?number|tax[\s_-]?id|tf[\s_-]?number|tfn|tax[\s_-]?file[\s_-]?no)\b", re.I
    ),
    "drivers_licence_number": re.compile(
        r"\b(driver[s']?[\s_-]?licen[sc]e[\s_-]?number|licen[sc]e[\s_-]?no[\s_-]?#|dl[\s_-]?number|licence[\s_-]?number)\b", re.I
    ),
    "drivers_licence_state": re.compile(
        r"\b(licen[sc]e[\s_-]?state|licence[\s_-]?jurisdiction|state[\s_-]?of[\s_-]?issue|issuing[\s_-]?state|licence[\s_-]?issued[\s_-]?in)\b", re.I
    ),
    "drivers_licence_expiry": re.compile(
        r"\b(licen[sc]e[\s_-]?expir|licen[sc]e[\s_-]?expiry|licence[\s_-]?expir|dl[\s_-]?expir|licence[\s_-]?ex[\s_-]?date|licence[\s_-]?expiry[\s_-]?date)\b", re.I
    ),
    "passport_expiry": re.compile(
        r"\b(passport[\s_-]?expir|passport[\s_-]?expiry|passport[\s_-]?ex[\s_-]?date|passport[\s_-]?expiry[\s_-]?date|passport[\s_-]?expires)\b", re.I
    ),
    "passport_issuing_country": re.compile(
        r"\b(passport[\s_-]?issue[\s_-]?country|passport[\s_-]?country|issuing[\s_-]?country|country[\s_-]?of[\s_-]?issue|passport[\s_-]?issued[\s_-]?in)\b", re.I
    ),
    "postal_address": re.compile(
        r"\b(postal[\s_-]?address|mailing[\s_-]?address|mail[\s_-]?address|post[\s_-]?address)\b", re.I
    ),
    "country_of_birth": re.compile(
        r"\b(country[\s_-]?of[\s_-]?birth|birth[\s_-]?country|place[\s_-]?of[\s_-]?birth|birthplace|born[\s_-]?in)\b", re.I
    ),
    "gender": re.compile(
        r"\b(gender|gender[\s_-]?at[\s_-]?birth|sex[\s_-]?at[\s_-]?birth)\b", re.I
    ),
    "loan_amount_requested": re.compile(
        r"\b(loan[\s_-]?amount|amount[\s_-]?borrowed|finance[\s_-]?amount|amount[\s_-]?financed|requested[\s_-]?loan|borrowing[\s_-]?amount|principal[\s_-]?amount)\b", re.I
    ),
    "loan_type": re.compile(
        r"\b(loan[\s_-]?type|type[\s_-]?of[\s_-]?loan|loan[\s_-]?product|finance[\s_-]?type|credit[\s_-]?type|loan[\s_-]?category)\b", re.I
    ),
    "loan_term_years": re.compile(
        r"\b(loan[\s_-]?term|loan[\s_-]?duration|term[\s_-]?in[\s_-]?years|loan[\s_-]?tenure|repayment[\s_-]?term|amortisation[\s_-]?period|loan[\s_-]?length)\b", re.I
    ),
    "loan_purpose": re.compile(
        r"\b(loan[\s_-]?purpose|purpose[\s_-]?of[\s_-]?loan|intended[\s_-]?use|use[\s_-]?of[\s_-]?funds|loan[\s_-]?reason|financing[\s_-]?purpose)\b", re.I
    ),
    "existing_loan_amount": re.compile(
        r"\b(existing[\s_-]?loan|current[\s_-]?loan|outstanding[\s_-]?loan|existing[\s_-]?loan[\s_-]?balance|current[\s_-]?loan[\s_-]?balance|total[\s_-]?existing[\s_-]?debt|balance[\s_-]?outstanding)\b", re.I
    ),
    "monthly_loan_repayment": re.compile(
        r"\b(monthly[\s_-]?repayment|monthly[\s_-]?loan[\s_-]?payment|repayment[\s_-]?amount|monthly[\s_-]?installment|monthly[\s_-]?payment|installment[\s_-]?amount)\b", re.I
    ),
    "total_monthly_debt": re.compile(
        r"\b(total[\s_-]?monthly[\s_-]?debt|total[\s_-]?debt|aggregate[\s_-]?debt|total[\s_-]?monthly[\s_-]?obligation|combined[\s_-]?monthly[\s_-]?debt)\b", re.I
    ),
    "savings_balance": re.compile(
        r"\b(savings[\s_-]?balance|savings[\s_-]?amount|deposit[\s_-]?balance|bank[\s_-]?savings|total[\s_-]?savings|savings[\s_-]?total)\b", re.I
    ),
    "investment_balance": re.compile(
        r"\b(investment[\s_-]?balance|investment[\s_-]?value|investment[\s_-]?holding|investment[\s_-]?total|total[\s_-]?investment|portfolio[\s_-]?value)\b", re.I
    ),
    "property_value": re.compile(
        r"\b(property[\s_-]?value|real[\s_-]?estate[\s_-]?value|home[\s_-]?value|estimated[\s_-]?property[\s_-]?value|market[\s_-]?value|valuation[\s_-]?amount|property[\s_-]?worth)\b", re.I
    ),
    "superannuation_balance": re.compile(
        r"\b(superannuation|super[\s_-]?balance|super[\s_-]?fund[\s_-]?balance|retirement[\s_-]?savings|super[\s_-]?value|total[\s_-]?super)\b", re.I
    ),
    "existing_credit_cards": re.compile(
        r"\b(existing[\s_-]?credit[\s_-]?card|number[\s_-]?of[\s_-]?credit[\s_-]?cards|credit[\s_-]?cards|active[\s_-]?cards|credit[\s_-]?card[\s_-]?count)\b", re.I
    ),
    "total_credit_limits": re.compile(
        r"\b(total[\s_-]?credit[\s_-]?limit|aggregate[\s_-]?credit|combined[\s_-]?credit[\s_-]?limit|credit[\s_-]?limit[\s_-]?total|total[\s_-]?credit[\s_-]?card[\s_-]?limit)\b", re.I
    ),
    "total_existing_debt": re.compile(
        r"\b(total[\s_-]?existing[\s_-]?debt|overall[\s_-]?debt|total[\s_-]?liabilities|aggregate[\s_-]?liability|total[\s_-]?liability)\b", re.I
    ),
    "life_insurance_cover": re.compile(
        r"\b(life[\s_-]?insurance|life[\s_-]?cover|critical[\s_-]?illness[\s_-]?cover|income[\s_-]?protection[\s_-]?cover|death[\s_-]?benefit|life[\s_-]?insurance[\s_-]?cover)\b", re.I
    ),
    "monthly_rent": re.compile(
        r"\b(monthly[\s_-]?rent|rent[\s_-]?paid|rent[\s_-]?amount|rental[\s_-]?amount|weekly[\s_-]?rent|rent[\s_-]?per[\s_-]?month)\b", re.I
    ),
    "monthly_other_expenses": re.compile(
        r"\b(other[\s_-]?monthly[\s_-]?expenses|monthly[\s_-]?other[\s_-]?expenses|discretionary[\s_-]?spending|other[\s_-]?commitments|monthly[\s_-]?commitments|other[\s_-]?monthly[\s_-]?outgoings)\b", re.I
    ),
    "employment_industry_code": re.compile(
        r"\b(industry[\s_-]?code|an[\s_-]?code|anzsic[\s_-]?code|occupation[\s_-]?code|job[\s_-]?code|industry[\s_-]?classif)\b", re.I
    ),
    "years_employment_current": re.compile(
        r"\b(years[\s_-]?with[\s_-]?employer|current[\s_-]?employer[\s_-]?tenure|tenure[\s_-]?with[\s_-]?current|at[\s_-]?current[\s_-]?role|years[\s_-]?in[\s_-]?current[\s_-]?role|length[\s_-]?of[\s_-]?current[\s_-]?employment)\b", re.I
    ),
    "previous_employer": re.compile(
        r"\b(previous[\s_-]?employer|prior[\s_-]?employer|former[\s_-]?employer|last[\s_-]?employer|previous[\s_-]?employer[\s_-]?name)\b", re.I
    ),
    "applicants_count": re.compile(
        r"\b(number[\s_-]?of[\s_-]?applicants|number[\s_-]?of[\s_-]?applicant|co[\s_-]?applicants|joint[\s_-]?applicants|applicants[\s_-]?count)\b", re.I
    ),
}

def _australian_today() -> date:
    try:
        from zoneinfo import ZoneInfo
        return datetime.now(ZoneInfo("Australia/Sydney")).date()
    except Exception:  # tzdata missing (e.g. bare Windows): AEST fixed offset is at most 1h off AEDT
        return datetime.now(timezone(timedelta(hours=10))).date()


def _overlaps(span: Tuple[int, int], spans: List[Tuple[int, int]]) -> bool:
    return any(span[0] < b and span[1] > a for a, b in spans)


def validate_australian_abn(abn_str: str) -> bool:
    """Validates Australian Business Number using ATO Modulo 89 checksum algorithm."""
    clean = re.sub(r"[^\d]", "", str(abn_str))
    if len(clean) != 11:
        return False
    weights = [10, 1, 3, 5, 7, 9, 11, 13, 15, 17, 19]
    digits = [int(c) for c in clean]
    digits[0] -= 1  # Subtract 1 from the first digit
    checksum = sum(d * w for d, w in zip(digits, weights))
    return (checksum % 89) == 0

def validate_australian_bsb(bsb_str: str) -> bool:
    """Validates Australian Bank State Branch 6-digit clearing code."""
    clean = re.sub(r"[^\d]", "", str(bsb_str))
    if len(clean) != 6:
        return False
    # Valid BSB prefixes (01-09, 10-19, 20-29, 30-39, 40-49, 50-59, 60-69, 70-79, 80-89, 90-99)
    first_two = int(clean[:2])
    return 1 <= first_two <= 99

def validate_australian_dob(dob_str: str) -> bool:
    """Plausible applicant DOB: a real calendar date, not in the future, age MIN..120 in Australian
    civil time (mirrors validateAustralianDob in src/utils; MIN = OCRDOCS_MIN_APPLICANT_AGE, default 16)."""
    m = re.search(r"\b(0[1-9]|[12][0-9]|3[01])[-/.](0[1-9]|1[012])[-/.](19\d\d|20[0-2]\d)\b", str(dob_str))
    if not m:
        return False
    day, month, year = int(m.group(1)), int(m.group(2)), int(m.group(3))
    try:
        born = date(year, month, day)
    except ValueError:
        return False
    today = _australian_today()
    if born > today:
        return False
    age = today.year - year - ((today.month, today.day) < (month, day))
    try:
        min_age = int(os.environ.get("OCRDOCS_MIN_APPLICANT_AGE", "16"))
    except ValueError:
        min_age = 16
    return min_age <= age <= 120

def validate_australian_phone(phone_str: str) -> bool:
    """Validates Australian landline or mobile (+61 4xx or 04xx)."""
    clean = re.sub(r"[^\d+]", "", str(phone_str))
    return bool(re.match(r"^(\+?61\s?4[0-9]{8}|04[0-9]{8}|0[2378][0-9]{8})$", clean))

def validate_australian_postcode(postcode_str: str) -> bool:
    """Validates Australian 4-digit postcode (0200-9999)."""
    clean = re.sub(r"[^\d]", "", str(postcode_str))
    if len(clean) != 4:
        return False
    num = int(clean)
    return (200 <= num <= 299) or (800 <= num <= 999) or (1000 <= num <= 9999)

def extract_australian_banking_fields(text: str, line_confidences: Optional[Dict[str, float]] = None) -> Dict[str, Any]:
    """Extracts and validates all 60 Australian banking application fields.

    line_confidences (optional): maps a raw OCR'd line of text to the real
    per-engine confidence that produced it (see run_pass_ocr). When supplied,
    the contextual line-scan below uses the actual OCR confidence for that
    line instead of a flat hardcoded constant — this is what the monotonic
    quality gate in process_document_multipass actually needs to mean
    something. When absent (native-PDF/docx/txt text that was never OCR'd),
    a high fixed confidence is used deliberately: that text is exact, not a
    model's guess.
    """
    data: Dict[str, Any] = {field: "" for field in BANK_FIELD_PATTERNS.keys()}
    confidences: Dict[str, float] = {field: 0.0 for field in BANK_FIELD_PATTERNS.keys()}

    lines = text.splitlines()

    # Generic Regex Patterns
    emails = re.findall(r"\b[a-zA-Z0-9_.+-]+@[a-zA-Z0-9-]+\.[a-zA-Z0-9-.]+\b", text)
    phone_matches = list(re.finditer(r"(?<!\d)(?:\+?61\s?|0)[2-478](?:[ -]?[0-9]){8}(?!\d)", text))
    phones = [m.group(0) for m in phone_matches]
    # A date is only a DOB when a DOB/birth label sits right before it: statement, issue and expiry dates
    # in the same document must never be promoted just because they parse as a plausible age.
    dobs = [
        m.groups() for m in re.finditer(r"\b(0[1-9]|[12][0-9]|3[01])[-/.](0[1-9]|1[012])[-/.]((?:19|20)\d\d)\b", text)
        if re.search(r"(?:dob|d\.?o\.?b|birth|born)\W{0,12}$", text[max(0, m.start() - 24):m.start()], re.IGNORECASE)
    ]
    # A 16-digit card number written as 4-4-4-4 groups contains ABN-shaped slices; never read those as ABNs.
    card_spans = [m.span() for m in re.finditer(r"(?<!\d)\d{4}[ -]\d{4}[ -]\d{4}[ -]\d{4}(?!\d)", text)]
    abn_matches = [
        m for m in re.finditer(r"(?<!\d)(\d{2}[ ]?\d{3}[ ]?\d{3}[ ]?\d{3})(?!\d)", text)
        if not _overlaps(m.span(), card_spans)
    ]
    abns = [m.group(1) for m in abn_matches]
    # Spans already owned by a stronger identifier (valid ABN, AU phone): a BSB must not be read out of them
    # (the "824 753" inside ABN "51 824 753 556", the "345 678" inside "0412 345 678").
    claimed_spans = [
        m.span() for m in abn_matches
        if validate_australian_abn(m.group(1))
        or re.search(r"\b(?:abn|a\.b\.n)\b\W{0,3}$", text[max(0, m.start() - 12):m.start()], re.IGNORECASE)
    ]
    claimed_spans += [m.span() for m in phone_matches]
    bsb_matches = [
        m for m in re.finditer(r"(?<!\d)(\d{3}[- ]\d{3})(?!\d)", text)
        if not _overlaps(m.span(), claimed_spans) and not _overlaps(m.span(), card_spans)
    ]
    _bsbs = [m.group(1) for m in bsb_matches]
    _postcodes = re.findall(r"\b(0[2-9]\d{2}|[1-9]\d{3})\b", text)
    currencies = re.findall(r"\$\s?([0-9]{1,3}(?:,[0-9]{3})*(?:\.[0-9]{2})?|\b[0-9]{4,7}\b)", text)

    # NLP PERSON and ORG detection
    if _nlp is not None:
        doc = _nlp(text[:5000])  # limit tokens
        persons = [ent.text for ent in doc.ents if ent.label_ == "PERSON"]
        orgs = [ent.text for ent in doc.ents if ent.label_ == "ORG"]
        if persons:
            p_parts = persons[0].split()
            data["given_names"] = p_parts[0]
            confidences["given_names"] = 0.90
            if len(p_parts) > 1:
                data["family_name"] = " ".join(p_parts[1:])
                confidences["family_name"] = 0.90
        if orgs:
            data["employer_details"] = orgs[0]
            confidences["employer_details"] = 0.85

    # Assign validated primary identifiers
    for abn in abns:
        if validate_australian_abn(abn):
            data["abn"] = abn
            confidences["abn"] = 1.0
            break

    # Anchored ("BSB"/"branch" within 30 chars before) beats unanchored; unanchored stays low-confidence.
    anchored_bsbs = [
        m for m in bsb_matches
        if re.search(r"\b(?:bsb|branch)\b", text[max(0, m.start() - 30):m.start()], re.IGNORECASE)
    ]
    for m in anchored_bsbs + [m for m in bsb_matches if m not in anchored_bsbs]:
        if validate_australian_bsb(m.group(1)):
            data["bsb"] = m.group(1)
            confidences["bsb"] = 0.95 if m in anchored_bsbs else 0.55
            break

    for dob in dobs:
        dob_str = f"{dob[0]}/{dob[1]}/{dob[2]}"
        if validate_australian_dob(dob_str):
            data["date_of_birth"] = dob_str
            confidences["date_of_birth"] = 0.85
            break

    if phones:
        data["mobile_number"] = phones[0]
        confidences["mobile_number"] = 0.95

    if emails:
        data["email_address"] = emails[0]
        confidences["email_address"] = 0.98

    # Fields whose line-scan value gets format-validated before it's allowed
    # to overwrite an existing match. Without this, a bare label match (e.g.
    # "BSB: TBC" or a line containing "date of birth" near unrelated digits)
    # would overwrite an already-validated, correct value purely because its
    # line confidence (0.75-0.95) is higher than the deliberately-lowered
    # unlabeled-sweep confidence above (0.60 BSB / 0.85 DOB) -- garbage text
    # clobbering a real match just by sitting on a higher-confidence line.
    # A genuinely correct label match still passes (it's real data, so it
    # validates) and legitimately overrides the lower unlabeled-sweep value,
    # exactly as intended; only invalid/garbage line-scan text is blocked.
    line_scan_validators = {
        "bsb": validate_australian_bsb,
        "date_of_birth": validate_australian_dob,
        "abn": validate_australian_abn,
        "mobile_number": validate_australian_phone,
        "postcode": validate_australian_postcode,
    }

    # Contextual line scanning for the 60 fields
    for line in lines:
        cleaned_line = line.strip()
        if not cleaned_line:
            continue

        # Real confidence for this line if it came from OCR; otherwise this
        # line is native/exact text (never passed through an OCR engine) so a
        # high fixed confidence is appropriate rather than an OCR guess.
        if line_confidences is None:
            line_conf = 0.95
        else:
            line_conf = line_confidences.get(cleaned_line, 0.75)

        for field, pattern in BANK_FIELD_PATTERNS.items():
            if pattern.search(cleaned_line):
                # Search for values following a colon, dash, or space
                parts = re.split(r"[:\t\-\=]", cleaned_line, maxsplit=1)
                if len(parts) > 1 and len(parts[1].strip()) > 1:
                    val = parts[1].strip()
                    validator = line_scan_validators.get(field)
                    if validator is not None and not validator(val):
                        # A labelled line whose value fails validation is contaminated: stop here so a
                        # later, looser field pattern cannot claim the same garbage value.
                        break
                    if not data[field] or confidences[field] < line_conf:
                        data[field] = val
                        confidences[field] = line_conf
                    # A handful of BANK_FIELD_PATTERNS alternatives overlap
                    # by design (e.g. salary_frequency's bare "annual"
                    # keyword also matches inside "Gross Annual Income:") --
                    # without this break, a single "Label: value" line would
                    # assign the SAME value to every field whose pattern
                    # happens to match somewhere in that line, not just the
                    # one it's actually labelling. One line labels at most
                    # one field; stop scanning further fields once one is
                    # accepted (dict iteration order picks the first,
                    # most-specific match -- gross_annual_income before the
                    # looser salary_frequency, per the example above).
                    break

    # Currency bindings for income/expense fields
    if currencies:
        numeric_vals = []
        for c in currencies:
            try:
                numeric_vals.append(float(c.replace(",", "")))
            except ValueError:
                pass
        numeric_vals.sort(reverse=True)
        if numeric_vals:
            if not data["gross_annual_income"] and numeric_vals[0] > 30000:
                data["gross_annual_income"] = f"${numeric_vals[0]:,.2f}"
                confidences["gross_annual_income"] = 0.88
            if len(numeric_vals) > 1 and not data["net_monthly_income"]:
                data["net_monthly_income"] = f"${numeric_vals[1]:,.2f}"
                confidences["net_monthly_income"] = 0.84

    return {
        "fields": data,
        "confidences": confidences,
        "valid_abn": validate_australian_abn(data["abn"]),
        "valid_bsb": validate_australian_bsb(data["bsb"]),
        "valid_dob": validate_australian_dob(data["date_of_birth"])
    }
