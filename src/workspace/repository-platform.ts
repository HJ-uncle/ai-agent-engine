import { randomUUID } from 'node:crypto'

export type RepositoryProtocol = 'windows-job-v1' | 'linux-cgroup-v2-v1'

export const repositoryProtocol: RepositoryProtocol = process.platform === 'linux' ? 'linux-cgroup-v2-v1' : 'windows-job-v1'

export function repositoryJobName(generation: string = randomUUID()): string {
  if (!/^[0-9a-f-]{36}$/i.test(generation)) throw new Error('Repository scope generation is invalid')
  return process.platform === 'linux' ? `aether-git-${generation}` : `Local\\AetherGit-${generation}`
}

export function validRepositoryJobName(value: unknown): value is string {
  return typeof value === 'string' && (process.platform === 'linux'
    ? /^aether-git-[0-9a-f-]{36}$/i.test(value)
    : /^Local\\AetherGit-[0-9a-f-]{36}$/i.test(value))
}
