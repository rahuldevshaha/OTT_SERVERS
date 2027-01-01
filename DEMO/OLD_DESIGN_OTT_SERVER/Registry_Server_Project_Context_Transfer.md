# Project Context Transfer — Video Architecture / Registry Server / Main LB

**Purpose:** Transfer the available project context to another ChatGPT account so that development can continue without repeating settled decisions.

**Handover date:** 25 December 2026

**Current milestone:** Registry Server was declared done by the user. The next planned component is **Main LB (Main Load Balancer)**. Main LB implementation has not started in the conversation available for this handover.

---

## 0. Read this first: scope, evidence, and limitations

This document records the requirements, decisions, code-edit history, and progress available from the conversation, including its earlier summarized context. It is not a full source-code export or a verbatim transcript. Some earlier messages are available only as a summary. Important distinctions:

- **Confirmed requirement:** A user instruction or project decision recorded in the conversation.
- **Reported implementation:** A change made or reported by the previous assistant; not necessarily independently tested.
- **User-accepted milestone:** The user said a stage was done or working. This does not prove every subsequently generated archive was installed or tested.
- **Recommendation / open question:** A next-step suggestion, not an already agreed requirement.

The original architecture document, image, text notes and ZIP uploads are identifiable by filename (see Section 11). During preparation of this handover, file search returned no results; direct reading returned no readable text for the documents and no available pixels for the image. Attempts to retrieve all eight original uploads returned an access-denied (`403`) error. Previously generated ZIP files were also not present in the current working filesystem. Consequently, the original documents, image, full source tree, exact latest package contents, environment variables, and live application cannot be independently verified here. Re-upload them in the new account. Do not infer their missing contents from their filenames.

The user previously reported a nonworking download link for the last Registry ZIP. Although the previous assistant reported that the archive existed and passed its ZIP integrity check in that session, successful download, installation, and build of that archive were not confirmed. Treat the user's actual locally working project as the authoritative baseline.

## 1. Project background and objectives

The project is a multi-service video-related server architecture, with separate routing, load-balancing, streaming, downloading, and metadata roles. The Registry Server is a central service for storing server identities, locations, status, health, capacity/quota information, and credentials. It provides the information needed by load balancers to choose suitable downstream services.

The first implemented milestone was the Registry Server plus a web-based administration interface. The aim is to manage infrastructure centrally, enable efficient lookup of server records, preserve full information in a persistent database, and allow controlled administrative lifecycle operations. Load balancers are intended to consume Registry information for routing and failover.

The original broader architecture specification was uploaded as `video_architecture_clear_notes(1).docx`. Its full content is inaccessible in this handover. The original project's exact name, business/product details, deployment topology, hosting providers, service counts, traffic targets, and operational scale are not confirmed by the available record. Do not invent them.

### 1.1 Known components and intended order of work

| Component | Role known from conversation | Progress |
|---|---|---|
| Frontend | Client/application-facing layer; separate from Registry's admin UI | Broader application progress not established |
| Router | Routes requests toward the Main LB | Implementation status unknown |
| Main LB | Chooses suitable Stream, Download, or Metadata LB using Registry information | **Next task; not started** |
| Registry Server | Server catalog, RAM lookups, persistent records, health, quota and admin management | User declared done; latest build not independently verified |
| Stream LB | Streaming-specific load balancing | Planned later |
| Download LB | Download-specific load balancing | Planned later |
| Metadata LB | Metadata-specific load balancing | Planned later |
| SS / DS / MS | Downstream service groups, apparently associated with streaming / downloading / metadata respectively | Planned later; exact definitions and interfaces need original notes |

Last suggested implementation order:

```text
Registry Server (done at milestone level)
  -> Main LB (next)
  -> Stream LB
  -> Download LB
  -> Metadata LB
  -> SS / DS / MS
```

The previous assistant illustrated the architecture as follows:

```text
Frontend
   ↓
Router
   ↓
Main LB
   ↓
Registry Server
   ↓
Stream LB / Download LB / Metadata LB
   ↓
SS / DS / MS
```

**Important qualification:** The above is the diagram from the previous answer, not a verified network/data-flow diagram. Registry's established responsibility is server discovery/control-plane information. Whether media requests ever pass through Registry, whether Main LB proxies or returns a routing result, and the exact relation between Router and Main LB must be checked against the architecture notes. Do not design Registry as a mandatory media-path proxy merely because of the vertical arrows.

## 2. Registry Server — confirmed technical requirements

### 2.1 Technology stack

- Backend: Node.js, Express, Mongoose, MongoDB.
- Frontend/admin UI: React, Vite, JSX, CSS.
- Frontend implementation shown in prior edits uses Axios-style API requests; the actual package list must be verified from source.
- SweetAlert2 is the requested alert/confirmation solution.
- Prior UI patches refer to Lucide-style icons (`Eye`, `EyeOff`, `CheckCircle2`, etc.); verify the actual icon imports and package in the local code.
- Use the existing working technology stack and project structure rather than starting a replacement project without the user's permission.

### 2.2 Storage architecture and RAM cache

The agreed design is collection-wise RAM caching of important server fields, backed by MongoDB for persistence and full details.

| Operation | Required behavior |
|---|---|
| Normal GET / lightweight server lookup | Serve from RAM cache, not a full MongoDB query on each read |
| Full-details GET | Read from the database |
| Create | Validate and check the configured health endpoint before insertion; keep database and RAM state updated |
| Update | Update database and RAM, with parallel handling requested in earlier design |
| Archive | Set database status to `archived`; remove the record from RAM while retaining it in MongoDB |
| Archived list | Read from database |
| Recover | Restore archived record as `inactive`, not `active`; keep RAM and DB consistent |
| Permanent delete | Only permitted for already archived records; explicitly requested by an admin |

Other confirmed lifecycle requirements:

- No automatic permanent deletion / cleanup job.
- Archive is a reversible lifecycle operation, not equivalent to permanent deletion.
- Server IDs are generated automatically in the format `svr0001`, `svr0002`, etc. The implementation for uniqueness, counter storage, concurrency, global vs per-collection numbering, and overflow has not been inspected.
- The cache should keep the important lookup information, rather than blindly mirroring the entire database. The exact RAM projection and collection names are unavailable.
- The exact order, failure behavior, locking, startup hydration, multi-instance behavior, and reconciliation strategy for parallel RAM/DB writes are not established by the visible record. These should be inspected and tested rather than assumed.

### 2.3 Schema and data fields

The following fields were recorded in the earlier conversation. Spelling/capitalization is preserved where known.

| Field | Known meaning / rule |
|---|---|
| `serverId` | Automatically assigned, e.g. `svr0001` |
| Server type (`type` or `serverType`) | Identifies server class/collection; exact schema key must be confirmed from source; prior routes use a `type` variable |
| `hostedOn` | Hosting information |
| `hostIp` | Host IP |
| `port` | Server port |
| `baseUrl` | Editable server base URL |
| `healthApiUrl` | Full configurable health URL; added during later iterations |
| `status` | `active`, `inactive`, `suspend`, `archived` |
| `health` | Server health, with `healthy` observed in the recovery implementation; complete allowed enum unavailable |
| `lastHeartbeat` | Timestamp of last heartbeat/health-related check; exact semantics and update conditions need source verification |
| `QuotaSelectCriteria` | Quota selection criterion; exact capitalization was recorded this way; allowed values and units unavailable |
| Five quota max/used pairs | Five capacity dimensions, each with a maximum and a used value; exact property names, units, types, defaults and formulas are not accessible |
| `credentials` | Nested credential object; see below |

Do not manufacture missing quota field names or values. Reopen `REGISTRY SERVER.txt`, architecture notes, and the Mongoose models to obtain the exact fields before implementing Main LB selection.

#### Credentials schema

| Field inside `credentials` | Required? | Admin Show/Hide |
|---|---|---|
| `email` | Required | Yes |
| `password` | Required for creation; blank edit must preserve existing | Yes |
| `parentMail` | Required | Yes |
| `accountId` | Optional | Yes |
| `apiToken` | Optional | Yes |
| `projectId` | Optional | Yes |
| `userId` | Optional | Yes |
| `serviceId` | Optional | Yes |

**All eight** credential inputs must have an independent Show/Hide control. It is not sufficient to add the control only to password and API token. The final attempted implementation hides each field by default and uses an eye button to reveal it. Default-hidden is the implementation choice; the user explicitly requested Show/Hide for every credential field.

Editing an existing server must not erase a stored password when the admin leaves the password field blank. The earlier frontend reportedly also omitted an empty `apiToken` from an edit payload. The intended API-token clearing behavior, and whether existing passwords are ever returned to the admin UI, are not fully specified. Preserve the confirmed password behavior and inspect the current API before deciding how optional fields can be cleared.

### 2.4 Server status vs health

These are distinct concepts. Status describes administrative/lifecycle availability; health describes the outcome of a health check. A healthy server can intentionally be inactive or suspended.

| Operation | Required/recorded outcome |
|---|---|
| Create | Admin chooses `active`, `inactive`, or `suspend`; do not force `active` |
| Edit | Admin can choose `active`, `inactive`, or `suspend`; do not force `active` |
| Archive | Change status to `archived`, remove from RAM, retain in DB |
| Recover archived server | Status becomes `inactive`, not `active` |
| Successful recovery health check | Previous implementation reported `health = 'healthy'` and updated `lastHeartbeat` |
| Permanent delete | Only after archiving; irreversible |

Recovery as `inactive` is the final recorded behavior accepted at the conversation milestone. Do not silently reactivate recovered servers or route traffic to them just because health is healthy. Whether the existing RAM cache includes all non-archived records or only active records must be checked; the established normal-list behavior requires access to non-archived administrative statuses too.

The status spelling `suspend` (not necessarily `suspended`) and `archived` should be retained until the actual schema is checked.

### 2.5 Health API behavior

The user required a customizable health URL rather than a hard-coded path.

- Both Add Server and Edit Server popups must include a Health API URL input directly beneath the Base URL input.
- Base URL remains editable.
- The health URL input shows the current base URL as a noneditable prefix. The user only types the suffix/path.
- Persist the full resulting URL in `healthApiUrl` and use that full URL for the health check.
- Creation must check the server's configured health endpoint before insertion.
- Recovery was reported to perform a successful health check before marking the server healthy; inspect the actual failure path.
- Keep status selection independent from health outcomes.
- Exact accepted response body, response codes, authentication, timeout, retry count, scheduling, and whether edits require health revalidation are unknown.

Illustrative example (not an actual deployment address):

```text
Editable Base URL:      https://example.invalid
Health API URL prefix:  https://example.invalid    (read-only in health input)
Editable suffix:        /api/health
Stored healthApiUrl:    https://example.invalid/api/health
```

Known review item: earlier health URL helper behavior may be incorrect when Base URL changes during editing. Verify correct joining, no doubled or missing slash, prepopulation from the saved full URL, updating the prefix, and the handling of a stored health URL whose prefix differs. Do not treat this as an observed bug in the latest local build; it is an untested risk identified from prior context.

### 2.6 Security

Previously established security direction:

- Admin endpoints use bearer authentication.
- Internal server-to-server calls use HMAC / mTLS security mechanisms as required by the design.
- Main LB should authenticate when querying Registry.
- Internal server URLs should not be exposed to the public frontend.

Exact mechanisms, headers, signature canonicalization, replay prevention, certificate provisioning, trust roots, JWT/token formats, secret names, role permissions and auth routes are unavailable. Actual security implementation and enforcement have not been independently verified. The UI Show/Hide control is visual masking only; it is not encryption, secure secret storage, or an access-control boundary.

Recommended verification, not additional confirmed requirements: ensure lightweight responses do not leak credentials; protect full-detail reads; don't log secrets; check the health URL's network access policy; guard against unintended requests to arbitrary internal URLs; validate authenticated operations and replay protection if HMAC is used. Use placeholders in any shared example configuration, never actual secrets.

## 3. Admin frontend — confirmed requirements and design

The user already iterated on the admin UI; preserve its existing behavior while implementing any further fixes.

- Fixed left-side navigation menu.
- Capitalized tab labels.
- Search and all required filters.
- Skeleton loading state.
- Normal server list/lookup uses RAM-backed API; archived view uses database-backed API.
- Remove the old "View DB Details" control.
- Add Server and Edit Server popups support the required server, health, status, quota, and credential inputs.
- Add/Edit status selection: `active`, `inactive`, `suspend`.
- Base URL editable; Health API URL field directly below it, with fixed base prefix and editable path suffix.
- Required-field validation. Previous implementation added a visible missing-field error.
- Blank password on edit keeps existing password.
- All eight credential fields have Show/Hide eye controls.
- Use SweetAlert2 for alerts and confirmations, not native browser alerts/confirmations and not a homemade substitute presented as SweetAlert2.
- Existing operations must continue functioning: create, read/list, search, filter, edit, archive, recover and permanent delete.

The previous patch also attempted a Show/Hide control for the admin login password. That was an assistant-added implementation choice, not the main credential requirement. The user's strongest correction was that all credential fields, not only password/API token, need Show/Hide.

### 3.1 Alert and confirmation behavior

User originally asked for premium alerts wherever alerts were used. An assistant-created custom modal and styled toast were not sufficient; user explicitly requested **SweetAlert** in the next correction.

Final attempted solution uses the `sweetalert2` package and `Swal.fire`.

| Event | Last attempted UI behavior |
|---|---|
| Successful create/update/other operation | Success toast, `icon: 'success'`, top-end, timed dismissal |
| Operation/API failure | Error modal with API error message |
| Login failure | Error modal titled `Login Failed` |
| Load failure | Error modal titled `Load Failed` |
| Required fields missing | Warning modal |
| Invalid Base URL | Warning modal |
| Archive | Warning confirmation with Cancel and Archive |
| Recover | Question confirmation; explicitly says status will be Inactive |
| Permanent delete | Warning confirmation; explicitly states action cannot be undone |

Use SweetAlert2 consistently for all relevant notification sites; a few exact string replacements in a source file do not prove complete coverage. Search the actual project for native `alert`, `confirm`, `prompt`, previous custom toast/dialog state, and validation paths. Avoid duplicate inline/toast/modal messages for the same failure unless the user wants them. Confirm SweetAlert2 overlays display above the Add/Edit modal and that destructive actions only run after confirmation.

## 4. Known API calls and code/configuration details

The following are grounded in prior visible edit commands or earlier recorded context. They are not a verified complete route manifest. Exact route prefixes, HTTP status codes, bodies, response schemas and middleware should be taken from the local source.

### 4.1 Lifecycle routes observed in frontend patches

| Method | Path template | Purpose |
|---|---|---|
| `DELETE` | `/api/servers/${type}/${s.serverId}` | Archive server |
| `POST` | `/api/servers/${type}/${s.serverId}/recover` | Recover archived server |
| `DELETE` | `/api/servers/${type}/${s.serverId}/permanent` | Permanently delete archived server |

The frontend calls these via an `API` Axios-like client. The variables `type` and `s.serverId` identify the selected server group and target record. Calls use `await load()` to refresh the list after successful operations. The other CRUD routes, full-detail/archived GET routes, internal lookup endpoints, health and auth endpoints are not available exactly enough to reproduce; inspect route files and the frontend API client.

### 4.2 Relevant files and package information

| Path/name | Recorded usage |
|---|---|
| `backend/src/services/serverService.js` | Lifecycle service, including recovery status |
| `frontend/src/main.jsx` | React app and admin form, in the earlier source layout |
| `frontend/src/styles.css` | Admin styling in the earlier source layout |
| `frontend/package.json` | Dependencies, including SweetAlert2 addition |
| `frontend/package-lock.json` | Present in older packages; removed from final attempted SweetAlert archive |
| `frontend/vite.config.js` | Vite configuration, copied into prior frontend package |
| `frontend/main.jsx`, `frontend/styles.css` | Files placed at frontend root by later packaging; likely inconsistent with original `src/` layout; inspect before applying |

A previous assistant patched the SweetAlert2 dependency in `package.json` as:

```json
{
  "dependencies": {
    "sweetalert2": "^11.26.3"
  }
}
```

This is a **partial configuration excerpt**, not the complete package file. The dependency version was selected by the earlier assistant and not confirmed through a successful install/build. Retain all existing dependencies and verify compatibility. The last suggested frontend commands were:

```bash
cd frontend
npm install
npm run dev
```

A proper build verification should include `npm run build`, assuming the actual project's package scripts define it. Backend setup commands and `.env` variable names are unknown; check the local `package.json`, README, and example configuration. Do not invent database URI, ports, credentials or HMAC keys.

### 4.3 Preserve existing credentials on edit

Earlier backend merge pattern recorded in the conversation:

```js
patch.credentials = {
  ...current.credentials.toObject(),
  ...patch.credentials
};
```

The frontend reportedly omits blank `password` and `apiToken` from edit submissions. The merge allows other existing fields to remain when not included in a patch. The code above is an excerpt, not a complete safe update implementation. It depends on `current.credentials` being a Mongoose subdocument and assumes blank password was omitted or handled appropriately. Verify server-side handling too: a malicious or alternate client should not accidentally overwrite an existing required password with an empty string merely because the UI normally omits it.

### 4.4 Recover as inactive

The last attempted backend change targeted `backend/src/services/serverService.js` and replaced this line:

```js
doc.status = 'active'; doc.health = 'healthy'; doc.lastHeartbeat = new Date();
```

with:

```js
doc.status = 'inactive'; doc.health = 'healthy'; doc.lastHeartbeat = new Date();
```

The recovery handler itself, validation, health check, persistence and cache reinsertion are not reproduced in the available context. Inspect the full function. This edit expresses the intended state transition only.

### 4.5 SweetAlert2 recovery confirmation example

The last attempted frontend patch included this structure:

```jsx
import Swal from 'sweetalert2';

const flash = message => Swal.fire({
  icon: 'success',
  title: 'Success',
  text: message,
  timer: 1800,
  showConfirmButton: false,
  toast: true,
  position: 'top-end'
});

const showError = message => {
  setError(message);
  return Swal.fire({
    icon: 'error',
    title: 'Error',
    text: message,
    confirmButtonText: 'OK'
  });
};

const recover = async s => {
  const result = await Swal.fire({
    icon: 'question',
    title: 'Recover Server?',
    text: `${s.serverId} will be recovered with status Inactive.`,
    showCancelButton: true,
    confirmButtonText: 'Recover',
    cancelButtonText: 'Cancel'
  });
  if (!result.isConfirmed) return;
  try {
    await API.post(`/api/servers/${type}/${s.serverId}/recover`);
    flash('Server recovered with Inactive status');
    await load();
  } catch (e) {
    showError(e?.response?.data?.message || e.message || 'Failed to recover server');
  }
};
```

This code is from the intended patch, not an independently verified current file. It assumes surrounding `API`, `type`, `load`, and `setError` definitions. It may preserve legacy error state in addition to SweetAlert, causing duplicate display; audit actual code rather than blindly pasting it.

### 4.6 Credential Show/Hide implementation excerpt

The final attempted patch introduced a reusable component conceptually equivalent to the following (formatting expanded for readability):

```jsx
function CredentialField({
  label, value, onChange, required = false,
  type = 'text', placeholder = '', autoComplete = 'off'
}) {
  const [visible, setVisible] = React.useState(false);
  return (
    <label className="field passwordField">
      <span>{label}</span>
      <div className="passwordWrap">
        <input
          type={visible ? type : 'password'}
          value={value || ''}
          onChange={e => onChange(e.target.value)}
          required={required}
          autoComplete={autoComplete}
          placeholder={placeholder}
        />
        <button
          type="button"
          className="passwordToggle"
          onClick={() => setVisible(v => !v)}
          aria-label={visible ? 'Hide field' : 'Show field'}
          title={visible ? 'Hide' : 'Show'}
        >
          {visible ? <EyeOff size={16}/> : <Eye size={16}/>}
        </button>
      </div>
    </label>
  );
}
```

All eight fields were intended to use this component, with `type="email"` supplied for `email` and `parentMail`. The edit password label in that patch was `Password (leave blank to keep existing)`. `setNested('credentials', fieldName, value)` was used to update individual nested form values. The earlier styling used `passwordWrap` and `passwordToggle` classes with right padding in the input and an eye button positioned on its right.

Verify React/`useState` and icon imports, component usage, accessible labels, email validation when masked as a password input, autofocus, and password manager/autofill behavior. Masking a field as `type="password"` temporarily changes native email input validation, so correct format validation must still happen independently of the eye-toggle state. The exact current UI implementation is unverified.

## 5. Completed tasks and progress

### 5.1 Milestone-level status

| Area | Progress in conversation |
|---|---|
| Registry backend and admin frontend | Implemented and iterated; user subsequently declared Registry done |
| CRUD/list/search/filter | Reported implemented |
| MongoDB + collection-wise RAM handling | Required and reported implemented |
| Archive/recover/permanent delete | Required and reported implemented |
| Configurable health API URL | Added in both Add/Edit form flow, with full URL storage/check requirement |
| Status selection | Updated so Add/Edit permit active/inactive/suspend instead of forced active |
| Blank edit password | Preserve existing password; fix attempted |
| Required-field validation | Added, then syntax issue fixed; potential validation-path issue remains untested |
| Admin auth / internal security | Required and reported present; security audit and exact configuration unavailable |
| Fixed navigation / tabs / skeleton / removed View DB Details | Earlier UI decisions implemented or reported implemented |
| Credential Show/Hide for all eight fields | Final patch attempted; runtime not confirmed |
| SweetAlert2 throughout | Final patch attempted; install/build/coverage not confirmed |
| Recover as inactive | Final backend patch attempted; integration test not confirmed |
| Main LB | Next planned implementation, not started |

The user said `all ok` immediately before asking for further password and alert improvements. That acceptance refers to the earlier syntax-fixed working state, not necessarily the later SweetAlert ZIP. The user later said `Registry server done akhon konta bolo?`, marking the Registry phase done and asking which component to develop next. The last status recap again stated that Main LB was next and the latest ZIP's runtime testing was not confirmed.

## 6. Chronology, problems encountered, and attempted solutions

### 6.1 Status handling and password update

The user wanted status selectable in both Add and Edit, not forced to active. They also wanted a blank password on edit to preserve the old password. The assistant attempted fixes and delivered `REGISTRY_SERVER_status_password_fixed.zip`. A later validation pass added required-field messages in `REGISTRY_SERVER_validation_fixed.zip`.

### 6.2 Vite/OXC JSX parse error

The validation pass introduced a stray closing brace in the JSX near the Status & Health section. The user reported a Vite OXC parse error at a location recorded as `19133` in the earlier context. The complete error output and original file aren't currently available.

The known faulty boundary was described as:

```jsx
</select></Field></div></div>}
<div className="formSection"><h3>Quota Selection Criteria
```

The fix removed the extra `}` at the boundary:

```jsx
</select></Field></div></div>
<div className="formSection"><h3>Quota Selection Criteria
```

These are boundary fragments, not complete JSX. The assistant generated `REGISTRY_SERVER_frontend_syntax_fixed.zip`. The user next said `all ok`, confirming satisfaction with that point in the conversation. The assistant had not established a verified production build in its environment.

### 6.3 Password masking and premium alert request

The user asked in Banglish:

> all ok. credentials er moddhe password black keno. pasasword a hide visible system kore de. R alert gula premium kor jekhane jekhane use kora hoiche.

Meaning: The previous fix was OK; the user wanted password Show/Hide and premium alerts wherever alerts were used. The exact meaning of `black`/`blank` is ambiguous in the original text, but the clear request was Show/Hide.

The assistant attempted a `PasswordField` component, eye controls for login password, credential password and API token, styled toast notifications, and a custom `ConfirmDialog` for archive/recover/permanent delete. It delivered `REGISTRY_SERVER_premium_ui.zip`. The assistant acknowledged that Vite was unavailable in the environment and a production build could not be verified.

### 6.4 User correction: all credentials, inactive recovery, real SweetAlert

The user was dissatisfied with the incomplete change and said:

> credentials er sob field show hide mode kor. archived theke server recover korle status active hobe na inactive hobe. sweet alert use kor normal alert er jaigai.

Final accepted interpretation: add Show/Hide to **every** credential input, recover into `inactive` rather than `active`, and replace normal alerts with **SweetAlert2**.

The assistant attempted a new combined frontend/backend archive with the `CredentialField` component, SweetAlert2, and inactive recovery. It delivered `REGISTRY_SERVER_sweetalert_credentials_recover_fixed.zip` and instructed `npm install` then `npm run dev` in frontend. This is the latest named generated package, not necessarily the best working local baseline.

### 6.5 Download failure

The user said the final ZIP could not be downloaded. The assistant rechecked the path and reported ZIP integrity OK, then reposted the same link. The cause of the download failure was not established, and a successful download was never explicitly confirmed. No new archive with a different name was confirmed to have been delivered.

### 6.6 Later status and next component

The user subsequently stated Registry Server was done and asked which component came next. The assistant recommended Main LB and listed its responsibilities. In the later short recap, the assistant again said Registry was completed at the milestone level, the final ZIP's runtime was unverified, and Main LB had not started.

## 7. Known technical risks and incomplete verification

These are issues to inspect in the actual working source; they are not claims that every item is a live production bug.

1. **No final verified build:** The previous environment could not run the Vite build successfully/confirm it. A ZIP integrity test checks compression, not JSX, dependencies, runtime behavior, API behavior, or correctness.
2. **Fragile source replacements:** Prior assistant changes used exact Python string replacement on a compact JSX file. Some replacements could have silently matched nothing. Inspect the actual code and search for leftover native dialogs, old credential fields, and missing imports.
3. **Frontend ZIP layout:** The premium package creation command copied `frontend/src/main.jsx` and `styles.css` into a `frontend/` root rather than retaining `src/`, and copied only selected configuration/package files. The subsequent combined package reused that frontend directory. `index.html` and other files were not visibly copied by those commands. It may not be a standalone Vite project. Verify layout and merge only the relevant edits into the complete known-working project rather than replacing the whole frontend indiscriminately.
4. **Mixed backend revisions:** The final combined archive was assembled using the backend extracted from `REGISTRY_SERVER_status_password_fixed.zip`, while the frontend came from the newer premium UI archive. Later backend changes may not be present. Compare with the latest local source before overwriting anything.
5. **Dependency lockfile:** The final attempted archive explicitly removed the frontend `package-lock.json`. The next install can generate a new lockfile, but reproducibility is not established. Check the actual local dependency versions and build.
6. **Validation UI:** Earlier `validateForm` used `setFormError` and a message for missing fields; a native HTML `required` input can stop form submission before custom `onSubmit` runs. Make sure required-field SweetAlert warnings actually appear, even when the browser blocks submit. Validate email format when Show/Hide is in either state.
7. **Health URL editing:** Base URL and health suffix composition must remain correct after changing the Base URL in Edit. Test full URL prefill, path joining, and saved/requested URL.
8. **Credential update semantics:** Check blank password preservation on both client and server. Decide how to explicitly clear optional credentials only after understanding current requirements. Ensure Show/Hide is present on all eight inputs and does not accidentally submit the form.
9. **Duplicate alert UI:** Last `showError` implementation set old error state as well as calling SweetAlert. Old inline notifications or custom toasts may still be present. Replace consistently rather than layering two alert systems.
10. **Recovery status/cache/health:** Confirm recovered records are inactive in DB and the appropriate RAM view, and never become eligible for active traffic solely because health is healthy. Inspect failed recovery and repeated recovery behavior.
11. **Parallel RAM/DB consistency:** Failure of one write could leave stale or phantom entries. Verify actual implementation, concurrency, cold-start hydration and any recovery/reconciliation policy. The user specified parallel handling, not a particular consistency protocol.
12. **Security and data exposure:** HMAC/mTLS and admin auth are recorded requirements, not independently tested security guarantees. Credential hiding is not security by itself. Confirm internal endpoints expose only intended fields and do not leak secrets.

## 8. Pending work — exact next steps

The user's milestone decision is to proceed to Main LB. Do not restart Registry from scratch. Perform only the necessary checks to establish the integration contract, then move on. All steps below are a handover recommendation unless already identified as a confirmed requirement above.

### Phase A — Restore and confirm the working baseline

1. Ask the user to upload the **actual latest locally working** full Registry project (backend and frontend) and the original architecture notes/text notes if they are not already attached in the new account. Do not ask again if they are provided.
2. Inspect the real file tree, package scripts, dependency versions, schema models, service functions, routes, middleware, cache code, and existing documentation. Compare with the requirements in this handover. Avoid overwriting current code with the old partially assembled ZIP.
3. Establish exactly which version is running. If the user has already tested all final fixes locally, respect that and record the test results instead of repeating unnecessary work.
4. Build frontend with its actual `package.json` scripts, using the appropriate install process. Start backend using its actual scripts and authorized test configuration. Never claim a successful build unless the command actually passes. If environment blocks the build, report precisely what is unverified.
5. Run the small integration test matrix in Section 9 if needed for Main LB reliability. Do not perform permanent-delete tests against production data.
6. Record the Registry internal API contract: exact method/path, server type keys, request/response schema, cache fields, status/health enums, quota fields and semantics, auth, error codes, and how current server availability changes.

### Phase B — Main LB requirements and design (next development task)

Previously stated Main LB responsibilities:

- Retrieve server information from Registry and use it to choose healthy/available downstream load balancers.
- Select the appropriate group for the request: Stream LB, Download LB, or Metadata LB.
- Select a suitable server using quota information.
- Fail over to another eligible healthy server when the chosen server is unavailable or full.
- Authenticate Registry ↔ Main LB communication.
- Validate requests and apply rate limiting.
- Do not expose internal server URLs to the public frontend.

Before implementing, use the original architecture notes and actual Registry APIs to settle the following **open design details**:

| Design question | Why it matters |
|---|---|
| Exact Main LB ingress API and request-type discriminator | Determines how streaming, download, metadata requests are distinguished |
| Registry internal API endpoint(s) and response data | Avoid guessing routes, collection names or server schema |
| Exact `QuotaSelectCriteria` choices and five max/used field pairs | Required for correct eligibility, capacity and selection logic |
| Selection algorithm and tie-breaking | Quota selection is required; round-robin, least-used, weighted, priority or another policy is not yet confirmed |
| Source/freshness of health, heartbeat and quota used values | Defines when a server is considered eligible and whether stale data is acceptable |
| Who reserves/releases quota and how concurrent requests are counted | Prevents over-allocation; do not assume Main LB is the quota writer |
| Main LB behavior: proxy, route token/descriptor, redirect, or other mechanism | Must match original Router/data flow and the no-internal-URL exposure requirement |
| Failover conditions, timeouts and retry limits | Avoid unsafe retries/duplicate operations, especially downloads and stateful requests |
| Internal authentication contract | Match Registry's actual HMAC/mTLS implementation and key/cert deployment |
| Request validation, rate-limit keys/limits, public API error shape | Exact values/behavior are not yet established |
| Observability, deployment, instances and availability requirements | Need confirmation from the original architecture or user |

Do not invent exact thresholds, ports, quota algorithms, secrets, or API routes. A useful preliminary candidate rule, subject to verifying actual enums and quota semantics, is: only `active` + healthy + eligible under the selected quota criterion should receive new traffic; exclude `inactive`, `suspend`, and `archived`. A recovered inactive server must stay ineligible until explicitly activated. The exact capacity comparison, stale-heartbeat policy and tie-breaker remain open.

Once the contract is known, implement in the user's existing architecture: authenticated Registry client, request classification, eligibility filter, quota-based selector, retry/failover policy, public-safe response/error handling, validation and rate limiting, and tests. Choose the stack and files to match the architecture rather than assume the Registry stack necessarily applies to Main LB.

### Phase C — Remaining components after Main LB

Previously suggested order: Stream LB → Download LB → Metadata LB → SS / DS / MS. Their exact requirements are not accessible here. Revisit the original architecture document before implementing each component. Router and public frontend implementation progress is also not established; do not mark them complete based on this handover.

## 9. Suggested acceptance and integration test checklist

This is a new handover checklist, not a claim that these tests have passed. Use temporary test records and a disposable/test MongoDB database for destructive operations.

| Test | Expected result based on known requirements |
|---|---|
| Add server with selected `inactive` or `suspend` | Selected status is persisted, not forced to active |
| Add server with selected `active` and passing health endpoint | Successful creation, generated `svr...` ID, DB/RAM updated |
| Add server with failing health endpoint | Creation rejected/no partial record; verify exact API failure behavior |
| Add form missing required credential/server fields | Appropriate SweetAlert warning and no invalid creation |
| Invalid email, masked and visible | Same proper format validation in either display mode |
| Edit a server's status | New chosen status preserved in DB/RAM |
| Edit existing server with password blank | Stored password unchanged |
| Edit another credential while leaving others untouched | Other stored credentials not inadvertently overwritten |
| All eight credential fields in Add and Edit | Individual eye controls work; toggling does not submit or alter values |
| Configure custom health suffix | Full correct `healthApiUrl` stored and used |
| Change Base URL in Edit | Health prefix and full saved URL remain consistent |
| Ordinary GET vs full-detail GET | Ordinary lookup from RAM; full-details read from MongoDB |
| Archive active server | DB retains record as archived; RAM ordinary list excludes it |
| Cancel archive confirmation | No state change/API mutation |
| Archived view | Record visible using DB-backed archived query |
| Recover archived server | `inactive` status, proper health result, consistent DB/RAM; not selected for live traffic |
| Attempt permanent deletion of non-archived server | Backend refuses; UI restrictions alone are insufficient |
| Permanently delete archived test server | Record removed only after confirmation |
| SweetAlert for success/error/confirm/validation | Real SweetAlert2 shown, no browser-native or unintended duplicate alert |
| Search/filter/tab navigation/loading | Existing functionality intact, including skeleton and archived view |
| Unauthorized admin/internal requests | Rejected according to actual authentication policy |
| Restart Registry | Required cache population and data consistency verified against actual design |
| Multiple simultaneous creates/updates | IDs remain unique; RAM/DB not inconsistent |
| Main LB chooses server (future) | Correct group, eligible active/healthy status, correct quota policy |
| Main LB failover (future) | Appropriate alternate server or controlled no-eligible-server response |
| Public Main LB response (future) | No unintended internal URL or credential leakage |

## 10. User preferences and instructions to carry forward

The user generally communicates in Banglish (Bengali in Latin script), Bengali, and occasional English. They prefer straightforward, practical answers. When asking for a status recap, they explicitly requested `SHORT ANS`. Match their requested level of detail; brief for status updates, detailed for a specification or actual implementation when needed.

Working preferences demonstrated by the conversation:

- Keep already agreed requirements and existing working features unchanged when making targeted fixes.
- Develop one architecture component at a time. Registry first; next Main LB.
- Do not force active status on create/edit or recovery.
- A blank edit password must not erase the stored password.
- Add Show/Hide to **every** credential field, not just the obvious secret fields.
- Use real SweetAlert2 consistently, not custom lookalikes or native browser alerts.
- Keep admin UI polished: fixed sidebar, capitalized tabs, skeleton, filters/search, well-placed health URL control.
- Provide usable code/files when implementation is requested. Previous interactions used downloadable ZIPs, so preserve correct package directory structure and include needed files.
- Do not claim a feature or build is complete merely because a ZIP was produced. The user has experienced broken syntax, incomplete changes, and download issues.
- When a file link fails, verify the file and regenerate/repackage if feasible rather than repeatedly asserting the same broken link will work.
- Avoid unnecessary redesign or new dependencies except where requested/needed. SweetAlert2 is explicitly requested.
- Do not ask for details already supplied in the uploaded project or architecture notes. Inspect the materials first.
- This transfer request explicitly says not to invent missing information. Clearly state unknowns and blockers.

The user's actual language in the latest status questions included `Registry server done akhon konta bolo?` and `KEMON ACHE? LAST KOTOTUKU KAJ HOYECHILO?? SHORT ANS`. The answer at that point: Registry done at milestone level, Main LB next and not started, latest ZIP runtime unverified.

## 11. Original uploaded files and historical generated archives

### 11.1 Original user uploads

The conversation file inventory returned these exact filenames and byte sizes. All eight were attempted for retrieval during this handover; none could be accessed. The descriptions below distinguish known subject from filename-based inference. Re-upload the actual files in the new account if available.

| Original file | Size (bytes) | Known purpose / limitations |
|---|---:|---|
| `video_architecture_clear_notes(1).docx` | 48,858 | Original video architecture notes; important source for Main LB and broader component design. Actual contents unavailable now. |
| `a55623ab-c6e7-43db-8167-08f7d519825d.png` | 66,323 | Earlier user-uploaded image. Its visual contents could not be recovered; do not assume it is a diagram or screenshot. |
| `registry-server(1).zip` | 37,084 | Earlier Registry project ZIP, inferred from filename. Exact contents/version unavailable. |
| `registry-server-frontend.zip` | 16,652 | Earlier Registry frontend ZIP, inferred from filename. Exact contents unavailable. |
| `REGISTRY_SERVER.zip` | 60,707 | Registry project archive, apparently a later iteration. Contents unavailable. |
| `REGISTRY_SERVER(1).zip` | 62,124 | Later named Registry archive. Contents unavailable. |
| `REGISTRY SERVER.txt` | 1,305 | Registry-related text notes; exact fields or instructions cannot be recovered from this file in the current session. |
| `REGISTRY_SERVER(2).zip` | 63,485 | Latest original uploaded archive by upload order. May not contain subsequent assistant changes; compare to the user's working files. |

The files were originally uploaded between 26 and 29 September 2026 (UTC upload dates). The architecture notes and text notes should be read first when restoring exact requirements; the user's current local full project is the primary code reference. An earlier answer cited the architecture notes as supporting Main LB's responsibility to select healthy Stream/Download/Metadata LBs from Registry status information. That citation was historical; its source cannot be reopened here, so do not treat it as a fresh verification.

### 11.2 Previously generated ZIP names (historical references only)

| Archive | Intended contents / change | Known limitation |
|---|---|---|
| `REGISTRY_SERVER_status_password_fixed.zip` | Status selection and blank-password edit fixes | Earlier backend version reused later; exact full source unavailable now |
| `REGISTRY_SERVER_validation_fixed.zip` | Required-field validation change | Introduced JSX extra-brace error |
| `REGISTRY_SERVER_frontend_syntax_fixed.zip` | Removed JSX syntax error | User said all OK afterward; production build not verified here |
| `REGISTRY_SERVER_premium_ui.zip` | Initial password/token eye toggles, styled toasts and custom confirmation modal | User rejected incomplete field coverage and requested SweetAlert2; Vite build unavailable; packaging layout concern |
| `REGISTRY_SERVER_sweetalert_credentials_recover_fixed.zip` | All eight credential toggles, SweetAlert2, backend recovery as inactive | Latest named final package; download failure reported; runtime not verified; potentially incomplete frontend layout and mixed backend revision |

These historical filenames are provided for identification only. The old sandbox links do not transfer to another account/session, and the files were not present in the current filesystem. This Markdown handover does not include their bytes or a reconstructed ZIP. Re-upload a working copy rather than assume any historical link will work.

## 12. Copy/paste starter instruction for the next ChatGPT account

After uploading this Markdown document and the working project/architecture notes, the user can send:

> Read the attached project context transfer document and my uploaded Registry source/architecture files. Continue my existing project, not a new project. Registry Server is already done at the milestone level. First inspect the actual source and extract the exact Registry internal API contract, server types, health/status fields, quota selection criteria and quota field names, and HMAC/mTLS authentication details needed for Main LB. Do not invent missing specifications or repeat questions answered in the files. Preserve all existing confirmed requirements, including inactive recovery, all eight credential Show/Hide controls, SweetAlert2, custom health URL and blank password preservation. Tell me briefly if there are any integration blockers, then proceed with Main LB design and implementation according to my architecture notes. Keep your answers direct, in Bangla/Banglish when I use it. When delivering code, use the correct project layout and verify actual builds/tests where possible; disclose any checks that could not be run.

If the new account receives only this Markdown and not the source files, it can discuss the known architecture and prepare a provisional Main LB design, but must not claim exact compatibility or reconstruct missing Registry schema/API details as if they were known. The next essential input for actual integration is the latest working Registry project plus the original architecture specification.

---

**End of handover.** Current project state: Registry Server milestone complete by the user's decision; latest generated changes not independently runtime-verified; Main LB is the next task.
