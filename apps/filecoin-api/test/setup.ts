import { reset } from 'cloudflare:test'
import { afterAll, afterEach, beforeAll } from 'vitest'
import { network } from './helpers.ts'

// Workers reuse imported modules. Register hooks here so every file starts
// with empty Worker storage and its own active MSW interceptor.
beforeAll(async () => {
  await reset()
  network.enable()
})
afterEach(() => network.resetHandlers())
afterAll(() => network.disable())
