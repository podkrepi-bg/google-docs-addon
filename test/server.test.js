const { test } = require('node:test')
const assert = require('node:assert')
const fs = require('node:fs')
const path = require('node:path')
const vm = require('node:vm')
const { load, plain } = require('./fakes')

test('turns API errors into codes', () => {
  const { context, world } = load()
  for (const [status, code] of [
    [404, 'campaign_not_found'],
    [409, 'duplicate_title'],
    [413, 'document_too_long'],
    [400, 'invalid_form'],
    [401, 'not_connected'],
    [403, 'forbidden'],
    [502, 'api_unavailable'],
  ]) {
    world.respond = () => [status, '<html>error</html>']
    assert.deepEqual(plain(context.readCampaign('c1')), { ok: false, code })
  }
})

test('does not call the API without a sign-in', () => {
  const { context, world } = load({ connected: false })
  assert.equal(context.readCampaign('c1').code, 'not_connected')
  assert.equal(context.getFormOptions().code, 'not_connected')
  assert.equal(world.requests.length, 0)
})

test('passes only names and IDs to the sidebar', () => {
  const person = { firstName: 'Мария', lastName: 'Иванова', email: 'maria@example.com' }
  const { context, world } = load()
  world.respond = (method, url) => {
      if (url.endsWith('/campaign-types')) return [200, '[{"id":"t","name":"Лечение"}]']
      if (url.endsWith('/organizer/list')) return [200, JSON.stringify([{ id: 'o', person }])]
      return [200, JSON.stringify([
        { id: 'p', person, company: null, privateData: 'secret' },
        { id: 'c', person: null, company: { companyName: 'Болница' } },
      ])]
  }
  assert.deepEqual(plain(context.getFormOptions().data), {
    types: [{ id: 't', name: 'Лечение' }],
    beneficiaries: [{ id: 'c', name: 'Болница' }, { id: 'p', name: 'Мария Иванова' }],
    organizers: [{ id: 'o', name: 'Мария Иванова' }],
  })
})

test('uses a new PKCE verifier each time and sends no client secret', () => {
  const { context, oauth } = load()
  const first = context.getAuthorizationUrl()
  assert.match(first, /\/[0-9a-f]{64}$/)
  assert.notEqual(first, context.getAuthorizationUrl())
  assert.deepEqual(plain(oauth.payloadHandler({ code: 'c', client_secret: undefined })), { code: 'c' })
})

test('Google sign-in exchanges the Google token once, and retries after linking', () => {
  const { context, world } = load({ connected: false, campaigns: { c1: { id: 'c1' } } })
  world.properties.GOOGLE_SIGN_IN = 'true'
  const answers = [[409, {}], [201, { accessToken: 'podkrepi-token', expires: 300 }]]
  world.respond = (method, route) => (route === '/provider-login' ? answers.shift() : null)
  assert.equal(context.readCampaign('c1').ok, true)
  assert.equal(context.readCampaign('c1').ok, true)
  const logins = world.requests.filter(({ url }) => url.endsWith('/provider-login'))
  assert.equal(logins.length, 2)
  assert.deepEqual(JSON.parse(logins[1].payload), {
    provider: 'google', providerToken: 'google-token', userId: '1',
    email: 'a@example.org', name: 'A', picture: 'https://picture/a',
  })
  // Only the exchange gets the Google token, the rest of the API gets its own
  assert.equal(world.requests.at(-1).headers.Authorization, 'Bearer podkrepi-token')
})

test('the production check only signs in and reads', () => {
  const { context, world } = load({ campaigns: { c1: { id: 'c1' } } })
  const before = { ...world.properties }
  world.respond = (method, route) =>
    route === '/provider-login' ? [201, { accessToken: 'live', expires: 300 }] : null
  context.checkProduction()
  assert.deepEqual(world.log, ['Production access works: 1 campaigns can be read.'])
  assert.deepEqual(world.requests.map(({ method = 'get', url }) => method + ' ' + url), [
    'get https://www.googleapis.com/oauth2/v3/userinfo',
    'post https://podkrepi.bg/api/v1/provider-login',
    'get https://podkrepi.bg/api/v1/campaign/list-all',
  ])
  assert.deepEqual(world.properties, before)
  assert.deepEqual(world.cache, {})
})

test('Google sign-in that fails means not connected', () => {
  const { context, world } = load()
  world.properties.GOOGLE_SIGN_IN = 'true'
  world.respond = () => [500, {}]
  assert.equal(context.readCampaign('c1').code, 'not_connected')
  assert.equal(context.isConnected(), false)
})

test('has every text in both languages', () => {
  const html = fs.readFileSync(path.join(__dirname, '../src/sidebar.html'), 'utf8')
  const source = html.match(/const TEXT = (\{[\s\S]*?\n {6}\})\n/)[1]
  const { bg, en } = vm.runInNewContext(`(${source})`)
  assert.deepEqual(plain(Object.keys(bg)), plain(Object.keys(en)))
  for (const [, key] of html.matchAll(/data-t="(\w+)"/g)) assert.ok(en[key], key)
  const server = ['main', 'api', 'sync'].map((name) => fs.readFileSync(path.join(__dirname, `../src/${name}.js`), 'utf8')).join()
  for (const [, code] of server.matchAll(/(?:code: |fail\(|warnings\.add\()'(\w+)'/g)) {
    assert.ok(en[code] || code === 'document_not_linked', code)
  }
})

test('the manifest allows both addresses that Google serves document images from', () => {
  const { urlFetchWhitelist } = require('../src/appsscript.json')
  assert.ok(urlFetchWhitelist.includes('https://docs.google.com/'))
  assert.ok(urlFetchWhitelist.includes('https://*.googleusercontent.com/'))
})
