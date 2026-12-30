const { test } = require('node:test')
const assert = require('node:assert')
const { load, text, paragraph, documentOf, inlineImage, plain } = require('./fakes')

const MINUTE = 60 * 1000

/** A draft campaign linked to doc-1 and synced once */
function linked(description = '<p>old</p>') {
  const fake = load({
    campaigns: { c1: { id: 'c1', title: 'Campaign', state: 'draft', description, campaignFiles: [] } },
    documents: { 'doc-1': { modifiedTime: '1', body: documentOf(paragraph('first')) } },
  })
  const { context, world } = fake
  assert.equal(context.linkCampaign('c1', 't.0').data.status, 'active')
  const tick = () => {
    world.now += MINUTE
    context.syncChangedDocuments()
  }
  tick()
  const edit = (...content) => {
    const document = world.documents['doc-1']
    document.modifiedTime += '1'
    document.body = documentOf(...content.map((item) => (typeof item === 'string' ? paragraph(item) : item)))
  }
  return { ...fake, tick, edit, campaign: world.campaigns.c1, link: () => context.getLink().data, saved: () => world.documents['doc-1'].appProperties }
}
const patches = (world) => world.requests.filter((request) => request.method === 'patch').length

test('creates a draft campaign from the document', () => {
  const { context, world } = load({
    documents: { 'doc-1': { modifiedTime: '1', body: documentOf(paragraph('Здравейте')) } },
  })
  const form = { title: 'Помощ за Мария', campaignTypeId: 't', beneficiaryId: 'b', organizerId: 'o', targetAmount: 1000.55, tabId: 't.0' }
  const result = context.createCampaign(form)
  assert.equal(result.data.status, 'active')
  const { tabId, ...sent } = form
  assert.deepEqual(plain(world.campaigns.new), {
    ...sent, id: 'new', slug: 'pomosh-za-mariya', essence: '', currency: 'EUR', state: 'draft',
    targetAmount: 100055, description: '<p>Здравейте</p>', campaignFiles: [],
  })
  assert.equal(context.createCampaign(form).code, 'document_already_linked')
})

test('copies an edit within a minute and is idle otherwise', () => {
  const { world, campaign, tick, edit } = linked()
  edit('second')
  tick()
  assert.equal(campaign.description, '<p>second</p>')
  tick()
  world.requests.length = 0
  tick()
  assert.deepEqual(world.requests.map((request) => new URL(request.url).pathname), ['/drive/v3/files'])
})

test('never changes a published campaign, also not by hand', () => {
  const { context, campaign, tick, edit, link } = linked()
  campaign.state = 'active'
  edit('second')
  tick()
  assert.equal(link().status, 'paused')
  context.syncNow(true)
  assert.equal(campaign.description, '<p>first</p>')

  campaign.state = 'draft'
  tick()
  assert.equal(campaign.description, '<p>first</p>', 'does not resume by itself')
  context.syncNow(false)
  assert.equal(campaign.description, '<p>second</p>')
})

test('does not overwrite a campaign that is published during a sync', () => {
  const { world, campaign, tick, edit, link } = linked()
  edit('second')
  world.beforeDocumentRead = () => (campaign.state = 'active')
  tick()
  assert.equal(campaign.description, '<p>first</p>')
  assert.equal(link().status, 'paused')
})

test('pauses published campaigns without an edit', () => {
  const { world, campaign, tick, saved } = linked()
  campaign.state = 'active'
  world.now += 60 * MINUTE
  tick()
  assert.equal(saved().status, 'paused')
})

test('stops on text edited on the site until told to overwrite it', () => {
  const { context, campaign, tick, edit, link } = linked()
  campaign.description = '<p>edited on site</p>'
  edit('second')
  tick()
  assert.equal(link().status, 'conflict')
  assert.equal(campaign.description, '<p>edited on site</p>')
  context.syncNow(true)
  assert.equal(campaign.description, '<p>second</p>')
})

test('its own text is no conflict when the answer of the API got lost', () => {
  const { world, campaign, tick, edit, link } = linked()
  edit('second')
  world.respond = (method, route) => {
    if (method !== 'patch') return null
    campaign.description = '<p>second</p>'
    return [504, 'timeout']
  }
  tick()
  assert.equal(link().status, 'error')
  world.respond = null
  edit('third')
  world.now += 10 * MINUTE
  tick()
  assert.equal(link().status, 'active')
  assert.equal(campaign.description, '<p>third</p>')
})

test('keeps the campaign text when the document is empty or too long', () => {
  const { world, campaign, tick, edit, link } = linked()
  const expectError = (code) => {
    world.now += 10 * MINUTE
    tick()
    assert.equal(link().lastError, code)
    assert.equal(campaign.description, '<p>first</p>')
  }
  edit('')
  expectError('document_empty')
  edit('x'.repeat(60000))
  expectError('document_too_long')
  edit('ж'.repeat(55000)) // short enough for the site, too large for the API
  expectError('document_too_long')
})

test('uploads each image once and uses its address on the site', () => {
  const { world, campaign, tick, edit } = linked()
  const withImages = (words, ...uris) => {
    edit(words, { paragraph: { elements: uris.map((_, i) => ({ inlineObjectElement: { inlineObjectId: 'i' + i } })) } })
    world.documents['doc-1'].body.tabs[0].documentTab.inlineObjects = Object.fromEntries(
      uris.map((uri, i) => ['i' + i, inlineImage(uri)]),
    )
  }
  withImages('a', 'https://image/1.png', 'https://image/2.gif')
  tick()
  const images =
    '<p><img src="https://site/api/v1/campaign-file/file1" width="100"><img src="https://site/api/v1/campaign-file/file2" width="100"></p>'
  assert.equal(campaign.description, '<p>a</p>' + images)
  assert.match(campaign.campaignFiles[1].filename, /^[0-9a-f]{64}\.png$/)
  assert.equal(campaign.campaignFiles[1].role, 'document', 'not in the photo gallery')
  withImages('b', 'https://image/1.png', 'https://image/2.gif')
  tick()
  assert.equal(campaign.description, '<p>b</p>' + images)
  assert.equal(world.uploads, 2)
})

const image = (uri) => ({
  content: { paragraph: { elements: [{ inlineObjectElement: { inlineObjectId: 'i' } }] } },
  objects: { i: inlineImage(uri) },
})
const addImage = ({ world, edit }, words, uri) => {
  const { content, objects } = image(uri)
  edit(words, content)
  world.documents['doc-1'].body.tabs[0].documentTab.inlineObjects = objects
}

test('deletes its own images when they leave the document, and nothing else', () => {
  const fake = linked()
  const { world, campaign, tick, edit } = fake
  const names = () => campaign.campaignFiles.map((file) => file.id)
  campaign.campaignFiles.push({ id: 'site', filename: 'photo.png' })
  addImage(fake, 'a', 'https://image/1.png')
  tick()
  assert.deepEqual(names(), ['site', 'file1'])

  // The text can't be saved, so the old image is still in use
  world.respond = (method) => (method === 'patch' ? [502, {}] : null)
  addImage(fake, 'b', 'https://image/2.png')
  tick()
  assert.ok(names().includes('file1'))

  // Saved, but the delete fails
  world.respond = (method) => (method === 'delete' ? [502, {}] : null)
  world.now += 10 * MINUTE
  tick()
  assert.deepEqual(names(), ['site', 'file1', 'file2'])
  assert.equal(fake.link().status, 'active')

  world.respond = null
  edit('only text')
  tick()
  assert.deepEqual(names(), ['site'])
  assert.equal(campaign.description, '<p>only text</p>')

  addImage(fake, 'back', 'https://image/1.png')
  tick()
  assert.equal(names().length, 2)
  campaign.state = 'active'
  edit('published')
  tick()
  assert.equal(names().length, 2)
})

test('leaves out an image that cannot be converted and copies the rest', () => {
  const fake = linked()
  addImage(fake, 'second', 'https://image/1.heic')
  fake.tick()
  assert.equal(fake.campaign.description, '<p>second</p>')
  assert.deepEqual(fake.link().warnings, ['image'])
  assert.equal(fake.link().status, 'active')
})

test('a crash is shown without the address of the image, spares the others, and is retried', () => {
  const fake = linked()
  const { context, world, campaign, tick, link } = fake
  world.campaigns.c2 = { id: 'c2', title: 'Other', state: 'draft', description: 'old', campaignFiles: [] }
  world.documents.zzz = {
    modifiedTime: 'y', body: documentOf(paragraph('other')),
    appProperties: { ...fake.saved(), docId: 'zzz', campaignId: 'c2', written: context.fingerprint('old') },
  }
  addImage(fake, 'second', 'https://broken/secret')
  tick()
  assert.equal(world.campaigns.c2.description, '<p>other</p>')
  assert.equal(campaign.description, '<p>first</p>')
  const shown = context.getLink().data
  assert.equal(shown.status, 'error')
  assert.equal(shown.errorDetail, 'Error: Not permitted: https://broken')
  assert.equal(shown.timerProblem, false)
  addImage(fake, 'second', 'https://image/1.png')
  world.now += 10 * MINUTE
  tick()
  assert.equal(link().status, 'active')
  assert.equal(link().errorDetail, '')
  assert.match(campaign.description, /campaign-file\/file1/)
})

test('one broken document does not stop the others, and is retried later', () => {
  const { context, world, campaign, tick, edit, saved } = linked()
  world.documents.aaa = { modifiedTime: 'y', body: {}, appProperties: { ...saved(), docId: 'aaa', campaignId: 'gone' } }
  edit('second')
  tick()
  assert.equal(campaign.description, '<p>second</p>')
  assert.equal(context.readStates().aaa.lastError, 'campaign_not_found')
  world.requests.length = 0
  tick()
  assert.ok(!world.requests.some((request) => request.url.includes('gone')))
  assert.equal(context.getLink().data.timerProblem, false)
})

test('reports a timer that is signed out or stopped', () => {
  const { context, world, tick, campaign, edit } = linked()
  world.connected = false
  edit('second')
  tick()
  assert.equal(campaign.description, '<p>first</p>')
  world.connected = true
  assert.equal(context.getLink().data.timerProblem, true)
  tick()
  assert.equal(context.getLink().data.timerProblem, false)
  world.now += 20 * MINUTE
  assert.equal(context.getLink().data.timerProblem, true)
})

test('waits while another run holds the lock', () => {
  const { context, world, tick, edit } = linked()
  edit('second')
  const before = patches(world)
  world.lockTaken = true
  tick()
  assert.equal(patches(world), before)
  assert.equal(context.syncNow(false).code, 'busy')
})

test('links only drafts that no other document uses', () => {
  const { context, world } = linked()
  world.campaigns.c2 = { id: 'c2', title: 'Two', state: 'draft', description: '' }
  world.campaigns.c3 = { id: 'c3', title: 'Three', state: 'active', description: 'live' }
  assert.deepEqual(plain(context.getCampaignOptions().data), [{ id: 'c2', name: 'Two' }])
  context.unlinkCampaign()
  assert.deepEqual(world.documents['doc-1'].appProperties, {})
  world.documents.other = { modifiedTime: '1', body: {}, appProperties: { docId: 'other', campaignId: 'c1', status: 'active' } }
  context.syncChangedDocuments()
  assert.equal(context.linkCampaign('c1', 't.0').code, 'campaign_already_linked')
  assert.equal(context.linkCampaign('c3', 't.0').code, 'campaign_not_draft')
  assert.equal(world.campaigns.c3.description, 'live')
})

test('says so when the timer cannot open or change the document', () => {
  const { world, campaign, tick, edit, link } = linked()
  world.documents['doc-1'].readOnly = true
  edit('second')
  tick()
  assert.equal(link().lastError, 'document_not_editable')
  assert.equal(campaign.description, '<p>first</p>')

  world.documents['doc-1'].readOnly = false
  world.now += 10 * MINUTE
  tick()
  assert.equal(link().status, 'active')
  world.documents['doc-1'].notShared = true
  tick()
  assert.equal(link().status, 'active', 'the search can be late')
  world.now += 20 * MINUTE
  tick()
  assert.equal(link().lastError, 'document_not_accessible')
})

test('a copy of a linked document does not touch the campaign', () => {
  const { context, world, campaign, tick } = linked()
  world.documents.copy = { ...world.documents['doc-1'], modifiedTime: '9', body: documentOf(paragraph('copy')) }
  tick()
  assert.equal(campaign.description, '<p>first</p>')
  assert.equal(context.readLink('copy'), null)
})

test('copies an edit that was made during a sync', () => {
  const { world, campaign, tick, edit } = linked()
  edit('second')
  world.respond = (method) => {
    if (method === 'patch') edit('third')
    return null
  }
  tick()
  world.respond = null
  assert.equal(campaign.description, '<p>second</p>')
  tick()
  assert.equal(campaign.description, '<p>third</p>')
})

test('a lost cache changes nothing', () => {
  const { world, campaign, tick, edit, link } = linked()
  const before = patches(world)
  world.cache = {}
  tick()
  assert.equal(patches(world), before)
  assert.equal(link().status, 'active')
  world.cache = {}
  edit('second')
  tick()
  assert.equal(campaign.description, '<p>second</p>')
})

test('finds the documents on all pages of the search', () => {
  const { context, world } = linked()
  world.pageSize = 2
  for (const id of ['d2', 'd3', 'd4', 'd5']) {
    world.documents[id] = { modifiedTime: '1', appProperties: { docId: id, campaignId: id, status: 'active' } }
  }
  assert.equal(context.findLinkedDocuments().length, 5)
})

test('moves the links of the earlier version, and keeps those that fail', () => {
  const { context, world } = load({
    campaigns: { c1: { id: 'c1', title: 'One', state: 'draft', description: '<p>first</p>', campaignFiles: [] } },
    documents: { 'doc-1': { modifiedTime: '1', body: documentOf(paragraph('second')) } },
  })
  const old = {
    campaignId: 'c1', title: 'One', tabId: 't.0', status: 'error', lastError: 'x', warnings: [], attemptedAt: 5,
    lastSyncedAt: '2027-01-01T00:00:00.000Z', modifiedTime: '1', written: [context.fingerprint('<p>first</p>')],
  }
  world.properties['link:doc-1'] = JSON.stringify(old)
  world.properties['link:gone'] = JSON.stringify(old)
  context.moveLinksToDrive()
  assert.deepEqual(Object.keys(world.properties).filter((key) => key.startsWith('link:')), ['link:gone'])
  context.syncChangedDocuments()
  assert.equal(world.campaigns.c1.description, '<p>second</p>')
})
