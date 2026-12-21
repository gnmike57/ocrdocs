"""Tests for the broker-details purge (male Wang fingerprint)."""
from __future__ import annotations

import sys
from pathlib import Path


REPO = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(REPO / "scripts"))

from purge_broker_details import (  # noqa: E402
    is_broker_address_component,
    is_broker_own_page,
    is_broker_row,
    is_fragment_row,
    parse_dob,
)


def test_dob_parser_handles_corpus_shapes():
    assert parse_dob("23/12/1989") == (23, 12, 1989)
    assert parse_dob("23-12-1989") == (23, 12, 1989)
    assert parse_dob("1989-12-23") == (23, 12, 1989)
    assert parse_dob("23 December 1989") == (23, 12, 1989)
    assert parse_dob("23 Dec 1989") == (23, 12, 1989)
    assert parse_dob("11th Nov 1986") is None or parse_dob("11 Nov 1986") == (11, 11, 1986)


def test_broker_rows_by_field():
    assert is_broker_row("Email Address", "george@australianpremierfinancegroup.com.au") is True
    assert is_broker_row("Email Address", "zhongjiewang.george@gmail.com") is True
    assert is_broker_row("Email Address", "ZHONGJIEWANG.George@Gmail.com") is True
    assert is_broker_row("Residential Address", "2 Aylesbury Way, Warrandyte VIC 3113") is True
    assert is_broker_row("Residential Address", "2 AYLESBURY WAY WARRANDYTE VIC 3113") is True
    assert is_broker_row("Residential Address", "2 Aylesbury Way, WARRANTYTE VIC 3113") is True
    assert is_broker_row("Postal / Mailing Address", "2 AYLESBURY WAY, WARRANDYTE VIC 3122") is True
    assert is_broker_row("Employer / Workplace Address", "2 Aylesbury Way, Warrandyte, VIC, Australia, 311") is True
    # The street component alone is unambiguous.
    assert is_broker_row("Street Name and Type", "AYLESBURY WAY") is True
    # The Roxburgh Park address is a DIFFERENT address (an applicant's), not the broker's.
    assert is_broker_row("Residential Address", "2 AYLESBURY WAY ROXBURGH PARK VIC 3064") is False
    assert is_broker_row("Mobile Phone Number", "0425918838") is True
    assert is_broker_row("Mobile Phone Number", "+61 425 918 838") is True
    assert is_broker_row("Australian Business Number (ABN)", "12 004 044 937") is True
    assert is_broker_row("Australian Business Number (ABN)", "72068153926") is False
    assert is_broker_row("Given Names / First Name", "ZHONGJIE") is True
    assert is_broker_row("Given Names / First Name", "Zhongjie George") is True
    assert is_broker_row("Given Names / First Name", "QINGYUN") is False
    # The broker's broking firm / trading name in another applicant's work fields.
    assert is_broker_row("Employer / Company Name", "Australian Premier Finance Group") is True
    assert is_broker_row("Business Structure / Entity Type", "T/as AUSTRALIAN PREMIER") is True
    assert is_broker_row("Employer / Company Name", "employee at australianpremierfinancegroup.com.au") is True
    assert is_broker_row("Employer / Company Name", "Premier Group Pty Ltd") is False
    assert is_broker_row("Occupation / Industry", "Chartered Accountant") is False


def test_fragment_rows():
    assert is_fragment_row("Marital / Relationship Status", "Term Loan payment") is True
    assert is_fragment_row("Employment Status / Type", "for more details.") is True
    assert is_fragment_row("Occupation / Industry", "body, tribunal, court or otherwise in connection") is True
    assert is_fragment_row("Employer / Company Name", "providing online verification of your identity") is True
    assert is_fragment_row("Business Structure / Entity Type", "NAB 0.715% 0.385% $10,725.00 $481.25") is True
    assert is_fragment_row("Visa Expiry Date", "P 20 Apr 2021 BNPL - Facility") is True
    assert is_fragment_row("Employment Start / Commencement Date", "Latest cease date") is True
    # A genuine value is never a fragment.
    assert is_fragment_row("Occupation / Industry", "CHARTERED ACCOUNTANT - CA 483921") is False
    assert is_fragment_row("Marital / Relationship Status", "Married") is False


def test_broker_address_component_helpers():
    assert is_broker_address_component("Street Number", "2") is True
    assert is_broker_address_component("Street Number", "12") is False
    assert is_broker_address_component("Suburb / Locality", "WARRANDYTE") is True
    assert is_broker_address_component("Suburb / Locality", "WARRANTYTE") is True
    assert is_broker_address_component("Suburb / Locality", "HAWTHORN") is False
    assert is_broker_address_component("Australian Postcode", "3113") is True
    assert is_broker_address_component("Australian Postcode", "3122") is True
    assert is_broker_address_component("Australian Postcode", "3000") is False
    assert is_broker_address_component("State / Territory Code", "VIC") is True
    assert is_broker_address_component("State / Territory Code", "V I C") is True
    assert is_broker_address_component("State / Territory Code", "NSW") is False
    # Street Name is already handled by is_broker_row, not the component helper.
    assert is_broker_address_component("Street Name and Type", "AYLESBURY WAY") is False


def test_fragment_rows_html_and_email():
    assert is_fragment_row("Asset Holdings & Net Worth", "value</td>") is True
    assert is_fragment_row("Monthly Living Expenses (HEM)", "<b>amount</b>") is True
    assert is_fragment_row("Email Address", "not-an-email") is True
    assert is_fragment_row("Email Address", "fixture@example.com") is False
    assert is_fragment_row("Residency / Citizenship Status", "Australian citizen www.example.com") is True
    assert is_fragment_row("Email Address", "www.example.com") is True


def test_broker_own_pages_are_kept():
    assert is_broker_own_page("ZHONGJIE", "WANG", "23/12/1989") is True
    assert is_broker_own_page("Zhongjie George", "Wang", "23 December 1989") is True
    # An alias page (different DOB) is NOT his real page: its broker rows purge.
    assert is_broker_own_page("Zhongjie", "Wang", "28-06-1984") is False
    # Another applicant named Wang (different given/DOB) is not the broker.
    assert is_broker_own_page("Weijuan", "Wang", "23/12/1989") is False
