// Listed first in setupFiles with `isolate: false`, so every test file gets a
// fresh module graph in a reused worker. Vitest resets mocks after each file.
import { vi } from 'vitest'

vi.resetModules()
