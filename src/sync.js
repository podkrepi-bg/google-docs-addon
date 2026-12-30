/**
 * Copies linked documents to the descriptions of their draft campaigns.
 *
 * Google Docs has no edit event, so one time-driven trigger, owned by a shared account, looks
 * for changed documents every minute. Coordinators don't need the document or the sidebar open.
 * See links.js for where the links are kept.
 */

const TIMER_PROPERTY = 'timer'
/** Same limit as the campaign form of the site */
const MAX_DESCRIPTION_LENGTH = 60000
/** The API refuses larger requests */
const MAX_REQUEST_BYTES = 100 * 1024
const RETRY_MS = 10 * 60 * 1000
const CLEANUP_MS = 60 * 60 * 1000
/** Apps Script stops a run after 6 minutes. The documents left over are handled by the next run. */
const MAX_RUN_MS = 4 * 60 * 1000

/** Run once in the script editor, signed in as the shared account */
function setUpTimer() {
  const handler = 'syncChangedDocuments'
  if (!ScriptApp.getProjectTriggers().some((item) => item.getHandlerFunction() === handler)) {
    ScriptApp.newTrigger(handler).timeBased().everyMinutes(1).create()
  }
  withScriptLock(20000, moveLinksToDrive)
  Logger.log(
    getPodkrepiService().hasAccess()
      ? 'The timer is running.'
      : 'The timer is running. Now sign in to Podkrepi.bg at ' + getAuthorizationUrl(),
  )
}

/** Run one of these two in the script editor, signed in as the account that runs the timer */
function setUpDevelopment() {
  setUp('https://dev.podkrepi.bg', 'webapp-dev')
}

/** Use a separate script for production: the links of a script belong to one site */
function setUpProduction() {
  setUp('https://podkrepi.bg', 'webapp')
}

/** Signs in to production and reads the campaigns. Saves no settings and starts no timer. */
function checkProduction() {
  const apiUrl = 'https://podkrepi.bg/api/v1'
  const token = exchangeGoogleToken(apiUrl)
  if (!token) return Logger.log('Sign-in failed, see the error above.')
  const result = readResponse(
    UrlFetchApp.fetch(apiUrl + '/campaign/list-all', {
      headers: { Authorization: 'Bearer ' + token.accessToken },
      muteHttpExceptions: true,
    }),
  )
  Logger.log(
    result.ok
      ? `Production access works: ${result.data.length} campaigns can be read.`
      : 'Signed in, but reading the campaigns failed: ' + result.code,
  )
}

/** @param {string} site @param {string} realm */
function setUp(site, realm) {
  const properties = PropertiesService.getScriptProperties()
  const current = properties.getProperty('SITE_URL')
  if (current && current !== site) throw new Error('This script is already set up for ' + current)
  properties.setProperties({
    API_URL: site + '/api/v1',
    SITE_URL: site,
    KEYCLOAK_REALM_URL: 'https://keycloak.podkrepi.bg/realms/' + realm,
    KEYCLOAK_CLIENT_ID: 'google-docs-addon',
    GOOGLE_SIGN_IN: 'true',
  })
  // A new token, so that a role that was just added counts
  googleSignIn.reset()
  setUpTimer()
  const result = callApi('get', '/campaign/list-all')
  Logger.log(result.ok ? 'Podkrepi.bg access works.' : 'Podkrepi.bg access failed: ' + result.code)
}

/** Called by the timer */
function syncChangedDocuments() {
  // Another run is still busy, or a coordinator is syncing by hand
  withScriptLock(0, () => {
    const started = Date.now()
    const timer = readTimer()
    let error = null
    try {
      if (!getPodkrepiService().hasAccess()) {
        error = 'not_connected'
      } else {
        const documents = findLinkedDocuments()
        markSeen(documents)
        const cleanup = started - (timer.cleanedAt || 0) >= CLEANUP_MS
        if (cleanup && pausePublished(documents)) timer.cleanedAt = started
        for (const document of documents.filter(needsSync)) {
          if (Date.now() - started > MAX_RUN_MS) break
          syncDocument(document.docId, document.link, { modifiedTime: document.modifiedTime })
        }
      }
    } catch (exception) {
      console.error(exception)
      error = 'google_unavailable'
    }
    saveProperty(TIMER_PROPERTY, { ...timer, ranAt: started, error })
  })
}

/** Changed since the last sync, or failed and due for a retry. @param {LinkedDocument} document */
function needsSync({ docId, link, modifiedTime }) {
  if (link.status !== 'active') return false
  const state = readStates()[docId] || {}
  if (state.lastError) return Date.now() - (state.attemptedAt || 0) >= RETRY_MS
  return modifiedTime !== state.modifiedTime
}

/**
 * Stops checking documents of campaigns that were published or deleted. False if it failed.
 * @param {LinkedDocument[]} documents
 */
function pausePublished(documents) {
  const campaigns = callApi('get', '/campaign/list-all')
  if (!campaigns.ok) return false
  const drafts = new Set(
    campaigns.data
      .filter((/** @type {any} */ campaign) => campaign.state === 'draft')
      .map((/** @type {any} */ campaign) => campaign.id),
  )
  for (const document of documents) {
    if (drafts.has(document.link.campaignId)) continue
    try {
      document.link = saveLink(document.docId, { ...document.link, status: 'paused' })
    } catch (error) {
      // Each sync checks the campaign as well, so nothing is copied in the meantime
      console.error(error)
    }
  }
  return true
}

/**
 * Must be called with the script lock.
 * @param {string} docId
 * @param {CampaignLink} link
 * @param {{modifiedTime?: string, overwrite?: boolean}} options overwrite replaces a
 *   description that was edited on the site
 */
function syncDocument(docId, link, { modifiedTime, overwrite = false }) {
  /** @type {SyncResult} */
  let result
  try {
    result = copyDocument(docId, link, overwrite)
  } catch (/** @type {any} */ error) {
    // One broken document must not stop the others
    console.error(error)
    result = error.code
      ? { lastError: error.code }
      : { lastError: 'unexpected_error', errorDetail: describeError(error) }
  }
  const { linkSaved, ...state } = result
  saveState(docId, {
    lastError: null,
    errorDetail: '',
    ...state,
    campaignId: link.campaignId,
    attemptedAt: Date.now(),
    // Saving the link can change the modified time of the document. That can't be told apart from
    // an edit made at the same moment, so the next run looks at the document once more.
    modifiedTime: linkSaved ? undefined : modifiedTime,
  })
}

/** Without the paths of addresses, because Google's image links work for anybody. @param {any} error */
function describeError(error) {
  return String(error).replace(/(https?:\/\/[^/\s]+)\S*/g, '$1').slice(0, 300)
}

/**
 * @typedef {{lastError?: string, errorDetail?: string, warnings?: string[], linkSaved?: boolean}} SyncResult
 * @param {string} docId @param {CampaignLink} link @param {boolean} overwrite @returns {SyncResult}
 */
function copyDocument(docId, link, overwrite) {
  let linkSaved = false
  const update = (/** @type {Partial<CampaignLink>} */ changes) => {
    link = saveLink(docId, { ...link, ...changes })
    linkSaved = true
  }
  const stop = (/** @type {CampaignLink['status']} */ status) => {
    if (link.status !== status) update({ status })
    return { linkSaved }
  }
  const fail = (/** @type {string} */ code) => ({ lastError: code })

  const campaign = readCampaign(link.campaignId)
  if (!campaign.ok) return fail(campaign.code)
  if (campaign.data.state !== 'draft') return stop('paused')
  if (!overwrite && !link.written.includes(fingerprint(campaign.data.description))) {
    return stop('conflict')
  }

  const document = readDocument(docId)
  if (!document.ok) return fail(document.code)
  const tab = findDocumentTab(document.data, link.tabId)
  if (!tab) return fail('tab_not_found')

  const images = copyImages(findImages(tab), campaign.data)
  if (!images.ok) return fail(images.code)
  const { html, warnings } = convertTab(tab, images.data)
  // An emptied document is more likely a mistake than a wish to delete the campaign text
  if (!html && describeContent(campaign.data.description)) return fail('document_empty')
  const size = Utilities.newBlob(JSON.stringify({ description: html })).getBytes().length
  if (html.length > MAX_DESCRIPTION_LENGTH || size > MAX_REQUEST_BYTES) {
    return fail('document_too_long')
  }

  const written = fingerprint(html)
  if (written !== fingerprint(campaign.data.description)) {
    // Reading the document takes a while. Look again, so that a campaign published
    // or edited in the meantime is not overwritten.
    const latest = readCampaign(link.campaignId)
    if (!latest.ok) return fail(latest.code)
    if (latest.data.state !== 'draft') return stop('paused')
    if (latest.data.description !== campaign.data.description) return stop('conflict')
    // Remember the new text first. If the answer of the API gets lost,
    // our own text must not look like an edit made on the site.
    update({ written: [...link.written.slice(-1), written] })
    const saved = callApi('patch', '/campaign/' + link.campaignId, { description: html })
    if (!saved.ok) return fail(saved.code)
    update({ status: 'active', written: [written], lastSyncedAt: new Date().toISOString() })
  } else if (link.status !== 'active' || !link.lastSyncedAt) {
    update({ status: 'active', written: [written], lastSyncedAt: new Date().toISOString() })
  }
  deleteUnusedImages(campaign.data.campaignFiles || [], html)
  return { warnings, linkSaved }
}

/** @param {string} campaignId */
function readCampaign(campaignId) {
  return callApi('get', '/campaign/byId/' + campaignId)
}

/** @param {string} docId @returns {ApiResult} */
function readDocument(docId) {
  // Suggestions that nobody has accepted yet must not reach the site
  return callGoogle(
    'get',
    `https://docs.googleapis.com/v1/documents/${docId}?includeTabsContent=true&suggestionsViewMode=PREVIEW_WITHOUT_SUGGESTIONS`,
  )
}

/**
 * Google's image links expire after 30 minutes, so the images are uploaded to the campaign.
 * The hash in the file name finds the ones that are already there.
 * @param {Record<string, string>} images Google's addresses by object ID
 * @param {any} campaign
 * @returns {{ok: true, data: Record<string, string>} | {ok: false, code: string}} site addresses
 */
function copyImages(images, campaign) {
  const ids = Object.keys(images)
  if (!ids.length) return { ok: true, data: {} }
  /** @type {Record<string, string>} */
  const fileIds = {}
  for (const file of campaign.campaignFiles || []) fileIds[file.filename] = file.id

  /** @type {Record<string, string>} */
  const urls = {}
  const responses = UrlFetchApp.fetchAll(
    ids.map((id) => ({ url: images[id], muteHttpExceptions: true })),
  )
  for (const [index, response] of responses.entries()) {
    if (response.getResponseCode() !== 200) return { ok: false, code: 'google_unavailable' }
    const original = response.getBlob()
    // The API accepts only these two types
    const accepted = ['image/png', 'image/jpeg'].includes(original.getContentType() || '')
    let image = original
    try {
      if (!accepted) image = original.getAs('image/png')
    } catch (error) {
      // Left out, and the sidebar says so. Trying again would not help.
      console.warn(`Can't convert ${original.getContentType()}: ${error}`)
      continue
    }
    const extension = image.getContentType() === 'image/jpeg' ? '.jpg' : '.png'
    const name = sha256(original.getBytes()) + extension
    if (!fileIds[name]) {
      const uploaded = callApi('post', '/campaign-file/' + campaign.id, {
        file: image.setName(name),
        // The site shows files with the role campaignPhoto in the photo gallery as well
        roles: 'document',
      })
      if (!uploaded.ok) return uploaded
      fileIds[name] = uploaded.data[0]
    }
    urls[ids[index]] = `${getConfig().siteUrl}/api/v1/campaign-file/${fileIds[name]}`
  }
  return { ok: true, data: urls }
}

/**
 * Deletes images that were removed from the document. Only the add-on names files after their
 * hash, so files added on the site stay. A failed delete is tried again at the next sync.
 * @param {{id: string, filename: string}[]} files files of the campaign before this sync
 * @param {string} html the saved description
 */
function deleteUnusedImages(files, html) {
  for (const { id, filename } of files) {
    if (/^[0-9a-f]{64}\.(png|jpg)$/.test(filename) && !html.includes(id)) {
      callApi('delete', '/campaign-file/' + id)
    }
  }
}

/** @param {string | null} html */
function fingerprint(html) {
  return sha256(Utilities.newBlob(describeContent(html)).getBytes())
}

/** @param {number[]} bytes */
function sha256(bytes) {
  return Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256, bytes)
    .map((byte) => (byte & 255).toString(16).padStart(2, '0'))
    .join('')
}

/**
 * @template T
 * @param {number} waitMs
 * @param {() => T} action
 * @returns {T | null} null when the lock is taken
 */
function withScriptLock(waitMs, action) {
  const lock = LockService.getScriptLock()
  if (!lock.tryLock(waitMs)) return null
  try {
    return action()
  } finally {
    lock.releaseLock()
  }
}

/** @returns {{ranAt?: number, cleanedAt?: number, error?: string | null}} */
function readTimer() {
  return JSON.parse(PropertiesService.getScriptProperties().getProperty(TIMER_PROPERTY) || '{}')
}

/** @param {string} key @param {object} value */
function saveProperty(key, value) {
  PropertiesService.getScriptProperties().setProperty(key, JSON.stringify(value))
}
