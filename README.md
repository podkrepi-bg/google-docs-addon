# Podkrepi.bg add-on for Google Docs

An internal add-on for the [Podkrepi.bg](https://podkrepi.bg) team. Campaign coordinators write a campaign in Google Docs, and the add-on keeps the draft on the site up to date, so nobody has to copy text and images by hand.

## What it does

1. A coordinator opens **Extensions > Podkrepi.bg > Кампания / Campaign** in a document, and creates a draft campaign or links an existing draft.
2. They close the sidebar and keep writing. About a minute after a change, the text and images are copied to the campaign description.
3. When the text is ready, the campaign is published on podkrepi.bg. The add-on stops updating it from then on.

It doesn't publish campaigns, and after creating one it changes only the description and the images in it. If somebody edits the description on the site, the sync stops until a coordinator chooses which text to keep.

To use it, a coordinator needs the add-on installed, and a Podkrepi.bg user with the same Google email and the `view-supporters` role. The account that runs the timer needs **edit** access to the document.

## How it works

Everything runs in this Apps Script project and uses the existing endpoints of `podkrepibg-api`:

- **The sidebar** is needed only to sign in, create or link a campaign, and see the status.
- **A timer** checks the linked documents every minute, with no document or sidebar open. It runs as one shared account.

| File | Content |
|---|---|
| `src/main.js` | Menu and the functions that the sidebar calls |
| `src/sync.js` | The timer, and copying one document to its campaign |
| `src/links.js` | Which document belongs to which campaign, stored on the Google Drive files |
| `src/converter.js` | Google document to HTML, and comparing two texts |
| `src/auth.js`, `src/api.js` | Sign-in and API calls |

## Development

```
npm install
npm test        # type-check and unit tests
```

## Setup

Use separate scripts and Keycloak clients for development and production.

### 1. Google account

Create the script with a Workspace account and leave its default Google Cloud project. Google then manages the consent screen, and `src/appsscript.json` turns on the Docs and Drive APIs (the code calls them by URL, but only enabled services work).

Publishing on the Marketplace needs a standard Google Cloud project instead. In it, enable the **Google Drive API** and **Google Docs API** and set the OAuth consent screen to **Internal**.

### 2. Apps Script

1. Turn on the Apps Script API at <https://script.google.com/home/usersettings> and run `npx clasp login`.
2. Copy `.clasp.example.json` to `.clasp.json` and fill in the script ID.
3. Run `npm run push`. This replaces the content of the Apps Script project.
4. In **Project Settings**, add these script properties:

| Property | Production | Development |
|---|---|---|
| `API_URL` | `https://podkrepi.bg/api/v1` | `https://dev.podkrepi.bg/api/v1` |
| `SITE_URL` | `https://podkrepi.bg` | `https://dev.podkrepi.bg` |
| `KEYCLOAK_REALM_URL` | `https://keycloak.podkrepi.bg/realms/webapp` | `https://keycloak.podkrepi.bg/realms/webapp-dev` |
| `KEYCLOAK_CLIENT_ID` | `google-docs-addon` | `google-docs-addon` |
| `SYNC_ACCOUNT` | Email of the shared account | The same |

You don't have to add these by hand: `setUpDevelopment` or `setUpProduction` in `src/sync.js` fills in the first four and starts the timer. It also sets `GOOGLE_SIGN_IN`, which signs in through the API's `provider-login` with the user's Google account, so no Keycloak client is needed. The API then receives a Google token that can also read the user's documents, which is accepted because the add-on is internal. `SYNC_ACCOUNT` is optional: the sidebar shows it when the timer can't open a document.

The link between a document and its campaign is stored on the Google Drive file of the document, in properties that only this add-on can read (`appProperties`). Earlier versions used script properties that start with `link:`. The two setup functions move those.

### 3. Keycloak client (only without `GOOGLE_SIGN_IN`)

The redirect URI is `https://script.google.com/macros/d/SCRIPT_ID/usercallback`. Create the client:

- Client ID `google-docs-addon`, OpenID Connect, access type **public**
- Only the standard flow enabled
- Valid redirect URI: exactly the address above
- Advanced settings: PKCE code challenge method `S256`
- Optional client scope `offline_access`
- Full scope allowed: off, with the realm role `view-supporters` added to the scope mappings

### 4. The timer

Use a shared team account, because the timer stops when its account is removed. The account needs:

- edit access to this script
- edit access to the campaign documents, for example through one shared drive
- a Podkrepi.bg user with the `view-supporters` role

Signed in to Google as that account, open the script editor and run `setUpDevelopment` or `setUpProduction`. The log should end with "Podkrepi.bg access works."

### 5. Try it

In the script editor, choose **Deploy > Test deployments**, add an Editor add-on test with a document, and open **Extensions > Podkrepi.bg > Campaign**.

For the team, publish it on the Google Workspace Marketplace as **Private**. That choice can't be changed later. It's an **Editor add-on** (Docs), and the images for the listing are in `marketplace/`.

### Releasing a change

1. `npm test`, then `npm run push`. **The timer uses the new code immediately.**
2. `npx clasp create-version "What changed"` prints a version number.
3. Enter that number in **Google Workspace Marketplace SDK > App Configuration**, save, and publish it from **Store Listing**. Until then the sidebar runs the old version.

## Limits

- Text of about 50,000 Cyrillic characters, because the API accepts requests of up to 100 KB.
- A few hundred linked drafts at a time, because their status has to fit in one cache entry of 100 KB. The timer finds them all with one search each minute.
- A new link can take a few minutes to show up in Google's search. The sidebar does the first sync itself.
- Tables become paragraphs. Footnotes, drawings and equations are left out. The sidebar lists what was changed.
- Copied images are stored with the role `document`, so that they don't also appear in the campaign's photo gallery. When an image is removed from the document, the add-on also deletes its file. It recognises its own files by their name, a hash of the image.
