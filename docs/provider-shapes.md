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
"startDate": { "year": 2000, "text": "2000" }
"endDate":   { "text": "Present" }
```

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
| Skip `status`/`error` failure items | `src/normalize/harvest.ts` | pending |
| Profile location from `location.parsed` | `src/normalize/harvest.ts` | pending |
| Prefer `companyUniversalName` / `companyId` for entity identity | `src/normalize/harvest.ts` | pending |
| Paginate the Apollo roster | `src/pipeline/index-company.ts` | pending |
| Derive domain and company url from a profile | new resolver | pending |
