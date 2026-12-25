import { defineConfig } from 'vitest/config'

const mode = (process.env.AETHER_REPLAY ?? 'replay').trim().toLowerCase()
const isReplay = mode === 'replay'

export default defineConfig({
  test: {
    globals: true,
    setupFiles: ['./vitest.setup.ts'],
    environment: 'node',
    include: ['tests/session-replays/**/*.test.ts'],
    testTimeout: 45_000,
    hookTimeout: 30_000,
    // replay 模式不写仓内夹具，可并发执行；refresh/record 串行执行避免写冲突。
    fileParallelism: false,
    sequence: {
      concurrent: false,
    },
    pool: isReplay ? 'forks' : 'forks',
    poolOptions: {
      forks: {
        singleFork: !isReplay,
      },
    },
  },
})
