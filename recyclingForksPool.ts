import {
  type ForksPoolWorker,
  type PoolOptions,
  type PoolRunnerInitializer,
  type PoolTask,
  type WorkerRequest,
  type WorkerResponse,
} from 'vitest/node'

import { isDeepStrictEqual } from 'node:util'

const NAME = 'recycling-forks'

type Environment = PoolOptions['environment']

type TestFileFinished = Extract<WorkerResponse, { type: 'testfileFinished' }>

const isTestFileFinished = (message: unknown): message is TestFileFinished =>
  typeof message === 'object' &&
  message !== null &&
  '__vitest_worker_response__' in message &&
  'type' in message &&
  message.type === 'testfileFinished'

/**
 * One worker's reuse decision: the heap it reported after its last test file
 * must be under `maxHeapUsed`, and the next file must want the same
 * environment. Vitest skips its own environment-equality check for a worker
 * that defines `canReuse`, so this repeats it.
 */
export class WorkerReusePolicy {
  private heapUsed = 0

  constructor(
    private readonly maxHeapUsed: number,
    private readonly environment: Environment
  ) {}

  readonly onMessage = (message: unknown): void => {
    if (isTestFileFinished(message) && message.usedMemory !== undefined) {
      this.heapUsed = message.usedMemory
    }
  }

  canReuse(task: { context: { environment: Environment } }): boolean {
    const { environment } = task.context
    return (
      this.heapUsed < this.maxHeapUsed &&
      environment.name === this.environment.name &&
      isDeepStrictEqual(environment.options, this.environment.options)
    )
  }
}

/**
 * Tells the child, through the config it receives once at start, that its
 * project is isolated. The child then resets its module graph and module mocks
 * before each file, as it does for an isolated task with several files, while
 * the pool, which reads the project's `isolate: false`, keeps reusing the
 * process.
 */
export const isolateEachFile = (message: WorkerRequest): WorkerRequest =>
  message.type === 'start'
    ? {
        ...message,
        context: {
          ...message.context,
          config: { ...message.context.config, isolate: true },
        },
      }
    : message

const predecessors = new Map<string, readonly string[]>()

/**
 * The files an earlier run sent to the same process before `filepath`, oldest
 * first. A file that fails only after others in its process points at a leak
 * between them; empty for a file that ran first in a fresh process.
 */
export const filesBeforeInProcess = (filepath: string): readonly string[] =>
  predecessors.get(filepath) ?? []

/**
 * `forks` for a non-isolated project, retiring a worker once its V8 heap after
 * a test file reaches `maxHeapUsed` bytes. Two cases bypass it: `--pool` on the
 * CLI replaces it in every project, and with one worker Vitest sends a
 * non-isolated project all its files as a single task, so nothing asks the
 * worker between files.
 *
 * Supply the caller's Vitest worker to avoid loading another peer instance.
 *
 * With `isolateFiles`, each file still evaluates its own module graph (see
 * {@link isolateEachFile}); what files share is the process, so Node's own
 * module cache for externalized dependencies and any process-level state.
 */
export const recyclingForksPool = ({
  maxHeapUsed,
  isolateFiles = false,
  Worker,
}: {
  maxHeapUsed: number
  isolateFiles?: boolean
  Worker: typeof ForksPoolWorker
}): PoolRunnerInitializer => {
  class RecyclingForksPoolWorker extends Worker {
    override readonly name = NAME
    // Vitest only reports the heap when the worker requests it.
    readonly reportMemory = true
    private readonly policy: WorkerReusePolicy
    private readonly ran: string[] = []

    constructor(
      options: PoolOptions,
      maxHeapUsed: number,
      private readonly isolateFiles: boolean
    ) {
      super(options)
      this.policy = new WorkerReusePolicy(maxHeapUsed, options.environment)
    }

    override send(message: WorkerRequest): void {
      if (message.type === 'run' || message.type === 'collect') {
        for (const { filepath } of message.context.files) {
          predecessors.set(filepath, [...this.ran])
          this.ran.push(filepath)
        }
      }
      super.send(this.isolateFiles ? isolateEachFile(message) : message)
    }

    override async start(): Promise<void> {
      await super.start()
      this.on('message', this.policy.onMessage)
    }

    canReuse(task: PoolTask): boolean {
      return this.policy.canReuse(task)
    }
  }

  return {
    name: NAME,
    createPoolWorker: (options) =>
      new RecyclingForksPoolWorker(options, maxHeapUsed, isolateFiles),
  }
}
