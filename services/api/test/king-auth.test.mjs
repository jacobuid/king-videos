import { after, test } from 'node:test'
import assert from 'node:assert/strict'
import { registerHooks } from 'node:module'
import { generateKeyPair, exportJWK, SignJWT } from 'jose'
import { authorize } from '../src/auth.ts'

registerHooks({ resolve(specifier, context, next) {
  if (specifier.startsWith('.') && context.parentURL?.includes('/services/api/src/') &&
    !/\.[a-z]+$/.test(specifier)) return next(specifier + '.ts', context)
  return next(specifier, context)
} })
const { default: api } = await import('../src/index.ts')
const origin = 'https://videos.example'
const env = { WEB_ORIGINS: origin + ',http://localhost:5173', APP_SIGNING_SECRET: 'test-secret' }
const { privateKey, publicKey } = await generateKeyPair('EdDSA', { extractable: true })
const jwk = { ...await exportJWK(publicKey), kid: 'videos-test', alg: 'EdDSA', use: 'sig' }
const originalFetch = globalThis.fetch
let keyReads = 0
let centralRevoked = false
const proofs = new Map([['management', 'manage:access'], ['avatar', 'profile:kid:avatar']])
globalThis.fetch = async (url, options) => {
  if (String(url).endsWith('/jwks')) { keyReads++; return Response.json({ keys: [jwk] }) }
  if (String(url).endsWith('/get-session')) {
    assert.equal(new Headers(options.headers).get('Authorization'), 'Bearer remembered-credential')
    return centralRevoked ? new Response(null, { status: 401 })
      : Response.json({ user: { id: 'owner', emailVerified: true } })
  }
  assert.ok(String(url).endsWith('/reauthentication/consume'))
  const { proof, action } = JSON.parse(options.body)
  const allowed = proofs.get(proof) === action
  if (allowed) proofs.delete(proof)
  return Response.json({ allowed }, { status: allowed ? 200 : 403 })
}
after(() => { globalThis.fetch = originalFetch })
async function pass(overrides = {}) {
  const now = Math.floor(Date.now() / 1000)
  return new SignJWT({ iss: 'https://kingauth.app/api/browser', aud: origin, sub: 'owner',
    sid: 's1', iat: now, exp: now + 1800, kind: 'king-auth-access',
    user: { id: 'owner', emailVerified: true }, session: { id: 's1',
      createdAt: new Date().toISOString(), expiresAt: new Date(Date.now() + 86400000).toISOString() },
    ...overrides,
  }).setProtectedHeader({ alg: 'EdDSA', kid: 'videos-test' }).sign(privateKey)
}
const valid = await pass()
const request = (headers = {}) => new Request('https://api.example/api/manage-access', {
  method: 'POST', headers: { Origin: origin,
    Authorization: 'Bearer ' + (headers['X-Reauthentication-Proof'] ? 'remembered-credential' : valid), ...headers },
})
test('missing application signing key fails closed', async () => {
  assert.equal((await api.fetch(request(), { ...env, APP_SIGNING_SECRET: undefined }, {})).status, 503)
})
test('normal API calls verify signatures with a reused key cache', async () => {
  assert.deepEqual(await authorize(request(), env), { userId: 'owner' })
  assert.deepEqual(await authorize(request(), env), { userId: 'owner' })
  assert.equal(keyReads, 1)
  assert.equal(await authorize(request({ Origin: 'https://attacker.example' }), env), null)
  assert.equal(await authorize(request({ Authorization: 'Bearer remembered-credential' }), env), null)
  assert.equal(await authorize(request({ Authorization: 'Bearer ' + await pass({ aud: 'https://wrong.example' }) }), env), null)
})
test('password confirmation remains centrally checked and action scoped', async () => {
  const missing = await api.fetch(request(), env, {})
  assert.equal(missing.status, 403)
  assert.equal((await missing.json()).action, 'manage:access')
  assert.equal((await api.fetch(request({ 'X-Reauthentication-Proof': 'avatar' }), env, {})).status, 403)
  const success = await api.fetch(request({ 'X-Reauthentication-Proof': 'management' }), env, {})
  assert.equal(success.status, 200)
  assert.ok((await success.json()).token)
  assert.equal((await api.fetch(request({ 'X-Reauthentication-Proof': 'management' }), env, {})).status, 403)
})
test('expired passes and revoked confirmation sessions never grant access', async () => {
  const now = Math.floor(Date.now() / 1000)
  const expired = await pass({ iat: now - 3600, exp: now - 1800 })
  assert.equal(await authorize(request({ Authorization: 'Bearer ' + expired }), env), null)
  centralRevoked = true
  assert.equal((await api.fetch(request({ 'X-Reauthentication-Proof': 'management' }), env, {})).status, 401)
})
