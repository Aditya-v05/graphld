# Observed provider shapes

Recorded from live probes on 2026-07-31 via `scripts/probe-apollo.ts` and
`scripts/probe-harvest.ts`. Raw responses in `fixtures/raw/` (gitignored — they
contain real profile data).

Everything below is **confirmed**, not assumed. Where a field the code expected does
not exist, that is stated rather than left blank.

---

## Apollo — `POST /api/v1/mixed_people/search` (app session)

Probe: `apollo.io`, 3 of 813 people.

Top-level keys: `breadcrumbs, partial_results_only, has_join,
disable_eu_prospecting, partial_results_limit, pagination, model_ids,
num_fetch_result, derived_params, scores, contacts, people`

People live under **`people`**. `pagination` = `{ page, per_page, total_entries,
total_pages }`.

| What we need | Confirmed path | Note |
|---|---|---|
| name | `name`, plus `first_name` / `last_name` | |
| title | `title` | also `headline` |
| profile url | `linkedin_url` | **`http://`, no `https://`, with `www.`** — and see truncation below |
| company name | `organization.name` | **person-level `organization_name` was `null`** |
| company domain | `organization.domain` | under `organization`, not `account` |
| company LinkedIn page | `organization.linkedin_url` | e.g. `http://www.linkedin.com/company/apolloio` |
| headcount | `organization.estimated_num_employees` | |
| city / state / country | `city`, `state`, `country` | flat, person-level |
| department | **ABSENT** | not returned despite being requested in `APOLLO_FIELDS` |
| seniority | **ABSENT** | same |

**Two findings that change behaviour:**

1. **`pagination.total_entries` was 813.** A roster fetch returns one page. Indexing
   only page 1 would silently cover a fraction of any real company.
2. **`linkedin_url` can be truncated.** The probe returned
   `.../in/leah-kepping-hajizade` for a person named *Hajizadeh*; feeding that to
   HarvestAPI produced a 404. Per-profile enrichment failures must be tolerated
   rather than failing the batch.

The absent department and seniority fields mean Apollo's coarse priors never fire.
Harmless — seniority comes from title inference — but the prior-merging code is
currently dead.

---

## HarvestAPI `linkedin-profile-scraper` (Apify actor)

**Actor input is validated against an exact allow-list.** `profileScraperMode` must
be either `Profile details no email ($4 per 1k)` or
`Profile details + email search ($10 per 1k)`. Anything else returns HTTP 400 naming
both. We use the no-email tier: graphld never reads an email, so the other buys a
field we deliberately exclude at 2.5x the price.

Input: `{ queries: [profileUrl, …], profileScraperMode: <one of the above> }`.

**Two response envelopes, and they differ:**

- **Success** — profile fields at the **top level**, no wrapper.
- **Failure** — `{ element: null, status: 404, error: 'Profile not found', query,
  originalQuery, retries, requestId, entityId }`. Items like this must be skipped;
  they carry no identity fields at all.

Top-level keys on success: `id, publicIdentifier, linkedinUrl, firstName, lastName,
emails, headline, websites, openToWork, hiring, premium, influencer, memorialized,
creator, location, objectUrn, registeredAt, topSkills, connectionsCount,
followerCount, verified, about, currentPosition, profileTopEducation,
profileActions, profilePicture, coverPicture, photo, profileLocales, primaryLocale,
multiLocaleHeadline, services, experience, education, certifications, projects,
volunteering, receivedRecommendations, skills, publications, courses, patents,
honorsAndAwards, languages, organizations, causes, featured, composeOptionType,
moreProfiles, interests, originalQuery`

| What we need | Confirmed path | Note |
|---|---|---|
| stable id | `id` | also `objectUrn` |
| slug | `publicIdentifier` | |
| profile url | `linkedinUrl` | |
| name | `firstName` + `lastName` | **no `name` or `fullName` field** |
| positions | `experience[]` | |
| position title | `experience[].position` | |
| company name | `experience[].companyName` | |
| company LinkedIn page | `experience[].companyLinkedinUrl` | |
| company stable id | `experience[].companyId` | LinkedIn numeric id, e.g. `"8736"` |
| company slug | `experience[].companyUniversalName` | e.g. `"gates-foundation"` |
| company domain | **ABSENT** | confirms the need for `pipeline/entity-bridge.ts` |
| position dates | `experience[].startDate`, `.endDate` | see date shape below |
| position location | `experience[].location` | was `null` on the probe |
| description | `experience[].description` | |
| education | `education[]` | |
| school | `education[].schoolName`, `.schoolId`, `.schoolLinkedinUrl` | |
| degree / field | `education[].degree`, `.fieldOfStudy` | both `null` on the probe |
| education dates | `education[].startDate`, `.endDate`, `.period` | `period` = `"1973 - 1975"` |
| profile location | `location.parsed.{city,state,country,countryCode}` | **nested under `parsed`**; also `location.linkedinText` |

### The date shape, which is the important one

```json
"startDate": { "month": "May", "year": 2022, "text": "May 2022" }
"endDate":   { "month": "Aug", "year": 2023, "text": "Aug 2023" }
"endDate":   { "text": "Present" }
"startDate": { "year": 2000, "text": "2000" }
```

**`month` is the English month *name*, not a number.** The first profile probed
happened to carry year-only dates, so this field was never observed and
`parseEndpoint` accepted only `typeof month === 'number'` — silently discarding
every month in the corpus.

The damage was much worse than lost precision, because `overlapMonths`
deliberately resolves a year-only interval to its *shortest* possible span (a
December start, a January end) so ambiguity can never inflate an overlap. Two
year-only endpoints therefore collapse a full year to one month. Measured on the
real pair: Mohan Sundar's `May 2022 – Aug 2023` at Layerup became `2022 – 2023`,
which overlapped Arnav Bathla's tenure by **1 month instead of 15**, and picked
up two year-only confidence penalties on top. The path scored **0.28**; with the
month parsed it scores **0.92**.

The lesson is the recurring one in this file: a shape confirmed from one probe
is confirmed only for the fields that probe happened to populate.

An ongoing role is an object **with no `year` at all**, carrying only
`text: "Present"`. `parseEndpoint` originally returned `unknown` for a year-less
object, which would have meant no affiliation was ever recognised as `current` —
silently disabling `findOngoingAffiliation`, the present-day colleague edge, and with
it every two-hop path. Fixed by falling through to the string parser when `year` is
absent and `text` is present.

### Section fill rates

`patents`, `publications`, `projects`, `volunteering`, `receivedRecommendations`,
`organizations`, `certifications` were **all empty arrays** — on a heavily-populated
public profile. Treat them as genuine bonuses, never as pillars.

---

## Consequent code changes

| Change | Where | Status |
|---|---|---|
| `profileScraperMode` allow-list value | `src/providers/harvest.ts` | done |
| `{ text: 'Present' }` → current endpoint | `src/normalize/dates.ts` | done |
| Load `.env` at CLI startup | `src/cli/main.ts` | done |
| Top-level TOML keys before tables | `config/app.toml` | done |
| Skip `status`/`error` failure items | `src/normalize/harvest.ts` | done |
| Named month in the structured date object | `src/normalize/dates.ts` | done |
| Whole-roster enrichment under `small_company_max` | `src/pipeline/lookup.ts` | done |
| Profile location from `location.parsed` | n/a | moot — the location factor was dropped from scoring |
| Prefer `companyUniversalName` / `companyId` for entity identity | `src/normalize/harvest.ts` | pending |
| Paginate the Apollo roster | `src/providers/apollo.ts`, `src/pipeline/index-company.ts`, `src/pipeline/lookup.ts` | done |
| Derive domain and company url from a profile | `src/pipeline/resolve-company.ts` | done |

---

## HarvestAPI `linkedin-company-employees` (Apify actor)

Input: `{ companies: [companyUrlOrDomain], maxItems }`.

**It returns full profiles, not roster stubs.** Each item carries the complete
`experience[]` and `education[]` history, identical in shape to the
profile-scraper output above. Measured live: Arnav Bathla 9 positions / 3
education, Jamsheed Mistri 14 / 2, Sean Dalton 43 / 3 — every one of 20 Huntd and
10 Layerup employees came back complete.

That makes the separate per-profile enrichment tier redundant below some
headcount: one actor run supplies discovery *and* history. `chooseEnrichment` in
`src/pipeline/lookup.ts` gates on `pruning.small_company_max`.

**Coverage against Apollo, same companies, same day:**

| Company | Apollo | HarvestAPI |
|---|---|---|
| Huntd | 1 | 20 |
| Layerup | 5 | 10 |

Apollo's roster is therefore not a reliable basis for the target-presence check
at this size — it did not contain the target in the Huntd case at all. Hence the
check runs after the merge on the whole-roster path.

**Partial dates are normal here.** Of 10 Layerup employees, 6 had positions with
`startDate: undefined` and `endDate: undefined`. This is the untimed case the
interval model handles explicitly: no known start and no known end means
`months = 0` and `gap = null`, never an assumed window.

### Company slug resolution

`company/itshuntd` — guessed from the product name — produced a **failed actor
run**. `company/huntd`, taken from the slug on an employee's own profile,
returned 20 employees. And Apollo's company-name search for "Huntd" returned
**"Huntd Recruit"** (huntdrecruit.au, an Australian recruiting firm) — the wrong
company entirely. Huntd's real domain is `gethuntd.com`, which neither the name
search nor the profile slug produced.

Three independent confirmations that a company slug must be taken from a profile
that actually links to it, never guessed from a name, and that a name-only Apollo
match has to be surfaced as low confidence rather than trusted.

**Apollo's company-name search can miss a major company entirely.** Searching
`ServiceNow` returns exactly two candidates — *ServiceNow AI Research*
(`servicenow-research`) and *ServiceNow Early Careers*
(`servicenow-early-careers`) — and not ServiceNow itself. Neither has a
`primary_domain`. So resolution has to be able to *decline*: taking the first
candidate would have attached an AI research lab's identity, and whatever
headcount came with it, to a 20,000-person enterprise.

By contrast `HackerRank` resolves exactly (`hackerrank.com`, slug `hackerrank`,
`estimated_num_employees: 360`), which is why the shared-employer headcount
lookup is worth doing at all.


---

## HarvestAPI `linkedin-company` (Apify actor)

`Linkedin Company Details Scraper (No Cookies), Bulk`. Input:
`{ companies: [companyPageUrl, ...] }`. **Four companies in 9.2s in one run.**

This is the authoritative source for the two fields that were previously guessed
at, and it replaced Apollo entirely for both.

Top-level keys: `id, universalName, linkedinUrl, name, tagline, website, logo,
foundedOn, employeeCount, employeeCountRange, followerCount, description,
companyType, locations, specialities, industries, logos, backgroundCover,
backgroundCovers, active, jobSearchUrl, pageVerified, pageType, showcase,
paidCompany, autoGenerated, callToActionUrl, similarOrganizations,
affiliatedPages, peopleStats, originalQuery, requestId`

| What we need | Confirmed path | Note |
|---|---|---|
| domain | `website` | free text — see below |
| headcount | `employeeCount` | LinkedIn's own figure |
| coarse band | `employeeCountRange` | `{start, end}`; **not always consistent with `employeeCount`** |
| slug | `universalName` | matches the `/company/<slug>` segment |
| stable id | `id` | LinkedIn numeric company id |

### Measured against Apollo, same four companies

| Company | `website` | `employeeCount` | What Apollo gave |
|---|---|---|---|
| Brex | `https://brex.com/` | **1928** | name search returns *PT BREXA Raya Indonesia* and *Brex Technologies LLC*; no `estimated_num_employees` on `brex.com` records, 1316 `total_entries` |
| ServiceNow | `http://www.servicenow.com` | **35296** | only *ServiceNow AI Research* and *ServiceNow Early Careers*, neither with a domain |
| Monaco | `www.monaco.com` | **106** | only *Sciences Po Alumni - Monaco* and *APM Monaco* |
| Huntd | `https://gethuntd.com/` | **18** | *Huntd Recruit* (huntdrecruit.au), `estimated_num_employees: 7` |

It independently produces `gethuntd.com`, the domain neither Apollo's name search
nor the company slug could yield. A company with no headcount has every
shared-employer edge scored with a neutral size factor, which is what produced 72
champions at up to 0.92 against a company of nearly 2,000 people — so this is a
correctness fix, not an optimisation.

### `website` is free text

All three of these came back in one four-company batch:
`https://brex.com/`, `www.monaco.com`, `http://www.servicenow.com`. It is whatever
someone typed into a form, so it is reduced to a bare lowercased host with any
leading `www.` stripped (`websiteToDomain` in `src/normalize/company.ts`).

Userinfo has to be rejected explicitly. A value with no `://` gets an `https://`
prefix, so `mailto:a@b.com` parses as user `mailto`, password `a`, host `b.com` —
turning an email address into a company domain. The same check closes
`https://real.com@evil.com`.

### `employeeCount` over `employeeCountRange`

Huntd returned `employeeCount: 18` with `employeeCountRange: {start: 2, end: 10}`.
The two disagree; the precise figure is the one used.


---

## Headcount: no single source is reliable, and it is unresolved

Size is the dominant term in the entity scorer, so this is the most consequential
open question in the project. Three sources, measured on the same companies:

| Company | LinkedIn `employeeCount` | LinkedIn declared range | Apollo `estimated_num_employees` | Best evidence of truth |
|---|---|---|---|---|
| HackerRank | 2182 | 201-500 | 360 | ~360 (Apollo + declared agree) |
| Huntd | 18 | 2-10 | 7 | **~19** (our own roster fetch returned 19 people) |
| Brex | 1928 | 1001-5000 | absent | ~1900 |
| Ramco Systems | 3945 | 1001-5000 | 1800 | unknown, sources differ 2.2x |
| ServiceNow | 35296 | 10001+ | absent | ~35000 |
| Layerup | 10 | 51-200 | 10 | ~10 |

**The two verifiable cases point in opposite directions.** HackerRank's
`employeeCount` is 6.2x too high, because it counts *associated members* —
profiles listing the company — and a thirteen-year-old company accumulates alumni
who never update. Huntd's `employeeCount` of 18 is right, confirmed by a roster
fetch returning 19, while Apollo said 7 and the declared band said 2-10.

So: `employeeCount` over-counts old companies with turnover and is accurate for
young ones; Apollo is accurate for established companies and badly under-counts
new ones; the declared range is stale for companies that grew past it and
vanity-inflated for startups that have not.

A "clamp `employeeCount` to the declared upper bound" rule was implemented and
**reverted**: it fixes HackerRank (2182 -> 500) but breaks Huntd (18 -> 10), and
Huntd is the case with independent confirmation. Neither `min` nor `max` across
sources works either — each is wrong on one of the two verified cases.

### RETRACTED — the calibration below was wrong, see the direct count

Everything in the next section rests on a reference that turned out to be invalid.
It is kept because the mistake is instructive, but its conclusion is reversed by
the measurement recorded after it.

### Resolved by calibration, and one claim retracted

`scripts/calibrate-headcount.ts` measured 17 companies spanning founding years
1996-2020, using as reference the cases where Apollo's independent estimate falls
inside LinkedIn's declared band. Results:

- **`employeeCount` is usually close.** Median 1.16x the reference. The mean of
  1.58x is one long tail, not a bias, so a flat correction factor is wrong.
- **Age does not predict the error.** Segment at 30 years is 1.04x; Hex at 7 years
  is 1.65x. Removing HackerRank leaves 1.28x young against 1.36x old — noise. The
  age hypothesis is rejected.
- **The declared band works as a ceiling.** Six of 17 improved, none worsened,
  eleven untouched, with a safety property: the clamped value is the band's upper
  bound and the reference sits inside the band, so clamping always moves toward
  the truth and can never overshoot. Implemented in `normalize/company.ts`, with
  the two smallest bands (1-10, 11-50) untrusted because companies outgrow them
  fastest — Huntd declares 2-10 with 19 real people.
- **It does not catch a wide band.** Ramco reports 3,945 inside a declared
  1001-5000 against Apollo's 1,800; Gong 2,706 inside the same band against 1,400.
  A 2x error hides comfortably in a 5x-wide band. Still open.

**A claim retracted.** This document previously stated that inflated headcount
caused false negatives, citing Mohan Sundar (SDE) against Rakesh Nagaraj at
HackerRank. That was wrong, and it was an unexamined assumption rather than a
measurement: Rakesh is **VP & GM APAC in sales**, four seniority tiers and a
different function away from a junior SDE, scoring 0.138 on function 0.75 and
seniority 0.5. Vivek Ravisankar is the **co-founder and CEO**, 0.131. Both are
correct scores for a shared employer at a 300-person company between people who
plausibly never worked together.

The real measured effect of the clamp is narrower and about ranking, not coverage:
for Kanishq Sunil — an SDE 1, the same function and tier as Mohan — the path rose
from 0.763 to 0.815 and became the top champion, displacing an unrelated artifact
edge that had been ranked above it.


---

## The direct count that settled headcount, and reversed the calibration

The calibration above used "Apollo's `estimated_num_employees` falls inside
LinkedIn's declared band" as its reference. Those looked like two independent
sources agreeing. **They are not.** A modelled estimate and a self-declared band
can both derive from the same stale public reporting, and for HackerRank they did.
Crunchbase's 251-500 agreed as well, which felt like a third confirmation and was
really the same figure a third time.

So HackerRank's roster was counted directly — 900 profiles, ~13 minutes of actor
time, independent of every estimate:

| Source | HackerRank | |
|---|---|---|
| **Direct count, LinkedIn roster** | **>= 664** | 888 by the raw `endDate: Present` test; 664 by the stricter reading the normalizer applies |
| Apollo current-employee records | 708 | closest of the estimates, within 7% |
| LinkedIn `employeeCount` | 2182 | high, but not the 6x it appeared to be |
| Apollo `estimated_num_employees` | 360 | roughly half |
| LinkedIn declared band | 201-500 | stale |
| Crunchbase band | 251-500 | stale |

**The count is a floor, not a total.** The density of current employees holds at
97-100% through all 900 positions and never falls off, so the roster was still
supplying current staff when our own cap stopped it.

Consequences:

- **The clamp is reverted.** It moved HackerRank from 2182 to 500 — from somewhat
  high to at least 1.8x too LOW. Undersizing inflates every score at that company,
  which is the more damaging direction.
- **Its "safety property" was conditional and the condition failed.** The argument
  was that the reference sits inside the band, so clamping cannot overshoot. That
  holds only if the band is right. The band was wrong.
- **The six measured "improvements" cannot be trusted.** They were improvements
  against a reference now known to run low.
- **`estimated_num_employees` is not the best source.** It was about half.

Also measured, and worth keeping: Apollo's domain-filtered people search is
**current-employer-only** — verified 25/25 and 12/12 have the queried domain as
their current organization. So `pagination.total_entries` counts people, not
records, and 708 was a genuine enumeration rather than the alumni-padded number it
was previously described as. It is the most promising alternative source, but it
under-counts small companies badly (12 against 19 real at Huntd, 5 against 10 at
Layerup) and is not wired in.

### Self-asserted employment is a real, measured risk

LinkedIn employment is a claim, not a fact, so a false claim produces a warm-intro
path to a stranger. Measured on HackerRank — a developer brand people attach
themselves to, so close to a worst case — the noise is small but present. Of 644
HackerRank name mentions across 400 profiles:

```
644  "HackerRank"
  1  "HackerRank Campus Crew MITS Gwalior-DU"
  1  "HackerRank Orchestrate Hackathon"
  1  "Infinity Hacks | HackerRank"
  1  "HackerRank UIT"
  1  "HackerRank Campus Crew - DKTE"
```

About 1% — but the claim that `normalizeEntityName` collapses these toward the real
company was **wrong**, and checking it reversed the conclusion.

Every one of those variants has its own LinkedIn company page and therefore its own
entity id:

| display name | slug |
|---|---|
| `HackerRank` | `hackerrank` x1141, **none x20** |
| `HackerRank Campus Crew MITS Gwalior-DU` | `hrcc-mits` |
| `HackerRank Campus Crew - DKTE` | `hackerrank-campus-crew-dkte` |
| `HackerRank UIT` | `hackerrank-uit` |
| `Infinity Hacks \| HackerRank` | `infinity-hacks-hackerrank` |
| `Hacker Rank`, `Hacker rank`, `HackerRank India Pvt. Ltd.` | none |

So no community organisation merges into the employer — the separation already
works, and `tests/normalize/company-variants.test.ts` now locks it in so it is not
"improved" into a substring match later.

The real defect was the **opposite**: a false SPLIT. `Hacker Rank`, typed with a
space, normalizes to `hacker rank` and separates a genuine employee from everyone
else; the India subsidiary does the same. Fixed through `data/org-aliases.json`, the
mechanism designed for exactly this (`"amazon web services": "company:amazon"`
already sits there), rather than by touching entity identity — which is load-bearing
and where the `bridgeEntityAliases` bug came from.

Measured impact: 3 people in 1,161 mentions, 0.26%. The `unresolvedEntities`
diagnostic is how these get found — a real `graphld index` run reported 106 names
worth curating.

What remains genuinely unfixable by naming rules: a person who selects the real
company page while not working there. Nothing in the pipeline verifies employment,
and 20 of 1,161 `HackerRank` mentions carry no slug at all, meaning the name was
typed freehand rather than chosen from LinkedIn's directory.


---

## Blind-spot audit: `peopleStats` carries the real function distribution

A company page returns 30 fields; we read six. Auditing the rest found one that
matters, and it was already being paid for and discarded.

`peopleStats` is an array of stat groups, one of which is **`Current Function`** —
the company's actual distribution of people across functions.

HackerRank, verbatim (group total 2,248):

```
Engineering             1000        Marketing                  82
Education                234        Sales                      78
Operations               178        Human Resources            60
Information Technology   149        Research                   40
Arts and Design          126        Finance                    30
Business Development      89        Product Management         18
```

**Present for 20 of 20 companies tested.** The measured engineering share across
those 20 runs from **15% (Deel) to 54% (Layerup)**, against the single invented
prior of 35% that `[entity.function_share]` used for every company. No one number
covers that range.

The 24-value LinkedIn vocabulary is mapped exhaustively onto our taxonomy in
`LINKEDIN_FUNCTION_MAP` — nothing is left unmapped, because an unmapped value would
vanish from the denominator and inflate every other share. `Information Technology`
and `Quality Assurance` join engineering, `Business Development` joins sales,
`Research` joins data (LinkedIn has no data function, so those people surface under
Engineering, IT or Research), and `Consulting`, `Education`, `Real Estate` and the
rest map to `other` — kept in the denominator, never scored as a shared function.

Shares are normalised over the group's own total rather than over `employeeCount`.
The counts carry the same alumni inflation, but a ratio is immune to it as long as
the inflation is not function-specific.

**Measured effect, and it goes both ways.** HackerRank is engineering-heavy at 51%,
so its engineering slice grew from ~142 to ~207 people and Mohan Sundar's path fell
from 0.82 to 0.70 — losing first place to Kandavel A's proven Teleport
collaboration at 0.76. That is the correct direction: at a company where half the
staff are engineers, "we were both engineers here" is weak information. At a
sales-heavy company the same shared function is strong, and the prior could not
express either.

### Two bugs found only by checking a live score

Both passed their unit tests.

1. **The share was read off the wrong entity.** A function slice's id is
   `company_function:<parent>|engineering`, so `entities.get(affiliation.entityId)`
   returns the slice, not the company that carries the distribution. The prior was
   silently used instead. Now resolved through the parent, reusing the lookup that
   already existed for headcount inheritance.
2. **The merge dropped it.** Where Apollo had also discovered a company, the entity
   merge kept `existing` and copied only `headcountCurrent`, discarding
   `functionShares` — reinstating the prior for exactly the well-known companies
   most likely to be in Apollo.

The tests that missed both asserted at the extraction layer (`companyEntities`
carries the shares — true) rather than at the layer where the value is consumed.
The regression tests now run through `estimateSizes`.
