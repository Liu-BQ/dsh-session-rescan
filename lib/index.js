/**
 * dsh-session-rescan — host-only plugin.
 *
 * Sessions written by OTHER dsh processes (headless runs, another terminal)
 * land in the shared session store, but the running web/desktop
 * host only learns of a Session through its own `session/created` event, and
 * its projection cache is loaded once at boot. So an external Session shows
 * up only after a restart — untitled at that, and ungrouped, because the host
 * never accounts it to a Workspace. Opening one while its run is still in
 * progress is worse: the official history read repairs the open final turn as
 * "interrupted" in memory (the view says the task stopped), the background
 * activation cannot take the cross-process write lock, and no frame ever
 * follows, so the conversation freezes at that snapshot.
 *
 * This plugin closes those gaps without touching the runtime:
 *
 *   1. it polls `ctx.sessionPersistence.list()` (the official listing, itself
 *      mtime-incremental) and diffs it against the live Session registry;
 *   2. a new Session is announced through the controller's own remote event
 *      (`api-session/added`), as the summary of the official cold listing: its
 *      title and list metadata come from the stored log folded by the official
 *      projection units, so the row never shows up "untitled";
 *   3. the Session is accounted to the Workspace owning its cwd
 *      (`WorkspaceRegistry.resolveByPath` + `attachSession`: official,
 *      idempotent, and the Workspace feed pushes the new grouping to clients) —
 *      also for the rows that existed before this process started;
 *   4. a Session whose stored log ends mid-turn is being written by another
 *      process — for certain while that process holds the Session's write
 *      lock (see `writerHeld`). While it does, the row shows running and the
 *      plugin serves the conversation itself, by wrapping methods of the
 *      official SessionController's inner objects:
 *        `follow` — an opening snapshot of exactly the stored events (no
 *          interruption repair, no activation), then every new event of each
 *          following read, until the writer is gone or the Host takes the
 *          Session over;
 *        `control` — the official frames plus this Session's projection changes;
 *        `projections` — this Session's projection baseline;
 *        `cancel` — declined: the run belongs to another process.
 *      The wraps are own properties and are removed on dispose. Whenever a
 *      condition does not hold, the official method runs unchanged;
 *   5. a Session that keeps growing (a run in progress, a continuation) moves
 *      to the top through `api-session/activity`, and its summary is read
 *      again at a paced rate, so a title that arrives later shows up too;
 *   6. a Session whose artifact disappears is announced as removed, and
 *      released from the Workspace it was accounted to.
 *
 * The official client already subscribes to those events and streams, so no
 * client half is needed and duplicates merge harmlessly on the client
 * (`applyMutation` fills missing fields, never overwrites titles).
 *
 * Config (via the profile's cordis.patch.yml, `id: session-rescan`):
 *   intervalSeconds — poll period, minimum 1 (default 3).
 *   followPollMs    — how often an open conversation of a followed Session
 *                     looks for new events, minimum 250 (default 1000).
 *   refreshSeconds  — longest wait between two summary re-announcements of a
 *                     Session that keeps changing, minimum 2 (default 30). The
 *                     first four follow 2 s apart: that is when a new Session
 *                     gains its title.
 *   runningRefreshSeconds — ... and that wait while the Session shows as
 *                     running, minimum 1 (default 5): a list pull of the
 *                     client resets the row, so the running state is restated.
 *   runningIdleMs   — only where the write lock cannot be looked at: a
 *                     mid-turn log that stopped changing for this long no
 *                     longer shows as running (default 180000).
 *   followIdleMs    — ... and after this long it is no longer followed: the
 *                     official view (which reports the turn as interrupted)
 *                     takes over again (default 600000).
 *   log             — also write every scan result to the console (default false).
 *   debugFile       — append the lifecycle and every scan that changed
 *                     something to this file. A desktop/GUI process has no
 *                     console to observe, so this is the way to watch it.
 */

import { createHash } from 'node:crypto'
import { appendFileSync, mkdirSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join, resolve } from 'node:path'

export const name = 'session-rescan'

/** Reads of one Session that follow one another quickly, before the paced interval applies. */
const QUICK_READS = 4
const QUICK_READ_MS = 2000

/** Wait before the second grouping attempt of a Session, doubled per further failure. */
const RETRY_MS = 2000
const RETRY_MAX_MS = 60000

/** Scans in a row a log may change under a free write lock before the lock is not believed for that Session. */
const FREE_WRITE_SCANS = 3

/** A history page counts these, up to its budget (the official page rule). */
const MESSAGE_TYPES = new Set(['user/message', 'assistant/message'])
const DEFAULT_MAX_MESSAGES = 50

/** `SYNCHRONIZE`: the one access right needed to look at a kernel object. */
const SYNCHRONIZE = 0x00100000

/** Base name of the write-lock path inside a Session's directory (the official lease). */
const LEASE_FILENAME = 'session.lock'

/**
 * The two Win32 calls of the write-lock probe, through the Host's own copy of
 * Koffi; `undefined` wherever that is unavailable (another platform, another
 * install layout) — the quiet stretches of a run are timed instead.
 */
function loadKernel32(log) {
  if (process.platform !== 'win32') return undefined
  try {
    const anchor = join(dirname(process.execPath), 'resources', 'app.asar', 'dsh', 'node_modules',
      '@deepseek-ai', 'dsh-session-persistence-jsonl', 'package.json')
    const kernel32 = createRequire(anchor)('koffi').load('kernel32.dll')
    return {
      open: kernel32.func('__stdcall', 'OpenSemaphoreW', 'intptr', ['uint', 'int', 'str16']),
      close: kernel32.func('__stdcall', 'CloseHandle', 'int', ['intptr']),
    }
  } catch (error) {
    log(`the write lock cannot be looked at, quiet stretches of a run are timed instead: ${error?.message ?? error}`)
    return undefined
  }
}

/** The summary fields every list row takes straight from the header (the official `listFields`). */
function listFields(header) {
  return {
    ...(header.parentSession === undefined ? {} : { parentSessionId: header.parentSession }),
    ...(header.origin === undefined ? {} : { origin: header.origin }),
    ...(header.cwd === undefined ? {} : { cwd: header.cwd }),
  }
}

/** The summary of one persisted, non-live Session — the official cold listing's `summarizeCold`. */
function coldSummary(snapshot, hints, running = false) {
  const header = snapshot.header
  const metadata = hints?.values.sessionListMetadata
  return {
    sessionId: header.id,
    updatedAt: Math.max(header.createdAt, metadata?.lastPromptAt ?? 0),
    agentAvailable: false,
    running,
    // Without the metadata the row stays visible: unknown blankness reads as "has content".
    blank: metadata?.blank ?? false,
    ...(snapshot.formatStatus === undefined ? {} : { formatStatus: snapshot.formatStatus }),
    ...listFields(header),
    ...(hints === undefined ? {} : { projections: { kind: hints.kind, asOfSeq: hints.asOfSeq, values: hints.values } }),
  }
}

/**
 * Cut one message-aligned page from the end of a contiguous event list — the
 * official `paginate` at the observed log end.
 */
function lastPage(events, maxMessages, turnWindow) {
  const budget = maxMessages ?? DEFAULT_MAX_MESSAGES
  const end = events.length
  let count = 0
  let turns = 0
  let cut = 0
  for (let index = end - 1; index >= 0; index--) {
    const event = events[index]
    if (turnWindow !== undefined && event.type === 'turn/start') {
      turns++
      if (count >= turnWindow.minMessages && turns >= turnWindow.minTurns) {
        cut = index
        break
      }
    }
    if (!MESSAGE_TYPES.has(event.type) || event.surfaceOp !== 'append') continue
    count++
    let groupStart = event.seq
    for (const source of event.sourceEventSeqs ?? []) {
      if (source < groupStart) groupStart = source
    }
    if (count >= budget) {
      cut = groupStart
      break
    }
  }
  return { events: events.slice(cut, end), hasMore: cut > 0 }
}

/** The projection frame bringing one control stream from what it last received to `block`; undefined when nothing changed. */
function projectionFrame(sessionId, block, seen) {
  if (seen !== undefined && block.asOfSeq <= seen.seq) return undefined
  const changes = []
  for (const [key, val] of Object.entries(block.values)) {
    if (seen !== undefined && JSON.stringify(seen.values[key]) === JSON.stringify(val)) continue
    changes.push({ key, val })
  }
  return changes.length === 0 ? undefined : { type: 'projection', sessionId, seq: block.asOfSeq, changes }
}

/** Resolve after `ms`, or reject as soon as `signal` aborts. */
function pause(ms, signal) {
  return new Promise((resolve, reject) => {
    const abort = () => {
      clearTimeout(timer)
      reject(signal.reason ?? new Error('aborted'))
    }
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', abort)
      resolve()
    }, ms)
    if (signal.aborted) return abort()
    signal.addEventListener('abort', abort, { once: true })
  })
}

/**
 * Account the Session to the workspace whose directory matches its cwd, using
 * the official `WorkspaceRegistry` (in-process, validated, durably persisted —
 * no workspace.json file race like an out-of-process writer would face).
 * attachSession is idempotent. Ungrouped is the fallback when the cwd matches
 * no workspace.
 * @returns whether grouping is settled; false means the write failed and the
 *   Session is worth another attempt later.
 */
async function tryAttach(scope, header, log) {
  const id = header.id
  try {
    // A subagent child nests under its parent row; the official flow never accounts one.
    if (header.origin === 'subagent') return true
    const cwd = header.cwd
    if (cwd === undefined) return log(`group skip ${id}: header carries no cwd`), true
    const registry = scope.workspaceRegistry
    if (registry?.resolveByPath === undefined) return log(`group skip ${id}: workspaceRegistry unavailable`), true
    let workspace
    try {
      workspace = await registry.resolveByPath(cwd)
    } catch (error) {
      // A directory that no longer resolves owns no workspace: nothing a retry changes.
      if (error?.code === 'ENOENT') return log(`group skip ${id}: cwd ${cwd} does not resolve`), true
      throw error
    }
    if (workspace?.attachSession === undefined) return log(`group skip ${id}: no workspace for cwd ${cwd}`), true
    await workspace.attachSession(id)
    log(`session ${id} attached to workspace ${cwd}`)
    return true
  } catch (error) {
    // Usually a sharing violation on workspace.json — a scanner holding the freshly
    // written file. The write is atomic, so the record is unchanged: try again later.
    log(`workspace attach failed for ${id}, retrying: ${error?.message ?? error}`)
    return false
  }
}

/** What this process last saw of one persisted, non-live Session. */
function tracking(snapshot) {
  return {
    revision: snapshot.revision,
    /** The directory its Workspace grouping is derived from. */
    cwd: snapshot.header.cwd,
    readRevision: undefined,
    readAt: 0,
    reads: 0,
    /** Whether the stored log ended mid-turn at the last read. */
    open: undefined,
    /** Whether another process held the write lock at the last look. */
    held: undefined,
    /** Whether the write lock was looked at all. */
    probed: false,
    /** Scans in a row the log changed under a free lock. */
    freeWrites: 0,
    /** Set when the lock was not where this version puts it: the lock is ignored for this Session. */
    probeOff: false,
    running: false,
    statusAt: 0,
    lastChangeAt: undefined,
  }
}

/**
 * Replace `object[name]` (own or inherited) with `wrap(original)`, as an own
 * property, and return its undo. A frozen object keeps the official method.
 */
function replaceMethod(object, name, wrap, log) {
  const original = object[name]
  const wrapped = wrap(original)
  try {
    Object.defineProperty(object, name, { value: wrapped, writable: true, configurable: true })
  } catch (error) {
    log(`could not wrap ${name}, its official form stays: ${error?.message ?? error}`)
    return () => {}
  }
  return () => {
    if (object[name] === wrapped) delete object[name]
  }
}

export function apply(ctx, config = {}) {
  const intervalMs = Math.max(1, Number(config.intervalSeconds) || 3) * 1000
  const followPollMs = Math.max(250, Number(config.followPollMs) || 1000)
  const refreshMs = Math.max(2, Number(config.refreshSeconds) || 30) * 1000
  const runningRefreshMs = Math.max(1, Number(config.runningRefreshSeconds) || 5) * 1000
  const runningIdleMs = Math.max(0, Number(config.runningIdleMs) || 180000)
  const followIdleMs = Math.max(runningIdleMs, Number(config.followIdleMs) || 600000)
  const verbose = config.log === true
  // Optional file sink: desktop/GUI processes have no console to observe, so a
  // debugFile is the only way to see the lifecycle from outside.
  let fileLog = null
  if (typeof config.debugFile === 'string' && config.debugFile) {
    mkdirSync(dirname(config.debugFile), { recursive: true })
    fileLog = (message) => {
      try { appendFileSync(config.debugFile, `${new Date().toISOString()} ${message}\n`) } catch {}
    }
  }
  const log = (message) => {
    fileLog?.(message)
    if (verbose) console.info(`[session-rescan] ${message}`)
  }
  log(`apply() called (interval ${intervalMs}ms, follow poll ${followPollMs}ms, refresh ${refreshMs}ms, running refresh ${runningRefreshMs}ms)`)

  ctx.inject(['sessionPersistence', 'sessions', 'workspaceRegistry'], (scope) => {
    /** sessionId → what this process last saw of every non-live persisted Session it tracks. */
    const known = new Map()
    /** Sessions whose workspace-grouping has been handled (attached, or not applicable). */
    const grouped = new Set()
    /** Sessions whose last grouping attempt failed: how many failed, and when to try again. */
    const retry = new Map()
    /** sessionId → the last read of a changed Session: its revision, when it was read, and what it found. */
    const reads = new Map()
    /** Open control streams of followed conversations, each with the projections it already received. */
    const controls = new Set()
    /** False until the first successful listing: the client's initial session.list pull covers those rows. */
    let seeded = false
    let scanning = false
    /** The controller's inner objects whose methods are wrapped, and how to undo it. */
    let wrapped = []
    let restoreWraps
    const kernel32 = loadKernel32(log)
    // A lock that reads free while its log changed just now is read again next
    // scan: a writer's last write and its exit fit inside one period.
    const graceMs = 2 * intervalMs

    const isLive = (id) => scope.sessions.get(id) !== undefined

    /** Group one Session once, or again later while attempts keep failing. Returns whether it tried now. */
    async function group(header, now) {
      const id = header.id
      if (grouped.has(id)) return false
      const wait = retry.get(id)
      if (wait !== undefined && wait.at > now) return false
      if (await tryAttach(scope, header, log)) {
        grouped.add(id)
        retry.delete(id)
      } else {
        const attempts = (wait?.attempts ?? 0) + 1
        retry.set(id, { attempts, at: now + Math.min(RETRY_MAX_MS, RETRY_MS * 2 ** (attempts - 1)) })
      }
      return true
    }

    /** Release a Session whose artifact is gone from the Workspace it was accounted to (idempotent). */
    async function release(cwd, id) {
      if (cwd === undefined) return
      try {
        const workspace = await scope.workspaceRegistry.resolveByPath(cwd)
        await workspace?.detachSession?.(id)
      } catch (error) {
        // Nothing left to validate the path against; a Session that reappears is grouped again.
        log(`workspace release skipped for ${id}: ${error?.message ?? error}`)
      }
    }

    /**
     * One cold read of exactly what the store holds. The official observation
     * repairs an open final turn in memory; the repair is what makes a running
     * Session look stopped, so it is cut off here.
     */
    async function inspect(id) {
      const query = scope.get('sessionQuery')
      if (query?.observeSession === undefined) return undefined
      const observation = await query.observeSession(id, { projectionMode: 'none' })
      try {
        const stored = observation.persistedEventCount
        // A live observation carries no stored count: the Host owns that Session.
        if (stored === undefined) return undefined
        return {
          header: observation.header,
          inheritedEventCount: observation.inheritedEventCount,
          revision: observation.revision,
          events: observation.events.slice(0, stored),
          // Mid-turn: another process is writing this Session (or died doing so).
          open: observation.events.length > stored,
          data: observation.data,
        }
      } finally {
        observation[Symbol.dispose]()
      }
    }

    /**
     * A read-only data view over exactly the stored events, for the official
     * projection units to fold. It is the base class of the observation's own
     * data, built the same way, minus the repair; `undefined` when the shape
     * is not the one this harness version lays out.
     */
    function storedView(cut) {
      try {
        const service = scope.get('sessionData')
        const View = Object.getPrototypeOf(Object.getPrototypeOf(cut.data))?.constructor
        if (service === undefined || typeof View !== 'function') return undefined
        const view = new View({ header: cut.header, inheritedEventCount: cut.inheritedEventCount, events: cut.events }, service)
        return view?.seq === cut.events.length && view?.header?.id === cut.header.id ? view : undefined
      } catch {
        return undefined
      }
    }

    /** Every client-visible projection value of a stored-events view at its log end, over `keys` (all of them by default). */
    function projectionsOf(cut, keys) {
      const registry = scope.get('sessionProjections')
      const view = storedView(cut)
      if (registry === undefined || view === undefined) return undefined
      const block = registry.getProjections(view, keys)
      return 'error' in block ? undefined : block
    }

    /**
     * Whether another process holds this Session's write lock. The official
     * lease is a named kernel semaphore that lives exactly as long as its
     * holder's handle, so the object existing is the holder existing. Looking
     * at it — opening a handle and closing it — takes nothing from the holder
     * nor from the next acquirer. `undefined` when there is no such lock to
     * look at.
     */
    function writerHeld(snapshot) {
      const location = snapshot.location
      if (kernel32 === undefined || location?.kind !== 'jsonl' || typeof location.path !== 'string') return undefined
      const path = resolve(join(dirname(location.path), LEASE_FILENAME))
      const name = `Local\\dsh-session-lock-${createHash('sha256').update(path.toLowerCase()).digest('hex')}`
      const handle = kernel32.open(SYNCHRONIZE, 0, name)
      if (handle === 0) return false
      kernel32.close(handle)
      return true
    }

    /**
     * Read a changed Session once per revision: the scan and the open
     * conversations share the result, the latest one standing in `reads` for
     * the `projections` reads. A failed read is not kept beyond the quick pace,
     * so a log caught mid-write is read again soon.
     */
    async function readChanged(snapshot, now) {
      const id = snapshot.header.id
      const kept = reads.get(id)
      if (kept !== undefined && kept.revision === snapshot.revision
        && (kept.cut !== undefined || now - kept.at < QUICK_READ_MS)) return kept
      const entry = { revision: snapshot.revision, at: now, cut: undefined, block: undefined }
      reads.set(id, entry)
      try {
        entry.cut = await inspect(id)
        if (entry.cut !== undefined) entry.block = projectionsOf(entry.cut)
      } catch (error) {
        log(`cold read failed for ${id}: ${error?.message ?? error}`)
      }
      return entry
    }

    /** Offer one Session's projection block to one control stream, or to all of them. */
    function offer(id, block, sink) {
      const targets = sink === undefined ? [...controls] : [sink]
      for (const target of targets) {
        // Before a stream's baseline every followed Session is seeded in one go;
        // a delta ahead of the baseline would break the stream's opening.
        if (!target.ready) continue
        const frame = projectionFrame(id, block, target.seen.get(id))
        if (frame === undefined) continue
        target.seen.set(id, { seq: block.asOfSeq, values: block.values })
        try {
          target.push(frame)
        } catch {
          // A closed stream is gone from the set by its own cleanup; nothing to report.
        }
      }
    }

    /**
     * Whether this plugin, rather than the official flow, serves the
     * conversation of a Session another process is writing.
     */
    function followed(id, now) {
      const seen = known.get(id)
      if (seen === undefined) return false
      // The holder's lock outlives the quiet stretches of a long step, and a turn boundary.
      if (seen.held === true) return true
      // A free lock and a quiet log: whoever wrote it is gone, and the official flow may take the Session over.
      if (seen.probeOff !== true && seen.held === false && now - seen.lastChangeAt > graceMs) return false
      // Without a lock to look at, a mid-turn log that keeps changing is the sign of an external writer.
      return seen.open === true && now - seen.lastChangeAt < followIdleMs
    }

    /** The summary values a list row carries, from the same read as the announcement. */
    function summaryHints(cut) {
      const block = projectionsOf(cut, scope.get('sessionProjections')?.summaryKeys())
      return block === undefined || Object.keys(block.values).length === 0
        ? undefined : { kind: 'cached', ...block }
    }

    /** Announce one cold Session. False when the controller owns the row. */
    function announce(snapshot, entry, seen) {
      const id = snapshot.header.id
      if (isLive(id)) return false
      // A followed Session's block is exact and sequenced like a live one's: its later frames compare with it.
      const hints = followed(id, Date.now()) && entry?.block !== undefined
        ? { kind: 'sequenced', ...entry.block }
        : summaryHints(entry?.cut)
      ctx.emit('api-session/added', coldSummary(snapshot, hints, seen.running))
      return true
    }

    function assertRunning(id, seen, now) {
      seen.statusAt = now
      ctx.emit('api-session/status', id, true)
    }

    function setRunning(id, seen, running, now) {
      if (seen.running === running) return
      seen.running = running
      if (running) return assertRunning(id, seen, now)
      ctx.emit('api-session/status', id, false)
    }

    /**
     * The conversation of a Session another process is writing, in place of the
     * official `follow` — or `undefined` when the official one is the right one:
     * the Session is live here, or not known to be written elsewhere.
     */
    async function openFollow(id, request, signal) {
      let cut
      try {
        cut = await inspect(id)
      } catch (error) {
        log(`follow ${id}: cold read failed: ${error?.message ?? error}`)
      }
      if (cut === undefined) return undefined
      return followStored(cut, request, signal)
    }

    async function* followStored(cut, request, signal) {
      const id = cut.header.id
      const block = projectionsOf(cut)
      const page = lastPage(cut.events, request.maxMessages, request.turnWindow)
      let cursor = cut.events.at(-1)?.seq ?? -1
      let revision = cut.revision
      log(`follow ${id}: serving the stored log from seq ${cursor}`)
      yield {
        type: 'snapshot',
        header: { ...cut.header },
        // An external run commits whole messages: there is no assistant stream to replay.
        assistantStream: { revision: 0 },
        cursor,
        records: page.events.map((event) => ({ type: 'event', event })),
        hasMore: page.hasMore,
        projections: { asOfSeq: block?.asOfSeq ?? cursor, values: block?.values ?? {} },
      }
      try {
        for (;;) {
          await pause(followPollMs, signal)
          // The Host took the Session over: ending this stream makes the client reopen the official one.
          if (isLive(id) || !followed(id, Date.now())) return log(`follow ${id}: ${isLive(id) ? 'the Host owns the Session now' : 'no longer being written elsewhere'}`)
          const stat = await scope.sessionPersistence.stat(id).catch(() => undefined)
          if (stat === undefined) return log(`follow ${id}: the Session is gone`)
          if (stat.revision === revision) continue
          const entry = await readChanged(stat, Date.now())
          cut = entry.cut
          if (cut === undefined) continue
          revision = cut.revision
          if (entry.block !== undefined) offer(id, entry.block)
          for (const event of cut.events) {
            if (event.seq <= cursor) continue
            cursor = event.seq
            yield { type: 'event', event }
          }
        }
      } finally {
        log(`follow ${id}: closed at seq ${cursor}`)
      }
    }

    /** The official control stream, followed in parallel by the projections of the Sessions this plugin serves. */
    async function* controlWithExternal(source, signal) {
      const queue = []
      let wake
      let failure
      let ended = false
      const notify = () => {
        const resolve = wake
        wake = undefined
        resolve?.()
      }
      const sink = { seen: new Map(), ready: false, push: (frame) => { queue.push(frame); notify() } }
      const pump = (async () => {
        try {
          for await (const frame of source) queue.push(frame)
        } catch (error) {
          failure = error
        } finally {
          ended = true
          notify()
        }
      })()
      controls.add(sink)
      try {
        for (;;) {
          if (failure !== undefined) throw failure
          const frame = queue.shift()
          if (frame !== undefined) {
            yield frame
            // The official baseline lists the Host's live Sessions only: followed ones are seeded after it.
            if (frame.type === 'baseline') {
              const now = Date.now()
              sink.ready = true
              for (const [id, entry] of reads) {
                if (entry.block !== undefined && followed(id, now)) offer(id, entry.block, sink)
              }
            }
            continue
          }
          if (ended) return
          await new Promise((resolve) => {
            const onAbort = () => {
              signal.removeEventListener('abort', onAbort)
              resolve()
            }
            wake = resolve
            signal.addEventListener('abort', onAbort, { once: true })
            if (signal.aborted) onAbort()
          })
          signal.throwIfAborted()
        }
      } finally {
        controls.delete(sink)
        await source.return?.().catch(() => {})
        void pump.catch(() => {})
      }
    }

    /** Serve the conversations of externally written Sessions; the official methods stay wherever this fails. */
    function wrapController() {
      const controller = scope.get('sessionController')
      const inner = [controller?.webController, controller?.historyController, controller?.controlState]
      if (typeof inner[0]?.follow !== 'function' || typeof inner[1]?.projections !== 'function' || typeof inner[2]?.control !== 'function') return
      // The controller was replaced (a plugin reloaded it): start over on the new one.
      if (wrapped.length > 0 && wrapped.every((object, index) => object === inner[index])) return
      restoreWraps?.()
      const [web, history, control] = inner
      const undo = []
      undo.push(replaceMethod(web, 'follow', (original) => async function* (request, signal) {
        const id = request?.address?.kind === 'session' ? request.address.sessionId : undefined
        const served = id !== undefined && followed(id, Date.now()) ? await openFollow(id, request, signal) : undefined
        if (served === undefined) {
          yield* original.call(web, request, signal)
          return
        }
        yield* served
      }, log))
      undo.push(replaceMethod(history, 'projections', (original) => async function (request, signal) {
        const id = request?.sessionId
        const block = id === undefined ? undefined : reads.get(id)?.block
        if (block === undefined || !followed(id, Date.now())) return original.call(this, request, signal)
        return { kind: 'sequenced', asOfSeq: block.asOfSeq, values: block.values }
      }, log))
      undo.push(replaceMethod(control, 'control', (original) => function (signal) {
        return controlWithExternal(original.call(this, signal), signal)
      }, log))
      // The run belongs to another process: there is nothing here to cancel, and no "not found" to report either.
      if (typeof controller?.commands?.cancel === 'function') {
        undo.push(replaceMethod(controller.commands, 'cancel', (original) => function (request) {
          return followed(request?.sessionId, Date.now()) ? { accepted: false } : original.call(this, request)
        }, log))
      }
      wrapped = inner
      restoreWraps = () => {
        for (const revert of undo.reverse()) revert()
        wrapped = []
      }
      log(`externally written Sessions are served live: follow, control, projections and cancel wrapped (write lock ${kernel32 === undefined ? 'timed' : 'looked at'})`)
    }

    async function scan() {
      if (scanning) return
      scanning = true
      try {
        wrapController()
        const snapshots = await scope.sessionPersistence.list()
        const liveSessions = scope.sessions.list()
        const live = new Set()
        for (const session of liveSessions) live.add(session.id)

        const persisted = new Map()
        for (const snapshot of snapshots) {
          // Attached Sessions are the controller's business; a Session without a cwd is no list row.
          if (live.has(snapshot.header.id) || snapshot.header.cwd === undefined) continue
          persisted.set(snapshot.header.id, snapshot)
        }

        const now = Date.now()
        let added = 0
        let reread = 0
        let changed = 0
        if (!seeded) {
          for (const [id, snapshot] of persisted) known.set(id, tracking(snapshot))
          seeded = true
          log(`baseline ${known.size} persisted, ${liveSessions.length} live Session(s)`)
        }

        for (const [id, snapshot] of persisted) {
          let seen = known.get(id)
          const fresh = seen === undefined
          if (fresh) known.set(id, seen = tracking(snapshot))
          if (fresh) seen.lastChangeAt = now
          if (fresh) await group(snapshot.header, now)
          const moved = seen.revision !== snapshot.revision
          if (moved) seen.lastChangeAt = now
          // The write lock is looked at once per Session, and from then on whenever the
          // log moved, is mid-turn, or the lock was held: its holder exiting ends a following.
          if (kernel32 !== undefined && seen.probeOff !== true
            && (!seen.probed || moved || seen.open === true || seen.held === true)) {
            const held = writerHeld(snapshot)
            // Every Session is free until a writer comes; only the ones that were written are worth a line.
            if (held === true || seen.held === true) {
              log(`write lock of ${id}: ${held === true ? 'held by another process' : held === false ? 'free' : 'not to be seen here'}`)
            }
            seen.held = held
            seen.probed = true
          }
          // One read serves the announcement, the running state and the projection
          // frames; a Session found locked gets one whatever its listing says.
          const entry = fresh || moved || (seen.held === true && seen.readRevision !== snapshot.revision)
            ? await readChanged(snapshot, now) : undefined
          if (entry?.cut !== undefined) {
            seen.open = entry.cut.open
            if (entry.block !== undefined) offer(id, entry.block)
          }
          if (moved && seen.open === true && seen.held === false) {
            // A log that changes under a free lock is written without the lease this
            // backend lays down, or the lock is not where this version puts it. A dead
            // writer moves its log once; three scans running call the lock wrong.
            if (++seen.freeWrites >= FREE_WRITE_SCANS) {
              seen.probeOff = true
              seen.held = undefined
              log(`the write lock of ${id} reads free while its log changes: its quiet stretches are timed instead`)
            }
          } else {
            seen.freeWrites = 0
          }
          const written = followed(id, now)
          setRunning(id, seen, seen.open === true && written, now)
          // The client's list pulls carry the official (not running) state: restate it while it holds.
          if (seen.running && now - seen.statusAt >= runningRefreshMs) assertRunning(id, seen, now)
          if (moved) {
            // The artifact grew or moved (a run in progress, or a continuation).
            // `activity` re-orders the row; the wall clock stands in for the last
            // event time, which the listing does not carry.
            seen.revision = snapshot.revision
            ctx.emit('api-session/activity', id, now)
            changed++
          }
          // The row shows what the log held at its last announcement; a title that
          // arrived since is worth another one, but not on every tick of a long run.
          const pace = seen.reads < QUICK_READS ? QUICK_READ_MS : seen.running ? runningRefreshMs : refreshMs
          if (fresh || (seen.readRevision !== snapshot.revision && now - seen.readAt >= pace)) {
            const read = entry ?? await readChanged(snapshot, now)
            if (announce(snapshot, read, seen)) {
              if (fresh) added++
              else reread++
            }
            Object.assign(seen, { readRevision: snapshot.revision, readAt: now, reads: seen.reads + 1 })
          }
        }

        // Grouping of rows this process did not announce: the older persisted ones
        // (the registry only accounts a Session when its own process attaches it)
        // and the Sessions the Host attached itself (auto-resume of an external
        // run: announced by the official flow, but left in the ungrouped list).
        let groupedNow = 0
        for (const snapshot of persisted.values()) {
          if (await group(snapshot.header, now)) groupedNow++
        }
        for (const session of liveSessions) {
          if (await group(session.header, now)) groupedNow++
        }

        let removed = 0
        for (const id of [...known.keys()]) {
          if (persisted.has(id)) continue
          const seen = known.get(id)
          known.delete(id)
          reads.delete(id)
          // A known Session that is now live was attached by THIS process (the
          // user clicked the announced row): the controller owns its list
          // events from here. Dropping it silently avoids a false removed.
          // When it is disposed later it re-enters the persisted listing and is
          // announced again as a cold row.
          if (live.has(id)) continue
          grouped.delete(id)
          retry.delete(id)
          ctx.emit('api-session/removed', id)
          removed++
          // What this plugin accounted to a Workspace, it releases again.
          await release(seen?.cwd, id)
        }
        if (verbose || added + reread + changed + removed + groupedNow > 0) {
          log(`scan: persisted ${persisted.size} live ${live.size} known ${known.size}, added ${added}, reread ${reread}, changed ${changed}, removed ${removed}, grouped ${groupedNow}`)
        }
      } catch (error) {
        // Transient listing failures (backend recovery, I/O) just skip a tick.
        log(`scan failed: ${error?.message ?? error}`)
      } finally {
        scanning = false
      }
    }

    log(`scanning starts (cold summaries ${scope.get('sessionData') !== undefined && scope.get('sessionProjections') !== undefined ? 'on' : 'off'})`)
    scope.effect(() => () => { restoreWraps?.() }, 'session-rescan.wraps')
    scope.effect(() => {
      const timer = setInterval(() => { void scan() }, intervalMs)
      void scan()
      return () => clearInterval(timer)
    }, 'session-rescan.timer')
  })
}
