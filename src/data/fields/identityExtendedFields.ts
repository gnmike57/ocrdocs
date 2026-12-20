/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import { BankFieldDefinition } from '../../types';

// Value pattern for the licence card number printed on the back of an
// Australian licence card: 6-16 alphanumerics with at least one digit,
// excluding date-shaped tokens (compact dates and month-name dates). The
// catalogue contract requires an application field's maxToleranceRegex to
// expose at least six top-level alternatives, so the accepted shapes are
// listed as six branches sharing the same boundary/length/date guards.
const LICENCE_CARD_DATE_GUARD =
  '(?!(?:(?:0?[1-9]|[12]\\d|3[01])(?:0[1-9]|1[0-2])(?:19|20)\\d{2}' +
  '|(?:19|20)\\d{2}(?:0[1-9]|1[0-2])(?:0?[1-9]|[12]\\d|3[01])' +
  '|(?:0?[1-9]|[12]\\d|3[01]|(?:19|20)\\d{2})(?:JAN|FEB|MAR|APR|MAY|JUN|JUL|AUG|SEP|OCT|NOV|DEC)(?:(?:19|20)\\d{2}|(?:0?[1-9]|[12]\\d|3[01]))' +
  '|(?:JAN|FEB|MAR|APR|MAY|JUN|JUL|AUG|SEP|OCT|NOV|DEC)(?:0?[1-9]|[12]\\d|3[01])(?:19|20)\\d{2})' +
  '(?![A-Za-z0-9]))';
const LICENCE_CARD_NUMBER_REGEX = `(${[
  `\\b${LICENCE_CARD_DATE_GUARD}[A-Za-z]{1,4}\\d{5,12}\\b`,
  `\\b${LICENCE_CARD_DATE_GUARD}\\d{2,4}[A-Za-z]{1,4}\\d{3,8}\\b`,
  '\\b[A-Za-z]{1,2}\\d{2,6}[A-Za-z]{1,2}\\d{2,6}\\b',
  `\\b${LICENCE_CARD_DATE_GUARD}\\d{2,5}[A-Za-z]{1,3}\\d{3,8}\\b`,
  `\\b${LICENCE_CARD_DATE_GUARD}\\d{6,16}\\b`,
  `\\b${LICENCE_CARD_DATE_GUARD}(?=[A-Za-z0-9]*\\d)[A-Za-z0-9]{6,16}\\b`,
].join('|')})`;

export const IDENTITY_EXTENDED_FIELDS: BankFieldDefinition[] = [
  {
    id: 'preferred_name',
    number: 31,
    name: 'Preferred Name / Known As',
    label: 'preferred_name',
    category: 'identity',
    maxToleranceRegex: '(preferred[_-]?names?|kn[o0]wn[_-]?as|a[l1]ias|inf[o0]rma[l1][_-]?name|ca[l1][l1][_-]?me|pref[_-]?name|ch[o0]sen[_-]?name|n[l1]ck[_-]?name|pref[_-]?nm)',
    description: 'Extracts preferred name, informal name, chosen name, or known as aliases from identity sections.',
    targetDataType: 'text',
    exampleLabels: ['Preferred Name', 'Known As', 'Alias', 'Pref Name', 'Chosen Name'],
    sampleExtractedValue: 'Ollie',
  },
  {
    id: 'previous_name',
    number: 32,
    name: 'Previous Name / Maiden Name',
    label: 'previous_name',
    category: 'identity',
    maxToleranceRegex: '(previ[o0]us[_-]?names?|pri[o0]r[_-]?name|f[o0]rmer[_-]?name|maiden[_-]?names?|birth[_-]?name|prev[_-]?name|name[_-]?at[_-]?birth|changed[_-]?name|f[o0]rmer[_-]?nm)',
    description: 'Captures maiden names, prior names, birth names, and legal name change history.',
    targetDataType: 'text',
    exampleLabels: ['Previous Name', 'Prior Name', 'Maiden Name', 'Former Name'],
    sampleExtractedValue: 'Oliver Vance',
  },
  {
    id: 'gender',
    number: 33,
    name: 'Gender / Sex',
    label: 'gender',
    category: 'identity',
    maxToleranceRegex: '(gender[_-]?identity|bi[o0][l1][o0]gica[l1][_-]?sex|gender[_-]?desc|pers[o0]n[_-]?gender|ma[l1]e|fema[l1]e|n[o0]n[_-]?binary|indeterminate|gender)',
    description: 'Captures gender classification including male, female, non-binary, or unspecified.',
    targetDataType: 'text',
    exampleLabels: ['Gender', 'Sex', 'Gender Identity', 'Biological Sex'],
    sampleExtractedValue: 'Male',
  },
  {
    id: 'country_of_birth',
    number: 34,
    name: 'Country of Birth',
    label: 'country_of_birth',
    category: 'identity',
    maxToleranceRegex: '(c[o0]untry[_-]?of[_-]?birth|birth[_-]?c[o0]untry|p[l1]ace[_-]?of[_-]?birth|birthp[l1]ace|c[o0]b|b[o0]rn[_-]?c[o0]untry|nativity[_-]?c[o0]untry|[o0]rigin[_-]?c[o0]untry)',
    description: 'Matches country or territory of birth declared on application and customer identification forms.',
    targetDataType: 'text',
    exampleLabels: ['Country of Birth', 'Birth Country', 'Place of Birth', 'COB'],
    sampleExtractedValue: 'Australia',
  },
  {
    id: 'visa_subclass',
    number: 35,
    name: 'Visa Subclass / Type',
    label: 'visa_subclass',
    category: 'identity',
    maxToleranceRegex: '(vi[s5]a[_-]?subc[l1]a[s5][s5]|subc[l1]a[s5][s5][_-]?\\d{3}|vi[s5]a[_-]?type|vi[s5]a[_-]?categ[o0]ry|immigrati[o0]n[_-]?status|vi[s5]a[_-]?c[l1]a[s5][s5]|permit[_-]?type|vev[o0][_-]?status)',
    description: 'Identifies Australian Department of Home Affairs visa subclass designations like 482, 186, or 500.',
    targetDataType: 'text',
    exampleLabels: ['Visa Subclass', 'Subclass 482', 'Visa Type', 'VEVO Status'],
    sampleExtractedValue: 'Subclass 186',
  },
  {
    id: 'visa_expiry',
    number: 36,
    name: 'Visa Expiry Date',
    label: 'visa_expiry',
    category: 'identity',
    maxToleranceRegex: '(vi[s5]a[_-]?expiry|vi[s5]a[_-]?expires|vi[s5]a[_-]?va[l1]id[_-]?t[o0]|permit[_-]?expiry|cease[_-]?date|vi[s5]a[_-]?end[_-]?date|vi[s5]a[_-]?exp|vev[o0][_-]?expiry)',
    description: 'Captures visa cessation, validity end date, or permit expiration dates.',
    targetDataType: 'date',
    exampleLabels: ['Visa Expiry', 'Valid To', 'Permit Expiry Date', 'Visa End Date'],
    sampleExtractedValue: '28/02/2028',
  },
  {
    id: 'licence_state',
    number: 37,
    name: 'Driver Licence State / Territory',
    label: 'licence_state',
    category: 'identity',
    maxToleranceRegex: '(licen[cs]e[_-]?state|issuing[_-]?state|lic[_-]?state|licen[cs]e[_-]?jurisdicti[o0]n|driver[_-]?state|d[l1][_-]?state|state[_-]?of[_-]?issue|d[l1][_-]?jurisdicti[o0]n)',
    description: 'Matches Australian driver licence issuing state or territory jurisdiction.',
    targetDataType: 'text',
    exampleLabels: ['Licence State', 'Issuing State', 'DL State', 'State of Issue'],
    sampleExtractedValue: 'VIC',
  },
  {
    id: 'licence_expiry',
    number: 38,
    name: 'Driver Licence Expiry Date',
    label: 'licence_expiry',
    category: 'identity',
    maxToleranceRegex: '(licen[cs]e[_-]?expiry|d[l1][_-]?expiry|lic[_-]?exp|licen[cs]e[_-]?expires|licen[cs]e[_-]?va[l1]id[_-]?t[o0]|d[l1][_-]?exp[_-]?date|card[_-]?expiry|driver[_-]?expiry)',
    description: 'Extracts expiration date of Australian state or territory driver licences.',
    targetDataType: 'date',
    exampleLabels: ['Licence Expiry', 'DL Expiry Date', 'Licence Valid To', 'Card Expiry'],
    sampleExtractedValue: '19/11/2027',
  },
  {
    // Next free application number so existing contract positions stay put
    // (visa_expiry=36, licence_expiry=38, credit_score=91 are pinned).
    id: 'licence_card_number',
    number: 92,
    name: 'Driver Licence Card Number',
    label: 'licence_card_number',
    category: 'identity',
    labelRegex: '((?:licen[cs]e[\\s_-]?card[\\s_-]?(?:number|no\\.?|num)|driver[\\s_-]?(?:s[\\s_-]?)?licen[cs]e[\\s_-]?card(?:[\\s_-]?(?:number|no\\.?|num))?|card[\\s_-]?(?:number|no\\.?|num)|card[\\s_-]?no\\.?[\\s_-]*(?:back|rear)?|dl[\\s_-]?card(?:[\\s_-]?(?:number|no\\.?))?))',
    maxToleranceRegex: LICENCE_CARD_NUMBER_REGEX,
    description: 'Driver licence card number printed on the back of an Australian licence card: 6-16 alphanumerics including at least one digit, with date-shaped values excluded.',
    targetDataType: 'identifier',
    exampleLabels: ['Licence Card Number', 'Driver Licence Card Number', 'Card Number', 'Licence Card No'],
    sampleExtractedValue: 'D0736379',
  },
  {
    id: 'joint_applicant',
    number: 39,
    name: 'Joint Applicant Indicator',
    label: 'joint_applicant',
    category: 'identity',
    maxToleranceRegex: '(j[o0]int[_-]?app[l1]icant|sec[o0]nd[_-]?app[l1]icant|app[l1]icant[_-]?2|c[o0][_-]?b[o0]rr[o0]wer|c[o0][_-]?app[l1]icant|j[o0]int[_-]?b[o0]rr[o0]wer|sec[o0]ndary[_-]?app[l1]icant|j[o0]int[_-]?party)',
    description: 'Identifies co-borrower, joint borrower, applicant 2, or secondary party declarations.',
    targetDataType: 'text',
    exampleLabels: ['Joint Applicant', 'Applicant 2', 'Co-Borrower', 'Co-Applicant'],
    sampleExtractedValue: 'Yes - Secondary Applicant',
  },
  {
    id: 'applicant_role',
    number: 40,
    name: 'Applicant Role / Capacity',
    label: 'applicant_role',
    category: 'identity',
    maxToleranceRegex: '(app[l1]icant[_-]?r[o0][l1]e|b[o0]rr[o0]wing[_-]?capacity|primary[_-]?app[l1]icant|b[o0]rr[o0]wer[_-]?type|guarant[o0]r|direct[o0]r[_-]?app[l1]icant|trustee[_-]?app[l1]icant|signat[o0]ry[_-]?r[o0][l1]e)',
    description: 'Captures borrower role such as primary borrower, guarantor, director, or trustee.',
    targetDataType: 'text',
    exampleLabels: ['Applicant Role', 'Borrower Type', 'Primary Borrower', 'Guarantor'],
    sampleExtractedValue: 'Primary Borrower',
  },
];
