function onInstall() {
  onOpen()
}

function onOpen() {
  DocumentApp.getUi().createAddonMenu().addItem('Кампания / Campaign', 'showSidebar').addToUi()
}

function showSidebar() {
  DocumentApp.getUi().showSidebar(
    HtmlService.createHtmlOutputFromFile('sidebar').setTitle('Podkrepi.bg'),
  )
}

/** Settings are script properties, so the same code serves the dev and production scripts */
function getConfig() {
  const properties = PropertiesService.getScriptProperties().getProperties()
  const read = (/** @type {string} */ name) => {
    if (!properties[name]) throw new Error(`Script property ${name} is missing, see README.md`)
    return properties[name].replace(/\/$/, '')
  }
  return {
    apiUrl: read('API_URL'),
    siteUrl: read('SITE_URL'),
    keycloakRealmUrl: read('KEYCLOAK_REALM_URL'),
    keycloakClientId: read('KEYCLOAK_CLIENT_ID'),
  }
}

// Functions below are called by the sidebar

function getState() {
  const document = DocumentApp.getActiveDocument()
  const connected = getPodkrepiService().hasAccess()
  return {
    connected,
    authorizationUrl: connected ? null : getAuthorizationUrl(),
    siteUrl: getConfig().siteUrl,
    locale: Session.getActiveUserLocale(),
    title: document.getName(),
    tabs: listTabs(document.getTabs(), 0),
    activeTabId: document.getActiveTab().getId(),
    link: connected ? getLink() : null,
    syncAccount: PropertiesService.getScriptProperties().getProperty('SYNC_ACCOUNT') || '',
  }
}

function isConnected() {
  return getPodkrepiService().hasAccess()
}

/** The link of this document with the current state of its campaign */
function getLink() {
  const link = readLink(activeDocumentId())
  if (!link) return { ok: false, code: 'document_not_linked' }
  const campaign = readCampaign(link.campaignId)
  if (!campaign.ok) return campaign
  const { id, title, state } = campaign.data
  const timer = readTimer()
  const timerStopped = Date.now() - (timer.ranAt || 0) > 15 * 60 * 1000
  return {
    ok: true,
    data: {
      // The timer notices a published campaign only when it next looks at it
      status: state === 'draft' ? link.status : 'paused',
      lastError: link.lastError,
      errorDetail: link.errorDetail || '',
      lastSyncedAt: link.lastSyncedAt,
      warnings: link.warnings,
      timerProblem: timerStopped || Boolean(timer.error),
      campaign: { id, title, state },
    },
  }
}

/** Draft campaigns that have no document yet */
function getCampaignOptions() {
  const campaigns = callApi('get', '/campaign/list-all')
  if (!campaigns.ok) return campaigns
  const linked = Object.values(readLinks()).map((link) => link.campaignId)
  return {
    ok: true,
    data: campaigns.data
      .filter((/** @type {any} */ item) => item.state === 'draft' && !linked.includes(item.id))
      .map((/** @type {any} */ item) => ({ id: item.id, name: item.title })),
  }
}

/** The lists contain personal data, so only names and IDs are passed to the sidebar */
function getFormOptions() {
  const [types, beneficiaries, organizers] = callApiAll([
    '/campaign-types',
    '/beneficiary/list',
    '/organizer/list',
  ])
  const failed = [types, beneficiaries, organizers].find((result) => !result.ok)
  if (failed) return failed
  const options = (/** @type {any} */ result, /** @type {(item: any) => string} */ name) =>
    result.data
      .map((/** @type {any} */ item) => ({ id: item.id, name: name(item) }))
      .sort((/** @type {any} */ a, /** @type {any} */ b) => a.name.localeCompare(b.name, 'bg'))
  return {
    ok: true,
    data: {
      types: options(types, (type) => type.name),
      beneficiaries: options(
        beneficiaries,
        (item) => (item.company && item.company.companyName) || personName(item.person),
      ),
      organizers: options(organizers, (item) => personName(item.person)),
    },
  }
}

/** @param {{title: string, campaignTypeId: string, beneficiaryId: string, organizerId: string, targetAmount: number, tabId: string}} form */
function createCampaign({ tabId, ...form }) {
  if (readLink(activeDocumentId())) return { ok: false, code: 'document_already_linked' }
  // The signed-in user becomes the coordinator
  const created = callApi('post', '/campaign/create-campaign', {
    ...form,
    slug: createSlug(form.title),
    essence: '',
    description: '',
    targetAmount: Math.round(form.targetAmount * 100),
    currency: 'EUR',
    state: 'draft',
  })
  return created.ok ? startSync(created.data, tabId) : created
}

/** @param {string} campaignId @param {string} tabId */
function linkCampaign(campaignId, tabId) {
  if (readLink(activeDocumentId())) return { ok: false, code: 'document_already_linked' }
  if (Object.values(readLinks()).some((link) => link.campaignId === campaignId)) {
    return { ok: false, code: 'campaign_already_linked' }
  }
  const campaign = readCampaign(campaignId)
  if (!campaign.ok) return campaign
  if (campaign.data.state !== 'draft') return { ok: false, code: 'campaign_not_draft' }
  return startSync(campaign.data, tabId)
}

/** @param {any} campaign @param {string} tabId */
function startSync(campaign, tabId) {
  saveLink(activeDocumentId(), {
    campaignId: campaign.id,
    title: campaign.title,
    tabId,
    status: 'active',
    lastError: null,
    warnings: [],
    lastSyncedAt: null,
    attemptedAt: 0,
    modifiedTime: null,
    // The coordinator agreed to replace this text
    written: [fingerprint(campaign.description)],
  })
  const synced = syncNow(false)
  // When the timer is busy, it will do the first sync a minute later
  return synced.ok ? synced : getLink()
}

/** @param {boolean} overwrite replace a description that was edited on the site */
function syncNow(overwrite) {
  const docId = activeDocumentId()
  const done = withScriptLock(20000, () => {
    const link = readLink(docId)
    return link && syncDocument(docId, link, { overwrite })
  })
  return done ? getLink() : { ok: false, code: 'busy' }
}

/** The campaign stays as it is */
function unlinkCampaign() {
  const done = withScriptLock(20000, () => {
    PropertiesService.getScriptProperties().deleteProperty(LINK_PREFIX + activeDocumentId())
    return true
  })
  return done ? { ok: true, data: null } : { ok: false, code: 'busy' }
}

function activeDocumentId() {
  return DocumentApp.getActiveDocument().getId()
}

/** The same address that the campaign form of the site would create. @param {string} title */
function createSlug(title) {
  const cyrillic = 'абвгдежзийклмнопрстуфхцчшщъыьэюя'
  const latin =
    'a b v g d e zh z i j k l m n o p r s t u f h c ch sh sh u y  e yu ya'.split(' ')
  return title
    .toLowerCase()
    .replace(/[а-я]/g, (letter) => latin[cyrillic.indexOf(letter)])
    .replace(/&/g, 'and')
    .replace(/[^a-z0-9\s-]/g, '')
    .trim()
    .replace(/[\s-]+/g, '-')
}

/**
 * @param {GoogleAppsScript.Document.Tab[]} tabs
 * @param {number} depth
 * @returns {{id: string, name: string}[]}
 */
function listTabs(tabs, depth) {
  return tabs.flatMap((tab) => [
    { id: tab.getId(), name: '– '.repeat(depth) + tab.getTitle() },
    ...listTabs(tab.getChildTabs(), depth + 1),
  ])
}

/** @param {{firstName: string, lastName: string} | null} person */
function personName(person) {
  return person ? `${person.firstName} ${person.lastName}` : '?'
}
