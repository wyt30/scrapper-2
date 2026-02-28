#!/usr/bin/env node

/**
 * A*STAR Investigator Scraper (test-limited version)
 *
 * Requirements implemented:
 * - Scrapes the provided listing pages.
 * - Processes only the first 2 valid investigator profile links per listing page.
 * - Extracts structured data from profile pages.
 * - Deduplicates investigators by exact full-name match.
 * - Merges job titles for duplicates and keeps first non-"N.A." for other fields.
 * - Exports final data to CSV using csv-writer.
 * - Logs progress messages as requested.
 * - Uses optional LLM summarization (strictly from page text) when OPENAI_API_KEY is provided.
 */

const axios = require('axios');
const cheerio = require('cheerio');
const { createObjectCsvWriter } = require('csv-writer');

// Listing pages to process.
const LISTING_URLS = [
  'https://www.a-star.edu.sg/sign/people',
  'https://www.a-star.edu.sg/asrl/principal-investigators',
  'https://www.a-star.edu.sg/idlabs/people/Investigators',
  'https://www.a-star.edu.sg/idlabs/people/programme-leads',
  'https://www.a-star.edu.sg/idlabs/people/scientists',
  'https://www.a-star.edu.sg/idlabs/people/adjunct-investigators',
];

// Generic link text to avoid when collecting profile URLs from listing pages.
const GENERIC_TEXTS = new Set([
  'about',
  'people',
  'scientists',
  'investigators',
  'programme leads',
  'program leads',
  'programmes',
  'research',
  'publications',
  'contact',
  'home',
  'news',
  'events',
  'careers',
  'read more',
  'learn more',
  'view profile',
  'profile',
]);

// Browser-like headers to reduce blocking.
const HTTP_HEADERS = {
  'User-Agent':
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
  Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
};

/**
 * Fetch URL and return cheerio root.
 */
async function fetchPage(url) {
  const response = await axios.get(url, {
    headers: HTTP_HEADERS,
    timeout: 30000,
    maxRedirects: 5,
  });
  return cheerio.load(response.data);
}

/**
 * Normalize text for consistent comparisons.
 */
function normalizeText(text) {
  return (text || '').replace(/\s+/g, ' ').trim();
}

/**
 * Convert potentially relative URL to absolute.
 */
function toAbsoluteUrl(href, baseUrl) {
  try {
    return new URL(href, baseUrl).toString();
  } catch {
    return null;
  }
}

/**
 * Basic name-likeness check: at least two words, mostly letters.
 */
function looksLikePersonName(text) {
  if (!text) return false;
  const cleaned = normalizeText(text).replace(/[,|]/g, ' ');
  const words = cleaned.split(/\s+/).filter(Boolean);
  if (words.length < 2 || words.length > 6) return false;
  const alphaWords = words.filter((w) => /[A-Za-z]/.test(w));
  return alphaWords.length >= 2;
}

/**
 * Check if text is mostly uppercase letters (for menu/category labels).
 */
function isMostlyUppercase(text) {
  const letters = (text || '').replace(/[^A-Za-z]/g, '');
  if (!letters) return false;
  const upper = letters.replace(/[^A-Z]/g, '').length;
  return upper / letters.length > 0.8;
}

/**
 * Decide if a listing-page link candidate appears to be an investigator profile link.
 */
function isValidProfileLink($, el, baseUrl) {
  const $el = $(el);
  const href = $el.attr('href');
  if (!href) return false;

  const url = toAbsoluteUrl(href, baseUrl);
  if (!url) return false;

  // Ignore non-http links and obvious non-profile anchors.
  if (!/^https?:\/\//i.test(url)) return false;
  if (url.includes('#')) return false;

  const text = normalizeText($el.text());
  const textLower = text.toLowerCase();

  // Skip generic or nav-like text.
  if (!text) return false;
  if (GENERIC_TEXTS.has(textLower)) return false;
  if (isMostlyUppercase(text)) return false;

  // Name-like anchor text is preferred.
  const hasNameLikeText = looksLikePersonName(text);

  // Look for profile image in nearby DOM context.
  const hasImageNearby =
    $el.find('img').length > 0 ||
    $el.parent().find('img').length > 0 ||
    $el.closest('article, li, .card, .person, .profile, .item, .team-member').find('img').length > 0;

  // Require both a likely name and image context to reduce menu/category links.
  return hasNameLikeText && hasImageNearby;
}

/**
 * Extract up to 2 valid investigator profile URLs from a listing page.
 */
async function extractProfileUrls(listingUrl) {
  const $ = await fetchPage(listingUrl);
  const seen = new Set();
  const valid = [];

  $('a[href]').each((_, el) => {
    if (valid.length >= 2) return;

    if (!isValidProfileLink($, el, listingUrl)) return;

    const href = $(el).attr('href');
    const abs = toAbsoluteUrl(href, listingUrl);
    if (!abs) return;

    // Keep only same-site profile links.
    if (!abs.includes('a-star.edu.sg')) return;

    // Avoid obvious listing/index pages.
    if (/\/people\/?$/i.test(abs)) return;

    if (!seen.has(abs)) {
      seen.add(abs);
      valid.push(abs);
    }
  });

  return valid.slice(0, 2);
}

/**
 * Infer affiliation strictly from listing page URL.
 */
function inferAffiliation(listingUrl) {
  if (listingUrl.includes('/sign/')) return 'Singapore Immunology Network (SIgN)';
  if (listingUrl.includes('/asrl/')) return 'A*STAR Skin Research Labs (ASRL)';
  if (listingUrl.includes('/idlabs/')) return 'Infectious Diseases Labs (ID Labs)';
  return 'N.A.';
}

/**
 * Infer organization from listing page URL.
 */
function inferOrganization(listingUrl) {
  if (listingUrl.includes('adjunct-investigators')) return 'Adjunct: A*STAR';
  return 'A*STAR';
}

/**
 * Split full name into given and family name.
 */
function splitName(fullName) {
  const words = normalizeText(fullName).split(/\s+/).filter(Boolean);
  if (words.length === 0) return { givenName: 'N.A.', familyName: 'N.A.' };
  if (words.length === 1) return { givenName: words[0], familyName: 'N.A.' };
  return {
    givenName: words.slice(0, -1).join(' '),
    familyName: words[words.length - 1],
  };
}

/**
 * Collect candidate text blocks related to research interest/focus/publications.
 */
function extractResearchRawText($) {
  const candidates = [];

  $('h1, h2, h3, h4, strong, b, p, li, div, section').each((_, el) => {
    const text = normalizeText($(el).text());
    if (!text) return;
    const lower = text.toLowerCase();

    // Prefer explicitly labeled research-related blocks only.
    if (
      lower.includes('research interest') ||
      lower.includes('research focus') ||
      lower.includes('research area') ||
      lower.includes('research profile') ||
      lower.includes('publication')
    ) {
      candidates.push(text);
    }
  });

  // De-duplicate while preserving order.
  return [...new Set(candidates)].join(' ');
}

/**
 * Summarize research text to one sentence using OpenAI if available.
 * Falls back to a strict extractive one-sentence summary from page text.
 */
async function summarizeResearchOneSentence(rawText) {
  const text = normalizeText(rawText);
  if (!text) return 'N.A.';

  const apiKey = process.env.OPENAI_API_KEY;
  if (apiKey) {
    try {
      const prompt = [
        'Summarize the following profile research content in exactly one factual sentence.',
        'Use only the provided text. Do not infer or add external facts.',
        'If insufficient information exists, return exactly "N.A.".',
        '',
        `Text: ${text}`,
      ].join('\n');

      const response = await axios.post(
        'https://api.openai.com/v1/responses',
        {
          model: process.env.OPENAI_MODEL || 'gpt-4.1-mini',
          input: prompt,
          temperature: 0,
        },
        {
          headers: {
            Authorization: `Bearer ${apiKey}`,
            'Content-Type': 'application/json',
          },
          timeout: 30000,
        }
      );

      const outputText = normalizeText(response.data?.output_text || '');
      return outputText || 'N.A.';
    } catch {
      // Fall through to strict extractive fallback.
    }
  }

  // Extractive fallback: first sentence-like segment from explicit research text.
  const sentence = text.split(/(?<=[.!?])\s+/)[0];
  return sentence ? normalizeText(sentence) : 'N.A.';
}

/**
 * Extract possible job titles by looking for title/position/role labels and heading adjacencies.
 */
function extractJobTitles($) {
  const titles = new Set();

  // Meta/title-like lines.
  $('p, div, li, span, h2, h3, h4').each((_, el) => {
    const text = normalizeText($(el).text());
    if (!text) return;
    const lower = text.toLowerCase();

    if (
      lower.startsWith('title:') ||
      lower.startsWith('position:') ||
      lower.startsWith('role:') ||
      /\b(principal investigator|senior scientist|scientist|programme lead|program lead|professor|associate professor|assistant professor|group leader|director|head)\b/i.test(text)
    ) {
      titles.add(text.replace(/^(title|position|role)\s*:\s*/i, '').trim());
    }
  });

  return [...titles].filter(Boolean);
}

/**
 * Extract first matching URL by predicate from all anchors on page.
 */
function extractLinkByPredicate($, predicate) {
  let result = null;
  $('a[href]').each((_, el) => {
    if (result) return;
    const href = normalizeText($(el).attr('href'));
    if (!href) return;
    if (predicate(href)) {
      result = href;
    }
  });
  return result || 'N.A.';
}

/**
 * Extract profile data from investigator page.
 */
async function extractProfileData(profileUrl, listingUrl) {
  const $ = await fetchPage(profileUrl);

  const fullName =
    normalizeText($('h1').first().text()) ||
    normalizeText($('meta[property="og:title"]').attr('content')) ||
    normalizeText($('title').text()).split('|')[0].trim() ||
    'N.A.';

  const emailMatch = $('body')
    .text()
    .match(/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi);
  const email = emailMatch && emailMatch.length > 0 ? emailMatch[0] : 'N.A.';

  const titles = extractJobTitles($);
  const jobTitle = titles.length ? titles.join('; ') : 'N.A.';

  const linkedIn = extractLinkByPredicate($, (href) => /linkedin\.com/i.test(href));

  const labWeb = extractLinkByPredicate($, (href) => {
    if (!/^https?:\/\//i.test(href)) return false;
    if (/linkedin\.com/i.test(href)) return false;
    if (/mailto:/i.test(href)) return false;
    return /lab|laboratory|group|research/i.test(href);
  });

  const researchRaw = extractResearchRawText($);
  const researchInterest = await summarizeResearchOneSentence(researchRaw);

  return {
    fullName: fullName || 'N.A.',
    workEmail: email || 'N.A.',
    sourceUrl: profileUrl,
    jobTitle,
    linkedIn,
    labWeb,
    researchInterest,
    affiliation: inferAffiliation(listingUrl),
    organization: inferOrganization(listingUrl),
  };
}

/**
 * Merge duplicate investigators by exact full name.
 */
function mergeDuplicate(existing, incoming) {
  // Merge job titles as a unique semicolon-separated set.
  const existingTitles = existing.jobTitle === 'N.A.' ? [] : existing.jobTitle.split(';').map((t) => normalizeText(t));
  const incomingTitles = incoming.jobTitle === 'N.A.' ? [] : incoming.jobTitle.split(';').map((t) => normalizeText(t));
  const mergedTitles = [...new Set([...existingTitles, ...incomingTitles].filter(Boolean))];

  return {
    ...existing,
    jobTitle: mergedTitles.length ? mergedTitles.join('; ') : 'N.A.',
    workEmail: existing.workEmail !== 'N.A.' ? existing.workEmail : incoming.workEmail,
    sourceUrl: existing.sourceUrl !== 'N.A.' ? existing.sourceUrl : incoming.sourceUrl,
    linkedIn: existing.linkedIn !== 'N.A.' ? existing.linkedIn : incoming.linkedIn,
    labWeb: existing.labWeb !== 'N.A.' ? existing.labWeb : incoming.labWeb,
    researchInterest:
      existing.researchInterest !== 'N.A.' ? existing.researchInterest : incoming.researchInterest,
    affiliation: existing.affiliation !== 'N.A.' ? existing.affiliation : incoming.affiliation,
    organization: existing.organization !== 'N.A.' ? existing.organization : incoming.organization,
  };
}

/**
 * Write records to CSV.
 */
async function writeCsv(records, outputPath) {
  const writer = createObjectCsvWriter({
    path: outputPath,
    header: [
      { id: 'givenName', title: 'Given name' },
      { id: 'familyName', title: 'Family name' },
      { id: 'jobTitle', title: 'Job title' },
      { id: 'workEmail', title: 'Work email' },
      { id: 'sourceUrl', title: 'Source of information (URL)' },
      { id: 'researchInterest', title: 'Research interest' },
      { id: 'linkedIn', title: 'LinkedIn Profile' },
      { id: 'labWeb', title: 'Lab webpage' },
      { id: 'affiliation', title: 'Affiliation' },
      { id: 'organization', title: 'Organization' },
    ],
  });

  await writer.writeRecords(records);
}

/**
 * Main flow.
 */
async function main() {
  const investigatorMap = new Map();
  let processedCount = 0;

  for (const listingUrl of LISTING_URLS) {
    console.log(`Processing listing page: ${listingUrl}`);

    try {
      const profileUrls = await extractProfileUrls(listingUrl);

      for (const profileUrl of profileUrls) {
        try {
          const data = await extractProfileData(profileUrl, listingUrl);
          const fullName = normalizeText(data.fullName) || 'N.A.';

          if (investigatorMap.has(fullName)) {
            const merged = mergeDuplicate(investigatorMap.get(fullName), data);
            investigatorMap.set(fullName, merged);
          } else {
            investigatorMap.set(fullName, data);
          }

          processedCount += 1;
          console.log(`Processed: ${fullName}`);
        } catch (error) {
          console.log(`Error processing ${profileUrl}: ${error.message}`);
        }
      }
    } catch (error) {
      console.log(`Error processing ${listingUrl}: ${error.message}`);
    }
  }

  const finalRows = [...investigatorMap.values()].map((item) => {
    const { givenName, familyName } = splitName(item.fullName);
    return {
      givenName,
      familyName,
      jobTitle: item.jobTitle || 'N.A.',
      workEmail: item.workEmail || 'N.A.',
      sourceUrl: item.sourceUrl || 'N.A.',
      researchInterest: item.researchInterest || 'N.A.',
      linkedIn: item.linkedIn || 'N.A.',
      labWeb: item.labWeb || 'N.A.',
      affiliation: item.affiliation || 'N.A.',
      organization: item.organization || 'N.A.',
    };
  });

  await writeCsv(finalRows, 'investigators.csv');

  console.log(`Completed. Total investigators processed: ${processedCount}`);
}

main().catch((error) => {
  console.error(`Error processing script: ${error.message}`);
  process.exit(1);
});
